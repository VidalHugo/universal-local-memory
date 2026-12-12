import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {deserialize, serialize} from 'node:v8';
import {annThreshold, HnswIndex} from '../src/core/ann.mjs';
import {appendVectors} from '../src/core/branch-index.mjs';
import {bumpDerivedVersion, derivedLayers, mergeDerived} from '../src/core/derived.mjs';
import {branchSpans, view} from '../src/core/events.mjs';
import {readStats} from '../src/core/inspection.mjs';
import {partitionKey, sequenceKey} from '../src/core/lineage.mjs';
import {scopeOf} from '../src/core/model.mjs';
import {IndexedDBAdapter, InMemoryAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {branchStamp, computeTemporalBoundaries, invalidatePersistentIndexes, readCachedProcedureGraph,
    readCachedStats, readPersistedAnn, writeCachedProcedureGraph, writeCachedStats, writePersistedAnn}
    from '../src/core/persistent-index.mjs';
import {procedureDependencyView} from '../src/core/procedural-repair.mjs';
import {cosine, packVector} from '../src/core/vectors.mjs';

const axis = packVector([1, 0]), opposite = packVector([-1, 0]);

test('HNSW validates options and packed vectors and preserves exact small-corpus ordering', () => {
    assert.equal(annThreshold(), 256);
    for (const options of [{M: 1}, {M: 2.5}, {efConstruction: 0}, {efSearch: -1}, {maxLayer: -1}, {exactThreshold: NaN}]) {
        assert.throws(() => new HnswIndex(options), RangeError);
    }
    const index = new HnswIndex({maxLayer: 0});
    assert.deepEqual(index.search(axis, 1), []);
    assert.equal(index.layers, 0);
    assert.throws(() => index.add(null, axis), TypeError);
    for (const vector of [null, {values: [1], norm: 1}, {...axis, norm: 0}, {...axis, norm: Infinity}]) {
        assert.throws(() => index.add('bad', vector), TypeError);
    }
    const vector = structuredClone(axis);
    index.add('b', vector).add('a', axis).add('c', opposite);
    vector.values.fill(0);
    assert.equal(index.dimensions, 2);
    assert.equal(index.layers, 1);
    assert.throws(() => index.add('b', packVector([1])), /dimensions changed/);
    assert.throws(() => index.search(packVector([1]), 1), /dimensions changed/);
    assert.throws(() => index.search(axis, -1), RangeError);
    for (const options of [{filter: []}, {minScore: NaN}, {minScore: '1'}, {efSearch: 0}, {exactThreshold: -1}]) {
        assert.throws(() => index.search(axis, 1, options));
    }
    assert.deepEqual(index.search(axis, 0), []);
    assert.deepEqual(index.searchWithStats(axis, 4), {visited: 3, exact: true, results: [
        {key: 'a', score: 1}, {key: 'b', score: 1}, {key: 'c', score: -1}
    ]});
    assert.deepEqual(index.search(axis, 4, {filter: key => key !== 'a', minScore: 1}), [{key: 'b', score: 1}]);
    assert.deepEqual(index.search(axis, 3, {exactThreshold: 0, minScore: 0}).map(row => row.key), ['a', 'b']);
});

function corpus(size, dimensions, clusters) {
    let seed = 123456789;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2147483648 - 1;
    const centers = Array.from({length: clusters}, () => Array.from({length: dimensions}, random));
    const sample = i => packVector(centers[i % clusters].map(x => x + 0.85 * random()));
    return {vectors: Array.from({length: size}, (_, i) => sample(i)), sample};
}

function build(vectors, options) {
    const index = new HnswIndex(options);
    vectors.forEach((vector, i) => index.add(i, vector));
    return index;
}

function bruteForce(vectors, query, filter = () => true) {
    return vectors.map((vector, key) => ({key, score: cosine(query, vector)})).filter(row => filter(row.key))
        .sort((a, b) => b.score - a.score || String(a.key).localeCompare(String(b.key))).slice(0, 10);
}

test('HNSW refreshes live and deleted slots, compacts strictly above 30% and keeps small graphs lazy', () => {
    const {vectors} = corpus(100, 16, 5);
    const index = build(vectors, {M: 4, exactThreshold: 0});
    const {entry} = index.serialize();
    const moved = packVector(vectors[entry].values.map(x => -x));
    index.add(entry, moved);
    assert.equal(index.search(moved, 1)[0].key, entry);
    assert.ok(index.delete(entry));
    assert.equal(index.delete(entry), false);
    assert.equal(index.has(entry), false);
    assert.ok(index.search(moved, 10).every(hit => hit.key !== entry));
    index.add(entry, vectors[entry]);
    assert.equal(index.search(vectors[entry], 1)[0].key, entry);
    assert.deepEqual([index.size, index.deletedCount, index.totalSlots], [100, 0, 100]);
    for (let i = 0; i < 30; i++) assert.ok(index.delete(i));
    assert.deepEqual([index.size, index.deletedCount, index.totalSlots], [70, 30, 100]);
    index.delete(30);
    assert.deepEqual([index.size, index.deletedCount, index.totalSlots], [69, 0, 69]);
    assert.equal(index.search(vectors[65], 1)[0].key, 65);
    const small = build(vectors.slice(0, 64), {exactThreshold: 0});
    for (let i = 0; i < 64; i++) small.delete(i);
    assert.equal(small.deletedCount, 64);
    small.add('new', moved);
    assert.deepEqual(small.search(moved, 5).map(row => row.key), ['new']);
    small.compact();
    assert.equal(small.totalSlots, 1);
    assert.equal(small.has('new'), true);
});

test('deterministic HNSW topology survives structured clone, v8, JSON and plain arrays without rebuilding', () => {
    const {vectors, sample} = corpus(120, 12, 6), options = {M: 4, maxLayer: 3, exactThreshold: 0, efSearch: 20};
    const index = build(vectors, options), replay = build(vectors, options);
    assert.ok(index.layers > 1 && index.layers <= 4);
    index.delete(10);
    replay.delete(10);
    const snapshot = index.serialize(), query = sample(1);
    assert.deepEqual(snapshot, replay.serialize());
    const arrays = structuredClone(snapshot);
    for (const node of arrays.nodes) node.values = [...node.values];
    for (const data of [structuredClone(snapshot), deserialize(serialize(snapshot)), JSON.parse(JSON.stringify(snapshot)), arrays]) {
        const restored = HnswIndex.deserialize(data);
        assert.deepEqual(restored.serialize(), snapshot);
        assert.deepEqual(restored.searchWithStats(query, 10), index.searchWithStats(query, 10));
        restored.add(10, query).add(8, vectors[0]);
        assert.equal(restored.deletedCount, 0);
        assert.equal(restored.search(query, 1)[0].key, 10);
        assert.deepEqual(index.serialize(), snapshot);
    }
    assert.equal(HnswIndex.deserialize(new HnswIndex().serialize()).size, 0);
});

test('snapshot validation rejects incompatible metadata, bytes and graph edges', () => {
    const index = build([axis, opposite]);
    for (const corrupt of [
        data => data.formatVersion++, data => data.entry = -1, data => data.dimensions++,
        data => data.options = 42, data => data.options = {}, data => data.nodes[0].norm = 1,
        data => data.nodes[1].key = 0, data => data.nodes[0].values = [0],
        data => data.nodes[0].values = [0, 128], data => data.nodes[0].links[0] = [1, 1],
        data => data.nodes[0].links[0] = [2], data => data.nodes[0].links[0] = [0]
    ]) {
        const data = index.serialize();
        corrupt(data);
        assert.throws(() => HnswIndex.deserialize(data));
    }
});

test('duplicate embeddings retain routes to distinct upserts and break large ties by key', () => {
    const vectors = Array(400).fill(axis), index = build(vectors);
    assert.deepEqual(index.search(axis, 10), bruteForce(vectors, axis));
    index.add(400, opposite);
    assert.deepEqual(index.search(opposite, 1), [{key: 400, score: 1}]);
    index.add(380, opposite);
    assert.deepEqual(index.search(opposite, 2), [{key: 380, score: 1}, {key: 400, score: 1}]);
    assert.ok(index.serialize().nodes.some(node => node.links[0].includes(380)));
});

function checkRecall(t, size, dimensions) {
    const {vectors, sample} = corpus(size, dimensions, size / 100);
    const index = build(vectors), queries = Array.from({length: 100}, (_, i) => sample(i));
    const allowed = new Set(vectors.keys().filter(key => key % 7 < 3));
    for (const filter of [undefined, allowed, key => allowed.has(key)]) {
        let hits = 0, visits = 0;
        for (const query of queries) {
            const expected = bruteForce(vectors, query, filter && (key => allowed.has(key)));
            const {results, visited, exact} = index.searchWithStats(query, 10, {filter});
            assert.equal(exact, false);
            assert.equal(results.length, 10);
            assert.equal(new Set(results.map(hit => hit.key)).size, 10);
            for (const {key, score} of results) {
                assert.ok(!filter || allowed.has(key));
                assert.equal(score, cosine(query, vectors[key]));
                if (expected.some(hit => hit.key === key)) hits++;
            }
            visits += visited;
        }
        const recall = hits / (10 * queries.length), average = visits / queries.length;
        t.diagnostic((filter?.constructor.name ?? 'unfiltered') + ' Recall@10=' + recall + ', mean visited=' + average);
        assert.ok(recall >= 0.96);
        assert.ok(average < vectors.length * 0.4);
    }
}

for (const [size, dimensions] of [[2000, 64], [3000, 128], [1500, 384]]) {
    test('HNSW Recall@10 and distinct cosine evaluations on ' + size + ' x ' + dimensions + ' clustered vectors',
        t => checkRecall(t, size, dimensions));
}

test('narrow ACLs scan a small Set directly and fall back to exact predicate search after widening', () => {
    const {vectors, sample} = corpus(1500, 32, 15);
    const index = build(vectors), query = sample(1);
    const keys = new Set([3, 127, 1499]);
    const expected = bruteForce(vectors, query, key => keys.has(key));
    const fallback = index.searchWithStats(query, 10, {filter: key => keys.has(key), efSearch: 10});
    assert.ok(fallback.exact && fallback.visited > 3);
    assert.deepEqual(fallback.results, expected);
    index.delete(9);
    keys.add(9).add(2000);
    assert.deepEqual(index.searchWithStats(query, 10, {filter: keys, exactThreshold: 0}),
        {results: expected, exact: true, visited: 3});
    assert.deepEqual(index.search(query, 10, {filter: () => false}), []);
    assert.deepEqual(index.search(query, 10, {filter: () => true, minScore: 2}), []);
});

async function cacheView(tx, scope) {
    const state = await view(tx, scope), {spans} = state;
    const layers = await derivedLayers(tx, scope, spans);
    const frozen = {...scope, procedural: true};
    const inputs = spans.length === 1 ? layers : await derivedLayers(tx, frozen, spans);
    const graph = procedureDependencyView(mergeDerived(inputs, frozen, state), state, frozen);
    const boundaries = computeTemporalBoundaries(spans, state, layers, scope);
    await writeCachedStats(tx, scope, spans, await readStats(tx, state, scope), boundaries);
    await writeCachedProcedureGraph(tx, scope, spans, graph, boundaries);
}

async function cached(tx, scope) {
    const spans = await branchSpans(tx, scope);
    // No list method or access to events and derived rows, even after reopening.
    const reader = {get: (table, ...args) => {
        assert.ok(['derivedVersions', 'statsCache', 'procGraphCache'].includes(table));
        return tx.get(table, ...args);
    }};
    return [await readCachedStats(reader, scope, spans), await readCachedProcedureGraph(reader, scope, spans)];
}

for (const name of ['memory', 'SQLite', 'IndexedDB']) {
    test(name + ' persists scoped projections and replays only the missing vector log suffix', async t => {
        const directory = name === 'SQLite' && await mkdtemp(join(tmpdir(), 'ulm-index-'));
        const db = 'ulm-index-' + crypto.randomUUID();
        const open = () => directory ? new SQLiteAdapter(join(directory, 'index.db')) :
            name === 'IndexedDB' ? IndexedDBAdapter.open(db) : new InMemoryAdapter();
        let storage = await open(), now = 10;
        t.after(async () => {
            await storage.close?.();
            if (directory) await rm(directory, {recursive: true, force: true});
        });
        const engine = new MemoryEngine({storage, clock: () => now});
        const scope = scopeOf({principal: 'owner'}, now), {namespace} = scope, model = 'dense';
        await engine.ingest({id: 'trace', text: 'Check the permit', visibility: 'private'}, scope);
        await engine.consolidate({principal: 'owner', units: [
            {id: 'permit', kind: 'fact', content: 'Valid permit', validFrom: 1, validTo: 10, sourceIds: ['trace']},
            {id: 'check', kind: 'procedure', content: 'Read permit', dependsOn: ['permit'], sourceIds: ['trace']}
        ]});
        now = 30;
        await engine.ingest({id: 'later', text: 'Permit renewed', occurredAt: 20});
        const expected = await engine.stats(scope), stale = await engine.listStaleProcedures(scope);
        assert.equal(stale[0].staleReasons[0].cause, 'outside-validity');
        const first = packVector([1, 0]), second = packVector([0, 1]);
        await storage.transaction('readwrite', async tx => {
            assert.deepEqual(await cached(tx, scope), [null, null]);
            await cacheView(tx, scope);
            const ann = new HnswIndex();
            ann.add('trace', first);
            await appendVectors(tx, namespace, model, [{id: 'trace', vectors: [first]}]);
            await writePersistedAnn(tx, namespace, model, 1, ann);
        });
        if (storage.close) {
            await storage.close();
            storage = await open();
        }
        await storage.transaction('readonly', async tx => {
            const [stats, graph] = await cached(tx, {...scope, asOf: 19, knownAt: 29});
            assert.deepEqual(stats, expected);
            assert.deepEqual(graph.stale, stale);
            assert.deepEqual(graph.procedures.get('check'), stale[0]);
            assert.deepEqual(graph.reverseDeps.get(partitionKey('unit', 'permit')), new Set(['check']));
            stats.events.active = 99;
            graph.stale.length = 0;
            const [again, restored] = await cached(tx, scope);
            assert.deepEqual(again, expected);
            assert.deepEqual(restored.stale, stale);
            const record = await tx.get('procGraphCache', scope.key, scope.principal);
            assert.equal('records' in record || 'state' in record, false);
            assert.deepEqual(JSON.parse(JSON.stringify(record.reverseDeps)), record.reverseDeps);
            for (const change of [{asOf: 9}, {knownAt: 9}, {asOf: 20}, {knownAt: 30}, {principal: null}]) {
                assert.deepEqual(await cached(tx, {...scope, ...change}), [null, null]);
            }
            let reads = 0;
            const reader = {get: (...args) => { reads++; return tx.get(...args); }};
            const {ann, fromVersion} = await readPersistedAnn(reader, namespace, model, 1);
            assert.equal(reads, 1);
            assert.equal(fromVersion, 1);
            assert.equal(ann.search(first, 1)[0].key, 'trace');
            assert.equal(await readPersistedAnn(tx, namespace, model, 0), null);
            assert.equal(await readPersistedAnn(tx, namespace, 'other', 1), null);
        });
        await storage.transaction('readwrite', async tx => {
            await appendVectors(tx, namespace, model, [{id: 'later', vectors: [second]}]);
            const version = await tx.get('vectorVersions', namespace, model);
            const {ann, fromVersion} = await readPersistedAnn(tx, namespace, model, version);
            assert.equal(fromVersion, 1);
            const delta = await tx.list('vectorLog', partitionKey(namespace, model),
                {start: sequenceKey(fromVersion + 1), end: sequenceKey(version)});
            assert.deepEqual(delta.map(row => row.value.id), ['later']);
            for (const {value} of delta) ann.add(value.id, value.vectors[0]);
            await writePersistedAnn(tx, namespace, model, version, ann);
            await invalidatePersistentIndexes(tx, namespace, scope.branch);
            assert.deepEqual(await cached(tx, scope), [null, null]);
            const updated = await readPersistedAnn(tx, namespace, model, version);
            assert.equal(updated.fromVersion, 2);
            assert.deepEqual(updated.ann.search(second, 2).map(row => row.key), ['later', 'trace']);
        });
    });
}

test('branch stamps follow event and tombstone heads, fork bounds and ancestor derived versions', async () => {
    const storage = new InMemoryAdapter(), engine = new MemoryEngine({storage, clock: () => 10});
    const main = scopeOf({}, 10), child = scopeOf({branch: 'fork'}, 10);
    const save = scope => storage.transaction('readwrite', tx => cacheView(tx, scope));
    const read = scope => storage.transaction('readonly', tx => cached(tx, scope));
    await save(main);
    await engine.ingest({id: 'source', text: 'Original'});
    assert.deepEqual(await read(main), [null, null]);
    await engine.fork({branch: 'fork'});
    await save(main);
    await save(child);
    assert.deepEqual(await read({...child, principal: 'snapshot'}), [null, null]);
    await engine.invalidate('source');
    assert.deepEqual(await read(main), [null, null]);
    assert.equal((await read(child))[0].events.active, 1);
    await storage.transaction('readwrite', async tx => {
        const spans = await branchSpans(tx, child), reads = [];
        const stamp = await branchStamp({get: (...args) => { reads.push(args); return tx.get(...args); }}, child, spans);
        assert.deepEqual(reads, [['derivedVersions', '', child.key], ['derivedVersions', '', main.key]]);
        spans[0].record.parentDerivedVersion++;
        assert.notDeepEqual(await branchStamp(tx, child, spans), stamp);
        await bumpDerivedVersion(tx, main.key);
    });
    assert.deepEqual(await read(child), [null, null]);
});

test('a fork retains the original procedure inputs after the parent supersedes an inherited fact', async () => {
    const storage = new InMemoryAdapter(), engine = new MemoryEngine({storage, clock: () => 10});
    const fact = {kind: 'fact', content: 'Permit', sourceIds: ['trace']};
    await engine.ingest({id: 'trace', text: 'Permit required'});
    await engine.consolidate({units: [{...fact, id: 'old', validFrom: 1},
        {id: 'check', kind: 'procedure', content: 'Check permit', dependsOn: ['old'], sourceIds: ['trace']}]});
    await engine.fork({branch: 'frozen'});
    await engine.consolidate({units: [{...fact, id: 'new', validFrom: 2}], closures: [{id: 'old', by: 'new'}]});
    for (const branch of ['main', 'frozen']) {
        const scope = scopeOf({branch}, 10);
        await storage.transaction('readwrite', tx => cacheView(tx, scope));
        const [stats, graph] = await storage.transaction('readonly', tx => cached(tx, scope));
        assert.deepEqual(stats, await engine.stats(scope));
        assert.deepEqual(graph.stale, await engine.listStaleProcedures(scope));
        assert.equal(graph.procedures.get('check').status, branch === 'main' ? 'stale' : 'fresh');
    }
});

test('future snapshot markers respect fork and ACL bounds, including pre-epoch open intervals', () => {
    const scope = scopeOf({}, -10);
    const marker = {seq: 1, visibility: 'public', occurredAt: 12, ingestedAt: 30};
    const record = {erasureMarkers: [marker, {...marker, occurredAt: 1, visibility: {readers: ['owner']}}],
        redactedSources: [{...marker, ingestedAt: 22}, {...marker, seq: 2, ingestedAt: 1}]};
    const bounds = layer => computeTemporalBoundaries([{record, end: 1}], {events: []}, [layer], scope);
    assert.deepEqual(bounds({units: [{validTo: null}]}), {nextEffective: 12, nextKnown: 22});
    assert.deepEqual(bounds({summaries: [{timeline: 5, updatedAt: 6}]}), {nextEffective: 5, nextKnown: 6});
    assert.deepEqual(bounds({relations: [{validFrom: -15, validTo: 4}], graphClosures: [{ingestedAt: 3}]}),
        {nextEffective: 4, nextKnown: 3});
});

test('explicit reverse edges and counts use plain records, incompatible caches miss safely', async () => {
    const scope = scopeOf({}, 10), bounds = {nextEffective: Infinity, nextKnown: Infinity};
    await new InMemoryAdapter().transaction('readwrite', async tx => {
        const spans = await branchSpans(tx, scope), row = {id: 'p', dependsOn: ['rule']};
        const procedures = new Map([['p', row]]), reverseDeps = new Map([['rule', new Set(['p'])]]);
        await writeCachedProcedureGraph(tx, scope, spans, {procedures}, bounds);
        const graph = await readCachedProcedureGraph(tx, scope, spans);
        assert.ok(graph.reverseDeps.get(partitionKey('unit', 'rule')).has('p'));
        const supplied = {procedures, stale: [], reverseDeps};
        await writeCachedProcedureGraph(tx, scope, spans, {procedures, reverseDeps, stale: new Set(),
            counts: new Map([['fresh', 1]])}, bounds);
        assert.deepEqual(await readCachedProcedureGraph(tx, scope, spans), supplied);
        assert.deepEqual((await tx.get('procGraphCache', scope.key, 'snapshot')).counts, {fresh: 1});
        await tx.put('statsCache', scope.key, 'snapshot', {formatVersion: 2});
        assert.equal(await readCachedStats(tx, scope, spans), null);
        for (const entry of [{formatVersion: 2}, {formatVersion: 1, vectorVersion: -1},
            {formatVersion: 1, vectorVersion: 1, snapshot: {formatVersion: 99}}]) {
            await tx.put('annCache', partitionKey(scope.namespace, 'model'), 'index', entry);
            assert.equal(await readPersistedAnn(tx, scope.namespace, 'model', 1), null);
        }
    });
});
