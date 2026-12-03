import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {ConsolidationPipeline, IndexedDBAdapter, InMemoryAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {matchScope, normalizeContext, procedureSchema} from '../src/core/procedural.mjs';
import {makeUnit, normalizeConditions} from '../src/core/model.mjs';

const adapters = [
    ['memory', () => new InMemoryAdapter()], ['SQLite', () => new SQLiteAdapter()],
    ['IndexedDB', () => IndexedDBAdapter.open('procedural-learning-' + crypto.randomUUID())]
];

for (const [name, open] of adapters) test(name + ' persists procedural learning, causal retries and scoped feedback on the visible timeline', async t => {
    let now = 100;
    const storage = await open(), imported = await open();
    t.after(async () => { await storage.close?.(); await imported.close?.(); });
    const engine = new MemoryEngine({storage, clock: () => now});
    const scope = {dialect: 'stone', locale: 'el'};
    await engine.ingest({id: 'manifest', text: 'Manifest'});
    await engine.consolidate({units: [{id: 'rule', kind: 'fact', content: 'Contract', sourceIds: ['manifest']}]});
    const broken = {id: 'broken', goal: 'Assemble unit', scope, outcome: 'failure', steps: ['Loosen pin', 'Loosen pin'],
        error: 'Detached', dependsOn: ['rule', {kind: 'unit', id: 'rule'}]};
    const raw = await engine.ingestTrajectory(broken);
    assert.equal(raw.trajectoryId, raw.event.id);
    assert.deepEqual(raw, await engine.ingestTrajectory(broken));
    await assert.rejects(engine.ingestTrajectory({...broken, goal: 'Different'}), /already used/);
    const old = (await engine.consolidateProcedures()).units[0];
    assert.equal(old.antiPattern, 'Detached');
    assert.deepEqual(old.steps, ['Loosen pin', 'Loosen pin']);
    assert.deepEqual(old.dependsOn, [{kind: 'unit', id: 'rule'}]);
    assert.deepEqual(old.sourceIds, ['broken']);
    now = 150;
    await engine.ingestTrajectory({id: 'fixed', task: 'Assemble unit', scope, strategy: {operation: 'clamp'},
        steps: ['Clamp pin'], outcome: 'success', retryOf: 'broken', verificationChecks: ['Inspect clamp']});
    const fixed = (await engine.consolidateProcedures()).units[0];
    assert.equal(fixed.retryOf, 'broken');
    assert.deepEqual(fixed.strategy, {operation: 'clamp'});
    assert.equal((await engine.consolidateProcedures()).distilledCount, 0);
    const read = async (instance, id, options = {}) => (await instance.listUnits({kinds: ['procedure'], ...options})).find(row => row.id === id);
    assert.equal((await read(engine, old.id)).feedbackStats.failureCount, 1);
    assert.equal((await read(engine, old.id, {asOf: 110})).feedbackStats.failureCount, 0);
    const absent = await engine.ingestTrajectory({id: 'elsewhere', task: 'Assemble unit', scope: {dialect: 'rune'},
        outcome: 'success', strategy: 'Different work', retryOf: 'broken'});
    assert.equal(absent.event.metadata.trajectory.retryOf, 'broken');
    await engine.consolidateProcedures();
    assert.equal((await read(engine, old.id)).feedbackStats.failureCount, 1);
    await engine.fork({branch: 'museum'});
    now = 200;
    const negative = {id: 'bad-clamp', reward: 0.1, success: false, scope: {locale: 'el', dialect: 'stone', region: 'coast'},
        reason: 'Clamp slid', occurredAt: 180};
    const [a, b] = await Promise.all([engine.recordFeedback(fixed.id, negative), engine.recordFeedback([fixed.id], negative)]);
    assert.deepEqual(a, b);
    await assert.rejects(engine.recordFeedback(fixed.id, {...negative, reward: 0.3}), /already used/);
    const local = await read(engine, fixed.id, {scopeContext: {...scope, region: 'coast'}});
    assert.equal(local.feedbackStats.failureCount, 1);
    assert.equal(local.feedbackStats.lastOutcome, 'failure');
    for (const options of [{knownAt: 199}, {asOf: 179}, {branch: 'museum'}]) {
        assert.equal((await read(engine, fixed.id, options)).feedbackStats.failureCount, 0);
    }
    const far = await read(engine, fixed.id, {scopeContext: {...scope, region: 'inland'}});
    assert.ok(far.effectiveUtility > local.effectiveUtility);
    assert.equal(far.feedbackStats.scopeCount, 0);
    await engine.recordFeedback(fixed.id, {id: 'museum-good', success: true, scope, branch: 'museum'});
    assert.equal((await read(engine, fixed.id)).feedbackStats.successCount, 0);
    const diff = await engine.diff({right: 'museum'});
    assert.deepEqual(diff.left.map(row => row.id), ['bad-clamp']);
    assert.deepEqual(diff.right.map(row => row.id), ['museum-good']);
    const after = new MemoryEngine({storage: imported, clock: () => now});
    await after.importSnapshot(await engine.exportSnapshot({full: true}));
    assert.deepEqual(await read(after, fixed.id), await read(engine, fixed.id));
    assert.deepEqual(await read(after, fixed.id, {branch: 'museum'}), await read(engine, fixed.id, {branch: 'museum'}));
    const pack = await after.recall('Assemble unit', {kinds: ['procedure'], scopeContext: scope});
    assert.equal(pack.procedures[0].id, fixed.id);
    assert.ok(pack.procedures.find(row => row.id === old.id)?.cautionary);
});

test('source readers constrain trajectory dependencies, retries and feedback disclosures', async () => {
    const engine = new MemoryEngine({clock: () => 30});
    const alice = {principal: 'A'}, bob = {principal: 'B'};
    await engine.ingest({id: 'protected', text: 'Restricted', visibility: 'private'}, alice);
    const lesson = {id: 'limited', task: 'Tighten strap', outcome: 'mixed', strategy: 'Clip', dependsOn: [{kind: 'source', id: 'protected'}]};
    await assert.rejects(engine.ingestTrajectory(lesson, alice), /private dependency/);
    await assert.rejects(engine.ingestTrajectory(lesson, bob), /visible/);
    await engine.ingestTrajectory({...lesson, visibility: 'private'}, alice);
    await assert.rejects(engine.ingestTrajectory({...lesson, id: 'again', dependsOn: [], retryOf: 'limited'}, alice), /private dependency/);
    await assert.rejects(engine.ingestTrajectory({...lesson, id: 'again', retryOf: 'unknown'}, alice), /earlier visible/);
    const unit = (await engine.consolidateProcedures(alice)).units[0];
    assert.equal((await engine.consolidateProcedures()).distilledCount, 0);
    await assert.rejects(engine.recordFeedback(unit.id, {...alice, visibility: 'public', success: true}), /private dependency/);
    await assert.rejects(engine.recordFeedback(unit.id, {...bob, reward: 0.2}), /target/);
    const result = await engine.recordFeedback(unit.id, {...alice, reward: 0.8, reason: 'secret draft'});
    assert.deepEqual(result.event.visibility, {readers: ['A']});
    assert.equal((await engine.expand([result.event.id], bob)).length, 0);
    const snapshot = await engine.exportSnapshot(bob);
    assert.doesNotMatch(JSON.stringify(snapshot), /protected|limited|secret draft/);
    assert.equal((await engine.listUnits(alice))[0].feedbackStats.successCount, 1);
});

test('structured extraction caches by validated content and model, and rechecks source validity after inference', async () => {
    let calls = 0;
    const engine = new MemoryEngine({clock: () => 100, pipeline: new ConsolidationPipeline({modelKey: 'fixture', extract: async request => {
        assert.deepEqual(request.schema, procedureSchema);
        assert.equal(JSON.parse(request.messages[1].content).task, 'Tune string');
        calls++;
        return {text: JSON.stringify({strategy: 'Tension gradually', steps: ['Turn', 'Measure'], verificationChecks: ['Read pitch']}),
            usage: {inputTokens: 39, outputTokens: 12}};
    }})});
    const trace = {task: 'Tune string', outcome: 'success', steps: ['Turn peg']};
    await engine.ingestTrajectory({...trace, id: 'one'});
    await engine.ingestTrajectory({...trace, id: 'two'});
    const result = await engine.consolidateProcedures({mode: 'full'});
    assert.equal(result.distilledCount, 2);
    assert.deepEqual(result.units.map(row => row.sourceIds).flat(), ['one', 'two']);
    assert.equal(result.units[1].strategy, 'Tension gradually');
    assert.equal(calls, 1);
    assert.equal(result.usage.cacheHits, 1);
    assert.equal(result.usage.inputTokens + result.usage.outputTokens, 51);
    await engine.ingestTrajectory({...trace, id: 'three'});
    await assert.rejects(engine.consolidateProcedures({mode: 'full', extractor: () => ({text: '{"strategy":"pretend","steps":[],"outcome":"failure"}'})}), /Invalid distilled/);
    await assert.rejects(engine.consolidateProcedures({mode: 'full', extractor: () => ({truncated: true})}), /Truncated/);
    const raced = await engine.consolidateProcedures({mode: 'full', extractor: async () => {
        await engine.invalidate('three');
        return {text: '{"strategy":"Tune","steps":[]}'};
    }});
    assert.equal(raced.distilledCount, 0);
    assert.equal(raced.usage.missingInputUsage, 1);
    assert.equal(raced.usage.missingOutputUsage, 1);
});

test('scope operators, model validation and immutable dependency references', async () => {
    const input = {id: 'p', kind: 'procedure', content: 'Turn', sourceIds: ['s'], dependsOn: ['f', {kind: 'entity', id: 'e'}]};
    assert.deepEqual(makeUnit(input, 4).dependsOn, [{kind: 'unit', id: 'f'}, {kind: 'entity', id: 'e'}]);
    for (const patch of [{outcome: 'invalid'}, {steps: [2]}, {dependsOn: 'f'}, {dependsOn: [{kind: 'scope', id: 'x'}]},
        {dependsOn: [' ']}, {strategy: [] , verificationChecks: [null]}, {antiPattern: ''}, {scopeConditions: {x: {$regex: '.*'}}}]) {
        assert.throws(() => makeUnit({...input, ...patch}, 4));
    }
    const ct = normalizeContext({rate: 4, format: 'a', os: 'unix', role: null});
    for (const rule of [{rate: {$gt: 3, $lt: 5, $lte: 4, $gte: 4}}, {rate: {$eq: 4, $ne: '4'}},
        {format: {$in: ['x', 'a']}}, {role: [null, false]}, {os: '*'}, {region: 'e'}, {region: {$exists: false}},
        {os: {$exists: true}}, {v: {scheme: 'a'}}]) assert.equal(matchScope(normalizeConditions(rule), ct).compatible, true);
    for (const rule of [{format: ['b']}, {rate: {$gte: '4'}}, {rate: {$exists: false}}, {format: {$ne: 'a'}},
        {region: {$exists: true}}]) assert.equal(matchScope(rule, ct).compatible, false);
    assert.ok(matchScope({rate: 4, os: 'unix'}, ct).multiplier > matchScope({rate: 4}, ct).multiplier);
    assert.equal(matchScope({meta: {a: 3}}, {meta: {a: 3}}).compatible, true);
    for (const bad of [{x: {$exists: 'yes'}}, {x: {$gt: null}}, {x: {$in: 'a'}}]) assert.throws(() => normalizeConditions(bad));
    const engine = new MemoryEngine();
    for (const [id, options] of [[[], {success: true}], ['x', {}], ['x', {success: 3}], ['x', {reward: 2}]]) {
        await assert.rejects(engine.recordFeedback(id, options));
    }
    await assert.rejects(engine.consolidateProcedures({mode: 'full'}), /extractor/);
    await assert.rejects(engine.consolidateProcedures({mode: 'other'}), /mode/);
});

test('raw tool steps survive ingestion and malformed procedure snapshots roll back atomically', async () => {
    const engine = new MemoryEngine({clock: () => 40});
    await engine.ingest({id: 'upstream', text: 'Restricted valve'});
    const step = {action: 'measure', reading: 42};
    const trace = {goal: 'Observe pressure', outcome: 'mixed', steps: [step], diagnostics: {sampleCount: 2},
        dependsOn: [{id: 'upstream', kind: 'source'}], scope: {sensor: ['b', 'a', 'a']}};
    const {event} = await engine.ingestTrajectory(trace);
    assert.deepEqual(event.metadata.rawTrajectory, trace);
    assert.deepEqual(event.metadata.trajectory.scopeConditions, {sensor: ['a','b']});
    await engine.invalidate('upstream');
    const result = await engine.consolidateProcedures();
    assert.deepEqual(JSON.parse(result.units[0].steps[0]), step);
    assert.deepEqual((await engine.listStaleProcedures()).map(row => row.id), [result.units[0].id]);
    await engine.recordFeedback(result.units[0].id, {success: true});
    const original = await engine.exportSnapshot({full: true});
    for (const mutate of [
        (_, feedback) => { feedback.metadata.feedback.success = 2; },
        (_, feedback) => { feedback.metadata.feedback.memoryIds.push(feedback.metadata.feedback.memoryIds[0]); },
        (_, feedback) => { feedback.metadata.feedback.reward = -2; },
        (trajectory) => { trajectory.metadata.trajectory.task = 'Forged'; },
        (trajectory) => { trajectory.role = 'user'; }
    ]) {
        const altered = structuredClone(original);
        const events = altered.branches[0].events;
        mutate(events.find(row => row.metadata.memoryType === 'trajectory'), events.find(row => row.metadata.memoryType === 'feedback'));
        const restored = new MemoryEngine();
        await assert.rejects(restored.importSnapshot(altered), /Invalid|reward/);
        await restored.importSnapshot(original);
    }
});
