import assert from 'node:assert/strict';
import {access, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory, createReranker, SQLiteAdapter} from '../src/core/node.mjs';
import {benchmarkPrincipal, datasets, longmemScope} from './data.mjs';
import {fileHash, root, sha256, writeJson} from './files.mjs';
import {read, results} from './stage3-protocol.mjs';
import {startReranker, rerankUrl} from './cuda-reranker.mjs';
import {checkpoint, embeddingModel, frozenVectors, grade, hostedClient, judgeModel, observerModel,
    official, pool, verifyOfficial, writeLines} from './stage6-public-io.mjs';

const {values: args} = parseArgs({options: {
    readers: {type: 'string', default: 'gpt-5-mini'},
    'budget-tokens': {type: 'string', default: '22500'},
    'l1-ratio': {type: 'string', default: '0.90'},
    'reasoning-effort': {type: 'string', default: 'medium'},
    workers: {type: 'string', default: '8'},
    'gpu-rerank': {type: 'boolean', default: true},
    python: {type: 'string'}
}});

const baselineDir = join(root, '.cache/bench/stage5-public');
const cacheDir = join(root, '.cache/bench/stage6-public');
const spec = datasets.longmemeval;
const budgetTokens = Number(args['budget-tokens']);
const l1BudgetRatio = Number(args['l1-ratio']);
const workers = Number(args.workers);
const readers = [...new Set(args.readers.split(',').map(s => s.trim()).filter(Boolean))];
const python = args.python || join(baselineDir, 'venv/Scripts/python.exe');

assert.ok(process.env.OPENAI_API_KEY?.trim(), 'OPENAI_API_KEY is required');
await verifyOfficial(baselineDir);
await access(python);
assert.equal(await fileHash(join(root, spec.file)), spec.sha256);
const data = await read(join(root, spec.file));
assert.equal(data.length, 500);

const configurations = {
    'gpt-5-mini': {model: 'gpt-5-mini-2025-08-07', max_completion_tokens: args['reasoning-effort'] === 'high' ? 8192 : 4096, reasoning_effort: args['reasoning-effort']},
    'gpt-4o': {model: judgeModel, max_tokens: 512, temperature: 0}
};
for (const r of readers) assert.ok(configurations[r], 'Unknown reader: ' + r);

const priceAssumptions = {
    [judgeModel]: {input: 2.5, cached: 1.25, output: 10},
    [observerModel]: {input: 0.15, cached: 0.075, output: 0.6},
    'gpt-5-mini-2025-08-07': {input: 0.25, cached: 0.025, output: 2},
    [embeddingModel]: {input: 0.02, cached: 0.02, output: 0}
};

const systemPrompt =
    'You are a helpful AI assistant answering a user question using retrieved excerpts from past conversations. ' +
    'Each excerpt includes its conversation timestamp and speaker. ' +
    'Use the retrieved excerpts as primary evidence and respect timestamps (for state updates, prefer the latest valid state as of the reference time; for relative dates, anchor them to the excerpt timestamp). ' +
    'When the user asks for recommendations, ideas, or advice, personalize your suggestions using any relevant preferences, interests, or background mentioned in the excerpts. ' +
    'Only say you do not have enough information when the question asks for a specific personal fact or past event that is genuinely absent from the excerpts.';

function payload(reader, row) {
    return {...configurations[reader], messages: [
        {role: 'system', content: systemPrompt},
        {role: 'user', content: 'Retrieved conversation excerpts:\n' + row.context +
            '\n\nReference time: ' + new Date(row.questionTime).toISOString() +
            '\nUser question: ' + row.question}
    ]};
}

const hash = value => sha256(JSON.stringify(value));
const controller = new AbortController(), {signal} = controller;
process.on('SIGINT', () => controller.abort(new Error('Interrupted')));
process.on('SIGTERM', () => controller.abort(new Error('Interrupted')));

function cachedProvider(db, submit) {
    const inFlight = new Map();
    return async (phase, route, body) => {
        signal.throwIfAborted();
        const key = hash(body), group = 'completion/' + phase;
        const hit = db.get(group, key);
        if (hit) return hit;
        const id = group + '/' + key;
        if (!inFlight.has(id)) {
            const req = submit(phase, route, body).then(res => { db.put(group, key, res); return res; })
                .finally(() => inFlight.delete(id));
            inFlight.set(id, req);
        }
        return inFlight.get(id);
    };
}

function makeEncoder(vectors, request) {
    const usage = {frozenPassageHits: 0, frozenQueryHits: 0, expandedQueryLookups: 0};
    let failure;
    return {
        id: 'stage5/' + embeddingModel, usage, check() { if (failure) throw failure; },
        async passages(texts) {
            return texts.map(text => {
                const v = vectors.get(text);
                assert.ok(v, 'Passage missing from frozen Stage 5 cache');
                usage.frozenPassageHits++;
                return v;
            });
        },
        async query(text) {
            try {
                const hit = vectors.get(text);
                if (hit) { usage.frozenQueryHits++; return hit; }
                usage.expandedQueryLookups++;
                const res = await request('query-embedding', 'embeddings', {model: embeddingModel, input: [text]});
                const v = res.data?.[0]?.embedding;
                assert.equal(v?.length, 1536);
                return v;
            } catch (e) { failure = e; throw e; }
        }
    };
}

function makeObserver(cache, request) {
    return {modelKey: 'openai/' + observerModel, cache, async extract({messages, schema, maxTokens}) {
        const res = await request('observer', 'chat/completions', {model: observerModel, messages, temperature: 0,
            response_format: {type: 'json_schema', json_schema: {name: 'session_observations', schema}},
            max_completion_tokens: maxTokens});
        return {text: res.choices[0].message.content, finishReason: res.choices[0].finish_reason, usage: res.observerUsage};
    }};
}

if (args['gpu-rerank']) {
    const probe = await read(join(results, 'gpu-probe.json'));
    if (!process.env.STAGE2_CUDA_PYTHON) {
        const bin = probe.python.find(p => p.torch?.cudaAvailable)?.python;
        assert.ok(bin, 'CUDA Python not found');
        process.env.STAGE2_CUDA_PYTHON = bin;
    }
}

await mkdir(cacheDir, {recursive: true});
const vectors = frozenVectors(join(baselineDir, embeddingModel + '.sqlite'));
const db = checkpoint(join(cacheDir, 'showdown-hyper-full.sqlite'));
const observerCache = new SQLiteAdapter(join(cacheDir, 'observations.sqlite'));
const hardware = {};
let stop;

const runConfig = {
    track: 'hyper-full-l1',
    budgetTokens, l1BudgetRatio,
    gpuRerank: Boolean(args['gpu-rerank']),
    datasetSha256: spec.sha256,
    embedding: embeddingModel,
    observerModel,
    hyperPackSha256: await fileHash(join(root, 'src/core/hyper-pack.mjs')),
    readerSystemSha256: sha256(systemPrompt)
};
const run = hash(runConfig);

try {
    if (args['gpu-rerank']) stop = await startReranker(hardware);
    const rawReranker = stop && createReranker({endpoint: rerankUrl + '/v1/rerank', timeoutMs: 180_000});
    let rerankQueue = Promise.resolve();
    const reranker = rawReranker && (input => {
        const job = rerankQueue.then(() => rawReranker(input));
        rerankQueue = job.catch(() => {});
        return job;
    });
    const submit = hostedClient({key: process.env.OPENAI_API_KEY, db, run, concurrency: workers, signal});
    const client = cachedProvider(db, submit);
    const observer = makeObserver(observerCache, submit);

    let done = 0, fullCount = 0;
    const rows = await pool(data, workers, async raw => {
        signal.throwIfAborted();
        let row = db.get('scope/' + run, raw.question_id);
        if (!row) {
            const scope = longmemScope(raw, 'public', {noFutureCutoff: true});
            const [q] = scope.questions, now = q.visibilityTime;
            const encoder = makeEncoder(vectors, client);
            const {engine, close} = await createMemory({preset: 'hyper', db: ':memory:', encoder,
                clock: () => now, ...(reranker && {reranker}), observer});
            const acl = {principal: benchmarkPrincipal, asOf: now, knownAt: now};
            try {
                await engine.ingest(scope.events, acl);
                while (await engine.indexPending({...acl, batchSize: 128})) signal.throwIfAborted();
                const observed = await engine.observeSessions({...acl, concurrency: 4, signal});
                const pack = await engine.recall(q.text, {...acl, queryTime: q.questionTime, referenceTime: q.questionTime,
                    budgetTokens, l1BudgetRatio, limit: 10, rerankTimeoutMs: 180_000, countTokens, signal});
                encoder.check();
                if (reranker && pack.l2Evidence.length) assert.equal(pack.trace.reranker, 'custom', 'Reranker fell back');
                const tokens = countTokens(pack.contextText);
                assert.ok(tokens <= budgetTokens, 'Context exceeds budgetTokens');
                row = {id: q.id, question: q.text, questionTime: q.questionTime, context: pack.contextText, tokens,
                    hyper: pack.trace.hyper, reranker: pack.trace.reranker, l2Excerpts: pack.l2Evidence.length,
                    observerCacheHits: observed.usage.cacheHits, observerCalls: observed.usage.calls};
                db.put('scope/' + run, raw.question_id, row);
            } finally { await close(); }
        }
        if (row.hyper?.selection === 'all') fullCount++;
        if (++done % 25 === 0) console.error('hyper-full retrieved', done + '/500', 'fullL1=' + fullCount + '/' + done);
        return row;
    });

    const avgTokens = Math.round(rows.reduce((s, r) => s + r.tokens, 0) / rows.length);
    console.error('All 500 hyper-full contexts ready! fullL1=' + fullCount + '/500 avgTokens=' + avgTokens);

    const refs = data.map(({question_id, question_type, question, answer}) => ({question_id, question_type, question, answer}));
    const contextSetSha256 = sha256(JSON.stringify(rows.map(r => [r.id, sha256(r.context)])));

    for (const reader of readers) {
        console.error(new Date().toISOString(), 'scoring reader:', reader, configurations[reader]);
        let ansDone = 0;
        const predictions = await pool(rows, workers, async row => {
            let res;
            try {
                res = await client('reader/' + reader, 'chat/completions', payload(reader, row));
            } catch (err) {
                if (reader === 'gpt-5-mini' && args['reasoning-effort'] === 'high') {
                    res = await client('reader/' + reader, 'chat/completions',
                        {...payload(reader, row), max_completion_tokens: 16384});
                } else throw err;
            }
            if (++ansDone % 50 === 0 || ansDone === rows.length) console.error(reader, 'answered', ansDone + '/' + rows.length);
            return {question_id: row.id, hypothesis: res.choices[0].message.content.trim()};
        });
        const tag = reader === 'gpt-5-mini' ? `stage6-public-hyper-full-${reader}-${args['reasoning-effort']}` : `stage6-public-hyper-full-${reader}`;
        const answersPath = join(results, tag + '.jsonl');
        const scoredPath = answersPath + '.eval-results-gpt-4o';
        await writeLines(answersPath, predictions);
        const judgeDir = join(cacheDir, 'j-' + sha256(run + tag + JSON.stringify(predictions)).slice(0, 16));
        await mkdir(judgeDir, {recursive: true});
        const graded = await grade({
            directory: judgeDir, officialDir: baselineDir, predictions, references: refs,
            workers: 4, python, signal,
            complete: body => client('judge/' + reader, 'chat/completions', body)
        });
        await writeLines(scoredPath, graded.labels);
        const byId = new Map(graded.labels.map(r => [r.question_id, r.autoeval_label.label]));
        const metric = list => ({correct: list.filter(r => byId.get(r.question_id)).length, total: list.length});
        const tasks = Object.fromEntries([...Map.groupBy(data, r => r.question_type)].map(([t, list]) => [t, metric(list)]));
        const overall = metric(data);
        const taskAveragedAccuracy = Object.values(tasks).reduce((n, t) => n + t.correct / t.total, 0) / Object.keys(tasks).length;
        const abstention = metric(data.filter(r => r.question_id.includes('_abs')));
        const charges = db.report(run).map(row => {
            const rate = priceAssumptions[row.model] ?? {input: 0, cached: 0, output: 0};
            const estimatedUSD = ((row.inputTokens - row.cachedInputTokens) * rate.input +
                row.cachedInputTokens * rate.cached + row.outputTokens * rate.output) / 1e6;
            return {...row, estimatedUSD};
        });
        const summary = {
            ...runConfig, reader, model: configurations[reader].model, requestParams: configurations[reader],
            judge: judgeModel, official, hardware,
            questions: 500, fullL1Count: fullCount, avgTokens,
            contextSetSha256, predictionsSha256: await fileHash(answersPath), labelsSha256: await fileHash(scoredPath),
            tasks, overall, taskAveragedAccuracy, abstention,
            officialMetrics: graded.stdout,
            billing: {currency: 'USD', charges, estimatedUSD: charges.reduce((s, c) => s + c.estimatedUSD, 0)}
        };
        await writeJson(join(results, tag + '-scores.json'), summary);
        console.log('\n' + graded.stdout);
        console.log('FINAL', tag, `${overall.correct}/${overall.total} (${(overall.correct/overall.total*100).toFixed(2)}%)`,
            `Macro=${(taskAveragedAccuracy*100).toFixed(2)}%`, `Abstention=${abstention.correct}/${abstention.total}`,
            `EstUSD=$${summary.billing.estimatedUSD.toFixed(2)}`);
    }
} finally {
    try { await stop?.(); } finally { await observerCache.close(); db.close(); vectors.close(); }
}
