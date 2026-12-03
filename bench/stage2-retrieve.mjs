import assert from 'node:assert/strict';
import {mkdir, readFile, rename, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {consolidationUsage} from '../src/core/consolidation.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {addUsage} from './models.mjs';
import {sha256, writeJson} from './files.mjs';
import {evaluateRetrieval, packContext} from './scoring.mjs';
import {packLayered} from './stage1-retrieve.mjs';
import {visibleEvents} from './stage1-warm.mjs';

export const stages = ['S1', 'S2-A', 'S2-B', 'S2-C', 'S2-D'];
const acl = {principal: benchmarkPrincipal};

export async function indexStage2(name, scope, models, embeddings, pipeline, directory, workers) {
    await mkdir(directory, {recursive: true});
    const stem = join(directory, sha256(JSON.stringify([name, scope.id, scope.events]))), file = stem + '.sqlite';
    const receipt = stem + '.json';
    const existing = await readFile(receipt, 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (existing && (await stat(file)).size === existing.sqliteBytes) return {file, stats: existing, reused: true};
    const temporary = stem + '-' + process.pid + '.sqlite';
    await rm(temporary, {force: true});
    const storage = new SQLiteAdapter(temporary), writeLlm = consolidationUsage();
    let clock = scope.events.length ? Math.max(...scope.events.map(e => e.occurredAt)) : (scope.questions[0]?.questionTime ?? 0);
    const engine = new MemoryEngine({storage, clock: () => clock, pipeline, mode: 'full',
        encoder: {id: embeddings.id, passages: texts => embeddings.vectors(texts, 'write')}});
    const start = performance.now(), derived = {units: 0, summaries: 0, entities: 0, relations: 0, graphClosures: 0};
    const before = structuredClone(embeddings.usage.write);
    async function integrate() {
        const result = await engine.consolidate({...acl, level: 'graph', concurrency: workers});
        assert.equal(result.pendingWindows, 0, 'Incomplete write');
        addUsage(writeLlm, result.usage);
        for (const key of Object.keys(derived)) derived[key] += result[key].length;
    }
    try {
        if (scope.stagedWrites) {
            for (const event of scope.events) {
                clock = event.occurredAt;
                await engine.ingest(event, acl);
                await integrate();
            }
        } else {
            await engine.ingest(scope.events, acl);
            await integrate();
        }
        while (await engine.indexPending({...acl, batchSize: 256})) { /* Drain the incremental queue. */ }
    } finally { await storage.close(); }
    await rename(temporary, file);
    const stats = {writeLlm, derived, writeMs: performance.now() - start, sqliteBytes: (await stat(file)).size,
        embedding: Object.fromEntries(Object.entries(embeddings.usage.write).map(([k,v]) => [k, v - before[k]]))};
    await writeJson(receipt, stats);
    return {file, stats, reused: false};
}

export async function retrieveStage2(name, scope, file, models, embeddings, reranker, config, frozenRows, onQuestion) {
    const active = new Map(visibleEvents(scope.events).map(e => [e.id, e]));
    const originalQueries = [...new Set(scope.questions.map(q => q.text))];
    await embeddings.vectors(originalQueries.map(models.embeddingInput), 'query');
    const storage = new SQLiteAdapter(file);
    let embeddingMs = 0, queue = [];
    const query = text => new Promise((resolve, reject) => {
        queue.push({text, resolve, reject});
        if (queue.length !== 1) return;
        queueMicrotask(async () => {
            const batch = queue;
            queue = [];
            const start = performance.now();
            try {
                const result = await embeddings.vectors(batch.map(job => models.embeddingInput(job.text)), 'query');
                batch.forEach((job, i) => job.resolve(result[i]));
            } catch (error) { batch.forEach(job => job.reject(error)); }
            finally { embeddingMs += performance.now() - start; }
        });
    });
    const clock = scope.events.length ? Math.max(...scope.events.map(e => e.occurredAt)) : (scope.questions[0]?.questionTime ?? 0);
    const engine = new MemoryEngine({storage, mode: 'full', clock: () => clock,
        encoder: {id: embeddings.id, query}, reranker});
    try {
        for (const question of scope.questions) {
            const baseline = frozenRows.get(name + '/' + question.id);
            assert.ok(baseline?.question === question.text && baseline.reference === question.reference);
            assert.deepEqual(baseline.gold, question.gold);
            const trials = {S1: baseline.methods.D};
            for (const stage of stages.slice(1)) {
                embeddingMs = 0;
                const counter = {...reranker.usage};
                const begin = performance.now(), dynamic = stage === 'S2-D';
                const pack = await engine.recall(question.text, {...acl, retrievalStage: stage, asOf: question.questionTime,
                    queryTime: question.questionTime, knownAt: question.knownAt, adaptive: false,
                    limit: config.k, ...(dynamic ? {budgetTokens: config.budgetTokens, countTokens} : {budget: config.k * 1280})});
                const wallMs = performance.now() - begin;
                const {trace} = pack;
                assert.notEqual(trace.semantic, 'unavailable', 'An embedding request failed');
                if (stage === 'S2-C' || stage === 'S2-D') assert.equal(trace.reranker, 'custom', 'CUDA rerank failed: ' + question.id);
                const delivered = dynamic ? [...pack.l2Evidence, ...pack.historicalStates.filter(row => row.sourceId && row.text)] :
                    pack.l2Evidence;
                const evidence = delivered.map(row => {
                    const event = active.get(row.sourceId);
                    assert.ok(event && event.text.slice(row.start, row.end) === row.text &&
                        (event.occurredAt <= question.questionTime || question.knownAt !== undefined && row.ingestedAt <= question.knownAt),
                    'Inaccessible or nonverbatim excerpt');
                    return {...row, sessionId: event.sessionId};
                });
                const context = dynamic ? {layered: pack.contextText, indices: evidence.map((_, i) => i), tokens: countTokens(pack.contextText),
                    bytes: Buffer.byteLength(pack.contextText), anchoredCount: pack.memoryUnits.filter(r => r.eventTime).length} :
                    packLayered(pack, evidence, config.budgetTokens, question.text) ?? packContext(evidence, config.budgetTokens);
                assert.ok(context.tokens <= config.budgetTokens, 'Over-budget reader context');
                const primaryEvidence = (trace.primarySourceIds ?? evidence.map(e => e.sourceId)).slice(0, config.k).map(sourceId => {
                    const event = active.get(sourceId);
                    assert.ok(event, 'Primary source is inaccessible');
                    return {sourceId, sessionId: event.sessionId};
                });
                const rerankMs = trace.rerankMs ?? 0;
                trials[stage] = evaluateRetrieval(name, scope, question, {evidence, primaryEvidence, trace, context,
                    rerankerUsage: Object.fromEntries(Object.entries(reranker.usage).map(([k,v]) => [k,v-counter[k]])),
                    retrievalMs: Math.max(0, wallMs - embeddingMs - rerankMs), withRerankerMs: Math.max(0, wallMs - embeddingMs),
                    rerankMs, embeddingMs, wallMs, ...(baseline.methods.D.qa === false && {qa: false})}, config.budgetTokens);
            }
            await onQuestion({...baseline, methods: trials});
        }
    } finally { await storage.close(); }
}
