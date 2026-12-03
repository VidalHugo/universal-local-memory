import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, InMemoryAdapter, SQLiteAdapter, IndexedDBAdapter} from '../src/core/node.mjs';
import {packingGate} from '../src/core/packing-gate.mjs';
import {textFeatures} from '../src/core/text.mjs';

const options = {retrievalStage: 'S3-A', graph: false, semantic: false};
const bySource = scores => ({candidates}) => candidates.map(c => ({id: c.id, score: scores[c.sourceId] ?? 0.001}));

test('a token-budgeted reranker uses the full Stage 3 reader at the normal SDK entry point', async()=>{
    const engine=new MemoryEngine({reranker:bySource({entry:0.91})});
    await engine.ingest({id:'entry',text:'My notebook is green.'});
    const result=await engine.recall('What color is my notebook?',{budgetTokens:220});
    assert.equal(result.trace.stage,'S3-C');
    assert.ok(result.reflection && result.abstention);
    assert.ok(countTokens(result.contextText)<=220);
});
const backends = [
    ['memory', () => new InMemoryAdapter()],
    ['SQLite', () => new SQLiteAdapter()],
    ['IndexedDB', () => IndexedDBAdapter.open('stage3-packing-' + crypto.randomUUID())]
];

for (const [name, open] of backends) test(name + ' prunes by relative and absolute CE scores and expands only needed dialogue turns', async t => {
    const storage = await open();
    t.after(() => storage.close?.());
    const engine = new MemoryEngine({storage, reranker: bySource({q: 0.98, q2: 0.92, q3: 0.9, weak: 0.24, tiny: 0.004, answer:0.86})});
    const turn = (id, speaker, text, extra) => ({id, speaker, sessionId: 'lab', text, ...extra});
    await engine.ingest([turn('before', 'Jay', 'Unrelated previous announcement.'),
        turn('q', 'Roa', 'Where did we put the cobalt?'), turn('answer', 'Jay', 'In locker ninety.'),
        turn('q2', 'Roa', 'Why keep the cobalt there?'), turn('hidden', 'Jay', 'HIDDEN-CANARY', {visibility: 'private'}),
        turn('q3', 'Roa', 'Is the cobalt available?'), turn('third', 'Jay', 'Third reply.'),
        turn('weak', 'Roa', 'Was the cobalt shipment requested?'), turn('noise', 'Jay', 'Noise reply.'),
        turn('tiny', 'Jay', 'The cobalt is here.')], {principal: 'manager'});
    const compact = await engine.recall('cobalt', options);
    assert.equal(compact.trace.packing.mode, 'compact');
    assert.equal(compact.trace.packing.tokenCap, 950);
    assert.deepEqual(compact.trace.primarySourceIds, ['q','q2','q3']);
    assert.deepEqual(compact.l2Evidence.filter(x => x.neighborOf).map(x => [x.sourceId, x.neighborOf]), [['answer','q']]);
    assert.ok(!compact.contextText.includes('HIDDEN-CANARY'));
    assert.equal(countTokens(compact.contextText), compact.trace.contextTokens);
    const tight = await engine.recall('cobalt', {...options, budgetTokens: 100, budgetBytes: 130, expandNeighbors: 0});
    assert.ok(tight.contextText && countTokens(tight.contextText) <= 100 && Buffer.byteLength(tight.contextText) <= 130);
    assert.ok(!tight.l2Evidence.some(x => x.neighborOf));
    const none = await engine.recall('shipment', options);
    assert.ok(!none.trace.primarySourceIds.includes('tiny'));
});

test('only distinct high-confidence witnesses to different planned clauses increase the cap', async () => {
    const query = 'Where is cobalt and where is saffron?';
    const ask = async (rows, scores) => {
        const engine = new MemoryEngine({reranker: ({candidates,query:part}) => candidates.map(c => {
            const support = part === query || part.toLowerCase().includes('cobalt') && c.text.toLowerCase().includes('cobalt') ||
                part.toLowerCase().includes('saffron') && c.text.toLowerCase().includes('saffron');
            return {id:c.id, score:support ? scores[c.sourceId] : 0.001};
        })});
        await engine.ingest(rows);
        return engine.recall(query, {...options,limit:2});
    };
    const rows = [{id: 'a', text: 'Cobalt is in the cabinet.'}, {id: 'b', text: 'Saffron is by the kitchen.'}];
    const separate = await ask(rows, {a: 0.96, b: 0.82});
    assert.equal(separate.trace.packing.mode, 'complementary');
    assert.equal(separate.trace.packing.tokenCap, 1400);
    assert.equal(separate.trace.packing.subQueryCoverage, 1);
    const weak = await ask(rows, {a: 0.96, b: 0.1});
    assert.equal(weak.trace.packing.mode, 'compact');
    assert.ok(weak.trace.packing.subQueryCoverage < 1);
    const one = await ask([{id: 'a', text: 'The cobalt and saffron are in the pantry.'}], {a: 0.96});
    assert.equal(one.trace.packing.mode, 'compact');
    assert.equal(one.trace.packing.subQueryCoverage, 1);
});

test('facet CE can promote complementary paraphrases below the whole-query relative cutoff', async () => {
    const query = 'Where did Mira park the truck and where did she keep the bicycle?';
    const engine = new MemoryEngine({reranker: ({query:q,candidates}) => candidates.map(c => {
        if (q === query) return {id:c.id, score:c.sourceId === 'one' ? 0.97 : 0.07};
        const witness = q.includes('bicycle') ? 'two' : 'one';
        return {id:c.id,score:c.sourceId === witness ? 0.93 : 0.03};
    })});
    await engine.ingest([{id:'one',text:'Mira left the lorry at the depot.'},{id:'two',text:'Mira stored her two-wheeler downstairs.'}]);
    const pack = await engine.recall(query,{...options,hop2:false,limit:2});
    assert.equal(pack.trace.packing.mode,'complementary');
    assert.deepEqual(pack.trace.packing.facets.map(x => x.sourceId), ['one','two']);
    assert.ok(pack.trace.packing.facets.every(x => x.probability >= 0.9));
});

test('a sparse scored head may recover a distinct session above the absolute floor', async () => {
    const engine = new MemoryEngine({reranker: bySource({head:0.99,other:0.045,weak:0.0001})});
    await engine.ingest([{id:'head',text:'cobalt workshop',sessionId:'one'},
        {id:'other',text:'cobalt deposit',sessionId:'two'}, {id:'weak',text:'cobalt entertainment',sessionId:'three'}]);
    const pack = await engine.recall('cobalt',options);
    assert.deepEqual(pack.trace.primarySourceIds,['head','other']);
    assert.deepEqual(pack.trace.packing.protectedSourceIds,['other']);
});

test('missing clause CE scores cannot expand a compact pack even with perfect lexical matches', async () => {
    const query = 'Where is cobalt and where is saffron?';
    const engine = new MemoryEngine({reranker: ({query:part,candidates}) => {
        if (part !== query) throw new Error('clause scorer unavailable');
        return bySource({a:0.99,b:0.98})({candidates});
    }});
    await engine.ingest([{id:'a',text:'Cobalt is in the east cabinet.'},{id:'b',text:'Saffron is in the kitchen.'}]);
    const pack = await engine.recall(query,{...options,hop2:false});
    assert.deepEqual(pack.trace.packing.facets,[null,null]);
    assert.equal(pack.trace.packing.mode,'compact');
    assert.equal(pack.trace.packing.subQueryCoverage,0);
});

test('a contextual reply needs a scored pair gain or independent CE support', async () => {
    const engine = new MemoryEngine({reranker: ({candidates}) => candidates.map(c => ({id:c.id,
        score:c.id.includes('"pair"') && c.text.includes('bay three') ? 0.97 : c.kind === 'passage' && c.sourceId === 'anchor' ? 0.70 : 0.005}))});
    await engine.ingest([{id:'mislead',speaker:'Z',text:'It was very quiet earlier.'},{id:'anchor',speaker:'A',text:'Where did they park the tram?'},
        {id:'reply',speaker:'Z',text:'They left it in bay three.'}]);
    const pack = await engine.recall('tram',options);
    assert.deepEqual(pack.l2Evidence.map(x => x.sourceId),['anchor','reply']);
    assert.ok(pack.trace.packing.adjacent[0].pairGain>0.5);
});

test('second-round candidates must pass the original-query CE score and fill a missing clause or name a bridge', () => {
    function candidate(id, text, score) {
        return {id, sourceIds: [id], text, passage: {terms: textFeatures(text).features}, kind: 'passage',
            rawRelevance: score, relevance: score};
    }
    const seed = {...candidate('seed', 'Cobalt is delivered by Azurion.', 0.93),facetScores:{0:0.93}};
    const gate = packingGate({subQueries: ['cobalt','saffron']}, [seed]);
    const bridges = [{label: 'Azurion', sourceIds: ['seed'], targetIds: []}];
    assert.equal(gate.admitHop(candidate('repeated', 'Cobalt delivery.', 0.92), bridges), false);
    assert.equal(gate.admitHop(candidate('false-prefix', 'Azurionite deposits.', 0.95), bridges), false);
    assert.equal(gate.admitHop(candidate('unscored', 'Azurion delivers saffron.', undefined), bridges), false);
    assert.equal(gate.admitHop(candidate('weak', 'Azurion delivers saffron.', 0.03), bridges), false);
    const extra = candidate('complement', 'Saffron is delivered by pod.', 0.89);
    assert.equal(gate.admitHop(extra, bridges), false);
    assert.equal(gate.admitHop({...extra, facetScores:{1:0.98}}, bridges), true);
    assert.equal(gate.admitHop(candidate('bridge', 'Azurion provisions black mica.', 0.89), bridges), true);
    assert.deepEqual(bridges[0].targetIds, ['bridge']);
});

test('SDK scores fresh second-hop evidence on the original question and preserves first-round sources on failure', async () => {
    let rejectSecond = false;
    const calls = [];
    const engine = new MemoryEngine({reranker: ({query, candidates}) => {
        calls.push({query, ids: candidates.map(x => x.sourceId)});
        if (rejectSecond && calls.length === 2) throw new Error('second round unavailable');
        return bySource({seed: 0.91, destination: 0.88, distraction: 0.02})({candidates});
    }});
    await engine.ingest([{id: 'seed', text: 'The shuttle delivery was given to Azurion.'},
        {id: 'destination', text: 'Azurion supplies the west den.'}, {id: 'distraction', text: 'Azurion issued a press release.'}]);
    await engine.consolidate({entities: [{id: 'hub', canonicalName: 'Azurion', sourceIds: ['seed']}]});
    const pack = await engine.recall('shuttle', options);
    assert.deepEqual(calls.map(call => call.query), ['shuttle','shuttle']);
    assert.deepEqual(pack.trace.primarySourceIds.sort(), ['destination','seed']);
    assert.deepEqual(pack.trace.packing.bridges, [{label: 'Azurion', sourceIds: ['seed'], targetIds: ['destination']}]);
    rejectSecond = true;
    calls.length = 0;
    const degraded = await engine.recall('shuttle', options);
    assert.deepEqual(degraded.trace.primarySourceIds, ['seed']);
    assert.equal(degraded.trace.admittedHopCandidates, 0);
    const offline = await engine.recall('shuttle', {...options, rerank: false});
    assert.deepEqual(offline.trace.primarySourceIds, ['seed']);
    assert.equal(offline.trace.packing.mode, 'unscored');
    assert.equal(offline.trace.hops, 1);
});
