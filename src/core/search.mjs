import {annThreshold} from './ann.mjs';
import {cosine, vectorSpanKey} from './vectors.mjs';
import {indexPassages, textFeatures} from './text.mjs';
import {temporalPlan} from './temporal.mjs';
import {personalizedPageRank} from './ppr.mjs';

const caps = 32;
const ordered = (a, b) => b.score - a.score || b.passage.seq - a.passage.seq || a.passage.start - b.passage.start;

function posting(postings, term, key, adding) {
    if (adding) {
        if (!postings.has(term)) postings.set(term, new Set());
        postings.get(term).add(key);
    } else {
        const keys = postings.get(term);
        keys.delete(key);
        if (!keys.size) postings.delete(term);
    }
}

export class RetrievalIndex {
    #sources = new Map();
    #passages = new Map();
    #words = new Map();
    #phrases = new Map();

    delete(id) {
        for (const row of this.#sources.get(id) ?? []) {
            this.#passages.delete(row.key);
            for (const term of row.terms.keys()) posting(this.#words, term, row.key, false);
            for (const term of row.phrases.keys()) posting(this.#phrases, term, row.key, false);
        }
        this.#sources.delete(id);
    }

    set({id, seq, sessionId, occurredAt, speaker, parts, annotation = ''}) {
        this.delete(id);
        const extra = annotation ? textFeatures(annotation).features : undefined;
        const rows = [];
        for (const [part, input] of parts.entries()) {
            for (const [index, span] of (input.passages ?? indexPassages(input.text)).entries()) {
                const key = part === 0 ? vectorSpanKey(id, index) : JSON.stringify([id, part, index]);
                const terms = new Map(span.terms);
                if (extra) for (const [term, [frequency, boost]] of extra) {
                    const prior = terms.get(term);
                    terms.set(term, [(prior?.[0] ?? 0) + frequency, Math.max(prior?.[1] ?? 0, boost * 1.6)]);
                }
                const phrases = new Map(span.phrases);
                const row = {key, id, seq, sessionId, occurredAt, speaker: input.speaker ?? speaker, role: input.role, part, index, terms, phrases,
                    start: span.start, end: span.end, text: input.text.slice(span.start, span.end), length: span.length};
                rows.push(row);
                this.#passages.set(key, row);
                for (const term of terms.keys()) posting(this.#words, term, key, true);
                for (const term of phrases.keys()) posting(this.#phrases, term, key, true);
            }
        }
        this.#sources.set(id, rows);
    }

    archiveCandidates(queries, allowed, width = 128) {
        // Narrow the raw passage pool only for large, fully visible archives
        // with discriminating terms for every question facet. Dense, broad
        // and filtered searches continue to use the complete corpus.
        if (allowed.size < 1500 || allowed.size !== this.#sources.size) return;
        const candidates = new Set();
        for (const query of queries) {
            const scores = new Map();
            for (const [term, [, boost]] of textFeatures(query).features) {
                const keys = this.#words.get(term);
                if (!keys || keys.size > width * 2) continue;
                const weight = Math.log1p(allowed.size / keys.size) * boost;
                for (const key of keys) {
                    const {id} = this.#passages.get(key);
                    if (allowed.has(id)) scores.set(id, (scores.get(id) ?? 0) + weight);
                }
            }
            if (!scores.size) return;
            for (const [id] of [...scores].sort((a, b) => b[1] - a[1]).slice(0, width)) candidates.add(id);
        }
        return candidates;
    }

    #rows(allowed, clock) {
        const small = allowed && allowed.size < this.#sources.size / 2;
        const pool = small ? [...allowed.keys()].flatMap(id => this.#sources.get(id) ?? []) : [...this.#passages.values()];
        return pool.filter(row => (small || !allowed || allowed.has(row.id)) && (!clock || clock.allows(row)))
            .sort((a, b) => a.seq - b.seq || a.part - b.part || a.start - b.start);
    }

    #postings(byKey) {
        const intersect = set => {
            if (!set) return [];
            return byKey.size < set.size ? [...byKey.keys()].filter(key => set.has(key)) : [...set].filter(key => byKey.has(key));
        };
        const allowedPhrases = new Map();
        const phrase = term => {
            if (!allowedPhrases.has(term)) allowedPhrases.set(term, intersect(this.#phrases.get(term)));
            return allowedPhrases.get(term);
        };
        return {phrase, word: term => intersect(this.#words.get(term))};
    }

    // Five-way fusion computes BM25 across all views. Build just its scoped
    // span map and postings, without running a separate empty query per view.
    postingView(allowed, project) {
        const byKey = new Map();
        for (const row of this.#rows(allowed)) byKey.set(row.key, project(row));
        return {byKey, ...this.#postings(byKey)};
    }

    prepare(query, {allowed, temporal, referenceTime, preferRole} = {}) {
        const clock = temporalPlan(query, temporal, referenceTime);
        const rows = this.#rows(allowed, clock);
        const byKey = new Map(rows.map(row => [row.key, row]));
        const position = new Map(rows.map((row, i) => [row.key, i]));
        const average = rows.reduce((n, row) => n + row.length, 0) / Math.max(1, rows.length);
        const queryTerms = textFeatures(query).features;
        const names = new Set(rows.map(row => row.speaker).filter(Boolean));
        const speakers = new Set([...names].filter(name => {
            const terms = textFeatures(name).features;
            return terms.size && [...terms.keys()].every(term => queryTerms.has(term));
        }));
        const weights = new Map(), sparse = new Map();
        const {phrase, word} = this.#postings(byKey);
        for (const [term, [, importance]] of queryTerms) {
            const keys = word(term);
            if (!keys.length) continue;
            const frequency = keys.length;
            const idf = Math.log1p((rows.length - frequency + 0.5) / (frequency + 0.5));
            const weight = idf ** 1.16 * importance;
            weights.set(term, weight);
            for (const key of keys) {
                const passage = byKey.get(key);
                const [tf, boost] = passage.terms.get(term);
                const norm = 1.25 * (0.30 + 0.70 * passage.length / average);
                const termScore = weight * (0.35 + 2.25 * tf / (tf + norm)) * boost ** 0.5;
                sparse.set(key, (sparse.get(key) ?? 0) + termScore);
            }
        }
        const lexical = [...sparse].map(([key, score]) => {
            const passage = byKey.get(key);
            return {passage, score: score * (preferRole && passage.role === preferRole ? 1.10 : 1) *
                (speakers.has(passage.speaker) ? 1.15 : 1)};
        }).sort(ordered);
        return {query, rows, byKey, position, weights, lexical, phrase, word, clock, speakers, preferRole};
    }
}

// The same ANN can serve many branches and principals. Only the caller's
// scoped passage keys may compete for seats in the shortlist.
export function annCandidates(ann, query, allowedKeys, width) {
    if (!ann || !query || ann.dimensions !== query.values.length ||
        ann.size <= annThreshold() || allowedKeys.size <= annThreshold()) return null;
    return ann.search(query, Math.max(width * 2, 128), {filter: allowedKeys});
}

export function denseFloor(rows, usedAnn) {
    // An ANN shortlist is the upper tail. Its median is not a background
    // similarity estimate. Keep strong matches relative to the best hit.
    if (usedAnn) return Math.max(0.05, (rows[0]?.score ?? 0) * 0.45);
    const median = rows[Math.floor(rows.length / 2)]?.score ?? 0;
    const upper = rows[Math.floor(rows.length / 4)]?.score ?? median;
    return Math.max(0, median + (upper - median) * 0.5);
}

function denseRanks(view, queryVector, vectorFor, external, ann, width) {
    const rows = [], denseScores = new Map();
    let hits;
    if (ann && queryVector && view.rows.length > annThreshold()) {
        const allowed = new Set();
        for (const row of view.rows) if (!ann.has || ann.has(row.key)) allowed.add(row.key);
        hits = annCandidates(ann, queryVector, allowed, width);
    }
    function add(passage, score) {
        if (score > (denseScores.get(passage.id) ?? -Infinity)) denseScores.set(passage.id, score);
        const bias = view.preferRole && view.preferRole === passage.role ? 0.025 : view.speakers.has(passage.speaker) ? 0.02 : 0;
        rows.push({passage, score: score + bias});
    }
    if (hits) {
        for (const {key, score} of hits) add(view.byKey.get(key), score);
    } else if (queryVector && vectorFor) {
        for (const passage of view.rows) {
            const vector = vectorFor(passage);
            if (!vector || vector.values.length !== queryVector.values.length) continue;
            add(passage, cosine(queryVector, vector));
        }
    } else if (external?.length) {
        const bySource = new Map(external.map(hit => [hit.source, hit]));
        for (const passage of view.rows) {
            const hit = bySource.get(passage.id);
            if (hit && Number.isFinite(hit.score)) rows.push({passage, score: hit.score});
        }
    }
    rows.sort(ordered);
    const usedAnn = Boolean(hits), floor = denseFloor(rows, usedAnn);
    const selected = rows.filter(row => row.score >= floor && row.score > 0).slice(0, caps);
    const dense = selected.map(row => ({...row, score: Math.max(0.01, row.score - floor)}));
    return {dense, denseScores, usedAnn};
}

function facetsFor(view) {
    const clauses = view.query.split(/[，,；;。.!?！？\n]+/u)
        .map(text => [...textFeatures(text).features.keys()].filter(term => (view.weights.get(term) ?? 0) > 0.15))
        .filter(terms => terms.length > 0);
    return clauses.slice(0, 5).map(terms => new Set(terms));
}

function fuse(channels) {
    const fused = new Map();
    for (const [name, rows, weight] of channels) {
        let rank = 0;
        const covered = new Set();
        for (const hit of rows) {
            const id = hit.passage.id;
            if (covered.has(id)) continue;
            covered.add(id);
            if (rank >= caps) break;
            const row = fused.get(id) ?? {passage: hit.passage, strongest: 0, score: 0, channels: {}, terms: []};
            const support = weight / (16 + ++rank);
            if (name !== 'temporal' && support > row.strongest) {
                row.passage = hit.passage;
                row.strongest = support;
            }
            row.score += support;
            row.channels[name] = hit.score;
            if (hit.terms?.length) row.terms = hit.terms;
            if (hit.via) row.via = hit.via;
            fused.set(id, row);
        }
    }
    return [...fused.values()].sort(ordered);
}

function overlap(left, right) {
    const [shorter, longer] = left.size <= right.size ? [left, right] : [right, left];
    let matches = 0;
    for (const term of shorter.keys()) if (longer.has(term)) matches++;
    return matches / Math.max(1, left.size + right.size - matches);
}

// The same selection is used for SDKs and the synchronous UI. The optional
// scores are supplied only for the already scoped shortlist.
export function selectEvidence(ranking, externalScores) {
    const {candidates, weights, plan, speakers} = ranking;
    const best = candidates[0]?.score || 1;
    const scale = [...(externalScores?.values() ?? [])];
    const low = Math.min(...scale), high = Math.max(...scale);
    const remaining = [...candidates], chosen = [], covered = new Set(), used = new Set(), voices = new Set(), sessions = new Set();
    const queryWeight = Math.max(1, [...weights.values()].reduce((a, b) => a + b, 0));
    while (remaining.length && chosen.length < plan.limit) {
        let winner, index = -1, bestScore = -Infinity;
        for (const [position, row] of remaining.entries()) {
            if (used.has(row.passage.id)) continue;
            const gain = row.matches.reduce((score, term) => score + (covered.has(term) ? 0 : weights.get(term)), 0) / queryWeight;
            const redundant = Math.max(0, ...chosen.map(other => overlap(row.passage.terms, other.passage.terms)));
            const external = externalScores?.get(row.passage.key) ?? externalScores?.get(row.passage.id);
            const boost = Number.isFinite(external) && high > low ? 0.4 * (external - low) / (high - low) : 0;
            const voice = row.passage.speaker, session = row.passage.sessionId;
            const diversity = (speakers.size > 1 && speakers.has(voice) && !voices.has(voice) ? 0.16 : 0) +
                (plan.deep && session && !sessions.has(session) ? 0.08 : 0);
            const score = row.score / best + gain * 0.5 + boost + diversity - redundant * 0.36;
            if (score > bestScore) { winner = row; index = position; bestScore = score; }
        }
        if (!winner) break;
        remaining.splice(index, 1);
        used.add(winner.passage.id);
        voices.add(winner.passage.speaker);
        sessions.add(winner.passage.sessionId);
        for (const term of winner.matches) covered.add(term);
        chosen.push({...winner, score: bestScore});
    }
    return chosen;
}

export function rankEvidence(view, {queryVector, vectorFor, semantic, ann, limit = 6, adaptive = false, graph = true, walk = true,
    temporalRoute = true} = {}) {
    const lexical = view.lexical;
    const {dense, denseScores, usedAnn} = denseRanks(view, queryVector, vectorFor, semantic, ann, limit);
    const important = [...view.weights].filter(([, weight]) => weight >= 0.8).sort((a, b) => b[1] - a[1]).slice(0, 7);
    const support = important.reduce((n, [, weight]) => n + weight, 0);
    const matched = important.reduce((n, [term, weight]) => n + (lexical[0]?.passage.terms.has(term) ? weight : 0), 0);
    const sparseCoverage = support ? matched / support : 0;
    const denseWeight = view.preferRole ? 1.65 : Math.max(0.45, 1.68 - 0.76 * sparseCoverage - (view.speakers.size ? 0.38 : 0));
    const facets = facetsFor(view);
    const breadth = facets.length >= 2 ? 24 : 18;
    const rounds = view.weights.size >= 3 || dense.length >= 2 ? 3 : 2;
    const linked = graph ? personalizedPageRank(view, lexical, dense, {vectorFor, rounds, walk, breadth, denseSeed: denseWeight / 1.65})
        .filter(row => row.via !== 'adjacent' || [...row.passage.terms.keys()].some(term => (view.weights.get(term) ?? 0) >= 0.8)) : [];
    const relevance = new Map([...lexical.slice(0, 32), ...dense.slice(0, 24)].map(row => [row.passage.key, row.score]));
    const neighbors = new Map();
    if (temporalRoute && graph && walk) for (const [rank, row] of [...lexical.slice(0, 9), ...dense.slice(0, 7)].entries()) {
        const position = view.position.get(row.passage.key);
        for (const offset of [-1, 1, 2]) {
            const passage = view.rows[position + offset];
            if (!passage?.sessionId || passage.sessionId === 'default' || passage.sessionId !== row.passage.sessionId ||
                passage.id === row.passage.id) continue;
            const score = 1 / (1 + rank * 0.25 + Math.abs(offset) * 0.4);
            neighbors.set(passage.key, Math.max(neighbors.get(passage.key) ?? 0, score));
        }
    }
    const temporal = (temporalRoute ? view.rows : []).flatMap(passage => {
        const time = view.clock.weight(passage);
        const proximity = neighbors.get(passage.key) ?? 0;
        const score = time * (1 + Math.min(1, relevance.get(passage.key) ?? 0) * 0.6) + proximity;
        return score ? [{passage, score}] : [];
    }).sort((a, b) => b.score - a.score || (view.clock.order === 'asc' ? a.passage.seq - b.passage.seq : b.passage.seq - a.passage.seq));
    const rows = fuse([['lexical', lexical, 1.23], ['dense', dense, denseWeight], ['graph', linked, 1.04],
        ['temporal', temporal, view.clock.explicit ? 1.1 : view.clock.windows.length ? 0.75 : 0.64]]);
    const candidates = rows.slice(0, 24).map(row => ({...row,
        matches: [...view.weights.keys()].filter(term => row.passage.terms.has(term))}));
    const heads = new Set(lexical.slice(0, 5).map(row => row.passage.id));
    const bridge = linked.slice(0, 12).some(row => row.via === 'bridge' && !heads.has(row.passage.id));
    const deep = view.clock.windows.length > 1 || facets.length >= 2 || view.speakers.size > 1 || view.weights.size >= 5 && bridge;
    return {candidates, weights: view.weights, speakers: view.speakers, denseScores, usedAnn,
        plan: {limit: adaptive && !deep ? Math.min(3, limit) : limit, deep, rounds: graph && walk ? rounds : 0, breadth,
            denseWeight,
            channels: {lexical: lexical.length, dense: dense.length, graph: linked.length, temporal: temporal.length}}};
}

export function rerankItems(ranking) {
    return ranking.candidates.map(({passage, channels}) => ({id: passage.key, sourceId: passage.id, text: passage.text, channels: {...channels}}));
}

export function rerankerScores(result, candidates) {
    if (!Array.isArray(result)) throw new TypeError('Reranker must return an array of {id, score}');
    const permitted = new Set(candidates.map(row => row.id));
    return new Map(result.filter(row => permitted.has(row?.id) && Number.isFinite(row.score)).map(({id, score}) => [id, score]));
}
