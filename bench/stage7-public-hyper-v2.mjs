import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory, createReranker, SQLiteAdapter} from 'universal-local-memory/node';
import {passageSpans} from '../src/core/text.mjs';
import {benchmarkPrincipal, datasets, longmemScope} from './data.mjs';
import {openEmbeddings} from './embeddings.mjs';
import {fileHash, root, sha256, sourceManifest, writeJson} from './files.mjs';
import {read, results} from './stage3-protocol.mjs';
import {rerankUrl, startReranker} from './cuda-reranker.mjs';
import {checkpoint, embeddingModel, frozenVectors, grade, hostedClient, judgeModel, observerModel,
    official, pool, verifyOfficial, writeLines} from './stage6-public-io.mjs';

const {values: args} = parseArgs({options: {
    help: {type: 'boolean', short: 'h'}, preflight: {type: 'boolean'}, track: {type: 'string'},
    readers: {type: 'string', default: 'gpt-5-mini'}, 'reasoning-effort': {type: 'string', default: 'medium'},
    'budget-tokens': {type: 'string'}, 'l1-ratio': {type: 'string', default: '0.72'},
    'gpu-rerank': {type: 'boolean'}, workers: {type: 'string', default: '6'},
    'build-vectors': {type: 'boolean'}, python: {type: 'string'}, 'official-dir': {type: 'string'},
    'prices-json': {type: 'string'}
}});
if (args.help) {
    console.log(`Stage 7 · LongMemEval-S public (all 500 questions, full histories)
node bench/stage7-public-hyper-v2.mjs [--preflight] [--track hyper-v2|fast-v3]
  [--readers gpt-5-mini,gpt-4o] [--reasoning-effort medium|high] [--gpu-rerank]
  [--budget-tokens N] [--l1-ratio 0.72] [--workers 6] [--prices-json FILE]
  [--python EXE] [--official-dir DIR] [--build-vectors]

Preflight runs both SDK tracks by default, with local fixtures and no API key.
Missing inputs are listed. A wrong SHA-256 always fails. For a paid run, set
OPENAI_API_KEY and prepare the data with node bench/download.mjs longmemeval.
Place evaluate_qa.py and print_qa_metrics.py from
https://github.com/xiaowu0162/LongMemEval/tree/${official.revision}/src/evaluation
in .cache/bench/stage5-public or --official-dir. Supply an evaluator Python with
the upstream dependencies. Default paid track is hyper-v2 with gpt-5-mini.
Passages use the read-only Stage 5 embeddings by default. --build-vectors
opts into paid passage embedding in a separate Stage 7 cache.`);
    process.exit(0);
}

const budgets = {'hyper-v2': 12000, 'fast-v3': 4000};
const tracks = args.track !== undefined ? [args.track] : args.preflight ? Object.keys(budgets) : ['hyper-v2'];
const readers = [...new Set(args.readers.split(',').map(r => r.trim()))];
const workers = Number(args.workers), ratio = Number(args['l1-ratio']), effort = args['reasoning-effort'];
const configs = {
    'gpt-5-mini': {model: 'gpt-5-mini-2025-08-07', reasoning_effort: effort, max_completion_tokens: effort === 'high' ? 8192 : 4096},
    'gpt-4o': {model: judgeModel, temperature: 0, max_tokens: 512}
};
assert.ok(['medium', 'high'].includes(effort), '--reasoning-effort must be medium or high');
assert.ok(Number.isInteger(workers) && workers >= 1 && workers <= 16, '--workers must be 1–16');
assert.ok(args['l1-ratio'].trim() && ratio >= 0 && ratio <= 1, '--l1-ratio must be 0–1');
for (const reader of readers) assert.ok(Object.hasOwn(configs, reader), 'Unknown reader: ' + reader);
for (const track of tracks) assert.ok(Object.hasOwn(budgets, track), 'Unknown public track: ' + track);
const rates = args['prices-json'] ? await read(resolve(args['prices-json'])) : {
    [judgeModel]: {input: 2.5, cached: 1.25, output: 10},
    [observerModel]: {input: 0.15, cached: 0.075, output: 0.6},
    [configs['gpt-5-mini'].model]: {input: 0.25, cached: 0.025, output: 2},
    [embeddingModel]: {input: 0.02, cached: 0.02, output: 0}
};
for (const model of [judgeModel, embeddingModel, ...readers.map(r => configs[r].model),
    ...(tracks.includes('hyper-v2') ? [observerModel] : [])]) {
    assert.ok(['input', 'cached', 'output'].every(k => Number.isFinite(rates[model]?.[k]) && rates[model][k] >= 0),
        'Missing USD per million token rates for ' + model);
}

const baseline = join(root, '.cache/bench/stage5-public');
const cache = join(root, '.cache/bench/stage7-public');
const officialDir = args['official-dir'] ? resolve(args['official-dir']) : baseline;
const python = args.python ? resolve(args.python) : join(baseline, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const vectorPath = join(baseline, embeddingModel + '.sqlite');
const spec = datasets.longmemeval, datasetPath = join(root, spec.file);
const hash = value => sha256(JSON.stringify(value));
const controller = new AbortController(), {signal} = controller;
const interrupt = () => controller.abort(new Error('Interrupted. Stage 7 checkpoints are reusable.'));
const systemPrompt =
    'You are a helpful AI assistant answering a user question using retrieved excerpts from past conversations. ' +
    'Each excerpt includes its conversation timestamp and speaker. ' +
    'Use the retrieved excerpts as primary evidence and respect timestamps (for state updates, prefer the latest valid state as of the reference time; for relative dates, anchor them to the excerpt timestamp). ' +
    'When the user asks for recommendations, ideas, or advice, personalize your suggestions using any relevant preferences, interests, or background mentioned in the excerpts. ' +
    'Only say you do not have enough information when the question asks for a specific personal fact or past event that is genuinely absent from the excerpts.';

function payload(reader, row) {
    return {...configs[reader], messages: [{role: 'system', content: systemPrompt},
        {role: 'user', content: 'Retrieved conversation excerpts:\n' + row.context + '\n\nReference time: ' +
            new Date(row.questionTime).toISOString() + '\nUser question: ' + row.question}]};
}

// Separate the reader and judge phases by snapshot and effort. Retrieval is
// shared across readers. Resuming a run never imports another run's charges.
function cachedChat(db, run, submit) {
    const pending = new Map();
    return async (phase, body) => {
        signal.throwIfAborted();
        const key = hash([run, phase, body]), hit = db.get('chat', key);
        if (hit) return hit;
        if (!pending.has(key)) pending.set(key, submit(phase, 'chat/completions', body).then(result => {
            assert.notEqual(result.choices[0].finish_reason, 'length', 'Truncated ' + phase + ' response');
            db.put('chat', key, result);
            return result;
        }).finally(() => pending.delete(key)));
        return pending.get(key);
    };
}

function observer(cache, submit) {
    return {modelKey: 'openai/' + observerModel, cache, async extract({messages, schema, maxTokens}) {
        const res = await submit('observer', 'chat/completions', {model: observerModel, messages, temperature: 0,
            response_format: {type: 'json_schema', json_schema: {name: 'session_observations', schema}},
            max_completion_tokens: maxTokens});
        return {text: res.choices[0].message.content, finishReason: res.choices[0].finish_reason, usage: res.observerUsage};
    }};
}

// A separate memo per scope prevents concurrent scopes from resetting one
// another's embeddings. Only the Stage 7 SQLite file is ever opened writable.
async function encoderFor({frozen, submit, vectorDb}) {
    const usage = {frozenPassages: 0, frozenQueries: 0};
    const pending = new Map();
    let failure;
    const local = await openEmbeddings({metadata: {embed: embeddingModel}, async embed(input, ledger) {
        const phase = ledger === local.usage.query ? 'query' : 'passage';
        const {data} = await submit(phase + '-embedding', 'embeddings', {model: embeddingModel, input});
        assert.equal(data.length, input.length);
        return data.map(({index, embedding}, i) => {
            assert.equal(index, i);
            assert.equal(embedding.length, 1536);
            assert.ok(embedding.every(Number.isFinite));
            return Float32Array.from(embedding);
        });
    }}, vectorDb, 64, {countRows: false});
    return {
        id: 'stage7/' + embeddingModel,
        async close() {
            // The engine can end a timed-out hop before the embedding provider settles.
            await Promise.allSettled(pending.values());
            local.close();
        },
        check() {
            if (failure) throw failure;
            return {...usage, newPassages: local.usage.write.embeddedItems, newQueries: local.usage.query.embeddedItems,
                cachedPassages: local.usage.write.reusedItems, cachedQueries: local.usage.query.reusedItems};
        },
        async passages(texts) {
            if (!frozen) return local.vectors(texts, 'write');
            return texts.map(text => {
                const v = frozen.get(text);
                assert.ok(v, 'Missing frozen passage ' + sha256(text) + '. Use --build-vectors to regenerate in Stage 7.');
                usage.frozenPassages++;
                return v;
            });
        },
        async query(text) {
            try {
                const v = frozen?.get(text);
                if (v) { usage.frozenQueries++; return v; }
                if (!pending.has(text)) pending.set(text, local.vectors([text], 'query').finally(() => pending.delete(text)));
                return (await pending.get(text))[0];
            } catch (e) { failure = e; throw e; }
        }
    };
}

async function retrieve(raw, config, runtime) {
    const {events, questions: [q], audit} = longmemScope(raw, 'public', {noFutureCutoff: config.noFutureCutoff});
    const acl = {principal: benchmarkPrincipal, asOf: q.visibilityTime, knownAt: q.visibilityTime};
    const encoder = await encoderFor(runtime);
    let memory;
    try {
        memory = await createMemory({preset: config.track, db: ':memory:', encoder, clock: () => q.visibilityTime,
            reranker: runtime.reranker, observer: config.observerModel ? runtime.observer : undefined});
        const {engine} = memory, start = performance.now();
        await engine.ingest(events, acl);
        while (await engine.indexPending({...acl, batchSize: 128})) signal.throwIfAborted();
        const observed = config.observerModel && await engine.observeSessions({...acl, signal,
            structured: config.structured, preserveListSummary: config.preserveListSummary});
        const indexed = performance.now();
        const pack = await engine.recall(q.text, {...acl, queryTime: q.questionTime, referenceTime: q.questionTime,
            budgetTokens: config.budgetTokens, l1BudgetRatio: config.l1BudgetRatio, limit: 10,
            signal, countTokens, rerankTimeoutMs: 180_000, hopTimeoutMs: 180_000});
        const recallMs = performance.now() - indexed, embeddings = encoder.check();
        assert.ok(!pack.trace.hopError, pack.trace.hopError);
        assert.equal(pack.trace.semantic, 'int8', 'Dense retrieval unavailable');
        if (runtime.reranker) {
            assert.ok(!pack.trace.rerankError, pack.trace.rerankError);
            if (pack.l2Evidence.length) assert.equal(pack.trace.reranker, 'custom', 'Reranker fell back');
        }
        const tokens = countTokens(pack.contextText), sources = new Map(events.map(e => [e.id, e]));
        assert.ok(tokens <= config.budgetTokens && tokens === pack.trace.contextTokens, 'Incorrect context token budget');
        for (const e of pack.l2Evidence) assert.equal(sources.get(e.sourceId).text.slice(e.start, e.end), e.text);
        const future = new Set(Object.values(pack.provenance).flat().filter(id => sources.get(id)?.occurredAt > q.questionTime));
        return {id: q.id, question: q.text, questionTime: q.questionTime, context: pack.contextText, tokens,
            writeMs: indexed - start, recallMs, embeddings, futureSessions: audit.futureSessions, futureSourceIds: [...future],
            observer: observed?.usage, observations: observed?.summaries.length ?? 0, hyper: pack.trace.hyper,
            ledger: pack.trace.ledger, shouldAbstain: pack.shouldAbstain, reranker: pack.trace.reranker, l2Excerpts: pack.l2Evidence.length};
    } finally {
        await encoder.close();
        await memory?.close();
    }
}

const references = data => data.map(({question_id, question_type, question, answer}) => ({question_id, question_type, question, answer}));
const totalUSD = entries => entries.reduce((sum, e) => sum + e.estimatedUSD, 0);
const readerPhase = reader => reader === 'gpt-5-mini' ? reader + '-' + effort : reader;
function billingFor(db, run, phase) {
    const entries = db.report(run).filter(r => !r.phase.includes('/') ||
        r.phase === 'reader/' + phase || r.phase === 'judge/' + phase).map(row => {
        const rate = rates[row.model];
        const estimatedUSD = ((row.inputTokens - row.cachedInputTokens) * rate.input +
            row.cachedInputTokens * rate.cached + row.outputTokens * rate.output) / 1e6;
        return {...row, estimatedUSD};
    });
    const shared = entries.filter(r => !r.phase.includes('/'));
    const exclusive = entries.filter(r => r.phase.includes('/'));
    return {currency: 'USD', pricesPerMillionTokens: rates,
        modelRateSource: args['prices-json'] ?? 'Stage 6 fixed scenario rates',
        basis: 'Successful provider responses including paid retries across resumes. Shared retrieval counted once per track. ' +
            'Excludes previously cached inputs and hardware. Sum exclusive costs across readers plus shared retrieval once.',
        sharedRetrievalUSD: totalUSD(shared), readerAndJudgeUSD: totalUSD(exclusive),
        charges: entries, estimatedUSD: totalUSD(entries)};
}

async function score(reader, rows, data, config, {run, db, chat, hardware}) {
    const phase = readerPhase(reader);
    const predictions = await pool(rows, workers, async row => {
        const res = await chat('reader/' + phase, payload(reader, row));
        return {question_id: row.id, hypothesis: res.choices[0].message.content.trim()};
    });
    assert.deepEqual(predictions.map(p => p.question_id), data.map(r => r.question_id));
    // The upstream script owns its scratch files. Resume through verified
    // request checkpoints, never by appending to a partially written batch.
    await verifyOfficial(officialDir);
    const directory = await mkdtemp(join(cache, 'judge-'));
    let judged;
    try {
        judged = await grade({predictions, references: references(data), officialDir, workers: Math.min(workers, 4),
            python, signal, directory, complete: body => chat('judge/' + phase, body)});
    } finally { await rm(directory, {recursive: true, force: true}); }
    const byId = new Map(judged.labels.map(r => [r.question_id, r.autoeval_label.label]));
    assert.equal(byId.size, 500);
    const metric = list => ({correct: list.filter(q => byId.get(q.question_id)).length, total: list.length});
    const tasks = Object.fromEntries([...Map.groupBy(data, q => q.question_type)].map(([type, qs]) => [type, metric(qs)]));
    const overall = metric(data), abstention = metric(data.filter(q => q.question_id.endsWith('_abs')));
    const macro = Object.values(tasks).reduce((sum, task) => sum + task.correct / task.total, 0) / Object.keys(tasks).length;
    const stem = join(results, ['stage7-public', config.track, phase, run.slice(0, 12)].join('-'));
    const path = stem + '.jsonl', labelsPath = path + '.eval-results-gpt-4o';
    await writeLines(path, predictions);
    await writeLines(labelsPath, judged.labels);
    const billing = billingFor(db, run, phase);
    const sum = field => rows.reduce((n, row) => n + row[field], 0);
    await writeJson(stem + '-scores.json', {...config, run, reader, workers, requestParams: configs[reader], model: configs[reader].model,
        hardware, judge: judgeModel, official, questions: rows.length, overall, tasks, taskAveragedAccuracy: macro,
        abstention, officialMetrics: judged.stdout, predictionsSha256: await fileHash(path), labelsSha256: await fileHash(labelsPath),
        contextSetSha256: hash(rows.map(r => [r.id, sha256(r.context)])), billing,
        usage: {meanContextTokens: sum('tokens') / rows.length, totalWriteMs: sum('writeMs'), totalRecallMs: sum('recallMs'),
            questionsWithFutureSessions: rows.filter(r => r.futureSessions).length,
            questionsWithFutureEvidence: rows.filter(r => r.futureSourceIds.length).length},
        questionsDetail: rows.map(({context, question, ...stats}) => ({...stats, contextSha256: sha256(context)}))});
    console.log(judged.stdout);
    console.log(config.track, phase, overall, {macro, abstention, sharedRetrievalUSD: billing.sharedRetrievalUSD,
        readerAndJudgeUSD: billing.readerAndJudgeUSD}, stem + '-scores.json');
    return billing;
}

// Test the upstream evaluator itself through a loopback-only stub before a
// paid request. Exercise all task branches and the official abstention path.
async function probeJudge(data) {
    const samples = [...Map.groupBy(data, q => q.question_type).values()].map(group => group[0]);
    const abs = data.find(row => row.question_id.endsWith('_abs'));
    if (!samples.includes(abs)) samples.push(abs);
    const predictions = samples.map(({question_id}) => ({question_id, hypothesis: 'Offline fixture'}));
    const directory = await mkdtemp(join(tmpdir(), 'ulm-stage7-'));
    let calls = 0;
    try {
        const tested = await grade({predictions, references: references(samples), directory, officialDir, python,
            workers: 1, signal, complete: async body => {
                calls++;
                return {id: 'offline', object: 'chat.completion', created: 0, model: body.model,
                    choices: [{index: 0, finish_reason: 'stop', message: {role: 'assistant', content: 'yes'}}]};
            }});
        assert.equal(calls, predictions.length);
        assert.ok(tested.labels.every(r => r.autoeval_label.label) && tested.stdout.includes('Overall Accuracy: 1.0'));
        return calls;
    } finally { await rm(directory, {recursive: true, force: true}); }
}

async function checkAssets() {
    const missing = [], verified = {};
    const available = path => {
        if (path && existsSync(path)) return true;
        missing.push(path || 'STAGE2_CUDA_PYTHON');
        return false;
    };
    let data;
    if (available(datasetPath)) {
        assert.equal(await fileHash(datasetPath), spec.sha256, 'LongMemEval-S SHA-256 mismatch');
        data = await read(datasetPath);
        assert.equal(data.length, 500);
        assert.equal(new Set(data.map(q => q.question_id)).size, 500);
        verified.dataset = spec.sha256;
    }
    for (const [name, digest] of Object.entries(official.hashes)) {
        const path = join(officialDir, name);
        if (!available(path)) continue;
        assert.equal(await fileHash(path), digest, 'Official script SHA-256 mismatch: ' + name);
        verified[name] = digest;
    }
    if (available(python) && data && Object.keys(official.hashes).every(name => verified[name])) {
        verified.judgeFixtureCalls = await probeJudge(data);
    }
    if (!args['build-vectors'] && available(vectorPath)) {
        const vectors = frozenVectors(vectorPath);
        try {
            assert.ok(vectors.rows >= 784110, 'Incomplete Stage 5 public embedding cache');
            verified.frozenVectorRows = vectors.rows;
            if (data) {
                // Check real keys even when a different cache happens to have the right row count.
                for (const raw of data) {
                    const {events} = longmemScope(raw, 'public', {noFutureCutoff: true});
                    const text = events[0].text;
                    const {start, end} = passageSpans(text)[0];
                    assert.ok(vectors.get(text.slice(start, end)), 'Missing frozen passage for ' + raw.question_id);
                }
                verified.frozenPassageProbes = data.length;
            }
        } finally { vectors.close(); }
    }
    if (args['gpu-rerank']) {
        const probe = await read(join(results, 'gpu-probe.json'));
        const bin = process.env.STAGE2_CUDA_PYTHON || probe.python.find(row => row.torch?.cudaAvailable)?.python;
        if (available(bin)) process.env.STAGE2_CUDA_PYTHON = bin;
        const weights = join(root, '.cache/stage0-probe/qwen3-reranker-0.6b/model.safetensors');
        const metadata = join(root, '.cache/stage0-probe/qwen3-reranker-0.6b/.cache/huggingface/download/model.safetensors.metadata');
        if (available(metadata)) {
            const [revision, digest] = (await readFile(metadata, 'utf8')).trim().split(/\r?\n/);
            assert.equal(revision, probe.qwenReranker.revision, 'GPU model revision mismatch');
            assert.equal(digest, probe.qwenReranker.digest, 'GPU model metadata SHA-256 mismatch');
            verified.gpuRevision = revision;
        }
        if (available(weights)) {
            assert.equal(await fileHash(weights), probe.qwenReranker.digest, 'GPU weights SHA-256 mismatch');
            verified.weightsSha256 = probe.qwenReranker.digest;
        }
    }
    return {data, missing, verified};
}

async function smoke(config) {
    const fixture = {question_id: 'offline', question_type: 'multi-session', question: 'How much did I pay for pottery?',
        question_date: '2024/05/03 (Fri) 10:00', answer_session_ids: ['a', 'b'], haystack_session_ids: ['a', 'b'],
        haystack_dates: ['2024/05/01 (Wed) 10:00', '2024/05/02 (Thu) 12:00'],
        haystack_sessions: [[{role: 'user', content: 'I paid $12 for pottery.'}], [{role: 'user', content: 'I paid $7 for pottery.'}]]};
    async function submit(phase, route, body) {
        if (route === 'embeddings') return {data: body.input.map((_, index) => ({index, embedding: Array(1536).fill(0.1)}))};
        assert.equal(phase, 'observer');
        assert.ok(body.response_format.json_schema.schema.properties.observations.items.properties.kind);
        const text = JSON.parse(body.messages[1].content).turns[0].text;
        return {choices: [{message: {content: JSON.stringify({observations: [{text, refs: [1], kind: 'quantity'}]})}}],
            observerUsage: {attempts: 1, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0}};
    }
    // Exercise the real adapter without starting CUDA or making an HTTP request.
    const reranker = config.gpuRerank ? createReranker({fetcher: async (_, init) => {
        const {documents} = JSON.parse(init.body);
        return Response.json({results: documents.map((_, index) => ({index, relevance_score: 0.9}))});
    }}) : undefined;
    const row = await retrieve(fixture, config, {submit, reranker, vectorDb: ':memory:', observer: observer(undefined, submit)});
    assert.equal(row.observations, config.observerModel ? 2 : 0);
    assert.ok(row.ledger);
    // Check request checkpoints and the cost split without committing mock
    // responses, token counts or labels to the public run.
    const db = checkpoint(':memory:'), run = 'offline';
    try {
        const usage = {prompt_tokens: 24, prompt_tokens_details: {cached_tokens: 8}, completion_tokens: 3};
        db.charge(run, 'query-embedding', embeddingModel, {prompt_tokens: 11});
        const chat = cachedChat(db, run, hostedClient({key: 'fixture', db, run, concurrency: 1, signal,
            fetcher: async () => Response.json({choices: [{message: {content: 'Fixture'}}], usage})}));
        for (const reader of readers) {
            const phase = readerPhase(reader), body = payload(reader, row);
            assert.ok(body.messages[1].content.includes(row.context));
            await chat('reader/' + phase, body);
            await chat('reader/' + phase, body);
            await chat('judge/' + phase, {model: judgeModel});
            const {charges} = billingFor(db, run, phase);
            assert.equal(charges.length, 3);
            assert.ok(charges.every(r => r.calls === 1));
            const rate = rates[body.model];
            assert.equal(charges.find(r => r.phase === 'reader/' + phase).estimatedUSD,
                (16 * rate.input + 8 * rate.cached + 3 * rate.output) / 1e6);
        }
        return {...config, fixture: {l2Excerpts: row.l2Excerpts, tokens: row.tokens, observations: row.observations,
            reranker: reranker ? 'mock HTTP adapter' : row.reranker,
            ledger: row.ledger, billingChecks: readers.length}};
    } finally { db.close(); }
}

async function runTrack(config, data, runtime) {
    const {db, hardware} = runtime;
    const run = hash(config);
    const submit = hostedClient({key: process.env.OPENAI_API_KEY, db, run, concurrency: workers, signal,
        readerRetryCap: configs['gpt-5-mini'].max_completion_tokens});
    const chat = cachedChat(db, run, submit);
    const options = {...runtime, submit, observer: observer(runtime.observerCache, submit),
        vectorDb: join(cache, embeddingModel + '.sqlite')};
    let done = 0;
    const rows = await pool(data, workers, async raw => {
        signal.throwIfAborted();
        const key = 'scope/' + run;
        let row = db.get(key, raw.question_id);
        if (!row) {
            row = await retrieve(raw, config, options);
            db.put(key, raw.question_id, row);
        }
        if (++done % 25 === 0) console.error(config.track, 'retrieved', done + '/500');
        return row;
    });
    let estimatedUSD = 0;
    for (const reader of readers) {
        const billing = await score(reader, rows, data, config, {run, db, chat, hardware});
        if (reader === readers[0]) estimatedUSD += billing.sharedRetrievalUSD;
        estimatedUSD += billing.readerAndJudgeUSD;
    }
    console.log(config.track, 'estimated USD for selected readers including shared retrieval once', estimatedUSD.toFixed(4));
}

async function main() {
    const configurations = tracks.map(track => {
        const budgetTokens = Number(args['budget-tokens'] ?? budgets[track]);
        assert.ok(Number.isSafeInteger(budgetTokens) && budgetTokens > 0, 'Expected positive --budget-tokens');
        const hyper = track === 'hyper-v2';
        return {track, budgetTokens, l1BudgetRatio: hyper ? ratio : undefined, noFutureCutoff: true,
            datasetSha256: spec.sha256, contextTokenizer: 'o200k_base', embedding: embeddingModel,
            vectorSource: args['build-vectors'] ? 'stage7' : 'stage5-frozen', gpuRerank: !!args['gpu-rerank'],
            observerModel: hyper ? observerModel : null, structured: hyper, preserveListSummary: hyper,
            readerSystemSha256: sha256(systemPrompt)};
    });
    if (!args.preflight) assert.ok(process.env.OPENAI_API_KEY?.trim(), 'Set OPENAI_API_KEY for a paid run or use --preflight');
    const {data, missing, verified} = await checkAssets();
    if (args.preflight) {
        const reports = await pool(configurations, 1, smoke);
        console.log(JSON.stringify({offline: true, externalRequests: 0, official, verified, missing, inputsReady: !missing.length,
            datasetQuestions: data?.length ?? 0, readers, reasoningEffort: effort, gpuStarted: false, tracks: reports}, null, 2));
        return;
    }
    assert.ok(!missing.length, 'Missing Stage 7 inputs (see --help)\n' + missing.join('\n'));
    await verifyOfficial(officialDir);
    const source = await sourceManifest();
    const hardware = {}, runtime = {hardware};
    await mkdir(cache, {recursive: true});
    await mkdir(results, {recursive: true});
    let stop;
    try {
        if (args['gpu-rerank']) {
            process.chdir(root); // The shared CUDA launcher resolves its Python server relative to the repository.
            verified.cudaServerSha256 = await fileHash(join(root, 'src/adapters/qwen-reranker-server.py'));
            stop = await startReranker(hardware);
            const rank = createReranker({endpoint: rerankUrl + '/v1/rerank', timeoutMs: 180_000});
            let queue = Promise.resolve();
            runtime.reranker = input => {
                const job = queue.then(() => rank(input));
                queue = job.catch(() => {});
                return job;
            };
        }
        if (!args['build-vectors']) {
            verified.frozenVectorsSha256 = await fileHash(vectorPath);
            runtime.frozen = frozenVectors(vectorPath);
        }
        runtime.db = checkpoint(join(cache, 'checkpoints.sqlite'));
        if (tracks.includes('hyper-v2')) runtime.observerCache = new SQLiteAdapter(join(cache, 'observations.sqlite'));
        for (const config of configurations) {
            await runTrack({...config, sourceSha256: source.sha256, verified, node: process.version}, data, runtime);
        }
    } finally {
        try { await stop?.(); }
        finally {
            runtime.db?.close();
            runtime.frozen?.close();
            await runtime.observerCache?.close();
        }
    }
}

process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
try { await main(); }
finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
}
