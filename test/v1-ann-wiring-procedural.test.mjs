import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {annThreshold, HnswIndex} from '../src/core/ann.mjs';
import {appendVectors, BranchIndexCache, keyModel} from '../src/core/branch-index.mjs';
import {partitionKey, sequenceKey} from '../src/core/lineage.mjs';
import {scopeOf} from '../src/core/model.mjs';
import {ConsolidationPipeline, formatProceduralDirective, InMemoryAdapter, IndexedDBAdapter,
    MemoryEngine, rankEvidence, SQLiteAdapter} from '../src/core/node.mjs';
import {readPersistedAnn, writePersistedAnn} from '../src/core/persistent-index.mjs';
import {utilityView} from '../src/core/procedural.mjs';
import {retrieveFiveWays} from '../src/core/retrieval-five.mjs';
import {passageVersion} from '../src/core/text.mjs';
import {cosine, packVector, vectorSpanKey} from '../src/core/vectors.mjs';

const adapters = ['memory', 'SQLite', 'IndexedDB'];
const namespace = 'default', model = 'clusters/passages-' + passageVersion;
const main = partitionKey(namespace, 'main');
const queryOptions = {limit: 10, budget: 5000, graph: false, temporal: false, hop2: false, adaptive: false};
const ids = pack => pack.l2Evidence.map(row => row.sourceId);
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

// A new wrapper also forces a cold WeakMap lookup on the in-memory adapter.
async function database(t, name) {
    const dir = name === 'SQLite' && await mkdtemp(join(tmpdir(), 'ulm-wave3-'));
    const db = dir ? join(dir, 'memory.db') : crypto.randomUUID();
    const memory = new InMemoryAdapter();
    let backend;
    t.after(async () => {
        await backend.close?.();
        if (dir) await rm(dir, {recursive: true, force: true});
    });
    return async () => {
        await backend?.close?.();
        backend = dir ? new SQLiteAdapter(db) : name === 'IndexedDB' ? await IndexedDBAdapter.open(db) : memory;
        const lists = [], gets = [], writes = [];
        const storage = {transaction: (mode, work) => backend.transaction(mode, tx => work({
            get(...args) { gets.push(args); return tx.get(...args); },
            list(...args) { lists.push(args); return tx.list(...args); },
            put(...args) { assert.equal(mode, 'readwrite'); writes.push(args[0]); return tx.put(...args); },
            delete(...args) { assert.equal(mode, 'readwrite'); writes.push(args[0]); return tx.delete(...args); }
        }))};
        const get = (...args) => storage.transaction('readonly', tx => tx.get(...args));
        return {storage, get, lists, gets, writes};
    };
}

function clustered(size, dimensions, clusters) {
    let seed = 77341;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2147483648 - 1;
    const centers = Array.from({length: clusters}, () => Array.from({length: dimensions}, random));
    const sample = i => centers[i % clusters].map(x => x + 0.8 * random());
    const docs = Array.from({length: size + 16}, (_, i) => sample(i));
    const probes = Array.from({length: 64}, (_, i) => sample(i));
    const embed = text => (text.startsWith('probe') ? probes : docs)[Number(text.match(/\d+/u)?.[0] ?? 0)];
    const encoder = {id: 'clusters', passages: texts => texts.map(embed), query: embed};
    return {encoder, docs, probes};
}

async function measureRecall(t, engine, size, docs, probes) {
    const packed = docs.slice(0, size).map(packVector);
    const times = [[], []], calls = [];
    const search = HnswIndex.prototype.searchWithStats;
    const monitor = t.mock.method(HnswIndex.prototype, 'searchWithStats', function (...args) {
        const result = search.apply(this, args);
        calls.push({visited: result.visited, exact: result.exact});
        return result;
    });
    const rounds = size === 1500 ? 48 : 16;
    let matches = 0;
    for (let i = -6; i < rounds; i++) {
        const index = i < 0 ? 63 + i : i;
        const query = 'probe' + index, expected = packVector(probes[index]);
        const top = packed.map((vector, id) => ({id: 'event-' + id, score: cosine(expected, vector)}))
            .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 10).map(hit => hit.id);
        for (const ann of i % 2 ? [true, false] : [false, true]) {
            const start = performance.now();
            const pack = await engine.recall(query, {...queryOptions, ann});
            const elapsed = performance.now() - start;
            assert.equal(pack.trace.vectorIndex, ann ? 'hnsw-int8' : 'exact-int8');
            assert.equal(ids(pack).length, 10);
            if (!ann) assert.deepEqual(ids(pack), top);
            if (i < 0) continue;
            times[Number(ann)].push(elapsed);
            if (ann) matches += ids(pack).filter(id => top.includes(id)).length;
        }
    }
    monitor.mock.restore();
    assert.equal(calls.length, rounds + 6);
    const recall = matches / (rounds * 10);
    const visited = calls.reduce((sum, row) => sum + row.visited, 0) / calls.length;
    t.diagnostic(size + ' x ' + docs[0].length + ' Recall@10=' + recall + ', mean cosine evaluations=' + visited.toFixed(1) +
        ', exact fallbacks=' + calls.filter(row => row.exact).length + ', median recall ms HNSW=' +
        median(times[1]).toFixed(3) + ' exact=' + median(times[0]).toFixed(3));
    assert.ok(recall >= 0.96);
    assert.ok(visited < size);
    assert.ok(calls.every(row => !row.exact));
    if (size === 1500) {
        // Also exercise the normal graph, temporal channel and hop policy.
        const timings = [[], []];
        let overlap = 0;
        for (let i = 0; i < rounds; i++) {
            const results = [];
            for (const ann of i % 2 ? [true, false] : [false, true]) {
                const start = performance.now();
                const pack = await engine.recall('probe' + i, {limit: 10, ann});
                timings[Number(ann)].push(performance.now() - start);
                assert.equal(pack.trace.vectorIndex, ann ? 'hnsw-int8' : 'exact-int8');
                assert.equal(ids(pack).length, 10);
                results.push(ids(pack));
            }
            overlap += results[0].filter(id => results[1].includes(id)).length;
        }
        t.diagnostic('Default retrieval overlap@10=' + overlap / (rounds * 10) + ', median ms HNSW=' +
            median(timings[1]).toFixed(3) + ' exact=' + median(timings[0]).toFixed(3));
        assert.ok(overlap >= rounds * 10 * 0.96);
    }
}

for (const name of adapters) test(name + ' promotes, persists and filters live HNSW with independent brute-force Recall@10', async t => {
    const open = await database(t, name);
    const size = name === 'SQLite' ? 1500 : 640;
    const {encoder, docs, probes} = clustered(size, size === 1500 ? 384 : 48, size === 1500 ? 8 : 5);
    let now = 10, db = await open();
    const connect = () => new MemoryEngine({storage: db.storage, encoder, clock: () => now});
    let engine = connect();
    const event = i => ({id: 'event-' + i, text: 'document' + i});
    await engine.ingest(Array.from({length: size}, (_, i) => event(i)));
    assert.equal(await engine.indexPending({batchSize: annThreshold()}), annThreshold());
    const partition = partitionKey(namespace, model);
    assert.equal(await db.get('annCache', partition, 'index'), undefined);
    assert.equal((await engine.recall('probe0', queryOptions)).trace.vectorIndex, 'exact-int8');
    assert.equal(await engine.indexPending({batchSize: size}), size - annThreshold());
    assert.equal((await db.get('annCache', partition, 'index')).snapshot.nodes.length, size);
    db = await open();
    engine = connect();
    const adds = t.mock.method(HnswIndex.prototype, 'add');
    await engine.recall('probe0', queryOptions);
    assert.equal(adds.mock.callCount(), 0);
    assert.ok(db.gets.some(([table]) => table === 'annCache'));
    assert.ok(!db.lists.some(([table]) => table === 'vectorLog'));
    await measureRecall(t, engine, size, docs, probes);
    await engine.fork({branch: 'before'});
    now = 30;
    const owner = {principal: 'alice'};
    await engine.ingest([{...event(size), visibility: 'private', occurredAt: 20}, event(size + 1)], owner);
    assert.equal(await engine.indexPending(owner), 2);
    assert.equal(adds.mock.callCount(), 2);
    assert.equal((await db.get('annCache', partition, 'index')).vectorVersion, size + 2);
    const target = event(size).id;
    for (const retrievalStage of ['S1', 'S2-A', 'S2-D']) {
        for (const [scope, expected] of [[owner, true], [{}, false], [{principal: 'bob'}, false],
            [{...owner, asOf: 19}, false], [{...owner, knownAt: 29}, false], [{...owner, branch: 'before'}, false],
            [{...owner, temporal: {to: 19}}, false], [{...owner, temporal: {toSeq: size}}, false]]) {
            const pack = await engine.recall('target' + size, {...queryOptions, retrievalStage, ...scope});
            assert.equal(pack.trace.vectorIndex, 'hnsw-int8');
            assert.equal(ids(pack).includes(target), expected);
        }
    }
    assert.deepEqual(await engine.invalidate(target, owner), {invalidated: true});
    const erased = await engine.recall('target' + size, {...queryOptions, ...owner, history: true});
    assert.ok(!JSON.stringify(erased).includes('"' + target + '"'));
    assert.equal(erased.trace.vectorIndex, 'hnsw-int8');

    // Simulate a pre-upgrade writer that committed the log without refreshing the snapshot.
    const next = size + 2;
    await engine.ingest(event(next));
    await db.storage.transaction('readwrite', tx => appendVectors(tx, namespace, model,
        [{id: event(next).id, vectors: [packVector(docs[next])]}]));
    db = await open();
    engine = connect();
    assert.equal(ids(await engine.recall('target' + next, queryOptions))[0], event(next).id);
    assert.deepEqual(db.lists.filter(([table]) => table === 'vectorLog'), [['vectorLog', partition,
        {start: sequenceKey(size + 3), end: sequenceKey(size + 3)}]]);
    assert.equal(adds.mock.callCount(), 3);
    assert.deepEqual(await engine.warmIndexes(), {annVectors: size + 3, keyAnnVectors: 0,
        statsCached: true, procedureGraphCached: true});
    assert.equal((await db.get('annCache', partition, 'index')).vectorVersion, size + 3);
    t.diagnostic('Restored graph with 0 adds, live append 2, cold replay 1');
});

const rule = (id, content, validFrom) => ({kind: 'fact', id, content, validFrom, sourceIds: ['policy']});
const procedure = {kind: 'procedure', id: 'apply', content: 'Print blue', sourceIds: ['trace'],
    dependsOn: ['old'], outcome: 'success', steps: ['Print blue']};

for (const name of adapters) test(name + ' serves cold stats and stale lists, guards time, lineage, identity and import', async t => {
    const open = await database(t, name);
    const owner = {principal: 'owner'};
    let now = 10, db = await open();
    const connect = () => new MemoryEngine({storage: db.storage, clock: () => now});
    let engine = connect();
    await engine.ingest([{id: 'policy', text: 'Print color'}, {id: 'trace', text: 'Print blue', visibility: 'private'}], owner);
    await engine.consolidate({...owner, units: [rule('old', 'Print blue', 1), procedure]});
    await engine.fork({branch: 'saved'});
    now = 30;
    await engine.consolidate({...owner, units: [rule('new', 'Print amber', 20)], closures: [{id: 'old', by: 'new'}]});
    const stats = await engine.stats(owner), stale = await engine.listStaleProcedures(owner);
    assert.equal(stats.staleProcedures, 1);
    assert.equal(stale[0].staleReasons[0].replacedBy, 'new');
    assert.ok(await db.get('statsCache', main, owner.principal));
    assert.ok(await db.get('procGraphCache', main, owner.principal));
    db = await open();
    engine = connect();
    const first = await engine.listStaleProcedures(owner);
    assert.deepEqual(first, stale);
    first[0].staleReasons.length = 0;
    assert.deepEqual(await engine.listStaleProcedures(owner), stale);
    assert.deepEqual(await engine.stats(owner), stats);
    assert.deepEqual(db.lists, [['branches', namespace]]);
    assert.deepEqual(db.writes, []);
    t.diagnostic('Cold stats + stale list: 0 events, 0 derived scans, 1 branch listing, 0 writes');
    await engine.fork({branch: 'sibling'});
    assert.deepEqual((await engine.stats(owner)).branches, ['main', 'saved', 'sibling']);
    assert.equal(db.lists.filter(([table]) => table === 'events').length, 0);
    assert.equal((await engine.stats()).events.active, 1);
    assert.deepEqual(await engine.listStaleProcedures(), []);
    for (const scope of [{branch: 'saved'}, {asOf: 19}, {knownAt: 29}]) {
        const before = {...scope, ...owner};
        assert.equal((await engine.stats(before)).staleProcedures, 0);
        assert.deepEqual(await engine.listStaleProcedures(before), []);
        if (scope.branch) continue;
        const after = {...owner, asOf: 20, knownAt: 30};
        assert.equal((await engine.stats(after)).staleProcedures, 1);
        assert.deepEqual(await engine.listStaleProcedures(after), stale);
    }
    const backup = await engine.exportSnapshot({full: true});
    const destination = {...owner, namespace: 'restored'};
    assert.deepEqual(await engine.warmIndexes(destination), {annVectors: 0, keyAnnVectors: 0,
        statsCached: true, procedureGraphCached: true});
    assert.equal((await engine.stats(destination)).events.active, 0);
    assert.deepEqual(await engine.listStaleProcedures(destination), []);
    await engine.importSnapshot(backup, destination);
    for (const table of ['statsCache', 'procGraphCache']) {
        assert.equal(await db.get(table, partitionKey(destination.namespace, 'main'), owner.principal), undefined);
    }
    assert.equal((await engine.stats(destination)).events.active, 2);
    assert.deepEqual(await engine.listStaleProcedures(destination), stale);
    // A persisted stale projection cannot supply the records needed for repair.
    db = await open();
    engine = connect();
    assert.deepEqual(await engine.listStaleProcedures(owner), stale);
    now++;
    const repaired = await engine.repairStaleProcedures(owner);
    assert.equal(repaired.repairedCount, 1);
    assert.equal(repaired.units[0].content, 'Print amber');
    assert.deepEqual(await engine.listStaleProcedures(owner), []);
    assert.equal((await engine.stats(owner)).staleProcedures, 0);
    await engine.ingest({id: 'added', text: 'Another report'});
    assert.equal((await engine.stats(owner)).events.active, 3);
    await engine.invalidate('policy', owner);
    assert.equal((await engine.stats(owner)).events.tombstones, 1);
    assert.equal((await engine.stats(owner)).events.active, 2);
    // The repair lost its source. The original trace remains, with no usable rule.
    assert.equal((await engine.stats(owner)).staleProcedures, 1);
    assert.deepEqual((await engine.listStaleProcedures(owner)).map(row => [row.id, row.staleReasons[0].cause]),
        [['apply', 'unavailable']]);
    await engine.invalidate('trace', destination);
    assert.deepEqual(await engine.listStaleProcedures(destination), []);
    assert.equal((await engine.stats(destination)).staleProcedures, 0);
});

for (const name of adapters) test(name + ' warms small indexes and reconciles pending work without rescanning', async t => {
    const open = await database(t, name);
    const {encoder} = clustered(4, 12, 2);
    const pipeline = new ConsolidationPipeline({modelKey: 'empty', extract: async () => ({
        text: '{"units":[],"triples":[],"aliases":[],"observation":null}'})});
    let db = await open();
    const connect = () => new MemoryEngine({storage: db.storage, encoder, pipeline, clock: () => 20});
    let engine = connect();
    await engine.ingest([{id: 'one', text: 'document0'}, {id: 'two', text: 'document1'}]);
    await engine.consolidate({units: [{kind: 'fact', id: 'key', generated: true, content: 'fact2', sourceIds: ['one']}]});
    await engine.fork({branch: 'side', atSeq: 0});
    await engine.ingest({id: 'side-only', text: 'document3'}, {branch: 'side'});
    await engine.warmIndexes();
    db = await open();
    engine = connect();
    const cold = await engine.stats();
    assert.equal(cold.pendingVectors, 3);
    assert.equal(cold.pendingWindows, 1);
    assert.deepEqual(await engine.listStaleProcedures(), []);
    assert.deepEqual(db.lists, [['branches', namespace]]);
    assert.equal(await engine.indexPending({branch: 'side'}), 1);
    assert.equal((await engine.stats()).pendingVectors, 3);
    for (const remaining of [2, 0]) {
        assert.equal(await engine.indexPending({batchSize: remaining ? 1 : 5}), remaining ? 1 : 2);
        db = await open();
        engine = connect();
        const stats = await engine.stats();
        assert.equal(stats.pendingVectors, remaining);
        assert.equal(stats.pendingWindows, 1);
        assert.ok(db.lists.every(([table]) => ['branches', 'vectorLog'].includes(table)));
    }
    assert.equal(await db.get('statsCache', main + ':pending', 'snapshot'), undefined);
    assert.equal((await db.get('annCache', partitionKey(namespace, keyModel(model)), 'index')).vectorVersion, 1);
    assert.equal((await db.get('annCache', partitionKey(namespace, model), 'index')).vectorVersion, 3);
    assert.equal((await engine.recall('target0', queryOptions)).trace.vectorIndex, 'exact-int8');
    await engine.consolidate({mode: 'full'});
    db = await open();
    engine = connect();
    assert.equal((await engine.stats()).pendingWindows, 0);
    assert.deepEqual(db.lists, [['branches', namespace]]);
    assert.deepEqual(await engine.warmIndexes(), {annVectors: 3, keyAnnVectors: 1,
        statsCached: true, procedureGraphCached: true});
    db = await open();
    engine = connect();
    assert.equal((await engine.stats()).pendingVectors, 0);
    assert.equal((await engine.stats()).pendingWindows, 0);
    assert.ok(db.lists.every(([table]) => table === 'branches'));
    assert.deepEqual(db.writes, []);
});

test('guarded cache writes survive a racing writer, persistCache false, and read-only storage', async () => {
    const backend = new InMemoryAdapter();
    const writer = new MemoryEngine({storage: backend, clock: () => 10});
    await writer.ingest([{id: 'trace', text: 'Print blue'}, {id: 'policy', text: 'Print color'}]);
    await writer.consolidate({units: [rule('old', 'Print blue', 1), procedure]});
    let updates = 0, blocked = false;
    const storage = {async transaction(mode, work) {
        if (mode === 'readwrite') {
            updates++;
            if (blocked) throw new Error('read-only storage');
            if (updates === 1) await writer.ingest({text: 'Added between read and write'});
            if (updates === 2) await writer.consolidate({units: [rule('new', 'Print red', 2)], closures: [{id: 'old', by: 'new'}]});
        }
        return backend.transaction(mode, work);
    }};
    const engine = new MemoryEngine({storage, clock: () => 10});
    assert.equal((await engine.stats({persistCache: false})).events.active, 2);
    assert.deepEqual(await engine.listStaleProcedures({persistCache: false}), []);
    assert.equal(updates, 0);
    assert.equal((await engine.stats()).events.active, 2);
    assert.deepEqual(await engine.listStaleProcedures(), []);
    assert.equal(updates, 2);
    blocked = true;
    assert.equal((await engine.stats()).events.active, 3);
    assert.equal((await engine.listStaleProcedures())[0].id, 'apply');
    assert.equal(updates, 4);
    await backend.transaction('readonly', async tx => {
        for (const table of ['statsCache', 'procGraphCache']) assert.deepEqual(await tx.list(table, main), []);
    });
});

test('an aborted ANN write cannot leave phantom vectors, and incompatible span keys replay the log', async () => {
    const backend = new InMemoryAdapter();
    const {encoder} = clustered(5, 16, 2);
    let abort = false;
    const storage = {transaction: (mode, work) => backend.transaction(mode, tx => work({...tx,
        put(table, ...args) {
            if (abort && table === 'annCache') throw new Error('Interrupted snapshot');
            return tx.put(table, ...args);
        }
    }))};
    let engine = new MemoryEngine({storage, encoder});
    await engine.ingest({id: 'a', text: 'document1'});
    await engine.indexPending();
    await engine.warmIndexes();
    await engine.ingest({id: 'b', text: 'document2'});
    abort = true;
    await assert.rejects(engine.indexPending(), /Interrupted snapshot/);
    abort = false;
    assert.equal((await engine.stats()).pendingVectors, 1);
    await backend.transaction('readwrite', async tx => {
        assert.equal(await tx.get('vectorVersions', namespace, model), 1);
        assert.equal((await readPersistedAnn(tx, namespace, model, 1)).ann.size, 1);
        await writePersistedAnn(tx, namespace, model, 1, new HnswIndex().add('[1,0,0]', packVector([1])));
    });
    engine = new MemoryEngine({storage, encoder});
    assert.equal(await engine.indexPending(), 1);
    assert.equal((await engine.warmIndexes()).annVectors, 2);
    assert.equal(ids(await engine.recall('target2', queryOptions))[0], 'b');
});

test('multiple passages promote by span count, preserve unusual ids and replay a shortened upsert', async () => {
    const storage = new InMemoryAdapter();
    const encoder = {id: 'clusters', query: () => [0, 1], passages: texts =>
        texts.map(text => text.includes('needle') ? [0, 1] : [1, 0])};
    const engine = new MemoryEngine({storage, encoder});
    const special = '["strange",0,2]';
    const docs = Array.from({length: 130}, (_, i) => ({id: i ? 'id-' + i : special, text: 'abc '.repeat(90) + (i ? '' : 'needle')}));
    await engine.ingest(docs);
    assert.equal(await engine.indexPending({batchSize: 130}), 130);
    const pack = await engine.recall('target', queryOptions);
    assert.equal(pack.trace.vectorIndex, 'hnsw-int8');
    assert.equal(ids(pack)[0], special);
    assert.ok(pack.l2Evidence[0].text.endsWith('needle'));
    await storage.transaction('readwrite', async tx => {
        const {ann} = await readPersistedAnn(tx, namespace, model, 130);
        assert.equal(ann.size, 260);
        assert.ok(ann.has(vectorSpanKey(special, 1)));
        await appendVectors(tx, namespace, model, [{id: special, vectors: [packVector([1, 0])]}]);
    });
    assert.equal((await engine.warmIndexes()).annVectors, 259);
    assert.deepEqual(ids(await engine.recall('target', queryOptions)), []);
});

test('ANN filters use only passage keys and never walk the exact vector payloads', async t => {
    const storage = new InMemoryAdapter(), {encoder, probes} = clustered(600, 32, 4);
    const engine = new MemoryEngine({storage, encoder, clock: () => 10});
    await engine.ingest(Array.from({length: 600}, (_, i) => ({id: 'id-' + i, text: 'document' + i})));
    await engine.indexPending({batchSize: 600});
    const state = await storage.transaction('readonly', tx => new BranchIndexCache().read(tx, scopeOf({}, 10), model));
    const get = t.mock.method(state.vectors, 'get');
    const queryVector = packVector(probes[0]);
    const view = state.index.prepare('probe0', {allowed: state.active, temporal: false});
    const rank = ann => rankEvidence(view, {ann, queryVector, graph: false, vectorFor: p => state.vectors.get(p.id)[p.index]});
    const five = ann => retrieveFiveWays({state, projection: {items: [], nodes: new Map()}, queries: ['probe0'],
        queryVectors: [queryVector], graph: false, temporal: false, ann});
    assert.equal(rank(state.ann).denseScores.size, 128);
    assert.equal(five(true).denseScores.size, 128);
    assert.equal(get.mock.callCount(), 0);
    assert.equal(rank(false).denseScores.size, 600);
    assert.equal(five(false).denseScores.size, 600);
    assert.equal(get.mock.callCount(), 1200);
});

test('fact-key ANN powers scoped, legacy and five-channel retrieval, including cold and explicit exact searches', async t => {
    const open = await database(t, 'SQLite');
    let db = await open();
    const {encoder} = clustered(620, 48, 6);
    const connect = () => new MemoryEngine({storage: db.storage, encoder, clock: () => 10});
    const engine = connect();
    await engine.ingest({id: 'root', text: 'document1'});
    await engine.consolidate({units: Array.from({length: 600}, (_, i) =>
        ({kind: 'fact', id: 'fact-' + i, content: 'key' + i, generated: true, sourceIds: ['root']}))});
    assert.equal(await engine.indexPending({batchSize: 1000}), 601);
    assert.deepEqual(await engine.warmIndexes(), {annVectors: 1, keyAnnVectors: 600,
        statsCached: true, procedureGraphCached: true});
    db = await open();
    const fresh = connect();
    const adds = t.mock.method(HnswIndex.prototype, 'add');
    for (const options of [{kinds: ['fact']}, {retrievalStage: 'S1'}, {retrievalStage: 'S2-A'}, {retrievalStage: 'S2-D'}]) {
        const query = ann => fresh.recall('target415', {...queryOptions, ...options, ann});
        const indexed = await query(true), brute = await query(false);
        assert.equal(indexed.trace.vectorIndex, 'hnsw-int8');
        assert.equal(brute.trace.vectorIndex, 'exact-int8');
        assert.equal(indexed.memoryUnits[0].id, 'fact-415');
        assert.deepEqual(indexed.memoryUnits.map(row => row.id), brute.memoryUnits.map(row => row.id));
    }
    assert.equal(adds.mock.callCount(), 0);
    assert.ok(!db.lists.some(([table]) => table === 'vectorLog'));
});

test('Hyper-V2 can zoom to an ANN source below the fusion cutoff and merge legacy subquery scores', async () => {
    const {encoder, docs} = clustered(640, 48, 4);
    const planner = {plan: () => ({intent: 'single_hop', windows: [], subQueries: ['target0'], mode: 'heuristic'})};
    const engine = new MemoryEngine({encoder, planner, clock: () => 10});
    const source = i => 'source-' + i;
    await engine.ingest(Array.from({length: 640}, (_, i) => ({id: source(i), text: 'document' + i})));
    await engine.indexPending({batchSize: 640});
    const query = packVector(docs[0]);
    const nearest = docs.slice(0, 640).map((v, i) => ({i, score: cosine(query, packVector(v))}))
        .sort((a, b) => b.score - a.score);
    const target = nearest[75];
    assert.ok(target.score > 0.5);
    const summaries = [target, ...nearest.slice(-15)].map(({i}) => ({
        id: 'observation-' + i, sourceIds: [source(i)], content: 'General entry', level: 1, topic: 'Index',
        timeline: 10, generated: true, observation: {sessionId: 'default'}
    }));
    await engine.consolidate({summaries});
    for (const retrievalStage of ['S2-A', 'S2-D']) {
        for (const ann of [true, false]) {
            const pack = await engine.recall('topic', {...queryOptions, retrievalStage, ann, limit: 1,
                preset: 'hyper-v2', budgetTokens: 160, l1BudgetRatio: 0.4});
            assert.equal(pack.trace.vectorIndex, ann ? 'hnsw-int8' : 'exact-int8');
            assert.equal(pack.trace.hyper.selection, 'ranked');
            assert.ok(pack.trace.hyper.zoomedSourceIds.includes(source(target.i)));
            assert.ok(ids(pack).includes(source(target.i)));
        }
    }
});

test('scoped raw ANN excludes retired and private sources while allowing explicit history', async t => {
    const {encoder} = clustered(420, 32, 4);
    const engine = new MemoryEngine({encoder, clock: () => 10});
    const owner = {principal: 'owner'};
    const rows = Array.from({length: 420}, (_, i) => ({id: 'item-' + i, text: 'document' + i}));
    rows[1].visibility = 'private';
    await engine.ingest(rows, owner);
    await engine.consolidate({...owner, units: rows.map(({id}) => ({kind: 'fact', id: 'fact-' + id,
        content: 'Report', sourceIds: [id]}))});
    await engine.indexPending({...owner, batchSize: 420});
    await engine.ingest({id: 'revision', text: 'New status', replaces: rows[2].id});
    const search = t.mock.method(HnswIndex.prototype, 'search');
    const scoped = await engine.recall('target3', {...queryOptions, kinds: ['fact']});
    assert.equal(scoped.trace.vectorIndex, 'hnsw-int8');
    assert.equal(scoped.memoryUnits[0].sourceIds[0], rows[3].id);
    const exact = await engine.recall('target3', {...queryOptions, ann: false, kinds: ['fact']});
    assert.deepEqual(ids(scoped), ids(exact));
    assert.equal(search.mock.callCount(), 1);
    const allowed = search.mock.calls[0].arguments[2].filter;
    assert.equal(allowed.size, 418);
    assert.ok(!allowed.has(vectorSpanKey(rows[1].id, 0)));
    assert.ok(!allowed.has(vectorSpanKey(rows[2].id, 0)));
    const past = await engine.recall('target2', {...queryOptions, history: true});
    assert.ok(past.historicalStates.some(row => row.sourceId === rows[2].id));
    assert.ok(search.mock.calls.at(-1).arguments[2].filter.has(vectorSpanKey(rows[2].id, 0)));
});

test('scope-matched Wilson bounds separate a lucky run, sustained feedback and repeated failure', () => {
    const unit = {...procedure, utility: 0.5};
    const view = (n, wins) => {
        const records = Array.from({length: n}, (_, i) => ({scope: {tool: 'press'}, time: i, seq: i,
            success: i < wins, reward: Number(i < wins), reason: 'Ink missing'}));
        records.push({scope: {tool: 'pen'}, time: 100, seq: 100, success: false, reward: 0, reason: 'Unrelated failure'});
        return utilityView(unit, new Map([[unit.id, records]]), {tool: 'press'});
    };
    const empty = view(0, 0), lucky = view(1, 1), proven = view(20, 19), bad = view(4, 0);
    assert.deepEqual([empty.sampleCount, empty.wilsonLower, empty.confidenceTier], [0, 0, 'unverified']);
    assert.equal(lucky.confidenceTier, 'emerging');
    assert.ok(Math.abs(lucky.wilsonLower - 0.20654) < 0.00001);
    assert.ok(Math.abs(proven.wilsonLower - 0.76386) < 0.00001);
    assert.equal(proven.confidenceTier, 'proven');
    assert.equal(proven.sampleCount, 20);
    assert.equal(proven.effectiveUtility, 21 / 23);
    assert.equal(proven.feedbackStats.failureCount, 2);
    assert.equal(proven.feedbackStats.scopeCount, 20);
    assert.equal(bad.confidenceTier, 'cautionary');
    assert.equal(bad.cautionary, true);
    assert.equal(bad.wilsonLower, 0);
    assert.equal(bad.failureReason, 'Ink missing');
    const caution = formatProceduralDirective({...unit, ...bad});
    assert.match(caution, /ANTI-PATTERN GUARDRAIL — AVOID.*Print blue.*Ink missing/);
    assert.doesNotMatch(caution, /Unrelated failure/);
    assert.match(formatProceduralDirective({...unit, ...proven}, {chinese: true}), /已验证流程.*适用范围=匹配.*步骤/);
    assert.match(formatProceduralDirective({...unit, ...lucky, scopeConditions: {tool: 'press'}}), /scope=CHECK/);
    assert.match(formatProceduralDirective({...unit, ...bad, status: 'stale'}), /STALE PROCEDURE — DO NOT EXECUTE WITHOUT REPAIR/);
});

for (const name of adapters) test(name + ' delivers scoped procedure directives and guardrails with exact citations and budgets', async t => {
    const {storage} = await (await database(t, name))();
    const engine = new MemoryEngine({storage, clock: () => 20});
    const scopeContext = {tool: 'press'};
    await engine.ingest({id: 'manual', text: 'Policy for sealing cases'});
    await engine.ingestTrajectory({id: 'pass', task: 'Seal a case', strategy: 'Use a clamp', steps: ['Align', 'Clamp'],
        outcome: 'success', verificationChecks: ['Seal intact'], scope: scopeContext, dependsOn: [{kind: 'source', id: 'manual'}]});
    await engine.ingestTrajectory({id: 'fail', task: 'Seal a case', outcome: 'failure', strategy: 'Tape it',
        scope: scopeContext, antiPattern: 'Loose tape', failureReason: 'Detached'});
    const units = await engine.consolidateProcedures();
    const success = units.units.find(row => row.outcome === 'success');
    for (let i = 0; i < 4; i++) await engine.recordFeedback(success.id, {success: true, scope: scopeContext});
    const recall = options => engine.recall('How to seal a case?', {scopeContext, ...options});
    const legacy = await recall({kinds: ['procedure']});
    assert.doesNotMatch(legacy.contextText, /VERIFIED PROCEDURE|GUARDRAIL/);
    assert.equal(legacy.procedures[0].confidenceTier, 'proven');
    const expected = '[VERIFIED PROCEDURE | status=fresh | scope=MATCHED | utility=0.86 (n=4)] ' +
        'Strategy: Use a clamp | Steps: 1. Align 2. Clamp | Checks: Seal intact ["pass"]';
    for (const preset of ['fast-v3', 'hyper-v2']) {
        for (const kinds of [undefined, ['procedure']]) {
            const pack = await recall({preset, kinds});
            assert.equal(pack.shouldAbstain, false);
            assert.ok(pack.contextText.includes(expected), pack.contextText);
            assert.ok(pack.contextText.includes('[ANTI-PATTERN GUARDRAIL — AVOID] Avoid: Loose tape | Failure reason: Detached ["fail"]'));
            assert.equal(pack.trace.contextBytes, Buffer.byteLength(pack.contextText));
            assert.ok(pack.trace.contextTokens <= pack.trace.budgetTokens);
            assert.deepEqual(pack.provenance[success.id], ['pass']);
        }
        assert.doesNotMatch((await recall({preset, proceduralFraming: false, kinds: ['procedure']})).contextText, /VERIFIED PROCEDURE/);
    }
    for (const retrievalStage of ['S1', 'S2-D']) {
        const pack = await recall({retrievalStage, proceduralFraming: true, budget: 2000});
        assert.ok(pack.contextText.includes(expected));
    }
    await assert.rejects(recall({proceduralFraming: 1}), /proceduralFraming/);
    const options = {preset: 'fast-v3', kinds: ['procedure']};
    assert.equal((await recall({...options, scopeContext: {tool: 'pen'}})).procedures.length, 0);
    assert.equal((await recall({...options, budgetBytes: 5})).procedures.length, 0);
    await engine.invalidate('manual');
    assert.doesNotMatch((await recall(options)).contextText, /Use a clamp/);
    const stale = await recall({...options, includeStale: true});
    assert.ok(stale.contextText.includes('[STALE PROCEDURE — DO NOT EXECUTE WITHOUT REPAIR] Use a clamp ["pass"]'));
    assert.doesNotMatch(stale.contextText, /VERIFIED PROCEDURE/);
});
