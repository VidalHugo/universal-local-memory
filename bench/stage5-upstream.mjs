import assert from 'node:assert/strict';
import {createRequire, globalPaths} from 'node:module';
import {mkdtemp} from 'node:fs/promises';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {SQLiteAdapter} from '../src/core/node.mjs';
import {loadDataset} from './data.mjs';
import {root, writeJson} from './files.mjs';
import {visibleEvents} from './stage1-warm.mjs';
import {evaluateRetrieval} from './scoring.mjs';
import {connectModels} from './models.mjs';
import {evaluateQA} from './stage3-qa.mjs';
import {protocol, read} from './stage3-protocol.mjs';

const [name, output, work] = process.argv.slice(2);
assert.ok(['Mastra','Mem0'].includes(name) && output && work);
const bases = [name === 'Mastra' ? '.cache/bench-mastra' : '.cache/competitive-mem0',
    ...(name === 'Mem0' ? ['.cache/bench/stage5-mem0-native'] : []),
    'archive/liuchang-0.4/research/comparison', '.', ...globalPaths.map(p => resolve(p, '..')),
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : [])];
const moduleId = name === 'Mastra' ? '@mastra/memory' : 'mem0ai/oss';
const attempts = [], seen = new Set(), pythonProbes = [];
const base = process.env.MEMORY_LLM_URL || 'http://127.0.0.1:11971/v1';
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(base).hostname));
const models = await connectModels({MEMORY_LLM_URL: base, MEMORY_EMBED_URL: base, MEMORY_JUDGE_URL: base});
const locked = await read(join(root, 'bench/results/stage3-locked-holdout.json'));
for (const phase of ['answer','judge','embed']) {
    for (const key of ['digest','ollamaVersion','requestParams']) assert.deepEqual(models.metadata[phase][key], locked.models[phase][key]);
}
const describe = e => ({code: e.code ?? null, message: String(e.message).replaceAll(root, '<repo>/')});
if (name === 'Mem0') {
    // The upstream SDK reads this flag at module initialization.
    process.env.MEM0_TELEMETRY = 'false';
    process.env.MEM0_DIR = join(work,'mem0-config');
    const inventory = await read(join(root, 'bench/results/gpu-probe.json'));
    for (const python of new Set(['python', ...inventory.python.map(p => p.python)])) {
        const probe = spawnSync(python, ['-c', 'import importlib.util,json; print(json.dumps({k: bool(importlib.util.find_spec(k)) for k in ["mem0","qdrant_client"]}))'],
            {encoding: 'utf8', windowsHide: true, timeout: 5000});
        pythonProbes.push({python, status: probe.status, result: probe.stdout?.trim(), error: probe.error?.code ?? (probe.stderr?.trim() || null)});
    }
}
let runtime;
for (const dir of new Set(bases)) {
    const local = createRequire(resolve(root, dir, 'package.json'));
    const attempt = {directory: dir, module: moduleId};
    attempts.push(attempt);
    try {
        const entry = local.resolve(moduleId);
        attempt.entry = relative(root, entry).replaceAll('\\', '/');
        if (seen.has(entry)) { attempt.duplicate = true; continue; }
        seen.add(entry);
        const api = local(moduleId);
        const metadataFile = join(dirname(entry), name === 'Mastra' ? '..' : '../..', 'package.json');
        const version = (await read(metadataFile)).version;
        attempt.version = version;
        if (name === 'Mem0') {
            // Instantiate the actual persistent vector store from the upstream OSS bundle.
            const probe = new api.MemoryVectorStore({dimension: 1024, dbPath: ':memory:'});
            probe.db.close();
            if (dir === '.cache/bench/stage5-mem0-native') attempt.nativeReceipt = await read(join(root,dir,'native-receipt.json'));
        }
        runtime = {api, local, version};
        break;
    } catch (error) { attempt.error = describe(error); }
}
if (!runtime) {
    await writeJson(output, {framework: name, status: 'blocked', attempts, pythonProbes, scores: null});
    process.exit(0);
}

async function openMastra(directory, scope, usage) {
    const {LibSQLStore, LibSQLVector} = runtime.local('@mastra/libsql');
    const {createOpenAICompatible} = runtime.local('@ai-sdk/openai-compatible');
    let phase = 'write';
    const provider = createOpenAICompatible({name: 'ollama', baseURL: base, fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.model, models.metadata.embed.requestedModel);
        if (phase === 'query') body.input = Array.isArray(body.input) ? body.input.map(models.embeddingInput) : models.embeddingInput(body.input);
        const start = performance.now();
        const res = await fetch(url, {...init, body: JSON.stringify(body), signal: AbortSignal.timeout(180000)});
        if (!res.ok) throw new Error('Mastra embedding HTTP ' + res.status);
        const data = await res.clone().json();
        assert.ok(Number.isFinite(data.usage.prompt_tokens));
        usage[phase].calls++;
        usage[phase].tokens += data.usage.prompt_tokens;
        usage[phase].ms += performance.now()-start;
        return res;
    }});
    // libSQL's vector adapter interprets file: paths relative to cwd; file:///C:/ doubles the Windows drive.
    const url = 'file:' + relative(process.cwd(), join(directory, 'mastra.db')).replaceAll('\\', '/');
    const store = new LibSQLStore({id: 'stage5-storage', url});
    const vector = new LibSQLVector({id: 'stage5-vector', url});
    const close = async () => { await vector.close(); await store.close(); };
    try {
        await store.init();
        const memory = new runtime.api.Memory({storage: store, vector, embedder: provider.textEmbeddingModel(models.metadata.embed.requestedModel),
            options: {lastMessages: 0, semanticRecall: {topK: protocol.k, scope: 'thread', messageRange: 0}}});
        const threadId = scope.id, resourceId = 'visible-benchmark-principal';
        await memory.createThread({threadId, resourceId});
        return {close, async write(events) {
            for (let i = 0; i < events.length; i += 24) {
                const messages = events.slice(i, i+24).map(e => ({id: e.id, threadId, resourceId, role: e.role,
                    type: 'text', createdAt: new Date(e.occurredAt), content: {format: 2, parts: [{type: 'text', text: e.text}]}}));
                await memory.saveMessages({messages});
            }
            assert.ok(usage.write.calls > 0, 'Mastra must embed the stored messages');
        }, async recall(question) {
            phase = 'query';
            const {messages} = await memory.recall({threadId, resourceId, perPage: 0, vectorSearchString: question});
            return messages.map(m => ({id: m.id, text: m.content.parts.filter(p => p.type === 'text').map(p => p.text).join('\n')}));
        }};
    } catch (error) { await close(); throw error; }
}

async function openMem0(directory, usage) {
    let phase = 'write';
    // Mem0 bundles its own HTTP client. Meter actual requests at its embedding endpoint.
    const server = createServer(async (req, res) => {
        try {
            assert.ok(req.method==='POST' && req.url==='/v1/embeddings','infer=false must only issue embedding requests');
            const chunks=[];
            for await(const chunk of req) chunks.push(chunk);
            const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
            assert.equal(body.model, models.metadata.embed.requestedModel);
            if (phase==='query') body.input=Array.isArray(body.input)?body.input.map(models.embeddingInput):models.embeddingInput(body.input);
            const start=performance.now();
            const output=await fetch(base.replace(/\/$/,'')+'/embeddings',{method:'POST',headers:{'content-type':'application/json'},
                body:JSON.stringify(body),signal:AbortSignal.timeout(180000)});
            if(!output.ok)throw new Error('Mem0 embedding HTTP '+output.status);
            const data=await output.json();
            assert.ok(Number.isFinite(data.usage.prompt_tokens));
            usage[phase].calls++; usage[phase].tokens+=data.usage.prompt_tokens; usage[phase].ms+=performance.now()-start;
            res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));
        } catch(e) {res.writeHead(502,{'content-type':'application/json'}).end(JSON.stringify({error:e.message}));}
    });
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const url='http://127.0.0.1:'+server.address().port+'/v1';
    const stop = () => new Promise((resolve,reject)=>{server.close(e=>e?reject(e):resolve());server.closeAllConnections();});
    const userId = 'stage5-visible';
    let memory;
    try {
        memory = new runtime.api.Memory({llm: {provider: 'openai', config: {model: models.metadata.answer.requestedModel,
            baseURL: url, apiKey: 'local', temperature: 0}}, embedder: {provider: 'openai', config: {
            model: models.metadata.embed.requestedModel, baseURL: url, apiKey: 'local'}}, disableHistory: true,
            vectorStore: {provider: 'memory', config: {dimension: 1024, dbPath: join(directory, 'mem0.db')}}});
    } catch(e) {await stop();throw e;}
    return {async write(events) {
        for (const e of events) await memory.add([{role: e.role, content: e.text}], {userId, infer: false, metadata: {source: e.id}});
    }, async recall(question) {
        phase = 'query';
        const hit = await memory.search(question, {filters: {user_id: userId}, topK: protocol.k});
        return (hit.results ?? hit).map(r => ({id: r.metadata.source, text: r.memory}));
    }, async close() {try {memory.vectorStore?.db?.close();memory._entityStore?.db?.close();} finally {await stop();}}};
}

const environmentBlock = error => /binding|\.node\b|external service|ECONNREFUSED|ENOTFOUND|DLL|MODULE_NOT_FOUND|SQLITE_CANTOPEN|EACCES|EPERM|ENOENT|not compiled|not supported on|API key is required/i
    .test([error.code,error.message,error.cause?.code,error.cause?.message].join(' '));
const scopes = [], rows = [];
const parent = dirname(output);
const cache = new SQLiteAdapter(join(parent, 'qa.sqlite'));
let phase = 'initialization', currentScope;
try {
    for (const dataset of ['zh-cross-event','zh-paraphrases']) {
        const loaded = await loadDataset(dataset, 'holdout');
        for (const scope of loaded.scopes) {
            currentScope = scope.id;
            const directory = await mkdtemp(join(work, 'corpus-'));
            let client;
            try {
                const usage = {write: {calls: 0, tokens: 0, ms: 0}, query: {calls: 0, tokens: 0, ms: 0}};
                const writeStart = performance.now();
                phase = 'initialization';
                client = name === 'Mastra' ? await openMastra(directory, scope, usage) : await openMem0(directory, usage);
                const events = visibleEvents(scope.events);
                assert.ok(events.every(e => scope.questions.every(q => e.occurredAt <= q.questionTime)));
                const source = new Map(events.map(e => [e.id, e]));
                phase = 'ingest'; await client.write(events);
                const writeMs = performance.now()-writeStart;
                for (const {text: question, ...q} of scope.questions) {
                    phase = 'recall';
                    const before = usage.query.ms, start = performance.now(), found = await client.recall(question);
                    const wallMs = performance.now()-start;
                    phase = 'verify';
                    assert.ok(found.length <= protocol.k);
                    const evidence = found.map(hit => {
                        const e = source.get(hit.id);
                        assert.ok(e && e.text === hit.text, 'Upstream L2 source verification failed');
                        return {sourceId: e.id, sessionId: e.sessionId, speaker: e.speaker, occurredAt: e.occurredAt, text: e.text};
                    });
                    rows.push({...q, question, dataset, scopeId: scope.id, methods: {[name]: evaluateRetrieval(dataset, scope, q,
                        {qa: true, evidence, retrievalMs: wallMs - (usage.query.ms-before), wallMs}, protocol.budgetTokens)}});
                }
                await client.close();
                client = undefined;
                assert.ok(usage.write.calls>0 && usage.query.calls>0,'Expected real metered embedding requests');
                scopes.push({scopeId: scope.id, dataset, events: events.length, writeMs, writeLlmTokens: 0,
                    diskDirectory:basename(directory),embedding: usage});
                console.error(name, scope.id, rows.length);
            } finally { if (client) await client.close(); }
        }
    }
    assert.equal(rows.length, 8);
    phase = 'grade'; await evaluateQA(rows, [name], models, cache);
    await writeJson(output, {framework: name, status: 'measured', version: runtime.version, models: models.metadata,
        configuration: name === 'Mastra' ? 'Memory semanticRecall + LibSQLStore/LibSQLVector, topK=10, messageRange=0, lastMessages=0' :
            'OSS Memory with local persistent vector store, infer=false for verbatim traceability, topK=10',
        attempts, pythonProbes, scopes, rows});
} catch (error) {
    if (!['initialization','ingest','recall'].includes(phase) || !environmentBlock(error)) throw error;
    await writeJson(output, {framework:name, status:'blocked', version:runtime.version, phase, scopeId:currentScope,
        attempts,pythonProbes,error:describe(error),scores:null});
} finally { await cache.close(); }
