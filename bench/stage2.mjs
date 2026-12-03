import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {health, rerankUrl, startReranker} from './cuda-reranker.mjs';
import {parseArgs} from 'node:util';
import {SQLiteAdapter} from '../src/core/node.mjs';
import {createReranker} from '../src/adapters/reranker.mjs';
import {connectModels, emptyUsage} from './models.mjs';
import {fileHash, root, sha256, sourceManifest, writeJson} from './files.mjs';
import {openEmbeddings} from './embeddings.mjs';
import {openStage1Pipeline, pipelineFor, stage1Cache, stage1Datasets} from './stage1-warm.mjs';
import {answerMessages, evaluateAnswer, failures, judgeMessages, judgeVerdict, percentiles, scoreboard} from './scoring.mjs';
import {loadStage2Dev} from './stage2-dev.mjs';
import {indexStage2, retrieveStage2, stages} from './stage2-retrieve.mjs';

const {values} = parseArgs({options: {workers: {type: 'string', default: '6'}, 'prepare-only': {type: 'boolean'},
    dataset: {type: 'string', multiple: true}, output: {type: 'string'}}});
const now = () => new Date().toISOString();
const config = {split: 'dev', k: 10, budgetTokens: 2000, contextTokenizer: 'o200k_base',
    datasets: values.dataset ?? stage1Datasets, workers: Number(values.workers), locomoQaPerCategory: 45,
    plannerMode: 'heuristic', stages};
assert.ok(Number.isInteger(config.workers) && config.workers >= 1 && config.workers <= 16);
assert.ok(config.datasets.length && new Set(config.datasets).size === config.datasets.length &&
    config.datasets.every(d => stage1Datasets.includes(d)));
const stage1File = join(root, 'bench/results/stage1-ablation.json');
const stage0File = join(root, 'bench/results/stage0-baseline.json');
const base = join(root, '.cache/bench/stage2');
const output = values.output ? resolve(values.output) : values['prepare-only'] ? join(base, 'prepare.json') :
    join(root, 'bench/results/stage2-ablation.json');
const source = await sourceManifest();
source.files['src/adapters/qwen-reranker-server.py'] = await fileHash(join(root, 'src/adapters/qwen-reranker-server.py'));
source.sha256 = sha256(JSON.stringify(source.files));
const report = {status: 'running', config, source, startedAt: now(), datasets: {}, rows: [], residency: {}};
const read = path => readFile(path, 'utf8').then(JSON.parse);

const requestKey = (phase, model, messages) => sha256(JSON.stringify([phase, model.digest, model.requestParams, messages]));
async function infer(rows, phase, models, cache) {
    const jobs = rows.flatMap((row, i) => (i % 2 ? stages.slice(1).reverse() : stages.slice(1)).filter(arm => row.methods[arm].qa !== false)
        .map(arm => [row, row.methods[arm]]));
    const inFlight = new Map();
    let next = 0, done = 0;
    await Promise.all(Array.from({length: config.workers}, async () => {
        while (next < jobs.length) {
            const [row, trial] = jobs[next++], usage = trial[phase + 'Usage'] = emptyUsage();
            const messages = phase === 'answer' ? answerMessages(row, trial) : judgeMessages(row, trial.answer.text);
            const key = requestKey(phase, models.metadata[phase], messages);
            const hit = await cache.transaction('readonly', tx => tx.get('qa', phase, key));
            if (hit) {
                trial[phase] = hit;
                trial[phase + 'Reuse'] = 'model-digest-params-exact-prompt';
            } else if (inFlight.has(key)) {
                trial[phase] = await inFlight.get(key);
                trial[phase + 'Reuse'] = 'in-flight-identical-prompt';
            } else {
                const work = (async () => {
                    const response = await models[phase](messages, usage);
                    if (phase === 'judge') assert.notEqual(judgeVerdict(response.text), null, 'Unparseable judge verdict');
                    await cache.transaction('readwrite', tx => tx.put('qa', phase, key, response));
                    return response;
                })();
                inFlight.set(key, work);
                try { trial[phase] = await work; } finally { inFlight.delete(key); }
            }
            if (phase === 'judge') {
                trial.judged = judgeVerdict(trial.judge.text);
                trial.failure = evaluateAnswer(row, trial);
            }
            if (++done % 100 === 0 || done === jobs.length) console.error(now(), phase, done + '/' + jobs.length);
        }
    }));
}

function longitudinal(rows, prior) {
    const map = new Map(rows.map(r => [r.dataset + '/' + r.id, r]));
    const paired = prior.rows.flatMap(r => {
        const current = map.get(r.dataset + '/' + r.id);
        if (!current) return [];
        assert.equal(r.split, 'dev');
        if (current.methods.S1.qa !== false) return [r];
        const methods = {};
        for (const [method, trial] of Object.entries(r.methods)) {
            const {judged, f1, strict, failure, answerUsage, judgeUsage, ...retrievalOnly} = trial;
            methods[method] = {...retrievalOnly, qa: false};
        }
        return [{...r, methods}];
    });
    return scoreboard(paired, ['MemoryEngine', 'Raw-RAG']);
}

function pairedAccuracy(rows, currentTrial, priorTrial) {
    let pairs = 0, gained = 0, lost = 0;
    for (const row of rows) {
        const after = currentTrial(row), before = priorTrial(row);
        if (after?.qa === false || before?.qa === false ||
            typeof after?.judged !== 'boolean' || typeof before?.judged !== 'boolean') continue;
        pairs++;
        if (after.judged && !before.judged) gained++;
        if (!after.judged && before.judged) lost++;
    }
    const n = gained + lost;
    let term = 2 ** -n, tail = term;
    for (let i = 1; i <= Math.min(gained, lost); i++) { term *= (n - i + 1) / i; tail += term; }
    return {pairs, gained, lost, delta: pairs ? (gained - lost) / pairs : null,
        mcnemarExactTwoSidedP: pairs ? Math.min(1, 2 * tail) : null};
}

let stopReranker, writers, vectors, qaCache;
try {
    const baseline = await read(stage1File);
    assert.equal(baseline.status, 'completed');
    assert.equal(baseline.config.locomoQaPerCategory, config.locomoQaPerCategory);
    assert.equal(baseline.config.budgetTokens, config.budgetTokens);
    assert.ok(baseline.rows.every(r => r.split === 'dev'));
    report.baseline = {stage1Group: 'D', stage1Sha256: await fileHash(stage1File), stage0Sha256: await fileHash(stage0File)};
    const frozenRows = new Map(baseline.rows.map(r => [r.dataset + '/' + r.id, r]));
    const models = await connectModels();
    report.models = models.metadata;
    for (const phase of ['answer','judge','embed']) {
        assert.equal(models.metadata[phase].digest, baseline.models[phase].digest);
        assert.deepEqual(models.metadata[phase].requestParams, baseline.models[phase].requestParams);
        assert.equal(models.metadata[phase].ollamaVersion, baseline.models[phase].ollamaVersion);
    }
    const residency = async phase => {
        const result = await fetch(new URL('/api/ps', models.metadata.answer.url)).then(r => r.json());
        report.residency[phase] = result.models.map(({name, size, size_vram, context_length}) => ({name, size, size_vram, context_length}));
    };
    report.gpu = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader'], {encoding: 'utf8'}).trim();
    writers = await openStage1Pipeline(models);
    assert.equal(writers.pipeline.id, baseline.pipeline.standard);
    assert.equal(writers.dense.id, baseline.pipeline.dense);
    const embedKey = sha256(JSON.stringify(models.metadata.embed));
    vectors = await openEmbeddings(models, join(root, '.cache/bench', 'embedding-' + embedKey + '.sqlite'), 96);
    report.embeddingCache = {initialVectorCount: vectors.initialRows, modelKey: embedKey};
    report.embedding = vectors.usage;
    const writerModules = ['anchors','branch-index','consolidation','derived','entity-graph','events','extraction',
        'lineage','materialize','model','reflector','sqlite','storage','text','vectors'];
    const writeFiles = Object.fromEntries(writerModules.map(name => [name, source.files['src/core/' + name + '.mjs']]));
    writeFiles.engineWriter = sha256((await readFile(join(root, 'src/core/engine.mjs'), 'utf8')).split('    async #readDerived')[0]);
    writeFiles.benchmarkWriter = sha256(indexStage2.toString());
    writeFiles.pipelineConfiguration = source.files['bench/stage1-warm.mjs'];
    const directory = join(base, 'indexes-' + sha256(JSON.stringify([writeFiles, writers.pipeline.id, embedKey])).slice(0, 24));
    const runKey = sha256(JSON.stringify([source.sha256, embedKey, report.baseline.stage1Sha256, config.budgetTokens])).slice(0,24);
    const checkpoint = join(base, 'retrieval-' + runKey);
    const ceUsage = {requests: 0, pairs: 0, inputTokens: 0};
    const reranker = Object.assign(createReranker({endpoint: rerankUrl + '/v1/rerank', timeoutMs: 60000,
        fetcher: async (url, params) => {
            const response = await fetch(url, params);
            if (response.ok) {
                const result = await response.clone().json();
                ceUsage.requests++; ceUsage.pairs += result.results.length;
                ceUsage.inputTokens += result.usage.total_tokens;
            }
            return response;
        }}), {usage: ceUsage});
    if (!values['prepare-only']) stopReranker = await startReranker(report);
    for (const name of config.datasets) {
        const {scopes, manifest} = await loadStage2Dev(name, baseline);
        const data = report.datasets[name] = {...manifest, scopes: []};
        for (const scope of scopes) {
            vectors.beginScope();
            const {file, stats, reused} = await indexStage2(name, scope, models, vectors, pipelineFor(scope, writers), directory, config.workers);
            data.scopes.push({id: scope.id, questions: scope.questions.length, events: scope.events.length, reusedIndex: reused, ...stats});
            if (values['prepare-only']) continue;
            const path = join(checkpoint, sha256(name + '/' + scope.id) + '.json');
            let rows = await read(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
            if (!rows) {
                rows = [];
                await retrieveStage2(name, scope, file, models, vectors, reranker, config, frozenRows, row => {
                    rows.push(row);
                    if (rows.length % 40 === 0) console.error(now(), name, scope.id, rows.length + '/' + scope.questions.length);
                });
                await writeJson(path, rows);
            }
            assert.equal(rows.length, scope.questions.length);
            report.rows.push(...rows);
            if (data.scopes.length === 1 || data.scopes.length % 5 === 0) console.error(now(), name, data.scopes.length + '/' + scopes.length);
        }
        console.error(now(), 'finished', name, data.scopes.length);
    }
    await residency('retrieval');
    if (!values['prepare-only']) {
        report.reranker.end = await health();
        await stopReranker(); stopReranker = undefined;
        qaCache = new SQLiteAdapter(join(stage1Cache, 'qa.sqlite'));
        for (const phase of ['answer','judge']) {
            await infer(report.rows, phase, models, qaCache);
            await residency(phase);
        }
        report.scoreboard = scoreboard(report.rows, stages);
        const old = await read(stage0File);
        report.longitudinal = longitudinal(report.rows, old);
        const previous = new Map(old.rows.filter(r => r.split === 'dev').map(r => [r.dataset + '/' + r.id,r]));
        const groups = [...Map.groupBy(report.rows, row => row.dataset),
            ...Map.groupBy(report.rows.filter(r => r.dataset === 'locomo'), row => row.category)];
        report.paired = Object.fromEntries(groups.map(([key, rows]) => [key, Object.fromEntries(
            ['S1','MemoryEngine','Raw-RAG'].map(method => [method, pairedAccuracy(rows, r => r.methods['S2-D'],
                r => method === 'S1' ? r.methods.S1 : previous.get(r.dataset + '/' + r.id)?.methods[method])]))]));
        report.topFailures = failures(report.rows, 5, ['S2-D']);
        report.latency = Object.fromEntries(stages.map(stage => {
            const trials = report.rows.map(r => r.methods[stage]);
            return [stage, {retrievalMs: percentiles(trials.map(t => t.retrievalMs)),
                withRerankerMs: percentiles(trials.map(t => t.withRerankerMs ?? t.retrievalMs)),
                rerankMs: percentiles(trials.map(t => t.rerankMs ?? 0))}];
        }));
    }
    report.status = values['prepare-only'] ? 'indices-prepared' : 'completed';
} catch (e) {
    report.status = 'failed'; report.error = e.stack; process.exitCode = 1; console.error(e);
} finally {
    if (stopReranker) await stopReranker();
    await writers?.cache.close();
    vectors?.close();
    await qaCache?.close();
    report.finishedAt = now();
    report.durationMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
    await writeJson(output, report);
    console.log(report.status, output);
}
