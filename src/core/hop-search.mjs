import {rerankerScores} from './search.mjs';
import {nameKey} from './entity-graph.mjs';
import {textFeatures} from './text.mjs';

export async function withinDeadline(task, milliseconds, outerSignal) {
    const controller = new AbortController();
    const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal;
    signal.throwIfAborted();
    const timeout = setTimeout(() => controller.abort(new Error('Search deadline exceeded')), milliseconds);
    let onAbort;
    const expired = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, {once: true});
    });
    try { return await Promise.race([task(signal), expired]); }
    finally { clearTimeout(timeout); signal.removeEventListener('abort', onAbort); }
}

export async function jointRerank(query, pool, {reranker, timeoutMs, trace, signal}) {
    const top = Math.max(1e-12, ...pool.map(row => row.score));
    const base = pool.map(row => ({...row, fusion: row.score, score: Math.min(1, row.score / top)}));
    if (!reranker || !pool.length) return base;
    const start = performance.now();
    try {
        const candidates = pool.map(({id, kind, text, row, sourceIds, channels}) => ({id, sourceId: sourceIds[0],
            kind, channels: {...channels}, text: kind === 'passage' ?
                JSON.stringify([new Date(row.occurredAt).toISOString().slice(0, 10), text]) : text}));
        const result = await withinDeadline(signal => reranker({query, candidates, signal}), timeoutMs, signal);
        const scores = rerankerScores(result, candidates);
        if (!scores.size) throw new Error('No in-scope reranker scores');
        const values = [...scores.values()], lo = Math.min(...values), hi = Math.max(...values);
        trace.reranker = 'custom';
        return base.map(row => {
            const raw = scores.get(row.id);
            const relevance = raw === undefined ? 0 : lo >= 0 && hi <= 1 ? raw : (raw - lo) / (hi - lo || 1);
            return {...row, rawRelevance: raw, relevance, score: 0.85 * relevance + 0.15 * row.score};
        }).sort((a,b) => b.score - a.score);
    } catch (error) {
        signal?.throwIfAborted();
        trace.reranker = 'fallback';
        trace.rerankError = String(error.message).slice(0, 180);
        return base;
    } finally {
        trace.rerankMs += performance.now() - start;
        trace.rerankBatches.push(pool.length);
    }
}

export function bridgeQueries(queries, plan, ranked, projection, sourceAllowed, details) {
    const best = ranked.slice(0, 6).filter(row => row.relevance === undefined || row.relevance >= 0.12);
    if (!best.length) return [];
    const covered = new Set(best.flatMap(row => row.queryIndices ?? []));
    const missing = queries.filter((_, i) => i && !covered.has(i));
    const original = nameKey(queries.join(' ')), found = new Map();
    function propose(label, weight, sourceIds) {
        if (typeof label !== 'string' || label.length > 96) return;
        const key = nameKey(label);
        if (key.length < 2 || original.includes(key)) return;
        const prior = found.get(key);
        if (!prior || weight > prior.weight) found.set(key, {label, weight, sourceIds});
    }
    const sources = new Set(best.flatMap(row => row.sourceIds));
    for (const [i, hit] of best.entries()) {
        const weight = 1 / (1 + i);
        if (hit.kind === 'relation') propose(hit.row.objectText, weight * 2, hit.sourceIds);
        for (const label of hit.row.entities ?? []) propose(label, weight, hit.sourceIds);
        if (hit.kind === 'entity') propose(hit.row.canonicalName, weight, hit.sourceIds);
    }
    // Use only nodes supported by the already authorized head evidence.
    for (const node of projection.nodes.values()) {
        if (node.sourceIds.every(sourceAllowed) && node.sourceIds.some(id => sources.has(id))) {
            propose(node.canonicalName, 0.75, node.sourceIds.filter(id => sources.has(id)));
        }
    }
    // Fast-mode stores may have no named entity records. Index phrases shared
    // by two visible hits also provide a language-independent bridge.
    if (!found.size && (missing.length || plan.intent === 'multi_hop')) {
        const counts = new Map();
        for (const hit of best) for (const [term, weight] of hit.passage.phrases ?? []) {
            const value = counts.get(term) ?? {n: 0, weight};
            value.n++;
            counts.set(term, value);
        }
        for (const [term, {n, weight}] of counts) if (n >= 2 && n < best.length && weight > 1) {
            propose(term, weight / n, best.filter(hit => hit.passage.phrases.has(term)).flatMap(hit => hit.sourceIds));
        }
    }
    const bridges = [...found.values()].sort((a,b) => b.weight - a.weight).slice(0, 2);
    if (details) details.push(...bridges.map(({label, sourceIds}) => ({label, sourceIds, targetIds: []})));
    if (!bridges.length && !missing.length) return [];
    const focus = missing[0] ?? plan.subQueries?.at(-1) ?? queries[0];
    if (!bridges.length) {
        const terms = [...textFeatures(focus).features.keys()].filter(term => best.some(hit => hit.passage.terms.has(term)));
        return terms.length ? [focus + ' ' + terms.slice(0, 2).join(' ')] : [focus];
    }
    return [bridges.map(row => row.label).join(' ') + ' — ' + focus];
}

export function mergeRounds(first, second, limit) {
    // Reserve slots for newly reached sources even when both lists reach the
    // candidate cap. The final cross-encoder scores them on the same query.
    const combined = new Map();
    for (const [weight, list] of [[1, first], [0.8, second]]) {
        for (const [rank, row] of list.entries()) {
            const prior = combined.get(row.id);
            const support = weight / (32 + rank);
            if (prior) prior.score += support;
            else combined.set(row.id, {...row, score: support});
        }
    }
    const pool = [...combined.values()].sort((a,b) => b.score - a.score);
    const heads = [...new Set([...first.slice(0, 8), ...second.slice(0, 8)].map(row => row.id))];
    const keep = new Set([...heads, ...pool.map(row => row.id)].slice(0, limit));
    return pool.filter(row => keep.has(row.id));
}
