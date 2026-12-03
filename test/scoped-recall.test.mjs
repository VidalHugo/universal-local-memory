import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {IndexedDBAdapter, InMemoryAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {createMcpHandler} from '../src/mcp/server.mjs';
import {countTokens} from '../src/core/tokenizer/count.mjs';
import {countTokens as reference} from 'gpt-tokenizer/encoding/o200k_base';

const procedure = {kinds: ['procedure'], scopeContext: {lane: 'lagoon'}, budget: 9000};
const stores = {memory: () => new InMemoryAdapter(), sqlite: () => new SQLiteAdapter(),
    indexedDB: () => IndexedDBAdapter.open(crypto.randomUUID())};
for (const [name, open] of Object.entries(stores)) {
    test(name + ' freezes procedural closures and feedback at fork, including snapshot replay', async t => {
        let now = 100;
        const storage = await open(), target = await open();
        t.after(() => storage.close?.());
        t.after(() => target.close?.());
        const engine = new MemoryEngine({storage, clock: () => now});
        await engine.ingest({id: 'rule', text: 'Read the counter at noon'});
        await engine.consolidate({units: [{id: 'r', kind: 'fact', content: 'Read at noon', sourceIds: ['rule']},
            {id: 'p', kind: 'procedure', content: 'Read the counter', scopeConditions: {lane: 'lagoon'},
                dependsOn: ['r'], sourceIds: ['rule']}]});
        const q = (e, options) => e.recall('counter', {...procedure, ...options});
        const before = await q(engine);
        assert.equal(before.procedures[0].status, 'fresh');
        await engine.fork({branch: 'field'});
        now += 1;
        await engine.consolidate({units: [{id: 'later', kind: 'fact', content: 'Read at dusk', sourceIds: ['rule']}],
            closures: [{id: 'r', by: 'later'}]});
        assert.equal((await q(engine)).procedures.length, 0);
        const stale = await q(engine, {includeStale: true});
        assert.equal(stale.procedures[0].staleReasons[0].replacedBy, 'later');
        assert.equal((await q(engine, {branch: 'field'})).procedures[0].status, 'fresh');
        assert.equal((await q(engine, {knownAt: 100})).procedures[0].status, 'fresh');
        assert.equal((await q(engine, {asOf: 100})).procedures[0].status, 'fresh');
        await engine.recordFeedback(['p'], {branch: 'field', id: 'out', success: false, scope: {lane: 'lagoon'}});
        assert.equal((await q(engine, {branch: 'field'})).procedures[0].feedbackStats.failureCount, 1);
        assert.equal((await q(engine, {branch: 'field', knownAt: 100})).procedures[0].feedbackStats.failureCount, 0);
        assert.equal((await q(engine, {includeStale: true})).procedures[0].feedbackStats.failureCount, 0);
        const snapshot = await engine.exportSnapshot({full: true});
        const imported = new MemoryEngine({storage: target, clock: () => now});
        await imported.importSnapshot(JSON.parse(JSON.stringify(snapshot)));
        for (const options of [{branch: 'field'}, {asOf: 100}, {includeStale: true}]) {
            // Planner cache warmth is local to this engine instance.
            await q(imported, options);
            await q(engine, options);
            assert.deepEqual(await q(imported, options), await q(engine, options));
        }
        assert.deepEqual((await engine.diff({right: 'field'})).right.map(event => event.id), ['out']);
        const delta = await engine.diff({right: 'field', procedural: true});
        assert.equal(delta.procedures.left[0].status, 'stale');
        assert.equal(delta.procedures.right[0].status, 'fresh');
    });
}

test('scope conflicts and kind filters constrain evidence, context budgets and MCP feedback', async () => {
    const engine = new MemoryEngine({clock: () => 300});
    await engine.ingest([{id: 'a', text: 'stamp the transfer'}, {id: 'b', text: 'wrong lane'},
        {id: 's', text: 'archival canary', visibility: {readers: ['staff']}}]);
    const row = (id, lane, source) => ({id, kind: 'procedure', scopeConditions: {lane}, content: 'stamp ' + source, sourceIds: [source]});
    await engine.consolidate({principal: 'staff', units: [row('safe', 'lagoon', 'a'), row('wrong', 'hill', 'b'), row('secret', 'lagoon', 's')]});
    const handle = createMcpHandler(engine);
    const request = (id, method, params) => handle({id, method, params, jsonrpc: '2.0'});
    await request(0, 'initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'test', version: '1'}});
    await request(undefined, 'notifications/initialized');
    const call = (name, args) => request(1, 'tools/call', {name: 'memory_' + name, arguments: args});
    const args = {memoryIds: ['safe'], id: 'vote', success: true, scope: {lane: 'lagoon'}};
    const vote = await call('feedback', args);
    assert.deepEqual(await call('feedback', args), vote);
    assert.equal(vote.result.structuredContent.event.id, 'vote');
    for (const invalid of [{principal: 'staff'}, {reward: 2}, {scope: {lane: {id: 1}}}, {memoryIds: []}]) {
        assert.equal((await call('feedback', {...args, ...invalid})).error.code, -32602);
    }
    assert.equal((await call('feedback', {...args, id: 'x', memoryIds: ['secret']})).result.isError, true);
    const pack = (await call('recall', {query: 'stamp', ...procedure, budgetTokens: 80})).result.structuredContent;
    assert.deepEqual(pack.procedures.map(row => row.id), ['safe']);
    assert.equal(pack.procedures[0].feedbackStats.successCount, 1);
    assert.deepEqual(pack.provenance.safe, ['a']);
    assert.equal(pack.trace.contextTokens, reference(pack.contextText));
    assert.ok(!JSON.stringify(pack).includes('canary'));
    assert.ok(!pack.contextText.includes('wrong'));
    assert.deepEqual((await engine.recall('stamp', {...procedure, kinds: []})).procedures, []);
    for (const options of [{includeStale: 1}, {kinds: 'procedure'}, {scopeContext: {lane: []}}]) {
        await assert.rejects(engine.recall('stamp', options));
    }
    const tiny = await engine.recall('stamp', {...procedure, budgetTokens: 1});
    assert.ok(tiny.shouldAbstain);
    const mixed = await engine.recall('stamp', {scopeContext: {lane: 'lagoon'}, budget: 2000});
    assert.deepEqual(mixed.procedures.map(row => row.id), ['safe']);
    assert.ok(!mixed.l2Evidence.some(row => row.sourceId === 'b' || row.sourceId === 'vote'));
});

test('built-in counter agrees with the Stage 3 o200k reference across scripts and binary merges', () => {
    const texts = ['\r\n   ', '🪶中文兼容性①📬', "We’VE, code_λ. It\'s 123456", '\ud800x\udc00',
        'a'.repeat(3000), '🎉'.repeat(299), 'क़ानून', 'Ἑλλάς', '\u{11F03}\u{1C89}', '\u2028\u0085'];
    let seed = 33;
    for (let i = 0; i < 80; i++) {
        let sample = '';
        for (let j = 0; j < 30; j++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            sample += String.fromCodePoint(seed % 0x110000);
        }
        texts.push(sample);
    }
    for (const text of texts) assert.equal(countTokens(text), reference(text));
    assert.throws(() => countTokens('<|im_end|>'), /special token/);
});

test('projected snapshots retain source invalidation history without retaining erased text', async () => {
    let now = 10;
    const engine = new MemoryEngine({clock: () => now});
    await engine.ingest([{id: 'log', text: 'measure'}, {id: 'base', text: 'erased text - old'}]);
    await engine.consolidate({units: [{id: 'reader', kind: 'procedure', content: 'measure', sourceIds: ['log'],
        dependsOn: [{kind: 'source', id: 'base'}]}]});
    now = 20;
    await engine.ingest({id: 'revision', text: 'erased text - next', replaces: 'base'});
    now = 30;
    await engine.invalidate('base');
    const backup = await engine.exportSnapshot();
    assert.ok(!JSON.stringify(backup).includes('erased text'));
    const restored = new MemoryEngine({clock: () => now});
    await restored.importSnapshot(backup);
    for (const knownAt of [10, 20, 30]) {
        const opts = {knownAt};
        assert.deepEqual(await restored.listStaleProcedures(opts), await engine.listStaleProcedures(opts));
    }
    assert.deepEqual(await restored.expand(['base', 'revision'], {history: true, knownAt: 20}), []);
    const earlier = await engine.exportSnapshot({knownAt: 10});
    assert.ok(!JSON.stringify(earlier).includes('revision'));
    await assert.rejects(engine.ingest({text: 'fake', metadata: {memoryType: 'feedback'}}), /recordFeedback/);
});
