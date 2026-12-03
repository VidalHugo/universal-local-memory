import assert from 'node:assert/strict';
import test from 'node:test';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, QueryPlanner} from '../src/core/node.mjs';

const date = value => Date.parse(value + 'T00:00:00Z');
const common = {budget: 6000, limit: 4, semantic: false, graph: false, adaptive: false};
const event = (id, text, occurredAt = date('2025-04-25')) => ({id, text, occurredAt, sessionId: id, speaker: 'Ada'});

test('S2-A reproduces S1 evidence, scores and context on an atomic query with no time expansion', async () => {
    const memory = new MemoryEngine({clock: () => date('2025-05-01')});
    await memory.ingest([event('x', 'The prism seal is cracked.'), event('y', 'Prism requires a new gasket.'),
        event('z', 'Bench work has stopped.')]);
    await memory.consolidate({units: [{id: 'repair', kind: 'fact', content: 'The prism needs repair.', sourceIds: ['x']}]});
    const query = 'prism seal';
    const opts = {...common, budgetTokens: 240};
    const old = await memory.recall(query, {...opts, retrievalStage: 'S1'});
    const planned = await memory.recall(query, {...opts, retrievalStage: 'S2-A'});
    assert.ok(old.contextText.includes('The prism seal is cracked.'));
    assert.ok(old.memoryUnits.some(row => row.id === 'repair'));
    assert.equal(old.trace.queryPlan, null);
    assert.equal(planned.trace.queryPlan.expandedQuery, query);
    assert.deepEqual(planned.trace.queryPlan.subQueries, []);
    const {trace: oldTrace, ...oldResult} = old, {trace: newTrace, ...newResult} = planned;
    assert.deepEqual(newResult, oldResult);
    assert.deepEqual(newTrace.plan, oldTrace.plan);
});

test('S2-A jointly recalls evidence unique to each atomic paraphrase and makes zero reranker requests', async () => {
    const subQueries = ['shipping manifest', 'receiving docket'];
    const planner = new QueryPlanner({modelKey: 'fixture-decomposer', extract: async () => ({
        text: JSON.stringify({intent: 'multi_hop', subQueries})})});
    let rerankCalls = 0;
    const memory = new MemoryEngine({planner, clock: () => date('2025-05-01'), reranker: () => { rerankCalls++; return []; }});
    await memory.ingest([event('depart', 'Shipping manifest KX-16.'), event('arrive', 'Receiving docket HK-44.'),
        event('other', 'Fog obscured ridge.')]);
    const question = 'Compare outgoing and incoming paperwork.';
    const old = await memory.recall(question, {...common, retrievalStage: 'S1', rerank: false});
    assert.deepEqual(old.l2Evidence, []);
    const planned = await memory.recall(question, {...common, retrievalStage: 'S2-A'});
    assert.deepEqual(planned.trace.queryPlan.subQueries, subQueries);
    assert.deepEqual(new Set(planned.l2Evidence.map(row => row.sourceId)), new Set(['depart', 'arrive']));
    assert.equal(rerankCalls, 0);
});

test('S1 historical evolution expands active and closed relations to their original source turns', async () => {
    let clock = date('2025-01-11');
    const memory = new MemoryEngine({clock: () => clock});
    async function add(id, place) {
        await memory.ingest(event(id, 'I moved to ' + place + '.', clock));
        await memory.consolidate({entities: [{id: 'ada-' + id, canonicalName: 'Ada', sourceIds: [id]}],
            units: [{id: 'fact-' + id, kind: 'fact', validFrom: clock, content: 'Ada lives in ' + place, entities: ['Ada'],
                generated: true, sourceIds: [id]}],
            relations: [{id: 'address-' + id, subjectId: 'ada-' + id, predicate: 'residence', objectText: place,
                unitId: 'fact-' + id, validFrom: clock, cardinality: 'one', sourceIds: [id]}]});
    }
    await add('old', 'Juniper');
    clock = date('2025-03-10');
    await add('new', 'Copperhill');
    const opts = {...common, retrievalStage: 'S1', history: true, limit: 10};
    const pack = await memory.recall('Copperhill', opts);
    assert.equal(pack.relations.find(row => row.objectText === 'Copperhill').id, 'address-new');
    const previous = pack.historicalStates.find(row => row.type === 'relation' && row.objectText === 'Juniper');
    assert.equal(previous.supersededBy, 'address-new');
    assert.equal(previous.validTo, clock);
    assert.deepEqual(pack.provenance[previous.id], ['old']);
    assert.deepEqual(pack.provenance['address-new'], ['new']);
    assert.deepEqual(pack.provenance['fact-new'], ['new']);
    assert.deepEqual(new Set(pack.l2Evidence.map(row => row.sourceId)), new Set(['old', 'new']));
    assert.ok(pack.l2Evidence.some(row => row.sourceId === 'old' && row.text === 'I moved to Juniper.'));
});

test('S2-A encodes expanded dates and selects mid-interval evidence before unrelated later turns', async () => {
    const calls = [], encoder = {id: 'time-spy', passages: async texts => texts.map(() => [1, 0]),
        query: async text => { calls.push(text); return [0, 1]; }};
    const memory = new MemoryEngine({encoder, clock: () => date('2025-05-01')});
    await memory.ingest([event('interior', 'Road closed near the cove.', date('2025-03-14')),
        event('outside', 'Road closed near the cove.', date('2025-04-14'))]);
    while (await memory.indexPending({batchSize: 20})) { /* Populate the persisted Int8 passage view. */ }
    const query = 'What happened last March?', opts = {limit: 1, graph: false, adaptive: false, retrievalStage: 'S2-A',
        referenceTime: '2025-05-01', budgetTokens: 120};
    const pack = await memory.recall(query, opts);
    assert.equal(pack.trace.semantic, 'int8');
    assert.equal(pack.trace.plan.channels.temporal, 1);
    assert.deepEqual(pack.l2Evidence.map(row => row.sourceId), ['interior']);
    assert.deepEqual(calls, [query + ' [2025-03-01–2025-03-31]']);
    assert.deepEqual(pack.trace.queryPlan.windows, [{from: date('2025-03-01'), to: date('2025-04-01') - 1}]);
});

test('S2-D grows verbatim passages against the complete serialized budget and sorts both context and evidence', async () => {
    const memory = new MemoryEngine({clock: () => date('2025-05-01')});
    const long = 'Heliotrope lights calibrated. ' + 'They aligned the mirror. '.repeat(80);
    const short = 'Heliotrope will be delivered in a blue case.';
    await memory.ingest([event('later', long, date('2025-04-28')), event('earlier', short, date('2025-04-01'))]);
    const query = 'Heliotrope';
    const opts = {semantic: false, graph: false, hop2: false, expandNeighbors: 0, limit: 2, budgetBytes: 920,
        budgetTokens: 180, temporal: {order: 'asc'}};
    const initial = await memory.recall(query, {...opts, retrievalStage: 'S2-C'});
    const result = await memory.recall(query, {...opts, retrievalStage: 'S2-D'});
    const head = initial.l2Evidence.find(row => row.sourceId === 'later');
    const expanded = result.l2Evidence.find(row => row.sourceId === 'later');
    assert.ok(expanded.text.length > head.text.length);
    assert.equal(expanded.text, long.slice(expanded.start, expanded.end));
    const lines = result.contextText.split('\n').map(JSON.parse);
    assert.deepEqual(lines.map(line => line[0]), ['earlier', 'later']);
    assert.deepEqual(lines.map(line => line[3]), result.l2Evidence.map(row => row.text));
    assert.equal(result.trace.contextBytes, Buffer.byteLength(result.contextText));
    assert.equal(result.trace.contextTokens, countTokens(result.contextText));
    assert.ok(result.trace.contextBytes <= opts.budgetBytes && result.trace.contextTokens <= opts.budgetTokens);
    assert.ok(result.trace.contextBytes > 0.9 * opts.budgetBytes || result.trace.contextTokens > 0.9 * opts.budgetTokens);
});
// The o200k tokenizer charges a different number of tokens when the line
// ending in 'end.' becomes the final line after descending time ordering.
test('final chronological order obeys the exact o200k budget', async () => {
    const {renderContext} = await import('../src/core/context-window.mjs');
    const event = (sourceId, date, text) => ({sourceId, occurredAt: Date.parse(date), speaker: 'u',
        text, start: 0, end: text.length});
    const rows = [event('a', '2024-01-01', 'end.'), event('b', '2024-01-02', 'brown glass')];
    const original = new Map(rows.map(row => [row.sourceId, {...row}]));
    const line = row => JSON.stringify([row.sourceId, new Date(row.occurredAt).toISOString().slice(0,10), row.speaker, row.text]);
    const cap = countTokens(rows.map(line).join('\n'));
    assert.ok(countTokens(rows.toReversed().map(line).join('\n')) > cap);
    const result = renderContext({l2Evidence: rows, memoryUnits: [], procedures: [], relations: [], historicalStates: [],
        l0Profiles: [], l1Episodes: [], entities: [], trace: {}}, {state: {known: original}, primaryIds: ['a','b'],
        neighborIds: [], limits: {tokens: cap, budget: 4096, countTokens}, order: 'desc'});
    assert.ok(result.trace.contextTokens <= cap);
    assert.equal(result.contextText, result.l2Evidence.map(line).join('\n'));
    assert.deepEqual(result.l2Evidence.map(row => row.sourceId), ['b','a']);
    for (const row of result.l2Evidence) assert.equal(row.text, original.get(row.sourceId).text.slice(row.start,row.end));
});
