import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {IndexedDBAdapter, InMemoryAdapter, MemoryEngine, SQLiteAdapter, StorageAdapter} from '../src/core/node.mjs';
import {passageVersion} from '../src/core/text.mjs';
import {packVector} from '../src/core/vectors.mjs';
import {engineContract, vectorContract, inheritanceContract} from './core-contract.mjs';

const adapters = [
    ['memory', async () => new InMemoryAdapter()],
    ['IndexedDB', async () => IndexedDBAdapter.open('universal-test-' + crypto.randomUUID())],
    ['SQLite', async () => new SQLiteAdapter()]
];

for (const [name, open] of adapters) {
    test(name + ' keeps ACL, history, consolidation, provenance and snapshots consistent', async t => {
        const storage = await open(), imported = await open();
        t.after(async () => { await storage.close?.(); await imported.close?.(); });
        await engineContract(assert, storage, imported);
    });
    test(name + ' commits packed embeddings outside inference and ignores invalidated jobs', async t => {
        const storage = await open();
        t.after(() => storage.close?.());
        await vectorContract(assert, storage);
    });
    test(name + ' inherits scoped derived rows and records dirty notices on the edited branch', async t => {
        const storage = await open(), imported = await open();
        t.after(async () => { await storage.close?.(); await imported.close?.(); });
        await inheritanceContract(assert, storage, imported);
    });
}

async function concurrentWriters(t, open) {
    const a = await open(), b = await open();
    const first = new MemoryEngine({storage: a}), second = new MemoryEngine({storage: b});
    const one = {id: 'one', text: 'first'}, two = {id: 'two', text: 'second'};
    try {
        const [x, y, retry] = await Promise.all([first.ingest(one), second.ingest(two), second.ingest(one)]);
        assert.deepEqual(retry, x);
        assert.deepEqual([x.seq, y.seq].sort(), [1, 2]);
    } finally {
        await a.close();
        await b.close();
    }
    const reopened = await open();
    t.after(() => reopened.close());
    assert.deepEqual((await new MemoryEngine({storage: reopened}).expand(['one', 'two'])).map(row => row.text), ['first', 'second']);
}

test('IndexedDB serializes separate tabs and persists across handles', async t => {
    const name = 'contents-' + crypto.randomUUID();
    await concurrentWriters(t, () => IndexedDBAdapter.open(name));
});

test('SQLite persists on disk and serializes separate connections', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'universal-sqlite-'));
    try {
        const file = join(directory, 'memory.db');
        await t.test('same WAL file across connections', t => concurrentWriters(t, async () => new SQLiteAdapter(file)));
        const sqlite = new DatabaseSync(file);
        try { assert.equal(sqlite.prepare('PRAGMA journal_mode').get().journal_mode, 'wal'); }
        finally { sqlite.close(); }
    } finally {
        await rm(directory, {recursive: true, force: true});
    }
});

test('recall refreshes branch and vector deltas across engines without per-event reads', async () => {
    const backend = new InMemoryAdapter(), reads = [];
    const meter = {transaction: (mode, fn) => backend.transaction(mode, tx => fn({
        ...tx,
        get: (...args) => { reads.push(['get', ...args]); return tx.get(...args); },
        list: (...args) => { reads.push(['list', ...args]); return tx.list(...args); }
    }))};
    const encoder = {id: 'delta', query: async () => [0, 1], passages: async texts => texts.map(() => [0, 1])};
    const writer = new MemoryEngine({storage: backend, encoder});
    const reader = new MemoryEngine({storage: meter, encoder});
    await writer.ingest(Array.from({length: 30}, (_, i) => ({id: String(i), text: 'Vocabulary ' + i})));
    await writer.fork({branch: 'frozen'});
    await reader.recall('Vocabulary', {branch: 'frozen'});
    await reader.recall('Vocabulary');
    assert.equal(reads.some(([method, table]) => method === 'get' && ['events', 'passages', 'vectors'].includes(table)), false);
    reads.length = 0;
    await reader.recall('Vocabulary');
    assert.equal(reads.some(([method]) => method === 'list'), false);
    await writer.ingest({id: 'new', text: 'Saffron accents'});
    await writer.indexPending({batchSize: 1});
    await reader.recall('Saffron');
    assert.equal(reads.filter(([method, table]) => method === 'list' && table === 'events').length, 1);
    assert.deepEqual(reads.find(([method, table]) => method === 'list' && table === 'events')[3],
        {start: '0000000000000031', end: '0000000000000031'});
    assert.equal(reads.filter(([method, table]) => method === 'list' && table === 'vectorLog').length, 1);
    assert.equal((await reader.recall('Saffron', {semantic: false, branch: 'frozen'})).shouldAbstain, true);
    await writer.invalidate('new');
    assert.equal((await reader.recall('Saffron', {semantic: false})).shouldAbstain, true);
});

test('L2 and all derived groups have independent capacity and are scored under the same byte budget', async () => {
    const engine = new MemoryEngine();
    await engine.ingest(Array.from({length: 5}, (_, i) => ({id: String(i), text: 'Harbor signal lamp ' + i})));
    await engine.consolidate({
        units: [{id: 'fact', kind: 'fact', content: 'Harbor signal fact', sourceIds: ['0']},
            {id: 'procedure', kind: 'procedure', content: 'Harbor procedure', sourceIds: ['0']}],
        summaries: [{id: 'profile', level: 0, topic: 'Harbor', content: 'Harbor signal profile', sourceIds: ['0']},
            {id: 'episode', level: 1, topic: 'Harbor', content: 'Harbor episode', sourceIds: ['0']}]
    });
    const pack = await engine.recall('Harbor signal', {budget: 300});
    assert.equal(pack.l2Evidence.length, 3);
    for (const group of ['l0Profiles', 'l1Episodes', 'memoryUnits', 'procedures']) assert.ok(pack[group][0].score > 0);
    assert.ok(pack.trace.contextBytes <= 300);
    pack.l0Profiles[0].sourceIds.pop();
    assert.deepEqual((await engine.recall('Harbor signal')).l0Profiles[0].sourceIds, ['0']);
});

test('an existing reader sees a snapshot imported by another engine into a previously empty scope', async () => {
    const storage = new InMemoryAdapter(), left = new MemoryEngine({storage}), right = new MemoryEngine({storage});
    const source = new MemoryEngine();
    await source.ingest({id: 'origin', text: 'Ceramic sample'});
    await source.consolidate({summaries: [{id: 'profile', level: 0, topic: 'Ceramic',
        content: 'Sample location', sourceIds: ['origin']}]});
    assert.equal((await left.recall('Ceramic')).shouldAbstain, true);
    await right.importSnapshot(await source.exportSnapshot());
    assert.equal((await left.recall('Ceramic')).l0Profiles[0].id, 'profile');
});

test('an asynchronous consolidator cannot commit from a source changed during inference', async () => {
    let finish, notify;
    const started = new Promise(resolve => { notify = resolve; });
    const engine = new MemoryEngine({
        consolidator: async ({events}) => {
            assert.equal(events.length, 1);
            notify();
            await new Promise(resolve => { finish = resolve; });
            return {units: [{kind: 'fact', content: 'old state', sourceIds: [events[0].id]}]};
        }
    });
    await engine.ingest({id: 'first', text: 'Old state'});
    const consolidation = engine.consolidate();
    await started;
    await engine.invalidate('first');
    finish();
    await assert.rejects(consolidation, /source must be visible/i);
    assert.equal((await engine.recall('old state')).shouldAbstain, true);
});

test('IndexedDB rolls back broken upgrades and recovers after a blocked upgrade', async () => {
    const failedName = 'failed-upgrade-' + crypto.randomUUID();
    await assert.rejects(IndexedDBAdapter.open(failedName, {upgrade: async () => {
        throw new Error('migration failed');
    }}), /migration failed/);
    await assert.rejects(IndexedDBAdapter.open(failedName, {upgrade: () => {
        throw new Error('invalid schema');
    }}), /invalid schema/);
    const name = 'blocked-upgrade-' + crypto.randomUUID();
    const old = await new Promise((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    try {
        await assert.rejects(IndexedDBAdapter.open(name, {version: 2}), /Close other tabs/);
    } finally {
        old.close();
    }
    const newer = await IndexedDBAdapter.open(name, {version: 2});
    try {
        const engine = new MemoryEngine({storage: newer});
        await engine.ingest({id: 'ready', text: 'upgrade works'});
        assert.equal((await engine.expand(['ready']))[0].text, 'upgrade works');
    } finally {
        newer.close();
    }
});

test('legacy vector rows remain indexed after reopening the namespace', async () => {
    const storage = new InMemoryAdapter();
    const encoder = {id: 'legacy', query: async () => [1, 0], passages: () => assert.fail('Unexpected re-embedding')};
    const engine = new MemoryEngine({storage, encoder});
    await engine.ingest({id: 'saved', text: 'Historical vector'});
    const model = encoder.id + '/passages-' + passageVersion;
    await storage.transaction('readwrite', tx =>
        tx.put('vectors', 'default', JSON.stringify([model, 'saved']), [packVector([1, 0])]));
    assert.equal(await engine.indexPending(), 0);
    const pack = await engine.recall('semantic query');
    assert.equal(pack.trace.semantic, 'int8');
    assert.equal(pack.l2Evidence[0].sourceId, 'saved');
});

test('revision chains erase predecessors and derived closures require a later successor', async () => {
    const engine = new MemoryEngine({clock: () => 50});
    await engine.ingest([
        {id: 'v1', text: 'First draft', occurredAt: 1},
        {id: 'v2', text: 'Second draft', occurredAt: 2, replaces: 'v1'},
        {id: 'v3', text: 'Final draft', occurredAt: 3, replaces: 'v2'}
    ]);
    const old = {id: 'old', kind: 'fact', content: 'Old draft', sourceIds: ['v3'], validFrom: 1};
    const next = {...old, id: 'new', content: 'New draft', validFrom: 2};
    await assert.rejects(engine.consolidate({units: [old], closures: [{id: 'old', by: 'missing'}]}), /later unit/);
    const result = await engine.consolidate({units: [{...old, supersededBy: 'new'}, next]});
    assert.equal(result.units[0].supersededBy, 'new');
    assert.deepEqual(await engine.invalidate('v1'), {invalidated: true});
    assert.deepEqual(await engine.expand(['v1', 'v2', 'v3'], {history: true}), []);
});

test('validation rejects invalid dates, missing branches and invalid snapshot parents', async () => {
    const engine = new MemoryEngine();
    await assert.rejects(engine.ingest({id: ' ', text: 'value'}), /non-empty string/);
    await assert.rejects(engine.ingest({text: 'value', occurredAt: '2024-05-01T04:10:00'}), /explicit timezone/);
    await assert.rejects(engine.ingest({text: 'value', occurredAt: Number.MAX_VALUE}), /epoch milliseconds/);
    await assert.rejects(engine.recall('value', {branch: 'missing'}), /Unknown branch/);
    assert.throws(() => new StorageAdapter().transaction(), /must be implemented/);

    const snapshot = await engine.exportSnapshot({full: true});
    const main = snapshot.branches[0];
    await assert.rejects(engine.importSnapshot({...snapshot, branches: [{...main, head: 1, forkSeq: 1}]}),
        /Invalid snapshot branch bounds/);
    const branch = {id: 'branch', parent: 'missing', head: 0, forkSeq: 0, events: []};
    await assert.rejects(engine.importSnapshot({...snapshot, branches: [main, branch]}), /Invalid snapshot parent/);
    assert.equal((await engine.exportSnapshot({full: true})).branches.length, 1);
});

test('fork retries preserve the original fork point and reject reusing the name elsewhere', async () => {
    const engine = new MemoryEngine();
    await engine.ingest({text: 'shared prefix'});
    const fork = await engine.fork({branch: 'side'});
    await engine.ingest({text: 'new main event'});
    assert.deepEqual(await engine.fork({branch: 'side', atSeq: 1}), fork);
    await assert.rejects(engine.fork({branch: 'side', atSeq: 2}), /already exists/);
});
