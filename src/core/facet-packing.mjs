import {adjacentTurns, completesDialogue} from './context-window.mjs';
import {jointRerank} from './hop-search.mjs';
import {textFeatures} from './text.mjs';

// Lexical overlap selects a small shortlist. Only the independent CE query
// decides whether its candidate actually answers a clause.
export async function scoreFacets(clauses, ranked, weights, opts, indices = clauses.map((_,i) => i)) {
    if (!opts.reranker || !ranked.length) return;
    const candidates = ranked.filter(hit => hit.kind !== 'entity' && hit.sourceIds.length === 1 &&
        Number.isFinite(hit.rawRelevance) && hit.rawRelevance >= 0.012 && hit.rawRelevance <= 1);
    for (const i of indices) {
        const terms = [...textFeatures(clauses[i]).features.keys()];
        const overlap = hit => terms.reduce((n,t) => n + (hit.passage.terms.has(t) ? weights.get(t) ?? 1 : 0), 0);
        const priority = candidates.map(hit => ({hit, value: overlap(hit)})).sort((a,b) => b.value-a.value);
        const nominated = [...priority.slice(0,6).map(x => x.hit), ...candidates.slice(0,6), ...candidates];
        const first = new Map();
        for (const hit of nominated) {
            if (!first.has(hit.sourceIds[0])) first.set(hit.sourceIds[0],hit);
            if (first.size >= 12) break;
        }
        const fresh = [...first.values()].map(hit => ({...hit, rawRelevance:undefined, relevance:undefined}));
        const scored = await jointRerank(clauses[i], fresh, opts);
        const valid = scored.filter(hit => Number.isFinite(hit.rawRelevance) && hit.rawRelevance >= 0 && hit.rawRelevance <= 1);
        const floor = Math.max(0.55, ...valid.map(hit => hit.rawRelevance - 0.22));
        for (const hit of valid) {
            const original = first.get(hit.sourceIds[0]);
            original.facetScores ??= {};
            original.facetScores[i] = hit.rawRelevance >= floor ? hit.rawRelevance : 0;
        }
    }
}

const followUp = /(?:\b(?:that|those|this|these|it|them|there|they|he|she|too|also|instead|because|that's why)\b|这件|那个|那些|那次|当时|后来|所以|也是|接着|他们|她们)/iu;

export async function rankAdjacent(query, state, primary, clock, gate, opts) {
    const chosen = new Set(primary.map(hit => hit.passage.id));
    const strong = Math.max(0.25, gate.topScore * 0.55);
    const parents = primary.slice(0,3).filter(hit => hit.relevance >= 0.15 && state.active.has(hit.passage.id));
    if (!parents.length || !opts.reranker) return [];
    const origins = new Map(parents.map((p,i) => [p.passage.id,{p,i}]));
    const labels = parents.filter(p => p.relevance >= strong).flatMap(p => {
        const row = state.known.get(p.passage.id);
        return [...textFeatures(row.text.slice(p.passage.start,p.passage.end)).features]
            .filter(([, [,boost]]) => boost >= 2).map(([label]) => ({label, sessionId:row.sessionId}));
    });
    const antecedents = new Set();
    const adjacent = adjacentTurns(state, parents, clock, (a,b,offset) => {
        if (a.speaker === b.speaker) return false;
        // A brief reply can omit its referent. A preceding statement naming
        // the same distinctive identifier as an independent primary source
        // grounds that referent even if the question uses a paraphrase.
        if (offset === -1 && a.role === 'assistant' && b.role === 'user' && a.text.length <= 100 &&
            b.text.length > a.text.length && labels.some(({label,sessionId}) => sessionId !== a.sessionId &&
                textFeatures(b.text).features.has(label))) {
            antecedents.add(b.id);
            return true;
        }
        if (origins.get(a.id).p.relevance < strong) return false;
        const later = offset > 0 ? b : a;
        return completesDialogue(a,b,offset) || followUp.test(later.text);
    }).filter(hit => !chosen.has(hit.passage.id));
    const jobs = [], candidates = [];
    function segment(hit) {
        const row = state.known.get(hit.passage.id);
        return {row, text: row.speaker + ': ' + row.text.slice(hit.passage.start,hit.passage.end)};
    }
    for (const neighbor of adjacent) {
        const {p,i} = origins.get(neighbor.neighborOf);
        const anchor = segment(p), child = segment(neighbor);
        const pieces = [anchor,child].sort((a,b) => a.row.seq-b.row.seq);
        const alone = {id: JSON.stringify(['adjacent',child.row.id]), kind:'passage', sourceIds:[child.row.id],
            text:child.text, row:child.row, score:1};
        const pair = {...alone, id:JSON.stringify(['pair',anchor.row.id,child.row.id]), sourceIds:[anchor.row.id,child.row.id],
            text:pieces.map(x => x.text).join('\n')};
        jobs.push({neighbor,p,i,alone,pair});
        candidates.push(alone,pair);
    }
    const scored = await jointRerank(query,candidates,opts);
    const raw = new Map(scored.filter(hit => Number.isFinite(hit.rawRelevance) && hit.rawRelevance >= 0 && hit.rawRelevance <= 1)
        .map(hit => [hit.id,hit.rawRelevance]));
    const approved = [];
    for (const {neighbor,p,i,alone,pair} of jobs) {
        const independent = raw.get(alone.id), together = raw.get(pair.id);
        if (independent === undefined || together === undefined) continue;
        const gain = (together-p.relevance) / Math.max(0.015,1-p.relevance);
        const direct = independent >= Math.max(0.20,gate.scoreFloor);
        if (!direct && !antecedents.has(neighbor.passage.id) && !(together >= Math.max(0.55,gate.scoreFloor) && gain >= 0.22)) continue;
        approved.push({...neighbor,score:Math.max(independent,together), independent, gain,
            utility:Math.max(independent,Math.min(1,gain)*together)/(1+0.05*i)});
    }
    return approved.sort((a,b) => b.utility-a.utility).slice(0,4);
}
