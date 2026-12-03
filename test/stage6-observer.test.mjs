import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import 'fake-indexeddb/auto';
import {createOpenAIExtractor, InMemoryAdapter, IndexedDBAdapter, MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {countTokens} from '../src/core/tokenizer/count.mjs';
import {cachedObservation} from '../src/core/observer-cache.mjs';

const day = 86_400_000;
const start = Date.UTC(2023, 4, 14, 12);
const setup = (storage, observer, clock = () => start + 20 * day) => new MemoryEngine({storage, observer, clock});
const response = observations => ({text: JSON.stringify({observations}), usage: {inputTokens: 17, outputTokens: 9, cachedInputTokens: 2}});
const extract = ({messages}) => response(JSON.parse(messages[1].content).turns.map((turn, i) => ({text: turn.text, refs: [i + 1]})));
const model = {modelKey: 'local-fixture-v1', extract};
const event = (id, text, other = {}) => ({id, text, sessionId: 'notes', occurredAt: start, ...other});
const all = async (engine, scope = {}) => (await engine.exportSnapshot(scope)).branches[0].summaries.filter(row => row.observation);
const stores = [
    ['memory', () => new InMemoryAdapter()], ['SQLite', () => new SQLiteAdapter()],
    ['IndexedDB', () => IndexedDBAdapter.open('stage6-observe-' + crypto.randomUUID())]
];

for (const [name, open] of stores) test(name + ' observation citations obey both clocks, ACLs, forks, erasure and snapshots', async t => {
    const db = await open(), replica = await open();
    t.after(async () => { await db.close?.(); await replica.close?.(); });
    let now = start;
    const prompts = [];
    const observer = {modelKey: 'ACL', extract({messages}) {
        const turns = JSON.parse(messages[1].content).turns;
        prompts.push(turns.map(row => row.text));
        return response([{text: turns.map(row => row.text).join(' / '), refs: turns.map((_, i) => i + 1)}]);
    }};
    const engine = setup(db, observer, () => now), owner = {principal: 'owner'};
    await engine.ingest(event('p', 'Bought 2 pens yesterday.'));
    await engine.fork({branch: 'before'});
    await engine.ingest(event('s1', 'Private binder costs $36.', {visibility: 'private'}), owner);
    now += day;
    await engine.ingest(event('s2', 'Paid in cash.', {visibility: 'private', occurredAt: now}), owner);
    now += day;
    const result = await engine.consolidate({mode: 'observe', ...owner});
    assert.deepEqual(prompts, [['Bought 2 pens yesterday.'], ['Private binder costs $36.', 'Paid in cash.']]);
    assert.deepEqual(result.summaries.map(row => row.sourceIds), [['p'], ['s1', 's2']]);
    assert.equal(result.summaries[0].content, 'Bought 2 pens yesterday. [yesterday = 2023-05-13]');
    assert.equal(result.summaries[1].observation.sessionId, 'notes');
    assert.equal(result.summaries[1].timeline, start + day);
    assert.deepEqual((await all(engine)).map(row => row.sourceIds), [['p']]);
    assert.deepEqual(await all(engine, {branch: 'before'}), []);
    assert.deepEqual((await all(engine, {...owner, asOf: start})).map(row => row.sourceIds), [['p']]);
    assert.deepEqual(await all(engine, {...owner, knownAt: start + day}), []);
    await engine.fork({branch: 'after'});
    assert.equal((await all(engine, {...owner, branch: 'after'})).length, 2);
    assert.equal((await engine.observeSessions({...owner, branch: 'after'})).usage.calls, 0);
    assert.equal((await engine.diff({...owner, left: 'after', right: 'before', observations: true})).observations.left.length, 2);
    assert.equal((await engine.diff({left: 'after', right: 'before', observations: true})).observations.left.length, 1);
    await engine.invalidate('s2', owner);
    assert.equal((await all(engine, owner)).length, 1);
    assert.equal((await all(engine, {...owner, branch: 'after'})).length, 2);
    const snapshot = JSON.parse(JSON.stringify(await engine.exportSnapshot({full: true})));
    const clone = setup(replica, model, () => now);
    await clone.importSnapshot(snapshot);
    assert.deepEqual(await clone.exportSnapshot({full: true}), snapshot);
    assert.deepEqual(await all(clone, owner), await all(engine, owner));
    assert.deepEqual(await all(clone, {...owner, branch: 'after'}), await all(engine, {...owner, branch: 'after'}));
    assert.ok(!JSON.stringify(await clone.exportSnapshot()).includes('Private binder'));
    assert.equal((await clone.observeSessions({...owner, branch: 'after', observer})).usage.calls, 0);
    const scopedReplica = setup(new InMemoryAdapter(), observer, () => now);
    await scopedReplica.importSnapshot(await clone.exportSnapshot({branch: 'after'}));
    assert.equal((await scopedReplica.observeSessions({branch: 'after'})).usage.calls, 0);
    const child = await clone.observeSessions({...owner, branch: 'before'});
    assert.deepEqual(child.summaries.map(row => row.sourceIds), [['p']]);
});

test('independent SQLite content cache rehydrates dates and source IDs after reopening, appends only new turns', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'stage6-obs-'));
    const path = join(dir, 'cache.sqlite');
    let cache = new SQLiteAdapter(path);
    t.after(async () => { await cache.close(); await rm(dir, {recursive: true, force: true}); });
    const original = setup(new InMemoryAdapter(), {...model, cache});
    await original.ingest(event('a', 'Paid $12 yesterday.'));
    const one = await original.observeSessions();
    assert.deepEqual([one.usage.calls, one.usage.cacheHits, one.usage.inputTokens, one.usage.outputTokens, one.usage.cachedInputTokens],
        [1, 0, 17, 9, 2]);
    await cache.close();
    cache = new SQLiteAdapter(path);
    const copy = setup(new InMemoryAdapter(), {...model, cache});
    await copy.ingest(event('b', 'Paid $12 yesterday.', {occurredAt: start + 7 * day, sessionId: 'copy'}));
    const two = await copy.observeSessions();
    assert.deepEqual([two.usage.calls, two.usage.cacheHits, two.usage.inputTokens, two.usage.outputTokens], [0, 1, 0, 0]);
    assert.deepEqual(two.summaries[0].sourceIds, ['b']);
    assert.match(two.summaries[0].content, /2023-05-20/);
    await original.ingest(event('new', 'New turn from the same session.'));
    const appended = await original.observeSessions({cache});
    assert.deepEqual(appended.summaries.map(row => row.sourceIds), [['new']]);
    assert.equal((await original.observeSessions({promptVersion: 'new version', cache})).usage.calls, 1);
    assert.equal((await copy.observeSessions({observer: {...model, modelKey: 'other', cache}})).usage.calls, 1);
});

test('input windows retain every user character and cap assistant tokens while preserving a numbered recommendation', async () => {
    const prompts = [];
    const engine = setup(new InMemoryAdapter(), {modelKey: 'cut', extract(request) {
        const turns = JSON.parse(request.messages[1].content).turns;
        prompts.push(turns);
        assert.ok(request.messages.reduce((n, message) => n + countTokens(message.content), 0) +
            countTokens(JSON.stringify(request.schema)) + 32 <= 480);
        return extract(request);
    }});
    const user = Array.from({length: 75}, (_, i) => '📍Málaga 北京 😊 '+ i + '\n').join('') + '<|endoftext|>  done';
    const assistant = 'Glad to hear it. '.repeat(160) + '\nI recommend the “Cedar 42” kit for €89.\n' + 'Happy to help. '.repeat(180);
    await engine.ingest([event('u', user), event('a', assistant, {role: 'assistant'}), event('ignored', 'some other session', {sessionId: 'other'})]);
    const result = await engine.observeSessions({maxInputTokens: 480, assistantTokens: 32, sessionId: 'notes', concurrency: 1});
    assert.ok(prompts.length > 1);
    const turns = prompts.flat();
    assert.equal(turns.filter(row => row.role === 'user').map(row => row.text).join(''), user);
    const compressed = turns.find(row => row.role === 'assistant').text;
    assert.match(compressed, /Cedar 42.*€89/);
    assert.ok(countTokens(compressed) <= 32);
    assert.ok(result.usage.retainedTokens * 2 < result.usage.sourceTokens);
});

test('in-flight cache coalesces identical sessions and stale windows cannot publish', async () => {
    const {promise: arrived, resolve: enter} = Promise.withResolvers();
    const {promise: wait, resolve: release} = Promise.withResolvers();
    const engine = setup(new InMemoryAdapter(), {modelKey: 'slow', async extract(req) { enter(); await wait; return extract(req); }});
    await engine.ingest([event('one', 'Same words.'), event('two', 'Same words.', {sessionId: 'other'})]);
    const job = engine.observeSessions();
    await arrived;
    await engine.invalidate('one');
    release();
    const result = await job;
    assert.deepEqual([result.usage.calls, result.usage.cacheHits, result.usage.skippedWindows], [1, 1, 1]);
    assert.deepEqual(result.summaries.map(row => row.sourceIds), [['two']]);
});

test('observer recovers malformed generations with bounded retries and grounded singleton fallbacks', async () => {
    const engine = setup(new InMemoryAdapter(), model);
    await engine.ingest(event('p', 'Only fact'));
    for (const [i, value] of [
        response([{text: 'untrusted', refs: []}]), response([{text: 'untrusted', refs: [1, 2]}]),
        {text: '{}'}, {text: '{', finishReason: 'length'}
    ].entries()) {
        const result = await engine.observeSessions({observer: {modelKey: 'broken-' + i, extract: async () => value}});
        assert.deepEqual([result.usage.calls, result.usage.fallbackWindows], [2, 1]);
        assert.deepEqual(result.summaries.map(row => [row.content, row.observation.fallback]), [['user: Only fact', true]]);
    }
    const fake = {modelKey: 'offline', extract: () => { throw Object.assign(new Error('fixture failure'), {usage: {attempts: 2}}); }};
    await assert.rejects(engine.observeSessions({observer: fake}), error => error.usage.calls === 2 && error.usage.missingUsage === 1);
    assert.equal((await engine.observeSessions({observer: {...model, modelKey: 'broken'}})).usage.calls, 1);
    await assert.rejects(setup(new InMemoryAdapter()).observeSessions(), /extractor/);
    for (const options of [{maxInputTokens: 10}, {assistantTokens: 1}, {concurrency: 0}]) await assert.rejects(engine.observeSessions(options), RangeError);
    await assert.rejects(engine.observeSessions({signal: AbortSignal.abort()}), {name: 'AbortError'});
});

test('retry bisects truncated multi-turn output and renumbers validated citations', async () => {
    const requests = [];
    const observer = {modelKey: 'split', extract(req) {
        const turns = JSON.parse(req.messages[1].content).turns;
        assert.deepEqual(req.schema.properties.observations.items.properties.refs.items.enum, turns.map((_, i) => i + 1));
        requests.push(turns.length);
        if (turns.length === 2) return {text: 'unfinished', finishReason: 'length'};
        if (requests.length === 2) throw Object.assign(new Error('window full'), {truncated: true});
        return extract(req);
    }};
    const engine = setup(new InMemoryAdapter(), observer);
    await engine.ingest([event('one', 'A separate red object.'), event('two', 'A separate blue object.')]);
    const result = await engine.observeSessions();
    assert.deepEqual(requests, [2, 1, 1, 1]);
    assert.deepEqual(result.summaries.map(row => row.sourceIds[0]).sort(), ['one', 'two']);
    assert.equal(result.usage.fallbackWindows, 0);
});

test('separate SQLite connections coalesce concurrent claims and reclaim an expired writer', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'stage6-observer-lease-'));
    const path = join(dir, 'cache.sqlite'), a = new SQLiteAdapter(path), b = new SQLiteAdapter(path);
    t.after(async () => { await a.close(); await b.close(); await rm(dir, {recursive: true, force: true}); });
    let calls = 0;
    const config = {modelKey: 'sqlite-single-flight', async extract(req) {
        calls++; await new Promise(resolve => setTimeout(resolve, 80)); return extract(req);
    }};
    const builders = [a, b].map(cache => setup(new InMemoryAdapter(), {...config, cache}));
    await Promise.all(builders.map((engine, i) => engine.ingest(event('unique' + i, 'Shared content'))));
    const runs = await Promise.all(builders.map(engine => engine.observeSessions()));
    assert.equal(calls, 1);
    assert.equal(runs.reduce((n, row) => n + row.usage.cacheHits, 0), 1);
    await a.transaction('readwrite', async tx => {
        const [{key}] = await tx.list('observerCache', '');
        await tx.delete('observerCache', '', key);
        await tx.put('observerLeases', '', key, {token: 'crashed writer', until: Date.now() - 1});
    });
    const restored = setup(new InMemoryAdapter(), {...config, cache: b});
    await restored.ingest(event('another id', 'Shared content'));
    assert.equal((await restored.observeSessions()).usage.calls, 1);
    assert.deepEqual(await a.transaction('readonly', tx => tx.list('observerLeases', '')), []);
});

test('a running writer renews its lease until inference completes', async t => {
    t.mock.timers.enable({apis: ['setInterval', 'Date'], now: start});
    const storage = new InMemoryAdapter(), arrived = Promise.withResolvers(), finish = Promise.withResolvers();
    const lease = () => storage.transaction('readonly', tx => tx.get('observerLeases', '', 'test'));
    const writing = cachedObservation(storage, 'test', {cacheHits: 0}, undefined, () => { arrived.resolve(); return finish.promise; });
    await arrived.promise;
    const before = await lease();
    t.mock.timers.tick(20_000);
    const after = await lease();
    assert.equal(after.until, before.until + 20_000);
    assert.equal(after.token, before.token);
    finish.resolve([]);
    assert.deepEqual(await writing, []);
    assert.equal(await lease(), undefined);
});

test('snapshot import validates observer progress and rolls back a corrupt record', async () => {
    const source = setup(new InMemoryAdapter(), model);
    await source.ingest(event('p', 'Paid $42.'));
    await source.observeSessions();
    const saved = await source.exportSnapshot({full: true});
    const dest = setup(new InMemoryAdapter(), model);
    for (const update of [{configuration: 'bad'}, {parts: [['missing', 0]]}, {version: 999}]) {
        const snapshot = structuredClone(saved);
        Object.assign(snapshot.branches[0].observerProgress[0], update);
        await assert.rejects(dest.importSnapshot(snapshot), /observer progress/);
    }
    await dest.importSnapshot(saved);
    assert.equal((await dest.observeSessions()).usage.calls, 0);
});

test('OpenAI-compatible observer retries throttling, server errors and empty content with billed token accounting', async () => {
    let calls = 0;
    const transport = createOpenAIExtractor({model: 'gpt-5-mini-2025-08-07', retries: 3, retryDelayMs: 0, fetcher: async (_, options) => {
        calls++;
        const payload = JSON.parse(options.body);
        assert.equal(payload.max_completion_tokens, 1200);
        assert.ok(!Object.hasOwn(payload, 'temperature'));
        if (calls === 1) return new Response('', {status: 503});
        if (calls === 2) return Response.json({error: {}}, {status: 429});
        return Response.json({choices: [{message: {content: calls === 3 ? '' : response([{text: 'Paid 7.', refs: [1]}]).text}}],
            usage: {prompt_tokens: 22, completion_tokens: 3, prompt_tokens_details: {cached_tokens: 5}}});
    }});
    const engine = setup(new InMemoryAdapter(), transport);
    await engine.ingest(event('p', 'Paid 7.'));
    const {usage} = await engine.observeSessions();
    assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens, usage.cachedInputTokens], [4, 44, 6, 10]);
    assert.throws(() => createOpenAIExtractor({model: 'local', retries: -1}), /retry options/);
    let broken = 0;
    const disconnected = createOpenAIExtractor({model: 'local', retryDelayMs: 0, fetcher: async () => {
        if (broken++) throw new Error('connection closed');
        return Response.json({usage: {prompt_tokens: 6}}, {status: 502});
    }});
    await assert.rejects(engine.observeSessions({observer: disconnected}), error =>
        error.usage.calls === 2 && error.usage.inputTokens === 6 && /connection closed/u.test(error.message));
});
