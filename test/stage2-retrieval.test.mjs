import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import {BranchIndexCache} from '../src/core/branch-index.mjs';
import {derivedLayers, mergeDerived, visibleDerived} from '../src/core/derived.mjs';
import {scopeOf} from '../src/core/model.mjs';
import {retrieveFiveWays} from '../src/core/retrieval-five.mjs';
import {IndexedDBAdapter, InMemoryAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {packVector} from '../src/core/vectors.mjs';
import {passageVersion} from '../src/core/text.mjs';

function fixture(storage, encoder) {
    let now = Date.UTC(2025, 0, 1);
    const engine = new MemoryEngine({storage, clock: () => now, encoder});
    const cache = new BranchIndexCache(), model = encoder && encoder.id + '/passages-' + passageVersion;
    async function rank(query, options = {}) {
        const scope = scopeOf(options, now);
        return storage.transaction('readonly', async tx => {
            const state = await cache.read(tx, scope, model);
            const layers = await derivedLayers(tx, scope, state.spans, (tx, key) => cache.loadDerived(tx, key));
            const merged = mergeDerived(layers, scope, state);
            const projection = visibleDerived(merged, scope, options.history);
            const keys = await cache.readKeys(tx, scope, state, layers, model);
            return retrieveFiveWays({state: {...state, evidence: merged.evidence}, keys, projection,
                queries: [query], referenceTime: scope.asOf, ...options});
        });
    }
    return {engine, rank, setClock: ms => { now = ms; }};
}

const adapters = [['memory', () => new InMemoryAdapter()], ['SQLite', () => new SQLiteAdapter()],
    ['IndexedDB', () => IndexedDBAdapter.open('stage2-graph-' + crypto.randomUUID())]];

for (const [name, open] of adapters) test(name + ' walks scoped alias and relation edges to cited sources in other sessions', async t => {
    const storage = await open();
    t.after(() => storage.close?.());
    const {engine, rank, setClock} = fixture(storage);
    const day = 86_400_000, first = Date.UTC(2025, 0, 1);
    await engine.ingest([{id: 'intro', text: 'I met a custodian.', sessionId: 'a'},
        {id: 'map', text: 'The residence is near a marsh.', sessionId: 'b'}]);
    await engine.consolidate({entities: [
        {id: 'a', canonicalName: 'Etta', aliases: ['Charlock'], sourceIds: ['intro']},
        {id: 'alias', canonicalName: 'Charlock', sourceIds: ['intro']},
        {id: 'b', canonicalName: 'Salma', sourceIds: ['intro']},
        {id: 'c', canonicalName: 'Harrier quay', sourceIds: ['map']}],
    units: [{id: 'home', kind: 'fact', content: 'The home is a quay.', sourceIds: ['map'], generated: true}],
    relations: [{id: 'colleague', subjectId: 'alias', predicate: 'colleague', objectId: 'b', sourceIds: ['intro']},
        {id: 'residence', subjectId: 'b', predicate: 'home', objectId: 'c', unitId: 'home', cardinality: 'one', sourceIds: ['map']}]});
    const noGraph = await rank('Charlock', {graph: false});
    assert.ok(!noGraph.candidates.some(hit => hit.row.id === 'map'));
    const current = await rank('Charlock');
    assert.deepEqual(Object.keys(current.channels), ['lexical', 'dense', 'graph', 'temporal', 'standing']);
    const mapped = current.candidates.find(hit => hit.row.id === 'map');
    assert.ok(mapped.channels.graph > 0);
    assert.match(mapped.paths.flat().join(' '), /Salma|residence|home/);
    assert.ok(current.candidates.some(hit => hit.row.id === 'home' && hit.channels.graph));
    assert.equal(current.candidates.filter(hit => hit.kind === 'entity' && hit.row.aliases.includes('Charlock')).length, 1);
    await engine.fork({branch: 'cut'});
    setClock(first + day * 3);
    await engine.ingest({id: 'report', text: 'The new residence is south.', sessionId: 'c'});
    await engine.consolidate({relations: [{id: 'move', subjectId: 'b', predicate: 'home', objectText: 'Dellstead',
        validFrom: first + day, cardinality: 'one', sourceIds: ['report']}]});
    const currentIds = async opts => (await rank('Charlock', opts)).candidates.filter(doc => doc.kind === 'relation').map(doc => doc.row.id);
    assert.ok(!(await currentIds({})).includes('residence'));
    assert.ok((await currentIds({})).includes('move'));
    assert.ok((await currentIds({history: true})).includes('residence'));
    assert.ok((await currentIds({asOf: first})).includes('residence'));
    assert.ok(!(await currentIds({asOf: first})).includes('move'));
    assert.ok((await currentIds({asOf: first + day, knownAt: first + day})).includes('residence'));
    assert.ok((await currentIds({asOf: first + day})).includes('move'));
    assert.ok((await currentIds({branch: 'cut'})).includes('residence'));
    await engine.ingest({id: 'private', text: 'Classified alpine residence.', visibility: 'private'}, {principal: 'owner'});
    await engine.consolidate({principal: 'owner', relations: [{id: 'classified', subjectId: 'b', predicate: 'second home',
        objectText: 'Hiddenvale', sourceIds: ['private']}]});
    const owner = await rank('Hiddenvale', {principal: 'owner'});
    assert.ok(owner.candidates.some(doc => doc.row.id === 'private'));
    const guest = await rank('Charlock Hiddenvale');
    assert.ok(!JSON.stringify(guest.candidates).includes('Hiddenvale'));
    assert.ok(!guest.candidates.some(doc => doc.sourceIds.includes('private')));
});

test('joint text and Int8 views merge subqueries and admit relevant standing context and interval overlaps', async () => {
    const encoder = {id: 'local-test', passages: async texts => texts.map(text => text.includes('ochre') ? [1, 0] : [0, 1])};
    const {engine, rank} = fixture(new InMemoryAdapter(), encoder);
    await engine.ingest([{id: 'one', text: 'An ochre glaze.', sessionId: 's'}, {id: 'two', text: 'A seal with wax.', sessionId: 't'}]);
    await engine.consolidate({units: [{id: 'clay', kind: 'fact', generated: true, content: 'The glaze looks ochre.', sourceIds: ['one'],
        eventTime: {from: Date.UTC(2024, 5, 1), to: Date.UTC(2024, 5, 30)}}],
    summaries: [{id: 'memo', level: 1, generated: true, topic: 'glaze', content: 'Collected ochre pigment.', sourceIds: ['one']},
        {id: 'taste', level: 0, generated: true, topic: 'pottery', content: 'A preference for ochre.', sourceIds: ['one']}]});
    await engine.indexPending();
    const queryVectors = [packVector([1, 0]), packVector([0, 1])];
    const result = await rank('ochre', {queryVectors, queries: ['ochre', 'wax'], plan: {intent: 'profile_preference'}});
    assert.ok(result.candidates.some(hit => hit.kind === 'profile' && hit.channels.standing));
    for (const kind of ['cell', 'observation', 'passage']) {
        assert.ok(result.candidates.some(hit => hit.kind === kind && hit.channels.dense && hit.channels.lexical));
    }
    assert.equal(new Set(result.candidates.map(doc => doc.id)).size, result.candidates.length);
    assert.ok(result.candidates.find(doc => doc.row.id === 'two').queryIndices.includes(1));
    assert.ok(!(await rank('ochre')).candidates.some(doc => doc.kind === 'profile'));
    const june = await rank('ochre', {temporal: {from: '2024-06-10', to: '2024-06-11'},
        plan: {windows: [{from: Date.UTC(2024,5,10), to: Date.UTC(2024,5,11)}]}});
    assert.deepEqual(june.candidates.map(hit => hit.row.id).sort(), ['clay', 'one']);
    assert.ok(june.candidates.every(hit => hit.channels.temporal));
});
