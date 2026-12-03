import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import {mkdir, readFile, writeFile, rename} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs, promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {SQLiteAdapter} from '../src/core/node.mjs';
import {datasets, longmemScope} from './data.mjs';
import {root, fileHash, sha256, writeJson} from './files.mjs';
import {connectModels, emptyUsage} from './models.mjs';
import {evaluateQA} from './stage3-qa.mjs';
import {fastScope,fastSources} from './stage5-fast.mjs';
import {protocol, read, results} from './stage3-protocol.mjs';

const execFileAsync = promisify(execFile);
const {values} = parseArgs({options:{reader:{type:'string',default:'gpt-5-mini'},python:{type:'string'},preflight:{type:'boolean'}}});
const snapshots = {'gpt-5-mini':'gpt-5-mini-2025-08-07','gpt-4o-mini':'gpt-4o-mini-2024-07-18','gpt-4o':'gpt-4o-2024-08-06'};
const supported = Object.keys(snapshots);
assert.ok(values.reader === 'all' || supported.includes(values.reader), 'Unsupported public reader');
const readers = values.reader === 'all' ? supported : [values.reader];
const api = 'https://api.openai.com/v1', embedding = 'text-embedding-3-small', judge = 'gpt-4o-2024-08-06';
const revision = '9e0b455f4ef0e2ab8f2e582289761153549043fc';
const official = {'evaluate_qa.py':'ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251',
    'print_qa_metrics.py':'e9283933a0cefb7a0ded7365e436ae3d1be5aac41853325e6155d83bf07607f0'};
const spec = datasets.longmemeval;
assert.equal(await fileHash(join(root,spec.file)),spec.sha256,'Run node bench/download.mjs longmemeval first');
const data = await read(join(root,spec.file));
assert.equal(data.length,500);
assert.equal(new Set(data.map(r=>r.question_id)).size,500);
const source = await fastSources('bench/stage5-public.mjs');
const {['bench/stage5-public.mjs']: _runnerHash, ...retrievalSource} = source;
const retrievalSha256 = sha256(JSON.stringify(retrievalSource));
const config = {track:'Stage 5 hosted Fast',source,sourceSha256:sha256(JSON.stringify(source)),retrievalSha256,protocol,
    datasetSha256:spec.sha256,questions:500,noFutureCutoff:true,embedding,judge,snapshots,officialRevision:revision,officialSha256:official};
if (values.preflight) {
    const scope = longmemScope(data[0], 'public', {noFutureCutoff:true});
    assert.equal(scope.questions[0].id,data[0].question_id);
    console.log(JSON.stringify({offline:true,readers,track:config.track,questions:500,datasetSha256:spec.sha256,
        sourceSha256:config.sourceSha256,snapshots,embedding,judge,officialRevision:revision,firstScopeEvents:scope.events.length},null,2));
    process.exit(0);
}
assert.ok(process.env.OPENAI_API_KEY && values.python,'Set OPENAI_API_KEY and provide the official evaluator Python');
for (const model of new Set([embedding,judge,...readers.map(reader=>snapshots[reader])])) {
    const available=await fetch(api+'/models/'+encodeURIComponent(model),{headers:{Authorization:'Bearer '+process.env.OPENAI_API_KEY},
        signal:AbortSignal.timeout(30000)});
    assert.ok(available.ok,'OpenAI model access check failed for '+model+' (HTTP '+available.status+')');
    await available.body?.cancel();
}
const cache = join(root,'.cache/bench/stage5-public');
const directory = join(cache,'scopes-'+sha256(JSON.stringify({retrievalSha256,protocol,datasetSha256:spec.sha256,noFutureCutoff:true,embedding})));
await mkdir(directory,{recursive:true});
async function optionalRead(path) {
    return read(path).catch(e=>{if(e.code!=='ENOENT') throw e;});
}
async function mapPool(items, concurrency, worker) {
    const output = new Array(items.length);
    let cursor = 0;
    const runners = Array.from({length: Math.min(concurrency, items.length)}, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            output[index] = await worker(items[index], index);
        }
    });
    const settled = await Promise.allSettled(runners);
    const failure = settled.find(item => item.status === 'rejected');
    if (failure) throw failure.reason;
    return output;
}
function semaphore(limit) {
    let active = 0;
    const queue = [];
    return async fn => {
        if (active >= limit) await new Promise(resolve => queue.push(resolve));
        active++;
        try { return await fn(); }
        finally {
            active--;
            queue.shift()?.();
        }
    };
}
async function openConcurrentEmbeddings(models, path, {batchSize = 128, maxChars = 120_000, concurrency = 8} = {}) {
    if (path !== ':memory:') await mkdir(dirname(path), {recursive: true});
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; ' +
        'CREATE TABLE IF NOT EXISTS embeddings (key TEXT PRIMARY KEY, vector BLOB NOT NULL) WITHOUT ROWID');
    const get = db.prepare('SELECT vector FROM embeddings WHERE key=?');
    const put = db.prepare('INSERT OR IGNORE INTO embeddings VALUES (?, ?)');
    const ledger = () => ({...emptyUsage(), items: 0, reusedItems: 0, embeddedItems: 0});
    const usage = {write: ledger(), query: ledger()};
    const id = 'bench/openai/' + sha256(JSON.stringify(models.metadata.embed));
    const inflight = new Map();
    const gate = semaphore(concurrency);
    function loadCached(key) {
        const entry = get.get(key);
        if (!entry) return null;
        const copy = Uint8Array.from(entry.vector);
        return new Float32Array(copy.buffer);
    }
    return {
        id, usage, initialRows: db.prepare('SELECT count(*) AS n FROM embeddings').get().n,
        beginScope() {},
        async vectors(texts, phase) {
            const total = usage[phase];
            const keys = texts.map(sha256);
            const resolved = new Map();
            const waitKeys = new Map();
            const missing = new Map();
            total.items += keys.length;
            keys.forEach((key, index) => {
                if (resolved.has(key) || waitKeys.has(key) || missing.has(key)) return;
                const cached = loadCached(key);
                if (cached) resolved.set(key, cached);
                else if (inflight.has(key)) waitKeys.set(key, inflight.get(key));
                else missing.set(key, texts[index]);
            });
            total.reusedItems += keys.length - missing.size;
            const entries = [...missing];
            const batches = [];
            let current = [], chars = 0;
            for (const entry of entries) {
                const len = entry[1].length;
                if (current.length && (current.length >= batchSize || chars + len > maxChars)) {
                    batches.push(current);
                    current = [];
                    chars = 0;
                }
                current.push(entry);
                chars += len;
            }
            if (current.length) batches.push(current);
            const batchPromises = batches.map(batch => {
                const job = gate(async () => {
                    const vecs = await models.embed(batch.map(([, text]) => text), total);
                    db.exec('BEGIN');
                    try {
                        for (let i = 0; i < batch.length; i++) {
                            const [key] = batch[i], vector = vecs[i];
                            put.run(key, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
                        }
                        db.exec('COMMIT');
                    } catch (error) {
                        db.exec('ROLLBACK');
                        throw error;
                    }
                    total.embeddedItems += batch.length;
                    return new Map(batch.map(([key], i) => [key, vecs[i]]));
                });
                for (const [key] of batch) {
                    const p = job.then(map => map.get(key));
                    inflight.set(key, p);
                    p.finally(() => { if (inflight.get(key) === p) inflight.delete(key); }).catch(() => {});
                    waitKeys.set(key, p);
                }
                return job;
            });
            await Promise.all(batchPromises);
            for (const [key, promise] of waitKeys) resolved.set(key, await promise);
            return keys.map(key => resolved.get(key));
        },
        close() { db.close(); }
    };
}
for (const [file,expected] of Object.entries(official)) {
    const path=join(cache,file);
    if ((await fileHash(path).catch(()=>null)) !== expected) {
        const res=await fetch('https://raw.githubusercontent.com/xiaowu0162/LongMemEval/'+revision+'/src/evaluation/'+file);
        assert.ok(res.ok,'Official evaluator download failed: '+res.status);
        const bytes=Buffer.from(await res.arrayBuffer());
        assert.equal(sha256(bytes),expected,'Official evaluator hash mismatch');
        await writeFile(path,bytes);
    }
}
const refs = join(directory,'references.json');
await writeJson(refs,data.map(({question_id,question_type,question,answer})=>({question_id,question_type,question,answer})));
const jsonl = rows => rows.map(r=>JSON.stringify(r)).join('\n')+'\n';
const py = script => ({cwd:directory,windowsHide:true,timeout:script==='evaluate_qa.py'?20*60_000:60_000,
    env:{...process.env,PYTHONUTF8:'1',OPENAI_BASE_URL:api}});

// Phase 1: Retrieve all 500 scopes once (reusing cached embeddings in parallel across scopes)
const embedModels = await connectModels({MEMORY_LLM_URL:api,MEMORY_LLM_KEY:process.env.OPENAI_API_KEY,MEMORY_LLM_MODEL:snapshots[readers[0]],
    MEMORY_JUDGE_URL:api,MEMORY_JUDGE_MODEL:judge,MEMORY_JUDGE_KEY:process.env.OPENAI_API_KEY,
    MEMORY_EMBED_URL:api,MEMORY_EMBED_MODEL:embedding,MEMORY_EMBED_KEY:process.env.OPENAI_API_KEY});
const vectors = await openConcurrentEmbeddings(embedModels, join(cache, embedding + '.sqlite'), {batchSize: 128, maxChars: 120_000, concurrency: 8});
console.error(new Date().toISOString(), 'phase1-retrieve start, cached embeddings:', vectors.initialRows);
let retrievedDone = 0;
const baseItems = [];
try {
    const loaded = await mapPool(data, 6, async raw => {
        const key = sha256(raw.question_id), path = join(directory, key + '.json');
        let item = await optionalRead(path);
        if (!item) {
            const scope = longmemScope(raw, 'public', {noFutureCutoff: true});
            item = await fastScope('longmemeval', scope, embedModels, vectors, new Set([raw.question_id]), cache);
            await writeJson(path, item);
        }
        if (++retrievedDone % 25 === 0 || retrievedDone === data.length) {
            console.error(new Date().toISOString(), 'retrieve', retrievedDone + '/' + data.length,
                'embedded=' + vectors.usage.write.embeddedItems, 'reused=' + vectors.usage.write.reusedItems);
        }
        return item;
    });
    baseItems.push(...loaded);
} finally { vectors.close(); }

// Phase 2 & 3: Run each reader concurrently (protocol.workers=6) and official judge batches (concurrency=4)
const summaries = [];
for (const reader of readers) {
    console.error(new Date().toISOString(), 'reader start:', reader);
    const baseModels = await connectModels({MEMORY_LLM_URL:api,MEMORY_LLM_KEY:process.env.OPENAI_API_KEY,MEMORY_LLM_MODEL:snapshots[reader],
        MEMORY_JUDGE_URL:api,MEMORY_JUDGE_MODEL:judge,MEMORY_JUDGE_KEY:process.env.OPENAI_API_KEY,
        MEMORY_EMBED_URL:api,MEMORY_EMBED_MODEL:embedding,MEMORY_EMBED_KEY:process.env.OPENAI_API_KEY});
    const models = {...baseModels, async answer(messages, usage) {
        let reply = await baseModels.answer(messages, usage);
        for (let attempt = 1; !reply.text && attempt <= 3; attempt++) {
            const params = {...baseModels.metadata.answer.requestParams};
            if (params.max_completion_tokens) params.max_completion_tokens = Math.max(params.max_completion_tokens, 1024 * attempt);
            const res = await fetch(api + '/chat/completions', {
                method: 'POST',
                headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY},
                body: JSON.stringify({model: snapshots[reader], messages, ...params}),
                signal: AbortSignal.timeout(180_000)
            });
            if (!res.ok) continue;
            const body = await res.json();
            const text = (body.choices?.[0]?.message?.content ?? '').trim();
            if (text) {
                reply = {text, finishReason: body.choices?.[0]?.finish_reason ?? null};
                if (Number.isFinite(body.usage?.prompt_tokens)) usage.inputTokens += body.usage.prompt_tokens;
                if (Number.isFinite(body.usage?.completion_tokens)) usage.outputTokens += body.usage.completion_tokens;
                break;
            }
        }
        return reply;
    }};
    const qa = new SQLiteAdapter(join(cache,'reader-'+reader+'.sqlite'));
    const rows = baseItems.map((item, idx) => {
        const cloned = structuredClone(item.rows[0]);
        assert.equal(cloned.id, data[idx].question_id);
        return cloned;
    });
    try {
        await evaluateQA(rows, ['Fast'], models, qa, {grade: false});
    } finally { await qa.close(); }
    const predictions = [], contexts = [];
    for (const r of rows) {
        assert.ok(r.methods.Fast.answer.text.trim());
        predictions.push({question_id: r.id, hypothesis: r.methods.Fast.answer.text});
        contexts.push([r.id, sha256(r.methods.Fast.context.layered)]);
    }
    const stem=join(results,'stage5-public-'+reader), answers=stem+'.jsonl';
    const tmp=answers+'.'+randomUUID()+'.tmp'; await writeFile(tmp,jsonl(predictions)); await rename(tmp,answers);
    const state=join(directory,reader+'-'+sha256(jsonl(predictions)));
    await mkdir(state,{recursive:true});
    const batches = [];
    for (let i = 0; i < predictions.length; i += 20) batches.push({i, batch: predictions.slice(i, i + 20)});
    let judgedBatches = 0;
    const batchLabels = await mapPool(batches, 4, async ({i, batch}) => {
        const path = join(state, 'batch-' + i + '.jsonl'), scored = path + '.eval-results-gpt-4o';
        const parse = async () => (await readFile(scored, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
        const valid = list => list.length === batch.length && list.every((r, j) => r.question_id === batch[j].question_id &&
            r.hypothesis === batch[j].hypothesis && r.autoeval_label?.model === judge && typeof r.autoeval_label.label === 'boolean');
        let list = await parse().catch(() => []);
        if (!valid(list)) {
            await writeFile(path, jsonl(batch));
            await execFileAsync(values.python, [join(cache, 'evaluate_qa.py'), 'gpt-4o', path, refs], py('evaluate_qa.py'));
            list = await parse(); assert.ok(valid(list), 'Incomplete official grading batch');
        }
        if (++judgedBatches % 5 === 0 || judgedBatches === batches.length) {
            console.error(new Date().toISOString(), 'judge', reader, judgedBatches + '/' + batches.length);
        }
        return list;
    });
    const labels = batchLabels.flat();
    const scored=answers+'.eval-results-gpt-4o';
    await writeFile(scored,jsonl(labels));
    execFileSync(values.python,[join(cache,'print_qa_metrics.py'),scored,refs],{...py('print_qa_metrics.py'),stdio:'inherit'});
    const byId=new Map(labels.map(r=>[r.question_id,r.autoeval_label.label]));
    const metric=items=>({correct:items.filter(r=>byId.get(r.question_id)).length,total:items.length});
    const tasks=Object.fromEntries([...Map.groupBy(data,r=>r.question_type)].map(([type,list])=>[type,metric(list)]));
    const summary={...config, reader,models:models.metadata,contextSetSha256:sha256(JSON.stringify(contexts)),
        predictionsSha256:await fileHash(answers),labelsSha256:await fileHash(scored),tasks,overall:metric(data),
        taskAveragedAccuracy:Object.values(tasks).reduce((n,t)=>n+t.correct/t.total,0)/Object.keys(tasks).length,
        abstention:metric(data.filter(r=>r.question_id.includes('_abs')))};
    await writeJson(stem+'-scores.json',summary); summaries.push(summary);
    console.error(new Date().toISOString(), 'reader done:', reader, summary.overall.correct + '/' + summary.overall.total,
        'macro=' + (summary.taskAveragedAccuracy * 100).toFixed(2) + '%');
}
assert.ok(summaries.every(s=>s.contextSetSha256===summaries[0].contextSetSha256));
console.table(summaries.map(s=>({reader:s.reader,questions:s.overall.total,correct:s.overall.correct,taskAveragedAccuracy:s.taskAveragedAccuracy})));
