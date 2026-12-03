import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {IndexedDBAdapter, InMemoryAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {assessAbstention} from '../src/core/abstention.mjs';
import {reflectPack, reflectionContext} from '../src/core/reflect.mjs';
import {createMcpHandler} from '../src/mcp/server.mjs';
import {prepareAssisted} from '../bench/stage3-assist.mjs';
import {assistReader} from '../src/core/abstention-threshold.mjs';

const friday = Date.UTC(2024, 1, 16, 13), sunday = Date.UTC(2024, 1, 18);
const asSource = (id, speaker, text, occurredAt = friday) => ({
    sourceId: id, sourceIds: [id], sessionId: id, occurredAt, speaker, text, role: 'user'
});
function recall(rows, fields = {}) {
    return {l2Evidence: rows, historicalStates: [], memoryUnits: [], procedures: [], relations: [],
        contextText: rows.map(row => JSON.stringify([row.sourceId, row.speaker, row.text])).join('\n'),
        trace: {queryPlan: {intent: 'temporal_order'}, packing: {tokenCap: 900}}, ...fields};
}
const opens = {memory: () => new InMemoryAdapter(), SQLite: () => new SQLiteAdapter(),
    IndexedDB: () => IndexedDBAdapter.open('reflect-' + crypto.randomUUID())};

for (const [name, open] of Object.entries(opens)) test(name + ' reflects only scoped L2 and binds relative dates to utterances', async t => {
    const storage = await open();
    t.after(() => storage.close?.());
    const engine = new MemoryEngine({storage, clock: () => sunday});
    await engine.ingest([{id: 'a', text: 'I sailed last week.', speaker: 'Jo', occurredAt: friday, sessionId: 'dock'},
        {id: 'b', text: 'secret-cove: I sailed yesterday.', occurredAt: friday, visibility: {readers: ['owner']}},
        {id: 'future', text: 'future-cove: I sailed today.', occurredAt: sunday + 1}]);
    await engine.fork({branch: 'split'});
    await engine.ingest({id: 'fork', text: 'fork-cove: I sailed today.', occurredAt: friday}, {branch: 'split'});
    const opts = {referenceTime: sunday, budgetTokens: 650};
    const reflection = await engine.reflect('When did Jo sail?', opts);
    assert.deepEqual(reflection.sourceIds, ['a']);
    assert.equal(reflection.mode, 'deterministic');
    assert.equal(reflection.usage.calls, 0);
    assert.equal(reflection.entityAttribution[0].speaker, 'Jo');
    assert.equal(reflection.entityAttribution[0].sessionId, 'dock');
    const interval = reflection.temporalCalculations.find(row => row.phrase === 'last week');
    assert.equal(new Date(interval.from).toISOString().slice(0, 10), '2024-02-05');
    assert.equal(new Date(interval.to).toISOString().slice(0, 10), '2024-02-11');
    assert.equal(interval.anchor, friday);
    assert.deepEqual(interval.sourceIds, ['a']);
    assert.doesNotMatch(JSON.stringify(reflection), /secret-cove|fork-cove|future-cove/);
    const base = await engine.recall('When did Jo sail?', {...opts, retrievalStage: 'S3-A'});
    const full = await engine.recall('When did Jo sail?', {...opts, retrievalStage: 'S3-C'});
    assert.ok(full.contextText.startsWith(base.contextText));
    assert.match(full.contextText, /2024-02-05/);
    assert.equal(full.trace.contextTokens, countTokens(full.contextText));
    assert.deepEqual(full.abstention, assessAbstention('When did Jo sail?', base));
    await engine.invalidate('a');
    assert.deepEqual((await engine.reflect('Who sailed?', {...opts, history: true})).sourceIds, []);
});

const edge = (id, subject, object, predicate, ...sourceIds) => ({id, subject, subjectId: subject, objectId: object,
    predicate, objectText: object, content: subject + ' ' + predicate + ' ' + object, sourceIds, validFrom: friday, validTo: null});

test('relative date arithmetic preserves range uncertainty, report-time basis and query reference date', () => {
    const pack = recall([asSource('a', 'Jo', 'I sailed last week.'), asSource('b', 'Rin', 'I sailed yesterday.', sunday)]);
    const result = reflectPack('How many days between the two sails?', pack, {referenceTime: '2024-02-20'});
    const between = result.temporalCalculations.find(row => row.operation === 'days_between');
    assert.deepEqual([between.minDays, between.maxDays], [6,12]);
    assert.deepEqual(between.sourceIds, ['a','b']);
    const since = result.temporalCalculations.find(row => row.operation === 'days_to_reference' && row.sourceIds.includes('b'));
    assert.equal(since.minDays, 3);
    const unknown = reflectPack('How long ago?', recall([asSource('r','Rin','I like sailing.')]), {referenceTime: sunday});
    assert.equal(unknown.chronology[0].basis, 'report_time');
    assert.equal(unknown.temporalCalculations[0].basis, 'report_time');
    const queryAnchor = reflectPack('When did I sail yesterday?', pack, {referenceTime:sunday}).temporalCalculations
        .find(row => row.operation === 'query_window');
    assert.deepEqual(queryAnchor.sourceIds, ['b']);
});

test('distinct enumerations, directed cross-session chains, replacements and every nested citation are grounded', () => {
    const rows = ['a','b','c','d','new'].map((id,i) => asSource(id,'Uma','Turn ' + i));
    rows.at(-1).replaces = 'old';
    const old = asSource('old','Uma','Original filing location', friday - 1);
    const current = edge('a1','Uma','Oslo','home','a'), previous = {...edge('x','Uma','Lima','home','b'),
        state: 'superseded', validTo: friday, supersededBy: 'a1'};
    const fields = {trace: {queryPlan: {intent:'aggregation_count'}, packing: {bridges:[
        {label:'hidden-bridge', sourceIds:['a'], targetIds:['hidden']}, {label:'archive', sourceIds:['c'], targetIds:['new']}]}},
        historicalStates: [old, previous], relations: [current, edge('a2','Uma','Oslo','home','c'),
            edge('b1','Oslo','Norway','country','b'), edge('a3','Uma','Paris','home','d'),
            edge('h','secret-subject','secret-value','home','b','hidden')],
        memoryUnits:[{id:'fake',content:'secret-fact',sourceIds:['c','hidden'],eventTime:{from:friday,to:friday}}]};
    const pack = recall(rows, fields), reflected = reflectPack('List all homes', pack, {referenceTime:sunday});
    const aggregate = reflected.aggregations.find(r => r.group === 'Uma · home');
    assert.equal(aggregate.count, 2);
    assert.deepEqual(aggregate.items[0].sourceIds, ['a','c']);
    assert.ok(reflected.chains.some(chain => chain.bridge === 'Oslo' && chain.hop1.sourceIds[0] === 'a' && chain.hop2.sourceIds[0] === 'b'));
    assert.ok(reflected.chains.some(chain => chain.bridge === 'archive'));
    const changes = reflected.conflictResolution;
    assert.ok(changes.some(row => row.historical.id === 'old' && row.current.id === 'new'));
    assert.ok(changes.some(row => row.historical.validTo === friday && row.current.id === 'a1'));
    assert.doesNotMatch(JSON.stringify(reflected), /secret-|hidden/);
    const rendered = reflectionContext(reflected, pack, {budgetTokens: 2000, countTokens});
    assert.match(rendered, /distinct values|Current:/);
    assert.equal(reflectionContext(reflected, pack, {budgetTokens: countTokens(pack.contextText), countTokens}), pack.contextText);
});

test('gate distinguishes weak matches, specific speaker claims, third-person attribution and missing evidence', () => {
    const query = 'Which race did Kai win?', packing = {scoreDistribution: [0.92,0.06,0.04], subQueryCount: 2, subQueryCoverage: 1,
        primaryScores: [{sourceId:'a',relevance:0.92},{sourceId:'b',relevance:0.06}]};
    const trace = {packing, querySpeakers:['Kai']};
    const rows = [asSource('a','Kai','I won the canoe race.'), asSource('b','Lee','I like sailing.')];
    const correct = assessAbstention(query, recall(rows,{trace}), {threshold:0.35});
    assert.equal(correct.shouldAbstain, false);
    const mismatch = assessAbstention(query, recall([asSource('a','Lee','Hello, Kai! I won the canoe race.')], {trace}), {threshold:0.35});
    assert.ok(mismatch.shouldAbstain && mismatch.reasons.includes('weak_subject_support'));
    const reported = assessAbstention(query, recall([asSource('a','Lee','Kai won the canoe race.')], {trace}), {threshold:0.35});
    assert.equal(reported.shouldAbstain, false);
    const otherActor = assessAbstention(query, recall([asSource('a','Kai','Lee won the canoe race.'), rows[1]], {trace}), {threshold:0.35});
    assert.equal(otherActor.shouldAbstain, true);
    const weak = assessAbstention(query, recall([asSource('b','Lee','Clouds are white.')],{trace}), {threshold:0.35});
    assert.ok(weak.shouldAbstain && weak.features.normalizedEntropy > 0);
    assert.equal(assessAbstention(query, recall([]), {threshold:0}).shouldAbstain, true);
    assert.throws(() => assessAbstention(query, recall([]), {threshold:2}));
});

test('assisted reflections reject inaccessible citations, coalesce identical requests and respect source changes', async () => {
    let calls = 0, release;
    const wait = new Promise(done => { release = done; });
    const engine = new MemoryEngine({clock:()=>sunday, reflector:{modelKey:'test/1', extract:async () => {
        calls++;
        await wait;
        return {usage:{inputTokens:20,outputTokens:10},text: JSON.stringify({inferences:[
            {statement:'Sailed the bay.',sourceIds:['a']},{statement:'bad inference',sourceIds:['a','hidden']}]})};
    }}});
    await engine.ingest({id:'a',text:'I sailed the bay.'});
    const opts = {reflectionMode:'assisted'};
    const pending = [engine.reflect('Where did I sail?',opts), engine.reflect('Where did I sail?',opts)];
    release();
    const [first, second] = await Promise.all(pending);
    assert.equal(first.mode, 'assisted');
    assert.equal(calls, 1);
    assert.deepEqual(first.inferences, [{statement:'Sailed the bay.',sourceIds:['a']}]);
    assert.ok(second.cacheHit || second.coalesced);
    first.inferences[0].statement = 'tampered';
    const hit = await engine.reflect('Where did I sail?',opts);
    assert.equal(hit.cacheHit, true);
    assert.equal(hit.usage.calls, 0);
    assert.equal(hit.inferences[0].statement, 'Sailed the bay.');
    await engine.invalidate('a');
    assert.deepEqual((await engine.reflect('Where did I sail?',opts)).inferences, []);
    assert.equal(calls, 1);
    await assert.rejects(new MemoryEngine().reflect('Why?',opts), /requires a configured/);
    await assert.rejects(engine.reflect('Why?',{reflectionMode:'unknown'}), /Unknown reflectionMode/);
});

test('MCP memory_reflect enforces host identity and runs with deterministic defaults', async () => {
    const engine = new MemoryEngine({clock:()=>sunday, planner:{plan:()=>assert.fail('deterministic reflection called the configured planner')}});
    await engine.ingest([{id:'a',text:'I sailed yesterday.'}, {id:'x',text:'hidden-cove',visibility:{readers:['owner']}}], {namespace:'n'});
    const handle = createMcpHandler(engine,{namespace:'n',principal:'guest'});
    await handle({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}}});
    await handle({jsonrpc:'2.0',method:'notifications/initialized'});
    const call = args => handle({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'memory_reflect',arguments:{query:'When did I sail?',...args}}});
    const response = await call({referenceTime:friday});
    assert.deepEqual(response.result.structuredContent.sourceIds,['a']);
    assert.doesNotMatch(JSON.stringify(response), /hidden-cove/);
    assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
    assert.equal((await call({principal:'owner'})).error.code, -32602);
    assert.equal((await call({recallPack:{}})).error.code, -32602);
    assert.equal((await call({reflectionMode:'assisted'})).result.isError, true);
    assert.equal((await call({reflectionMode:'adaptive'})).result.structuredContent.mode, 'deterministic');
});

test('adaptive SDK and replay use identical scoped evidence, prompt and rendered notes within both budgets', async () => {
    const requests = [];
    async function extract({messages,schema,maxTokens}) {
        requests.push({messages,schema,maxTokens});
        return {text:JSON.stringify({inferences:[{statement:'Six plus four makes ten oranges.',sourceIds:['a','b']}]}),
            usage:{calls:1,inputTokens:80,outputTokens:18},finishReason:'stop'};
    }
    const engine = new MemoryEngine({clock:()=>sunday,reflector:{modelKey:'mock',extract},
        reranker:({candidates}) => candidates.map(c => ({id:c.id,score:0.95}))});
    await engine.ingest([{id:'a',sessionId:'one',text:'I bought six oranges.'},{id:'b',sessionId:'two',text:'I bought four oranges.'}]);
    const query = 'How many oranges did I buy?', opts = {asOf:sunday,knownAt:sunday,budgetTokens:500,semantic:false,graph:false};
    const base = await engine.recall(query,{...opts,retrievalStage:'S3-A'});
    const ordinary = await engine.recall(query,{...opts,retrievalStage:'S3-B',reflectionMode:'deterministic'});
    assert.equal((await engine.reflect(query,opts)).mode,'deterministic');
    assert.equal((await engine.reflect('oranges',{...opts,reflectionMode:'adaptive'})).mode,'deterministic');
    assert.equal(requests.length,0);
    const defaultPack = await engine.recall(query,{...opts,retrievalStage:'S3-B'});
    assert.equal(defaultPack.reflection.mode,assistReader?'assisted':'deterministic');
    const adaptive = await engine.recall(query,{...opts,retrievalStage:'S3-C',reflectionMode:'adaptive'});
    assert.equal(requests.length,1);
    assert.equal(adaptive.reflection.policy,'adaptive');
    assert.ok(adaptive.contextText.startsWith(base.contextText));
    assert.match(adaptive.contextText,/ten oranges\. \[a, b\]/u);
    assert.ok(adaptive.trace.contextTokens <= base.trace.contextTokens+175);
    const bytes = Buffer.byteLength(base.contextText)+2;
    const tight = await engine.recall(query,{...opts,retrievalStage:'S3-C',reflectionMode:'adaptive',budgetBytes:bytes});
    assert.ok(Buffer.byteLength(tight.contextText)<=bytes);
    assert.doesNotMatch(tight.contextText,/ten oranges/u);
    const trial = {evidence:base.l2Evidence, packing:base.trace.packing, reflection:ordinary.reflection,
        retrievedContext:base.contextText,context:{layered:ordinary.contextText},gate:{shouldAbstain:true}};
    const row = {dataset:'synthetic',question:query,scopeId:'one',methods:{'S3-B':trial}};
    const cache = new InMemoryAdapter(),local = {metadata:{answer:{digest:'mock'}},extract};
    const usage = await prepareAssisted([row],{local,cache,mode:'dev'});
    assert.equal(usage.eligible,1);
    assert.equal(usage.applied,1);
    assert.equal(usage.outputTokens,18);
    assert.deepEqual(requests.at(-1),requests[0]);
    assert.equal(row.methods.Assisted.context.layered,adaptive.contextText);
    assert.equal((await prepareAssisted([row],{local,cache,mode:'dev'})).cacheHits,1);
});
