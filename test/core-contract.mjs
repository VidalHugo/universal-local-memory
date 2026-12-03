import {MemoryEngine} from '../src/core/index.mjs';

// The same suite is used with Node adapters and real IndexedDB in Edge.
export async function engineContract(assert, storage, importedStorage) {
    let now = 1000;
    const engine = new MemoryEngine({storage, clock: () => now});
    const original = await engine.ingest({id: 'address', text: ' Address is Oak Road. 📬\n', occurredAt: 100});
    assert.equal(original.text, ' Address is Oak Road. 📬\n');
    assert.equal(original.seq, 1);
    assert.deepEqual(await engine.ingest({id: 'address', text: original.text, occurredAt: 100}), original);
    await assert.rejects(() => engine.ingest({id: 'address', text: 'another'}), /different content/);
    await engine.ingest({id: 'restricted', text: 'Address is sealed sapphire.', visibility: {readers: ['owner']}});
    await engine.ingest({id: 'sealed', text: 'Opaque vault', visibility: 'private'});
    await engine.ingest({id: 'address', text: 'Address in another namespace', namespace: 'other'});
    await engine.fork({branch: 'before-update', atSeq: 1});
    await engine.fork({branch: 'early', from: 'before-update', atSeq: 0});
    await engine.fork({branch: 'after-private'});

    await engine.consolidate({
        units: [{id: 'old-state', kind: 'fact', content: 'Address on Oak Road', sourceIds: ['address'], validFrom: 100}],
        summaries: [{id: 'root-summary', level: 0, topic: 'Address', content: 'Oak Road profile', sourceIds: ['address']}]
    });
    await engine.consolidate({branch: 'before-update',
        summaries: [{id: 'branch-summary', level: 1, topic: 'Address', content: 'Oak Road episode', sourceIds: ['address']}]});
    await engine.consolidate({principal: 'owner',
        summaries: [{id: 'private-summary', level: 0, topic: 'Address', content: 'Sapphire profile', sourceIds: ['address', 'restricted']}]});
    await assert.rejects(() => engine.consolidate({summaries: [
        {id: 'uncommitted', level: 0, topic: 'Address', content: 'uncommitted', sourceIds: ['address']},
        {id: 'forbidden', level: 0, topic: 'Address', content: 'unreadable', sourceIds: ['restricted']}
    ]}), /source must be visible/i);
    await assert.rejects(() => engine.ingest([
        {id: 'not-saved', text: 'First of two events'},
        {id: 'address', text: 'Bad retry'}
    ]), /different content/);
    assert.deepEqual(await engine.expand(['not-saved', 'restricted', 'sealed']), []);
    const owner = await engine.recall('address sapphire', {principal: 'owner', limit: 8});
    assert.equal(owner.l0Profiles.some(row => row.id === 'private-summary'), true);
    assert.equal(owner.l0Profiles.some(row => row.id === 'uncommitted'), false);
    assert.equal((await engine.recall('sapphire', {branch: 'early'})).shouldAbstain, true);

    now = 2000;
    const update = await engine.ingest({id: 'update', text: 'Address is Pine Road.', replaces: 'address', occurredAt: 500});
    assert.equal(update.seq, 4);
    await assert.rejects(() => engine.ingest({id: 'bad-acl', text: 'x', replaces: 'update', visibility: 'private'}),
        /same visibility/);
    await assert.rejects(() => engine.ingest({id: 'bad-branch', text: 'x', branch: 'before-update', replaces: 'update'}),
        /prior source/);
    assert.deepEqual((await engine.expand(['address', 'update'])).map(row => row.id), ['update']);
    assert.deepEqual((await engine.expand(['address', 'update'], {knownAt: 1500})).map(row => row.id), ['address']);
    assert.deepEqual((await engine.expand(['address', 'update'], {asOf: 450})).map(row => row.id), ['address']);
    assert.deepEqual((await engine.expand(['address', 'update'], {history: true})).map(row => row.id), ['address', 'update']);
    assert.deepEqual((await engine.expand(['address', 'update'], {branch: 'before-update'})).map(row => row.id), ['address']);
    assert.deepEqual((await engine.expand(['address'], {namespace: 'other'})).map(row => row.text), ['Address in another namespace']);
    const active = await engine.recall('address', {limit: 12, history: true});
    assert.equal(active.l0Profiles.length, 0);
    assert.equal(active.historicalStates.some(row => row.sourceId === 'address'), true);
    assert.equal((await engine.recall('address', {branch: 'before-update', limit: 8})).l1Episodes.length, 1);
    assert.deepEqual((await engine.diff({left: 'main', right: 'before-update'})).left.map(row => row.id), ['update']);
    assert.deepEqual((await engine.diff({left: 'early', right: 'after-private'})).right.map(row => row.id), ['address']);

    now = 3000;
    await engine.ingest({id: 'schedule', text: 'Maintenance schedule changed', occurredAt: 200});
    await engine.consolidate({units: [
        {id: 'tuesday', kind: 'fact', content: 'Maintenance Tuesday', sourceIds: ['schedule'], validFrom: 10},
        {id: 'friday', kind: 'fact', content: 'Maintenance Friday', sourceIds: ['schedule'], validFrom: 500},
        {id: 'guide', kind: 'procedure', content: 'Maintenance procedure', sourceIds: ['schedule'], validFrom: 10}
    ]});
    now = 4000;
    await engine.consolidate({closures: [{id: 'tuesday', by: 'friday'}]});
    const query = options => engine.recall('maintenance', {limit: 12, ...options});
    assert.deepEqual((await query({})).memoryUnits.map(row => row.id), ['friday']);
    assert.deepEqual((await query({knownAt: 3500})).memoryUnits.map(row => row.id).sort(), ['friday', 'tuesday']);
    assert.deepEqual((await query({asOf: 400})).memoryUnits.map(row => row.id), ['tuesday']);
    assert.equal((await query({history: true})).historicalStates.some(row => row.supersededBy === 'friday' && row.validTo === 500), true);
    assert.equal((await query({})).procedures[0].id, 'guide');

    assert.deepEqual(await engine.invalidate('restricted'), {invalidated: false});
    assert.deepEqual(await engine.invalidate('address'), {invalidated: true});
    assert.deepEqual(await engine.invalidate('address'), {invalidated: false});
    assert.deepEqual(await engine.expand(['address', 'update'], {history: true, knownAt: 1000}), []);
    const tiny = await engine.recall('address', {branch: 'before-update', budget: 19, limit: 1});
    assert.equal(tiny.l2Evidence.length, 1);
    const excerpt = tiny.l2Evidence[0];
    assert.equal(original.text.slice(excerpt.start, excerpt.end), excerpt.text);
    assert.equal(tiny.trace.contextBytes <= 19, true);

    const scoped = await engine.exportSnapshot({branch: 'after-private'});
    assert.deepEqual(scoped.branches.flatMap(row => row.events.map(event => event.id)), ['address']);
    assert.equal(JSON.stringify(await engine.exportSnapshot()).includes('Pine Road'), false);
    const full = JSON.parse(JSON.stringify(await engine.exportSnapshot({full: true})));
    assert.equal(full.branches.find(row => row.id === 'before-update').events.length, 0);
    const dirty = full.branches.find(row => row.id === 'main').dirty;
    assert.equal(dirty.filter(notice => notice.id === 'root-summary').length, 2);
    assert.equal(full.branches.find(row => row.id === 'before-update').dirty.length, 0);
    const imported = new MemoryEngine({storage: importedStorage, clock: () => now});
    const broken = structuredClone(full);
    broken.branches.find(row => row.id === 'before-update').summaries[0].sourceIds = ['update'];
    await assert.rejects(() => imported.importSnapshot(broken), /source must be visible/i);
    assert.equal((await imported.exportSnapshot()).branches[0].events.length, 0);
    const stats = await imported.importSnapshot(full);
    assert.equal(stats.branches, 4);
    assert.deepEqual(await imported.exportSnapshot({full: true}), full);
    assert.deepEqual(await imported.expand(['restricted']), []);
    assert.deepEqual((await imported.expand(['restricted'], {principal: 'owner'})).map(row => row.id), ['restricted']);
    assert.deepEqual(await imported.expand(['address'], {history: true}), []);
    await assert.rejects(() => imported.importSnapshot(full), /in use/);
}

export async function vectorContract(assert, storage) {
    const query = new Float32Array([0, 1, 0]);
    let calls = 0, encode;
    const engine = new MemoryEngine({storage, encoder: {
        id: 'test-encoder',
        query: async () => query,
        passages: texts => {
            calls++;
            assert.equal(texts.some(text => text.includes('unauthorized')), false);
            return new Promise(resolve => { encode = () => resolve(texts.map(() => query)); });
        }
    }});
    await engine.ingest([
        {id: 'blue', text: 'Azure bluebird'},
        {id: 'private', text: 'An unauthorized passage', visibility: 'private'}
    ]);
    assert.equal(calls, 0);
    const indexing = engine.indexPending();
    while (!encode) await new Promise(resolve => setTimeout(resolve, 0));
    await engine.ingest({id: 'extra', text: 'Unrelated observation'});
    encode();
    assert.equal(await indexing, 1);
    const hit = await engine.recall('bird');
    assert.equal(hit.l2Evidence[0].sourceId, 'blue');
    assert.equal(hit.trace.semantic, 'int8');
    assert.equal((await engine.recall('bird', {semantic: false})).shouldAbstain, true);
    const [record] = await storage.transaction('readonly', tx => tx.list('vectorLog', JSON.stringify(['default', 'test-encoder/passages-2'])));
    assert.equal(record.value.vectors[0].values instanceof Int8Array, true);
    assert.deepEqual([...record.value.vectors[0].values], [0, 127, 0]);
    encode = undefined;
    const obsolete = engine.indexPending();
    while (!encode) await new Promise(resolve => setTimeout(resolve, 0));
    await engine.invalidate('extra');
    encode();
    assert.equal(await obsolete, 0);
}

export async function inheritanceContract(assert, storage, importedStorage) {
    let now = 100;
    const engine = new MemoryEngine({storage, clock: () => now});
    const scope = {namespace: 'inheritance'};
    await engine.ingest({id: 'shared', text: 'Garden schedule publicly agreed'}, scope);
    await engine.fork({...scope, branch: 'side'});
    await engine.fork({...scope, branch: 'sibling'});
    const side = {...scope, branch: 'side'};
    now = 110;
    const units = ['Monday', 'Tuesday'].map((day, i) =>
        ({id: day, kind: 'fact', content: 'Garden ' + day, sourceIds: ['shared'], validFrom: 1 + i}));
    await engine.consolidate({...scope, units, closures: [{id: 'Monday', by: 'Tuesday'}],
        summaries: [{id: 'summary', level: 0, topic: 'Garden', content: 'Garden schedule', sourceIds: ['shared']}]});
    await engine.ingest({id: 'root-later', text: 'Garden root tail'}, scope);
    await engine.consolidate({...scope, summaries: [{id: 'tail-profile', level: 0, topic: 'Garden',
        content: 'Root-only future context', sourceIds: ['root-later']}]});
    const inherited = await engine.recall('Garden', side);
    assert.deepEqual(inherited.memoryUnits.map(row => row.id), ['Tuesday']);
    assert.deepEqual(inherited.l0Profiles.map(row => row.id), ['summary']);

    now = 120;
    await engine.consolidate({...side, units: [{id: 'Friday', kind: 'fact', content: 'Garden Friday',
        sourceIds: ['shared'], validFrom: 3}], closures: [{id: 'Monday', by: 'Friday'}],
    summaries: [{id: 'summary', level: 0, topic: 'Garden', content: 'Garden fork schedule', sourceIds: ['shared']}]});
    const sibling = await engine.recall('Garden', {...scope, branch: 'sibling'});
    assert.equal(sibling.l0Profiles[0].content, 'Garden schedule');
    const merged = await engine.recall('Garden', {...side, history: true});
    assert.equal(merged.l0Profiles[0].content, 'Garden fork schedule');
    assert.equal(merged.historicalStates.find(row => row.id === 'Monday').supersededBy, 'Friday');
    assert.equal((await engine.recall('Garden', {...side, knownAt: 115})).l0Profiles[0].content, 'Garden schedule');

    const frozen = await engine.exportSnapshot(side);
    const [projected] = frozen.branches;
    assert.deepEqual(projected.summaries.map(row => row.content), ['Garden fork schedule']);
    assert.equal(projected.units.length, 3);
    assert.equal(projected.closures[0].by, 'Friday');
    const imported = new MemoryEngine({storage: importedStorage, clock: () => now});
    await imported.importSnapshot(frozen);
    assert.equal((await imported.recall('Garden', {...side, history: true})).historicalStates[0].supersededBy, 'Friday');
    await imported.importSnapshot(await engine.exportSnapshot({...scope, full: true}), {namespace: 'all'});
    assert.equal((await imported.recall('Garden', {namespace: 'all', branch: 'side', history: true})).historicalStates[0].supersededBy, 'Friday');

    await engine.ingest({id: 'side-revision', text: 'Garden revised', replaces: 'shared'}, side);
    await engine.consolidate({...side, summaries: [{id: 'revised', level: 1, topic: 'Garden',
        content: 'Revised Garden', sourceIds: ['side-revision']}]});
    await storage.transaction('readwrite', tx => tx.delete('summaries', JSON.stringify(['inheritance', 'side']), 'revised'));
    assert.deepEqual(await engine.invalidate('shared', side), {invalidated: true});
    const backup = await engine.exportSnapshot({...scope, full: true});
    const branch = backup.branches.find(row => row.id === 'side');
    assert.equal(branch.dirty.filter(row => row.origin === 'main' && row.id === 'summary').length, 2);
    assert.equal(backup.branches.find(row => row.id === 'main').dirty.length, 0);
    assert.equal((await engine.recall('Garden', side)).shouldAbstain, true);
    assert.equal((await engine.recall('Garden', {...scope, branch: 'sibling'})).l0Profiles[0].dirtyCount, 0);
}
