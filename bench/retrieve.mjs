import assert from 'node:assert/strict';
import {rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {canRead} from '../src/core/model.mjs';
import {packVector} from '../src/core/vectors.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {emptyUsage} from './models.mjs';
import {RawRag} from './raw-rag.mjs';

export const methods = ['MemoryEngine', 'Raw-RAG'];
const writeBatch = 256;

export async function retrieveScope(events, questions, models, embeddings, directory, k) {
    embeddings.beginScope();
    const coreFile = join(directory, 'memory.sqlite'), rawFile = join(directory, 'raw.sqlite');
    const storage = new SQLiteAdapter(coreFile);
    let storageOpen = true;
    let raw;
    const queries = new Map();
    const rerankUsage = Object.fromEntries(methods.map(method => [method, emptyUsage()]));
    const rerankFor = method => models.rerank ?
        (input => models.rerank(input.query, input.candidates, rerankUsage[method])) : undefined;
    const coreRerank = rerankFor(methods[0]), rawRerank = rerankFor(methods[1]);
    const engine = new MemoryEngine({storage, encoder: {
        id: embeddings.id,
        passages: texts => embeddings.vectors(texts, 'write'),
        query: async text => {
            assert.ok(queries.has(text), 'Query embedding was not prepared');
            return queries.get(text);
        }
    }, reranker: coreRerank && (async input => [...await coreRerank(input)].map(([id, score]) => ({id, score})))});
    const acl = {principal: benchmarkPrincipal};
    const stats = Object.fromEntries(methods.map(method => [method, {writeLlm: emptyUsage()}]));
    const visible = new Map(events.filter(event => canRead({visibility: event.visibility ?? 'public'}, acl.principal))
        .map(event => [event.id, event]));

    try {
        raw = new RawRag(rawFile);
        let start = performance.now(), previous = embeddings.usage.write.items;
        const beforeEmbeddingMs = embeddings.usage.write.timeMs;
        await engine.ingest(events, acl);
        while (await engine.indexPending({...acl, batchSize: writeBatch})) {
            // The SDK indexes its next group of unindexed visible events.
        }
        const coreMs = performance.now() - start;
        Object.assign(stats[methods[0]], {writeMs: coreMs,
            indexMs: coreMs - (embeddings.usage.write.timeMs - beforeEmbeddingMs),
            writeEmbeddingInputs: embeddings.usage.write.items - previous});
        start = performance.now();
        previous = embeddings.usage.write.items;
        await raw.ingest([...visible.values()], texts => embeddings.vectors(texts, 'write'), writeBatch);
        const rawMs = performance.now() - start;
        Object.assign(stats[methods[1]], {writeMs: rawMs, indexMs: rawMs,
            writeEmbeddingInputs: embeddings.usage.write.items - previous});
        assert.equal(stats[methods[0]].writeEmbeddingInputs, stats[methods[1]].writeEmbeddingInputs,
            'Hybrid systems must embed the same visible passages');

        const unique = [...new Set(questions.map(q => q.text))];
        const vectors = await embeddings.vectors(unique.map(models.embeddingInput), 'query');
        unique.forEach((query, index) => queries.set(query, vectors[index]));
        const rows = [];
        for (const question of questions) {
            const query = question.text, {questionTime} = question;
            const result = {};
            const pair = rows.length % 2 ? [...methods].reverse() : methods;
            const packed = packVector(queries.get(query));
            for (const method of pair) {
                const previousRerankMs = rerankUsage[method].timeMs;
                const start = performance.now();
                let evidence, trace;
                if (method === 'MemoryEngine') {
                    const pack = await engine.recall(query, {...acl, asOf: questionTime, queryTime: questionTime,
                        budget: k * 1280, limit: k, adaptive: false, retrievalStage: 'S1'});
                    ({l2Evidence: evidence, trace} = pack);
                    assert.notEqual(trace.semantic, 'unavailable', 'SDK failed to use benchmark embeddings');
                    assert.notEqual(trace.reranker, 'fallback', 'SDK reranker failed');
                } else {
                    evidence = await raw.recall(query, packed, k, rawRerank);
                }
                const rerankMs = rerankUsage[method].timeMs - previousRerankMs;
                const retrievalMs = performance.now() - start - rerankMs;
                evidence = evidence.map(({sourceId, speaker, role, occurredAt, start, end, text, score}) => {
                    const event = visible.get(sourceId);
                    assert.ok(event && occurredAt <= questionTime && event.text.slice(start, end) === text,
                        'Retriever returned inaccessible or non-verbatim evidence');
                    return {sourceId, sessionId: event.sessionId, occurredAt, speaker, role, start, end, text, score};
                });
                result[method] = {evidence, retrievalMs, rerankMs, ...(trace && {trace})};
            }
            rows.push(result);
        }
        await storage.close();
        storageOpen = false;
        raw.close();
        raw = undefined;
        stats[methods[0]].sqliteBytes = (await stat(coreFile)).size;
        stats[methods[1]].sqliteBytes = (await stat(rawFile)).size;
        for (const method of methods) stats[method].rerank = rerankUsage[method];
        return {rows, stats, visibleEvents: visible.size};
    } finally {
        raw?.close();
        if (storageOpen) await storage.close();
        await Promise.all([coreFile, rawFile].map(path => rm(path, {force: true})));
    }
}
