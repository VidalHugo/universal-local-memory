// node bench/v1-scale-ann.mjs    (offline, no API keys)
import assert from 'node:assert/strict';
import {copyFile, mkdtemp, rm, stat} from 'node:fs/promises';
import {cpus, tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {HnswIndex, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {cosine, packVector} from '../src/core/vectors.mjs';
import {fileHash, root, sourceManifest, writeJson} from './files.mjs';

const vectorConfig = {seed: 77341, clusters: 16, noise: 0.8, dimensions: 384, queries: 50, warmups: 6, append: 10};
// Each public event produces one unique token and one passage. S1 with graph
// and time disabled lets one cosine per eligible vector define the exact scan.
const recall = {retrievalStage: 'S1', limit: 10, budget: 5000, graph: false, temporal: false, adaptive: false, hop2: false};
const coldConfig = {events: 5000, chains: 20, chainLength: 5, revisedChains: 10, revisions: 2, repeats: 15};
const range = (length, fn) => Array.from({length}, (_, i) => fn(i));
const total = values => values.reduce((a, b) => a + b, 0);
const clock = () => Date.UTC(2025, 0, 1);
const round = n => n.toFixed(3);

function latency(values) {
    const sorted = values.toSorted((a, b) => a - b), mid = sorted.length / 2;
    return {p50Ms: (sorted[Math.ceil(mid) - 1] + sorted[Math.floor(mid)]) / 2,
        p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1]};
}

async function timed(work) {
    const start = performance.now();
    const result = await work();
    return {ms: performance.now() - start, result};
}

// Count reads at the adapter boundary, including bounded ranges over events.
// Every open creates both a new SQLite handle and a new engine/cache identity.
async function open(file, work, options = {}) {
    const start = performance.now();
    const db = new SQLiteAdapter(file);
    try {
        const io = {eventScans: 0, eventRows: 0, eventGets: 0, annReads: 0, vectorLogScans: 0, writes: 0};
        const storage = {transaction(mode, run) {
            if (mode === 'readwrite') io.writes++;
            return db.transaction(mode, tx => run({...tx,
                get(table, ...args) {
                    if (table === 'events') io.eventGets++;
                    if (table === 'annCache') io.annReads++;
                    return tx.get(table, ...args);
                },
                list(table, ...args) {
                    const rows = tx.list(table, ...args);
                    if (table === 'vectorLog') io.vectorLogScans++;
                    if (table === 'events') { io.eventScans++; io.eventRows += rows.length; }
                    return rows;
                }
            }));
        }};
        const engine = new MemoryEngine({storage, mode: 'fast', clock, ...options});
        return await work(engine, io, performance.now() - start);
    } finally { await db.close(); }
}

async function disk(file) {
    const db = new DatabaseSync(file, {readOnly: true});
    try {
        const {journal_mode: journalMode} = db.prepare('PRAGMA journal_mode').get();
        assert.equal(journalMode, 'wal');
        const size = async suffix => (await stat(file + suffix)).size;
        const [databaseBytes, walBytes, shmBytes] = await Promise.all(['', '-wal', '-shm'].map(size));
        return {journalMode, databaseBytes, walBytes, shmBytes, totalBytes: databaseBytes + walBytes + shmBytes};
    } finally { db.close(); }
}

function clustered(size) {
    const {seed, clusters, noise, dimensions, queries, warmups, append} = vectorConfig;
    let state = seed;
    const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2147483648 - 1;
    const centers = range(clusters, () => Float32Array.from({length: dimensions}, random));
    const sample = i => centers[i % clusters].map(x => x + noise * random());
    // Generate held-out probes first so every size uses the same queries and document prefix.
    const probes = range(queries + warmups + 1, sample);
    const docs = range(size + append, sample);
    const encoder = {id: 'scale-v1', passages: texts => texts.map(text => docs[Number(text.slice(3))]),
        query: text => probes[Number(text.slice(5))]};
    const packed = docs.slice(0, size).map(packVector);
    const oracle = probes.slice(0, queries).map(probe => {
        const query = packVector(probe);
        return packed.map((vector, i) => ({i, score: cosine(query, vector)}))
            .sort((a, b) => b.score - a.score || b.i - a.i).slice(0, recall.limit).map(hit => 'event-' + hit.i);
    });
    return {encoder, oracle};
}

// Observe the live graph owned by MemoryEngine. Never substitute a separately
// tuned HNSW search for the engine's actual shortlist or hide exact fallbacks.
async function observeGraph(work) {
    const proto = HnswIndex.prototype, {add, searchWithStats} = proto;
    const graph = {adds: 0, searches: 0};
    proto.add = function (...args) {
        graph.adds++;
        return add.apply(this, args);
    };
    proto.searchWithStats = function (...args) {
        const result = searchWithStats.apply(this, args);
        graph.searches++;
        graph.shortlist = args[1];
        graph.visited = result.visited;
        graph.exact = result.exact;
        graph.size = this.size;
        return result;
    };
    try { return await work(graph); }
    finally { Object.assign(proto, {add, searchWithStats}); }
}

async function vectors(dir, size) {
    const file = join(dir, 'ann-' + size + '.sqlite');
    const {encoder, oracle} = clustered(size);
    const event = i => ({id: 'event-' + i, text: 'doc' + i});
    const {queries, warmups, append} = vectorConfig;
    const build = await open(file, async engine => {
        const ingest = await timed(() => engine.ingest(range(size, event)));
        const index = await timed(() => engine.indexPending({batchSize: size}));
        assert.equal(index.result, size);
        return {ingestMs: ingest.ms, indexMs: index.ms, disk: await disk(file)};
    }, {encoder});
    build.checkpointBytes = (await stat(file)).size;
    return observeGraph(graph => open(file, async (engine, io, openMs) => {
        const read = async (id, ann) => {
            const before = graph.searches;
            const {ms, result: pack} = await timed(() => engine.recall('probe' + id, {...recall, ann}));
            assert.equal(pack.trace.vectorIndex, ann ? 'hnsw-int8' : 'exact-int8');
            assert.equal(pack.trace.semantic, 'int8');
            assert.equal(pack.trace.candidates, size);
            assert.equal(pack.trace.plan.channels.lexical, 0);
            assert.equal(graph.searches - before, Number(ann));
            const ids = pack.l2Evidence.map(row => row.sourceId);
            assert.equal(new Set(ids).size, recall.limit);
            return {ms, ids};
        };
        const first = await read(queries + warmups, true);
        const cold = {openMs, firstRecallMs: first.ms, rebuildAdds: graph.adds, ...io};
        assert.equal(graph.size, size);
        assert.ok(graph.shortlist >= recall.limit);
        assert.equal(cold.rebuildAdds, 0);
        assert.ok(cold.annReads > 0);
        assert.equal(cold.vectorLogScans, 0);
        const samples = [];
        for (let i = -warmups; i < queries; i++) {
            const id = i < 0 ? queries + i + warmups : i;
            const pair = [];
            for (const ann of i % 2 ? [true, false] : [false, true]) pair[Number(ann)] = await read(id, ann);
            if (i < 0) continue;
            const [exact, hnsw] = pair;
            assert.deepEqual(exact.ids, oracle[i], 'Exact recall disagrees with exhaustive packed cosine');
            samples.push({id, exactMs: exact.ms, hnswMs: hnsw.ms, visited: graph.visited, fallback: graph.exact,
                hits: hnsw.ids.filter(key => oracle[i].includes(key)).length});
        }
        const exact = latency(samples.map(x => x.exactMs)), hnsw = latency(samples.map(x => x.hnswMs));
        const hits = total(samples.map(x => x.hits)), visited = total(samples.map(x => x.visited));
        assert.equal(graph.adds, 0);
        const addition = await timed(async () => {
            await engine.ingest(range(append, i => event(size + i)));
            return engine.indexPending({batchSize: append});
        });
        assert.equal(addition.result, append);
        assert.equal(graph.adds, append);
        return {size, build, cold, exact, hnsw, shortlist: graph.shortlist, speedupP50: exact.p50Ms / hnsw.p50Ms,
            hits, recallAt10: hits / (queries * recall.limit), exactCosines: size * queries, hnswCosines: visited,
            cosineSavedPct: 100 * (1 - visited / (size * queries)), fallbacks: samples.filter(x => x.fallback).length,
            append: {ms: addition.ms, adds: graph.adds, disk: await disk(file)}, samples};
    }, {encoder}));
}

async function seedProcedures(engine) {
    const {events, chains, chainLength, revisedChains, revisions} = coldConfig;
    const day = 86_400_000;
    const policy = (i, version) => ({kind: 'fact', id: 'rule-' + i + '-v' + version,
        content: 'Lane ' + i + ' requires label ' + version, validFrom: clock() - (revisions + 1 - version) * day,
        sourceIds: ['policy-' + i + '-v' + version]});
    const policies = (n, version) => range(n, i => policy(i, version));
    const sources = rules => rules.map(row => ({id: row.sourceIds[0], text: row.content, occurredAt: row.validFrom}));
    const procedures = range(chains * chainLength, i => {
        const rule = Math.floor(i / chainLength), step = i % chainLength;
        const content = 'Apply label 1 in lane ' + rule + ' at step ' + step;
        return {kind: 'procedure', id: 'step-' + i, outcome: 'success', content, steps: [content],
            sourceIds: ['log-' + i], dependsOn: [step ? 'step-' + (i - 1) : policy(rule, 1).id]};
    });
    const initial = policies(chains, 1);
    const logs = range(events - chains - revisedChains * revisions, i => ({
        id: 'log-' + i, sessionId: 'shift-' + Math.floor(i / 20), occurredAt: initial[0].validFrom + i,
        text: procedures[i]?.content ?? 'Checked package ' + i
    }));
    await engine.ingest([...sources(initial), ...logs]);
    await engine.consolidate({units: [...initial, ...procedures]});
    for (let v = 1; v <= revisions; v++) {
        await engine.fork({branch: 'saved-v' + v});
        const units = policies(revisedChains, v + 1);
        await engine.ingest(sources(units));
        await engine.consolidate({units, closures: units.map((row, i) => ({id: policy(i, v).id, by: row.id}))});
    }
    const branches = {};
    for (let version = 1; version <= revisions + 1; version++) {
        const branch = version > revisions ? 'main' : 'saved-v' + version;
        const stale = await engine.listStaleProcedures({branch, persistCache: false});
        const expected = version === 1 ? [] : procedures.slice(0, revisedChains * chainLength);
        assert.deepEqual(stale.map(row => row.id).sort(), expected.map(row => row.id).sort());
        for (const row of stale) {
            const i = Number(row.id.slice(5)), reason = row.staleReasons[0];
            if (i % chainLength) assert.equal(reason.cause, 'upstream-stale');
            else assert.equal(reason.replacedBy, policy(i / chainLength, version).id);
        }
        branches[branch] = {version, stale: stale.length};
    }
    return branches;
}

async function projections(dir) {
    // persistCache:false suppresses publication but can still read an existing
    // cache. Clone a clean, fully checkpointed database before warming either.
    const files = {uncached: join(dir, 'cold.sqlite'), persisted: join(dir, 'warm.sqlite')};
    const storage = {};
    const branches = await open(files.uncached, async engine => {
        const result = await seedProcedures(engine);
        storage.uncached = {disk: await disk(files.uncached)};
        return result;
    });
    await copyFile(files.uncached, files.persisted);
    const warm = await open(files.persisted, async engine => {
        const result = await timed(() => engine.warmIndexes());
        storage.persisted = {disk: await disk(files.persisted)};
        return result;
    });
    assert.ok(warm.result.statsCached && warm.result.procedureGraphCached);
    const samples = {uncached: [], persisted: []};
    const {repeats, events, chains, chainLength} = coldConfig;
    let reference;
    // Each sample starts cold at the adapter and engine level. The OS page
    // cache remains enabled. Alternate both database and method order.
    for (let i = -1; i < repeats; i++) {
        const methods = i % 2 ? ['stats', 'listStaleProcedures'] : ['listStaleProcedures', 'stats'];
        for (const name of i % 2 ? ['uncached', 'persisted'] : ['persisted', 'uncached']) {
            const cached = name === 'persisted';
            await open(files[name], async (engine, io, openMs) => {
                const sample = {openMs}, result = {};
                for (const method of methods) {
                    const before = io.eventRows;
                    const call = await timed(() => cached ? engine[method]() : engine[method]({persistCache: false}));
                    assert.equal(io.eventRows - before, cached ? 0 : events);
                    sample[method] = call.ms;
                    result[method] = call.result;
                }
                sample.openAndBoth = openMs + sample.stats + sample.listStaleProcedures;
                assert.equal(result.stats.events.active, events);
                assert.equal(result.stats.units.byKind.procedure, chains * chainLength);
                assert.equal(result.stats.staleProcedures, branches.main.stale);
                reference ??= result;
                assert.deepEqual(result, reference);
                assert.equal(io.writes, 0);
                assert.equal(io.eventGets, 0);
                assert.equal(io.eventScans, cached ? 0 : 2);
                if (i >= 0) samples[name].push({...sample, eventScans: io.eventScans, eventRows: io.eventRows});
            });
        }
    }
    const metrics = {};
    for (const key of ['stats', 'listStaleProcedures', 'openAndBoth']) {
        const uncached = latency(samples.uncached.map(x => x[key])), persisted = latency(samples.persisted.map(x => x[key]));
        metrics[key] = {uncached, persisted, speedupP50: uncached.p50Ms / persisted.p50Ms};
    }
    for (const [name, file] of Object.entries(files)) storage[name] = {...storage[name], checkpointBytes: (await stat(file)).size,
        eventScans: total(samples[name].map(x => x.eventScans)), eventRows: total(samples[name].map(x => x.eventRows))};
    return {...coldConfig, procedures: chains * chainLength, branches, warm, storage, metrics, samples};
}

function report({trackA, trackB}) {
    console.log('## A. Fast mode, 384-D Int8, 50 paired engine recalls per size\n');
    console.log('| Events | Recall@10 | Cosines saved | Exact P50/P95 ms | HNSW P50/P95 ms | P50 ratio | Cold rebuild adds | Append 10 ms | DB MiB |');
    console.log('|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    const timing = t => round(t.p50Ms) + '/' + round(t.p95Ms);
    for (const r of trackA) console.log('|', r.size, '|', (100 * r.recallAt10).toFixed(1) + '%', '|',
        r.cosineSavedPct.toFixed(2) + '%', '|', timing(r.exact), '|', timing(r.hnsw), '|', round(r.speedupP50) + 'x',
        '|', r.cold.rebuildAdds, '|', round(r.append.ms), '|', round(r.build.checkpointBytes / 2 ** 20), '|');
    console.log('\n## B. Cold SQLite projections, 5,000 events, 100 procedures, 15 reopens per condition\n');
    console.log('| Operation | Uncached P50 ms | Persisted P50 ms | P50 ratio |');
    console.log('|---|---:|---:|---:|');
    for (const [name, m] of Object.entries(trackB.metrics)) console.log('|', name, '|', round(m.uncached.p50Ms),
        '|', round(m.persisted.p50Ms), '|', round(m.speedupP50) + 'x', '|');
    console.log('\nEvent scans across measured calls, uncached', trackB.storage.uncached.eventScans,
        'and persisted', trackB.storage.persisted.eventScans + '. Stale procedures', trackB.branches.main.stale + '.');
}

const {values} = parseArgs({options: {fast: {type: 'boolean'}, help: {type: 'boolean'}}});
if (values.help) {
    console.log('node bench/v1-scale-ann.mjs [--fast]\nDefault sizes 1500, 5000, 10000. --fast selects only the 10000-event fast-mode case plus cold projections.');
} else {
    const dir = await mkdtemp(join(tmpdir(), 'ulm-scale-'));
    try {
        const trackA = [];
        for (const size of values.fast ? [10000] : [1500, 5000, 10000]) trackA.push(await vectors(dir, size));
        const receipt = {schemaVersion: 1, measuredAt: new Date().toISOString(), node: process.version,
            sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
            scriptSha256: await fileHash(import.meta.filename), sourceSha256: (await sourceManifest()).sha256,
            mode: 'fast', vectorConfig, recall,
            timing: 'Median and nearest-rank P95 in ms. Alternating paired reads. OS page cache enabled. Append includes ingest and indexing.',
            trackA, trackB: await projections(dir)};
        await writeJson(join(root, 'bench/results/v1-scale-ann.json'), receipt);
        report(receipt);
    } finally { await rm(dir, {force: true, recursive: true, maxRetries: 3}); }
}
