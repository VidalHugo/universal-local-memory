import assert from 'node:assert/strict';
import test from 'node:test';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine} from '../src/core/node.mjs';
import {observationTimeline} from '../src/core/hyper-pack.mjs';

const day = 86_400_000;
const base = Date.parse('2024-01-01');
const stamp = i => base + day * i;
const summary = (i, sourceIds, content) => ({id:'obs'+i, level:1, generated:true, topic:'journal', content,
    sourceIds, timeline:stamp(i), observation:{sessionId:'s'+i}});

test('Hyper delivers all scoped observations chronologically and expands citations across both layers', async () => {
    const engine = new MemoryEngine({clock:() => stamp(20)});
    for (const i of [3, 1, 5, 2]) await engine.ingest({id:'e'+i, sessionId:'s'+i, occurredAt:stamp(i),
        text: i === 3 ? 'The blue spool is called L-31.' : 'Journal entry '+i});
    await engine.ingest({id:'private', text:'Secret tint', sessionId:'s3', occurredAt:stamp(3), visibility:'private'}, {principal:'owner'});
    const observations = [5, 1, 2, 3].map(i => summary(i, ['e'+i], 'Workshop observation number '+i));
    await engine.consolidate({summaries: [...observations, summary(4,['private','e3'],'private tint canary')],
        principal:'owner'});
    const opts = {layers:'hyper', budgetTokens:500, l1BudgetRatio:0.6, semantic:false, graph:false, hop2:false};
    const pack = await engine.recall('blue spool', opts);
    assert.deepEqual(pack.l1Episodes.map(row => row.id), ['obs1','obs2','obs3','obs5']);
    assert.match(pack.contextText,/Layer 1[\s\S]*Workshop observation number 5[\s\S]*Layer 2[\s\S]*L-31/);
    assert.equal(pack.trace.hyper.selection,'all');
    assert.equal(pack.trace.hyper.uniqueSources, 4);
    assert.doesNotMatch(JSON.stringify(pack), /private tint canary|Secret tint/);
    for (const row of pack.l1Episodes) {
        assert.deepEqual(row.sourceIds, pack.provenance[row.id]);
        assert.deepEqual((await engine.expand(row.sourceIds)).map(e => e.id), row.sourceIds);
    }
    assert.equal(pack.trace.contextTokens, countTokens(pack.contextText));
    const bySession = await engine.recall('blue', {...opts, temporal: {sessionId:'s1'}});
    assert.deepEqual(bySession.l1Episodes.map(row => row.id), ['obs1']);
    const owner = await engine.recall('blue', {...opts, principal:'owner'});
    assert.match(owner.contextText, /private tint canary/);
    await engine.invalidate('private',{principal:'owner'});
    assert.doesNotMatch((await engine.recall('blue', {...opts, principal:'owner'})).contextText, /private tint canary/);
    assert.deepEqual((await engine.recall('blue', {...opts, knownAt:stamp(19)})).l1Episodes, []);
    assert.deepEqual((await engine.recall('blue', {...opts, asOf:stamp(1)})).l1Episodes.map(row => row.id), ['obs1']);
    assert.equal((await engine.recall('blue',{...opts,budgetBytes:1})).contextText, '');
    await assert.rejects(engine.recall('blue',{...opts,l1BudgetRatio:1.1}), /l1BudgetRatio/);
    assert.ok(!(await engine.recall('blue', {budgetTokens:1000})).l1Episodes.some(row => row.observation));
});

test('timeline overflow selects matching observations by source support, content and query dates before chronological rendering', () => {
    const summaries = Array.from({length:53},(_,i) => summary(i,['e'+i], i===16 ? 'Cerulean bobbin' : 'Workshop log '+i));
    summaries.push(summary(60, ['e1','missing'], 'unreadable merge'));
    const state = {active: new Map(summaries.slice(0,-1).map((_,i) => ['e'+i, {occurredAt:stamp(i)}]))};
    const input = {state, summaries, clock:{allows:() => true}, query:'Cerulean bobbin',
        primary:[{passage:{id:'e3'},score:1}], plan:{windows:[{from:stamp(7),to:stamp(7)}]}, ratio:1};
    const token = observationTimeline({...input, limits:{budget:5000, tokens:105,countTokens}});
    assert.equal(token.mode,'ranked');
    assert.deepEqual(token.rows.slice(0,3).map(r => r.id), ['obs3','obs7','obs16']);
    assert.equal(token.visible,53);
    assert.ok(countTokens(token.text)<=105 && !token.text.includes('unreadable merge'));
    const bytes = observationTimeline({...input,limits:{budget:176}});
    assert.ok(bytes.rows.length && Buffer.byteLength(bytes.text)<=176);
});

test('role rendering retains other grounded records and superseded evidence when history is requested', async () => {
    const engine = new MemoryEngine({clock:() => stamp(9)});
    await engine.ingest([{id:'old',text:'Lamp illumination amber.',occurredAt:stamp(2)},
        {id:'new',replaces:'old',text:'Lamp illumination blue.',occurredAt:stamp(4)}]);
    await engine.consolidate({units:[{id:'fact', kind:'fact', content:'Lamp illumination setting is blue.', sourceIds:['new']}]});
    const pack = await engine.recall('lamp illumination', {roleAwarePacking:true, budgetTokens:700, history:true, temporal:{order:'desc'}});
    assert.match(pack.contextText,/illumination setting/);
    assert.ok(pack.historicalStates.some(row => row.sourceId==='old'));
    assert.deepEqual(pack.provenance.fact, ['new']);
    assert.deepEqual((await engine.expand(pack.provenance.old,{history:true})).map(row => row.id), ['old']);
});
