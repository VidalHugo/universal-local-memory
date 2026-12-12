import assert from 'node:assert/strict';
import test from 'node:test';
import {MemoryEngine, assessNearMissAbstention, buildEvidenceLedger} from 'universal-local-memory';
import {bridgeQueries} from '../src/core/hop-search.mjs';
import {assessAbstention} from '../src/core/abstention.mjs';

const user = (sourceId, text, speaker = 'user') => ({sourceId, text, role: 'user', speaker, occurredAt: 1});
const reply = (id, text) => ({...user(id, text, 'assistant'), role: 'assistant'});
function assess(query, l2Evidence, {observations = [], ...options} = {}) {
    const pack = {l2Evidence, l1Episodes: observations, historicalStates: [], relations: []};
    const ledger = buildEvidenceLedger({query, l2Evidence, observations});
    const gate = assessNearMissAbstention(query, pack, ledger, options);
    return {gate, alignment: ledger.alignment};
}

test('lexical fallback scores content anchors across clauses and scripts without weakening the predicate', () => {
    for (const [query, evidence] of [
        ['How many ferry rides did I take?', ['I took a ferry ride.']],
        ['How much did I spend on repairs by currency?', ['I paid £9 for repairs.', 'I spent $6 on repairs.']],
        ['Arrange rehearsal, preview and premiere in chronological order. How many days apart?',
            ['Rehearsal on June 3.', 'Preview on June 8.', 'Premiere on June 12.']],
        ['档案室在哪儿？', ['档案室在四楼。']],
        ['林悦在哪里获得奖杯？', ['林悦在广州获得了奖杯。']],
        ['请把剪辑、复审和发布按时间顺序排列。', ['周一剪辑。', '周二复审。', '周三发布。']],
        ['我在何处购买的风筝？', ['我在泉州购买的风筝。']],
        ['摄影课一共花了多少钱？请按货币分开。', ['摄影课花了￥80。', '摄影课花了¥900。']]
    ]) {
        const {gate, alignment} = assess(query, evidence.map((text, i) => user(String(i), text)));
        assert.deepEqual(alignment.missingSalientTerms, [], query);
        assert.equal(gate.features.lexicalCoverage, 1, query);
        assert.equal(gate.shouldAbstain, false, query);
        assert.equal(gate.reasons.includes('near_miss_missing_target'), false);
    }
    const {gate} = assess('Where did I put my keys?', [user('a', 'I found my keys at the rink.')]);
    assert.equal(gate.shouldAbstain, true);
    assert.equal(assess('Which currency did I use?', [user('a', 'I use a notebook.')]).gate.shouldAbstain, true);
});

test('ordinal recall joins windows of the same source, never another subject or a user echo', () => {
    for (const [query, header, line, other] of [
        ['What was the 8th entry in the amber glazes you listed?', 'Amber glazes', '8. Topaz', 'Blue glazes'],
        ['你上次列出的秋日诗集第八条原文是什么？', '秋日诗集', '第八条 夜雨', '春日诗集']
    ]) {
        const answer = [reply('a', header), reply('a', line)];
        const {gate, alignment} = assess(query, answer);
        assert.equal(alignment.ordinalTargetFound, true);
        assert.equal(gate.shouldAbstain, false);
        const echo = user('echo', header + '\n' + line);
        const miss = assess(query, [reply('a', header), reply('b', other + '\n' + line), echo], {
            observations: [{content: echo.text, sourceIds: ['echo']}], primaryScores: [{sourceId: 'b', relevance: 1}]
        });
        assert.equal(miss.alignment.ordinalTargetFound, false);
        assert.ok(miss.gate.shouldAbstain && miss.gate.reasons.includes('missing_ordinal_target'));
        const premise = {...user('prompt', header), premiseOf: 'response'};
        const paired = assess(query, [premise, reply('response', line)]);
        assert.deepEqual(paired.gate.features.ordinalPair, ['prompt', 'response']);
        assert.equal(paired.gate.shouldAbstain, false);
    }
    const query = 'What were the 4th and 8th entries in the city parks you listed?';
    const rows = [reply('list', 'City parks'), reply('list', '4. Oak'), reply('list', '8. Reed')];
    assert.ok(!assess(query, rows).gate.shouldAbstain);
    assert.ok(assess(query, rows.slice(0, 2)).gate.shouldAbstain);
    assert.ok(!assess('Which was item 8 in your city parks list?', rows).gate.shouldAbstain);
    assert.ok(assess('Which was item 8 in your city parks list?', rows.slice(0, 2)).gate.shouldAbstain);
    assert.ok(assess('What was the 9th entry in the city parks you listed?',
        [reply('a', 'There was no 9th entry in my city parks list.')]).gate.shouldAbstain);
    assert.ok(assess('What was the 8th favorite destination you listed?', [reply('a', 'Favorite destinations\n1. Peru')]).gate.shouldAbstain);
});

test('an unrelated actor, model, place or action cannot be rescued by a high relevance score', () => {
    for (const [query, text] of [
        ['Where did Lina display the handmade silver bracelet?', 'Rosa displayed the handmade silver bracelet in Rome.'],
        ['Where did I buy the black Nova X5 tablet?', 'I bought the black Nova X6 tablet in Oslo.'],
        ['When did I present the annual climate report in Madrid?', 'I presented the annual climate report in Milan.'],
        ['Where did I present the climate report?', 'I never presented the climate report.'],
        ['When did I present the climate report?', 'I plan to present the climate report next year.'],
        ['Which medal did I win in the national sailing tournament?', 'I watched the medal ceremony in the national sailing tournament.'],
        ['小刘在哪里领取奖杯？', '小赵在广州领取奖杯。'],
        ['我在哪里购买了星云手表？', '我在机场购买了银河手表。'],
        ['我何时去了苏州博物馆？', '我昨天去了杭州博物馆。']
    ]) {
        const {gate} = assess(query, [user('near', text)], {primaryScores: [{sourceId: 'near', relevance: 1}]});
        assert.ok(gate.shouldAbstain && gate.reasons.includes('near_miss_missing_target'), query);
    }
    const question = 'Where did Lina win the rowing medal?';
    assert.ok(!assess(question, [user('l', 'I won the rowing medal in Kent.', 'Lina')]).gate.shouldAbstain);
    assert.ok(assess(question, [user('l', 'Lina watched rowing.'), user('r', 'Rosa won the rowing medal.')]).gate.shouldAbstain);
    assert.ok(assess(question, [user('l', 'I watched the ceremony.', 'Lina'),
        user('r', 'I won the rowing medal in Kent.', 'Rosa')]).gate.reasons.includes('competing_actor_gate'));
    for (const query of ['Recommend a 2nd lightweight backpack.', '请再推荐我第八个景点。', '我喜欢哪种茶？', 'What is my favorite drink?']) {
        assert.equal(assess(query, []).gate.shouldAbstain, false);
    }
});

test('cited L1 evidence can ground a question on its own and respects the caller threshold', () => {
    const observations = [{content: '美术馆在港口。', sourceIds: ['visible'], timeline: 1}];
    const read = threshold => assess('美术馆在哪里？', [], {observations, threshold}).gate;
    assert.equal(read(0.7).shouldAbstain, false);
    assert.equal(read(0.9).shouldAbstain, true);
    assert.equal(assess('美术馆在哪里？', [], {observations: [{...observations[0], sourceIds: []}]}).gate.shouldAbstain, true);
});

test('hidden vectors do not activate query embedding, L1 zoom, or bridge traces', async () => {
    let now = 10;
    const sent = [], encoder = {id: 'access', query(text) { sent.push(text); return [1, 0]; },
        passages: texts => texts.map(() => [1, 0])};
    const engine = new MemoryEngine({clock: () => now, encoder});
    const owner = {principal: 'iris'};
    await engine.ingest({id: 'common', text: 'The building opened.', sessionId: 'day'});
    await engine.fork({branch: 'prior'});
    now = 30;
    await engine.ingest({id: 'hidden', text: 'Milo visited his studio in Alder Cove.', visibility: {readers: ['iris']},
        occurredAt: 20, sessionId: 'night'}, owner);
    await engine.consolidate({...owner, summaries: [{level: 1, id: 'hidden-summary', sourceIds: ['hidden'], timeline: 20,
        topic: 'visit', content: 'Milo visited Alder Cove.', observation: {sessionId: 'night'}}]});
    // Both turns are indexed, but only the restricted one is in this session.
    await engine.indexPending(owner);
    const read = scope => engine.recall('Where did Milo visit?', {preset: 'hyper-v2', explain: true,
        temporal: {sessionId: 'night'}, ...scope});
    assert.match((await read(owner)).contextText, /Alder Cove/u);
    assert.ok(sent.length);
    sent.length = 0;
    for (const scope of [{principal: 'visitor'}, {...owner, asOf: 19}, {...owner, knownAt: 29}, {...owner, branch: 'prior'}]) {
        const pack = await read(scope);
        assert.equal(pack.trace.semantic, 'off');
        assert.doesNotMatch(JSON.stringify(pack), /hidden|Alder Cove/u);
    }
    await engine.invalidate('hidden', owner);
    assert.equal((await read(owner)).trace.semantic, 'off');
    assert.deepEqual(sent, []);
    for (const salientSingleHit of [true, false]) {
        const bridges = bridgeQueries(['visit'], {}, [{sourceIds: ['allowed', 'restricted'], kind: 'relation',
            row: {objectText: 'Alder Cove'}}], {nodes: new Map()}, id => id === 'allowed', [], {salientSingleHit});
        assert.deepEqual(bridges, []);
    }
});

test('a relation can support an actor only when all cited evidence is visible', () => {
    const row = {sourceId: 'one', text: 'Agenda attached.', role: 'user'};
    const read = sourceIds => assessAbstention('Which race did Iris finish?', {
        l2Evidence: [row], historicalStates: [],
        relations: [{subject: 'Iris', content: 'Iris finished the race.', sourceIds}]
    }).features.subjectMatches[0];
    assert.equal(read(['one']).direct, 1);
    assert.equal(read(['one', 'restricted']).direct, 0);
    assert.deepEqual(read([]).sourceIds, []);
});

test('a missing facet can reuse only terms from fully visible bridge hits', () => {
    const hit = (sourceIds, term) => ({kind: 'passage', row: {}, sourceIds, queryIndices: [0],
        passage: {terms: new Map([[term, 1]])}});
    const read = term => bridgeQueries(['venue', 'color palette'], {},
        [hit(['a'], term), hit(['a', 'b'], 'palette')], {nodes: new Map()}, id => id === 'a');
    assert.deepEqual(read('color'), ['color palette color']);
    assert.deepEqual(read('venue'), ['color palette']);
});

test('opaque identifiers survive legacy provenance and JSON serialization', async () => {
    const engine = new MemoryEngine();
    await engine.ingest({id: 'base', text: 'Bamboo shelf'});
    await engine.consolidate({units: [{id: '__proto__', kind: 'fact', content: 'Bamboo shelf',
        generated: true, sourceIds: ['base']}]});
    const {provenance} = await engine.recall('Bamboo');
    assert.equal(Object.getPrototypeOf(provenance), Object.prototype);
    assert.deepEqual(JSON.parse(JSON.stringify(provenance)).__proto__, ['base']);
});
