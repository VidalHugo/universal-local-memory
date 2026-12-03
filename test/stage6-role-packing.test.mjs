import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, InMemoryAdapter, SQLiteAdapter, IndexedDBAdapter} from '../src/core/node.mjs';
import {diversify, sessionPolicy} from '../src/core/session-retrieval.mjs';
import {assistantWindows} from '../src/core/role-packing.mjs';
import {createReranker} from '../src/adapters/reranker.mjs';

const adapters = [['memory', () => new InMemoryAdapter()], ['sqlite', () => new SQLiteAdapter()],
    ['indexedDB', () => IndexedDBAdapter.open(crypto.randomUUID())]];
const at = Date.parse('2023-05-14T22:00:00Z');
const options = {retrievalStage: 'S2-D', roleAwarePacking: true, temporalHeaders: true, semantic: false, graph: false,
    budgetTokens: 700, limit: 1, expandNeighbors: 0, hop2: false, referenceTime: '2023-05-30'};
const turn = (id, role, text, sessionId = 'one', extra) => ({id, role, text, sessionId, occurredAt: at, ...extra});
const text = 'Start here. ' + 'A helpful introduction and general advice. '.repeat(24) + 'Sapphire flux was 347. ' +
    'More generic detail. '.repeat(30) + 'A second sapphire flux measured 981. ' + 'Routine details. '.repeat(30) + 'Final anchor.';
const sourceRows = pack => [...pack.l2Evidence, ...pack.historicalStates.filter(row => row.sourceId)];
async function exact(engine, pack, scope = {}) {
    assert.equal(countTokens(pack.contextText), pack.trace.contextTokens);
    assert.equal(Buffer.byteLength(pack.contextText), pack.trace.contextBytes);
    assert.ok(pack.trace.contextTokens <= pack.trace.budgetTokens && pack.trace.contextBytes <= pack.trace.budget);
    const events = new Map((await engine.expand([...new Set(sourceRows(pack).map(r => r.sourceId))],
        {...scope, history: true})).map(event => [event.id, event]));
    for (const row of sourceRows(pack)) {
        assert.equal(events.get(row.sourceId).text.slice(row.start, row.end), row.text);
        assert.deepEqual(pack.provenance[row.sourceId], [row.sourceId]);
    }
}

for (const [name, open] of adapters) test(name + ' preserves adjacent user evidence and verbatim assistant windows under both budgets', async t => {
    const storage = await open(), engine = new MemoryEngine({storage, clock: () => at + 50});
    t.after(() => storage.close?.());
    const premise = 'Yesterday I paid $38.50. Last Sunday I bought four. 上周三付款。';
    await engine.ingest([turn('payment', 'user', premise), turn('result', 'assistant', text)]);
    const pack = await engine.recall('sapphire flux', {...options, assistantThresholdTokens: 64});
    assert.deepEqual(pack.trace.primarySourceIds, ['result']);
    assert.equal(pack.l2Evidence.find(row => row.sourceId === 'payment').text, premise);
    assert.ok(pack.l2Evidence.filter(row => row.sourceId === 'result').length >= 3);
    for (const phrase of ['16d before ref 2023-05-30', '347', '981', 'Start here', 'Final anchor',
        'Yesterday = 2023-05-13', 'Last Sunday = 2023-05-07', '上周三 = 2023-05-03']) assert.ok(pack.contextText.includes(phrase), phrase);
    await exact(engine, pack);
    for (const budgetBytes of [1, 100, 220, 360]) {
        const tight = await engine.recall('sapphire flux', {...options, budgetBytes});
        if (tight.l2Evidence.some(row => row.sourceId === 'result')) assert.ok(tight.l2Evidence.some(row => row.sourceId === 'payment'));
        await exact(engine, tight);
    }
    const restored = new MemoryEngine({clock: () => at + 50});
    await restored.importSnapshot(await engine.exportSnapshot({full: true}));
    assert.equal((await restored.recall('sapphire flux', {...options, assistantThresholdTokens: 64})).contextText, pack.contextText);
});

test('antecedents respect physical adjacency, branch forks, both clocks, ACL and erasure', async () => {
    let now = at;
    const engine = new MemoryEngine({clock: () => now});
    await engine.ingest(turn('out-of-session', 'user', 'Other session canary', 'other'));
    await engine.ingest(turn('unrelated', 'user', 'Public predecessor canary'));
    await engine.ingest(turn('private', 'user', 'Private premise', 'one', {visibility: 'private'}), {principal: 'owner'});
    await engine.ingest(turn('reply', 'assistant', 'Azurite'));
    await engine.fork({branch: 'side'});
    now += 300;
    await engine.ingest(turn('future', 'user', 'Future premise', 'one', {occurredAt: now + 500}));
    await engine.ingest(turn('next', 'assistant', 'Peridot'));
    const recall = (q, opts) => engine.recall(q, {...options, temporal:false, ...opts});
    assert.match((await recall('Azurite', {principal:'owner'})).contextText, /Private premise/);
    assert.doesNotMatch((await recall('Azurite')).contextText, /Private premise|predecessor canary|Other session/);
    assert.doesNotMatch((await recall('Peridot', {asOf:now})).contextText, /Future premise/);
    assert.doesNotMatch((await recall('Peridot', {knownAt:at})).contextText, /Peridot|Future premise/);
    assert.doesNotMatch((await recall('Peridot', {branch:'side'})).contextText, /Peridot|Future premise/);
    await engine.ingest(turn('inherited', 'user', 'Inherited premise', 'fork-session'));
    await engine.fork({branch:'continuation'});
    await engine.ingest(turn('main-only', 'user', 'Post-fork canary', 'fork-session'));
    await engine.ingest(turn('fork-reply', 'assistant', 'Kyanite', 'fork-session'), {branch:'continuation'});
    const forkReply = await recall('Kyanite', {branch:'continuation'});
    assert.match(forkReply.contextText, /Inherited premise/);
    assert.doesNotMatch(forkReply.contextText, /Post-fork canary/);
    await engine.invalidate('private', {principal:'owner'});
    assert.doesNotMatch((await recall('Azurite', {principal:'owner'})).contextText, /Private premise|predecessor canary/);
    const none = await recall('unknownquasar');
    assert.ok(none.shouldAbstain);
});

test('a diversified shortlist survives lexical truncation and reaches the cross-encoder before final routing', async () => {
    const batches = [];
    const engine = new MemoryEngine({reranker: ({candidates}) => {
        batches.push(candidates.map(c => c.sourceId));
        return candidates.map(c => ({id: c.id, score: c.sourceId.startsWith('n') ? 0.99 : 0.71}));
    }});
    const rows = Array.from({length: 94}, (_,i) => turn('n'+i, 'user', 'Violet violet violet.', 'busy'));
    for (let i = 0; i < 8; i++) rows.push(turn('r'+i, 'user', 'We bought violet for a crate of mixed textiles.', 'other'+i));
    await engine.ingest(rows);
    const pack = await engine.recall('How many violet?', {...options, limit: 5, sessionDiversity: true, adaptiveDepth: true,
        temporal: false, maxSessions: 9, sessionSeats: 2, budgetTokens: 1000, temporalHeaders: false});
    assert.equal(pack.trace.queryPlan.intent, 'aggregation_count');
    assert.equal(pack.trace.sessionSelection.depth, 10);
    assert.equal(pack.trace.sessionSelection.sessions, 9);
    assert.equal(batches.length, 1);
    for (let i = 0; i < 8; i++) {
        assert.ok(batches[0].includes('r'+i));
        assert.ok(pack.trace.primarySourceIds.includes('r'+i));
    }
    await exact(engine, pack);
});

test('role guard handles dense Unicode, empty matches, date sign, manual routing and options', async () => {
    const event = {text:'🙂 铜线 '.repeat(110) + ' END'};
    const spans = assistantWindows(event, new Map(), {start:0,end:8}, 29, countTokens);
    assert.ok(spans.length >= 2 && spans.every(s => event.text.slice(s.start,s.end).isWellFormed()));
    assert.deepEqual(assistantWindows({text:'ok'}, new Map(), {start:0,end:2}, 9, countTokens), [{start:0,end:2}]);
    const engine = new MemoryEngine();
    await engine.ingest(turn('later','user','Marble two weeks ago. 两周前拿到。In one week we reorder. Last week was busy.'));
    const pack = await engine.recall('marble', {...options,roleAwarePacking:false,referenceTime:at-86400000});
    assert.match(pack.contextText,/1d after ref 2023-05-13/);
    assert.match(pack.contextText,/two weeks ago = 2023-04-30/);
    assert.match(pack.contextText,/两周前 = 2023-04-30/);
    assert.match(pack.contextText,/In one week = 2023-05-21/);
    assert.match(pack.contextText,/Last week = 2023-05-01–2023-05-07/);
    assert.throws(() => sessionPolicy({intent:'general'},4,{sessionSeats:0}), /sessionSeats/);
    assert.throws(() => sessionPolicy({intent:'general'},4,{maxSessions:-1}), /maxSessions/);
    assert.deepEqual(diversify([1,2,3], 2, {sessions:2,seats:1}, () => null), [1,2]);
    await assert.rejects(engine.recall('marble', {...options,assistantThresholdTokens:0}), /positive/);
});

test('code containing token marker literals remains valid JSON reader data with verbatim offsets', async () => {
    const engine = new MemoryEngine();
    await engine.ingest(turn('literal','assistant','Sapphire example <|endoftext|>.'));
    const pack = await engine.recall('sapphire', {...options,temporalHeaders:false});
    assert.equal(JSON.parse(pack.contextText).at(-1), 'Sapphire example <|endoftext|>.');
    assert.equal(pack.l2Evidence[0].text, JSON.parse(pack.contextText).at(-1));
    await exact(engine, pack);
});

test('the CUDA HTTP adapter maps positional scores across batches larger than the service request limit', async () => {
    const sizes = [];
    const rank = createReranker({fetcher: async (_, init) => {
        const {documents, top_n} = JSON.parse(init.body);
        sizes.push(top_n);
        return Response.json({results: documents.map((text, index) => ({index, score: Number(text)})).reverse()});
    }});
    const candidates = Array.from({length:135}, (_, i) => ({id:'r'+i, text:String(i)}));
    const result = await rank({query:'any', candidates});
    assert.deepEqual(sizes,[64,64,7]);
    assert.equal(result.length,135);
    assert.ok(result.every(({id,score}) => id === 'r'+score));
});
