import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import 'fake-indexeddb/auto';
import {createMemory, InMemoryAdapter} from '../src/core/index.mjs';
import {createMemory as nodeMemory, createOpenAIEncoder, SQLiteAdapter} from '../src/core/node.mjs';

const backends = {memory: {}, sqlite: {db: ':memory:'}, indexedDB: {indexedDB: {name: 'sdk-' + crypto.randomUUID(), factory: indexedDB}}};
for (const [name, backend] of Object.entries(backends)) test(name + ' timeline and stats honor both clocks, ACL, forks and deletion', async t => {
    let now = 100;
    const {engine, close} = await createMemory({...backend, clock: () => now});
    t.after(close);
    assert.deepEqual((await engine.stats()).branches, ['main']);
    await engine.ingest([{id: 'one', text: 'Original address', occurredAt: 10, sessionId: 'a'},
        {id: 'public', text: 'Allowed', occurredAt: 10, sessionId: 'b'},
        {id: 'hidden', text: 'Secret', visibility: {readers: ['owner']}},
        {id: 'tmp', text: 'Erased', occurredAt: 10}]);
    await engine.ingest({id: 'one', text: 'Different tenant'}, {namespace: 'other'});
    await engine.fork({branch: 'saved'});
    now = 200;
    await engine.ingest({id: 'two', text: 'Current address', occurredAt: 20, replaces: 'one', sessionId: 'a'});
    const unit = (id, validFrom) => ({id, validFrom, content: id, kind: 'fact', sourceIds: ['public']});
    await engine.consolidate({units: [unit('early', 10), unit('late', 20),
        {id: 'rule', kind: 'procedure', content: 'Use early', sourceIds: ['public'], dependsOn: ['early'], validFrom: 10}],
    summaries: [{id: 'sum', topic: 'address', level: 0, content: 'Address', sourceIds: ['public']}],
    closures: [{id: 'early', by: 'late'}],
    entities: [{id: 'person', canonicalName: 'Ada', sourceIds: ['public']}],
    relations: [10, 20].map(i => ({id: 'r' + i, subjectId: 'person', predicate: 'home', objectText: 'House ' + i,
        validFrom: i, cardinality: 'one', sourceIds: ['public']}))});
    await engine.ingestTrajectory({id: 'run', task: 'Find address', outcome: 'success'});
    await engine.recordFeedback(['late'], {success: true});
    await engine.invalidate('tmp');
    const stats = await engine.stats();
    assert.deepEqual(stats.events, {active: 4, total: 7, tombstones: 1});
    assert.equal(stats.estimatedBytes > 0, true);
    assert.equal(stats.staleProcedures, (await engine.listStaleProcedures()).length);
    assert.equal(stats.staleProcedures, 1);
    assert.equal(stats.feedbackCount, 1);
    assert.deepEqual(stats.units, {total: 2, byKind: {fact: 1, procedure: 1}});
    assert.deepEqual(stats.summaries, {total: 1, L0: 1, L1: 0});
    assert.equal(stats.entities, 1);
    assert.equal(stats.relations, 1);
    assert.equal(stats.sessions, 3);
    assert.equal(Object.hasOwn(stats, 'pendingVectors'), false);
    assert.equal(Object.hasOwn(stats, 'pendingWindows'), false);
    assert.deepEqual(stats.branches, ['main', 'saved']);
    assert.equal((await engine.stats({principal: 'owner'})).events.active, 5);
    assert.equal((await engine.stats({branch: 'saved'})).staleProcedures, 0);
    assert.equal((await engine.stats({branch: 'saved'})).events.total, 3);
    assert.deepEqual((await engine.stats({knownAt: 110})).units, {total: 0, byKind: {}});
    const ids = async options => (await engine.timeline(options)).events.map(row => row.id);
    assert.deepEqual(await ids(), ['public', 'two']);
    assert.deepEqual(await ids({history: true}), ['one', 'public', 'two']);
    assert.deepEqual(await ids({asOf: 15}), ['one', 'public']);
    assert.deepEqual(await ids({knownAt: 110}), ['one', 'public']);
    assert.deepEqual(await ids({branch: 'saved'}), ['one', 'public', 'tmp']);
    assert.deepEqual(await ids({namespace: 'other'}), ['one']);
    assert.deepEqual(await ids({principal: 'owner', order: 'desc', limit: 1}), ['hidden']);
    assert.deepEqual(await ids({sessionId: 'a', from: 20, to: 20}), ['two']);
    assert.equal((await ids({includeProcedural: true})).length, 4);
    const {transitions} = await engine.timeline({history: true});
    assert.deepEqual(transitions.map(({kind, fromId, toId}) => [kind, fromId, toId]),
        [['relation', 'r10', 'r20'], ['source', 'one', 'two'], ['unit', 'early', 'late']]);
    assert.deepEqual((await engine.timeline({limit: 0})).transitions, []);
    assert.deepEqual((await engine.timeline({knownAt: 110})).transitions, []);
    assert.deepEqual((await engine.timeline({sessionId: 'b'})).transitions.map(row => row.kind), ['relation', 'unit']);
    for (const options of [{from: 20, to: 10}, {order: 'later'}, {history: 1}, {limit: -1}, {sessionId: ''}]) {
        await assert.rejects(engine.timeline(options));
    }
    const snapshot = await engine.exportSnapshot();
    await engine.importSnapshot(snapshot, {namespace: 'import'});
    assert.deepEqual((await engine.stats({namespace: 'import'})).events, stats.events);
});

test('a fork retains its learned procedure when the parent changes and repairs the manual', async t => {
    let now = 100;
    const {engine, close} = await createMemory({clock: () => now});
    t.after(close);
    await engine.ingest({id: 'manual', text: 'Use draft mode'});
    await engine.ingestTrajectory({id: 'run', task: 'Print receipt', outcome: 'success', steps: ['Use draft mode'],
        dependsOn: [{kind: 'source', id: 'manual'}]});
    await engine.consolidateProcedures();
    await engine.fork({branch: 'original'});
    now++;
    await engine.ingest({id: 'manual-2', replaces: 'manual', text: 'Use final mode'});
    assert.equal((await engine.stats()).staleProcedures, 1);
    assert.equal((await engine.stats({branch: 'original'})).staleProcedures, 0);
    now++;
    assert.equal((await engine.repairStaleProcedures()).repairedCount, 1);
    const timeline = await engine.timeline({history: true, includeProcedural: true});
    assert.ok(timeline.transitions.some(change => change.kind === 'unit'));
    const fork = await engine.timeline({branch: 'original', history: true, includeProcedural: true});
    assert.deepEqual(fork.events.map(event => event.id), ['manual', 'run']);
    assert.deepEqual(fork.transitions, []);
    assert.equal((await engine.stats({branch: 'original'})).units.byKind.procedure, 1);
});

test('fast preset supports borrowed storage and optional embedding without any write-time model calls', async t => {
    assert.equal(createMemory, nodeMemory);
    const storage = new InMemoryAdapter();
    let calls = 0;
    const encoder = {id: 'fixed', passages: async texts => { calls++; return texts.map(() => [1, 0]); }, query: () => [1, 0]};
    const {engine, close} = await createMemory({storage, encoder});
    t.after(close);
    await engine.ingest({id: 'a', text: 'Run the test'});
    await engine.ingest({id: 'unreadable', visibility: 'private', text: 'Do not index this'});
    // Legacy stores and imported snapshots may lack a saved passage index.
    await storage.transaction('readwrite', tx => tx.delete('branchPassages', JSON.stringify(['default', 'main']), '0000000000000001'));
    await engine.consolidate({units: [{kind: 'fact', id: 'fact', content: 'Run the test', generated: true, sourceIds: ['a']}]});
    assert.equal(calls, 0);
    assert.equal((await engine.stats()).pendingVectors, 2);
    assert.equal(await engine.indexPending({batchSize: 1}), 1);
    assert.equal((await engine.stats()).pendingVectors, 1);
    assert.equal(await engine.indexPending(), 1);
    assert.equal((await engine.stats()).pendingVectors, 0);
    assert.equal(calls, 2);
    await close();
    assert.equal((await storage.transaction('readonly', tx => tx.list('branches', 'default'))).length, 1);
});

test('sota factory connects structured completion, planner, reflector, reranker, encoder and independent SQLite cache', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ulm-sdk-'));
    const db = join(dir, 'memory.sqlite'), cacheDb = join(dir, 'cache.sqlite');
    const seen = new Set();
    const llm = {modelKey: 'test', async extract({schema}) {
        seen.add(Object.keys(schema.properties)[0]);
        return {text: JSON.stringify({units: [], triples: [], aliases: [], observations: [], inferences: []}), usage: {inputTokens: 2, outputTokens: 3}};
    }};
    const embedding = {id: 'test', query: () => [1], passages: texts => texts.map(() => [1])};
    let reranked = false;
    const reranker = async ({candidates}) => { reranked = true; return candidates.map(({id}) => ({id, score: 1})); };
    const options = {preset: 'sota', llm, embedding, reranker, cacheDb};
    try {
        for (const [index, path] of [db, ':memory:'].entries()) {
            const {engine, storage, close} = await createMemory({...options, db: path});
            try {
                assert.ok(storage instanceof SQLiteAdapter);
                await engine.ingest({id: 'a', text: 'Garden shed', occurredAt: 10});
                assert.equal((await engine.stats()).pendingWindows, 1);
                const {usage} = await engine.consolidate();
                assert.equal(usage.cacheHits, index);
                assert.equal((await engine.stats()).pendingWindows, 0);
                assert.equal(await engine.indexPending(), 1);
                const pack = await engine.recall('Where is the garden shed?');
                assert.equal(pack.trace.stage, 'S3-C');
                await engine.reflect('Where is the garden shed?', {reflectionMode: 'assisted'});
            } finally { await Promise.all([close(), close()]); }
            await assert.rejects(storage.transaction('readonly', tx => tx.list('events', 'default')));
        }
        assert.ok(seen.has('units'));
        assert.ok(seen.has('inferences'));
        assert.ok(reranked);
        const reopened = await createMemory({db});
        try { assert.equal((await reopened.engine.timeline()).events[0].id, 'a'); }
        finally { await reopened.close(); }
    } finally { await rm(dir, {recursive: true, force: true}); }
});

test('presets validate incompatible options and support local defaults and provider configuration', async () => {
    for (const options of [{preset: 'invalid'}, {storage: {}, db: ':memory:'}, {storage: {}}, {db: ''},
        {encoder: {}, embedding: {}}, {llm: {}}, {embedding: {id: 'x'}}, {embedding: {provider: 'other'}},
        {preset: 'sota', db: ':memory:', cacheDb: ':memory:', reflector: {}}]) await assert.rejects(createMemory(options));
    for (const options of [{}, {preset: 'sota'}, {indexedDB: true}, {indexedDB}, {indexedDB: 'named'},
        {preset: 'sota', llm: {model: 'llm'}, reflector: {model: 'reader'}, reranker: {}, planner: {plan() {}}},
        {embedding: {provider: 'openai', model: 'embed'}}]) {
        const {engine, close} = await createMemory(options);
        try { assert.equal((await engine.stats()).events.total, 0); }
        finally { await close(); }
    }
});

test('failed SQLite cache initialization releases both database handles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ulm-invalid-sqlite-'));
    try {
        const cacheDb = join(dir, 'invalid.sqlite');
        await writeFile(cacheDb, 'Invalid SQLite header'.repeat(8));
        await assert.rejects(createMemory({preset: 'sota', db: join(dir, 'db.sqlite'), cacheDb}), /not a database/i);
    } finally { await rm(dir, {recursive: true}); }
});

test('sota can use a separate planning model and defaults procedural writes to its configured extractor', async t => {
    const models = [];
    const planner = {model: 'dedicated-planner', fetcher: async (_, request) => {
        models.push(JSON.parse(request.body).model);
        return Response.json({choices: [{message: {content: JSON.stringify({intent: 'procedural', subQueries: []})}}]});
    }};
    const llm = {modelKey: 'lesson', extract: () => ({
        text: JSON.stringify({strategy: 'Check the label', steps: ['Read the label']}),
        usage: {inputTokens: 17, outputTokens: 8}
    })};
    const {engine, close} = await createMemory({preset: 'sota', planner, llm, reranker: () => []});
    t.after(close);
    await engine.ingestTrajectory({id: 'first-run', task: 'Find jar', steps: ['Read it'], outcome: 'success'});
    const result = await engine.consolidateProcedures();
    assert.equal(result.usage.calls, 1);
    assert.deepEqual(result.units[0].steps, ['Read the label']);
    const pack = await engine.recall('How can I find the jar?', {semantic: false, reflectionMode: 'deterministic'});
    assert.deepEqual(models, ['dedicated-planner']);
    assert.equal(pack.trace.queryPlan.intent, 'procedural');
    assert.deepEqual((await engine.repairStaleProcedures()).units, []);
});

test('OpenAI-compatible embeddings restore batch order, exclude secrets from IDs and reject malformed responses', async () => {
    const model = 'example', endpoint = 'https://example.test/v1';
    const create = fetcher => createOpenAIEncoder({endpoint, apiKey: 'secret', model, fetcher});
    const encoder = create(async (url, request) => {
        assert.equal(url.href, endpoint + '/embeddings');
        assert.equal(request.headers.authorization, 'Bearer secret');
        const {input} = JSON.parse(request.body);
        return Response.json({data: input.map((_, index) => ({index, embedding: [index + 1]})).reverse()});
    });
    assert.deepEqual(await encoder.passages([]), []);
    assert.deepEqual(await encoder.passages(['a', 'b']), [[1], [2]]);
    assert.deepEqual(await encoder.query('a'), [1]);
    assert.ok(!encoder.id.includes('secret'));
    for (const response of [new Response('', {status: 429}), Response.json({data: []}),
        Response.json({data: [{index: 2, embedding: [1]}]})]) await assert.rejects(create(() => response).query('a'));
    assert.throws(() => createOpenAIEncoder({}));
    assert.throws(() => createOpenAIEncoder({model, endpoint: 'file:///etc/hosts'}));
});
