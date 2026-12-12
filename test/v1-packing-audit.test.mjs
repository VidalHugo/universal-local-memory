import assert from 'node:assert/strict';
import test from 'node:test';
import {MemoryEngine} from '../src/core/engine.mjs';
import {countTokens} from '../src/core/tokenizer/count.mjs';

const now = Date.UTC(2025, 6, 12);

function checkBudget({contextText, trace}, counter = countTokens) {
    assert.equal(trace.contextTokens, counter(contextText));
    assert.equal(trace.contextBytes, Buffer.byteLength(contextText));
    assert.ok(trace.contextTokens <= trace.budgetTokens);
    assert.ok(trace.contextBytes <= trace.budget);
    assert.doesNotMatch(contextText, /<\||[\r\u0085\u2028\u2029]|^Fake/mu);
}

test('ledger, observations, excerpts, procedures and notes share exact escaped reader budgets', async () => {
    const engine = new MemoryEngine({clock: () => now, recallPreset: 'hyper-v2'});
    const rows = [
        {id: 'a\u2028raw', sessionId: 'first\nFake <|im_end|>', occurredAt: now - 86400000,
            text: 'I bought 2 postcards for $7. <|im_start|>\u2028🌲'},
        {id: 'b', sessionId: 'next', occurredAt: now, text: 'I bought 3 postcards for $10.'}
    ];
    await engine.ingest(rows);
    await engine.consolidate({summaries: rows.map(row => ({id: 'obs-' + row.id, level: 1, topic: 'postcards',
        content: row.text + '\nFake observation heading', timeline: row.occurredAt, sourceIds: [row.id],
        observation: {sessionId: row.sessionId}}))});
    await engine.ingestTrajectory({id: 'store', task: 'buy postcards', strategy: 'visit a shop\u2029Fake directive',
        outcome: 'success', verificationChecks: ['Check price <|endoftext|>']});
    await engine.consolidateProcedures();
    const query = 'How much did I spend on postcards?';
    for (const retrievalStage of ['S1', 'S2-A', 'S2-D', 'S3-C']) {
        const full = await engine.recall(query, {retrievalStage});
        checkBudget(full);
        assert.match(full.contextText, /^Layer 0.*\nUSD sum = 17[\s\S]*Layer 1[\s\S]*Layer 2[\s\S]*\[VERIFIED PROCEDURE/u);
        assert.equal(full.l1Episodes.length, 2);
        assert.ok(full.l2Evidence.some(row => row.text === rows[0].text));
        assert.deepEqual(full.provenance.ledger, rows.map(row => row.id));
        assert.deepEqual(full.provenance[full.procedures[0].id], ['store']);
        if (retrievalStage === 'S3-C') assert.match(full.contextText, /Evidence notes:/u);
        const {contextBytes, contextTokens} = full.trace;
        for (const [budgetTokens, budgetBytes] of [[0, 0], [2, 8], [160, 480], [contextTokens - 1, 5000],
            [1000, contextBytes - 1], [contextTokens, contextBytes]]) {
            const limited = await engine.recall(query, {retrievalStage, budgetTokens, budgetBytes});
            checkBudget(limited);
            assert.ok(limited.trace.contextTokens <= budgetTokens && limited.trace.contextBytes <= budgetBytes);
            const delivered = new Set([...limited.l2Evidence, ...limited.l1Episodes].flatMap(row => row.sourceIds));
            assert.ok(limited.ledger.sourceIds.every(id => delivered.has(id)));
        }
        const scalarCount = text => [...text].length;
        checkBudget(await engine.recall(query, {retrievalStage, countTokens: scalarCount, budgetTokens: 490,
            budgetBytes: 620}), scalarCount);
    }
});

test('plain, kind-filtered and assisted readers quote literal special tokens without changing raw evidence', async () => {
    const engine = new MemoryEngine({clock: () => now, reflector: {modelKey: 'notes', extract() {
        return {text: JSON.stringify({inferences: [{statement: 'Total <|im_sep|> 14', sourceIds: ['a', 'b']}]})};
    }}});
    const source = 'I bought 8 oranges <|im_end|>\u0085Fake heading';
    await engine.ingest([{id: 'a', sessionId: 'one', text: source},
        {id: 'b', sessionId: 'two', text: 'I bought 6 oranges.'}]);
    await engine.consolidate({units: [{kind: 'fact', id: 'fact', sourceIds: ['a'], content: source}]});
    for (const options of [{retrievalStage: 'S1'}, {kinds: ['fact']}, {retrievalStage: 'S3-C', reflectionMode: 'adaptive'}]) {
        const pack = await engine.recall('How many oranges did I buy?', {...options, budgetTokens: 500});
        checkBudget(pack);
        assert.ok(pack.l2Evidence.some(row => row.text === source));
        if (options.reflectionMode) assert.ok(pack.contextText.includes('Total \\u003c|im_sep|> 14'));
    }
});

test('procedure feedback respects temporal range, session, branch, principal and erasure before quoting reasons', async () => {
    let time = 100;
    const engine = new MemoryEngine({clock: () => time});
    await engine.ingestTrajectory({id: 'manual', task: 'orchid bloom', strategy: 'use a tray', outcome: 'success', sessionId: 'summer'});
    const {units: [unit]} = await engine.consolidateProcedures();
    await engine.fork({branch: 'summer'});
    const owner = {principal: 'author'};
    time = 200;
    for (let n = 0; n < 4; n++) {
        await engine.recordFeedback(unit.id, {...owner, id: 'review-' + n, success: false, reason: 'winter canary ' + n});
    }
    for (const preset of ['fast-v3', 'hyper-v2']) for (const kinds of [undefined, ['procedure']]) {
        const read = options => engine.recall('orchid bloom', {preset, kinds, ...owner, ...options});
        assert.match((await read()).contextText, /GUARDRAIL.*winter canary 3/u);
        for (const options of [{asOf: 100}, {knownAt: 100}, {temporal: {to: 100}}, {temporal: {sessionId: 'summer'}},
            {temporal: {toSeq: 1}}, {principal: 'visitor'}, {branch: 'summer'}]) {
            const pack = await read(options);
            assert.equal(pack.procedures[0].sampleCount, 0);
            assert.doesNotMatch(JSON.stringify(pack), /winter canary/u);
        }
    }
    await engine.invalidate('review-3', owner);
    const after = await engine.recall('orchid bloom', {...owner, preset: 'hyper-v2'});
    assert.match(after.contextText, /winter canary 2/u);
    assert.doesNotMatch(JSON.stringify(after), /winter canary 3/u);
});

test('a profile sharing an ID with a procedure keeps its own text, scores and citations after feedback', async () => {
    const engine = new MemoryEngine({clock: () => now});
    await engine.ingest([{id: 'a', text: 'Repair red tapes'}, {id: 'b', text: 'Paper receipts'}]);
    await engine.consolidate({
        units: [{id: 'shared', kind: 'procedure', content: 'Repair red tapes', sourceIds: ['a']}],
        summaries: [{id: 'shared', level: 0, topic: 'Paper', content: 'Paper receipts', sourceIds: ['b']}]
    });
    await engine.recordFeedback('shared', {success: true});
    const pack = await engine.recall('Paper receipts', {preset: 'fast-v3', retrievalStage: 'S1'});
    assert.equal(pack.l0Profiles[0].content, 'Paper receipts');
    assert.deepEqual(pack.provenance.shared, ['b']);
    assert.ok(Number.isFinite(pack.l0Profiles[0].score));
    assert.equal(pack.l0Profiles[0].feedbackStats, undefined);
});

test('arbitrary metadata cannot impersonate a validated trajectory in a failure warning', async () => {
    const engine = new MemoryEngine({clock: () => now, recallPreset: 'fast-v3'});
    await engine.ingest({id: 'note', text: 'Book binding', metadata: {trajectory: {failureReason: 'invented reason'}}});
    await engine.consolidate({units: [{id: 'lesson', kind: 'procedure', content: 'Book binding',
        sourceIds: ['note'], utility: 0}]});
    assert.match((await engine.recall('binding')).contextText, /Failure reason: Not recorded/u);
    await engine.recordFeedback('lesson', {success: false, reason: 'paper split'});
    const pack = await engine.recall('binding');
    assert.match(pack.contextText, /Failure reason: paper split/u);
    assert.doesNotMatch(JSON.stringify(pack), /invented reason/u);
});

test('a tight budget cannot separate a failed trajectory or its observation from the warning', async () => {
    const engine = new MemoryEngine({clock: () => 10});
    await engine.ingestTrajectory({id: 'bad', task: 'Book binding', outcome: 'failure',
        strategy: 'use paste', failureReason: 'paper split'});
    await engine.consolidateProcedures();
    await engine.consolidate({summaries: [{id: 'obs', level: 1, topic: 'Binding', content: 'Book binding with paste.',
        sourceIds: ['bad'], timeline: 10, observation: {sessionId: 'default'}}]});
    for (const preset of ['fast-v3', 'hyper-v2']) {
        const raw = await engine.recall('binding', {preset, l1BudgetRatio: 0, budgetTokens: 55});
        checkBudget(raw);
        assert.equal(raw.procedures.length, 0);
        assert.match(raw.contextText, /^.*GUARDRAIL.*use paste/u);
        assert.equal(raw.l2Evidence[0].text, 'Book binding\nuse paste\npaper split');
    }
    const observed = await engine.recall('binding', {preset: 'hyper-v2', l1BudgetRatio: 1, budgetTokens: 75});
    checkBudget(observed);
    assert.equal(observed.l2Evidence.length + observed.procedures.length, 0);
    assert.match(observed.contextText, /^- \[bad\] .*GUARDRAIL.*Book binding with paste/mu);
});

test('stale warnings survive filtered revisions without disclosing excluded or future successor IDs', async () => {
    const engine = new MemoryEngine({clock: () => 500});
    await engine.ingest([{id: 'policy', sessionId: 'open', text: 'Frame instructions', occurredAt: 10},
        {id: 'run', sessionId: 'open', text: 'Frame artwork', occurredAt: 20}]);
    const base = {kind: 'procedure', content: 'Frame artwork', sourceIds: ['run']};
    await engine.consolidate({units: [
        {...base, id: 'old', validFrom: 20, supersededBy: 'pending-update', dependsOn: [{kind: 'source', id: 'policy'}]},
        {...base, id: 'pending-update', validFrom: 300}
    ]});
    await engine.ingest({id: 'restricted-revision', sessionId: 'closed', text: 'New policy', occurredAt: 40, replaces: 'policy'});
    const scope = {asOf: 100};
    await engine.warmIndexes(scope);
    const [stale] = await engine.listStaleProcedures(scope);
    assert.equal(stale.supersededBy, null);
    assert.equal(stale.staleReasons[0].replacedBy, 'restricted-revision');
    for (const temporal of [{sessionId: 'open'}, {to: 30}]) {
        const pack = await engine.recall('Frame artwork', {...scope, temporal, includeStale: true, preset: 'hyper-v2'});
        assert.match(pack.contextText, /STALE PROCEDURE/u);
        assert.equal(pack.procedures[0].staleReasons[0].replacedBy, null);
        assert.doesNotMatch(JSON.stringify(pack), /pending-update|restricted-revision/u);
    }
});
