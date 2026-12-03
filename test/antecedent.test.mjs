import test from 'node:test';
import assert from 'node:assert/strict';
import {rankAdjacent} from '../src/core/facet-packing.mjs';
import {indexPassages} from '../src/core/text.mjs';

test('a short reply can point to its preceding statement via a distinctive label in another confident source', async () => {
    const rows = [
        ['label','a','user','I filed the component under “Flax Amber”.'],
        ['detail','b','user','The “Flax Amber” component was transferred to the west depot yesterday.'],
        ['reply','b','assistant','Stored downstairs.'],
        ['noise','c','user','The parcel goes to a different store.'],
        ['ack','c','assistant','Done.']
    ].map(([id,sessionId,role,text],i) => ({id,branch:'main',seq:i+1,sessionId,role,speaker:role,text,occurredAt:0}));
    const events = new Map(rows.map(r => [r.id,r]));
    const entries = new Map(rows.map(r=>[r.id,{passages:indexPassages(r.text)}]));
    const state = {events:rows,active:new Map(events),known:events,entries};
    const primary = [['label',0.95],['reply',0.20],['ack',0.16]].map(([id,relevance]) => ({
        passage:{id,start:0,end:events.get(id).text.length},relevance,score:relevance}));
    async function run() {
        return (await rankAdjacent('Where was the component moved?', state, primary,{allows:()=>true},{topScore:0.95,scoreFloor:0.40},
            {trace:{rerankMs:0,rerankBatches:[]},reranker:async ({candidates}) => candidates.map(c=>({id:c.id,score:0.10}))}))
            .map(hit => hit.passage.id);
    }
    assert.deepEqual(await run(),['detail']);
    primary.unshift({passage:{id:'previous-version'},relevance:0.99,score:1});
    assert.deepEqual(await run(),['detail']);
    state.active.delete('detail');
    assert.deepEqual(await run(),[]);
});
