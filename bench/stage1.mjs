import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rmdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {SQLiteAdapter} from '../src/core/sqlite.mjs';
import {consolidationUsage} from '../src/core/consolidation.mjs';
import {loadDataset} from './data.mjs';
import {openEmbeddings} from './embeddings.mjs';
import {fileHash, root, sha256, sourceManifest, writeJson} from './files.mjs';
import {addUsage, connectModels, emptyUsage} from './models.mjs';
import {answerMessages, evaluateAnswer, failures, judgeMessages, judgeVerdict, percentiles, scoreboard} from './scoring.mjs';
import {groups, retrieveStage1Scope} from './stage1-retrieve.mjs';
import {openStage1Pipeline, pipelineFor, stage1Cache, stage1Datasets, warmExtractions, warmLedger} from './stage1-warm.mjs';

const arms = Object.keys(groups), now = () => new Date().toISOString();
const baselineFile = join(root, 'bench/results/stage0-baseline.json');
const {values} = parseArgs({options: {dataset: {type: 'string', multiple: true}, output: {type: 'string'},
    workers: {type: 'string', default: '4'}, 'locomo-qa-per-category': {type: 'string', default: '0'},
    'max-windows-per-scope': {type: 'string'}, 'skip-prewarm': {type: 'boolean'}}});
const config = {split: 'dev', datasets: [...new Set(values.dataset ?? stage1Datasets)], k: 10, budgetTokens: 2000,
    contextTokenizer: 'o200k_base', workers: +values.workers, locomoQaPerCategory: +values['locomo-qa-per-category'],
    maxWindowsPerScope: values['max-windows-per-scope'] === undefined ? undefined : +values['max-windows-per-scope'],
    prewarm: !values['skip-prewarm']};
assert.ok(config.datasets.every(name => stage1Datasets.includes(name)), 'Stage 1 accepts Dev datasets only');
assert.ok(Number.isInteger(config.workers) && config.workers > 0 && config.workers <= 16, 'Invalid worker count');
assert.ok(Number.isSafeInteger(config.locomoQaPerCategory) && config.locomoQaPerCategory >= 0, 'Invalid QA cap');
assert.ok(config.maxWindowsPerScope === undefined || Number.isSafeInteger(config.maxWindowsPerScope) && config.maxWindowsPerScope > 0,
    'Invalid consolidation window cap');

async function gpuResidency(report, key) {
    const url = new URL('/api/ps', report.models.answer.url);
    const result = await fetch(url, {signal: AbortSignal.timeout(5000)}).then(response => response.json()).catch(() => ({}));
    report.residency[key] = (result.models ?? []).map(({name, size, size_vram, context_length}) => ({name, size, size_vram, context_length}));
}

function selectQa(rows) {
    const locomo = rows.filter(row => row.dataset === 'locomo');
    if (!config.locomoQaPerCategory) return;
    for (const group of Map.groupBy(locomo, row => row.category).values()) {
        group.sort((a, b) => sha256('stage1-dev-qa-v1\0' + a.id).localeCompare(sha256('stage1-dev-qa-v1\0' + b.id)));
        for (const row of group.slice(config.locomoQaPerCategory)) for (const arm of arms) row.methods[arm].qa = false;
    }
}

const requestKey = (phase, model, messages) => sha256(JSON.stringify([phase, model.digest, model.requestParams, messages]));

function baselineResponses(baseline, metadata) {
    const seen = new Map();
    for (const row of baseline.rows) {
        if (row.split !== 'dev') continue;
        const trial = row.methods.MemoryEngine;
        for (const phase of ['answer', 'judge']) {
            if (baseline.models[phase].digest !== metadata[phase].digest || !trial[phase] || trial[phase + 'Error']) continue;
            const messages = phase === 'answer' ? answerMessages(row, trial) : judgeMessages(row, trial.answer.text);
            seen.set(requestKey(phase, baseline.models[phase], messages), trial[phase]);
        }
    }
    return seen;
}

async function infer(rows, models, phase, cache, baseline) {
    const jobs = rows.flatMap((row, index) => (index % 2 ? [...arms].reverse() : arms)
        .flatMap(arm => row.methods[arm].qa === false ? [] : [[row, row.methods[arm]]]));
    const inFlight = new Map();
    let done = 0, next = 0;
    await Promise.all(Array.from({length: config.workers}, async () => {
        while (next < jobs.length) {
            const [row, trial] = jobs[next++], usage = trial[phase + 'Usage'] = emptyUsage();
            try {
                if (phase === 'judge' && !trial.answer) { trial.judged = null; continue; }
                const messages = phase === 'answer' ? answerMessages(row, trial) : judgeMessages(row, trial.answer.text);
                const key = requestKey(phase, models.metadata[phase], messages);
                let response = baseline.get(key), origin = response && 'stage0-dev-exact-prompt';
                if (!response) {
                    response = await cache.transaction('readonly', tx => tx.get('qa', phase, key));
                    if (response) origin = 'stage1-cache';
                }
                if (!response) {
                    const pending = inFlight.get(key);
                    if (pending) {
                        response = await pending;
                        origin = 'stage1-coalesced';
                    } else {
                        const work = models[phase](messages, usage);
                        inFlight.set(key, work);
                        try {
                            response = await work;
                            if (phase === 'answer' || judgeVerdict(response.text) !== null) {
                                await cache.transaction('readwrite', tx => tx.put('qa', phase, key, response));
                            }
                        } finally { inFlight.delete(key); }
                    }
                }
                trial[phase] = response;
                if (origin) trial[phase + 'Reuse'] = origin;
                if (phase === 'judge') trial.judged = judgeVerdict(response.text);
            } catch (error) {
                trial[phase + 'Error'] = error.message;
                if (phase === 'judge') trial.judged = null;
            } finally {
                if (++done % 100 === 0 || done === jobs.length) console.error(now(), phase, done + '/' + jobs.length);
            }
        }
    }));
}

function summarizeCosts(datasets, extraction, rows) {
    function total(items, blank) {
        const sum = blank();
        for (const item of items) addUsage(sum, item);
        return sum;
    }
    return Object.fromEntries(Object.entries(datasets).map(([name, {scopes}]) => [name,
        Object.fromEntries(arms.map(arm => {
            const attempts = scopes.map(scope => scope.methods[arm]);
            const cold = arm === 'A' ? [] : Object.values(extraction?.datasets[name]?.scopes ?? {}).map(scope => scope.usage);
            const writes = total(attempts.map(row => row.writeLlm), consolidationUsage);
            const shared = total(cold, consolidationUsage);
            const trials = rows.filter(row => row.dataset === name).map(row => row.methods[arm]);
            const used = phase => Object.fromEntries([...Map.groupBy(trials.filter(row => row[phase + 'Reuse']), row => row[phase + 'Reuse'])]
                .map(([reason, items]) => [reason, items.length]));
            return [arm, {writeLlm: writes, sharedPrewarm: shared, pendingWindows: attempts.reduce((n, row) => n + row.pendingWindows, 0),
                writeMs: percentiles(attempts.map(row => row.writeMs)), consolidationMs: percentiles(attempts.map(row => row.consolidationMs)),
                sqliteBytes: attempts.reduce((n, row) => n + row.sqliteBytes, 0),
                derived: Object.fromEntries(['units', 'summaries', 'entities', 'relations', 'graphClosures'].map(key =>
                    [key, attempts.reduce((n, row) => n + row.derived[key], 0)])),
                answerReuse: used('answer'), judgeReuse: used('judge')}];
        }))]));
}

const report = {version: 1, status: 'running', startedAt: now(), config, source: await sourceManifest(),
    node: process.version, datasets: {}, rows: [], residency: {}};
const output = resolve(values.output ?? join(root, 'bench/results/stage1-ablation.json'));
let directory, storage, embeddings, qaCache, extraction;
try {
    const models = await connectModels();
    report.models = models.metadata;
    for (const [phase, model] of Object.entries({answer: 'qwen2.5:7b', judge: 'gemma3:4b', embed: 'qwen3-embedding:0.6b'})) {
        assert.equal(report.models[phase].requestedModel, model);
        assert.ok(report.models[phase].digest && report.models[phase].ollamaVersion, 'Use the local Ollama GPU track');
    }
    assert.ok(!models.rerank, 'Stage 1 uses Stage 0 ranking settings');
    try { report.gpu = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader'], {encoding: 'utf8'}).trim(); }
    catch { report.gpu = null; }
    const writers = await openStage1Pipeline(models);
    storage = writers.cache;
    report.pipeline = {standard: writers.pipeline.id, dense: writers.dense.id, denseThresholdCharacters: 120_000};
    if (config.prewarm) {
        assert.equal(config.maxWindowsPerScope, undefined, 'Use --skip-prewarm with a bounded write run');
        extraction = await warmExtractions(config.datasets, writers, config);
        await gpuResidency(report, 'extraction');
    } else {
        const ledger = await readFile(warmLedger, 'utf8').then(JSON.parse).catch(() => null);
        if (ledger?.pipeline === writers.pipeline.id) extraction = ledger;
    }
    const embedKey = sha256(JSON.stringify(models.metadata.embed));
    embeddings = await openEmbeddings(models, join(root, '.cache/bench', 'embedding-' + embedKey + '.sqlite'), 96);
    report.embeddingCache = {initialVectorCount: embeddings.initialRows};
    report.embedding = embeddings.usage;
    qaCache = new SQLiteAdapter(join(stage1Cache, 'qa.sqlite'));
    directory = await mkdtemp(join(stage1Cache, 'work-'));
    const checkpoint = join(stage1Cache, 'retrieval-' + sha256(JSON.stringify([report.source.sha256,
        report.pipeline, config.maxWindowsPerScope, report.models.embed.digest])).slice(0, 24));
    await mkdir(checkpoint, {recursive: true});
    for (const name of config.datasets) {
        const {scopes, manifest} = await loadDataset(name, 'dev');
        const dataset = report.datasets[name] = {...manifest, scopes: []};
        for (const scope of scopes) {
            const path = join(checkpoint, sha256(name + '/' + scope.id) + '.json');
            let result = await readFile(path, 'utf8').then(JSON.parse).catch(error => {
                if (error.code !== 'ENOENT') throw error;
            });
            if (!result) {
                result = await retrieveStage1Scope(name, scope, models, embeddings, pipelineFor(scope, writers), directory, config);
                await writeJson(path, result);
            }
            report.rows.push(...result.rows);
            dataset.scopes.push({id: scope.id, events: scope.events.length, questions: result.rows.length, ...scope.audit, methods: result.stats});
            if (dataset.scopes.length === 1 || dataset.scopes.length % 5 === 0) console.error(now(), 'retrieved', name, dataset.scopes.length);
        }
        dataset.questions = dataset.scopes.reduce((n, scope) => n + scope.questions, 0);
        console.error(now(), 'retrieval completed', name, dataset.questions);
    }
    await gpuResidency(report, 'embedding');
    selectQa(report.rows);
    report.baseline = {file: 'bench/results/stage0-baseline.json', sha256: await fileHash(baselineFile)};
    const original = baselineResponses(JSON.parse(await readFile(baselineFile, 'utf8')), models.metadata);
    await infer(report.rows, models, 'answer', qaCache, original);
    await gpuResidency(report, 'reader');
    await infer(report.rows, models, 'judge', qaCache, original);
    await gpuResidency(report, 'judge');
    for (const row of report.rows) for (const arm of arms) {
        const trial = row.methods[arm];
        if (trial.qa !== false) trial.failure = evaluateAnswer(row, trial);
    }
    report.scoreboard = scoreboard(report.rows, arms);
    report.costs = summarizeCosts(report.datasets, extraction, report.rows);
    report.topFailures = failures(report.rows, 5, ['D']);
    report.extraction = extraction ? {...extraction, datasets: Object.fromEntries(Object.entries(extraction.datasets)
        .filter(([name]) => config.datasets.includes(name)))} : null;
    report.status = report.rows.some(row => arms.some(arm => row.methods[arm].failure === 'model-or-judge-error')) ?
        'completed-with-errors' : 'completed';
    if (report.status !== 'completed') process.exitCode = 1;
} catch (error) {
    report.status = 'failed';
    report.error = error.message;
    process.exitCode = 1;
    console.error(error);
} finally {
    embeddings?.close();
    await storage?.close();
    await qaCache?.close();
    if (directory) await rmdir(directory);
    report.finishedAt = now();
    report.durationMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
    await writeJson(output, report);
    console.log(report.status, output);
}
