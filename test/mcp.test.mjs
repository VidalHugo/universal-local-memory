import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {createMcpHandler} from '../src/mcp/server.mjs';

const request = (id, method, params) => ({jsonrpc: '2.0', id, method, params});
const call = (id, name, args) => request(id, 'tools/call', {name: 'memory_' + name, arguments: args});

test('MCP speaks stdio JSON-RPC, persists writes and cannot override its namespace or principal', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'universal-mcp-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const database = join(directory, 'memory.sqlite');
    const storage = new SQLiteAdapter(database);
    const engine = new MemoryEngine({storage});
    await engine.ingest({namespace: 'account', id: 'private', text: 'hidden', visibility: {readers: ['owner']}});
    await engine.ingest({namespace: 'other', id: 'outside', text: 'hidden'});
    await storage.close();
    const messages = [
        request(0, 'tools/list'),
        request(1, 'initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'test', version: '1'}}),
        request(undefined, 'notifications/initialized'),
        request(2, 'tools/list'),
        call(3, 'ingest', {id: 'a', text: 'Rain starts on Monday'}),
        call(4, 'recall', {query: 'rain'}),
        call(5, 'expand', {sourceIds: ['a', 'private', 'outside']}),
        call(6, 'expand', {sourceIds: ['private'], principal: 'owner'}),
        call(7, 'expand', {sourceIds: ['outside'], namespace: 'other'}),
        call(8, 'consolidate', {summaries: [{id: 'profile', level: 0, topic: 'rain', content: 'Rain forecast', sourceIds: ['a']}]}),
        call(9, 'branch', {action: 'fork', branch: 'side', atSeq: 2}),
        call(10, 'ingest', {id: 's', branch: 'side', text: 'Wind tomorrow'}),
        call(11, 'branch', {action: 'diff', right: 'side'}),
        call(12, 'ingest', {id: 'bad', text: 'x', replaces: 'private'})
    ];
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/mcp/server.mjs', import.meta.url))], {
        env: {...process.env, MEMORY_DB: database, MEMORY_NAMESPACE: 'account', MEMORY_PRINCIPAL: 'guest', MEMORY_BRANCH: 'main'}
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let out = '', err = '';
    child.stdout.on('data', text => { out += text; });
    child.stderr.on('data', text => { err += text; });
    const exited = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
    });
    child.stdin.end('not json\n' + messages.map(message => JSON.stringify(message)).join('\n') + '\n');
    assert.equal(await exited, 0, err);
    const responses = new Map(out.trim().split('\n').map(line => {
        const message = JSON.parse(line);
        return [message.id, message];
    }));
    assert.equal(responses.size, 14);
    assert.equal(responses.get(null).error.code, -32700);
    assert.equal(responses.get(0).error.code, -32002);
    assert.equal(responses.get(1).result.protocolVersion, '2025-11-25');
    assert.deepEqual(responses.get(2).result.tools.map(row => row.name),
        ['memory_ingest', 'memory_recall', 'memory_reflect', 'memory_expand', 'memory_consolidate', 'memory_branch', 'memory_feedback']);
    assert.equal(responses.get(3).result.structuredContent.event.seq, 2);
    assert.equal(responses.get(4).result.structuredContent.l2Evidence[0].sourceId, 'a');
    assert.deepEqual(responses.get(5).result.structuredContent.events.map(row => row.id), ['a']);
    assert.equal(responses.get(6).error.code, -32602);
    assert.equal(responses.get(7).error.code, -32602);
    assert.equal(responses.get(8).result.structuredContent.summaries[0].id, 'profile');
    assert.equal(responses.get(9).result.structuredContent.forkSeq, 2);
    assert.equal(responses.get(10).result.structuredContent.event.branch, 'side');
    assert.deepEqual(responses.get(11).result.structuredContent.commonSourceIds, ['a']);
    assert.deepEqual(responses.get(11).result.structuredContent.right.map(row => row.id), ['s']);
    assert.equal(responses.get(12).result.isError, true);
    const reopened = new SQLiteAdapter(database);
    try {
        assert.equal((await new MemoryEngine({storage: reopened}).expand(['s'], {namespace: 'account', branch: 'side'}))[0].text,
            'Wind tomorrow');
    } finally { await reopened.close(); }
});

test('MCP forwards Stage 2 budgets and neighbor choices and enforces host identity on the wire', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'stage2-mcp-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const script = fileURLToPath(new URL('../src/mcp/server.mjs', import.meta.url));
    const opts = {query: 'heliostat', preset: 'compact', limit: 1, hop2: false, expandNeighbors: 1};
    function session(principal, messages) {
        const handshake = [request(0, 'initialize', {protocolVersion: '2025-11-25', capabilities: {},
            clientInfo: {name: 'recall-contract', version: '1'}}), request(undefined, 'notifications/initialized')];
        const child = spawnSync(process.execPath, [script], {windowsHide: true, encoding: 'utf8', timeout: 10_000,
            env: {...process.env, MEMORY_DB: join(directory, 'mcp.sqlite'), MEMORY_NAMESPACE: 'board', MEMORY_BRANCH: 'main',
                MEMORY_PRINCIPAL: principal, MEMORY_PLANNER_MODEL: '', MEMORY_RERANK_URL: '', MEMORY_CONSOLIDATION_MODEL: ''},
            input: [...handshake, ...messages].map(row => JSON.stringify(row)).join('\n') + '\n'});
        assert.equal(child.status, 0, child.error?.message ?? child.stderr);
        return new Map(child.stdout.trim().split('\n').map(line => {
            const row = JSON.parse(line);
            return [row.id, row];
        }));
    }
    const turn = (id, text, visibility = 'public') => ({id, text, speaker: '夏青', sessionId: 's', visibility});
    const owner = session('owner', [
        call(1, 'ingest', turn('context', 'The dial points east.')),
        call(2, 'ingest', turn('center', 'I aligned the heliostat.')),
        call(3, 'ingest', turn('sealed', 'PRIVATE-MCP-CANARY', 'private')),
        call(4, 'recall', opts)
    ]);
    const ownerPack = owner.get(4).result.structuredContent;
    assert.ok(ownerPack.contextText.includes('PRIVATE-MCP-CANARY'));
    assert.equal(ownerPack.trace.budgetTokens, 700);

    const guest = session('guest', [request(1, 'tools/list'), call(2, 'recall', {...opts, preset: 'deep', budgetTokens: 62}),
        call(3, 'recall', {...opts, expandNeighbors: 0}), call(4, 'recall', {...opts, principal: 'owner'}),
        call(5, 'recall', {...opts, misspelledBudget: 1}), call(6, 'recall', {...opts, expandNeighbors: 2})]);
    const schema = guest.get(1).result.tools.find(tool => tool.name === 'memory_recall').inputSchema;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.preset.enum, ['compact', 'balanced', 'deep']);
    assert.deepEqual(schema.properties.expandNeighbors.enum, [0, 1]);
    assert.ok(!Object.hasOwn(schema.properties, 'principal'));
    const response = guest.get(2).result, pack = response.structuredContent;
    assert.deepEqual(JSON.parse(response.content[0].text), pack);
    assert.equal(pack.trace.budgetTokens, 62);
    assert.equal(pack.trace.contextTokens, countTokens(pack.contextText));
    assert.ok(pack.trace.contextTokens <= 62);
    assert.ok(pack.contextText.includes('I aligned the heliostat.') && pack.contextText.includes('The dial points east.'));
    assert.ok(!JSON.stringify(response).includes('PRIVATE-MCP-CANARY'));
    assert.equal(pack.l2Evidence.find(row => row.sourceId === 'context').neighborOf, 'center');
    const narrow = guest.get(3).result.structuredContent;
    assert.equal(narrow.trace.budgetTokens, 700);
    assert.ok(narrow.l2Evidence.every(row => row.neighborOf === undefined));
    for (const id of [4, 5, 6]) assert.equal(guest.get(id).error.code, -32602);
});

test('MCP validates protocol state, requests and boolean tool arguments', async () => {
    const handle = createMcpHandler(new MemoryEngine());
    const init = request(1, 'initialize', {protocolVersion: '2024-11-05',
        capabilities: {}, clientInfo: {name: 'test', version: '1'}});
    assert.equal((await handle(request({}, 'ping'))).error.code, -32600);
    assert.equal((await handle(request(0, 'initialize', {}))).error.code, -32602);
    assert.equal((await handle(init)).result.protocolVersion, '2024-11-05');
    assert.equal((await handle(init)).error.code, -32602);
    await handle(request(undefined, 'notifications/initialized'));
    assert.deepEqual((await handle(request(2, 'ping'))).result, {});
    assert.equal((await handle(request(3, 'unknown'))).error.code, -32601);
    assert.equal((await handle(call(4, 'recall', {query: 'x', history: 0}))).error.code, -32602);
    const {result} = await handle(call(5, 'recall', {query: 'x', history: false}));
    assert.equal(Object.hasOwn(result, 'structuredContent'), false);
    assert.equal(JSON.parse(result.content[0].text).shouldAbstain, true);
});

test('MCP exits with a startup error when the SQLite directory cannot be created', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'universal-mcp-error-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const file = join(directory, 'not-a-directory');
    await writeFile(file, 'This path is already a file.');
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/mcp/server.mjs', import.meta.url))], {
        env: {...process.env, MEMORY_DB: join(file, 'db.sqlite')}, stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const status = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
    });
    assert.equal(status, 1);
    assert.match(stderr, /not-a-directory/);
});
