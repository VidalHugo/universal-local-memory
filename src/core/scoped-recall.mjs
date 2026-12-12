import {derivedKey} from './branch-index.mjs';
import {bytes, makeExcerpt} from './retrieval.mjs';
import {textFeatures} from './text.mjs';
import {temporalPlan} from './temporal.mjs';
import {cosine, vectorSpanKey} from './vectors.mjs';
import {annCandidates} from './search.mjs';
import {queryEmbeddings} from './stage-two.mjs';
import {unitKinds} from './model.mjs';
import {formatProceduralDirective} from './procedural.mjs';
import {escapeTokenMarkers} from './context-window.mjs';

export function checkRecallOptions({scopeContext, kinds, includeStale, proceduralFraming}) {
    if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some(kind => !unitKinds.has(kind)))) {
        throw new TypeError('kinds must be an array of MemoryUnit kinds');
    }
    if (includeStale !== undefined && typeof includeStale !== 'boolean') throw new TypeError('includeStale must be boolean');
    if (proceduralFraming !== undefined && typeof proceduralFraming !== 'boolean') throw new TypeError('proceduralFraming must be boolean');
    if (scopeContext !== undefined && (!scopeContext || typeof scopeContext !== 'object' || Array.isArray(scopeContext) ||
        Object.values(scopeContext).some(value => value !== null && !['string', 'boolean'].includes(typeof value) && !Number.isFinite(value)))) {
        throw new TypeError('scopeContext must be a record of scalar values');
    }
}

// A scoped unit uses its fact key if present, otherwise its cited passages.
// Search each distinct span once, even when several units share a source.
function scoreUnits(candidates, vector, state, keys, limit, useAnn) {
    const raw = new Map(), facts = new Map();
    for (const {row} of candidates) {
        const key = derivedKey(row);
        if (keys.vectors.has(key)) facts.set(key, 0);
        else for (const id of row.sourceIds) raw.set(id, 0);
    }
    let usedAnn = false;
    for (const [{vectors, ann, entries}, scores] of [[state, raw], [keys, facts]]) {
        if (!scores.size) continue;
        const allowed = new Set();
        if (useAnn && ann) for (const id of scores.keys()) {
            for (const i of entries.get(id).passages.keys()) {
                const key = vectorSpanKey(id, i);
                if (ann.has(key)) allowed.add(key);
            }
        }
        const hits = annCandidates(useAnn && ann, vector, allowed, limit);
        if (hits) {
            usedAnn = true;
            for (const {key, score} of hits) {
                const [id] = JSON.parse(key);
                if (score > scores.get(id)) scores.set(id, score);
            }
        } else for (const id of scores.keys()) for (const other of vectors.get(id) ?? []) {
            if (other.values.length === vector.values.length) scores.set(id, Math.max(scores.get(id), cosine(vector, other)));
        }
    }
    return {usedAnn, score(row) {
        return facts.get(derivedKey(row)) ?? row.sourceIds.reduce((best, id) => Math.max(best, raw.get(id)), 0);
    }};
}

export async function recallScopedUnits({query, visible, state, keys, encoder, model, stage, plan, scope, limits, limit, options}) {
    const terms = textFeatures(query).features;
    const clock = temporalPlan(query, options.temporal, scope.asOf);
    const candidates = visible.items.filter(({row}) => options.kinds.includes(row.kind) &&
        row.sourceIds.every(id => state.known.has(id) && clock.allows(state.known.get(id))));
    const hasVectors = model && limit && limits.budget && candidates.some(({row}) =>
        keys.vectors.has(derivedKey(row)) || row.sourceIds.some(id => state.vectors.has(id)));
    const [vector] = await queryEmbeddings(encoder, [query], hasVectors, options.signal);
    const dense = vector && scoreUnits(candidates, vector, state, keys, limit, options.ann !== false);
    const ranked = [];
    const weight = [...terms.values()].reduce((sum, [, importance]) => sum + importance, 0);
    for (const {row, group} of candidates) {
        const words = textFeatures(row.content + ' ' + (row.entities ?? []).join(' ')).features;
        let shared = 0;
        for (const [term, [, importance]] of terms) if (words.has(term)) shared += importance;
        const lexical = shared / (weight || 1);
        const relevance = Math.max(lexical, dense?.score(row) ?? 0);
        if (relevance > 0) ranked.push({row, group, relevance, score: relevance * (row.rankingMultiplier ?? 1)});
    }
    ranked.sort((a, b) => b.score - a.score || b.row.validFrom - a.row.validFrom || a.row.id.localeCompare(b.row.id));
    const pack = {l0Profiles: [], l1Episodes: [], l2Evidence: [], memoryUnits: [], procedures: [], relations: [], entities: [],
        historicalStates: [], provenance: {}, confidence: 0, shouldAbstain: true};
    const lines = [];
    function append(line) {
        if (options.proceduralFraming) line = escapeTokenMarkers(line);
        const proposed = [...lines, line].join('\n');
        if (bytes(proposed) > limits.budget || (limits.countTokens?.(proposed) ?? 0) > (limits.tokens ?? Infinity)) return false;
        lines.push(line);
        return true;
    }
    const sources = new Map();
    let selected = 0;
    for (const {row, group, relevance, score} of ranked) {
        if (selected >= limit) break;
        const label = row.status === 'stale' ? 'Stale' : row.cautionary ? 'Caution' : row.kind;
        const line = options.proceduralFraming && group === 'procedures' ? formatProceduralDirective(row, options) :
            label + ' ' + JSON.stringify([row.content, row.sourceIds]);
        if (!append(line)) continue;
        pack[group].push({...structuredClone(row), relevance, score, combinedScore: score});
        Object.defineProperty(pack.provenance, row.id, {value: [...row.sourceIds], enumerable: true});
        for (const id of row.sourceIds) if (!sources.has(id)) sources.set(id, score);
        pack.confidence = Math.max(pack.confidence, Math.min(1, score));
        selected++;
    }
    for (const [id, score] of sources) {
        const event = state.known.get(id);
        const excerpt = makeExcerpt(event, {start: 0, end: event.text.length}, [...terms.keys()], 240);
        if (!append(JSON.stringify([id, event.speaker, excerpt.text]))) continue;
        pack.l2Evidence.push({sourceId: id, sourceIds: [id], occurredAt: event.occurredAt, ingestedAt: event.ingestedAt,
            speaker: event.speaker, role: event.role, sessionId: event.sessionId, ...excerpt, score});
    }
    pack.contextText = lines.join('\n');
    pack.shouldAbstain = selected === 0;
    pack.trace = {stage, queryPlan: plan, candidates: candidates.length, limit, budget: limits.budget,
        contextBytes: bytes(pack.contextText), semantic: vector ? 'int8' : 'off',
        vectorIndex: dense?.usedAnn ? 'hnsw-int8' : 'exact-int8',
        budgetTokens: limits.tokens, contextTokens: limits.countTokens?.(pack.contextText),
        primarySourceIds: pack.l2Evidence.map(row => row.sourceId),
        packing: {mode: 'scoped-units', tokenCap: limits.tokens, primaryScores: [], subQueryCoverage: 0}};
    return pack;
}
