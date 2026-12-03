import assert from 'node:assert/strict';
import test from 'node:test';
import {longmemScope} from '../bench/data.mjs';
import {abstentionMetrics,applyThreshold,paired,selectThreshold,stratify} from '../bench/stage3-protocol.mjs';

test('upstream read exposes late sessions while preserving the date used in the question',()=>{
    const doc = {question_date:'2023/01/03 (Tue) 12:00',question_id:'synthetic',question_type:'multi-session',
        question:'What changed?', answer:'red',haystack_dates:['2023/01/01 (Sun) 12:00','2023/01/05 (Thu) 12:00'],
        haystack_session_ids:['left','right'],answer_session_ids:['left','right'],
        haystack_sessions:[[{role:'user',content:'It is blue.'}],[{role:'user',content:'Now it is red.'}]]};
    const cutoff = longmemScope(doc,'dev'), full = longmemScope(doc,'dev',{noFutureCutoff:true});
    assert.equal(cutoff.events.length,1); assert.equal(full.events.length,2);
    assert.deepEqual(cutoff.questions[0].futureGold,['right']); assert.deepEqual(full.questions[0].unavailableGold,[]);
    assert.equal(cutoff.questions[0].questionTime,full.questions[0].questionTime);
    assert.ok(full.questions[0].visibilityTime>full.questions[0].questionTime);
});

test('stratification is order independent and cannot pad a short stratum by repetition',()=>{
    const items = ['a1','a2','a3','b1'];
    const pick = data=>stratify(data,['a','b'],r=>r[0],r=>r,'fixed',2);
    assert.deepEqual(pick(items),pick(items.toReversed()));
    assert.equal(pick(items).selected.length,3);
    assert.equal(pick(items).counts.b.available,1);
});

test('gate threshold uses only dev QA and reports false refusals over all answerable items',()=>{
    const row = (confidence,abstention,judged,text)=>({split:'dev',abstention,methods:{'S3-B':{answer:{text},judged,
        gate:{confidence,reasons:[],features:{visibleSourceCount:1,topScore:confidence,subjectMatches:[]}}}}});
    const rows = [row(.11,true,false,'It was Tuesday'),row(.74,false,true,'blue'),row(.85,false,false,'信息不足。')];
    const chosen = selectThreshold(rows).selected;
    assert.equal(chosen.tp,1); assert.equal(chosen.fp,0);
    assert.throws(()=>selectThreshold([{...rows[0],split:'holdout'},...rows]));
    const gate = applyThreshold(rows[0].methods['S3-B'].gate,chosen.threshold);
    assert.ok(gate.shouldAbstain && gate.reasons.includes('weak_cross_encoder_support'));
    assert.equal(abstentionMetrics(rows,'S3-B').falseAbstentionRate,0.5);
    assert.deepEqual(paired(rows,'S3-B','S3-B'),{pairs:3,gained:0,lost:0,exactMcNemarP:1});
});

test('Dev chooses a second read when it rescues a false refusal and preserves a supported refusal',()=>{
    const example = (confidence,abstention,before,after)=>({split:'dev',abstention,methods:{
        'S3-B':{answer:{text:'Not enough information.'},judged:before,gate:{confidence,features:{visibleSourceCount:1}}},
        Recheck:{answer:{text:'Blue.'},judged:after}}});
    const choice = selectThreshold([example(0.58,false,false,true),example(0.28,true,true,false)]).selected;
    assert.ok(choice.retryAt<=0.58);
    assert.equal(choice.gained,1); assert.equal(choice.lost,0); assert.equal(choice.finalFalse,0);
});
