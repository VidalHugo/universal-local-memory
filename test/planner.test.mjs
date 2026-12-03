import assert from 'node:assert/strict';
import test from 'node:test';
import {anchorsIn, dateLabel, resolveAnchor} from '../src/core/anchors.mjs';
import {materializeExtraction} from '../src/core/materialize.mjs';
import {temporalPlan} from '../src/core/temporal.mjs';
import {QueryPlanner} from '../src/core/index.mjs';

test('UTC anchors retain precision and scan English number words inside real sentences', () => {
    const base = Date.parse('2024-03-01T00:00:02Z');
    for (const [text, expected] of [
        ['I called last night.', '2024-02-29'], ['昨晚我打了电话', '2024-02-29'],
        ['She left the lab four years ago.', '2020-01-01–2020-12-31'], ['该展览始于四年前', '2020-01-01–2020-12-31'],
        ['I called twenty-one days ago.', '2024-02-09'], ['we left two weeks ago', '2024-02-12–2024-02-18'],
        ['去年参展', '2023-01-01–2023-12-31'], ['I called last year', '2023-01-01–2023-12-31'],
        ['call was six months ago', '2023-09-01–2023-09-30'], ['last March', '2023-03-01–2023-03-31'],
        ['last March 23', '2023-03-23'], ['Call on Nov. 11, 2022', '2022-11-11'], ['2024年2月29日', '2024-02-29']
    ]) assert.deepEqual(anchorsIn(text, base).map(row => dateLabel(row.interval)), [expected], text);
    assert.equal(resolveAnchor('last night'), undefined);
    assert.equal(anchorsIn('2023-02-29', base).length, 0);
});

test('heuristic query planner covers eight intents, source-language clauses and bounded bridge plans', async () => {
    const planner = new QueryPlanner();
    for (const [query, intent] of [
        ['Where does Nara live now?', 'current_state'], ['How did Nara’s job evolve over time?', 'historical_evolution'],
        ['Who runs the company that hired Nara?', 'multi_hop'], ['她总共工作了多少天？', 'aggregation_count'],
        ['When did the train arrive?', 'temporal_order'], ['What is the favorite fruit?', 'profile_preference'],
        ['How do I replace a fuse?', 'procedural'], ['Is there any evidence she left?', 'abstention_sensitive']
    ]) assert.equal((await planner.plan(query)).intent, intent, query);
    const compound = await planner.plan('Where did Nara train and who later hired her?');
    assert.deepEqual(compound.subQueries, ['Where did Nara train', 'who later hired Nara']);
    const bridge = await planner.plan('Who runs the company that hired Nara?');
    assert.deepEqual(bridge.subQueries, ['Who runs the company', 'company hired Nara']);
    assert.deepEqual((await planner.plan('比较展区甲和展区乙')).subQueries, ['展区甲', '展区乙']);
    assert.equal((await planner.plan('A; B; C; D; E')).subQueries.length, 4);
    assert.deepEqual((await planner.plan('Where is Nara?')).subQueries, []);
});

test('a planner grounds ranges and strict before/after, preserves unidentified event constraints', async () => {
    const planner = new QueryPlanner();
    const at = {referenceTime: '2026-01-05T23:23:23Z'};
    const range = await planner.plan('Summarize visits from last March to last week', at);
    assert.deepEqual(range.windows.map(dateLabel), ['2025-03-01–2026-01-04']);
    assert.ok(range.expandedQuery.includes('2025-03-01'));
    assert.equal((await planner.plan('Who wrote before 2020?', at)).windows[0].to, Date.parse('2020-01-01') - 1);
    assert.equal((await planner.plan('Who attended after 2022-02?', at)).windows[0].from, Date.parse('2022-03-01'));
    assert.equal((await planner.plan('谁在2021年之前到过？', at)).windows[0].to, Date.parse('2021-01-01') - 1);
    assert.deepEqual((await planner.plan('Recordings before the jubilee?', at)).timeHints, ['before the jubilee']);
    assert.deepEqual((await planner.plan('earliest visits 上周', at)).windows.map(dateLabel), ['2025-12-29–2026-01-04']);
    assert.equal((await planner.plan('earliest visits 上周', at)).order, 'asc');
    assert.equal((await planner.plan('most recent visits', at)).order, 'desc');
    assert.deepEqual((await planner.plan('What happened last week?')).windows, []);
});

test('a legacy retrieval view consumes the full planned window, including open ends and interior dates', async () => {
    const planner = new QueryPlanner(), referenceTime = Date.parse('2025-05-01');
    for (const [query, inside, outside] of [
        ['meetings before 2024', '2023-12-01', '2024-01-01'],
        ['meetings last March', '2025-03-15', '2025-04-15'],
        ['meetings four years ago', '2021-08-15', '2024-08-15']
    ]) {
        const plan = await planner.plan(query, {referenceTime});
        const clock = temporalPlan(plan.expandedQuery, {windows: plan.windows}, referenceTime);
        assert.equal(clock.weight({occurredAt: Date.parse(inside)}), 1);
        assert.equal(clock.weight({occurredAt: Date.parse(outside)}), 0);
    }
    assert.throws(() => temporalPlan('', {windows: [{from: 3, to: 2}]}), /Invalid planned time window/);
});

test('LLM plans coalesce and replay independently of adapter instance, date and model isolate keys', async () => {
    const cache = new Map();
    let calls = 0;
    const extract = async ({messages, maxTokens, schema}) => {
        calls++;
        assert.equal(messages[0].role, 'system');
        assert.equal(schema.properties.subQueries.maxItems, 4);
        assert.ok(maxTokens < 256);
        return {text: JSON.stringify({intent: 'multi_hop', subQueries: ['named architect', 'venue of the exhibition', 'named architect']}),
            usage: {inputTokens: 21, outputTokens: 15}};
    };
    const config = {extract, modelKey: 'planner/model-revision', cache};
    const planner = new QueryPlanner(config), at = {referenceTime: '2024-05-05'};
    const [first, other] = await Promise.all([planner.plan('Where was it last year?', at), planner.plan('Where was it last year?', at)]);
    assert.equal(calls, 1);
    assert.equal(first.mode, 'llm');
    assert.deepEqual(first.usage, {calls: 1, inputTokens: 21, outputTokens: 15});
    assert.equal(other.usage.calls, 0);
    first.subQueries.length = 0;
    const replay = await new QueryPlanner(config).plan('Where was it last year?', {referenceTime: '2024-05-05T23:59:00Z'});
    assert.equal(replay.cacheHit, true);
    assert.deepEqual(replay.subQueries, ['named architect', 'venue of the exhibition']);
    await planner.plan('Where was it last year?', {referenceTime: '2023-05-05'});
    await new QueryPlanner({...config, modelKey: 'another-revision'}).plan('Where was it last year?', at);
    assert.equal(calls, 3);
});

test('timeouts cancel the planner call and invalid model outputs fall back without poisoning retries', async () => {
    let signal;
    const planner = new QueryPlanner({extract: opts => { signal = opts.signal; return new Promise(() => {}); }, modelKey: 'slow', timeout: 10});
    assert.equal((await planner.plan('How many samples?')).intent, 'aggregation_count');
    assert.equal(signal.aborted, true);
    let attempts = 0;
    const flaky = new QueryPlanner({modelKey: 'flaky', extract: async () => ({text: ++attempts === 1 ? '{}' :
        '{"intent":"procedural","subQueries":[]}'})});
    assert.equal((await flaky.plan('How do I start?')).mode, 'fallback');
    assert.equal((await flaky.plan('How do I start?')).mode, 'llm');
    assert.equal(attempts, 2);
});

test('Stage 1 cached extractions acquire dates and first-person speakers during materialization', async () => {
    const stamp = Date.parse('2024-05-01');
    const event = {id: 'log', sessionId: 'meeting', speaker: '季明', role: 'user', text: '昨晚我买了蓝墨水。', occurredAt: stamp};
    const cached = {kind: 'fact', content: '昨晚我买了蓝墨水。', assertedAt: stamp, validFrom: stamp, refs: [1]};
    const prepared = {key: 'old-key', window: [{key: 'log/0', event}], result: {units: [cached],
        triples: [{unit: 0, subject: '我', predicate: 'purchase', object: '蓝墨水', cardinality: 'many'}],
        observations: [], aliases: []}};
    const refreshed = await materializeExtraction(prepared, 'graph');
    assert.equal(refreshed.units[0].content, '[2024-04-30] 季明: 昨晚我买了蓝墨水。');
    assert.equal(dateLabel(refreshed.units[0].eventTime), '2024-04-30');
    assert.deepEqual(refreshed.units[0].sourceIds, ['log']);
    assert.equal(refreshed.entities[0].canonicalName, '季明');
    assert.equal(cached.eventTime, undefined);
    cached.content = '用户买了蓝墨水。';
    assert.equal((await materializeExtraction(prepared, 'cells')).units[0].content, '季明买了蓝墨水。');
    prepared.window.push({key: 'other/0', event: {...event, id: 'other', speaker: '季平'}});
    cached.refs = [1, 2];
    cached.content = '我买了蓝墨水。';
    const ambiguous = await materializeExtraction(prepared, 'graph');
    assert.equal(ambiguous.relations.length, 0);
    assert.equal(ambiguous.units[0].content, '我买了蓝墨水。');
});
