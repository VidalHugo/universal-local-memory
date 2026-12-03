import assert from 'node:assert/strict';
import {rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {consolidationUsage} from '../src/core/consolidation.mjs';
import {textFeatures} from '../src/core/text.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {evaluateRetrieval, excerptLine} from './scoring.mjs';
import {visibleEvents} from './stage1-warm.mjs';

export const groups = {A: null, B: 'cells', C: 'profiles', D: 'graph'};
const acl = {principal: benchmarkPrincipal};
const iso = value => new Date(value).toISOString().slice(0, 10);

export function packLayered(pack, evidence, budget, query) {
    const layers = [
        ['Current atomic memories', [...pack.memoryUnits, ...pack.procedures]],
        ['Active relations', pack.relations], ['Historical states', pack.historicalStates.filter(row => row.content)],
        ['L1 observations', pack.l1Episodes], ['L0 profiles', pack.l0Profiles]
    ];
    const original = new Map(evidence.map(row => [row.sourceId, row]));
    const passages = evidence.map(row => textFeatures(row.text).features);
    const primary = new Set(evidence.slice(0, 3).map(row => row.sourceId));
    const weights = new Map([...textFeatures(query).features].map(([term, [, importance]]) =>
        [term, importance * Math.log1p((passages.length + 1) / (1 + passages.filter(set => set.has(term)).length))]));
    const total = Math.max(1, [...weights.values()].reduce((a, b) => a + b, 0));
    function relevance(row) {
        const matched = [...textFeatures(row.content).features.keys()].reduce((sum, term) => sum + (weights.get(term) ?? 0), 0);
        return matched / total;
    }
    const anchors = [], derived = [], selected = new Set();
    for (const [title, rows] of layers) {
        let header = true;
        for (const row of rows) {
            const ids = row.sourceIds.filter(id => original.has(id));
            if (!ids.length) continue;
            const direct = ids.some(id => primary.has(id));
            const overlap = relevance(row);
            const layeredSummary = row.level === 0 || row.level === 1;
            if (layeredSummary ? !direct || overlap < 0.34 : overlap < (direct ? 0.18 : 0.32)) continue;
            const provenance = ids.slice(0, 4).join(',');
            const dates = row.eventTime || row.validFrom === undefined ? '' : row.type === 'relation' || row.supersededBy ?
                'State from ' + iso(row.validFrom) + (row.validTo == null ? '' : ' until ' + iso(row.validTo)) + ' | ' :
                'Reported ' + iso(Math.max(...ids.map(id => original.get(id).occurredAt))) + ' | ';
            const content = '- ' + dates + row.content.replace(/\n/gu, ' ') + ' [' + provenance + ']';
            if (row.eventTime) {
                const addition = anchors.length ? [content] : ['Anchored event dates (with source IDs)', content];
                if (countTokens([...anchors, ...addition, ...derived].join('\n')) > Math.floor(budget * 0.23)) continue;
                anchors.push(...addition);
                ids.forEach(id => selected.add(id));
                continue;
            }
            const addition = header ? [title, content] : [content];
            if (countTokens([...anchors, ...derived, ...addition].join('\n')) > Math.floor(budget * 0.23)) continue;
            derived.push(...addition);
            header = false;
            ids.forEach(id => selected.add(id));
        }
    }
    if (!derived.length && !anchors.length) return;
    const lines = [...anchors, 'L2 source excerpts (date, speaker, text)'];
    const indices = [], order = evidence.map((_, i) => i);
    for (const i of order) {
        const row = evidence[i];
        const line = row.sourceId + (row.supersededBy ? ' (superseded state in this source)' : '') + ' ' + excerptLine(row);
        if (countTokens([...lines, line, ...derived].join('\n')) > budget) continue;
        lines.push(line);
        indices.push(i);
    }
    const layered = [...lines, ...derived].join('\n');
    return {layered, indices, tokens: countTokens(layered), bytes: Buffer.byteLength(layered), augmentedSourceCount: selected.size,
        ...(anchors.length && {anchoredCount: anchors.length - 1})};
}

export async function retrieveStage1Scope(dataset, scope, models, embeddings, pipeline, directory, config) {
    embeddings.beginScope();
    const starts = new Map(visibleEvents(scope.events).map(row => [row.id, row]));
    const matrix = scope.questions.map(question => ({...question, question: question.text, scopeId: scope.id, dataset, methods: {}}));
    const unique = [...new Set(scope.questions.map(q => q.text))];
    const vectors = await embeddings.vectors(unique.map(models.embeddingInput), 'query');
    const queries = new Map(unique.map((text, index) => [text, vectors[index]]));
    const stats = {};
    for (const [group, level] of Object.entries(groups)) {
        const file = join(directory, group + '.sqlite'), storage = new SQLiteAdapter(file);
        let clock = Math.max(0, ...scope.events.map(event => event.occurredAt));
        const engine = new MemoryEngine({storage, clock: () => clock, pipeline, mode: level ? 'full' : 'fast', encoder: {
            id: embeddings.id, passages: texts => embeddings.vectors(texts, 'write'), query: async text => queries.get(text)
        }});
        const started = performance.now(), writeLlm = consolidationUsage();
        const derived = {units: 0, summaries: 0, entities: 0, relations: 0, graphClosures: 0};
        const before = structuredClone(embeddings.usage.write);
        let consolidationMs = 0, pendingWindows = 0;
        async function integrate() {
            if (!level) return;
            const start = performance.now();
            const result = await engine.consolidate({...acl, level, concurrency: config.workers,
                maxWindows: config.maxWindowsPerScope});
            for (const key of Object.keys(writeLlm)) writeLlm[key] += result.usage[key];
            for (const key of Object.keys(derived)) derived[key] += result[key].length;
            pendingWindows += result.pendingWindows;
            consolidationMs += performance.now() - start;
        }
        let closed = false;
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
            while (await engine.indexPending({...acl, batchSize: 256})) { /* Drain the embedding queue. */ }
            const writeMs = performance.now() - started;
            for (const [i, question] of scope.questions.entries()) {
                const {questionTime, knownAt} = question;
                const beforeRecall = performance.now();
                const pack = await engine.recall(question.text, {...acl, asOf: questionTime, knownAt, queryTime: questionTime,
                    budget: config.k * 1280, limit: config.k, adaptive: false, retrievalStage: 'S1'});
                const retrievalMs = performance.now() - beforeRecall;
                assert.notEqual(pack.trace.semantic, 'unavailable', 'SDK failed to use benchmark embeddings');
                const evidence = pack.l2Evidence.map(({sourceIds, ingestedAt, ...row}) => {
                    const event = starts.get(row.sourceId);
                    assert.ok(event && event.text.slice(row.start, row.end) === row.text &&
                        (row.occurredAt <= questionTime || level && knownAt !== undefined && ingestedAt <= knownAt),
                    'Retriever returned inaccessible or non-verbatim evidence');
                    return {...row, sessionId: event.sessionId};
                });
                const context = level ? packLayered(pack, evidence, config.budgetTokens, question.text) : undefined;
                const {trace} = pack;
                matrix[i].methods[group] = evaluateRetrieval(dataset, scope, question, {evidence, retrievalMs, trace, context,
                    ...(level && {layers: {units: pack.memoryUnits.length, observations: pack.l1Episodes.length,
                        profiles: pack.l0Profiles.length, relations: pack.relations.length,
                        historical: pack.historicalStates.length},
                    anchored: pack.memoryUnits.filter(row => row.eventTime).map(({content, sourceIds}) => ({content, sourceIds})),
                    relationStates: pack.relations.map(({content, validFrom, validTo, sourceIds}) => ({content, validFrom, validTo, sourceIds}))})},
                config.budgetTokens);
            }
            await storage.close();
            closed = true;
            stats[group] = {writeMs, consolidationMs, writeLlm, sqliteBytes: (await stat(file)).size, derived, pendingWindows,
                embedding: Object.fromEntries(Object.entries(embeddings.usage.write).map(([key, value]) => [key, value - before[key]]))};
        } finally {
            if (!closed) await storage.close();
            await rm(file, {force: true});
        }
    }
    return {rows: matrix.map(({text, ...row}) => row), stats};
}
