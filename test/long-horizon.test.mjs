import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {IndexedDBAdapter, InMemoryAdapter, MemoryEngine, RetrievalIndex, SQLiteAdapter} from '../src/core/node.mjs';

for (const [name, open] of [
    ['memory', () => new InMemoryAdapter()],
    ['SQLite', () => new SQLiteAdapter()],
    ['IndexedDB', () => IndexedDBAdapter.open('rolling-' + crypto.randomUUID())]
]) {
    test(name + ' folds committed windows while preserving originals, forks, permissions and L0', async t => {
        const storage = await open(), cloned = await open();
        t.after(async () => { await storage.close?.(); await cloned.close?.(); });
        let now = 10;
        const engine = new MemoryEngine({storage, clock: () => now});
        const rolling = {windowTurns: 2};
        const events = Array.from({length: 8}, (_, i) => ({
            id: 'e' + (i + 1), text: 'Garden plan ' + (i + 1), occurredAt: i + 1,
            metadata: {topic: 'garden'}, ...(i === 6 && {visibility: {readers: ['Ann']}, text: 'private draft'})
        }));
        await engine.ingest(events.slice(0, 4), {rolling});
        const [profile] = (await engine.consolidate({summaries: [{id: 'garden-profile', level: 0, topic: 'garden',
            sourceIds: ['e1'], content: 'Garden coordinator'}]})).summaries;
        await engine.fork({branch: 'yesterday'});
        now = 20;
        await engine.ingest(events.slice(4), {rolling});
        const visible = async (opts = {}) => (await engine.exportSnapshot(opts)).branches[0].summaries;
        const l1 = rows => rows.filter(row => row.level === 1);
        assert.deepEqual(await engine.foldHistory(rolling), {throughSeq: 8, pendingTurns: 0});
        const current = await visible();
        assert.deepEqual(current.find(row => row.level === 0), profile);
        assert.equal(l1(current).length, 1);
        assert.deepEqual([l1(current)[0].fold.from, l1(current)[0].fold.to], [1, 8]);
        assert.equal(l1(await visible({principal: 'Ann'})).length, 2);
        assert.equal(l1(await visible({knownAt: 10}))[0].fold.to, 4);
        assert.equal(l1(await visible({branch: 'yesterday'}))[0].fold.to, 4);
        assert.equal(JSON.stringify(current).includes('private draft'), false);
        assert.equal((await engine.expand(events.map(row => row.id), {principal: 'Ann'})).length, 8);
        const full = await engine.exportSnapshot({full: true});
        const clone = new MemoryEngine({storage: cloned, clock: () => now});
        await clone.importSnapshot(full);
        assert.deepEqual(await clone.foldHistory(rolling), {throughSeq: 8, pendingTurns: 0});
        const roundtrip = (await clone.exportSnapshot()).branches[0].summaries;
        assert.deepEqual(roundtrip, current);
        await engine.invalidate('e8');
        const revised = await visible();
        assert.ok(l1(revised).length > 0);
        assert.ok(revised.every(row => !row.sourceIds.includes('e8')));
        assert.deepEqual(await engine.expand(['e8']), []);
        await assert.rejects(engine.ingest({id: 'bad', text: 'rollback'}, {rolling: {windowTurns: 1}}), /windowTurns/);
        assert.deepEqual(await engine.expand(['bad']), []);
    });
}

test('partition postings restrict selective archive queries and preserve broad, partial and filtered searches', () => {
    const index = new RetrievalIndex(), allowed = new Map();
    for (let i = 0; i < 1510; i++) {
        const id = String(i);
        index.set({id, seq: i, occurredAt: 0, parts: [{text: i === 4 ? 'common chartreuse map' : 'common blue map'}]});
        allowed.set(id, true);
    }
    assert.deepEqual([...index.archiveCandidates(['chartreuse map'], allowed)], ['4']);
    assert.equal(index.archiveCandidates(['common'], allowed), undefined);
    assert.equal(index.archiveCandidates(['chartreuse', 'undocumented'], allowed), undefined);
    allowed.delete('4');
    assert.equal(index.archiveCandidates(['chartreuse'], allowed), undefined);
    const subset = index.prepare('common map', {allowed: new Set(['7'])});
    assert.deepEqual(subset.rows.map(row => row.id), ['7']);
    assert.equal(subset.word('common').length, 1);
});
