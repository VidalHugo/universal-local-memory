import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory, MemoryEngine} from '../src/core/node.mjs';
import {observationTimeline} from '../src/core/hyper-pack.mjs';
import {analyzeQuerySignals, buildEvidenceLedger, renderLedger} from '../src/core/ledger.mjs';
import {assessNearMissAbstention} from '../src/core/abstention.mjs';
import {bridgeQueries} from '../src/core/hop-search.mjs';
import {textFeatures} from '../src/core/text.mjs';

const stamp = n => Date.UTC(2025, 0, n);
const clock = () => stamp(30);
const event = (id, text, day, extra) => ({id, text, role: 'user', sessionId: 's' + day, occurredAt: stamp(day), ...extra});
const observe = (row, content = row.text, sourceIds = [row.id]) => ({id: 'obs-' + row.id, level: 1, topic: 'notes',
    content, sourceIds, generated: true, timeline: row.occurredAt, observation: {sessionId: row.sessionId}});
const response = (...observations) => ({text: JSON.stringify({observations})});
const adapters = {memory: () => ({}), sqlite: () => ({db: ':memory:'}), indexedDB: () => ({indexedDB: crypto.randomUUID()})};
const exact = async (engine, pack, scope = {}) => {
    const {trace, contextText, ledger, provenance} = pack;
    assert.equal(trace.contextTokens, countTokens(contextText));
    assert.equal(trace.contextBytes, Buffer.byteLength(contextText));
    assert.ok(trace.contextTokens <= trace.budgetTokens && trace.contextBytes <= trace.budget);
    const rows = [...pack.l2Evidence, ...pack.historicalStates.filter(row => row.sourceId)];
    const ids = [...new Set([...Object.values(provenance).flat(), ...ledger?.sourceIds ?? [], ...rows.map(row => row.sourceId)])];
    const visible = new Map((await engine.expand(ids, {...scope, history: true})).map(row => [row.id, row]));
    assert.equal(visible.size, ids.length);
    for (const {sourceId, start, end, text} of rows) {
        assert.equal(text, visible.get(sourceId).text.slice(start, end));
        assert.ok(text.isWellFormed());
        assert.deepEqual(provenance[sourceId], [sourceId]);
    }
    for (const row of pack.l1Episodes) assert.deepEqual(provenance[row.id], row.sourceIds);
    if (trace.ledger?.included) {
        assert.match(contextText, /^(?:Layer 0|第 0 层)/u);
        assert.ok(trace.ledger.tokens <= Math.min(480, Math.max(120, Math.floor(trace.budgetTokens * 0.12))));
        const rendered = renderLedger(ledger, {maxTokens: trace.ledger.tokens});
        assert.ok(contextText.startsWith(rendered.text + '\n'));
        assert.deepEqual(provenance.ledger, rendered.sourceIds);
        assert.deepEqual(trace.ledger.sections, rendered.sectionsIncluded);
    }
};

test('preset validation, explicit overrides, budget names, raw engines and individual opt-ins', async t => {
    const encoder = {id: 'fixture', query: () => [1], passages: texts => texts.map(() => [1])};
    for (const key of ['llm', 'cacheDb', 'planner', 'reflector', 'observer']) {
        await assert.rejects(createMemory({preset: 'fast-v3', [key]: {}}), /fast-v3/);
    }
    await assert.rejects(createMemory({preset: 'hyper-v2', encoder, embedding: encoder}), /Choose one/);
    const {engine, close} = await createMemory({preset: 'fast-v3', embedding: encoder, clock, reranker: () => []});
    t.after(close);
    await engine.ingest(event('entry', 'I spent $8 on seeds.', 7));
    assert.equal(await engine.indexPending(), 1);
    await assert.rejects(engine.observeSessions(), /observer extractor/);
    const query = 'How much did I spend on seeds?';
    const fast = await engine.recall(query);
    assert.equal(fast.trace.budgetTokens, 4000);
    assert.equal(fast.trace.semantic, 'int8');
    assert.ok(fast.trace.sessionSelection.depth > 0);
    assert.match(fast.contextText, /before ref/u);
    assert.equal(fast.trace.hyper, undefined);
    assert.equal(fast.abstention.shouldAbstain, false);
    await exact(engine, fast);
    const raw = new MemoryEngine({clock});
    for (const flag of ['evidenceLedger', 'l1ZoomIn', 'l1DenseRanking', 'assistantFullReveal', 'bridgeExpansion', 'calibratedAbstention']) {
        for (const bad of [null, 'false', 1]) await assert.rejects(raw.recall(query, {[flag]: bad}), new RegExp(flag));
    }
    const options = {memoryPreset: 'hyper-v2', layers: 'hyper'};
    assert.equal((await raw.recall(query, options)).trace.budgetTokens, 12000);
    assert.equal((await raw.recall(query, {...options, preset: 'compact'})).trace.budgetTokens, 700);
    const old = await engine.recall(query, {preset: 'hyper'});
    assert.equal(old.trace.budgetTokens, 8000);
    assert.ok(!old.ledger && !old.abstention && !old.trace.ledger);
    const off = await engine.recall(query, {preset: 'hyper-v2', evidenceLedger: false, calibratedAbstention: false,
        l1ZoomIn: false, l1DenseRanking: false, temporalHeaders: false, assistantFullReveal: false, bridgeExpansion: false});
    assert.ok(!off.trace.ledger && !off.ledger && !off.abstention);
    assert.doesNotMatch(off.contextText, /before ref/u);
    assert.equal(off.trace.hyper.zoomedFromL1, undefined);
    const silent = await engine.recall(query, {evidenceLedger: false});
    assert.ok(!silent.ledger && silent.abstention && !silent.trace.ledger);
    await raw.ingest(event('price', 'I spent $3 on seeds.', 9));
    for (const retrievalStage of ['S1', 'S2-A', 'S2-D', 'S3-C']) {
        const p = await raw.recall(query, {retrievalStage, evidenceLedger: true, calibratedAbstention: true});
        assert.match(p.contextText, /^Layer 0/u);
        assert.equal(p.shouldAbstain, false);
        await exact(raw, p);
    }
    const only = await raw.recall(query, {evidenceLedger: true});
    assert.ok(only.ledger && !only.abstention);
    const decision = await raw.recall(query, {preset: 'fast-v2', calibratedAbstention: true});
    assert.ok(!decision.ledger && decision.abstention);
    await close();
    await close();
});

for (const [backend, config] of Object.entries(adapters)) {
    async function open(t, preset = 'hyper-v2', overrides = {}) {
        const memory = await createMemory({preset, ...config(), clock, ...overrides});
        t.after(memory.close);
        return memory.engine;
    }

    for (const preset of ['fast-v3', 'hyper-v2']) test(backend + ' ' + preset + ' grounds totals, changes and order once per source', async t => {
        const engine = await open(t, preset);
        const events = [event('b', 'I spent $31 on hiking gear.', 8), event('a', 'I spent $14.25 on hiking gear.', 2),
            event('c', 'I have 320 followers.', 3), event('d', 'I gained 150 followers.', 6),
            event('e', 'I lost 12 followers.', 7), event('f', 'I spent $900 on other things.', 11)];
        await engine.ingest(events);
        await engine.consolidate({summaries: events.map(row => observe(row))});
        for (const [query, section, ids] of [
            ['How many times did I spend money on hiking gear?', 'count', ['a', 'b']],
            ['How much did I spend on hiking gear?', 'sum', ['a', 'b']],
            ['How many followers do I have now?', 'trajectory', ['c', 'd', 'e']],
            ['List hiking gear in chronological order.', 'chronology', ['a', 'b']],
            ['How long between hiking gear payments?', 'intervals', ['a', 'b']]
        ]) {
            const p = await engine.recall(query);
            assert.equal(p.trace.budgetTokens, preset === 'fast-v3' ? 4000 : 12000);
            assert.equal(p.l1Episodes.length, preset === 'fast-v3' ? 0 : events.length);
            assert.ok(ids.every(id => p.l2Evidence.some(row => row.sourceId === id)));
            assert.deepEqual(p.ledger.sourceIds, ids);
            assert.deepEqual(p.provenance.ledger, ids);
            assert.ok(p.trace.ledger.sections.includes(section));
            assert.equal(p.ledger.sessionTally.totalDistinctSessions, ids.length);
            assert.equal(p.ledger.sessionTally.totalDistinctItems, ids.length);
            if (section === 'sum') {
                assert.equal(p.ledger.numericAggregations.sums[0].total, 45.25);
                assert.match(p.contextText, /USD sum = 45\.25/u);
            }
            if (section === 'trajectory') {
                assert.equal(p.ledger.numericAggregations.stateTrajectories[0].runningTotal, 458);
                assert.match(p.contextText, /320 \[c\] \+ 150 \[d\] − 12 \[e\] = 458/u);
            }
            if (section === 'chronology') assert.deepEqual(p.ledger.chronology.ordered.map(r => r.dateLabel), ['2025-01-02', '2025-01-08']);
            if (section === 'intervals') assert.equal(p.ledger.chronology.pairwiseIntervals[0].minDays, 6);
            await exact(engine, p);
        }
        const query = 'How much did I spend on hiking gear?';
        for (const [budgetTokens, budgetBytes] of [[0, 0], [1, 40], [87, 117], [330, 940], [600, 1320]]) {
            const p = await engine.recall(query, {budgetTokens, budgetBytes});
            if (budgetTokens <= 1) assert.equal(p.contextText, '');
            await exact(engine, p);
        }
    });

    test(backend + ' targeted L1 zoom obeys both clocks, all-source ACL, session, fork and tombstone gates', async t => {
        let now = stamp(5);
        const engine = await open(t, 'hyper-v2', {clock: () => now});
        const owner = {principal: 'alice'};
        const lead = event('lead', 'Borealis calibration uses a sapphire.', 1);
        const prompt = event('prompt', 'Which hidden fixture do we need?', 4);
        const reply = event('answer', 'Verbatim raw instruction: fit the ivory collar.', 4, {role: 'assistant'});
        const secret = event('private-id', 'Confidential raw ruby.', 5, {visibility: 'private'});
        const unrelated = event('noise', 'Unrelated raw material.', 2);
        await engine.ingest([lead, prompt, reply, unrelated]);
        await engine.fork({branch: 'early'});
        await engine.ingest(secret, owner);
        now = stamp(8);
        await engine.consolidate({...owner, summaries: [observe(reply, 'Borealis calibration fixture.'),
            observe(secret, 'Borealis classified canary.', [unrelated.id, secret.id]), observe(unrelated, 'Notebook.')]});
        await engine.fork({branch: 'kept'});
        const query = 'How many Borealis calibration records?';
        const read = (opts, target = engine) => target.recall(query,
            {graph: false, expandNeighbors: 0, adaptiveDepth: false, limit: 1, hop2: false, ...opts});
        const pub = await read();
        assert.deepEqual(pub.trace.primarySourceIds, ['lead']);
        assert.deepEqual(pub.trace.hyper.zoomedSourceIds, ['answer']);
        assert.equal(pub.trace.hyper.zoomedFromL1, true);
        assert.equal(pub.l2Evidence.find(r => r.sourceId === 'answer').text, reply.text);
        assert.ok(pub.l2Evidence.some(r => r.premiseOf === 'answer' && r.text === prompt.text));
        assert.doesNotMatch(JSON.stringify(pub), /private-id|Confidential|classified canary|Unrelated raw/u);
        await exact(engine, pub);
        const disabled = await read({l1ZoomIn: false});
        assert.ok(disabled.l1Episodes.length && !disabled.l2Evidence.some(r => r.sourceId === 'answer'));
        const empty = await read({l1BudgetRatio: 0});
        assert.equal(empty.l1Episodes.length, 0);
        await assert.rejects(read({l1BudgetRatio: -0.1}), /l1BudgetRatio/);
        const privileged = await read(owner);
        assert.match(privileged.contextText, /Confidential raw ruby/u);
        assert.ok(privileged.provenance.ledger.includes(secret.id));
        await exact(engine, privileged, owner);
        for (const opts of [{asOf: stamp(3)}, {knownAt: stamp(7)}, {branch: 'early'}, {temporal: {sessionId: 's1'}}]) {
            const p = await read({...owner, ...opts});
            assert.doesNotMatch(JSON.stringify(p), /classified canary|Confidential|ivory collar|private-id/u);
            await exact(engine, p, {...owner, ...opts});
        }
        await engine.invalidate('private-id', owner);
        await engine.invalidate('answer');
        const replica = await open(t, 'hyper-v2', {clock: () => now});
        await replica.importSnapshot(JSON.parse(JSON.stringify(await engine.exportSnapshot({full: true}))));
        for (const target of [engine, replica]) {
            for (const opts of [{}, {history: true, knownAt: stamp(7)}]) {
                const p = await read({...opts, ...owner}, target);
                assert.doesNotMatch(JSON.stringify(p), /private-id|classified canary|Confidential|ivory collar|calibration fixture/u);
                await exact(target, p, owner);
            }
            const kept = await read({...owner, branch: 'kept'}, target);
            assert.equal(kept.contextText, privileged.contextText);
            await exact(target, kept, {...owner, branch: 'kept'});
        }
    });

    test(backend + ' reranks only an overflowing visible timeline, reusing dense scores', async t => {
        const calls = [], queries = [], batches = [];
        const encoder = {id: 'semantic', passages(texts) {
            batches.push(texts);
            return texts.map(text => text.includes('latent') ? [1, 0] : [0, 1]);
        }, query(text) { queries.push(text); return [1, 0]; }};
        const reranker = ({candidates}) => {
            calls.push(candidates);
            return candidates.map(({id, kind}) => ({id, score: kind === 'observation' && id === 'obs-cross' ? 1 : 0}));
        };
        const engine = await open(t, 'hyper-v2', {encoder, reranker});
        const busy = Array.from({length: 22}, (_, i) => event('b' + i, 'Copper wire number ' + i, 7));
        const dense = event('dense', 'latent', 3), cross = event('cross', 'different phrasing', 4);
        const hidden = event('hidden', 'latent private', 1, {visibility: 'private'});
        const rows = [...busy, dense, cross, hidden];
        await engine.ingest(rows, {principal: 'alice'});
        await engine.consolidate({principal: 'alice', summaries: rows.map(row => observe(row))});
        assert.equal(await engine.indexPending({batchSize: 40, principal: 'alice'}), rows.length);
        const query = 'How many copper wires?';
        const opts = {limit: 1, hop2: false, graph: false, expandNeighbors: 0, temporalHeaders: false};
        const full = await engine.recall(query, opts);
        assert.equal(full.trace.hyper.selection, 'all');
        assert.ok(!calls.flat().some(hit => hit.kind === 'observation'));
        const tight = await engine.recall(query, {...opts, budgetTokens: 145});
        assert.equal(tight.trace.hyper.selection, 'ranked');
        assert.equal(tight.trace.hyper.visibleObservations, rows.length - 1);
        assert.deepEqual(calls.filter(batch => batch[0].kind === 'observation').map(batch => batch.length), [rows.length - 1]);
        assert.equal(queries.length, 2);
        assert.equal(batches.length, 1);
        assert.ok(!calls.flat().some(hit => hit.text.includes('private')));
        assert.deepEqual([...new Set(tight.l1Episodes.map(row => row.observation.sessionId))], ['s3', 's4', 's7']);
        assert.doesNotMatch(JSON.stringify(tight), /latent private/u);
        const timeline = tight.contextText.match(/Layer 1[\s\S]*?(?=\nLayer 2|$)/u)[0];
        assert.ok(countTokens(timeline) <= Math.floor(145 * 0.72));
        await exact(engine, tight);
        const none = await engine.recall(query, {...opts, budgetTokens: 145, l1DenseRanking: false, l1BudgetRatio: 0.2});
        assert.equal(calls.filter(batch => batch[0].kind === 'observation').length, 1);
        assert.ok(none.l1Episodes.length < tight.l1Episodes.length);
        const noRanking = await engine.recall(query, {...opts, budgetTokens: 145, rerank: false});
        assert.ok(noRanking.l1Episodes.some(row => row.id === 'obs-dense'));
        assert.ok(!noRanking.l1Episodes.some(row => row.id === 'obs-cross'));
        assert.equal(calls.filter(batch => batch[0].kind === 'observation').length, 1);
    });

    test(backend + ' assistant recall preserves a full list or a targeted window, user facts keep the guard', async t => {
        const engine = await open(t, 'fast-v3');
        const question = 'What was the 27th parameter you listed?';
        const lines = Array.from({length: 40}, (_, i) => (i + 1) + '. Parameter ' + (i + 1) +
            ' is SEED_' + (i + 1) + ' for the little cylinder that connects one of our octagons.');
        const text = 'Parameter list:\n' + lines.join('\n');
        assert.ok(countTokens(text) > 600);
        const user = event('user', 'Please describe this cylinder. My favorite finish is copper.', 5);
        await engine.ingest([user, event('list', text, 5, {role: 'assistant'})]);
        const normal = await engine.recall('What is my favorite cylinder finish?');
        assert.ok(normal.l2Evidence.some(row => row.text === user.text));
        const guard = normal.l2Evidence.filter(row => row.sourceId === 'list');
        assert.ok(guard.length > 0 && guard.reduce((n, row) => n + countTokens(row.text), 0) <= 384);
        const full = await engine.recall(question);
        assert.deepEqual(full.l2Evidence.filter(row => row.sourceId === 'list').map(row => row.text), [text]);
        assert.deepEqual(full.provenance.ledger, ['list']);
        assert.ok(!full.shouldAbstain);
        const small = await engine.recall(question, {budgetTokens: 245, budgetBytes: 750});
        assert.ok(small.l2Evidence.some(row => row.text === lines[26]));
        assert.ok(small.l2Evidence.some(row => row.text.startsWith('Parameter list:')));
        assert.ok(small.l2Evidence.some(row => row.text === user.text));
        assert.ok(small.ledger.alignment.ordinalTargetFound);
        assert.deepEqual(small.trace.ledger.sections, ['assistant']);
        assert.ok(!small.shouldAbstain);
        for (const pack of [normal, full, small]) await exact(engine, pack);
    });

    test(backend + ' a first-hop cue retrieves a new session with no model configured', async t => {
        const engine = await open(t, 'fast-v3');
        await engine.ingest([event('move', 'Caroline said she moved from her home country four years ago.', 3),
            event('origin', "Caroline's home country is Sweden.", 4)]);
        const query = 'Where did she move from four years ago?';
        const options = {explain: true, graph: false, expandNeighbors: 0};
        for (const opts of [{hop2: false}, {bridgeExpansion: false}]) {
            const one = await engine.recall(query, {...options, ...opts});
            assert.deepEqual(one.trace.primarySourceIds, ['move']);
            assert.equal(one.trace.hops, 1);
        }
        for (const retrievalStage of ['S2-D', 'S3-A']) {
            const two = await engine.recall(query, {...options, retrievalStage});
            assert.equal(two.trace.hops, 2);
            assert.ok(two.trace.bridgeQueries.includes('Caroline home country'));
            assert.equal(two.trace.newHopCandidates, 1);
            assert.deepEqual(two.trace.primarySourceIds, ['move', 'origin']);
            assert.equal(two.trace.reranker, 'heuristic');
            assert.equal(two.trace.semantic, 'off');
            assert.equal(two.trace.queryPlan.usage.calls, 0);
            assert.equal(two.shouldAbstain, false);
            assert.match(two.contextText, /Sweden/u);
            await exact(engine, two);
        }
    });

    test(backend + ' calibrated decoys, correct factual support and advice', async t => {
        const engine = await open(t, 'fast-v3');
        await engine.ingest([event('conf', 'I attended a conference at Harvard.', 2),
            event('short', 'Parameters\n' + Array.from({length: 10}, (_, i) => (i + 1) + '. Value').join('\n'), 4, {role: 'assistant'})]);
        const poster = 'Where did I present my poster about robotics?';
        for (const query of [poster, 'What was the 27th parameter you listed?']) {
            const p = await engine.recall(query);
            assert.ok(p.l2Evidence.length);
            assert.equal(p.trace.ledger.nearMissRisk, 'high');
            assert.ok(p.abstention.reasons.includes('near_miss_missing_target'));
            assert.ok(p.abstention.shouldAbstain && p.shouldAbstain && p.confidence <= 0.2);
            if (query !== poster) {
                assert.ok(p.abstention.reasons.includes('missing_ordinal_target'));
                assert.match(p.contextText, /Caution.*#27/u);
            }
            await exact(engine, p);
        }
        await engine.ingest(event('presented', 'I presented my poster about robotics in Boston.', 9));
        for (const query of [poster, 'Suggest ideas for lunch', 'What is my favorite color?', 'Any ideas for an outing?']) {
            const p = await engine.recall(query);
            assert.ok(!p.shouldAbstain && !p.abstention.shouldAbstain && p.confidence >= 0.8);
            if (query === poster) assert.equal(p.ledger.alignment.nearMissRisk, 'low');
            await exact(engine, p);
        }
    });

    test(backend + ' observer v2 isolates progress and cache, validates metadata and survives snapshot import', async t => {
        const prompts = [];
        const model = {modelKey: 'session', extract({messages, schema}) {
            const fields = schema.properties.observations.items.properties;
            const input = JSON.parse(messages[1].content).turns[0].text;
            prompts.push({input, fields});
            return response({text: 'Alice recommended indigo.', refs: [1, 1], kind: 'assistant_output', entities: ['Alice', 'Alice']});
        }};
        const engine = await open(t, 'hyper-v2', {llm: model, cacheDb: ':memory:'});
        const text = Array.from({length: 40}, (_, i) => (i + 1) + '. ' + (i === 26 ?
            'Alice selected "Indigo" for $20.' : 'Regular detail for the paint shipment.')).join('\n');
        await engine.ingest(event('colors', text, 2, {role: 'assistant'}));
        const v1 = await engine.observeSessions();
        assert.deepEqual(v1.summaries[0].observation, {sessionId: 's2'});
        assert.equal(prompts[0].fields.kind, undefined);
        const v2 = await engine.consolidate({mode: 'observe', structured: true});
        assert.equal(v2.usage.calls, 1);
        assert.equal(v2.usage.cacheHits, 0);
        assert.equal(prompts[0].input, prompts[1].input);
        assert.deepEqual(prompts[1].fields.kind.enum, ['fact', 'event', 'preference', 'update', 'quantity', 'assistant_output']);
        assert.notEqual(v2.summaries[0].id, v1.summaries[0].id);
        assert.deepEqual(v2.summaries[0].sourceIds, ['colors']);
        assert.deepEqual(v2.summaries[0].observation, {sessionId: 's2', kind: 'assistant_output', entities: ['Alice']});
        const settings = {structured: true, preserveListSummary: true, assistantTokens: 64};
        await engine.observeSessions(settings);
        assert.match(prompts[2].input, /^\[40 items\]\n1\.[\s\S]*27\. Alice[\s\S]*40\./u);
        assert.ok(countTokens(JSON.stringify(prompts[2].input)) <= 64);
        assert.equal((await engine.observeSessions(settings)).usage.calls, 0);
        assert.equal((await engine.observeSessions()).usage.calls, 0);
        const copy = await open(t, 'hyper-v2', {observer: model});
        const snapshot = JSON.parse(JSON.stringify(await engine.exportSnapshot({full: true})));
        await copy.importSnapshot(snapshot);
        assert.deepEqual(await copy.exportSnapshot({full: true}), snapshot);
        assert.equal((await copy.observeSessions(settings)).usage.calls, 0);
        const packed = await copy.recall('indigo');
        assert.deepEqual(packed.l1Episodes.find(r => r.id === v2.summaries[0].id).observation, v2.summaries[0].observation);
        await exact(copy, packed);
        for (const invalid of [{refs: [0]}, {refs: [2]}, {kind: 'invented'}, {entities: [false]}]) {
            const bad = {modelKey: JSON.stringify(invalid), extract: () => response({text: 'Fake answer', refs: [1], ...invalid})};
            const result = await copy.observeSessions({structured: true, observer: bad});
            assert.equal(result.usage.fallbackWindows, 1);
            assert.equal(result.usage.calls, 2);
            assert.equal(result.summaries[0].observation.fallback, true);
            assert.doesNotMatch(result.summaries[0].content, /Fake answer/u);
        }
    });
}

test('source IDF, calendar support, dense and reranked matches have independent effects on L1 priority', () => {
    const events = Array.from({length: 6}, (_, i) => event('e' + i, i === 0 ? 'Obsidian' : 'Glass', i + 1));
    const summaries = events.map(row => observe(row));
    const active = new Map(events.map(row => [row.id, row]));
    const query = 'glass obsidian';
    const args = {query, state: {active}, summaries, clock: {allows: () => true}, ratio: 1, primary: [], plan: {windows: []},
        limits: {budget: 2048, tokens: 38, countTokens}, signals: analyzeQuerySignals(query), l1DenseRanking: true};
    const selected = input => observationTimeline({...args, ...input}).topMatchedSourceIds;
    assert.deepEqual(selected({}), ['e0']);
    assert.deepEqual(selected({denseScores: new Map([['e2', 0.98]])}), ['e2']);
    assert.deepEqual(selected({l1RerankScores: new Map([['obs-e3', 0.96]])}), ['e3']);
    assert.deepEqual(selected({signals: {timeWindows: [{from: stamp(5), to: stamp(5)}]}}), ['e4']);
    // Primary support or a date alone cannot nominate an unrelated L2 source.
    assert.deepEqual(selected({query: 'cobalt', primary: [{passage: {id: 'e3'}, score: 1}]}), []);
    assert.deepEqual(selected({query: 'cobalt', denseScores: new Map([['e2', 0.49]])}), []);
    assert.deepEqual(selected({query: 'cobalt', denseScores: new Map([['e2', 0.99]]),
        limits: {budget: 8000}, l1RerankScores: new Map([['obs-e1', 0.9]])}), ['e1', 'e2']);
});

test('shortlisted primary and sourced total survive a crowded Layer 2 zoom queue', async () => {
    const engine = new MemoryEngine({clock, recallPreset: 'hyper-v2'});
    const rows = Array.from({length: 10}, (_, i) => event('e' + i, 'I paid $' + (10 + i) + ' for another visit.', i + 1));
    await engine.ingest(rows);
    await engine.consolidate({summaries: rows.map((row, i) => observe(row, 'I spent $' + (10 + i) + ' at the dentist.'))});
    const opts = {limit: 1, adaptiveDepth: false, graph: false, hop2: false, budgetTokens: 800, budgetBytes: 2200};
    const p = await engine.recall('How much did I spend at the dentist?', opts);
    assert.match(p.contextText, /^Layer 0[\s\S]*USD sum = 145/u);
    assert.equal(p.provenance.ledger.length, 10);
    assert.ok(p.l2Evidence.some(row => row.sourceId === p.trace.primarySourceIds[0]));
    assert.ok(p.trace.hyper.zoomedSourceIds.length > 0 && p.l2Evidence.length < 10);
    await exact(engine, p);
    const custom = text => Array.from(text).length;
    const measured = await engine.recall('How many dentist visits?', {...opts, countTokens: custom});
    assert.equal(custom(measured.contextText), measured.trace.contextTokens);
    assert.ok(custom(measured.contextText) <= opts.budgetTokens);
});

test('8K timeline gives each matching session a seat before repeat bullets for counts, sums and ordering', () => {
    const busy = Array.from({length: 72}, (_, i) => event('busy' + i, 'Copper receipts ' + 'details '.repeat(96), 12));
    const others = [3, 5, 8].map(day => event('rare' + day, 'Copper receipt for $6.', day));
    const rows = [...busy, ...others];
    const summaries = rows.map(row => observe(row));
    const state = {active: new Map(rows.map(row => [row.id, row]))};
    const primary = busy.map(row => ({passage: {id: row.id}, score: 1}));
    for (const query of ['How many copper receipts?', 'How much did I spend on copper?', 'Copper receipts in chronological order']) {
        const timeline = observationTimeline({query, summaries, primary, state, plan: {windows: []}, signals: analyzeQuerySignals(query),
            clock: {allows: () => true}, ratio: 0.72, limits: {tokens: 8000, budget: 100000, countTokens}});
        assert.equal(timeline.mode, 'ranked');
        assert.ok(countTokens(timeline.text) <= 5760);
        assert.ok(timeline.rows.length < rows.length);
        assert.deepEqual(timeline.rows.slice(0, 3).map(row => row.id), others.map(row => 'obs-' + row.id));
    }
});

test('failed L1 cross-encoder falls back to visible lexical hits and never sends filtered bullets', async () => {
    const batches = [];
    const engine = new MemoryEngine({clock, reranker: ({candidates}) => {
        batches.push(candidates);
        if (candidates[0].kind === 'observation') throw new Error('offline');
        return candidates.map(({id}) => ({id, score: 0.7}));
    }});
    const rows = [event('one', 'Raw label', 1), event('later', 'Excluded source', 14)];
    await engine.ingest(rows);
    const summaries = Array.from({length: 8}, (_, i) => ({...observe(rows[0], 'General note ' + i), id: 'n' + i}));
    await engine.consolidate({summaries: [...summaries, observe(rows[0], 'Indigo'), observe(rows[1], 'Excluded indigo')]});
    const p = await engine.recall('Indigo', {l1ZoomIn: true, l1DenseRanking: true, budgetTokens: 140,
        asOf: stamp(8), graph: false, hop2: false});
    assert.equal(p.trace.reranker, 'fallback');
    assert.equal(p.trace.rerankError, 'offline');
    assert.doesNotMatch(JSON.stringify([batches, p]), /Excluded/u);
    assert.deepEqual(p.trace.hyper.zoomedSourceIds, ['one']);
    assert.match(p.contextText, /Raw label/u);
    await exact(engine, p);
});

test('filtered graph endpoints never enter reranker calls, relations, zoom or the ledger', async () => {
    const calls = [];
    const engine = new MemoryEngine({clock, recallPreset: 'fast-v3', reranker({candidates}) {
        calls.push(...candidates);
        return candidates.map(({id}) => ({id, score: 0.9}));
    }});
    await engine.ingest([event('seed', 'The building cost $30.', 1), event('later', 'Future canary', 9)]);
    await engine.consolidate({entities: [{id: 'laterName', canonicalName: 'Future canary', sourceIds: ['later']}],
        relations: [{id: 'r', subjectId: 'laterName', predicate: 'building cost', objectText: '$30',
            validFrom: stamp(1), sourceIds: ['seed']}]});
    for (const retrievalStage of ['S1', 'S2-D']) for (const scope of [{asOf: stamp(5)}, {temporal: {to: stamp(5)}}]) {
        const p = await engine.recall('How much did the building cost?', {...scope, retrievalStage});
        assert.deepEqual(p.ledger.sourceIds, ['seed']);
        assert.doesNotMatch(JSON.stringify([p, calls]), /Future canary|laterName/u);
        await exact(engine, p, scope);
    }
    const current = await engine.recall('How much did the building cost?');
    assert.ok(current.relations.some(row => row.id === 'r'));
    assert.equal(current.ledger.numericAggregations.sums[0].total, 30);
    await exact(engine, current);
});

test('historical and kind-scoped lookup keep provenance with a reserved ledger key', async () => {
    const engine = new MemoryEngine({clock, recallPreset: 'fast-v3'});
    await engine.ingest([event('old', 'I had 18 stamps.', 2), event('new', 'I have 24 stamps.', 8, {replaces: 'old'})]);
    await engine.consolidate({units: [{id: 'ledger', kind: 'fact', content: 'Current count of stamps.', sourceIds: ['new']}]});
    const query = 'How many stamps do I have now?';
    const history = await engine.recall(query, {history: true});
    assert.deepEqual(history.ledger.sourceIds, ['old', 'new']);
    assert.equal(history.ledger.numericAggregations.stateTrajectories[0].runningTotal, 24);
    await exact(engine, history);
    const scoped = await engine.recall(query, {kinds: ['fact']});
    assert.deepEqual(scoped.provenance.ledger, ['new']);
    assert.equal(scoped.trace.ledger.included, true);
    await exact(engine, scoped);
    const active = await engine.recall(query, {budgetTokens: null});
    assert.deepEqual(active.ledger.sourceIds, ['new']);
});

test('ordinal windows prefer the item line over inline references, with English and Chinese markers', async () => {
    const engine = new MemoryEngine({clock});
    for (const [i, marker] of ['27.', '27)', '#27', '第27个', 'Parameter 27'].entries()) {
        const line = marker + ' Indigo 🌙 <|endoftext|>';
        const sessionId = 'case' + i;
        const header = i === 3 ? '步骤\n' : 'Parameters, pay attention to parameter 27.\n';
        const text = header + 'Filler information. '.repeat(200) + '\n' + line + '\n' + 'Closing note. '.repeat(200);
        await engine.ingest(event(sessionId, text, 5, {role: 'assistant', sessionId}));
        const q = i === 3 ? '第27个步骤是什么？' : 'What was the 27th parameter you listed?';
        const result = await engine.recall(q, {temporal: {sessionId}, assistantFullReveal: true, budgetTokens: 220});
        assert.ok(result.l2Evidence.some(row => row.text === line));
        assert.doesNotMatch(result.contextText, /<\|endoftext\|>/u);
        await exact(engine, result);
    }
});

test('only an adjacent user heading can establish the topic for a bare ordinal answer', async () => {
    const engine = new MemoryEngine({clock, recallPreset: 'fast-v3'});
    const text = Array.from({length: 40}, (_, i) => (i + 1) + '. Feature-' + i + ' is the selected option for this display.').join('\n');
    await engine.ingest([event('user', 'Please list the parameters.', 1), event('reply', text, 1, {role: 'assistant'})]);
    const query = 'What was the 27th parameter you listed?';
    const hit = await engine.recall(query, {budgetTokens: 270});
    assert.ok(!hit.shouldAbstain && hit.contextText.includes('27. Feature-26'));
    assert.deepEqual(hit.abstention.features.ordinalPair, ['user', 'reply']);
    await exact(engine, hit);
    await engine.invalidate('user');
    const missing = await engine.recall(query, {budgetTokens: 270});
    assert.equal(missing.shouldAbstain, true);
    assert.equal(missing.abstention.features.ordinalPair, undefined);
});

test('single-hit cues select names, Chinese anchors and novel noun phrases only when enabled', () => {
    function bridge(text, query, active = true, enabled = true) {
        const {features, phrases} = textFeatures(text);
        const passage = {text, terms: features, phrases, speaker: 'user'};
        const hit = {kind: 'passage', row: {text}, sourceIds: ['one'], passage};
        return bridgeQueries([query], {subQueries: []}, [hit], {nodes: new Map()}, () => active, undefined,
            {salientSingleHit: enabled});
    }
    const sentence = 'Hello! Maya walked toward Emerald Bay.';
    assert.ok(bridge(sentence, 'Where did Maya walk?').includes('Maya Emerald Bay'));
    assert.ok(bridge('她说她的导师搬走了。', '谁搬走了？').some(s => s.includes('导师')));
    assert.ok(bridge('A pottery studio with ceramic glazes.', 'Which studio?').some(s => s.includes('ceramic glazes')));
    assert.deepEqual(bridge(sentence, 'Where did Maya walk?', false), []);
    assert.deepEqual(bridge(sentence, 'Where did Maya walk?', true, false), []);
    assert.deepEqual(bridge('Hello! Thank you.', 'What happened?'), []);
});

test('calibration accepts supported wording and honors thresholds without modifying its evidence', () => {
    const query = 'Which recipe did you recommend?';
    const pack = {l2Evidence: [{sourceId: 'plum', text: 'The recipe was plum cake.', role: 'assistant', speaker: 'assistant'}],
        historicalStates: [], relations: [], trace: {}};
    const ledger = buildEvidenceLedger({query, l2Evidence: pack.l2Evidence});
    const saved = structuredClone({ledger, pack});
    assert.equal(assessNearMissAbstention(query, pack, ledger).shouldAbstain, false);
    assert.equal(assessNearMissAbstention(query, pack, ledger, {threshold: 1}).shouldAbstain, true);
    assert.throws(() => assessNearMissAbstention(query, pack, ledger, {threshold: -1}), /threshold/u);
    assert.deepEqual({ledger, pack}, saved);
    const topic = 'plum cultivation';
    assert.equal(assessNearMissAbstention(topic, pack, buildEvidenceLedger({query: topic, ...pack})).shouldAbstain, false);
});


