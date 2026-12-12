import {retrieveFiveWays} from './retrieval-five.mjs';
import {derivedKey} from './branch-index.mjs';
import {temporalPlan} from './temporal.mjs';
import {packVector} from './vectors.mjs';
import {adjacentTurns, renderContext} from './context-window.mjs';
import {rankAdjacent, scoreFacets} from './facet-packing.mjs';
import {recallPack} from './retrieval.mjs';
import {bridgeQueries, jointRerank, mergeRounds, withinDeadline} from './hop-search.mjs';
import {packingGate} from './packing-gate.mjs';
import {sessionPolicy, diversify} from './session-retrieval.mjs';
import {renderRoleContext} from './role-packing.mjs';

export async function queryEmbeddings(encoder, queries, enabled, signal) {
    if (!enabled || !encoder) return [];
    const vectors = await Promise.all(queries.map(async query => {
        if (!query.trim()) return undefined;
        try { return packVector(await encoder.query(query, {signal})); }
        catch { signal?.throwIfAborted(); return undefined; }
    }));
    return vectors;
}

function winningPassage(state, sourceId, weights) {
    const spans = state.entries.get(sourceId)?.passages ?? [];
    let best, support = -Infinity;
    for (const [index, span] of spans.entries()) {
        const score = span.terms.reduce((n, [term]) => n + (weights.get(term) ?? 0), 0);
        if (score > support) {
            support = score;
            best = {id: sourceId, index, start: span.start, end: span.end, terms: new Map(span.terms)};
        }
    }
    return best;
}

function selectSources(ranked, state, weights, limit, activeCutoff, gated = false) {
    const hits = new Map(), scores = new Map(), active = new Set();
    for (const hit of ranked) {
        if (hit.kind === 'entity') continue;
        const raw = hit.kind === 'passage';
        const summary = hit.kind === 'observation' || hit.kind === 'profile';
        const atomic = gated && Object.values(hit.facetScores ?? {}).some(score => score >= 0.55);
        if (!raw && !atomic && hit.relevance !== undefined && hit.relevance < Math.max(summary ? 0.08 : 0.025, activeCutoff * (summary ? 0.7 : 0.5))) continue;
        if (!raw) scores.set(hit.row.id, hit.score);
        // A high-level summary can be relevant even when most of its many
        // citations are unrelated. Only direct and atomic hits nominate L2s.
        if (gated && !raw && hit.sourceIds.length !== 1) continue;
        for (const sourceId of hit.sourceIds) {
            if (!state.known.has(sourceId)) continue;
            if (!raw && hit.group !== 'historicalStates') active.add(sourceId);
            const score = raw ? hit.score : hit.score * (summary ? 0.55 : 0.9) / Math.sqrt(hit.sourceIds.length);
            const prior = hits.get(sourceId);
            if (prior && score <= prior.score) continue;
            const passage = raw ? hit.passage : winningPassage(state, sourceId, weights);
            if (!passage) continue;
            hits.set(sourceId, {passage, score, matches: [...weights.keys()].filter(term => passage.terms.has(term)),
                terms: hit.terms ?? [], from: hit.id, relevance: hit.relevance, kind: hit.kind});
        }
    }
    const sorted = [...hits.values()].sort((a,b) => b.score - a.score);
    const current = sorted.filter(hit => !state.retired.has(hit.passage.id));
    return {primary: current.slice(0, limit), reserves: current.slice(limit), scores, active,
        historical: sorted.filter(hit => state.retired.has(hit.passage.id)).slice(0, limit)};
}

export async function recallFive({query, plan, stage, state, keys, visible, merged, encoder, reranker,
    model, history, referenceTime, scope, limits, limit, options}) {
    const gated = stage.startsWith('S3-');
    const customPacking = options.roleAwarePacking || options.temporalHeaders || options.layers === 'hyper' ||
        options.evidenceLedger || options.assistantFullReveal || options.calibratedAbstention;
    const stageSix = customPacking || options.sessionDiversity || options.adaptiveDepth || options.bridgeExpansion;
    const policy = stageSix && sessionPolicy(plan, limit, options);
    if (stageSix) {
        limit = policy.depth;
        visible = {...visible, items: visible.items.filter(({row}) => row.sourceIds.every(id => state.known.has(id))),
            nodes: new Map([...visible.nodes].filter(([,node]) => node.sourceIds.every(id => state.known.has(id))))};
        merged = {...merged, evidence: state.active};
    }
    const trace = {queryPlan: options.explain ? plan : {intent: plan.intent, windows: plan.windows, mode: plan.mode,
        subQueryCount: plan.subQueries.length, usage: plan.usage, cacheHit: plan.cacheHit},
        reranker: 'heuristic', rerankMs: 0, rerankBatches: [], hops: 1};
    const order = options.temporal === false ? undefined : options.temporal?.order ?? plan.order;
    const temporal = options.temporal === false ? false : {...options.temporal, order};
    const clock = temporalPlan(query, temporal, referenceTime);
    // A namespace graph can contain only inaccessible vectors. Neither an
    // encoder call nor the semantic trace should reveal that fact.
    const eligible = history ? state.known : state.active;
    const enabled = model && limits.budget && limits.tokens !== 0 && (
        state.vectors.size && eligible.values().some(row => state.vectors.has(row.id) && clock.allows(row)) ||
        keys.vectors.size && visible.items.some(({row}) => keys.vectors.has(derivedKey(row)) &&
            row.sourceIds.every(id => eligible.has(id) && clock.allows(eligible.get(id)))));
    const queries = [...new Set([plan.expandedQuery || query, ...plan.subQueries])];
    const queryVectors = await queryEmbeddings(encoder, queries, enabled, options.signal);
    const width = policy ? policy.width : 48;
    const args = {state: {...state, evidence: merged.evidence, asOf: scope.asOf}, keys, projection: visible, plan,
        temporal, referenceTime, history, limit: width, graph: options.graph !== false, ann: options.ann,
        archivePrefilter: gated && options.archivePrefilter !== false,
        sessions: options.sessionDiversity ? policy : undefined, adaptiveDepth: options.adaptiveDepth};
    const retrieve = (queries, queryVectors) => retrieveFiveWays({...args, queries, queryVectors});
    const signals = options.assistantFullReveal ? (await import('./ledger.mjs')).analyzeQuerySignals(query, {plan, referenceTime}) : undefined;
    // "27th" and "27." are different postings. Reuse the original query
    // vector, adding only the requested numeric keys to the sparse search.
    const first = retrieve(signals?.ordinals.length ? queries.with(0, queries[0] + ' ' + signals.ordinals.join(' ')) :
        queries, queryVectors);
    trace.vectorIndex = first.usedAnn ? 'hnsw-int8' : 'exact-int8';
    if (first.archiveCandidates !== undefined) trace.archiveCandidates = first.archiveCandidates;
    const rankOpts = {trace, reranker: stage !== 'S2-B' && options.rerank !== false ? reranker : undefined,
        timeoutMs: options.rerankTimeoutMs ?? 15000, signal: options.signal};
    let ranked = await jointRerank(query, first.candidates, rankOpts);
    if (gated) await scoreFacets(plan.subQueries, ranked, first.weights, rankOpts);
    let gate = gated && packingGate(plan, ranked);
    const bridges = [];
    const canHop = options.bridgeExpansion || (gated ? gate.scoresAvailable && gate.topScore >= 0.15 : stage === 'S2-D');
    const scoreHop = gated && gate.scoresAvailable;
    const directed = canHop && options.hop2 !== false ? bridgeQueries(queries, plan,
        scoreHop ? ranked.filter(gate.eligible) : ranked, visible,
        id => state.active.has(id) && clock.allows(state.active.get(id)), scoreHop ? bridges : undefined,
        {salientSingleHit: options.bridgeExpansion}) : [];
    if (scoreHop && canHop && options.hop2 !== false) {
        const missing = gate.coverage(ranked).flatMap((hit,i) => hit ? [] : [plan.subQueries[i]]);
        for (const focus of missing.slice(0,2)) if (!directed.includes(focus)) directed.push(focus);
    }
    if (directed.length) {
        try {
            const second = await withinDeadline(async signal => {
                const vectors = await queryEmbeddings(encoder, directed, enabled, signal);
                signal.throwIfAborted();
                return retrieve(directed, vectors);
            }, options.hopTimeoutMs ?? 5000, options.signal);
            if (second.usedAnn) trace.vectorIndex = 'hnsw-int8';
            trace.hops++;
            if (options.explain) trace.bridgeQueries = directed;
            const firstById = new Map(ranked.map(row => [row.id, row]));
            let pool = scoreHop ? second.candidates : mergeRounds(first.candidates, second.candidates, width);
            if (options.bridgeExpansion) {
                const sessions = hit => hit.sourceIds.map(id => state.active.get(id)?.sessionId).filter(Boolean);
                const head = new Set(ranked.slice(0, 3).flatMap(sessions));
                const reached = new Set(second.candidates.map(hit => hit.id));
                pool = pool.map(hit => reached.has(hit.id) && sessions(hit).some(id => !head.has(id)) ?
                    {...hit, score: hit.score * 1.12} : hit).sort((a, b) => b.score - a.score);
            }
            const fresh = pool.filter(row => firstById.get(row.id)?.text !== row.text);
            trace.newHopCandidates = fresh.length;
            if (scoreHop && fresh.length) {
                const additions = await jointRerank(query, fresh, rankOpts);
                const missing = gate.coverage(ranked).flatMap((hit, i) => hit ? [] : [i]);
                await scoreFacets(plan.subQueries, additions, first.weights, rankOpts, missing);
                const admitted = additions.filter(hit => gate.admitHop(hit, bridges));
                trace.admittedHopCandidates = admitted.length;
                for (const hit of admitted) {
                    if (hit.score > (firstById.get(hit.id)?.score ?? 0)) firstById.set(hit.id, hit);
                }
                ranked = [...firstById.values()].sort((a,b) => b.score - a.score);
                if (admitted.length) gate = packingGate(plan, ranked);
            } else if (!scoreHop && pool.length) {
                // Reuse scores for identical (query, text) pairs. Their scores
                // are pointwise and independent of batch membership.
                const saved = new Map(ranked.filter(row => row.relevance !== undefined)
                    .map(row => [row.id, row]));
                const scorer = rankOpts.reranker && saved.size ? async input => {
                    const missing = input.candidates.filter(c => !saved.has(c.id) || fresh.some(row => row.id === c.id));
                    const scored = missing.length ? await rankOpts.reranker({...input, candidates: missing}) : [];
                    return [...input.candidates.filter(c => !missing.includes(c)).map(c => ({id: c.id, score: saved.get(c.id).rawRelevance})), ...scored];
                } : rankOpts.reranker;
                ranked = await jointRerank(query, pool, {...rankOpts, reranker: scorer});
            }
        } catch (error) {
            options.signal?.throwIfAborted();
            trace.hopError = String(error.message).slice(0, 180);
        }
    }
    const augmentedState = merged.evidence === state.active ? state : {...state, known: new Map([...state.known, ...merged.evidence])};
    if (gated && gate.scoresAvailable) ranked = ranked.filter(gate.eligible);
    if (visible.omitted) ranked = ranked.map(hit => hit.row.rankingMultiplier === undefined ? hit :
        {...hit, score: hit.score * hit.row.rankingMultiplier}).sort((a, b) => b.score - a.score);
    const l2Scores = ranked.filter(row => row.kind === 'passage' && row.relevance !== undefined).map(row => row.relevance);
    const cutoff = l2Scores[Math.min(l2Scores.length, Math.max(1, limit)) - 1] ?? 0;
    const selection = selectSources(ranked, augmentedState, first.weights, limit, cutoff, gated);
    let {reserves} = selection;
    const {historical, scores, active} = selection;
    let primary = selection.primary;
    if (options.sessionDiversity) {
        const all = [...primary, ...reserves];
        primary = diversify(all, limit, policy, hit => state.known.get(hit.passage.id).sessionId);
        const chosen = new Set(primary);
        reserves = all.filter(hit => !chosen.has(hit));
        trace.sessionSelection = {depth: limit, candidateWidth: width,
            sessions: new Set(primary.map(hit => state.known.get(hit.passage.id).sessionId)).size};
    }
    if (gated && !gate.scoresAvailable) primary = primary.slice(0, 4);
    const witnesses = gated ? gate.coverage(ranked) : [];
    const witnessIds = new Set(witnesses.filter(Boolean).map(hit => hit.sourceIds[0]));
    if (gated && witnessIds.size > 1 && limit > 1) {
        // Reserve room for separate clauses even if their witnesses have
        // slightly lower global CE scores than repeated evidence for clause 1.
        const hits = [...primary, ...reserves];
        const priority = [hits[0], ...hits.filter(hit => witnessIds.has(hit.passage.id)), ...hits];
        const head = new Set([...new Set(priority.filter(Boolean))].slice(0, limit));
        primary = hits.filter(hit => head.has(hit));
    }
    const retained = new Set(primary.map(hit => hit.passage.id));
    const expanded = gated && witnessIds.size > 1 && [...witnessIds].filter(id => retained.has(id)).length > 1;
    if (gated) {
        const cap = expanded ? Math.min(2000, 1400 + (witnessIds.size - 2) * 300) : 950;
        limits = {...limits, tokens: Math.min(limits.tokens ?? Infinity, cap)};
    }
    const neighbors = stage === 'S2-D' && (options.expandNeighbors ?? Number(!!limits.countTokens)) === 1 ?
        adjacentTurns(state, primary, clock) : gated && options.expandNeighbors !== 0 && limit ?
        await rankAdjacent(query,state,primary,clock,gate,rankOpts) : [];
    const neighborIds = new Set(neighbors.map(hit => hit.passage.id));
    const tail = stage === 'S2-D' && limits.countTokens && limit ? reserves.filter(hit => !neighborIds.has(hit.passage.id)) : [];
    const chosen = [...primary, ...neighbors, ...tail];
    const obsolete = new Map();
    for (const {old, next} of visible.states.transitions.values()) if (next.validFrom <= scope.asOf) {
        for (const id of old.sourceIds) if (!active.has(id)) obsolete.set(id, next.id);
    }
    const pack = recallPack({state: augmentedState, chosen, historical, derived: visible.items, derivedScores: scores,
        scoredOnly: true, obsolete, nodes: visible.nodes, weights: first.weights, query,
        budget: limits.countTokens || customPacking ? 2**26 : limits.budget, limit: Math.max(limit, chosen.length)});
    const primaryIds = primary.map(hit => hit.passage.id);
    for (const hit of pack.l2Evidence) if (neighborIds.has(hit.sourceId)) hit.neighborOf = neighbors.find(n => n.passage.id === hit.sourceId).neighborOf;
    if (customPacking) await renderRoleContext(pack, {state, primary, primaryIds, neighborIds, clock, plan, query,
        weights: first.weights, summaries: merged.summaries, referenceTime, limits, order, options,
        denseScores: first.denseScores, reranker: rankOpts.reranker, rankTrace: trace, signals});
    else if (limits.countTokens) renderContext(pack, {state: augmentedState, primaryIds, neighborIds, limits, order,
        grow: stage === 'S2-D' || gated, gated, options});
    else if (order) pack.l2Evidence.sort((a, b) => (order === 'asc' ? 1 : -1) *
        (a.occurredAt - b.occurredAt || augmentedState.known.get(a.sourceId).seq - augmentedState.known.get(b.sourceId).seq));
    Object.assign(pack.trace, trace, {primarySourceIds: primaryIds, limit, stage,
        semantic: queryVectors.some(Boolean) ? 'int8' : enabled ? 'unavailable' : 'off',
        plan: {channels: first.channels, intent: plan.intent, limit}, paths: ranked.slice(0, 8).flatMap(hit => hit.paths ?? []).slice(0, 12)});
    if (gated) {
        const delivered = new Set([...pack.l2Evidence, ...pack.historicalStates].map(row => row.sourceId));
        const coveredSubQueries = gate.coverage(ranked.filter(hit => hit.sourceIds.every(id => delivered.has(id))))
            .flatMap((hit, i) => hit ? [i] : []);
        const primaryScores = [...primary, ...historical].filter(hit => delivered.has(hit.passage.id) && hit.relevance !== undefined)
            .map(hit => ({sourceId: hit.passage.id, relevance: hit.relevance, kind: hit.kind}));
        pack.trace.querySpeakers = [...first.speakers];
        pack.trace.packing = {mode: expanded ? 'complementary' : gate.scoresAvailable ? 'compact' : 'unscored',
            sparseFloor: gate.sparseFloor, protectedSourceIds: primary.filter(hit => gate.protectedIds.has(hit.from)).map(hit => hit.passage.id),
            facets: witnesses.map((hit,i) => hit && delivered.has(hit.sourceIds[0]) ?
                {sourceId:hit.sourceIds[0], probability:hit.facetScores?.[i] ?? null} : null),
            adjacent: neighbors.filter(hit => delivered.has(hit.passage.id)).map(hit => ({sourceId:hit.passage.id,
                parent:hit.neighborOf, relevance:hit.independent, pairGain:hit.gain})),
            tokenCap: limits.tokens, scoreFloor: gate.scoreFloor, topScore: gate.topScore, scoreDistribution: gate.scoreDistribution,
            subQueryCount: witnesses.length, coveredSubQueries, subQueryCoverage: witnesses.length ?
                coveredSubQueries.length / witnesses.length : Number(primaryScores.some(hit => hit.relevance >= gate.scoreFloor)),
            primaryScores, bridges: bridges.map(({label, sourceIds, targetIds}) => ({label,
                sourceIds: sourceIds.filter(id => delivered.has(id)), targetIds: targetIds.filter(id => delivered.has(id))}))
                .filter(bridge => bridge.sourceIds.length && bridge.targetIds.length)};
    }
    return pack;
}
