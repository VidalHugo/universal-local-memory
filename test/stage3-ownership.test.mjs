import assert from 'node:assert/strict';
import test from 'node:test';
import {assessAbstention} from '../src/core/abstention.mjs';

const source = (speaker, text, id) => ({speaker, text, sourceId:id, sourceIds:[id], sessionId:'shared'});
function assess(query, rows) {
    const primaryScores = rows.map((row, i) => ({sourceId:row.sourceId,relevance:0.98 - i * 0.03}));
    return assessAbstention(query, {l2Evidence:rows, historicalStates:[], relations:[],
        trace:{querySpeakers:['Ada','Flo'].filter(name => query.includes(name)), packing:{primaryScores}}}, {threshold:0.35});
}

test('a positive reaction to another actor cannot inherit action ownership from the CE', () => {
    const rows = [source('Ada','Congratulations on qualifying for the alpine relay! I am thrilled for you.','r'),
        source('Flo','I qualified for the alpine relay yesterday.','p')];
    const reaction = assess('Which relay did Ada qualify for?', rows);
    assert.ok(reaction.shouldAbstain);
    assert.ok(reaction.reasons.includes('competing_subject_evidence'));
    assert.ok(reaction.features.subjectMatches[0].competingSourceIds.includes('p'));
    assert.equal(assess('Which relay did Flo qualify for?', rows).shouldAbstain, false);
});

test('separate the action from the speaker reaction within one utterance and keep direct reports', () => {
    const claim = source('Ada','I am glad you finished the qualifying climb.','r');
    const rows = [claim, source('Flo','That is right.','s')];
    assert.equal(assess('Which climb did Ada finish?', rows).shouldAbstain, true);
    assert.equal(assess('Which climb did Flo finish?', rows).shouldAbstain, false);
    assert.equal(assess('Which climb did Ada finish?', [source('Flo','Ada finished the qualifying climb.','p')]).shouldAbstain, false);
    assert.equal(assess('Which climb did Ada finish?', [source('Flo','I heard that Ada finished the qualifying climb.','p')]).shouldAbstain, false);
    assert.equal(assess('Which climb did Ada finish?', [source('Ada','I finished the qualifying climb, and you ran a relay.','p')]).shouldAbstain, false);
});

test('Chinese addressee versus first-person actions are attributed separately; missing ownership stays partial', () => {
    const rows = [source('Ada','你完成了山地接力赛，我很开心。','r'), source('Flo','我昨天完成了山地接力赛。','p')];
    assert.equal(assess('Ada 完成了哪个接力赛？', rows).shouldAbstain, true);
    assert.equal(assess('Flo 完成了哪个接力赛？', rows).shouldAbstain, false);
    const ellipsis = assess('Which relay did Ada enter?', [source('Ada','The alpine relay.','p')]);
    assert.ok(ellipsis.confidence > 0);
    assert.ok(ellipsis.features.subjectMatches[0].indirect > ellipsis.features.subjectMatches[0].direct);
});
