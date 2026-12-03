import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, rmdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {datasets, loadDataset} from './data.mjs';
import {openEmbeddings} from './embeddings.mjs';
import {root, sha256, sourceManifest, writeJson} from './files.mjs';
import {connectModels, emptyUsage} from './models.mjs';
import {methods, retrieveScope} from './retrieve.mjs';
import {answerMessages, evaluateAnswer, evaluateRetrieval, failures, judgeMessages, judgeVerdict, scoreboard} from './scoring.mjs';

const {values} = parseArgs({options: {
    dev: {type: 'boolean'}, holdout: {type: 'boolean'}, full: {type: 'boolean'},
    'zh-full': {type: 'boolean'}, inspect: {type: 'boolean'}, 'embed-cache': {type: 'boolean'}, help: {type: 'boolean'},
    dataset: {type: 'string', multiple: true}, budget: {type: 'string', default: '2000'}, k: {type: 'string', default: '10'},
    workers: {type: 'string', default: '2'}, 'embed-batch': {type: 'string', default: '96'},
    output: {type: 'string'}
}});

function integer(value, name, max) {
    assert.match(value, /^[1-9]\d*$/, name + ' must be a positive integer');
    const n = Number(value);
    assert.ok(n <= max, name + ' must be at most ' + max);
    return n;
}

function options() {
    const splits = ['dev', 'holdout', 'full'].filter(split => values[split]);
    assert.ok(splits.length <= 1, 'Specify at most one of --dev, --holdout or --full');
    const chosen = [...new Set(values.dataset ?? Object.keys(datasets))];
    for (const name of chosen) assert.ok(Object.hasOwn(datasets, name), 'Unknown dataset: ' + name);
    return {split: splits[0] ?? 'dev', zhFull: !!values['zh-full'], datasets: chosen,
        budgetTokens: integer(values.budget, '--budget', 128_000), k: integer(values.k, '--k', 24),
        workers: integer(values.workers, '--workers', 32), embedBatch: integer(values['embed-batch'], '--embed-batch', 512),
        embedCache: !!values['embed-cache'], contextTokenizer: 'o200k_base'};
}

function datasetSplit(config, dataset) {
    return config.zhFull && dataset.startsWith('zh-') ? 'full' : config.split;
}

async function inspect(config) {
    const result = {};
    for (const name of config.datasets) {
        const {scopes, manifest} = await loadDataset(name, datasetSplit(config, name));
        const splits = {}, seen = new Set();
        let emptyHistories = 0, futureSessions = 0, futureGoldQuestions = 0;
        for (const {events, questions, audit} of scopes) {
            if (!events.length) emptyHistories++;
            futureSessions += audit?.futureSessions ?? 0;
            for (const q of questions) {
                assert.ok(!seen.has(q.id), 'Duplicate question ' + q.id);
                seen.add(q.id);
                const counts = splits[q.split] ??= {};
                counts[q.category] = (counts[q.category] ?? 0) + 1;
                if (q.futureGold?.length) futureGoldQuestions++;
            }
        }
        result[name] = {...manifest, questions: seen.size, counts: splits, emptyHistories, futureSessions, futureGoldQuestions};
    }
    return result;
}

function usageDelta(usage, before) {
    return Object.fromEntries(Object.entries(usage).map(([phase, counters]) => [phase,
        Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, value - before[phase][key]]))]));
}

function stamp() { return new Date().toISOString(); }

async function retrieve(report, config, models, embeddings, directory) {
    for (const dataset of config.datasets) {
        const {scopes, manifest} = await loadDataset(dataset, datasetSplit(config, dataset));
        const meta = report.datasets[dataset] = {...manifest, scopes: []};
        const before = structuredClone(embeddings.usage);
        let count = 0;
        for (const scope of scopes) {
            const {events, questions} = scope;
            const queries = questions.map(({text, questionTime}) => ({text, questionTime}));
            const {rows: retrieved, stats, visibleEvents} = await retrieveScope(events, queries, models, embeddings,
                directory, config.k);
            const rows = questions.map(({text, ...question}, index) => ({...question, question: text,
                dataset, scopeId: scope.id,
                methods: Object.fromEntries(methods.map(method => [method,
                    evaluateRetrieval(dataset, scope, question, retrieved[index][method], config.budgetTokens)]))}));
            report.rows.push(...rows);
            meta.scopes.push({id: scope.id, split: rows[0].split, events: events.length, visibleEvents, ...scope.audit, methods: stats});
            count += questions.length;
            if (meta.scopes.length === 1 || meta.scopes.length % 5 === 0) {
                console.error('[' + stamp() + '] ' + dataset + ' ' + manifest.split + ': ' + meta.scopes.length +
                    ' scopes, ' + count + ' questions retrieved');
            }
        }
        meta.questions = count;
        meta.embedding = usageDelta(embeddings.usage, before);
        console.error('[' + stamp() + '] ' + dataset + ': completed retrieval for ' + count + ' questions');
    }
}

function jobList(rows) {
    return rows.flatMap((row, i) => (i % 2 ? [...methods].reverse() : methods).map(method => [row, row.methods[method]]));
}

async function inference(rows, workers, models, phase) {
    const jobs = jobList(rows);
    let next = 0, done = 0;
    console.error('[' + stamp() + '] Starting ' + phase + ' for ' + jobs.length + ' responses');
    await Promise.all(Array.from({length: workers}, async () => {
        while (next < jobs.length) {
            const [row, trial] = jobs[next++];
            const usage = trial[phase + 'Usage'] = emptyUsage();
            try {
                if (phase === 'answer') trial.answer = await models.answer(answerMessages(row, trial), usage);
                else if (trial.answer && !trial.answerError) {
                    trial.judge = await models.judge(judgeMessages(row, trial.answer.text), usage);
                    trial.judged = judgeVerdict(trial.judge.text);
                } else trial.judged = null;
            } catch (error) {
                trial[phase + 'Error'] = error.message;
                if (phase === 'judge') trial.judged = null;
            }
            done++;
            if (done % 100 === 0 || done === jobs.length) console.error('[' + stamp() + '] ' + phase + ' ' + done + '/' + jobs.length);
        }
    }));
}

async function run(config) {
    const started = performance.now(), startedAt = stamp();
    const name = config.split + '-' + startedAt.replace(/[:.]/g, '-');
    const output = resolve(values.output ?? join(root, 'bench/results', name + '.json'));
    const report = {version: 1, status: 'running', startedAt, config, node: process.version, platform: process.platform,
        source: await sourceManifest(), datasets: {}, rows: []};
    let embeddings, directory;
    try {
        const models = await connectModels();
        report.models = models.metadata;
        const cache = join(root, '.cache', 'bench');
        await mkdir(cache, {recursive: true});
        directory = await mkdtemp(join(cache, 'run-'));
        const embedKey = sha256(JSON.stringify(models.metadata.embed));
        if (config.embedCache) assert.ok(models.metadata.embed.digest, 'Set the embedding model digest before using a persistent cache');
        embeddings = await openEmbeddings(models, config.embedCache ?
            join(cache, 'embedding-' + embedKey + '.sqlite') : join(directory, 'embeddings.sqlite'), config.embedBatch);
        report.embedding = embeddings.usage;
        report.embeddingCache = {persistent: config.embedCache, initialVectorCount: embeddings.initialRows};
        await retrieve(report, config, models, embeddings, directory);
        await inference(report.rows, config.workers, models, 'answer');
        await inference(report.rows, config.workers, models, 'judge');
        for (const row of report.rows) for (const method of methods) {
            const trial = row.methods[method];
            trial.failure = evaluateAnswer(row, trial);
        }
        report.scoreboard = scoreboard(report.rows);
        report.topFailures = failures(report.rows);
        report.status = report.rows.some(row => methods.some(method => row.methods[method].failure === 'model-or-judge-error')) ?
            'completed-with-errors' : 'completed';
        if (report.status !== 'completed') process.exitCode = 1;
    } catch (error) {
        report.error = error.message;
        report.status = 'failed';
        process.exitCode = 1;
        console.error(error);
    } finally {
        embeddings?.close();
        if (directory) {
            const temp = join(directory, 'embeddings.sqlite');
            await rm(temp, {force: true});
            await rmdir(directory);
        }
        report.finishedAt = stamp();
        report.durationMs = performance.now() - started;
        await writeJson(output, report);
        console.log(report.status, output);
    }
}

if (values.help) {
    console.log('npm run benchmark -- [--dev|--holdout|--full] [--zh-full] [--dataset NAME] [--inspect]\n' +
        '  [--budget 2000] [--k 10] [--workers 2] [--embed-batch 96] [--embed-cache] [--output FILE]');
} else if (values.inspect) {
    const result = await inspect(options());
    if (values.output) await writeJson(resolve(values.output), result);
    else console.log(JSON.stringify(result, null, 2));
} else {
    await run(options());
}
