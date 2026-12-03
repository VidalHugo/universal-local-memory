import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import 'fake-indexeddb/auto';
import {ConsolidationPipeline, createOpenAIExtractor, IndexedDBAdapter, InMemoryAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {resolveAnchor} from '../src/core/anchors.mjs';
import {createMcpHandler} from '../src/mcp/server.mjs';

const stamp = date => Date.parse(date);
const json = ({units = [], observation = null, triples = [], aliases = []} = {}, usage = {}) => ({
    text: JSON.stringify({units, observation, triples, aliases}), finishReason: 'stop',
    usage: {inputTokens: 5, outputTokens: 3, ...usage}
});
const turns = messages => JSON.parse(messages[1].content).turns;
const item = (kind, text, refs, when) => ({kind, text, refs, ...(when && {when})});
const edge = (subject, predicate, value, unit = 0, mode = 'one') => ({unit, subject, predicate, value, mode});
const newEvent = (id, date, text, extras = {}) => ({id, occurredAt: date, sessionId: id, speaker: 'Rivka', text, ...extras});
const adapters = [
    ['memory', async () => new InMemoryAdapter()],
    ['SQLite', async () => new SQLiteAdapter()],
    ['IndexedDB', async () => IndexedDBAdapter.open('stage1-' + crypto.randomUUID())]
];

test('calendar anchors use UTC day, week, month and year boundaries', () => {
    const base = stamp('2023-05-08T19:46:00Z');
    for (const [phrase, from, to] of [
        ['yesterday', '2023-05-07', '2023-05-07'], ['last Friday', '2023-05-05', '2023-05-05'],
        ['two months ago', '2023-03-01', '2023-03-31'], ['4 years ago', '2019-01-01', '2019-12-31'],
        ['上周', '2023-05-01', '2023-05-07'], ['下星期天', '2023-05-21', '2023-05-21'],
        ['兩天前', '2023-05-06', '2023-05-06'], ['后天', '2023-05-10', '2023-05-10'],
        ['2024年2月29日', '2024-02-29', '2024-02-29']
    ]) assert.deepEqual(resolveAnchor(phrase, base), {from: stamp(from), to: stamp(to) + 86_399_999});
    assert.equal(resolveAnchor('2023-02-29', base), undefined);
});

for (const [name, open] of adapters) test(`${name} keeps bitemporal graph, aliases, branches, ACL and snapshots consistent`, async t => {
    const storage = await open(), imported = await open();
    t.after(async () => { await storage.close?.(); await imported.close?.(); });
    let clock = stamp('2024-03-03');
    const pipeline = new ConsolidationPipeline({modelKey: 'test-graph', packSessions: false, extract: async ({messages}) => {
        const [[id, , , , text]] = turns(messages);
        if (text.includes('Tamarind')) return json({units: [item('fact', 'Rivka lives on Tamarind Road.', [id])],
            triples: [edge('Rivka', 'residence', 'Tamarind Road')],
            aliases: [{name: 'Rivka', aliases: ['R. Shah', 'she'], refs: [id], kind: 'person'}]});
        if (text.includes('Olive')) return json({units: [item('fact', 'R. Shah has lived in Olive Square since 2024-03-12.', [id],
            {source: id, phrase: '2024-03-12'})], triples: [edge('R. Shah', 'residence', 'Olive Square')]});
        return json({units: [item('fact', 'Rivka lives in Private Park.', [id])], triples: [edge('Rivka', 'residence', 'Private Park')]});
    }});
    const memory = new MemoryEngine({storage, clock: () => clock, pipeline, mode: 'full'});
    await memory.ingest(newEvent('old', '2024-03-03', 'Rivka, also called R. Shah, lives on Tamarind Road. Her friend says she likes it.'));
    const first = await memory.consolidate();
    assert.equal(first.usage.calls, 1);
    assert.deepEqual(first.entities.find(row => row.aliases.length).aliases, ['R. Shah']);
    await memory.fork({branch: 'frozen'});
    clock = stamp('2024-04-11');
    await memory.ingest(newEvent('new', '2024-04-11', 'R. Shah has lived in Olive Square since 2024-03-12.'));
    const second = await memory.consolidate();
    assert.equal(second.graphClosures.length, 1);
    const opts = {budget: 16_000, limit: 12};
    const query = 'Where does Rivka live? Tamarind Road or Olive Square residence';
    const current = await memory.recall(query, opts);
    assert.deepEqual(current.relations.map(row => row.objectText), ['Olive Square']);
    assert.ok(current.entities.some(row => row.canonicalName === 'Rivka' && row.aliases.includes('R. Shah')));
    assert.ok(current.l2Evidence.some(row => row.sourceId === 'new'));
    assert.deepEqual(current.provenance[current.relations[0].id], ['new']);
    const then = await memory.recall(query, {...opts, asOf: '2024-03-07'});
    assert.equal(then.relations[0].objectText, 'Tamarind Road');
    assert.equal(then.relations[0].validTo, stamp('2024-03-12'));
    const late = await memory.recall(query, {...opts, asOf: '2024-03-22'});
    assert.equal(late.relations[0].objectText, 'Olive Square');
    assert.ok(late.l2Evidence.some(row => row.sourceId === 'new'));
    const onceKnown = await memory.recall(query, {...opts, asOf: '2024-03-22', knownAt: '2024-03-22'});
    assert.equal(onceKnown.relations[0].objectText, 'Tamarind Road');
    assert.equal(onceKnown.relations[0].validTo, null);
    const history = await memory.recall(query, {...opts, history: true});
    assert.ok(history.historicalStates.some(row => row.type === 'relation' && row.supersededBy === current.relations[0].id));
    assert.ok(history.historicalStates.some(row => row.kind === 'fact' && row.validTo === stamp('2024-03-12')));
    assert.equal((await memory.recall(query, {...opts, branch: 'frozen'})).relations[0].objectText, 'Tamarind Road');
    clock = stamp('2024-06-04');
    await memory.ingest(newEvent('secret', '2024-06-04', 'Rivka lives in Private Park.', {visibility: 'private'}), {principal: 'owner'});
    await memory.consolidate({principal: 'owner'});
    assert.equal((await memory.recall(query + ' Private Park', {...opts, principal: 'owner'})).relations[0].objectText, 'Private Park');
    const publicPack = await memory.recall(query + ' Private Park', opts);
    assert.deepEqual(publicPack.relations.map(row => row.objectText), ['Olive Square']);
    assert.ok(!JSON.stringify(publicPack).includes('Private Park'));
    const scoped = await memory.exportSnapshot();
    assert.ok(!JSON.stringify(scoped).includes('Private Park'));
    const saved = JSON.parse(JSON.stringify(await memory.exportSnapshot({full: true})));
    const clone = new MemoryEngine({storage: imported, clock: () => clock});
    await clone.importSnapshot(saved);
    assert.deepEqual(await clone.exportSnapshot({full: true}), saved);
    assert.equal((await clone.recall(query, {...opts, branch: 'frozen'})).relations[0].objectText, 'Tamarind Road');

    await memory.ingest(newEvent('corrected', '2024-06-04', 'Rivka lives in Private Park now.', {replaces: 'new'}));
    assert.equal((await memory.recall(query, opts)).relations[0].objectText, 'Tamarind Road');
    const dirty = (await memory.exportSnapshot({full: true})).branches.find(row => row.id === 'main').dirty;
    assert.ok(dirty.some(row => row.table === 'relations' && row.sourceId === 'new'));
    assert.ok(dirty.some(row => row.table === 'entities' && row.sourceId === 'new'));
    await memory.consolidate();
    assert.equal((await memory.recall(query + ' Private Park', opts)).relations[0].objectText, 'Private Park');
    await memory.invalidate('corrected');
    assert.equal((await memory.recall(query, opts)).relations[0].objectText, 'Tamarind Road');
});

test('full extraction rejects bad refs, resolves pronouns with cited context, and replays a cached split across scopes', async () => {
    const cache = new InMemoryAdapter();
    let calls = 0;
    const model = async ({messages, schema}) => {
        const input = JSON.parse(messages[1].content);
        assert.ok(schema.properties.units);
        assert.ok(input.sessionDates.every(date => date.endsWith('Z')));
        calls++;
        if (input.turns.length > 1) return {text: '{', finishReason: 'length', usage: {inputTokens: 11, outputTokens: 7}};
        const [[id, , , , text]] = input.turns;
        return text.includes('yesterday') ? json({units: [item('event', 'Rivka saw Ivo at the greenhouse yesterday.', [id],
            {source: id, phrase: 'yesterday', from: '2024-07-07'}), item('fact', 'invented ID', [id, 999])],
        observation: {text: 'Rivka saw Ivo at the greenhouse yesterday.', refs: [id]}}) : json();
    };
    const pipeline = new ConsolidationPipeline({cache, modelKey: 'truncation/7B', extract: model});
    const engine = new MemoryEngine({pipeline, mode: 'full', clock: () => stamp('2024-07-10')});
    const events = [newEvent('setup', '2024-07-07', 'Ivo works at the greenhouse.'),
        newEvent('speech', '2024-07-07', 'I saw him there yesterday.')];
    await engine.ingest(events);
    const first = await engine.consolidate({level: 'profiles'});
    assert.deepEqual([first.usage.calls, first.usage.truncated, first.usage.inputTokens, first.usage.outputTokens, first.usage.rejected],
        [3, 1, 21, 13, 1]);
    assert.match(first.units[0].content, /^\[2024-07-06\] Rivka saw Ivo/);
    assert.deepEqual(first.units[0].sourceIds, ['speech']);
    assert.deepEqual(first.units[0].eventTime, {from: stamp('2024-07-06'), to: stamp('2024-07-07') - 1});
    assert.match(first.summaries[0].content, /\[2024-07-06\]/);
    const anchored = await engine.recall('greenhouse', {budget: 4000, temporal: {from: '2024-07-06', to: '2024-07-06'}});
    assert.ok(anchored.memoryUnits.some(row => row.eventTime.from === stamp('2024-07-06')));
    assert.deepEqual(anchored.l2Evidence.map(row => row.sourceId), ['speech']);
    assert.equal((await engine.consolidate({level: 'profiles'})).usage.calls, 0);
    await engine.ingest(events.map(row => ({...row, id: row.id + '-copy'})), {namespace: 'another'});
    const replay = await engine.consolidate({namespace: 'another', level: 'profiles'});
    assert.equal(replay.usage.cacheHits, 1);
    assert.deepEqual(replay.units[0].sourceIds, ['speech-copy']);
    assert.equal(calls, 3);
    await engine.ingest(events.map(row => ({...row, occurredAt: '2024-07-08'})), {namespace: 'shifted'});
    assert.equal((await engine.consolidate({namespace: 'shifted', level: 'profiles'})).usage.calls, 3);
});

test('maximum windows pauses and resumes and no stale in-flight batch can publish', async () => {
    let release, started, pause = true;
    const entered = new Promise(resolve => { started = resolve; });
    const pipeline = new ConsolidationPipeline({modelKey: 'pause', packSessions: false, extract: async ({messages}) => {
        const [[id, , , , text]] = turns(messages);
        if (pause) { started(); await new Promise(resolve => { release = resolve; }); }
        return json({units: [item('fact', text, [id])]});
    }});
    const engine = new MemoryEngine({pipeline, mode: 'full'});
    await engine.ingest({id: 'stale', text: 'Stale claim', sessionId: 's1'});
    const pending = engine.consolidate({maxWindows: 1});
    await entered;
    await engine.invalidate('stale');
    pause = false;
    release();
    const first = await pending;
    assert.equal(first.usage.skippedWindows, 1);
    assert.equal(first.units.length, 0);
    assert.ok((await engine.recall('Stale claim')).shouldAbstain);
    await engine.ingest([{id: '1', text: 'New fact', sessionId: 's2'}, {id: '2', text: 'Other fact', sessionId: 's3'}]);
    assert.equal((await engine.consolidate({maxWindows: 1})).pendingWindows, 1);
    assert.equal((await engine.consolidate()).units.length, 1);
    assert.equal((await engine.consolidate()).usage.calls, 0);
});

test('an independent SQLite extraction cache survives closing and restores local provenance', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'memory-extraction-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const path = join(directory, 'cache.sqlite');
    const date = stamp('2025-04-01');
    const first = new SQLiteAdapter(path);
    const pipeline = new ConsolidationPipeline({cache: first, modelKey: 'reopen', extract: async ({maxTokens}) => {
        if (maxTokens === 768) return {text: 'incomplete', finishReason: 'length', usage: {inputTokens: 4, outputTokens: 7}};
        return json({units: [item('relationship', 'Rivka knows Elena.', [1])]});
    }});
    const memory = new MemoryEngine({pipeline, clock: () => date, mode: 'full'});
    await memory.ingest({id: 'a', text: 'I know Elena.', speaker: 'Rivka'});
    const result = await memory.consolidate();
    assert.deepEqual([result.usage.calls, result.usage.inputTokens, result.usage.outputTokens], [2, 9, 10]);
    await first.close();
    const reopened = new SQLiteAdapter(path);
    try {
        const pipeline = new ConsolidationPipeline({cache: reopened, modelKey: 'reopen', extract: () => { throw new Error('cache miss'); }});
        const clone = new MemoryEngine({pipeline, clock: () => date, mode: 'full'});
        await clone.ingest({id: 'b', text: ' I  know Elena. ', speaker: 'Rivka'});
        const saved = await clone.consolidate();
        assert.equal(saved.usage.cacheHits, 1);
        assert.deepEqual(saved.units[0].sourceIds, ['b']);
    } finally { await reopened.close(); }
});

test('a failed window preserves other committed windows and concurrent identical work coalesces', async () => {
    const storage = new InMemoryAdapter();
    let calls = 0, reject = true, release, notified;
    const start = new Promise(resolve => { notified = resolve; });
    const pipeline = new ConsolidationPipeline({cache: storage, modelKey: 'coalescing', packSessions: false, extract: async ({messages}) => {
        calls++;
        const [[id, , , , text]] = turns(messages);
        if (text === 'Shared subject') {
            notified();
            await new Promise(resolve => { release = resolve; });
        }
        if (text === 'Flaky subject' && reject) throw new Error('temporarily unavailable');
        return json({units: [item('fact', text, [id])]});
    }});
    const clock = () => stamp('2025-03-01');
    const one = new MemoryEngine({mode: 'full', clock, pipeline});
    const two = new MemoryEngine({mode: 'full', clock, pipeline});
    await one.ingest([{id: 'ok', sessionId: 's1', text: 'Shared subject'}, {id: 'bad', sessionId: 's2', text: 'Flaky subject'}]);
    await two.ingest({id: 'copy', sessionId: 'other', text: 'Shared subject'});
    const failed = assert.rejects(one.consolidate(), /Consolidation window failed/);
    await start;
    const coalesced = two.consolidate();
    await new Promise(resolve => setImmediate(resolve));
    release();
    assert.ok((await coalesced).usage.coalesced || calls === 2);
    await failed;
    assert.equal((await one.recall('Shared subject')).memoryUnits[0].sourceIds[0], 'ok');
    reject = false;
    const resumed = await one.consolidate();
    assert.deepEqual(resumed.units.map(row => row.sourceIds[0]), ['bad']);
});

test('out-of-order valid times insert a state in the chain without changing earlier knowledge', async () => {
    let clock = stamp('2024-04-01');
    const engine = new MemoryEngine({clock: () => clock});
    async function observe(id, objectText, start) {
        await engine.ingest({id, text: 'Lea employment ' + objectText});
        await engine.consolidate({entities: [{id: 'node-' + id, canonicalName: 'Lea', sourceIds: [id]}],
            relations: [{id: 'job-' + id, subjectId: 'node-' + id, predicate: 'employment', cardinality: 'one',
                objectText, validFrom: start, sourceIds: [id]}]});
    }
    await observe('a', 'Chisel', '2024-03-01');
    clock = stamp('2024-05-01');
    await observe('c', 'Vellum', '2024-05-01');
    clock = stamp('2024-06-01');
    await observe('b', 'Coral', '2024-04-10');
    const opts = {budget: 9000, limit: 10};
    const before = await engine.recall('Lea employment', {...opts, asOf: '2024-04-20', knownAt: '2024-05-15'});
    const after = await engine.recall('Lea employment', {...opts, asOf: '2024-04-20'});
    assert.equal(before.relations[0].objectText, 'Chisel');
    assert.equal(before.relations[0].validTo, stamp('2024-05-01'));
    assert.equal(after.relations[0].objectText, 'Coral');
    const chain = await engine.recall('Lea employment', {...opts, history: true});
    assert.ok(chain.historicalStates.some(row => row.id === 'job-a' && row.supersededBy === 'job-b'));
    assert.ok(chain.historicalStates.some(row => row.id === 'job-b' && row.supersededBy === 'job-c'));
    assert.equal(chain.relations[0].id, 'job-c');
    const searchedByLatestValue = await engine.recall('Vellum', {...opts, history: true});
    assert.deepEqual(new Set(searchedByLatestValue.historicalStates.map(row => row.id)), new Set(['job-a', 'job-b']));
    assert.ok(searchedByLatestValue.l2Evidence.some(row => row.sourceId === 'a'));
});

test('two completed occurrences coexist even when extraction marks a generic event slot exclusive', async () => {
    let clock = stamp('2025-05-01');
    const pipeline = new ConsolidationPipeline({packSessions: false, modelKey: 'occurrences', extract: async ({messages}) => {
        const [[id, , who, , text]] = turns(messages);
        return json({units: [item('event', `${who} attended ${text}.`, [id])], triples: [edge(who, 'event', text)]});
    }});
    const memory = new MemoryEngine({pipeline, mode: 'full', clock: () => clock});
    await memory.ingest(newEvent('first', clock, 'an observatory tour'));
    await memory.consolidate();
    clock += 86_400_000;
    await memory.ingest(newEvent('second', clock, 'a weaving workshop'));
    assert.equal((await memory.consolidate()).graphClosures.length, 0);
    const state = await memory.recall('Rivka event observatory workshop', {budget: 6000, limit: 10});
    assert.deepEqual(new Set(state.relations.map(row => row.objectText)), new Set(['an observatory tour', 'a weaving workshop']));
    assert.ok(state.memoryUnits.some(row => row.sourceIds[0] === 'first'));
});

test('an unsupported triple cannot close a sourced atom', async () => {
    let clock = stamp('2025-07-01');
    const pipeline = new ConsolidationPipeline({packSessions: false, modelKey: 'grounded-triples', extract: async ({messages}) => {
        const [[id, , who, , text]] = turns(messages);
        return text.includes('concert') ? json({units: [item('event', 'Rivka attended the concert.', [id])],
            triples: [edge(who, 'residence', 'Marble Quay')]}) : json({units: [item('fact', 'Rivka lives in Bayfield.', [id])],
            triples: [edge(who, 'residence', 'Bayfield')]});
    }});
    const memory = new MemoryEngine({pipeline, mode: 'full', clock: () => clock});
    await memory.ingest(newEvent('concert', clock, 'I attended the concert.'));
    const first = await memory.consolidate();
    assert.equal(first.relations.length, 0);
    assert.equal(first.usage.rejected, 1);
    clock += 86_400_000;
    await memory.ingest(newEvent('home', clock, 'I live in Bayfield.'));
    assert.equal((await memory.consolidate()).graphClosures.length, 0);
    const pack = await memory.recall('Rivka concert', {budget: 4000, limit: 8});
    assert.ok(pack.memoryUnits.some(row => row.sourceIds.includes('concert')));
});

test('scheduled values in ISO and conversational date-and-time forms ground to the same evidence', async () => {
    let clock = stamp('2025-04-01');
    const pipeline = new ConsolidationPipeline({packSessions: false, modelKey: 'schedule-forms', extract: async ({messages}) => {
        const [[id, , , , text]] = turns(messages);
        const [date, when] = text.match(/\d{4}-\d\d-\d\d|\d\d:\d\d/gu);
        return json({units: [item('event', 'Rivka has a reservation on ' + date + ' at ' + when, [id], {source: id, phrase: date})],
            triples: [edge('Rivka', 'schedule:reservation', date + 'T' + when + ':00')]});
    }});
    const memory = new MemoryEngine({pipeline, mode: 'full', clock: () => clock});
    await memory.ingest(newEvent('one', clock, 'My reservation is on 2025-06-01 at 09:15.'));
    assert.equal((await memory.consolidate()).relations[0].validFrom, clock);
    clock = stamp('2025-05-01');
    await memory.ingest(newEvent('two', clock, 'My confirmed reservation is on 2025-06-01 at 13:10.'));
    assert.equal((await memory.consolidate()).graphClosures.length, 1);
    const pack = await memory.recall('Rivka reservation', {budget: 6000, limit: 10});
    assert.equal(pack.relations[0].objectText, '2025-06-01T13:10:00');
});

test('a private alias can align public states only in the authorized graph', async () => {
    let clock = stamp('2024-04-01');
    const memory = new MemoryEngine({clock: () => clock});
    async function observe(id, name, value) {
        await memory.ingest({id, text: name + ' research office ' + value});
        return memory.consolidate({entities: [{id: 'entity-' + id, canonicalName: name, sourceIds: [id]}],
            relations: [{id: 'office-' + id, subjectId: 'entity-' + id, predicate: 'office', objectText: value,
                cardinality: 'one', sourceIds: [id]}]});
    }
    await observe('a', 'Lilac', 'Harbor');
    clock = stamp('2024-05-01');
    await observe('b', 'Cobalt', 'Meadow');
    await memory.ingest({id: 'alias', text: 'Lilac and Cobalt are the same colleague', visibility: 'private'}, {principal: 'owner'});
    await memory.consolidate({principal: 'owner', entities: [{canonicalName: 'Lilac', aliases: ['Cobalt'], sourceIds: ['alias']}]});
    const query = 'Lilac Cobalt research office';
    const scope = {budget: 10_000, limit: 10};
    const publicPack = await memory.recall(query, scope);
    assert.deepEqual(new Set(publicPack.relations.map(row => row.objectText)), new Set(['Harbor', 'Meadow']));
    assert.deepEqual((await memory.exportSnapshot()).branches[0].graphClosures, []);
    const own = await memory.recall(query, {...scope, principal: 'owner', history: true});
    assert.deepEqual(own.relations.map(row => row.objectText), ['Meadow']);
    assert.ok(own.historicalStates.some(row => row.id === 'office-a' && row.supersededBy === 'office-b'));
});

test('the extractor records billed context-limit attempts and falls back to JSON mode on request', async () => {
    const body = [], transport = createOpenAIExtractor({model: 'mock-7b', structured: false, apiKey: 'mock-token',
        fetcher: async (_, {body: raw, headers}) => {
            assert.equal(headers.Authorization, 'Bearer mock-token');
            body.push(JSON.parse(raw));
            if (body.length === 1) return Response.json({error: {code: 'context_length_exceeded'},
                usage: {prompt_tokens: 8, completion_tokens: 0}}, {status: 400});
            return Response.json({choices: [{message: {content: json({units: [item('fact', 'An anchor returns', [1])]}).text},
                finish_reason: 'stop'}], usage: {prompt_tokens: 7, completion_tokens: 6}});
        }});
    const memory = new MemoryEngine({mode: 'full', pipeline: new ConsolidationPipeline(transport)});
    await memory.ingest({text: 'Anchor'});
    const {usage} = await memory.consolidate();
    assert.ok(body.every(item => item.response_format.type === 'json_object'));
    assert.deepEqual([usage.calls, usage.failures, usage.inputTokens, usage.outputTokens], [2, 1, 15, 6]);
    assert.throws(() => createOpenAIExtractor({model: 'mock-7b', endpoint: 'http://name:password@host:8080'}), /embedded credentials/);
});

test('augmented Int8 keys share embedding batches and expand to exact source text', async () => {
    const writes = [];
    const pipeline = new ConsolidationPipeline({modelKey: 'dense', extract: async () => json({units: [item('fact', 'Continuity bridge', [1])]})});
    const engine = new MemoryEngine({pipeline, encoder: {id: 'dense-test', query: async () => [0, 1], passages: async texts => {
        writes.push(texts);
        return texts.map(text => text === 'Continuity bridge' ? [0, 1] : [1, 0]);
    }}});
    await engine.ingest({id: 'raw', text: 'a completely different surface form'});
    assert.equal((await engine.consolidate({mode: 'fast'})).units.length, 0);
    await engine.consolidate({mode: 'full', level: 'cells'});
    assert.equal(await engine.indexPending(), 2);
    assert.equal(await engine.indexPending(), 0);
    assert.deepEqual(writes, [['a completely different surface form', 'Continuity bridge']]);
    const recall = await engine.recall('orbital mapping');
    assert.equal(recall.memoryUnits[0].content, 'Continuity bridge');
    assert.equal(recall.l2Evidence[0].text, 'a completely different surface form');
    assert.equal(recall.l2Evidence[0].sourceId, 'raw');
});

test('an existing reader sees augmented deltas with collection reads rather than per-source lookups', async () => {
    const storage = new InMemoryAdapter(), reads = [];
    const readerStorage = {transaction: (mode, work) => storage.transaction(mode, tx => work({...tx,
        get: (table, ...keys) => { reads.push(['get', table]); return tx.get(table, ...keys); },
        list: (table, ...keys) => { reads.push(['list', table]); return tx.list(table, ...keys); }
    }))};
    const encoder = {id: 'incremental', passages: async texts => texts.map(() => [0, 1]), query: async () => [0, 1]};
    const pipeline = new ConsolidationPipeline({packSessions: false, modelKey: 'incremental', extract: async ({messages}) => {
        const [[id, , , , text]] = turns(messages);
        return json({units: [item('fact', 'Consolidated ' + text, [id])]});
    }});
    const writer = new MemoryEngine({storage, pipeline, mode: 'full', encoder});
    const reader = new MemoryEngine({storage: readerStorage, encoder});
    for (const id of ['a', 'b', 'c']) await writer.ingest({id, sessionId: id, text: 'Mineral signal ' + id});
    await writer.consolidate({level: 'cells'});
    await writer.indexPending({batchSize: 16});
    await reader.recall('Mineral signal');
    reads.length = 0;
    await reader.recall('Mineral signal');
    assert.equal(reads.filter(([action]) => action === 'list').length, 0);
    reads.length = 0;
    await writer.ingest({id: 'delta', sessionId: 'other', text: 'Aragonite'});
    await writer.consolidate({level: 'cells'});
    await writer.indexPending({batchSize: 16});
    const result = await reader.recall('Consolidated Aragonite', {budget: 7000, limit: 8});
    assert.ok(result.memoryUnits.some(row => row.sourceIds[0] === 'delta'));
    assert.ok(result.l2Evidence.some(row => row.sourceId === 'delta'));
    assert.equal(reads.filter(([action, table]) => action === 'list' && table === 'events').length, 1);
    assert.equal(reads.filter(([action, table]) => action === 'list' && table === 'vectorLog').length, 2);
    assert.equal(reads.filter(([action, table]) => action === 'get' && ['events', 'vectorLog', 'units'].includes(table)).length, 0);
});

test('Reflector counts new support and refreshes only after the dirty threshold', async () => {
    let clock = stamp('2024-01-01');
    const pipeline = new ConsolidationPipeline({modelKey: 'profiles', packSessions: false, extract: async ({messages}) => {
        const [[id, , , , text]] = turns(messages);
        return json({units: [item('fact', text, [id])], observation: {text, refs: [id]}});
    }});
    const engine = new MemoryEngine({pipeline, clock: () => clock, mode: 'full'});
    const profile = async () => (await engine.recall('Rivka ceramics', {budget: 5000, limit: 12})).l0Profiles[0];
    for (const id of ['a', 'b']) {
        await engine.ingest(newEvent(id, clock, 'Rivka ceramics class ' + id));
        clock += 86_400_000;
    }
    await engine.consolidate({level: 'profiles', dirtyThreshold: 2});
    const baseline = await profile();
    assert.equal(baseline.dirtyCount, 0);
    await engine.ingest(newEvent('c', clock, 'Rivka ceramics class c'));
    await engine.consolidate({level: 'profiles', dirtyThreshold: 2});
    assert.equal((await profile()).id, baseline.id);
    assert.equal((await profile()).dirtyCount, 1);
    clock += 86_400_000;
    await engine.ingest(newEvent('d', clock, 'Rivka ceramics class d'));
    await engine.consolidate({level: 'profiles', dirtyThreshold: 2});
    assert.notEqual((await profile()).id, baseline.id);
    assert.equal((await profile()).dirtyCount, 0);
    await engine.invalidate('d');
    assert.ok(!(await profile()).sourceIds.includes('d'));
});

test('an alias-dependent profile cites the identity evidence and stays on the correct side of a fork', async () => {
    let clock = stamp('2025-01-01');
    const pipeline = new ConsolidationPipeline({packSessions: false, modelKey: 'profile-alias', extract: async ({messages}) => {
        const [[id, , subject, , text]] = turns(messages);
        if (text.includes('alias')) return json({aliases: [{name: 'Tessa Dore', aliases: ['T. Dore'], refs: [id], kind: 'person'}]});
        return json({units: [item('fact', text, [id])], triples: [edge(subject, 'hobby', text, 0, 'many')]});
    }});
    const memory = new MemoryEngine({pipeline, mode: 'full', clock: () => clock});
    await memory.ingest(newEvent('a', clock, 'Tessa Dore teaches ceramics.', {speaker: 'Tessa Dore'}));
    await memory.consolidate();
    clock += 86_400_000;
    await memory.ingest(newEvent('b', clock, 'T. Dore fires ceramics at the co-op.', {speaker: 'T. Dore'}));
    await memory.consolidate();
    await memory.fork({branch: 'pre-alias'});
    clock += 86_400_000;
    await memory.ingest(newEvent('alias', clock, 'T. Dore is an alias for Tessa Dore.', {speaker: 'Tessa Dore'}));
    await memory.consolidate();
    const opts = {budget: 6000, limit: 10};
    const pack = await memory.recall('Tessa Dore ceramics', opts);
    assert.deepEqual(new Set(pack.l0Profiles[0].sourceIds), new Set(['a', 'b', 'alias']));
    assert.equal((await memory.recall('Tessa Dore ceramics', {...opts, branch: 'pre-alias'})).l0Profiles.length, 0);
    await memory.invalidate('alias');
    assert.equal((await memory.recall('Tessa Dore ceramics', opts)).l0Profiles.length, 0);
});

test('MCP full mode invokes configured extraction and returns chronological graph history', async () => {
    const portable = createOpenAIExtractor({endpoint: 'http://127.0.0.1:7777/v1', model: 'mock', revision: 'sha',
        fetcher: async (url, request) => {
            assert.equal(url.pathname, '/v1/chat/completions');
            const body = JSON.parse(request.body);
            assert.equal(body.response_format.type, 'json_schema');
            const [id, , who, , text] = turns(body.messages).find(turn => !turn[5]);
            const value = text.split(' ').at(-1);
            return Response.json({choices: [{message: {content: json({units: [item('fact', text, [id])],
                triples: [edge(who, 'employer', value)]}).text}, finish_reason: 'stop'}], usage: {prompt_tokens: 3, completion_tokens: 2}});
        }});
    let clock = stamp('2025-01-02');
    const engine = new MemoryEngine({clock: () => clock, pipeline: new ConsolidationPipeline(portable)});
    const handle = createMcpHandler(engine);
    await handle({jsonrpc: '2.0', method: 'initialize', id: 0, params: {protocolVersion: '2025-06-18', clientInfo: {name: 'test', version: '1'}, capabilities: {}}});
    await handle({jsonrpc: '2.0', method: 'notifications/initialized'});
    const call = async (name, args) => (await handle({jsonrpc: '2.0', method: 'tools/call', id: 1,
        params: {name: 'memory_' + name, arguments: args}})).result.structuredContent;
    await call('ingest', {text: 'Arlo works at Linford', speaker: 'Arlo'});
    assert.equal((await call('consolidate', {mode: 'full'})).usage.inputTokens, 3);
    clock += 86_400_000;
    await call('ingest', {text: 'Arlo works at Pentley', speaker: 'Arlo'});
    assert.equal((await call('consolidate', {mode: 'full'})).graphClosures.length, 1);
    const result = await call('recall', {query: 'Arlo employer Linford Pentley', history: true, budget: 6000, limit: 10});
    assert.equal(result.relations[0].objectText, 'Pentley');
    assert.ok(result.historicalStates.some(row => row.objectText === 'Linford'));
});
