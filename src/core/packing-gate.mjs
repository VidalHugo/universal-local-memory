import {nameKey} from './entity-graph.mjs';

const canWitness = hit => hit.kind !== 'entity' && hit.sourceIds.length === 1;
const hasScore = hit => Number.isFinite(hit.rawRelevance) && hit.rawRelevance >= 0 && hit.rawRelevance <= 1;

export function packingGate(plan, ranked) {
    const evidence = ranked.filter(hit => canWitness(hit) && hasScore(hit));
    const topScore = Math.max(0, ...evidence.map(hit => hit.relevance));
    const scoreFloor = Math.max(0.012, topScore * 0.28, topScore - 0.65);
    const facets = plan.subQueries;
    function coverage(hits) {
        return facets.map((_, i) => {
            let best = null, quality = 0;
            for (const hit of hits) {
                const atomic = hit.facetScores?.[i] ?? 0;
                const score = atomic * (0.9 + 0.1*hit.relevance);
                if (atomic >= 0.55 && score > quality) { best = hit; quality = score; }
            }
            return best;
        });
    }
    const witnesses = coverage(ranked);
    const sparseFloor = 0.012;
    const accepted = new Set(evidence.filter(hit => hit.relevance >= scoreFloor).map(hit => hit.sourceIds[0]));
    const protectedIds = new Set();
    const direct = evidence.filter(hit => hit.kind === 'passage').slice(0,10);
    const represented = new Set(direct.filter(hit => accepted.has(hit.sourceIds[0])).map(hit => hit.row?.sessionId));
    const spare = direct.filter(hit => !accepted.has(hit.sourceIds[0]) && hit.relevance >= sparseFloor);
    if (accepted.size <= 2 || accepted.size <= 4 && spare.some(hit => !represented.has(hit.row?.sessionId))) {
        const add = (hit, target) => {
            if (accepted.size + protectedIds.size >= target || protectedIds.has(hit.id)) return;
            protectedIds.add(hit.id);
            represented.add(hit.row?.sessionId);
        };
        for (const hit of spare) {
            if (!represented.has(hit.row?.sessionId)) add(hit,6);
        }
        for (const hit of spare) add(hit,4);
    }
    const facetIds = new Set(witnesses.filter(Boolean).map(hit => hit.id));
    function eligible(hit) {
        return hasScore(hit) && (hit.relevance >= scoreFloor || protectedIds.has(hit.id) ||
            hit.relevance >= 0.012 && facetIds.has(hit.id));
    }
    function admitHop(hit, bridges) {
        if (!canWitness(hit) || !hasScore(hit) || hit.relevance < 0.012) return false;
        const missingFacet = facets.some((facet, i) => !witnesses[i] && (hit.facetScores?.[i] ?? 0) >= 0.55);
        if (hit.relevance < Math.max(0.15, scoreFloor, topScore * 0.4)) return missingFacet;
        const text = nameKey(hit.text);
        const via = bridges.filter(bridge => {
            if (bridge.sourceIds.includes(hit.sourceIds[0])) return false;
            const needle = nameKey(bridge.label);
            return /\p{Script=Han}/u.test(needle) ? text.includes(needle) : (' ' + text + ' ').includes(' ' + needle + ' ');
        });
        for (const bridge of via) if (!bridge.targetIds.includes(hit.sourceIds[0])) bridge.targetIds.push(hit.sourceIds[0]);
        return via.length > 0 || missingFacet;
    }
    return {scoreFloor, sparseFloor, protectedIds, topScore, coverage, eligible, admitHop, scoresAvailable: ranked.some(hasScore),
        scoreDistribution: evidence.filter(hit => hit.kind === 'passage').map(hit => hit.relevance).sort((a,b) => b-a)};
}
