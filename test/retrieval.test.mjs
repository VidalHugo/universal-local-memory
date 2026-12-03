import assert from 'node:assert/strict';
import test from 'node:test';
import {MemoryEngine, RetrievalIndex, rankEvidence, selectEvidence} from '../src/core/index.mjs';
import {passageSpans} from '../src/core/text.mjs';
import {packVector} from '../src/core/vectors.mjs';
import {temporalPlan} from '../src/core/temporal.mjs';
import {createOllamaEncoder} from '../src/core/node.mjs';

function indexTexts(rows) {
    const index = new RetrievalIndex();
    rows.forEach(([id, text], i) => index.set({id, seq: i + 1, parts: [{text, role: 'user'}]}));
    return index;
}

test('bounded bipartite rounds follow two independent phrase links beyond direct matches', () => {
    const index = indexTexts([['start', 'SEED_RIVER specimen carries zircon emblem.'],
        ['neighbor', 'Blank pages.'], ['middle', 'The zircon emblem is attached to a peplum bead.'],
        ['distractor', 'Pages are torn.'], ['destination', 'Noon delivery: peplum bead, harbor.']]);
    const rank = options => rankEvidence(index.prepare('SEED_RIVER'), {limit: 6, ...options});
    const result = rank({});
    assert.equal(result.plan.rounds, 2);
    assert.ok(selectEvidence(result).some(row => row.passage.id === 'destination' && row.via === 'bridge'));
    assert.ok(!selectEvidence(rank({walk: false})).some(row => row.passage.id === 'destination'));
    const allowed = new Set(['start', 'destination']);
    const scoped = rankEvidence(index.prepare('SEED_RIVER', {allowed}), {limit: 6});
    assert.deepEqual(selectEvidence(scoped).map(row => row.passage.id), ['start']);
});

test('an unrelated query gets no adjacency-only evidence and dense seeds reach the same graph', () => {
    const index = indexTexts([['known', 'Mallow compass'], ['linked', 'Mallow blossom was sent to the archive.'],
        ['other', 'A hollow drawer.']]);
    const view = index.prepare('罗盘');
    assert.deepEqual(selectEvidence(rankEvidence(view)), []);
    const queryVector = packVector([1, 0]);
    const table = new Map([['known', queryVector], ['linked', packVector([0, 1])]]);
    const ranking = rankEvidence(view, {queryVector, vectorFor: row => table.get(row.id)});
    assert.equal(ranking.plan.channels.lexical, 0);
    assert.ok(ranking.plan.channels.dense > 0 && ranking.plan.channels.graph > 0);
    assert.deepEqual(selectEvidence(ranking).slice(0, 2).map(row => row.passage.id), ['known', 'linked']);
});

test('explicit time and session bounds exclude other documents before all channels run', async () => {
    const engine = new MemoryEngine();
    await engine.ingest([{id: 'target', text: 'Red seal', occurredAt: '2024-05-03', sessionId: 'field'},
        {id: 'too-late', text: 'Red seal', occurredAt: '2024-06-02', sessionId: 'field'},
        {id: 'other', text: 'Blue seal', occurredAt: '2024-05-03', sessionId: 'desk'}]);
    const result = await engine.recall('seal', {temporal: {from: '2024-05-01', to: '2024-05-04', sessionId: 'field'}});
    assert.deepEqual(result.l2Evidence.map(row => row.sourceId), ['target']);
    assert.ok(result.trace.plan.channels.temporal > 0);
    assert.deepEqual((await engine.recall('', {temporal: {fromSeq: 2, toSeq: 2}})).l2Evidence.map(row => row.sourceId), ['too-late']);
    assert.equal((await engine.recall('seal', {temporal: false})).trace.plan.channels.temporal, 0);
});

test('reranker can reorder only in-scope passages and failed reranking uses the heuristic', async () => {
    let failure, received;
    const engine = new MemoryEngine({reranker: async ({candidates}) => {
        received = candidates;
        if (failure) throw Error('local model failed');
        return candidates.map(row => ({id: row.id, score: row.sourceId === 'first' ? 10 : 0}))
            .concat([{id: 'forged', score: 100}]);
    }});
    const text = 'Marble check report';
    await engine.ingest([{id: 'first', text}, {id: 'second', text}, {id: 'private', text, visibility: 'private'}]);
    const result = await engine.recall('Marble check', {limit: 1});
    assert.equal(received.some(row => row.sourceId === 'private'), false);
    assert.equal(result.l2Evidence[0].sourceId, 'first');
    assert.equal(result.trace.reranker, 'custom');
    failure = true;
    assert.equal((await engine.recall('Marble check')).trace.reranker, 'fallback');
});

test('sliding windows retain the tail and do not split a surrogate pair', async () => {
    const text = 'x'.repeat(319) + '📚' + 'z '.repeat(200) + 'final copperleaf detail';
    const spans = passageSpans(text);
    assert.ok(spans.length >= 3);
    assert.equal(spans.at(-1).end, text.length);
    assert.ok(spans.every(({start, end}) => !/[\uDC00-\uDFFF]/u.test(text[start] ?? '') &&
        !/[\uD800-\uDBFF]/u.test(text[end - 1] ?? '')));
    const engine = new MemoryEngine();
    await engine.ingest({id: 'long', text});
    const [hit] = (await engine.recall('copperleaf', {budget: 60})).l2Evidence;
    assert.ok(hit.start > 320);
    assert.ok(hit.text.includes('copperleaf'));
    assert.equal(text.slice(hit.start, hit.end), hit.text);
});

test('Ollama adapter uses batch embedding without truncation and distinguishes query encoding', async () => {
    const requests = [];
    const encoder = createOllamaEncoder({fetcher: async (url, init) => {
        const body = JSON.parse(init.body);
        requests.push({url: url.pathname, body});
        return new Response(JSON.stringify({embeddings: body.input.map(() => [1, 0])}));
    }});
    assert.deepEqual(await encoder.passages(['plain text', '短语']), [[1, 0], [1, 0]]);
    assert.deepEqual(await encoder.query('where?'), [1, 0]);
    assert.ok(requests.every(row => row.url === '/api/embed' && row.body.truncate === false));
    assert.match(requests[1].body.input[0], /\nQuery: where\?$/u);
});

test('public retrieval index handles document replacement, deletion, annotations and external scores', () => {
    const index = indexTexts([['changed', 'old label'], ['deleted', 'old marker']]);
    index.delete('deleted');
    index.set({id: 'changed', seq: 3, parts: [{text: 'new label', role: 'user'}], annotation: 'linked label'});
    assert.equal(index.prepare('old').lexical.length, 0);
    assert.equal(index.prepare('linked').lexical[0].passage.id, 'changed');
    const ranked = rankEvidence(index.prepare('unrelated'), {
        semantic: [{source: 'changed', score: 0.8}, {source: 'deleted', score: 1}]
    });
    assert.equal(selectEvidence(ranked)[0].passage.id, 'changed');
});

test('temporal windows honor calendar boundaries and explicit order', async () => {
    const reference = Date.UTC(2024, 4, 8, 13);
    const from = query => temporalPlan(query, {}, reference).windows.map(row => new Date(row.from).toISOString().slice(0, 10));
    assert.deepEqual(from('2024-02-29 and 2024-02-31'), ['2024-02-29']);
    assert.deepEqual(from('in 2024年2月'), ['2024-02-01']);
    assert.deepEqual(from('yesterday'), ['2024-05-07']);
    assert.deepEqual(from('last week'), ['2024-04-29']);
    assert.deepEqual(from('last month'), ['2024-04-01']);
    assert.deepEqual(from('last year'), ['2023-01-01']);
    assert.deepEqual(from('yesterdayish'), []);
    assert.deepEqual(from('昨天'), ['2024-05-07']);

    const engine = new MemoryEngine();
    const events = [
        {id: 'late', text: 'Parcel at north desk', occurredAt: '2024-05-08'},
        {id: 'early', text: 'Parcel at west desk', occurredAt: '2024-05-05'},
        {id: 'middle', text: 'Parcel at east desk', occurredAt: '2024-05-06'}
    ];
    await engine.ingest(events.map(event => ({...event, sessionId: 'parcel-log'})));
    const order = async direction => (await engine.recall('Parcel', {temporal: {order: direction}}))
        .l2Evidence.map(row => row.sourceId);
    assert.deepEqual(await order('asc'), ['early', 'middle', 'late']);
    assert.deepEqual(await order('desc'), ['late', 'middle', 'early']);
    assert.ok((await engine.recall('Parcel')).trace.plan.channels.temporal > 0);
});

test('short sentences are kept whole at passage boundaries', () => {
    const text = 'Parcel one. Parcel two. Parcel three.';
    assert.deepEqual(passageSpans(text, 24).map(({start, end}) => text.slice(start, end)),
        ['Parcel one. Parcel two. ', 'Parcel three.']);
});
