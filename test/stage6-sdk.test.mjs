import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import test from 'node:test';
import {createMemory} from '../src/core/node.mjs';
import {createMcpHandler} from '../src/mcp/server.mjs';
import {startHttpServer} from '../src/server/http.mjs';

const run = promisify(execFile);

test('Fast and S2-A/S1 callers can request individual Stage 6 capabilities', async t => {
    await assert.rejects(createMemory({preset: 'fast-v2', llm: {model: 'unused'}}), /fast-v2/);
    const {engine, close} = await createMemory({clock: () => Date.parse('2025-02-15')});
    t.after(close);
    await engine.ingest([
        {id: 'premise', role: 'user', sessionId: 'p', text: 'I paid 27 euros for the materials.'},
        {id: 'reply', role: 'assistant', sessionId: 'p', text: 'The basalt is suitable for carving.'}
    ]);
    for (const retrievalStage of ['S1', 'S2-A']) {
        const options = {retrievalStage, limit: 1, roleAwarePacking: true, sessionDiversity: true, adaptiveDepth: true,
            temporalHeaders: true, budgetTokens: 500, referenceTime: '2025-02-17'};
        const pack = await engine.recall('basalt carving', options);
        assert.match(pack.contextText, /27 euros/);
        assert.match(pack.contextText, /2d before ref/);
        assert.match(pack.contextText, /basalt/);
        assert.deepEqual(pack.provenance.premise, ['premise']);
    }
    const preset = await engine.recall('basalt', {preset: 'fast-v2'});
    assert.equal(preset.trace.budgetTokens, 4000);
    const layered = await engine.recall('basalt', {memoryPreset: 'hyper', preset: 'compact'});
    assert.equal(layered.trace.budgetTokens, 700);
    await assert.rejects(engine.recall('basalt', {memoryPreset: 'typo'}), /preset/);
    await assert.rejects(engine.recall('basalt', {layers: 'typo'}), /layers/);
});

test('Stage 6 TypeScript SDK consumer compiles with tsc --strict', async () => {
    await run(process.execPath, ['node_modules/typescript/bin/tsc', '--strict', '--noEmit', '--target', 'es2023',
        '--module', 'nodenext', '--moduleResolution', 'nodenext', 'test/stage6-consumer.mts']);
});

test('Stage 6 HTTP and MCP preserve the configured identity when observing and reading', async t => {
    const fixture = {modelKey: 'marker-observer', extract() {
        return {text: JSON.stringify({observations: [{text: 'Shipped a crate of apples.', refs: [1]}]})};
    }};
    const {engine, close} = await createMemory({preset: 'hyper', observer: fixture, cacheDb: ':memory:'});
    t.after(close);
    await engine.ingest({id: 'apples', text: 'I shipped a crate of apples.', visibility: 'private'}, {principal: 'sender'});
    const server = await startHttpServer(engine, {principal: 'sender'});
    t.after(() => server.close());
    const call = async (path, body) => {
        const response = await fetch(await server.start() + path, {method: 'POST', headers: {'content-type': 'application/json'},
            body: JSON.stringify(body)});
        assert.equal(response.status, 200);
        return response.json();
    };
    const observed = await call('/v1/consolidate', {mode: 'observe', concurrency: 1});
    assert.ok(observed.summaries.some(row => row.sourceIds.includes('apples')));
    assert.equal((await call('/v1/observe', {})).usage.calls, 0);
    const opts = {query: 'apples', layers: 'hyper', roleAwarePacking: true, temporalHeaders: true,
        adaptiveDepth: true, sessionDiversity: true, assistantThresholdTokens: 192, l1BudgetRatio: 0.7};
    assert.equal((await call('/v1/recall', opts)).trace.hyper.includedObservations, 1);
    const rpc = createMcpHandler(engine, {principal: 'stranger'});
    await rpc({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-11-25',
        capabilities: {}, clientInfo: {name: 'client', version: '1'}}});
    await rpc({jsonrpc: '2.0', method: 'notifications/initialized'});
    const tool = (name, args) => rpc({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name, arguments: args}});
    assert.equal((await tool('memory_consolidate', {mode: 'observe'})).result.structuredContent.summaries.length, 0);
    assert.equal((await tool('memory_recall', opts)).result.structuredContent.contextText, '');
    assert.equal((await tool('memory_recall', {...opts, principal: 'sender'})).error.code, -32602);
});

test('CLI supports Stage 6 packing flags and existing databases without an observer pass', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ulm-stage6-cli-'));
    t.after(() => rm(dir, {force: true, recursive: true}));
    const invoke = async (...args) => JSON.parse((await run(process.execPath, ['src/cli.mjs', ...args, '--db', join(dir, 'db')])).stdout);
    await invoke('ingest', '--id', 'a', '--text', 'We shipped yesterday.', '--role', 'user', '--occurred-at', '2023-01-12');
    const pack = await invoke('recall', 'shipped', '--preset', 'hyper', '--json', '--role-aware-packing', '--session-diversity',
        '--adaptive-depth', '--temporal-headers', '--max-sessions', '2', '--session-seats', '1', '--budget-bytes', '600',
        '--assistant-threshold-tokens', '180', '--l1-budget-ratio', '0.4', '--reference-time', '2023-01-14');
    assert.match(pack.contextText, /2d before ref 2023-01-14/);
    assert.equal(pack.trace.hyper.visibleObservations, 0);
    assert.equal((await invoke('consolidate', '--mode', 'observe', '--session', 'absent', '--json')).usage.calls, 0);
    assert.equal((await invoke('observe', '--session', 'absent', '--json')).usage.calls, 0);
    const disabled = await invoke('recall', 'shipped', '--preset', 'fast-v2', '--no-temporal-headers', '--json');
    assert.doesNotMatch(disabled.contextText, /before ref/);
});
