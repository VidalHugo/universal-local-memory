import assert from 'node:assert/strict';
import {access, mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory, createReranker, SQLiteAdapter} from '../src/core/node.mjs';
import {benchmarkPrincipal, datasets, longmemScope} from './data.mjs';
import {fileHash, root, sha256, writeJson} from './files.mjs';
import {fastSources} from './stage5-fast.mjs';
import {read, results} from './stage3-protocol.mjs';
import {startReranker, rerankUrl} from './cuda-reranker.mjs';
import {checkpoint, embeddingModel, frozenVectors, grade, hostedClient, judgeModel, observerModel,
    official, pool, verifyOfficial, writeLines} from './stage6-public-io.mjs';

const {values: args} = parseArgs({options: {
    track: {type: 'string'}, readers: {type: 'string', default: 'gpt-4o,gpt-5-mini'},
    'budget-tokens': {type: 'string'}, 'gpu-rerank': {type: 'boolean'}, preflight: {type: 'boolean'},
    workers: {type: 'string', default: '8'}, python: {type: 'string'}, 'prices-json': {type: 'string'}
}});
const baselineDir = join(root, '.cache/bench/stage5-public');
const cacheDir = join(root, '.cache/bench/stage6-public');
const spec = datasets.longmemeval;
const budgets = {'fast-v2': 4000, hyper: 8000};
const tracks = args.track ? [args.track] : args.preflight ? Object.keys(budgets) : ['fast-v2'];
const readers = [...new Set(args.readers.split(',').map(name => name.trim()))];
const workers = Number(args.workers);
assert.ok(Number.isInteger(workers) && workers >= 6 && workers <= 8, 'workers must be 6, 7, or 8');
const python = args.python ? resolve(args.python) : join(baselineDir, 'venv/Scripts/python.exe');
for (const track of tracks) assert.ok(Object.hasOwn(budgets, track), 'Unknown public track: ' + track);
const configurations = {
    'gpt-4o': {model: judgeModel, max_tokens: 512, temperature: 0},
    'gpt-5-mini': {model: 'gpt-5-mini-2025-08-07', max_completion_tokens: 1536, reasoning_effort: 'low'}
};
for (const reader of readers) assert.ok(Object.hasOwn(configurations, reader), 'Unknown reader: ' + reader);
const priceAssumptions = args['prices-json'] ? await read(resolve(args['prices-json'])) : {
    [judgeModel]: {input: 2.5, cached: 1.25, output: 10},
    [observerModel]: {input: 0.15, cached: 0.075, output: 0.6},
    [configurations['gpt-5-mini'].model]: {input: 0.25, cached: 0.025, output: 2},
    [embeddingModel]: {input: 0.02, cached: 0.02, output: 0}
};
for (const model of [judgeModel, observerModel, embeddingModel, ...readers.map(r => configurations[r].model)]) {
    assert.ok(['input','cached','output'].every(k => Number.isFinite(priceAssumptions[model]?.[k]) &&
        priceAssumptions[model][k] >= 0), 'Missing USD / million token rates for ' + model);
}
const systemPrompt =
    'You are a helpful AI assistant answering a user question using retrieved excerpts from past conversations. ' +
    'Each excerpt includes its conversation timestamp and speaker. ' +
    'Use the retrieved excerpts as primary evidence and respect timestamps (for state updates, prefer the latest valid state as of the reference time; for relative dates, anchor them to the excerpt timestamp). ' +
    'When the user asks for recommendations, ideas, or advice, personalize your suggestions using any relevant preferences, interests, or background mentioned in the excerpts. ' +
    'Only say you do not have enough information when the question asks for a specific personal fact or past event that is genuinely absent from the excerpts.';

function payload(reader, row) {
    return {...configurations[reader], messages: [{role: 'system', content: systemPrompt},
        {role: 'user', content: 'Retrieved conversation excerpts:\n' + row.context + '\n\nReference time: ' +
            new Date(row.questionTime).toISOString() + '\nUser question: ' + row.question}]};
}
const hash = value => sha256(JSON.stringify(value));
const controller = new AbortController(), {signal} = controller;
const interrupt = () => controller.abort(new Error('Interrupted; committed checkpoints are reusable'));
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

function cachedProvider(db, submit) {
    const inFlight = new Map();
    return async (phase, route, body) => {
        signal.throwIfAborted();
        const key = hash(body), group = 'completion/' + phase;
        const hit = db.get(group, key);
        if (hit) return hit;
        const id = group + '/' + key;
        if (!inFlight.has(id)) {
            const request = submit(phase, route, body).then(result => {
                db.put(group, key, result);
                return result;
            }).finally(() => inFlight.delete(id));
            inFlight.set(id, request);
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
                const vector = vectors.get(text);
                assert.ok(vector, 'Passage missing from verified Stage 5 cache: ' + sha256(text));
                usage.frozenPassageHits++;
                return vector;
            });
        },
        async query(text) {
            try {
                const hit = vectors.get(text);
                if (hit) { usage.frozenQueryHits++; return hit; }
                usage.expandedQueryLookups++;
                const result = await request('query-embedding', 'embeddings', {model: embeddingModel, input: [text]});
                const vector = result.data?.[0]?.embedding;
                assert.equal(vector?.length, 1536, 'Incomplete query embedding');
                return vector;
            } catch (error) { failure = error; throw error; }
        }
    };
}

function makeObserver(cache, request) {
    return {modelKey: 'openai/' + observerModel, cache, async extract({messages, schema, maxTokens}) {
        const result = await request('observer', 'chat/completions', {model: observerModel, messages, temperature: 0,
            response_format: {type: 'json_schema', json_schema: {name: 'session_observations', schema}},
            max_completion_tokens: maxTokens});
        return {text: result.choices[0].message.content, finishReason: result.choices[0].finish_reason, usage: result.observerUsage};
    }};
}

async function retrieve(scope, config, vectors, request, observer, reranker) {
    signal.throwIfAborted();
    const [q] = scope.questions, now = q.visibilityTime;
    const encoder = makeEncoder(vectors, request);
    const {engine, close} = await createMemory({preset: config.track, db: ':memory:', encoder,
        clock: () => now, ...(reranker && {reranker}), ...(config.track === 'hyper' && {observer})});
    const acl = {principal: benchmarkPrincipal, asOf: now, knownAt: now};
    try {
        const started = performance.now();
        await engine.ingest(scope.events, acl);
        while (await engine.indexPending({...acl, batchSize: 128})) signal.throwIfAborted();
        const observed = config.track === 'hyper' ?
            await engine.observeSessions({...acl, concurrency: 4, signal}) : undefined;
        const indexed = performance.now();
        const pack = await engine.recall(q.text, {...acl, queryTime: q.questionTime, referenceTime: q.questionTime,
            budgetTokens: config.budgetTokens, limit: 10, rerankTimeoutMs: 180_000, countTokens, signal});
        encoder.check();
        if (reranker && pack.l2Evidence.length) assert.equal(pack.trace.reranker, 'custom', 'Reranker fell back');
        const tokens = countTokens(pack.contextText), events = new Map(scope.events.map(e => [e.id, e]));
        assert.ok(tokens <= config.budgetTokens, 'Context exceeds o200k_base budget');
        for (const e of pack.l2Evidence) assert.equal(events.get(e.sourceId).text.slice(e.start, e.end), e.text);
        return {id: q.id, question: q.text, questionTime: q.questionTime, context: pack.contextText, tokens,
            writeMs: indexed - started, recallMs: performance.now() - indexed, embeddings: encoder.usage,
            observer: observed?.usage, observations: observed?.summaries?.length,
            hyper: pack.trace.hyper, reranker: pack.trace.reranker, l2Excerpts: pack.l2Evidence.length};
    } finally { await close(); }
}

function summarizeCharges(entries) {
    return entries.map(row => {
        const rate = priceAssumptions[row.model];
        const estimatedUSD = ((row.inputTokens - row.cachedInputTokens) * rate.input +
            row.cachedInputTokens * rate.cached + row.outputTokens * rate.output) / 1e6;
        return {...row, estimatedUSD};
    });
}

async function score(reader, rows, data, config, run, db, client, hardware) {
    const phase = 'reader/' + reader;
    const predictions = await pool(rows, workers, async row => {
        const result = await client(phase, 'chat/completions', payload(reader, row));
        return {question_id: row.id, hypothesis: result.choices[0].message.content.trim()};
    });
    const stem = join(results, 'stage6-public-' + config.track + '-' + reader);
    const references = data.map(({question_id, question_type, question, answer}) => ({question_id, question_type, question, answer}));
    const judged = await grade({predictions, references, officialDir: baselineDir, workers, python, signal,
        directory: join(cacheDir, run, reader, hash(predictions)),
        complete: p => client('judge/' + reader, 'chat/completions', p)});
    await writeLines(stem + '.jsonl', predictions);
    const labeledPath = stem + '.jsonl.eval-results-gpt-4o';
    await writeLines(labeledPath, judged.labels);
    const byId = new Map(judged.labels.map(row => [row.question_id, row.autoeval_label.label]));
    const metric = questions => ({correct: questions.filter(q => byId.get(q.question_id)).length, total: questions.length});
    const tasks = Object.fromEntries([...Map.groupBy(data, q => q.question_type)].map(([type, qs]) => [type, metric(qs)]));
    const overall = metric(data);
    const macro = Object.values(tasks).reduce((n, v) => n + v.correct / v.total, 0) / Object.keys(tasks).length;
    const baselineFile = join(results, 'stage5-public-standard-' + reader + '-scores.json');
    const baseline = await read(baselineFile);
    assert.equal(overall.total, 500);
    assert.equal(baseline.judge, judgeModel);
    assert.equal(baseline.model, configurations[reader].model);
    const sum = (field, k) => rows.reduce((n, row) => n + (k ? row[field][k] : row[field]), 0);
    const charges = summarizeCharges(db.report(run).filter(row =>
        !row.phase.includes('/') || row.phase === phase || row.phase === 'judge/' + reader));
    const {model, ...requestParams} = configurations[reader];
    const summary = {...config, run, reader, model, requestParams,
        hardware, judge: judgeModel, official, questions: rows.length, tasks, overall, taskAveragedAccuracy: macro,
        abstention: metric(data.filter(row => row.question_id.includes('_abs'))), officialMetrics: judged.stdout,
        predictionsSha256: await fileHash(stem + '.jsonl'), labelsSha256: await fileHash(labeledPath),
        contextSetSha256: hash(rows.map(row => [row.id, sha256(row.context)])),
        baseline: {file: 'stage5-public-standard-' + reader + '-scores.json', sha256: await fileHash(baselineFile),
            overall: baseline.overall, macro: baseline.taskAveragedAccuracy,
            overallDeltaPp: 100 * (overall.correct / overall.total - baseline.overall.correct / baseline.overall.total),
            macroDeltaPp: 100 * (macro - baseline.taskAveragedAccuracy)},
        usage: {meanContextTokens: sum('tokens') / rows.length, totalWriteMs: sum('writeMs'), totalRecallMs: sum('recallMs'),
            frozenPassageHits: sum('embeddings','frozenPassageHits'), frozenQueryHits: sum('embeddings','frozenQueryHits'),
            expandedQueryLookups: sum('embeddings','expandedQueryLookups'),
            observer: Object.fromEntries(['calls','cacheHits','inputTokens','outputTokens','cachedInputTokens'].map(k =>
                [k, rows.reduce((n, row) => n + (row.observer?.[k] ?? 0), 0)]))},
        billing: {currency: 'USD', pricesPerMillionTokens: priceAssumptions, modelRateSource: args['prices-json'] ?? 'fixed scenario rates',
            basis: 'Successful provider responses incl. empty retries across resumes of this configuration. Shared retrieval is counted once per track and repeated in each reader report. Existing cached responses incur zero new charges.',
            charges, estimatedUSD: charges.reduce((n, row) => n + row.estimatedUSD, 0)},
        questionsDetail: rows.map(({context, question, ...stats}) => ({...stats, contextSha256: sha256(context)}))};
    await writeJson(stem + '-scores.json', summary);
    console.log(reader, overall, {taskAveragedAccuracy: macro, deltaPp: summary.baseline.overallDeltaPp});
}

async function offline(tracks, data, vectors) {
    const temp = await mkdtemp(join(tmpdir(), 'ulm-stage6-preflight-'));
    const denied = async () => { throw new Error('External requests are disabled in preflight'); };
    const saved = globalThis.fetch;
    const hardware = {};
    let stop;
    globalThis.fetch = (url, init) => {
        const target = new URL(url);
        if (args['gpu-rerank'] && target.origin === rerankUrl && ['/health', '/v1/rerank'].includes(target.pathname)) {
            return saved(url, init);
        }
        return denied();
    };
    try {
        if (args['gpu-rerank']) stop = await startReranker(hardware);
        const rank = stop && createReranker({endpoint: rerankUrl + '/v1/rerank', timeoutMs: 180_000});
        const scope = longmemScope(data[0], 'public', {noFutureCutoff: true});
        scope.events = scope.events.slice(0, 4);
        const observed = {modelKey: 'offline-schema-probe', async extract({messages}) {
            assert.ok(JSON.parse(messages[1].content).turns.length);
            return {text: JSON.stringify({observations: [{text: 'Offline observation', refs: [1]}]}),
                usage: {inputTokens: 0, outputTokens: 0}};
        }};
        const runs = [];
        for (const config of tracks) {
            const row = await retrieve(scope, config, vectors, denied, observed, rank);
            assert.ok(row.l2Excerpts && row.embeddings.frozenPassageHits, 'Cache-to-recall integration produced no L2');
            assert.ok(row.embeddings.frozenQueryHits && !row.embeddings.expandedQueryLookups, 'Missing frozen query vector');
            if (config.track === 'hyper') assert.ok(row.observations && row.context.includes('Offline observation'),
                'Hyper smoke did not materialize L1 in its reader context');
            for (const reader of readers) assert.ok(payload(reader, row).messages[1].content.includes(row.context));
            runs.push({track: config.track, budgetTokens: config.budgetTokens, frozenPassageHits: row.embeddings.frozenPassageHits,
                frozenQueryHits: row.embeddings.frozenQueryHits,
                reranker: row.reranker, l2Excerpts: row.l2Excerpts, observations: row.observations ?? 0, tokens: row.tokens});
        }
        // Exercise both upstream scripts, all six task buckets and abstention, through a local fake OpenAI response.
        const samples = [...Map.groupBy(data, q => q.question_type).values()].map(group => group[0]);
        const abs = data.find(raw => raw.question_id.includes('_abs'));
        if (!samples.includes(abs)) samples.push(abs);
        const references = samples.map(({question_id,question_type,question,answer}) => ({question_id,question_type,question,answer}));
        const predictions = references.map(r => ({question_id: r.question_id, hypothesis: 'Offline fixture'}));
        let judgeCalls = 0;
        const verified = await grade({directory: temp, officialDir: baselineDir, predictions, references, workers, python, signal,
            complete: async p => {
                judgeCalls++;
                return {id: 'offline', object: 'chat.completion', created: 0, model: p.model,
                    choices: [{index: 0, finish_reason: 'stop', message: {role: 'assistant', content: 'yes'}}]};
            }});
        assert.equal(judgeCalls, predictions.length);
        assert.ok(verified.labels.every(r => r.autoeval_label.label) && verified.stdout.includes('Overall Accuracy: 1.0'));
        console.log(JSON.stringify({offline: true, externalRequests: 0, questions: data.length, readers,
            datasetSha256: spec.sha256, official, frozenVectorRows: vectors.rows, officialPython: python,
            officialLoopbackFixtureQuestions: judgeCalls, hardware, tracks: runs}, null, 2));
    } finally {
        try { await stop?.(); }
        finally { globalThis.fetch = saved; await rm(temp, {recursive: true, force: true}); }
    }
}

await verifyOfficial(baselineDir);
await access(python);
assert.equal(await fileHash(join(root, spec.file)), spec.sha256);
const data = await read(join(root, spec.file));
assert.equal(data.length, 500);
assert.equal(new Set(data.map(row => row.question_id)).size, 500);
const source = await fastSources('bench/stage6-public-showdown.mjs');
for (const file of ['bench/stage6-public-io.mjs','bench/stage6-public.ps1','bench/cuda-reranker.mjs','src/adapters/qwen-reranker-server.py']) {
    source[file] = await fileHash(join(root, file));
}
const configs = tracks.map(track => {
    const budgetTokens = Number(args['budget-tokens'] ?? budgets[track]);
    assert.ok(Number.isSafeInteger(budgetTokens) && budgetTokens > 0, 'Expected positive --budget-tokens');
    return {track, budgetTokens, sourceSha256: hash(source), datasetSha256: spec.sha256, noFutureCutoff: true,
        contextTokenizer: 'o200k_base', embedding: embeddingModel, observerModel: track === 'hyper' ? observerModel : null,
        gpuRerank: Boolean(args['gpu-rerank']), workers, promptStyle: 'conversational-general-v1', readerSystemSha256: sha256(systemPrompt)};
});
for (const reader of readers) {
    const baseline = await read(join(results, 'stage5-public-standard-' + reader + '-scores.json'));
    const {model, ...params} = configurations[reader];
    assert.equal(baseline.model, model);
    assert.equal(baseline.judge, judgeModel);
    assert.deepEqual(baseline.requestParams, params);
    assert.deepEqual(baseline.overall, {correct: reader === 'gpt-4o' ? 400 : 436, total: 500});
}
if (args['gpu-rerank']) {
    const probe = await read(join(results, 'gpu-probe.json'));
    if (!process.env.STAGE2_CUDA_PYTHON) {
        const bin = probe.python.find(p => p.torch?.cudaAvailable)?.python;
        assert.ok(bin, 'Set STAGE2_CUDA_PYTHON for --gpu-rerank');
        process.env.STAGE2_CUDA_PYTHON = bin;
    }
    await access(process.env.STAGE2_CUDA_PYTHON);
    if (args.preflight) {
        const weights = join(root, '.cache/stage0-probe/qwen3-reranker-0.6b/model.safetensors');
        assert.equal(await fileHash(weights), probe.qwenReranker.digest);
    }
}
const vectors = frozenVectors(join(baselineDir, embeddingModel + '.sqlite'));
try {
    assert.ok(vectors.rows >= 784110, 'Incomplete Stage 5 public embedding cache');
    if (args.preflight) await offline(configs, data, vectors);
    else {
        assert.ok(process.env.OPENAI_API_KEY?.trim(), 'Set OPENAI_API_KEY for the paid public showdown');
        await mkdir(cacheDir, {recursive: true});
        const db = checkpoint(join(cacheDir, 'showdown.sqlite'));
        const observerCache = new SQLiteAdapter(join(cacheDir, 'observations.sqlite'));
        const hardware = {};
        let stop;
        try {
            if (args['gpu-rerank']) stop = await startReranker(hardware);
            const rawReranker = stop && createReranker({endpoint: rerankUrl + '/v1/rerank', timeoutMs: 180_000});
            let rerankQueue = Promise.resolve();
            const reranker = rawReranker && (input => {
                const job = rerankQueue.then(() => rawReranker(input));
                rerankQueue = job.catch(() => {});
                return job;
            });
            for (const config of configs) {
                const run = hash(config);
                const submit = hostedClient({key: process.env.OPENAI_API_KEY, db, run, concurrency: workers, signal});
                const client = cachedProvider(db, submit);
                const observer = makeObserver(observerCache, submit);
                let done = 0;
                const rows = await pool(data, workers, async raw => {
                    signal.throwIfAborted();
                    let row = db.get('scope/' + run, raw.question_id);
                    if (!row) {
                        row = await retrieve(longmemScope(raw, 'public', {noFutureCutoff: true}), config,
                            vectors, client, observer, reranker);
                        db.put('scope/' + run, raw.question_id, row);
                    }
                    if (++done % 25 === 0) console.error(config.track, 'retrieved', done + '/500');
                    return row;
                });
                for (const reader of readers) await score(reader, rows, data, config, run, db, client, hardware);
            }
        } finally {
            try { await stop?.(); } finally { await observerCache.close(); db.close(); }
        }
    }
} finally {
    vectors.close();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
}
