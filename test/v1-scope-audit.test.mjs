import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import {InMemoryAdapter, IndexedDBAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {HnswIndex} from '../src/core/ann.mjs';
import {writePersistedAnn} from '../src/core/persistent-index.mjs';
import {passageVersion} from '../src/core/text.mjs';
import {packVector, vectorSpanKey} from '../src/core/vectors.mjs';

const adapters = {
    memory: () => new InMemoryAdapter(),
    SQLite: () => new SQLiteAdapter(),
    IndexedDB: () => IndexedDBAdapter.open(crypto.randomUUID())
};
const fact = (id, source, content, validFrom = 1) =>
    ({kind: 'fact', id, generated: true, content, validFrom, sourceIds: [source]});
const encoder = calls => ({
    id: 'scope-test',
    passages(texts) {
        calls.push(...texts);
        return texts.map(text => text.includes('Cobalt') ? [1, 0] : [0, 1]);
    },
    query: () => [1, 0]
});

for (const [name, open] of Object.entries(adapters)) {
    test(name + ' indexes the visible version of a shadowed key and reports only accessible spans', async t => {
        const storage = await open(), calls = [];
        t.after(() => storage.close?.());
        let now = 10;
        const connect = () => new MemoryEngine({storage, clock: () => now, encoder: encoder(calls)});
        const engine = connect(), branch = 'copy', owner = {branch, principal: 'snapshot'};
        const rows = (source, color) => ({
            units: [fact('design', source, color + ' surface')],
            summaries: [{id: 'design', level: 1, generated: true, topic: 'color',
                content: color + ' coating', sourceIds: [source]}]
        });
        await engine.ingest({id: 'base', text: 'Public sample'});
        await engine.consolidate(rows('base', 'Ochre'));
        await engine.fork({branch});
        now = 30;
        await engine.ingest({id: 'restricted', text: 'Cobalt sample', occurredAt: 20, visibility: 'private'}, owner);
        await engine.consolidate({...owner, ...rows('restricted', 'Cobalt')});
        assert.equal((await engine.warmIndexes(owner)).annVectors, 0);
        assert.equal(await engine.indexPending({branch}), 3);
        assert.deepEqual(calls.splice(0), ['Public sample', 'Ochre surface', 'Ochre coating']);
        assert.equal((await engine.stats(owner)).pendingVectors, 3);
        assert.equal(await engine.indexPending(owner), 3);
        assert.deepEqual(calls.splice(0), ['Cobalt sample', 'Cobalt surface', 'Cobalt coating']);
        const cold = connect();
        for (const [scope, raw] of [[{branch}, 1], [{...owner, principal: null}, 1], [{...owner, principal: 'guest'}, 1],
            [{...owner, asOf: 19}, 1], [{...owner, knownAt: 29}, 1], [{branch: 'main'}, 1], [owner, 2]]) {
            const {annVectors, keyAnnVectors} = await cold.warmIndexes(scope);
            assert.deepEqual([annVectors, keyAnnVectors], [raw, 2]);
            const pack = await cold.recall('pigment', {...scope, preset: 'hyper-v2', kinds: ['fact']});
            assert.deepEqual(pack.memoryUnits.map(row => row.content), raw === 2 ? ['Cobalt surface'] : []);
        }
        // The administrative SDK reports all physical spans, including the
        // superseded branch-local key. Neither warming nor reopening re-embeds.
        assert.equal((await cold.warmIndexes()).keyAnnVectors, 4);
        await engine.invalidate('restricted', owner);
        assert.equal((await cold.warmIndexes(owner)).annVectors, 1);
        assert.equal((await cold.stats(owner)).pendingVectors, 0);
        assert.doesNotMatch(JSON.stringify(await cold.recall('sample', {...owner, history: true, preset: 'hyper-v2'})), /Cobalt/u);
        assert.deepEqual(calls, []);
    });
}

test('historical indexing, cached stats and scoped exports respect source and fact clocks independently', async () => {
    const calls = [], engine = new MemoryEngine({clock: () => 40, encoder: encoder(calls)});
    await engine.ingest([{id: 'early', text: 'Filed', occurredAt: 10}, {id: 'late', text: 'Later report', occurredAt: 30}]);
    const edge = (id, objectText, validFrom) => ({id, objectText, validFrom, subjectId: 'office', predicate: 'location',
        cardinality: 'one', sourceIds: ['early']});
    await engine.consolidate({
        units: [fact('now', 'early', 'Known item'), fact('future', 'early', 'Planned item', 35),
            fact('backdated', 'late', 'Later report about yesterday')],
        closures: [{id: 'now', by: 'future'}],
        entities: [{id: 'office', canonicalName: 'Office', sourceIds: ['early']}],
        relations: [edge('origin', 'Level 1', 1), edge('move', 'Level 9', 35)]
    });
    const scope = {asOf: 20};
    await engine.warmIndexes(scope);
    assert.equal((await engine.stats(scope)).units.total, 1);
    assert.equal((await engine.stats(scope)).pendingVectors, 2);
    const [current] = await engine.listUnits(scope);
    assert.equal(current.id, 'now');
    assert.equal(current.validTo, null);
    assert.equal(current.supersededBy, null);
    for (const preset of ['fast-v3', 'hyper-v2']) {
        const pack = await engine.recall('Office location and known item', {...scope, preset, history: true});
        assert.deepEqual(pack.l2Evidence.map(row => row.sourceId), ['early']);
        if (preset === 'fast-v3') {
            assert.equal(pack.relations[0].id, 'origin');
            assert.equal(pack.relations[0].validTo, null);
            assert.equal(pack.relations[0].supersededBy, null);
        }
        assert.doesNotMatch(JSON.stringify(pack), /Later report|Planned item|Level 9|future|backdated|"move"/u);
    }
    assert.equal(await engine.indexPending(scope), 2);
    assert.deepEqual(calls, ['Filed', 'Known item']);
    assert.equal((await engine.stats(scope)).pendingVectors, 0);
    assert.equal((await engine.stats({asOf: 30})).pendingVectors, 2);
    assert.equal((await engine.stats({asOf: 35})).pendingVectors, 3);
    const snapshot = await engine.exportSnapshot(scope);
    assert.doesNotMatch(JSON.stringify(snapshot), /Later report|Planned item|Level 9|future|backdated|move/u);
    const restored = new MemoryEngine({clock: () => 100});
    await restored.importSnapshot(snapshot);
    assert.equal((await restored.stats()).relations, 1);
    assert.deepEqual((await restored.listUnits()).map(row => row.id), ['now']);
});

test('full backups reject scope restrictions instead of silently exporting other readers and branches', async () => {
    const engine = new MemoryEngine({clock: () => 20, encoder: encoder([])});
    await engine.ingest({text: 'Confidential', visibility: 'private'}, {namespace: 'notes', principal: 'author'});
    for (const options of [{principal: 'guest'}, {principal: null}, {branch: 'main'}, {asOf: 10}, {knownAt: 10}]) {
        await assert.rejects(engine.exportSnapshot({namespace: 'notes', full: true, ...options}), /full snapshot/u);
    }
    assert.match(JSON.stringify(await engine.exportSnapshot({namespace: 'notes', full: true})), /Confidential/u);
    assert.doesNotMatch(JSON.stringify(await engine.exportSnapshot({namespace: 'notes'})), /Confidential/u);
    await engine.indexPending({namespace: 'notes', principal: 'author'});
    const request = {namespace: 'notes', principal: 'guest'};
    const backup = engine.exportSnapshot(request), warm = engine.warmIndexes(request);
    delete request.principal;
    request.full = true;
    assert.doesNotMatch(JSON.stringify(await backup), /Confidential/u);
    assert.equal((await warm).annVectors, 0);
});

test('cold restoration replays authoritative vector logs when a persisted source has a hole', async () => {
    const storage = new InMemoryAdapter(), model = 'scope-test/passages-' + passageVersion;
    const connect = () => new MemoryEngine({storage, encoder: encoder([])});
    const engine = connect();
    await engine.ingest([{id: 'a', text: 'Cobalt'}, {id: 'b', text: 'Turquoise'}]);
    await engine.consolidate({units: [{kind: 'fact', content: 'Sample', sourceIds: ['a']}]});
    await engine.indexPending();
    const corrupt = new HnswIndex().add(vectorSpanKey('a', 1), packVector([0, 1]))
        .add(vectorSpanKey('b', 0), packVector([0, 1]));
    await storage.transaction('readwrite', tx => writePersistedAnn(tx, 'default', model, 2, corrupt));
    const restored = connect();
    const pack = await restored.recall('pigment', {kinds: ['fact']});
    assert.deepEqual(pack.l2Evidence.map(row => row.sourceId), ['a']);
    assert.equal((await restored.warmIndexes({branch: 'main'})).annVectors, 2);
});

for (const [name, open] of Object.entries(adapters)) {
    test(name + ' restores full and projected snapshots across adapters without rebinding erased ids', async t => {
        const source = await open();
        t.after(() => source.close?.());
        let now = 10;
        const engine = new MemoryEngine({storage: source, clock: () => now});
        const owner = {principal: 'author'};
        await engine.ingest({id: 'public', text: 'Town survey'});
        await engine.fork({branch: 'before'});
        now = 30;
        await engine.ingest([{id: 'detail', text: 'Glacier survey', visibility: {readers: ['author', 'editor']}, occurredAt: 20},
            {id: 'notes', text: 'Violet survey', visibility: 'private', occurredAt: 20}], owner);
        await engine.consolidate({...owner, summaries: [{id: 'report', level: 1, topic: 'survey', content: 'Violet Glacier',
            timeline: 20, observation: {sessionId: 'default', kind: 'event'}, sourceIds: ['detail', 'notes']}]});
        await engine.fork({branch: 'archive'});
        now = 40;
        await engine.invalidate('notes', owner);
        const save = async options => JSON.parse(JSON.stringify(await engine.exportSnapshot(options)));
        const full = await save({full: true}), scoped = await save(owner);
        assert.doesNotMatch(JSON.stringify(scoped), /Violet/u);
        for (const create of Object.values(adapters)) {
            const storage = await create();
            t.after(() => storage.close?.());
            const connect = () => new MemoryEngine({storage, clock: () => now, encoder: encoder([])});
            const reader = connect(), writer = connect();
            await reader.warmIndexes(owner);
            await writer.importSnapshot(full);
            assert.deepEqual(await reader.exportSnapshot({full: true}), full);
            const archive = {...owner, branch: 'archive'};
            await reader.indexPending(archive);
            await reader.warmIndexes(archive);
            for (const [options, total, violet] of [[archive, 3, true], [{...archive, principal: 'editor'}, 2, false],
                [{...archive, principal: 'visitor'}, 1, false], [{...archive, asOf: 19}, 1, false],
                [{...archive, knownAt: 29}, 1, false], [{...owner, branch: 'before'}, 1, false], [owner, 2, false]]) {
                const stats = await reader.stats(options);
                assert.equal(stats.events.active, total);
                assert.equal(stats.summaries.L1, Number(violet));
                const pack = await reader.recall('survey', {...options, preset: 'hyper-v2', history: true});
                assert.equal(JSON.stringify(pack).includes('Violet'), violet);
            }
            const target = {...owner, namespace: 'copy'};
            await reader.warmIndexes(target);
            const forged = structuredClone(scoped);
            forged.branches[0].events[0].id = 'notes';
            await assert.rejects(writer.importSnapshot(forged, target), /already used/u);
            assert.equal((await reader.stats(target)).events.active, 0);
            await writer.importSnapshot(scoped, target);
            assert.equal((await reader.stats(target)).events.tombstones, 1);
            await assert.rejects(writer.ingest({id: 'notes', text: 'New text'}, target), /already used/u);
            assert.deepEqual(await reader.expand(['notes'], {...target, history: true}), []);
        }
    });
}
