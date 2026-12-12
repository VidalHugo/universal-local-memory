import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {promisify} from 'node:util';
import * as sdk from 'universal-local-memory';
import * as node from 'universal-local-memory/node';
import {startHttpServer} from 'universal-local-memory/server';
import {createMcpHandler} from '../src/mcp/server.mjs';

const run = promisify(execFile);
const query = 'How much did I spend on seeds?';
const payment = {id: 'receipt', text: 'I spent $15 on seeds.', sessionId: 'garden'};
const list = Array.from({length: 12}, (_, i) => (i + 1) + '. Basil variety ' + i).join('\n');
const observe = {sessionId: 'catalog', structured: true, preserveListSummary: true};
const flags = {evidenceLedger: true, l1ZoomIn: true, l1DenseRanking: true, assistantFullReveal: true,
    bridgeExpansion: true, calibratedAbstention: true, proceduralFraming: true, ann: false};
const warm = {annVectors: 0, keyAnnVectors: 0, statsCached: true, procedureGraphCached: true};
const host = {namespace: 'garden', principal: 'reader', branch: 'work'};
const observed = {text: 'Basil variety list.', refs: [1], kind: 'assistant_output', entities: ['Basil']};

test('root and Node imports expose the same working v1 SDK primitives', async () => {
    for (const key of ['HnswIndex', 'annThreshold', 'analyzeQuerySignals', 'extractQuantities',
        'buildEvidenceLedger', 'renderLedger', 'assessNearMissAbstention', 'formatProceduralDirective']) {
        assert.equal(typeof sdk[key], 'function', key);
        assert.equal(node[key], sdk[key]);
    }
    const vector = {values: Int8Array.of(3, 4), norm: 5};
    const graph = new sdk.HnswIndex({exactThreshold: sdk.annThreshold(8)}).add('seed', vector);
    assert.deepEqual(node.HnswIndex.deserialize(graph.serialize()).search(vector, 1), [{key: 'seed', score: 1}]);
    const referenceTime = Date.UTC(2025, 2, 1);
    const engine = new sdk.MemoryEngine({clock: () => referenceTime});
    await engine.ingest(payment);
    const pack = await engine.recall(query, {memoryPreset: 'fast-v3'});
    const ledger = sdk.buildEvidenceLedger({query, referenceTime, l2Evidence: pack.l2Evidence});
    assert.deepEqual(ledger, pack.ledger);
    assert.deepEqual(ledger.signals, sdk.analyzeQuerySignals(query));
    assert.deepEqual(ledger.matchedItems[0].quantities, sdk.extractQuantities(payment.text));
    assert.match(sdk.renderLedger(ledger).text, /USD sum = 15/);
    assert.equal(node.assessNearMissAbstention(query, pack, ledger).shouldAbstain, false);
    assert.match(sdk.formatProceduralDirective({content: 'Dry seeds.', sourceIds: ['receipt'], outcome: 'success'}),
        /VERIFIED PROCEDURE.*Dry seeds.*receipt/);
});

test('strict TypeScript compiles every declaration and SDK consumer including v1', async () => {
    const types = (await readdir('types')).filter(name => name.endsWith('.d.ts')).map(name => join('types', name));
    const consumers = (await readdir('test')).filter(name => name.endsWith('-consumer.mts')).map(name => join('test', name));
    assert.ok(consumers.includes(join('test', 'v1-consumer.mts')));
    await run(process.execPath, ['node_modules/typescript/bin/tsc', '--strict', '--noEmit', '--target', 'es2024',
        '--module', 'nodenext', '--moduleResolution', 'nodenext', ...types, ...consumers]);
});

async function fixture(t) {
    const engine = new node.MemoryEngine({observer: {modelKey: 'catalog', extract({schema, messages}) {
        assert.ok(schema.properties.observations.items.properties.kind.enum.includes('assistant_output'));
        assert.match(JSON.parse(messages[1].content).turns[0].text, /^\[12 items\]\n1\. Basil/);
        return {text: JSON.stringify({observations: [observed]})};
    }}});
    await engine.ingest({id: 'outside', text: 'I spent $900 on seeds.'});
    await engine.fork({branch: host.branch, namespace: host.namespace});
    await engine.ingest([{...payment, visibility: 'private'}, {id: 'list', text: list, sessionId: 'catalog', role: 'assistant'}], host);
    await engine.ingest({id: 'private', text: 'I spent $800 on seeds.', visibility: 'private'}, {...host, principal: 'owner'});
    for (const name of ['warmIndexes', 'recall', 'stats', 'listStaleProcedures']) t.mock.method(engine, name);
    return engine;
}

function verifyPack(pack, preset) {
    assert.equal(pack.trace.budgetTokens, preset === 'hyper-v2' ? 12000 : 4000);
    assert.equal(pack.trace.vectorIndex, 'exact-int8');
    assert.equal(pack.trace.ledger.included, true);
    assert.ok(pack.trace.ledger.sections.includes('sum'));
    assert.equal(pack.ledger.numericAggregations.sums[0].total, 15);
    assert.deepEqual(pack.ledger.sourceIds, ['receipt']);
    assert.equal(pack.abstention.shouldAbstain, false);
    assert.doesNotMatch(JSON.stringify(pack), /spent \$(800|900)/);
}

test('MCP preserves 7+3 pagination, validates v1 options and warms the bound view', async t => {
    const engine = await fixture(t);
    const handle = createMcpHandler(engine, host);
    const rpc = (method, params) => handle({jsonrpc: '2.0', id: 1, method, params});
    const call = (name, args) => rpc('tools/call', {name: 'memory_' + name, arguments: args});
    await rpc('initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'test', version: '1'}});
    await handle({jsonrpc: '2.0', method: 'notifications/initialized'});
    const first = (await rpc('tools/list')).result;
    const second = (await rpc('tools/list', {cursor: first.nextCursor})).result;
    assert.deepEqual(first.tools.map(t => t.name), ['memory_ingest', 'memory_recall', 'memory_reflect', 'memory_expand',
        'memory_consolidate', 'memory_branch', 'memory_feedback']);
    assert.deepEqual(second.tools.map(t => t.name), ['memory_invalidate', 'memory_timeline', 'memory_stats']);
    assert.equal(second.nextCursor, undefined);
    const fields = first.tools[1].inputSchema.properties;
    assert.deepEqual(fields.preset.enum, ['compact', 'balanced', 'deep']);
    assert.deepEqual(fields.memoryPreset.enum, ['fast-v2', 'fast-v3', 'hyper', 'hyper-v2']);
    for (const key of Object.keys(flags)) {
        assert.equal(fields[key].type, 'boolean');
        assert.equal((await call('recall', {query, [key]: 'true'})).error.code, -32602);
    }
    for (const [name, args] of [['recall', {query, memoryPreset: 'typo'}], ['stats', {persistCache: 1}],
        ['consolidate', {mode: 'warm', units: []}], ['consolidate', {mode: 'warm', principal: 'owner'}],
        ['consolidate', {mode: 'observe', structured: 1}], ['consolidate', {mode: 'observe', preserveListSummary: null}]]) {
        assert.equal((await call(name, args)).error.code, -32602);
    }
    const result = (await call('consolidate', {mode: 'observe', ...observe})).result.structuredContent;
    assert.equal(result.summaries[0].observation.kind, observed.kind);
    for (const memoryPreset of ['fast-v3', 'hyper-v2']) {
        const reply = (await call('recall', {query, memoryPreset, ...flags})).result;
        verifyPack(reply.structuredContent, memoryPreset);
        assert.deepEqual(engine.recall.mock.calls.at(-1).arguments, [query, {...host, memoryPreset, ...flags}]);
    }
    assert.equal((await call('stats', {persistCache: false})).result.structuredContent.events.active, 2);
    assert.deepEqual(engine.stats.mock.calls[0].arguments, [{...host, persistCache: false}]);
    assert.deepEqual((await call('consolidate', {mode: 'warm'})).result.structuredContent, warm);
    assert.deepEqual(engine.warmIndexes.mock.calls.map(c => c.arguments), [[host]]);
});

test('HTTP authenticates warm, binds identity and forwards v1 observation, inspection and recall options', async t => {
    const engine = await fixture(t);
    const server = await startHttpServer(engine, {...host, apiKey: 'garden-token'});
    t.after(() => server.close());
    const base = await server.start();
    const call = async (path, body, status = 200, token = 'garden-token') => {
        const response = await fetch(base + '/v1/' + path, {method: body === undefined ? 'GET' : 'POST',
            headers: {'content-type': 'application/json', authorization: 'Bearer ' + token}, body: JSON.stringify(body)});
        const result = await response.json();
        assert.equal(response.status, status, path + ' ' + JSON.stringify(result));
        return result;
    };
    await call('warm', {}, 401, 'invalid');
    await call('warm', undefined, 405);
    for (const payload of [{principal: 'owner'}, {namespace: 'outside'}, {branch: ''}, {persistCache: false}, {knownAt: 'bad'}]) {
        await call('warm', payload, 400);
    }
    await call('warm', {branch: 'unknown'}, 404);
    await call('observe', {...observe, structured: 'true'}, 400);
    await call('observe', {...observe, principal: 'owner'}, 400);
    await call('recall', {query, ann: 1}, 400);
    await call('recall', {query, memoryPreset: 'future'}, 400);
    await call('stats?persistCache=1', undefined, 400);
    assert.deepEqual((await call('observe', observe)).summaries[0].observation,
        {sessionId: 'catalog', kind: observed.kind, entities: observed.entities});
    for (const memoryPreset of ['fast-v3', 'hyper-v2']) {
        const pack = await call('recall', {query, memoryPreset, ...flags});
        verifyPack(pack, memoryPreset);
        assert.equal(pack.trace.hyper.includedObservations, 1);
        assert.deepEqual(engine.recall.mock.calls.at(-1).arguments, [query, {...host, memoryPreset, ...flags}]);
    }
    assert.equal((await call('stats?persistCache=false')).events.active, 2);
    assert.deepEqual(engine.stats.mock.calls[0].arguments, [{...host, persistCache: false}]);
    assert.deepEqual(await call('procedures/stale?persistCache=true'), {procedures: []});
    assert.deepEqual(engine.listStaleProcedures.mock.calls[0].arguments, [{...host, persistCache: true}]);
    assert.deepEqual(await call('warm', {}), warm);
    assert.deepEqual(engine.warmIndexes.mock.calls.at(-1).arguments, [host]);
    assert.deepEqual(await call('warm', {branch: 'main', asOf: 42}), warm);
    assert.deepEqual(engine.warmIndexes.mock.calls.at(-1).arguments, [{...host, branch: 'main', asOf: 42}]);
});

const cli = 'src/cli.mjs';
const environment = {...process.env, MEMORY_NAMESPACE: 'garden', MEMORY_BRANCH: 'main', MEMORY_PRINCIPAL: 'reader',
    MEMORY_OBSERVER_KEY: '', MEMORY_OBSERVER_MODEL: 'offline', MEMORY_CONSOLIDATION_KEY: ''};

test('CLI recalls and warms SQLite across processes, supports overrides and rejects malformed flags', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ulm-v1-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const env = {...environment, MEMORY_DB: join(dir, 'db.sqlite')};
    const invoke = async (...args) => (await run(process.execPath, [cli, ...args], {env, timeout: 30000})).stdout;
    const json = async (...args) => JSON.parse(await invoke(...args, '--json'));
    const help = await invoke('--help');
    for (const name of ['warm', 'fast-v3', 'hyper-v2', '--structured', '--preserve-list-summary', '--ann',
        '--assistant-full-reveal', '--bridge-expansion', '--evidence-ledger']) assert.ok(help.includes(name), name);
    await invoke('ingest', '--id', payment.id, '--text', payment.text);
    const fast = await json('recall', query, '--preset', 'fast-v3', '--evidence-ledger', '--assistant-full-reveal',
        '--bridge-expansion', '--calibrated-abstention', '--procedural-framing', '--ann');
    verifyPack(fast, 'fast-v3');
    assert.equal(fast.trace.hyper, undefined);
    const hyper = await json('recall', query, '--preset', 'hyper-v2', '--l1-zoom-in', '--l1-dense-ranking', '--no-ann');
    verifyPack(hyper, 'hyper-v2');
    assert.deepEqual(hyper.trace.hyper.zoomedSourceIds, []);
    const off = await json('recall', query, '--preset', 'fast-v3', '--no-evidence-ledger', '--no-calibrated-abstention');
    assert.equal(off.ledger, undefined);
    assert.equal(off.abstention, undefined);
    await invoke('branch', 'fork', '--name', 'draft');
    assert.deepEqual(await json('warm', '--branch', 'draft'), warm);
    assert.match(await invoke('warm'), /garden\/main.*procedure graph/);
    assert.equal((await json('stats', '--no-persist-cache')).events.active, 1);
    for (const args of [['recall', query, '--preset', 'typo'], ['recall', query, '--ann=1'], ['warm', '--branch', 'absent'],
        ['warm', '--principal', 'owner'], ['observe', '--structured=false'], ['recall', query, '--bridge-expansion', 'false']]) {
        await assert.rejects(invoke(...args), error => error.code === 1 && /ulm:/.test(error.stderr));
    }
});

test('CLI observe and consolidate send the structured schema and retained list to a local observer', async t => {
    const requests = [];
    const endpoint = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        requests.push(JSON.parse(body));
        const content = JSON.stringify({observations: [observed]});
        res.end(JSON.stringify({choices: [{message: {content}}]}));
    });
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    t.after(() => new Promise(resolve => endpoint.close(resolve)));
    const dir = await mkdtemp(join(tmpdir(), 'ulm-v1-observe-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const env = {...environment, MEMORY_DB: join(dir, 'db.sqlite'),
        MEMORY_OBSERVER_URL: 'http://127.0.0.1:' + endpoint.address().port};
    const invoke = async (...args) => JSON.parse((await run(process.execPath, [cli, ...args], {env, timeout: 30000})).stdout);
    for (const [i, args] of [['observe'], ['consolidate', '--mode', 'observe']].entries()) {
        await invoke('ingest', '--session', 'catalog' + i, '--role', 'assistant', '--text', list + '\n' + i);
        const result = await invoke(...args, '--session', 'catalog' + i, '--structured', '--preserve-list-summary', '--json');
        assert.equal(result.summaries[0].observation.kind, observed.kind);
        assert.ok(requests[i].response_format.json_schema.schema.properties.observations.items.properties.kind);
        assert.match(JSON.parse(requests[i].messages[1].content).turns[0].text, /^\[12 items\]/);
    }
});

test('ulm serve applies fast-v3 without an observer and hyper-v2 without a write pass', async () => {
    for (const preset of ['fast-v3', 'hyper-v2']) {
        const child = spawn(process.execPath, [cli, 'serve', '--preset', preset, '--port', '0', '--db', ':memory:', '--api-key', 'test'],
            {env: {...environment, MEMORY_OBSERVER_URL: preset === 'fast-v3' ? 'invalid-observer' : 'http://127.0.0.1:1'}});
        const exit = once(child, 'close');
        const lines = createInterface({input: child.stdout});
        try {
            const [url] = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(20000)}),
                exit.then(() => { throw new Error('serve exited early for ' + preset); })]);
            const call = async (path, args) => {
                const response = await fetch(url + '/v1/' + path, {method: 'POST', body: JSON.stringify(args),
                    headers: {'content-type': 'application/json', authorization: 'Bearer test'}});
                assert.equal(response.status, 200);
                return response.json();
            };
            await call('ingest', payment);
            assert.deepEqual(await call('warm', {}), warm);
            verifyPack(await call('recall', {query}), preset);
        } finally {
            lines.close();
            child.kill();
            await exit;
        }
    }
});
