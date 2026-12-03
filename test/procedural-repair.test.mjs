import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {InMemoryAdapter, IndexedDBAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';

const fact = (id, content, source, validFrom) => ({id, content, kind: 'fact', sourceIds: [source], validFrom});
const proc = (id, content, dependsOn, extra = {}) => ({id, kind: 'procedure', content, dependsOn, sourceIds: ['trace'],
    steps: [content, 'Record the signature'], verificationChecks: ['Check the seal'], ...extra});
const adapters = {memory: () => new InMemoryAdapter(), sqlite: () => new SQLiteAdapter(),
    indexedDB: () => IndexedDBAdapter.open('stage4-repair-' + crypto.randomUUID())};
for (const [name, open] of Object.entries(adapters)) {
    test(name + ' isolates a multiversion repair across forks, effective time, knowledge time and snapshots', async t => {
        let now = 10;
        const storage = await open(), destination = await open();
        t.after(async () => { await storage.close?.(); await destination.close?.(); });
        const engine = new MemoryEngine({storage, clock: () => now});
        await engine.ingest([{id: 'trace', text: 'Observed a working sequence'}, {id: 'first', text: 'Rules in force'}]);
        const old = fact('older', 'Dial west', 'first', 1), current = fact('current', 'Dial east', 'first', 2);
        await engine.consolidate({units: [old, current, proc('legacy', 'Dial west', ['older'], {scopeConditions: {track: 'long'}}),
            proc('operator', 'Dial east', ['current'], {scopeConditions: {track: 'short'}, strategy: {action: 'Dial east'}}),
            proc('audit', 'For audit, dial east twice', ['operator'])]});
        await engine.fork({branch: 'fixed'});
        now = 30;
        await engine.ingest({id: 'change', text: 'Changed dial direction', occurredAt: 15});
        await engine.consolidate({units: [fact('newer', 'Dial north', 'change', 20)], closures: [{id: 'current', by: 'newer'}]});
        const stale = await engine.listStaleProcedures();
        assert.deepEqual(stale.map(r => r.id).sort(), ['audit', 'operator']);
        assert.deepEqual(stale.find(r => r.id === 'operator').staleReasons,
            [{dependencyKind: 'unit', dependencyId: 'current', cause: 'superseded', replacedBy: 'newer'}]);
        assert.equal(stale.find(r => r.id === 'audit').staleReasons[0].cause, 'upstream-stale');
        assert.deepEqual(await engine.listStaleProcedures({knownAt: 25}), []);
        assert.deepEqual(await engine.listStaleProcedures({asOf: 19}), []);
        assert.deepEqual(await engine.listStaleProcedures({branch: 'fixed'}), []);
        const result = await engine.repairStaleProcedures();
        assert.equal(result.repairedCount, 2);
        assert.equal(result.skippedHealthyCount, 1);
        assert.equal(result.repairTokens, 0);
        const [a, b] = result.units;
        assert.deepEqual(a.strategy, {action: 'Dial north'});
        assert.deepEqual(a.steps, ['Dial north', 'Record the signature']);
        assert.deepEqual(a.verificationChecks, ['Check the seal']);
        assert.ok(b.content.includes('north'));
        assert.deepEqual(b.dependsOn, [{kind: 'unit', id: a.id}]);
        assert.deepEqual(a.sourceIds.sort(), ['change', 'trace']);
        assert.deepEqual(b.sourceIds.sort(), ['change', 'trace']);
        assert.deepEqual(await engine.listStaleProcedures(), []);
        assert.equal((await engine.repairStaleProcedures()).repairedCount, 0);
        for (const full of [true, false]) {
            const namespace = full ? 'backup' : 'projected';
            const restored = new MemoryEngine({storage: destination, clock: () => now});
            await restored.importSnapshot(await engine.exportSnapshot({full}), {namespace});
            const restoredRows = await restored.listUnits({namespace, kinds: ['procedure']});
            assert.deepEqual(restoredRows.map(r => r.id).sort(), ['legacy', a.id, b.id].sort());
            if (full) assert.deepEqual((await restored.listUnits({namespace, branch: 'fixed', kinds: ['procedure']}))
                .map(r => r.id).sort(), ['audit', 'legacy', 'operator']);
        }
    });
}

test('source chains rebind to the terminal revision; deletion and scoped backups expose no erased text', async () => {
    let now = 10;
    const engine = new MemoryEngine({clock: () => now}), source = id => ({kind: 'source', id});
    await engine.ingest([{id: 'trace', text: 'Independent trajectory'}, {id: 'rule', text: 'Fill teal'},
        {id: 'doomed', text: 'Material to erase'}]);
    await engine.consolidate({units: [proc('workflow', 'Fill teal', [source('rule')]),
        proc('forgotten', 'Read the reference', [source('doomed')])]});
    await engine.fork({branch: 'baseline'});
    now = 20;
    await engine.ingest({id: 'r2', text: 'Fill green', replaces: 'rule'});
    now = 30;
    await engine.ingest({id: 'r3', text: 'Fill brown', replaces: 'r2'});
    await engine.invalidate('doomed');
    const stale = await engine.listStaleProcedures();
    assert.equal(stale.find(r => r.id === 'workflow').staleReasons[0].replacedBy, 'r3');
    assert.equal(stale.find(r => r.id === 'forgotten').staleReasons[0].cause, 'invalidated');
    assert.deepEqual(await engine.listStaleProcedures({knownAt: 10}), []);
    assert.deepEqual(await engine.listStaleProcedures({branch: 'baseline'}), []);
    const repaired = await engine.repairStaleProcedures();
    assert.equal(repaired.repairedCount, 1);
    assert.equal(repaired.units[0].content, 'Fill brown');
    assert.deepEqual(repaired.unresolved.map(r => r.id), ['forgotten']);
    now = 40;
    await engine.ingest({id: 'r4', text: 'Fill azure', replaces: 'r3'});
    const second = await engine.repairStaleProcedures();
    assert.equal(second.units[0].content, 'Fill azure');
    assert.deepEqual(second.units[0].sourceIds, ['trace', 'r3', 'r4']);
    const snapshot = await engine.exportSnapshot();
    assert.equal(JSON.stringify(snapshot).includes('Material to erase'), false);
    await engine.importSnapshot(snapshot, {namespace: 'restored'});
    assert.deepEqual((await engine.listStaleProcedures({namespace: 'restored'})).map(row => row.staleReasons),
        (await engine.listStaleProcedures()).map(row => row.staleReasons));
});

test('relation closures, entity dependencies, closed-source privacy and cyclic propagation', async () => {
    let now = 10;
    const engine = new MemoryEngine({clock: () => now}), principal = 'editor';
    await engine.ingest({id: 'trace', text: 'Private trace', visibility: 'private'}, {principal});
    const entity = {id: 'dial', canonicalName: 'Dial', sourceIds: ['trace']};
    const edge = (id, value, validFrom) => ({id, subjectId: 'dial', predicate: 'direction', objectText: value,
        sourceIds: ['trace'], validFrom, cardinality: 'one'});
    await engine.consolidate({principal, entities: [entity], relations: [edge('west', 'west', 1)]});
    await engine.consolidate({principal, units: [
        proc('cyclic-a', 'Turn west', ['cyclic-b', {kind: 'relation', id: 'west'}]),
        proc('cyclic-b', 'Follow its peer', ['cyclic-a']),
        proc('standalone', 'Observe dial', [{kind: 'entity', id: 'dial'}]),
        proc('direct', 'Turn west', [{kind: 'relation', id: 'west'}])]});
    assert.deepEqual(await engine.listStaleProcedures({principal}), []);
    now = 20;
    await engine.consolidate({principal, relations: [edge('east', 'east', 15)]});
    assert.deepEqual(await engine.listStaleProcedures(), []);
    const rows = await engine.listStaleProcedures({principal});
    assert.deepEqual(rows.map(r => r.id).sort(), ['cyclic-a', 'cyclic-b', 'direct']);
    assert.equal(rows.find(r => r.id === 'cyclic-a').staleReasons.length, 2);
    const result = await engine.repairStaleProcedures({principal});
    assert.equal(result.repairedCount, 1);
    assert.equal(result.units[0].steps[0], 'Turn east');
    assert.deepEqual(result.unresolved.map(r => r.id).sort(), ['cyclic-a', 'cyclic-b']);
});

test('ambiguous edits require a repairer; full repair budgets the two provider counters and excludes healthy content', async () => {
    const engine = new MemoryEngine({clock: () => 10});
    await engine.ingest({id: 'trace', text: 'Recorded setup'});
    await engine.consolidate({units: [fact('rule', 'Ice first', 'trace', 1), fact('new-rule', 'Lemon first', 'trace', 2),
        proc('opaque', 'Assemble with care', ['rule']), proc('ok', 'Unrelated unquoted content', [])]});
    await engine.consolidate({closures: [{id: 'rule', by: 'new-rule'}]});
    assert.equal((await engine.repairStaleProcedures()).unresolved[0].id, 'opaque');
    const raw = {text: JSON.stringify({content: 'Place lemon first', steps: ['Place lemon first', 'Record the signature']}),
        usage: {inputTokens: 83, outputTokens: 21}};
    const full = extractor => engine.repairStaleProcedures({mode: 'full', extractor});
    await assert.rejects(full(() => ({...raw, usage: {}})), /tokens/u);
    await assert.rejects(full(() => ({...raw, truncated: true})), /Truncated/u);
    await assert.rejects(full(() => ({...raw, text: '{"id":"override"}'})), /fields/u);
    await assert.rejects(full(() => ({...raw, text: '{"content":"Go","steps":[]}'})), /steps/u);
    const result = await full(({messages}) => {
        assert.ok(messages[1].content.includes('Lemon first'));
        assert.ok(!messages[1].content.includes('Unrelated unquoted content'));
        return raw;
    });
    assert.equal(result.repairTokens, 104);
    assert.deepEqual(result.usage, {calls: 1, inputTokens: 83, outputTokens: 21});
    assert.deepEqual(result.units[0].verificationChecks, ['Check the seal']);
    assert.equal((await engine.listUnits({kinds: ['procedure']})).some(row => row.id === 'opaque'), false);
});

test('rechecks the actual dependency delta before committing asynchronous repair', async () => {
    let now = 10;
    const engine = new MemoryEngine({clock: () => now});
    await engine.ingest({id: 'trace', text: 'One trace'});
    await engine.consolidate({units: [fact('old', 'Color amber', 'trace', 1), fact('mid', 'Color rose', 'trace', 2),
        fact('new', 'Color blue', 'trace', 3), proc('paint', 'Color amber', ['old'])],
        closures: [{id: 'old', by: 'mid'}]});
    const raced = await engine.repairStaleProcedures({repairer: async () => {
        now++;
        await engine.consolidate({closures: [{id: 'mid', by: 'new'}]});
        return {content: 'Color rose'};
    }});
    assert.equal(raced.repairedCount, 0);
    assert.deepEqual(raced.conflicts, ['paint']);
    assert.equal((await engine.listStaleProcedures())[0].staleReasons[0].replacedBy, 'new');
    const result = await engine.repairStaleProcedures({repairer: ({changes}) => ({content: changes[0].after.content + ' carefully'})});
    assert.equal(result.units[0].content, 'Color blue carefully');
    assert.equal(result.units[0].steps[0], 'Color blue');
    assert.deepEqual(await engine.listStaleProcedures(), []);
});

test('a warm dependency index visits the stale frontier and refreshes across time and external writers', async () => {
    let now = 10, scans = 0;
    const backend = new InMemoryAdapter();
    const storage = {transaction: (mode, work) => backend.transaction(mode, tx => work({...tx,
        list(table, ...args) { if (table === 'units') scans++; return tx.list(table, ...args); }}))};
    const engine = new MemoryEngine({storage, clock: () => now}), writer = new MemoryEngine({storage: backend, clock: () => now});
    await writer.ingest({id: 'trace', text: 'Evidence'});
    await writer.consolidate({units: [fact('old', 'Fill green', 'trace', 1), fact('soon', 'Fill gold', 'trace', 20),
        proc('worker', 'Fill green', ['old'])], closures: [{id: 'old', by: 'soon'}]});
    assert.deepEqual(await engine.listStaleProcedures(), []);
    const cold = scans;
    now = 15;
    assert.equal((await engine.repairStaleProcedures()).skippedHealthyCount, 1);
    assert.equal(scans, cold);
    now = 20;
    const stale = await engine.listStaleProcedures();
    stale[0].staleReasons.pop();
    assert.equal((await engine.listStaleProcedures())[0].staleReasons.length, 1);
    assert.ok(scans > cold);
    await writer.consolidate({units: [proc('other', 'Fill green too', ['old'])]});
    assert.equal((await engine.listStaleProcedures()).length, 2);
    const repaired = await engine.repairStaleProcedures({maxRepairs: 1});
    assert.equal(repaired.repairedCount, 1);
    assert.equal(repaired.unresolved.length, 1);
});

test('multiple changed dependencies patch original spans once and preserve unaffected workflow checks', async () => {
    const engine = new MemoryEngine({clock: () => 15});
    await engine.ingest({id: 'trace', text: 'Evidence'});
    await engine.consolidate({units: [fact('a', 'ink-lime', 'trace', 1), fact('a2', 'ink-rose', 'trace', 2),
        fact('b', 'ink-rose', 'trace', 1), fact('b2', 'ink-cyan', 'trace', 2),
        proc('sequence', 'Print ink-lime then ink-rose', ['a', 'b'])],
        closures: [{id: 'a', by: 'a2'}, {id: 'b', by: 'b2'}]});
    const {units} = await engine.repairStaleProcedures();
    assert.equal(units[0].content, 'Print ink-rose then ink-cyan');
    assert.deepEqual(units[0].steps, ['Print ink-rose then ink-cyan', 'Record the signature']);
    assert.deepEqual(units[0].verificationChecks, ['Check the seal']);
    await engine.consolidate({units: [fact('alternate', 'ink-lime', 'trace', 1), fact('alternative', 'ink-sand', 'trace', 2),
        proc('ambiguous', 'Print ink-lime', ['a', 'alternate'])], closures: [{id: 'alternate', by: 'alternative'}]});
    const blocked = await engine.repairStaleProcedures();
    assert.equal(blocked.repairedCount, 0);
    assert.deepEqual(blocked.unresolved.map(row => row.id), ['ambiguous']);
});
