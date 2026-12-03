import {derivedKey} from './branch-index.mjs';
import {bytes, makeExcerpt} from './retrieval.mjs';
import {textFeatures} from './text.mjs';
import {temporalPlan} from './temporal.mjs';
import {cosine} from './vectors.mjs';
import {queryEmbeddings} from './stage-two.mjs';
import {unitKinds} from './model.mjs';

export function checkRecallOptions({scopeContext, kinds, includeStale}) {
    if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some(kind => !unitKinds.has(kind)))) {
        throw new TypeError('kinds must be an array of MemoryUnit kinds');
    }
    if (includeStale !== undefined && typeof includeStale !== 'boolean') throw new TypeError('includeStale must be boolean');
    if (scopeContext !== undefined && (!scopeContext || typeof scopeContext !== 'object' || Array.isArray(scopeContext) ||
        Object.values(scopeContext).some(value => value !== null && !['string', 'boolean'].includes(typeof value) && !Number.isFinite(value)))) {
        throw new TypeError('scopeContext must be a record of scalar values');
    }
}

export async function recallScopedUnits({query, visible, state, keys, encoder, model, stage, plan, scope, limits, limit, options}) {
    const terms = textFeatures(query).features;
    const clock = temporalPlan(query, options.temporal, scope.asOf);
    const candidates = visible.items.filter(({row}) => options.kinds.includes(row.kind) &&
        row.sourceIds.every(id => state.known.has(id) && clock.allows(state.known.get(id))));
    const vectorsFor = row => keys.vectors.get(derivedKey(row)) ?? row.sourceIds.flatMap(id => state.vectors.get(id) ?? []);
    const hasVectors = model && limit && limits.budget && candidates.some(({row}) => vectorsFor(row).length);
    const [vector] = await queryEmbeddings(encoder, [query], hasVectors, options.signal);
    const ranked = [];
    const weight = [...terms.values()].reduce((sum, [, importance]) => sum + importance, 0);
    for (const {row, group} of candidates) {
        const words = textFeatures(row.content + ' ' + (row.entities ?? []).join(' ')).features;
        let shared = 0;
        for (const [term, [, importance]] of terms) if (words.has(term)) shared += importance;
        const lexical = shared / (weight || 1);
        let dense = 0;
        if (vector) for (const other of vectorsFor(row)) {
            if (other.values.length === vector.values.length) dense = Math.max(dense, cosine(vector, other));
        }
        const relevance = Math.max(lexical, dense);
        if (relevance > 0) ranked.push({row, group, relevance, score: relevance * (row.rankingMultiplier ?? 1)});
    }
    ranked.sort((a, b) => b.score - a.score || b.row.validFrom - a.row.validFrom || a.row.id.localeCompare(b.row.id));
    const pack = {l0Profiles: [], l1Episodes: [], l2Evidence: [], memoryUnits: [], procedures: [], relations: [], entities: [],
        historicalStates: [], provenance: {}, confidence: 0, shouldAbstain: true};
    const lines = [];
    function append(line) {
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
        if (!append(label + ' ' + JSON.stringify([row.content, row.sourceIds]))) continue;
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
        budgetTokens: limits.tokens, contextTokens: limits.countTokens?.(pack.contextText),
        primarySourceIds: pack.l2Evidence.map(row => row.sourceId),
        packing: {mode: 'scoped-units', tokenCap: limits.tokens, primaryScores: [], subQueryCoverage: 0}};
    return pack;
}
