import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {ConsolidationPipeline, consolidationUsage} from '../src/core/consolidation.mjs';
import {canRead} from '../src/core/model.mjs';
import {SQLiteAdapter} from '../src/core/sqlite.mjs';
import {serialQueue} from '../src/core/storage.mjs';
import {benchmarkPrincipal, loadDataset} from './data.mjs';
import {root, writeJson} from './files.mjs';
import {connectModels} from './models.mjs';

export const stage1Datasets = ['bitemporal-updates', 'locomo', 'zh-cross-event', 'zh-paraphrases', 'longmemeval'];
export const stage1Cache = join(root, '.cache', 'bench', 'stage1');
export const warmLedger = join(stage1Cache, 'extraction-ledger.json');

export async function openStage1Pipeline(models, {sample = false} = {}) {
    const {requestedModel, digest, ollamaVersion} = models.metadata.answer;
    assert.ok(digest && ollamaVersion, 'Stage 1 requires local Ollama with model digests');
    await mkdir(stage1Cache, {recursive: true});
    const cache = new SQLiteAdapter(join(stage1Cache, 'extractions.sqlite'));
    const extract = sample ? async input => {
        const result = await models.extract(input);
        console.log(JSON.stringify({sampleResponse: result}));
        return result;
    } : models.extract;
    const options = {cache: sample ? undefined : cache, extract, modelKey: JSON.stringify([requestedModel, digest, ollamaVersion])};
    const pipeline = new ConsolidationPipeline({...options, maxCharacters: 10_000, maxTurns: 44, maxTokens: 768, maxAssistantCharacters: 640});
    const dense = new ConsolidationPipeline({...options, maxCharacters: 14_000, maxTurns: 92, maxTokens: 608,
        maxAssistantCharacters: 192, maxUserCharacters: 440, maxUnits: 4});
    return {pipeline, dense, cache};
}

export const pipelineFor = (scope, {pipeline, dense}) =>
    scope.events.reduce((sum, event) => sum + event.text.length, 0) > 120_000 ? dense : pipeline;

export function visibleEvents(events) {
    return events.filter(event => canRead({...event, visibility: event.visibility ?? 'public'}, benchmarkPrincipal));
}

export async function warmExtractions(names, writers, {workers = 4, sample = 0} = {}) {
    let ledger = sample ? null : await readFile(warmLedger, 'utf8').then(JSON.parse).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (ledger?.pipeline !== writers.pipeline.id) ledger = {pipeline: writers.pipeline.id, datasets: {}, startedAt: new Date().toISOString()};
    for (const name of names) {
        const {scopes, manifest} = await loadDataset(name, 'dev');
        const dataset = ledger.datasets[name] ??= {manifest, scopes: {}};
        const save = serialQueue(), queue = [];
        let complete = 0, cursor = 0;
        for (const scope of scopes) {
            const pipeline = pipelineFor(scope, writers);
            const events = visibleEvents(scope.events);
            const windows = scope.stagedWrites ? events.flatMap(event => pipeline.plan([event])) : pipeline.plan(events);
            if (!sample && dataset.scopes[scope.id]?.windows === windows.length &&
                (dataset.scopes[scope.id].writer ?? writers.pipeline.id) === pipeline.id) {
                complete++;
                continue;
            }
            const selected = sample ? windows.slice(0, sample) : windows;
            const job = {id: scope.id, pipeline, count: selected.length, todo: selected.length, usage: consolidationUsage(), start: null};
            if (!selected.length) dataset.scopes[scope.id] = {writer: pipeline.id, windows: 0, usage: job.usage, wallMs: 0};
            queue.push(...selected.map(window => ({job, window})));
            if (sample) break;
        }
        const workersDone = await Promise.allSettled(Array.from({length: workers}, async () => {
            while (cursor < queue.length) {
                const {job, window} = queue[cursor++];
                job.start ??= performance.now();
                const result = await job.pipeline.prepare(window, {usage: job.usage});
                if (sample) console.log(JSON.stringify({name, scope: job.id, result: result.result}));
                if (--job.todo) continue;
                const record = {writer: job.pipeline.id, windows: job.count, usage: job.usage, wallMs: performance.now() - job.start};
                if (sample) console.log(JSON.stringify({name, scope: job.id, ...record}));
                else await save(async () => {
                    dataset.scopes[job.id] = record;
                    await writeJson(warmLedger, ledger);
                    console.error(new Date().toISOString(), 'extraction', name, ++complete, job.id,
                        job.count, job.usage.calls, job.usage.outputTokens);
                });
            }
        }));
        const error = workersDone.find(result => result.status === 'rejected');
        if (error) throw error.reason;
    }
    return ledger;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const {values} = parseArgs({options: {dataset: {type: 'string', multiple: true}, workers: {type: 'string', default: '4'},
        sample: {type: 'string', default: '0'}}});
    const names = values.dataset ?? stage1Datasets;
    for (const name of names) assert.ok(stage1Datasets.includes(name), 'Stage 1 accepts Dev datasets only');
    const models = await connectModels();
    const writers = await openStage1Pipeline(models, {sample: !!+values.sample});
    try { await warmExtractions(names, writers, {workers: +values.workers, sample: +values.sample}); }
    finally { await writers.cache.close(); }
}
