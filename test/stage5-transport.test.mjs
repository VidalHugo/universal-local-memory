import assert from 'node:assert/strict';
import {request} from 'node:http';
import test from 'node:test';
import {MemoryEngine} from '../src/core/index.mjs';
import {createMcpHandler} from '../src/mcp/server.mjs';
import {createHttpServer, startHttpServer, closeHttpServer} from '../src/server/http.mjs';

async function environment(t, options, engine = new MemoryEngine()) {
    const sidecar = await startHttpServer(engine, options);
    t.after(() => closeHttpServer(sidecar));
    const base = await sidecar.start();
    const call = (path, value) => fetch(base + path, {
        method: value === undefined ? 'GET' : 'POST',
        headers: {'content-type': 'application/json', ...(options?.apiKey && {authorization: 'Bearer ' + options.apiKey})},
        body: JSON.stringify(value)
    });
    async function read(path, value) {
        const res = await call(path, value), json = await res.json();
        assert.equal(res.status, 200, path + ' ' + JSON.stringify(json));
        return json;
    }
    return {sidecar, base, call, read};
}

test('MCP clients can page through ten tools and the three new tools enforce host ACL and identity', async () => {
    const engine = new MemoryEngine(), host = {namespace: 'n', principal: 'reader'};
    await engine.ingest({id: 'secret', text: 'hidden-data', visibility: 'private'}, {...host, principal: 'owner'});
    await engine.ingest({id: 'outside', text: 'outside-data'});
    const handler = createMcpHandler(engine, host);
    const rpc = (method, params, id = 1) => handler({jsonrpc: '2.0', id, method, params});
    const invoke = (name, args) => rpc('tools/call', {name: 'memory_' + name, arguments: args});
    await rpc('initialize', {clientInfo: {name: 'integration', version: '1'}, protocolVersion: '2025-11-25', capabilities: {}});
    await handler({jsonrpc: '2.0', method: 'notifications/initialized'});
    const first = (await rpc('tools/list')).result;
    const last = (await rpc('tools/list', {cursor: first.nextCursor})).result;
    assert.equal(last.nextCursor, undefined);
    const all = [...first.tools, ...last.tools];
    assert.equal(new Set(all.map(row => row.name)).size, 10);
    assert.equal((await rpc('tools/list', {cursor: 'unknown'})).error.code, -32602);
    for (const {name, inputSchema} of all) {
        assert.equal(inputSchema.additionalProperties, false);
        for (const identity of [{namespace: 'other'}, {principal: 'owner'}]) {
            assert.equal((await rpc('tools/call', {name, arguments: identity})).error.code, -32602);
        }
    }
    for (const [name, args] of [['timeline', {limit: -1}], ['feedback', {memoryIds: ['x']}],
        ['branch', {action: 'fork'}], ['invalidate', {sourceId: ''}], ['stats', null]]) {
        assert.equal((await invoke(name, args)).error.code, -32602);
    }
    await invoke('ingest', {id: 'public', text: 'public-data'});
    assert.equal((await invoke('stats', {})).result.structuredContent.events.active, 1);
    const timeline = (await invoke('timeline', {order: 'asc'})).result.structuredContent;
    assert.deepEqual(timeline.events.map(row => row.id), ['public']);
    for (const [sourceId, expected] of [['outside', false], ['secret', false], ['public', true], ['public', false]]) {
        assert.equal((await invoke('invalidate', {sourceId})).result.structuredContent.invalidated, expected);
    }
    assert.equal((await engine.expand(['secret'], {...host, principal: 'owner'})).length, 1);
    assert.equal((await engine.expand(['outside'])).length, 1);
});

test('HTTP routes share scoped event, branch, feedback and procedural state with the SDK', async t => {
    const engine = new MemoryEngine(), host = {namespace: 'tenant', principal: 'client'};
    await engine.ingest({id: 'secret', text: 'hidden-data', visibility: 'private'}, {...host, principal: 'owner'});
    await engine.ingest({id: 'outside', text: 'other-tenant'});
    const {read, call} = await environment(t, {...host, apiKey: 'test-token'}, engine);
    const source = {id: 'v1', text: 'Dial east', sessionId: 'lab'};
    assert.equal((await read('/v1/ingest', source)).event.namespace, 'tenant');
    assert.deepEqual((await read('/v1/expand', {sourceIds: ['v1', 'secret', 'outside']})).events.map(row => row.id), ['v1']);
    assert.equal((await read('/v1/recall', {query: 'dial'})).l2Evidence[0].sourceId, 'v1');
    assert.ok(JSON.stringify(await read('/v1/reflect', {query: 'dial'})).includes('v1'));
    assert.equal((await read('/v1/consolidate', {units: [{id: 'direction', kind: 'fact', content: 'Dial east',
        sourceIds: ['v1']}]})).units.length, 1);
    assert.equal((await read('/v1/branch/fork', {name: 'alternate'})).id, 'alternate');
    const trajectory = {id: 'observation', task: 'Set the dial', steps: ['Dial east'], outcome: 'success',
        dependsOn: [{kind: 'source', id: 'v1'}]};
    const lesson = await read('/v1/trajectories', {trajectory, consolidate: true});
    assert.equal(lesson.consolidation.distilledCount, 1);
    assert.equal((await read('/v1/trajectories', {...trajectory, consolidate: true})).consolidation.distilledCount, 0);
    const feedback = await read('/v1/feedback', {memoryIds: [lesson.consolidation.units[0].id], success: true});
    assert.deepEqual(feedback.event.visibility, {readers: ['client']});
    assert.equal((await read('/v1/ingest', {id: 'v2', text: 'Dial north', replaces: 'v1', sessionId: 'lab'})).event.replaces, 'v1');
    assert.equal((await read('/v1/procedures/stale')).procedures.length, 1);
    assert.equal((await read('/v1/procedures/repair', {mode: 'fast'})).repairedCount, 1);
    assert.deepEqual((await read('/v1/procedures/stale')).procedures, []);
    const timeline = await read('/v1/timeline?order=desc&limit=1&history=true&sessionId=lab&from=0');
    assert.deepEqual(timeline.events.map(row => row.id), ['v2']);
    assert.equal((await read('/v1/stats?branch=main')).feedbackCount, 1);
    assert.equal((await read('/v1/branch/diff', {right: 'alternate'})).right[0].id, 'v1');
    assert.equal((await read('/v1/invalidate', {sourceId: 'secret'})).invalidated, false);
    assert.equal((await read('/v1/invalidate', {sourceId: 'v1'})).invalidated, true);
    assert.deepEqual((await read('/v1/expand', {sourceIds: ['v2'], history: true})).events, []);
    assert.equal((await read('/v1/expand', {sourceIds: ['v1'], branch: 'alternate'})).events[0].text, 'Dial east');
    assert.equal((await call('/v1/ingest', {text: 'x', namespace: 'other'})).status, 400);
    assert.equal((await call('/v1/trajectories', {trajectory: {...trajectory, principal: 'owner'}})).status, 400);
    assert.equal((await call('/v1/branch/diff', {right: 'missing'})).status, 404);
});

test('HTTP limits declared and streamed bodies, checks auth, validates JSON and masks internal errors', async t => {
    const engine = new MemoryEngine(), key = 'actual-test-key';
    engine.stats = () => { throw new Error('sensitive-storage-path'); };
    const {sidecar, base, call} = await environment(t, {apiKey: key, maxBodyBytes: 90}, engine);
    assert.equal(sidecar.server.address().address, '127.0.0.1');
    assert.deepEqual(await (await fetch(base + '/health')).json(), {ok: true});
    for (const authorization of ['', 'Bearer wrong', 'Basic actual-test-key']) {
        const res = await fetch(base + '/v1/stats', {headers: {authorization}});
        assert.equal(res.status, 401);
        assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    }
    const headers = {authorization: 'Bearer ' + key, 'content-type': 'application/json'};
    const method = await fetch(base + '/v1/ingest', {headers});
    assert.equal(method.status, 405);
    assert.equal(method.headers.get('allow'), 'POST');
    assert.equal((await call('/v1/missing')).status, 404);
    const internal = await call('/v1/stats');
    assert.equal(internal.status, 500);
    assert.deepEqual(await internal.json(), {error: 'Internal server error'});
    for (const path of ['/health?echo=x', '/v1/timeline?limit=2&limit=1', '/v1/timeline?principal=owner',
        '/v1/timeline?history=0', '/v1/timeline?limit=1.1', '/v1/timeline?from=last-week']) {
        assert.equal((await call(path)).status, 400, path);
    }
    for (const body of ['{', '[]', 'null', '{"text":2}', Buffer.from([0xff])]) {
        assert.equal((await fetch(base + '/v1/ingest', {method: 'POST', headers, body})).status, 400);
    }
    assert.equal((await call('/v1/ingest?x=y', {text: 'x'})).status, 400);
    assert.equal((await fetch(base + '/v1/ingest', {method: 'POST', headers: {authorization: headers.authorization},
        body: '{"text":"x"}'})).status, 400);
    assert.equal((await call('/v1/ingest', {text: 'a'.repeat(120)})).status, 413);
    const streamedStatus = await new Promise((resolve, reject) => {
        const req = request(base + '/v1/ingest', {method: 'POST', headers}, res => {
            res.resume(); resolve(res.statusCode);
        });
        req.on('error', reject);
        req.write('a'.repeat(50)); req.end('b'.repeat(50));
    });
    assert.equal(streamedStatus, 413);
    const invalidHost = await new Promise((resolve, reject) => {
        const req = request(base + '/health', {headers: {host: 'untrusted.example'}}, res => {
            res.resume(); resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
    });
    assert.equal(invalidHost, 400);
    await Promise.all([sidecar.close(), sidecar.close()]);
    assert.equal(sidecar.server.listening, false);
    await assert.rejects(sidecar.start(), /closing/);
});

test('HTTP returns the saved trajectory id and retries a failed distillation without duplicating the event', async t => {
    const engine = new MemoryEngine(), distill = engine.consolidateProcedures.bind(engine);
    const {read, call} = await environment(t, {}, engine);
    engine.consolidateProcedures = () => { throw new Error('private provider error'); };
    const trace = {task: 'Set timer', outcome: 'success', consolidate: true};
    const res = await call('/v1/trajectories', trace), failure = await res.json();
    assert.equal(res.status, 500);
    assert.equal(failure.ingested, true);
    assert.equal(failure.error, 'Internal server error');
    engine.consolidateProcedures = distill;
    const retry = await read('/v1/trajectories', {...trace, id: failure.trajectoryId});
    assert.equal(retry.trajectoryId, failure.trajectoryId);
    assert.equal(retry.consolidation.distilledCount, 1);
    assert.equal((await read('/v1/stats')).events.total, 1);
});

test('HTTP lifecycle validates config, cleans up bind failures and closes before start', async t => {
    const engine = new MemoryEngine();
    for (const invalid of [{port: -1}, {host: ''}, {maxBodyBytes: 0}, {apiKey: ''}, {principal: 7}]) {
        assert.throws(() => createHttpServer(engine, invalid));
    }
    const unused = createHttpServer(engine);
    await unused.close();
    const {sidecar} = await environment(t, {});
    const samePort = createHttpServer(engine, {port: sidecar.server.address().port});
    await assert.rejects(samePort.start(), {code: 'EADDRINUSE'});
    await closeHttpServer(sidecar);
    await samePort.start();
    t.after(() => samePort.close());
    assert.equal(samePort.server.listening, true);
});
