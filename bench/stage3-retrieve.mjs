import assert from 'node:assert/strict';
import {stat, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {packVector} from '../src/core/vectors.mjs';
import {reflectPack, reflectionContext} from '../src/core/reflect.mjs';
import {assessAbstention} from '../src/core/abstention.mjs';
import {RawRag} from './raw-rag.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {evaluateRetrieval} from './scoring.mjs';
import {visibleEvents} from './stage1-warm.mjs';
import {protocol} from './stage3-protocol.mjs';

export async function runScope({name, scope, file, models, embeddings, reranker, devRows, rawControl, directory, qaIds}) {
    const active = new Map(visibleEvents(scope.events).map(e => [e.id,e]));
    const storage = new SQLiteAdapter(file);
    const rawFile = join(directory, 'raw-' + process.pid + '.sqlite');
    let raw, embeddingMs = 0, pendingEmbeddings = 0, embeddingStart = 0;
    const vector = async text => {
        if (!pendingEmbeddings++) embeddingStart = performance.now();
        try { return (await embeddings.vectors([models.embeddingInput(text)], 'query'))[0]; }
        finally { if (!--pendingEmbeddings) embeddingMs += performance.now()-embeddingStart; }
    };
    const clock = scope.events.length ? Math.max(...scope.events.map(e => e.occurredAt)) : (scope.questions[0]?.questionTime ?? 0);
    const engine = new MemoryEngine({storage, mode: 'full', clock: () => clock, encoder: {id: embeddings.id, query: vector}, reranker});
    const stats = {}, rows = [];
    const tokens = {countTokens, budgetTokens: protocol.budgetTokens};
    try {
        if (rawControl) {
            await rm(rawFile, {force: true});
            raw = new RawRag(rawFile);
            const start = performance.now(), before = {...embeddings.usage.write};
            await raw.ingest([...active.values()], texts => embeddings.vectors(texts, 'write'), 256);
            stats.raw = {writeMs: performance.now()-start, writeLlmTokens: 0,
                embedding: Object.fromEntries(Object.entries(embeddings.usage.write).map(([k,v])=>[k,v-before[k]]))};
        }
        await embeddings.vectors([...new Set(scope.questions.map(q=>models.embeddingInput(q.text)))], 'query');
        for (const q of scope.questions) {
            const previous = devRows?.get(name + '/' + q.id);
            if (devRows) {
                assert.equal(previous?.question, q.text);
                assert.equal(previous.reference, q.reference);
                assert.deepEqual(previous.gold, q.gold);
            }
            const qa = qaIds ? qaIds.has(q.id) : true;
            const {text: question, ...fields} = q;
            const row = {...fields, question, scopeId: scope.id, dataset: name, methods: {}};
            if (previous) for (const arm of ['S2-C','S2-D']) {
                const original = previous.methods[arm];
                assert.equal(original.qa !== false, qa, 'Stratified QA differs from Stage 2');
                const {trace, evidence, primaryEvidence, context, ...outcome} = original;
                row.methods[arm] = {...outcome, context: {tokens: context.tokens, bytes: context.bytes},
                    baselineReceipt: 'stage2-ablation.json#' + name + '/' + q.id + '/' + arm};
            }
            const asOf = q.visibilityTime ?? q.questionTime;
            const verify = r => {
                const event = active.get(r.sourceId);
                assert.ok(event && event.text.slice(r.start,r.end) === r.text &&
                    (event.occurredAt <= asOf || q.knownAt !== undefined && r.ingestedAt <= q.knownAt), 'Unverifiable L2 evidence');
                return {...r, sessionId: event.sessionId};
            };
            const before = {...reranker.usage};
            embeddingMs = 0;
            const start = performance.now();
            const pack = await engine.recall(question, {principal: benchmarkPrincipal, retrievalStage: 'S3-A',
                asOf, knownAt: q.knownAt, queryTime: q.questionTime, referenceTime: q.questionTime,
                adaptive: false, limit: protocol.k, ...tokens});
            const wallMs = performance.now()-start, {trace} = pack;
            assert.notEqual(trace.semantic, 'unavailable');
            assert.notEqual(trace.reranker, 'fallback', 'GPU scoring failed');
            if (active.size && trace.primarySourceIds?.length) assert.equal(trace.reranker, 'custom', 'GPU reranker unavailable');
            const evidence = [...pack.l2Evidence,...pack.historicalStates.filter(r=>r.sourceId && r.text)].map(verify);
            const primaryEvidence = (trace.primarySourceIds ?? []).slice(0,protocol.k).map(sourceId => {
                assert.ok(active.has(sourceId)); return {sourceId, sessionId: active.get(sourceId).sessionId};
            });
            const gate = assessAbstention(question,pack);
            const baseTrial = {evidence, primaryEvidence, gate, qa, retrievalMs: Math.max(0,wallMs-embeddingMs-(trace.rerankMs??0)),
                withRerankerMs: Math.max(0,wallMs-embeddingMs), rerankMs: trace.rerankMs??0, embeddingMs, wallMs,
                packing: trace.packing, rerankerUsage: Object.fromEntries(Object.entries(reranker.usage).map(([k,v])=>[k,v-before[k]]))};
            const makeTrial = (contextText, extra) => {
                const context = {layered: contextText, tokens: countTokens(contextText), bytes: Buffer.byteLength(contextText),
                    indices: evidence.map((_,i)=>i), anchoredCount: pack.memoryUnits.filter(u=>u.eventTime).length};
                assert.ok(context.tokens <= protocol.budgetTokens);
                return evaluateRetrieval(name,scope,q,{...baseTrial,...extra,context},protocol.budgetTokens);
            };
            if (previous) row.methods['S3-A'] = makeTrial(pack.contextText);
            const reflectedAt = performance.now(), reflection = reflectPack(question,pack,{referenceTime: q.questionTime});
            const context = reflectionContext(reflection,pack,tokens);
            assert.ok(!pack.contextText || context.includes(pack.contextText), 'Reflection must preserve the delivered L2 context');
            const reflectionMs = performance.now()-reflectedAt;
            const b = makeTrial(context,{retrievedContext:pack.contextText,reflection,reflectionMs, retrievalMs:baseTrial.retrievalMs+reflectionMs,
                withRerankerMs:baseTrial.withRerankerMs+reflectionMs, wallMs:baseTrial.wallMs+reflectionMs});
            row.methods[previous ? 'S3-B':'S3-C'] = b;
            if (raw) {
                const queryVec = packVector(await vector(question)), rawStart = performance.now();
                const rawEvidence = (await raw.recall(question,queryVec,protocol.k)).map(verify);
                row.methods['Raw-RAG'] = evaluateRetrieval(name,scope,q,{qa,evidence:rawEvidence,
                    retrievalMs:performance.now()-rawStart},protocol.budgetTokens);
            }
            rows.push(row);
        }
        if (raw) { raw.close(); raw = undefined; stats.raw.sqliteBytes = (await stat(rawFile)).size; }
        return {rows, stats};
    } finally {
        raw?.close(); await storage.close();
        if (rawControl) await rm(rawFile,{force:true});
    }
}
