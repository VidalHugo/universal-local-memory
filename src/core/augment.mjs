import {derivedKey} from './branch-index.mjs';
import {rankEvidence, selectEvidence} from './search.mjs';
import {textFeatures} from './text.mjs';
import {cosine} from './vectors.mjs';

const byScore = (a, b) => b.score - a.score;

function sourcePassage(state, event, weights) {
    const {passages} = state.entries.get(event.id);
    const matches = passage => passage.terms.reduce((sum, [term]) => sum + (weights.get(term) ?? 0), 0);
    const span = passages.map((passage, index) => ({passage, index, score: matches(passage)})).sort(byScore)[0];
    if (!span) return;
    const {start, end, terms} = span.passage;
    return {id: event.id, seq: event.seq, index: span.index, start, end, terms: new Map(terms)};
}

function addEvolution(projection, scores, query, propose) {
    const terms = textFeatures(query).features, edges = new Map(projection.states.rows.map(row => [row.id, row]));
    const neighbors = new Map();
    function link(from, to) {
        if (!from || !to || !edges.has(to)) return;
        if (!neighbors.has(from)) neighbors.set(from, []);
        neighbors.get(from).push(to);
    }
    const queue = [];
    for (const row of edges.values()) {
        link(row.id, row.supersededBy);
        link(row.supersededBy, row.id);
        const node = projection.nodes.get(row.subjectId);
        const text = [row.subject, ...(node?.aliases ?? []), row.predicate, row.objectText].join(' ');
        const matched = [...textFeatures(text).features.keys()].some(term => terms.has(term));
        if (scores.has(row.id) || matched) queue.push([row.id, scores.get(row.id) ?? 0.82]);
    }
    const visited = new Set();
    for (const [id, score] of queue) {
        if (visited.has(id)) continue;
        visited.add(id);
        const row = edges.get(id);
        scores.set(id, Math.max(score, scores.get(id) ?? 0));
        if (row.unitId) scores.set(row.unitId, Math.max(score, scores.get(row.unitId) ?? 0));
        for (const sourceId of row.sourceIds) propose(sourceId, score, row.sourceIds.length, false, row.validFrom);
        for (const related of neighbors.get(id) ?? []) queue.push([related, Math.max(0.35, score * 0.9)]);
    }
}

export function augmentEvidence({state, keys, prepared, projection, chosen, weights, queryVector, ann, limit, clock, query, history}) {
    const items = new Map(projection.items.flatMap(item => {
        const key = derivedKey(item.row);
        return key ? [[key, item]] : [];
    }));
    const vectorFor = passage => keys.vectors.get(passage.id)?.[passage.index];
    const ranked = prepared && rankEvidence(prepared, {queryVector, vectorFor, ann, limit: 10, graph: false});
    const hits = (ranked ? selectEvidence(ranked) : []).filter(hit => {
        if (hit.matches.length) return true;
        const vector = vectorFor(hit.passage);
        return queryVector && vector?.values.length === queryVector.values.length && cosine(queryVector, vector) >= 0.55;
    });
    const scores = new Map(), proposals = new Map(), activeSources = new Set();
    function propose(id, score, count, active = false, validAt) {
        const event = state.known.get(id);
        if (!event || !clock.allows(validAt === undefined ? event : {...event, occurredAt: validAt})) return;
        if (active) activeSources.add(id);
        const passage = sourcePassage(state, event, weights);
        if (!passage) return;
        const matches = [...weights.keys()].filter(term => passage.terms.has(term));
        const prior = proposals.get(id);
        // Broad observations may cite the whole window, so discount each
        // individual source while preserving access to its original text.
        const support = score * (matches.length ? 1 : 0.75) / Math.sqrt(Math.min(5, count));
        if (!prior || support > prior.score) proposals.set(id, {passage, matches, score: support, terms: []});
    }
    for (const [rank, hit] of hits.entries()) {
        const {row, group} = items.get(hit.passage.id);
        const scale = group === 'l1Episodes' ? 0.75 : 1;
        const score = scale / (1 + rank * 0.23);
        scores.set(row.id, score);
        for (const id of row.sourceIds) propose(id, score, row.sourceIds.length, group !== 'historicalStates',
            row.eventTime?.from ?? row.validFrom ?? row.timeline);
    }
    for (const {row, group} of projection.items) {
        if (group !== 'relations' && row.type !== 'relation') continue;
        const score = scores.get(row.unitId);
        if (score !== undefined) scores.set(row.id, score * 0.9);
    }
    if (history) addEvolution(projection, scores, query, propose);
    const rawById = new Map(chosen.map(hit => [hit.passage.id, hit]));
    const rawSlots = history ? Math.min(2, limit) : Math.max(2, limit - 2);
    const top = chosen.slice(0, rawSlots);
    const selected = new Set(top.map(hit => hit.passage.id));
    function add(hit) {
        const id = hit.passage.id;
        if (selected.has(id) || top.length >= limit) return;
        top.push(rawById.get(id) ?? hit);
        selected.add(id);
    }
    for (const hit of [...proposals.values()].sort(byScore).slice(0, history ? limit : Math.max(1, Math.ceil(limit * 0.3)))) add(hit);
    for (const hit of chosen) add(hit);
    for (const hit of [...proposals.values()].sort(byScore)) add(hit);
    const obsolete = new Map();
    for (const {old, next} of projection.states.transitions.values()) {
        if (next.validFrom > state.asOf) continue;
        for (const id of old.sourceIds) if (!activeSources.has(id)) obsolete.set(id, next.id);
    }
    return {chosen: top, scores, obsolete, usedAnn: ranked?.usedAnn};
}
