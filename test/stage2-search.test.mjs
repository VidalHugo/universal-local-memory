import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, InMemoryAdapter, SQLiteAdapter, IndexedDBAdapter} from '../src/core/node.mjs';
import {createReranker} from '../src/adapters/reranker.mjs';

const base = {retrievalStage: 'S2-D', semantic: false, graph: false, budgetTokens: 200, limit: 1};
const scorers = candidates => candidates.map(({id}, i) => ({id, score: 1 / (1 + i)}));

test('Cohere/Jina and OpenAI-compatible reranking map only submitted document indexes', async () => {
    const docs = [{id: 'a', text: 'given A'}, {id: 'b', text: 'given B'}];
    for (const [endpoint, payload] of [
        ['https://rerank.example/v2/rerank', {results: [{index: 1, relevance_score: 0.91}]}],
        ['http://localhost:9999/v1/rerank', {data: [{index: 1, score: 0.91}]}]
    ]) {
        const entries = payload.results ?? payload.data;
        entries.push({index: -1, score: 1}, {index: 8, score: 1, id: 'forged'}, {id: 'outside', score: 1});
        const rerank = createReranker({endpoint, model: 'test-model', apiKey: 'test', fetcher: async (url, options) => {
            assert.equal(url.toString(), endpoint);
            assert.equal(options.method, 'POST');
            assert.equal(options.headers.authorization, 'Bearer test');
            assert.deepEqual(JSON.parse(options.body), {model: 'test-model', query: 'test query', documents: ['given A', 'given B'], top_n: 2});
            return Response.json(payload);
        }});
        assert.deepEqual(await rerank({query: 'test query', candidates: docs}), [{id: 'b', score: 0.91}]);
        assert.deepEqual(await rerank({query: 'test query', candidates: []}), []);
    }
});

test('remote failures, timeouts and all-forged scores fall back to in-scope fusion in the SDK', async () => {
    const seen = [];
    const fetchers = [
        async () => Response.json({}, {status: 503}),
        async () => Response.json({results: [{index: 5000, relevance_score: 1}]}),
        async (_, {signal}) => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        })
    ];
    for (const fetcher of fetchers) {
        const engine = new MemoryEngine({reranker: createReranker({timeoutMs: 10, fetcher: (url, opts) => {
            seen.push(JSON.parse(opts.body).documents);
            return fetcher(url, opts);
        }})});
        await engine.ingest([{id: 'x', text: 'Fresco hall registration.'},
            {id: 'z', text: 'Fresco restricted password.', visibility: 'private'}], {principal: 'staff'});
        const pack = await engine.recall('Fresco', {...base, retrievalStage: 'S2-C', rerankTimeoutMs: 100});
        assert.equal(pack.trace.reranker, 'fallback');
        assert.deepEqual(pack.l2Evidence.map(row => row.sourceId), ['x']);
    }
    assert.ok(seen.length === 3 && seen.every(docs => docs.length === 1 && !docs.join(' ').includes('restricted')));
});

test('exactly one entity-directed second round reaches new evidence and keeps ACL filtering on both rounds', async () => {
    const submitted = [];
    const ranker = async ({query, candidates}) => {
        submitted.push({query, ids: candidates.map(c => c.sourceId), text: candidates.map(c => c.text)});
        return candidates.map(c => ({id: c.id, score: c.sourceId === 'answer' ? 0.99 : 0.8}));
    };
    const memory = new MemoryEngine({reranker: ranker});
    await memory.ingest([{id: 'seed', sessionId: 'night', text: 'The nightshift was transferred to Azurion.'},
        {id: 'answer', sessionId: 'supply', text: 'Azurion supplies neodymium from the quarry.'},
        {id: 'private', sessionId: 'secret', text: 'Azurion imports QUARTZ-CANARY.', visibility: 'private'}], {principal: 'staff'});
    await memory.consolidate({entities: [{id: 'hub', canonicalName: 'Azurion', sourceIds: ['seed']}]});
    await memory.consolidate({principal: 'staff', entities: [{id: 'secret-hub', canonicalName: 'QUARTZ-CANARY', sourceIds: ['private']}]});
    const opts = {...base, expandNeighbors: 0, limit: 2, explain: true};
    const once = await memory.recall('nightshift', {...opts, hop2: false});
    assert.equal(once.trace.hops, 1);
    assert.deepEqual(once.l2Evidence.map(row => row.sourceId), ['seed']);
    submitted.length = 0;
    const twice = await memory.recall('nightshift', opts);
    assert.equal(twice.trace.hops, 2);
    assert.equal(twice.trace.bridgeQueries.length, 1);
    assert.ok(twice.trace.bridgeQueries[0].includes('Azurion'));
    assert.ok(twice.trace.newHopCandidates >= 1);
    assert.ok(twice.l2Evidence.some(row => row.sourceId === 'answer'));
    assert.equal(twice.trace.primarySourceIds[0], 'answer');
    assert.equal(submitted.length, 2);
    assert.ok(submitted.every(batch => batch.query === 'nightshift'));
    assert.deepEqual(submitted[0].ids, ['seed']);
    assert.ok(!JSON.stringify([twice, submitted]).includes('QUARTZ-CANARY'));
});

const storageFactories = [
    ['memory', async () => new InMemoryAdapter()],
    ['SQLite', async () => new SQLiteAdapter()],
    ['IndexedDB', () => IndexedDBAdapter.open('stage2-window-' + crypto.randomUUID())]
];

for (const [name, open] of storageFactories) test(name + ' expands only literal authorized ±1 turns within branch and accounts for exact rendered tokens', async t => {
    const storage = await open();
    t.after(() => storage.close?.());
    const engine = new MemoryEngine({storage, reranker: ({candidates}) => scorers(candidates)});
    const input = (id, text, sessionId = 'work', extras = {}) => ({id, text, sessionId, speaker: '陆舟', ...extras});
    await engine.ingest([
        input('side', 'boundary', 'other'),
        input('prev', '准备好了。'),
        input('focus', 'telescope signal acquisition'),
        input('next', '已确认收到。'),
        input('private', 'PRIVATE-CANARY', 'work', {visibility: 'private'}),
        input('after-hidden', 'bioluminescence splice'),
        input('erased', 'ERASED-CANARY'),
        input('after-erased', 'astronomy agenda'),
        input('off-session', 'unrelated', 'other')
    ], {principal: 'staff'});
    await engine.invalidate('erased');
    await engine.fork({branch: 'other-branch'});
    await engine.ingest(input('fork-only', 'forked-satellite'), {branch: 'other-branch'});
    const opts = {...base, hop2: false, expandNeighbors: 1};
    const central = await engine.recall('telescope', opts);
    assert.deepEqual(central.trace.primarySourceIds, ['focus']);
    assert.deepEqual(central.l2Evidence.filter(row => row.neighborOf === 'focus').map(row => row.sourceId), ['prev', 'next']);
    assert.equal(central.trace.contextTokens, countTokens(central.contextText));
    assert.equal(central.trace.contextBytes, Buffer.byteLength(central.contextText));
    assert.ok(central.trace.contextTokens <= opts.budgetTokens);
    assert.ok(central.contextText.includes('陆舟'));
    const noWindow = await engine.recall('telescope', {...opts, expandNeighbors: 0});
    assert.deepEqual(noWindow.l2Evidence.map(row => row.sourceId), ['focus']);
    const privateBoundary = await engine.recall('bioluminescence', opts);
    assert.deepEqual(privateBoundary.l2Evidence.map(row => row.sourceId), ['after-hidden']);
    assert.ok(!JSON.stringify(privateBoundary).includes('PRIVATE-CANARY'));
    assert.ok(!JSON.stringify(privateBoundary).includes('ERASED-CANARY'));
    const forkBoundary = await engine.recall('forked-satellite', {...opts, branch: 'other-branch'});
    assert.deepEqual(forkBoundary.l2Evidence.map(row => row.sourceId), ['fork-only']);
    const sessionBoundary = await engine.recall('boundary', opts);
    assert.ok(sessionBoundary.l2Evidence.every(row => ['side', 'off-session'].includes(row.sourceId)));
    assert.ok(!JSON.stringify(await engine.recall('forked-satellite', opts)).includes('"fork-only"'));
    const tight = await engine.recall('telescope', {...opts, budgetTokens: 40, budgetBytes: 80});
    assert.ok(tight.contextText.includes('telescope'));
    assert.ok(countTokens(tight.contextText) <= 40 && Buffer.byteLength(tight.contextText) <= 80);
});
