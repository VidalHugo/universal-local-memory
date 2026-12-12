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

const bridgeStop = new Set(('a an the and or of to in at from for on my me i you your he his she her we our they their it its that this ' +
    'what who how when where which why did do does is was are were have has had be can would will but so as by with said told tell about ' +
    'hi hey hello greetings welcome thanks thank yes no sure okay ok good morning dear please here there user assistant system ' +
    'ago last next today yesterday before after during later years months days went came moved work works use used').split(' '));
const anchors = /\b(?:home country|hometown|sister|brother|mentor|company|school|hospital|shelter|studio|restaurant)\b|家乡|老家|公司|学校|导师/giu;

function properNames(text) {
    return [...text.matchAll(/(?<!\p{L})\p{Lu}[\p{L}\p{M}'’-]*(?: +\p{Lu}[\p{L}\p{M}'’-]*)*/gu)]
        .filter(([name]) => !/^(?:hi|hey|hello|thanks|dear|good morning)\b/iu.test(name))
        .map(([name]) => name.replace(/['’]s$/u, '').split(/ +/u).filter(word => !bridgeStop.has(nameKey(word))).join(' '))
        .filter(name => name.length > 1);
}

function salientCues({passage, row, sourceIds, text: content}, original, querySubject) {
    const text = passage.text ?? row.text ?? row.content ?? content ?? '';
    const speaker = passage.speaker ?? row.speaker;
    const names = properNames(text);
    const subject = names.find(name => original.includes(nameKey(name))) ??
        (speaker && !bridgeStop.has(nameKey(speaker)) ? speaker : querySubject ?? names[0]);
    const cues = [];
    const add = (label, weight) => cues.push({label, weight, subject, sourceIds});
    for (const [anchor] of text.matchAll(anchors)) {
        if (!names.some(name => nameKey(name).includes(nameKey(anchor)))) add(anchor, 4);
    }
    for (const name of names) if (name !== speaker) add(name, 3);
    // Most indexed bigrams also receive a phrase boost. Drop grammatical
    // pairs so that e.g. "from her" cannot displace a concrete noun phrase.
    const used = new Set(cues.flatMap(cue => nameKey(cue.label).split(' ')));
    for (const [phrase, weight] of passage.phrases ?? []) {
        if (weight > 1.2 && phrase.includes(' ') && phrase.split(' ').every(word =>
            /\p{L}/u.test(word) && !bridgeStop.has(word) && !used.has(word))) add(phrase, weight);
    }
    return cues;
}

export function bridgeQueries(queries, plan, ranked, projection, sourceAllowed, details, {salientSingleHit = false} = {}) {
    const best = ranked.slice(0, 6).filter(row => (row.relevance === undefined || row.relevance >= 0.12) &&
        row.sourceIds.length && row.sourceIds.every(sourceAllowed));
    if (!best.length) return [];
    const covered = new Set(best.flatMap(row => row.queryIndices ?? []));
    const missing = queries.filter((_, i) => i && !covered.has(i));
    const original = nameKey(queries.join(' ')), found = new Map();
    function propose(label, weight, sourceIds, target) {
        if (typeof label !== 'string' || label.length > 96) return;
        const key = nameKey(label);
        if (key.length < 2 || original.includes(key)) return;
        const prior = found.get(key);
        if (!prior || weight > prior.weight) found.set(key, {label, weight, sourceIds, target});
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
    if (salientSingleHit && found.size < 2) {
        const querySubject = properNames(queries[0])[0];
        const cues = best.slice(0, 3).flatMap(hit => salientCues(hit, original, querySubject)).sort((a, b) => b.weight - a.weight);
        for (const {label, subject, sourceIds} of cues) {
            if (found.size === 2) break;
            if (label === subject && [...found.values()].some(row => row.target?.startsWith(subject + ' '))) continue;
            // Fill remaining slots without outranking an explicit entity or edge.
            const target = subject && subject.length <= 96 && subject !== label ? subject + ' ' + label : label;
            propose(label, 0, sourceIds, target);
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
    if (bridges.some(row => row.target)) return bridges.map(row => row.target ?? row.label + ' — ' + focus);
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
