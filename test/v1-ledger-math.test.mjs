import assert from 'node:assert/strict';
import test from 'node:test';
import {buildEvidenceLedger, renderLedger} from '../src/core/ledger.mjs';

const turn = (sourceId, text, day, sessionId = sourceId) =>
    ({sourceId, text, sessionId, role: 'user', occurredAt: Date.UTC(2024, 2, day)});
const observe = (row, content = row.text, ...other) => ({
    content, sourceIds: [row.sourceId, ...other], timeline: row.occurredAt, observation: {sessionId: row.sessionId, role: row.role}
});
const build = (query, l2Evidence, observations = []) =>
    buildEvidenceLedger({query, referenceTime: '2024-05-01', l2Evidence, observations});

test('event counts retain the specific Han topic even when a predicate and category are shared', () => {
    const ledger = build('我一共参加了几场拓印活动？', [
        turn('first', '我参加了拓印活动。', 5), turn('echo', '我参加了拓印活动！', 5, 'first'),
        turn('other', '我参加了摄影活动。', 6), turn('last', '周末我参加了拓印活动。', 8)
    ]);
    assert.equal(ledger.sessionTally.totalDistinctSessions, 2);
    assert.equal(ledger.sessionTally.totalDistinctItems, 2);
    assert.deepEqual(ledger.sourceIds.toSorted(), ['echo', 'first', 'last']);
    assert.deepEqual(ledger.alignment.missingSalientTerms, []);
});

test('a duration unit is not an event topic, even inside another claim on the same turn', () => {
    const ledger = build('我的支教总计多少年？', [
        turn('first', '支教是2011 年至2014 年。工作是2014年到2018年。', 2),
        turn('other', '实习是2018年到2020年。', 3),
        turn('last', '我又支教了两年。', 4)
    ]);
    const [sum] = ledger.numericAggregations.sums;
    assert.deepEqual([sum.unit, sum.total, sum.sourceIds], ['year', 5, ['first', 'last']]);
    assert.deepEqual(sum.items.map(row => row.raw), ['2011 年至2014 年', '两年']);
    assert.doesNotMatch(renderLedger(ledger).text, /工作|实习/u);
});

test('L1 repeats, multi-source summaries and same-classifier decoys cannot change the cited L2 trajectory', () => {
    const query = '我还剩几张画片？';
    const turns = [
        turn('a', '我有十五张画片。', 1), turn('b', '我有十五张画片！', 1, 'a'),
        turn('c', '我又买了三张画片。', 2), turn('d', '我卖了两张。', 3),
        turn('e', '清点后我有十张画片。', 4), turn('f', '我送出一张画片。', 5)
    ];
    const observations = [
        ...turns.map(row => ({...observe(row), timeline: Date.UTC(2025, 0, 1)})),
        observe(turns[0], '我有九十九张画片。', 'other'),
        observe(turn('g', '我还有八张地图。', 6)), observe(turn('h', '我买了3张地图。', 7)),
        observe(turn('i', '地图我卖了三张。', 8))
    ];
    const raw = build(query, turns);
    const mixed = build(query, turns.toReversed(), observations.toReversed());
    assert.deepEqual(mixed.numericAggregations, raw.numericAggregations);
    const [trajectory] = mixed.numericAggregations.stateTrajectories;
    assert.deepEqual(trajectory.steps.map(q => q.runningTotal), [15, 18, 16, 10, 9]);
    assert.deepEqual(trajectory.sourceIds, ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.match(renderLedger(mixed).text, /10 \[e\] − 1 \[f\] = 9/u);
});

test('coordinated classifiers keep their own nouns and the governing sign, including L1-only updates', () => {
    const ledger = build('我目前还有多少张画片？', [
        turn('a', '我有三张画片和九张地图。', 1),
        turn('b', '我买了三张地图和两张画片。', 2),
        turn('c', '我卖了一张画片。又卖了两张地图。', 3)
    ], [observe(turn('d', '我新增三张画片。我送出一张。', 4))]);
    const [trajectory] = ledger.numericAggregations.stateTrajectories;
    assert.deepEqual(trajectory.steps.map(q => q.runningTotal), [3, 5, 4, 7, 6]);
    assert.deepEqual(trajectory.sourceIds, ['a', 'b', 'c', 'd']);
});

test('an implicit classifier requires a compatible speaker, unit and unambiguous preceding object', () => {
    const ledger = build('我还剩几册年鉴？', [
        turn('a', '我有八册年鉴。', 1), turn('b', '我卖了两本。', 2),
        {...turn('c', '我卖了两册。', 3), speaker: 'Lin'}, turn('d', '我卖了两册。', 4),
        turn('e', '我还有四册教材。', 5), turn('f', '我卖了两册。', 6)
    ]);
    const [trajectory] = ledger.numericAggregations.stateTrajectories;
    assert.deepEqual(trajectory.steps.map(q => q.runningTotal), [8, 6]);
    assert.deepEqual(trajectory.sourceIds, ['a', 'd']);
});

test('a compound containing 花 can name a counted object as well as a spending target', () => {
    const count = build('我现在有多少个花盆？', [
        turn('a', '我有三个花盆。', 1), turn('b', '我又买了两个花盆。', 2)
    ]);
    assert.equal(count.signals.currencyHint, false);
    assert.match(renderLedger(count).text, /变化 3 \[a\] \+ 2 \[b\] = 5/u);
    const cost = build('花盆合计花了多少钱？', [
        turn('a', '花盆花了30元。', 1), turn('b', '花架花了70元。', 2)
    ]);
    assert.equal(cost.numericAggregations.sums[0].total, 30);
});

test('independent Chinese event names determine the timeline, excluding unrelated relative dates', () => {
    const turns = [
        turn('end', '我昨天交付。', 26), turn('start', '我一个月前拓印。', 31),
        turn('mid', '我上周四装裱。', 24), turn('other', '昨天买了纸。', 23)
    ];
    for (const obs of [[], turns.map(row => observe(row))]) {
        const {chronology, sourceIds} = build('拓印、装裱、交付的先后顺序和间隔天数？', turns, obs);
        assert.deepEqual(sourceIds, ['start', 'mid', 'end']);
        assert.deepEqual(chronology.ordered.map(q => q.dateLabel), ['2024-02-29', '2024-03-14', '2024-03-25']);
        assert.deepEqual(chronology.pairwiseIntervals.map(q => [q.sourceIds, q.minDays, q.maxDays]), [
            [['start', 'mid'], 14, 14], [['start', 'end'], 25, 25], [['mid', 'end'], 11, 11]
        ]);
    }
});
