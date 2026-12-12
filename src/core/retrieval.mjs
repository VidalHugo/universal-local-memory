import {textFeatures} from './text.mjs';
const utf8 = new TextEncoder();

export const bytes = value => utf8.encode(value).length;

export function makeExcerpt(event, {start, end}, matches, budget) {
    const source = event.text.slice(start, end);
    if (bytes(source) <= budget) return {start, end, text: source};
    const lower = source.toLowerCase();
    const offsets = matches.map(term => lower.indexOf(term)).filter(offset => offset >= 0);
    let offset = offsets.length ? Math.max(0, Math.min(...offsets) - Math.min(32, Math.floor(budget / 8))) : 0;
    if (/[\uDC00-\uDFFF]/u.test(source[offset] ?? '')) offset--;
    let size = 0, length = 0;
    for (const char of source.slice(offset)) {
        const width = bytes(char);
        if (size + width > budget) break;
        size += width;
        length += char.length;
    }
    return {start: start + offset, end: start + offset + length, text: source.slice(offset, offset + length)};
}

export function recallPack({state, chosen, historical, derived, derivedScores, obsolete, nodes, weights, query, budget, limit,
    scoredOnly = false}) {
    const queryTerms = textFeatures(query).features;
    const result = {l0Profiles: [], l1Episodes: [], l2Evidence: [], memoryUnits: [], procedures: [], relations: [], entities: [],
        historicalStates: [], provenance: {}, confidence: 0, shouldAbstain: true,
        trace: {candidates: state.active.size, contextBytes: 0, budget, limit}};
    const limits = {l0Profiles: 2, l1Episodes: 2, l2Evidence: limit, memoryUnits: 3, procedures: 2, relations: 3,
        historicalStates: Math.max(3, limit)};
    let remaining = budget;
    const ranked = [...chosen, ...historical];
    const included = new Set(ranked.map(hit => hit.passage.id));
    const layers = new Map();
    for (const {row, group} of derived) {
        const matched = [...textFeatures([row.topic, ...(row.entities ?? []), row.content].join(' ')).features.keys()]
            .filter(term => queryTerms.has(term));
        const derivedScore = derivedScores?.get(row.id);
        if (scoredOnly && derivedScore === undefined) continue;
        if (!matched.length && derivedScore === undefined) continue;
        if (limit && row.generated && !row.sourceIds.some(id => included.has(id))) continue;
        const lexical = matched.reduce((sum, term) => sum + (weights.get(term) ?? queryTerms.get(term)[1]), 0);
        const score = scoredOnly ? derivedScore : (row.rankingMultiplier ?? 1) *
            Math.max(derivedScore ?? 0, lexical / (1 + lexical) * (0.8 + 0.2 * (row.confidence ?? 1)));
        if (!layers.has(group)) layers.set(group, []);
        layers.get(group).push({row, score, size: bytes(row.content)});
    }
    for (const rows of layers.values()) rows.sort((a, b) => b.score - a.score);
    const reserved = limit && ranked.length ? Math.floor(budget * 0.45) : budget;
    let available = reserved;
    // First allocate each relevant layer a slot, then spend any remaining
    // allowance on its next best candidates. L2 has an independent quota.
    for (let slot = 0; slot < limits.historicalStates; slot++) for (const [group, rows] of layers) {
        if (slot >= limits[group]) continue;
        const index = rows.findIndex(row => row.size <= available);
        if (index < 0) continue;
        const [{row, score, size}] = rows.splice(index, 1);
        result[group].push({...structuredClone(row), score});
        if (row.generated || row.type === 'relation') Object.defineProperty(result.provenance, row.id,
            {value: [...row.sourceIds], enumerable: true, configurable: true, writable: true});
        result.confidence = Math.max(result.confidence, row.rankingMultiplier === undefined ? score : Math.min(1, score));
        available -= size;
        remaining -= size;
    }
    const seen = new Set();
    for (const [i, hit] of ranked.entries()) {
        const {passage, matches, score} = hit;
        const event = state.known.get(passage.id);
        if (remaining <= 0) break;
        if (seen.has(event.id)) continue;
        const group = state.retired.has(event.id) ? 'historicalStates' : 'l2Evidence';
        if (result[group].length >= limits[group]) continue;
        const allowance = Math.min(remaining, Math.max(32, Math.floor(remaining / (ranked.length - i))));
        const excerpt = makeExcerpt(event, passage, [...matches, ...hit.terms], allowance);
        if (!excerpt.text.trim()) continue;
        const target = result[group];
        target.push({sourceId: event.id, sourceIds: [event.id], speaker: event.speaker, role: event.role, sessionId: event.sessionId,
            ...(state.retired.has(event.replaces) && {replaces: event.replaces}),
            occurredAt: event.occurredAt, ingestedAt: event.ingestedAt, ...excerpt, score,
            ...(obsolete?.has(event.id) && {supersededBy: obsolete.get(event.id)})});
        seen.add(event.id);
        result.confidence = Math.max(result.confidence, Math.min(1, score));
        remaining -= bytes(excerpt.text);
    }
    const relationRows = [...result.relations, ...result.historicalStates.filter(row => row.type === 'relation')];
    for (const id of new Set(relationRows.flatMap(row => [row.subjectId, row.objectId]).filter(Boolean))) {
        const node = nodes.get(id), size = bytes(node.canonicalName + node.aliases.join(' '));
        if (size > remaining) continue;
        result.entities.push(structuredClone(node));
        remaining -= size;
    }
    result.trace.contextBytes = budget - remaining;
    result.shouldAbstain = !Object.keys(limits).some(group => result[group].length);
    return result;
}
