import {cosine} from './vectors.mjs';

const addMass = (map, key, mass) => map.set(key, (map.get(key) ?? 0) + mass);
const largest = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n);

function affinity(left, right) {
    if (!left || !right || left.values.length !== right.values.length) return 0;
    return cosine(left, right);
}

// Each iteration crosses two distinct node sets, P -> phrase -> P. Passage
// edges for time and embeddings are direct and consume their own probability.
export function personalizedPageRank(view, lexical, dense, {vectorFor, rounds = 3, walk = true, breadth = 20, denseSeed = 0.85} = {}) {
    const restart = new Map();
    for (const [ranked, scale] of [[lexical, 1], [dense, denseSeed]]) {
        const best = ranked[0]?.score;
        if (!best) continue;
        for (const [rank, hit] of ranked.slice(0, breadth).entries()) {
            addMass(restart, hit.passage.key, scale * (hit.score / best) / (1 + rank * 0.25));
        }
    }
    if (!restart.size) return [];
    const total = [...restart.values()].reduce((a, b) => a + b, 0);
    for (const [key, mass] of restart) restart.set(key, mass / total);
    const denseKeys = dense.slice(0, breadth).map(hit => hit.passage.key);
    const links = new Map(), paths = new Map();
    function edges(passage) {
        if (links.has(passage.key)) return links.get(passage.key);
        const maxDegree = Math.max(5, Math.min(34, Math.ceil(view.rows.length * 0.10)));
        const terms = [...passage.phrases].map(([term, emphasis]) => {
            const adjacent = view.phrase(term);
            const count = adjacent.length;
            const viable = count > 1 && count <= maxDegree && adjacent.some(key => view.byKey.get(key).id !== passage.id);
            return {term, adjacent, weight: viable ? emphasis * Math.log1p(view.rows.length / count) / Math.sqrt(count) : 0};
        }).filter(edge => edge.weight).sort((a, b) => b.weight - a.weight).slice(0, 14);
        const pos = view.position.get(passage.key);
        const time = [-2, -1, 1, 2].flatMap(offset => {
            const near = view.rows[pos + offset];
            if (!near) return [];
            const sameSession = passage.sessionId !== undefined && passage.sessionId === near.sessionId;
            return [{key: near.key, weight: (sameSession ? 1.6 : 1) / Math.abs(offset)}];
        });
        const vector = vectorFor?.(passage);
        const semantic = vector ? denseKeys.filter(key => key !== passage.key).map(key => {
            const score = affinity(vector, vectorFor(view.byKey.get(key)));
            return {key, weight: Math.max(0, score - 0.55)};
        }).filter(row => row.weight).sort((a, b) => b.weight - a.weight).slice(0, 4) : [];
        const value = {terms, time, semantic};
        links.set(passage.key, value);
        return value;
    }

    let rank = restart;
    const damping = 0.72;
    if (walk) for (let step = 0; step < rounds; step++) {
        const frontier = largest(rank, breadth * 6);
        const next = new Map([...restart].map(([key, mass]) => [key, mass * (1 - damping)]));
        const phraseRank = new Map();
        let stranded = 1;
        for (const [key, mass] of frontier) {
            stranded -= mass;
            const {terms, time, semantic} = edges(view.byKey.get(key));
            const groups = [[terms, 0.80, 'term'], [time, 0.12, 'key'], [semantic, 0.08, 'key']];
            const sum = groups.reduce((value, [rows, weight]) => value + (rows.length ? weight : 0), 0);
            if (!sum) { stranded += mass; continue; }
            for (const [rows, weight, field] of groups) {
                const total = rows.reduce((value, row) => value + row.weight, 0);
                if (!total) continue;
                for (const row of rows) {
                    const propagated = damping * mass * (weight / sum) * row.weight / total;
                    if (field === 'key') {
                        addMass(next, row.key, propagated);
                        continue;
                    }
                    if (!phraseRank.has(row.term)) phraseRank.set(row.term, new Map());
                    addMass(phraseRank.get(row.term), key, propagated);
                }
            }
        }
        for (const [term, sources] of phraseRank) {
            const adjacent = view.phrase(term);
            for (const [origin, mass] of sources) {
                const id = view.byKey.get(origin).id;
                const targets = adjacent.filter(key => view.byKey.get(key).id !== id);
                const transfer = mass / targets.length;
                for (const key of targets) {
                    addMass(next, key, transfer);
                    if (view.weights.has(term)) continue;
                    if ((paths.get(key)?.strength ?? 0) < transfer) paths.set(key, {term, strength: transfer});
                }
            }
        }
        if (stranded > 1e-9) for (const [key, mass] of restart) addMass(next, key, damping * stranded * mass);
        rank = next;
    }
    return largest(rank, breadth * 3).map(([key, score]) => {
        const path = paths.get(key);
        return {passage: view.byKey.get(key), score, via: restart.has(key) ? 'seed' : path ? 'bridge' : 'adjacent',
            terms: path ? [path.term] : [], bridge: path?.strength ?? 0};
    });
}

// The heterogeneous walk uses exactly the nodes in the caller's scoped snapshot.
// A contracted entity -> entity edge keeps its relation label in the path. This
// permits two relation traversals and one source lookup in three iterations.
export function heterogeneousPageRank(documents, lexical, dense, neighbors, {rounds = 3, breadth = 24} = {}) {
    const restart = new Map();
    for (const [list, weight] of [[lexical, 1], [dense, 0.9]]) {
        for (const [rank, hit] of list.slice(0, breadth).entries()) {
            addMass(restart, hit.id, weight * hit.score / list[0].score / (1 + rank / 4));
        }
    }
    if (!restart.size) return [];
    const total = [...restart.values()].reduce((a, b) => a + b, 0);
    for (const [id, mass] of restart) restart.set(id, mass / total);
    const damping = 0.73;
    const paths = new Map();
    let rank = restart, bestPaths = new Map();
    for (let step = 0; step < Math.min(3, rounds); step++) {
        const next = new Map([...restart].map(([id, mass]) => [id, mass * (1 - damping)]));
        const nextPaths = new Map();
        let distributed = 0;
        for (const [from, mass] of largest(rank, breadth * 6)) {
            const groups = neighbors(from);
            const weight = groups.reduce((sum, group) => sum + group.weight, 0);
            if (!weight) continue;
            distributed += mass;
            const prior = bestPaths.get(from);
            for (const group of groups) {
                const strength = group.edges.reduce((sum, edge) => sum + edge.weight, 0);
                for (const edge of group.edges) {
                    const transfer = damping * mass * group.weight / weight * edge.weight / strength;
                    addMass(next, edge.to, transfer);
                    if (prior?.ids.includes(edge.to)) continue;
                    const ids = prior ? [...prior.ids, edge.to] : [from, edge.to];
                    const labels = [...(prior?.labels ?? [documents.get(from).label]), edge.label, documents.get(edge.to).label];
                    const path = {ids, labels, strength: transfer};
                    if (transfer > (nextPaths.get(edge.to)?.strength ?? 0)) nextPaths.set(edge.to, path);
                    // Retain both direct provenance and a longer bridge through
                    // different nodes, even when the direct path carries more mass.
                    const records = paths.get(edge.to) ?? new Map(), depth = Math.min(ids.length, 3);
                    if (transfer > (records.get(depth)?.strength ?? 0)) records.set(depth, path);
                    paths.set(edge.to, records);
                }
            }
        }
        // Return the mass of dangling nodes and the bounded frontier to seeds.
        for (const [id, seed] of restart) addMass(next, id, damping * Math.max(0, 1 - distributed) * seed);
        rank = next;
        bestPaths = nextPaths;
    }
    return largest(rank, breadth * 4).map(([id, score]) => ({
        id, score, paths: [...(paths.get(id)?.values() ?? [])].map(path => path.labels)
    }));
}
