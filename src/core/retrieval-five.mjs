import {derivedKey} from './branch-index.mjs';
import {nameKey} from './entity-graph.mjs';
import {heterogeneousPageRank} from './ppr.mjs';
import {annCandidates, denseFloor, RetrievalIndex} from './search.mjs';
import {temporalPlan} from './temporal.mjs';
import {textFeatures} from './text.mjs';
import {cosine} from './vectors.mjs';
import {diversify} from './session-retrieval.mjs';

const channelWeights = {lexical: 1.2, dense: 1.35, graph: 0.95, temporal: 0.9, standing: 0.48};
const standingIntents = new Set(['profile_preference', 'aggregation_count', 'multi_hop', 'historical_evolution']);
const extraIndices = new WeakMap();
const keyOf = (kind, id) => JSON.stringify([kind, id]);
const descending = (a, b) => b.score - a.score || a.id.localeCompare(b.id);
const intersects = (a, b) => a.from <= b.to && b.from <= a.to;

function scopedCorpus({state, keys, projection, temporal, history, referenceTime, plan, archiveIds, useAnn, graph}) {
    const filter = temporal || {};
    const clock = temporalPlan('', temporal, referenceTime);
    const structural = temporalPlan('', {sessionId: filter.sessionId, fromSeq: filter.fromSeq, toSeq: filter.toSeq});
    const asMillis = value => typeof value === 'string' ? Date.parse(value) : value;
    const window = {from: asMillis(filter.from) ?? -Infinity, to: asMillis(filter.to) ?? Infinity};
    const evidence = state.evidence ?? state.active;
    const raw = new Map(), facts = new Map(), extra = new Map(), documents = new Map();
    const eligible = history ? state.known : state.active;
    const rawIds = !archiveIds && !clock.explicit && !projection.items.length ? eligible : new Set();
    if (rawIds !== eligible) {
        const events = archiveIds ? [...archiveIds].map(id => eligible.get(id)) : eligible.values();
        for (const event of events) if (clock.allows(event)) rawIds.add(event.id);
    }
    const standing = standingIntents.has(plan.intent);
    const rows = [];
    for (const {group, row} of projection.items) {
        if (group === 'historicalStates' && !history) continue;
        const sources = row.sourceIds.map(id => evidence.get(id));
        if (!sources.every(event => event && structural.allows(event))) continue;
        const timestamp = row.validFrom ?? row.timeline ?? sources.at(-1).occurredAt;
        const interval = row.eventTime ?? {from: timestamp, to: timestamp};
        // A fact may have been reported later. Its event interval admits only
        // the visible sources actually cited by this fact into the L2 corpus.
        if (!intersects(window, interval)) continue;
        for (const id of row.sourceIds) rawIds.add(id);
        const kind = row.type === 'relation' ? 'relation' : row.level === 0 ? 'profile' : row.level === 1 ? 'observation' : 'cell';
        rows.push({kind, group, row, interval, source: sources.at(-1)});
    }
    for (const row of projection.nodes.values()) {
        if (!row.sourceIds.every(id => rawIds.has(id))) continue;
        const source = evidence.get(row.sourceIds.at(-1));
        if (source) rows.push({kind: 'entity', group: 'entities', row, source,
            interval: {from: source.occurredAt, to: source.occurredAt}});
    }
    function rawDocument(id) {
        const event = state.known.get(id) ?? evidence.get(id);
        const doc = {id: keyOf('passage', id), kind: 'passage', group: state.retired.has(id) ? 'historicalStates' : 'l2Evidence',
            row: event, label: 'passage ' + id, sourceIds: [id], interval: {from: event.occurredAt, to: event.occurredAt}};
        documents.set(doc.id, doc);
        raw.set(id, doc);
        return doc;
    }
    // A graph or independent timeline can nominate any visible document.
    // Otherwise only text hits need a document, including temporal neighbors
    // drawn from the relevant session heads.
    const deferRaw = !graph && (temporal === false ||
        !history && !clock.explicit && !plan.order && plan.windows?.length === 0);
    if (!deferRaw) for (const id of rawIds.keys()) rawDocument(id);
    function resolve(span) {
        if (!span.doc) {
            span.doc = raw.get(span.passage.id) ?? rawDocument(span.passage.id);
            span.doc.span ??= span;
        }
        return span;
    }
    let supplemental = extraIndices.get(state.index);
    if (!supplemental) {
        supplemental = {index: new RetrievalIndex(), versions: new Map()};
        extraIndices.set(state.index, supplemental);
    }
    for (const {kind, group, row, interval, source} of rows) {
        const id = keyOf(kind, row.id);
        const text = kind === 'entity' ? [row.canonicalName, ...row.aliases].join(' / ') : row.content;
        const label = kind === 'entity' || kind === 'relation' ? kind + ' ' + text : kind + ' ' + row.id;
        const doc = {id, kind, group, row, text, label, interval, sourceIds: row.sourceIds};
        documents.set(id, doc);
        const key = derivedKey(row);
        if (key && keys?.entries.has(key)) {
            facts.set(key, doc);
            continue;
        }
        extra.set(id, doc);
        const annotation = [row.topic, ...(row.entities ?? [])].filter(Boolean).join(' ');
        const version = JSON.stringify([text, annotation, source.seq, source.sessionId, source.speaker, source.role, interval.from]);
        if (version === supplemental.versions.get(id)) continue;
        supplemental.index.set({id, seq: source.seq, sessionId: source.sessionId, occurredAt: interval.from, speaker: source.speaker,
            parts: [{text, role: source.role}], annotation});
        supplemental.versions.set(id, version);
    }
    if (supplemental.versions.size > Math.max(512, extra.size * 2)) {
        for (const id of supplemental.versions.keys()) if (!extra.has(id)) {
            supplemental.index.delete(id);
            supplemental.versions.delete(id);
        }
    }
    const views = [], names = new Set();
    let spanCount = 0, totalLength = 0;
    for (const [{index, vectors, ann}, ids] of [[state, rawIds], [keys ?? {}, facts], [supplemental, extra]]) {
        if (!ids.size || !index) continue;
        const docs = ids === rawIds ? raw : ids;
        const allowedKeys = useAnn && ann ? new Set() : null;
        const view = index.postingView(ids, passage => {
            // A citation admitted by a fact's interval may fall outside the
            // raw time window. It cannot compete as an independent dense hit.
            const direct = docs !== raw || rawIds === eligible ||
                eligible.has(passage.id) && clock.allows(eligible.get(passage.id));
            const doc = docs.get(passage.id);
            const span = {doc, passage, vectors: direct ? vectors : undefined};
            if (doc) doc.span ??= span;
            if (docs === raw) names.add(passage.speaker);
            spanCount++;
            totalLength += passage.length;
            if (allowedKeys && direct && ann.has(passage.key)) allowedKeys.add(passage.key);
            return span;
        });
        views.push({...view, ann: useAnn && ann, allowedKeys, vectors});
    }
    for (const [id, doc] of documents) if (!doc.span) documents.delete(id);
    return {raw, documents, views, names, spanCount, totalLength, resolve, clock, standing};
}

// Building an ACL filter needs only span keys. Fetch vector payloads on
// demand for exact scoring or the small graph-walk frontier.
function spanVector(span) {
    return span.vector ??= span.vectors?.get(span.passage.id)?.[span.passage.index];
}

function keepBest(map, span, score) {
    const id = span.doc.id;
    if (score > (map.get(id)?.score ?? 0)) map.set(id, {id, span, score});
}

function chooseSpan(hit, quality) {
    if (quality > (hit.span.doc.quality ?? 0)) {
        hit.span.doc.quality = quality;
        hit.span.doc.span = hit.span;
    }
}

function mergeQuery(list, merged, q, count = 64, sessions) {
    const shortlist = sessions && list.length > count ? new Set(diversify(list, count, sessions,
        hit => hit.span.doc.kind === 'passage' ? hit.span.doc.row.sessionId : null)) : null;
    for (const [index, hit] of (shortlist ? list : list.slice(0, count)).entries()) {
        if (shortlist && !shortlist.has(hit)) continue;
        const weight = q === 0 ? 1 : 0.8;
        const support = weight / (16 + index);
        const prior = merged.get(hit.id) ?? {id: hit.id, best: 0, sum: 0, queryIndices: []};
        prior.best = Math.max(prior.best, support);
        prior.sum += support;
        prior.queryIndices.push(q);
        prior.score = prior.best + Math.min(prior.best, prior.sum - prior.best) * 0.4;
        merged.set(hit.id, prior);
        chooseSpan(hit, support);
    }
}

// All text views share the same visible-document frequencies and average
// length. Raw passages and generated fact keys reuse their persisted postings.
function rankText(corpus, queries, vectors, sessions, width) {
    const lexical = new Map(), dense = new Map(), standing = new Map(), queryWeights = new Map(), speakers = new Set();
    const denseScores = new Map();
    let usedAnn = false;
    const queriesByTerm = queries.map(query => textFeatures(query).features);
    const postings = new Map(), n = corpus.spanCount;
    const length = corpus.totalLength / Math.max(1, n);
    for (const term of new Set(queriesByTerm.flatMap(terms => [...terms.keys()]))) {
        postings.set(term, corpus.views.flatMap(view => view.word(term).map(key => corpus.resolve(view.byKey.get(key)))));
    }
    for (const [q, terms] of queriesByTerm.entries()) {
        const sparse = new Map();
        for (const [term, [, importance]] of terms) {
            const hits = postings.get(term);
            if (!hits.length) continue;
            const idf = Math.log1p((n - hits.length + 0.5) / (hits.length + 0.5)) ** 1.16 * importance;
            queryWeights.set(term, Math.max(queryWeights.get(term) ?? 0, q ? idf * 0.8 : idf));
            for (const span of hits) {
                const [tf, boost] = span.passage.terms.get(term);
                const norm = 1.25 * (0.3 + 0.7 * span.passage.length / length);
                const value = idf * (0.35 + 2.25 * tf / (tf + norm)) * Math.sqrt(boost);
                sparse.set(span, (sparse.get(span) ?? 0) + value);
            }
        }
        const matchedNames = new Set();
        for (const name of corpus.names) {
            const parts = textFeatures(name).features;
            if (parts.size && [...parts.keys()].every(t => terms.has(t))) {
                matchedNames.add(name);
                speakers.add(name);
            }
        }
        const perDoc = new Map(), context = new Map();
        let peak = 0;
        for (const score of sparse.values()) peak = Math.max(peak, score);
        for (const [span, value] of sparse) {
            const score = value * (matchedNames.has(span.passage.speaker) ? 1.1 : 1);
            if (span.doc.kind !== 'profile') keepBest(perDoc, span, score);
            if (!['observation','profile'].includes(span.doc.kind)) continue;
            const labels = [span.doc.row.topic, ...(span.doc.row.entities ?? [])].filter(Boolean);
            const subjectMatch = labels.some(name => {
                const words = textFeatures(name).features;
                return words.size && [...words.keys()].every(term => terms.has(term));
            });
            if (subjectMatch || corpus.standing && value >= peak / 4) keepBest(context, span, score);
        }
        mergeQuery([...perDoc.values()].sort(descending), lexical, q, width, sessions);
        const vector = vectors[q], semantic = new Map();
        function add(span, score) {
            // L1 uses raw source similarities, before channel floors and rank fusion.
            if ((!span.doc || span.doc.kind === 'passage') && score > (denseScores.get(span.passage.id) ?? -Infinity)) {
                denseScores.set(span.passage.id, score);
            }
            if (score > 0) keepBest(semantic, corpus.resolve(span), score);
        }
        let shortlisted = false;
        if (vector) for (const view of corpus.views) {
            if (!view.vectors?.size) continue;
            const hits = annCandidates(view.ann, vector, view.allowedKeys, width);
            if (hits) {
                shortlisted = true;
                for (const {key, score} of hits) add(view.byKey.get(key), score);
            } else for (const span of view.byKey.values()) {
                const other = spanVector(span);
                if (other?.values.length === vector.values.length) add(span, cosine(vector, other));
            }
        }
        usedAnn ||= shortlisted;
        const semanticRows = [...semantic.values()].sort(descending);
        const floor = denseFloor(semanticRows, shortlisted);
        const denseHits = semanticRows.filter(hit => hit.score >= floor);
        // Apply the width after any reserved session seats have been filled.
        mergeQuery(denseHits, dense, q, shortlisted ? Math.max(width, 64) : width, sessions);
        if (corpus.standing) for (const hit of denseHits.slice(0, 8)) {
            if (hit.span.doc.kind === 'observation' && hit.score >= 0.5) keepBest(context, hit.span, hit.score * 2);
        }
        mergeQuery([...context.values()].sort(descending), standing, q, 6);
    }
    return {lexical: [...lexical.values()].sort(descending), dense: [...dense.values()].sort(descending),
        standing: [...standing.values()].sort(descending), queryWeights, speakers, denseScores, usedAnn};
}

function graphNeighbors(corpus, projection, dense) {
    const {documents, views} = corpus;
    const adjacency = new Map(), names = new Map(), validEntitySources = new Map();
    function link(from, to, label, group, weight = 1) {
        if (!documents.has(from) || !documents.has(to) || from === to) return;
        if (!adjacency.has(from)) adjacency.set(from, new Map());
        const byGroup = adjacency.get(from);
        if (!byGroup.has(group)) byGroup.set(group, []);
        byGroup.get(group).push({to, label, weight});
    }
    function pair(a, b, forward, back, group) {
        link(a, b, forward, group);
        link(b, a, back, group);
    }
    for (const doc of documents.values()) if (doc.kind === 'entity') {
        for (const name of [doc.row.canonicalName, ...doc.row.aliases]) names.set(nameKey(name), doc.id);
        validEntitySources.set(doc.id, new Set(projection.identitySources?.get(doc.row.id) ?? []));
    }
    for (const doc of documents.values()) {
        const {id, row, kind} = doc;
        if (kind === 'passage' || kind === 'entity') continue;
        for (const source of doc.sourceIds) pair(id, keyOf('passage', source), 'cites', 'supports', 'source');
        for (const name of row.entities ?? []) pair(id, names.get(nameKey(name)), 'mentions', 'mentioned by', 'mention');
        if (kind !== 'relation') continue;
        const subject = keyOf('entity', row.subjectId);
        const object = row.objectId ? keyOf('entity', row.objectId) : names.get(nameKey(row.objectText));
        pair(subject, id, 'subject of', 'subject', 'relation');
        pair(object, id, 'object of', 'object', 'relation');
        for (const endpoint of [subject, object]) {
            const sources = validEntitySources.get(endpoint);
            if (sources) for (const source of doc.sourceIds) sources.add(source);
        }
        // Preserve the underlying edge ID even on the contracted transition.
        pair(subject, object, row.predicate + ' [' + row.id + ']', 'inverse ' + row.predicate + ' [' + row.id + ']', 'relation');
        if (row.unitId) pair(id, keyOf('cell', row.unitId), 'grounded in', 'asserts', 'source');
        if (row.supersededBy) pair(id, keyOf('relation', row.supersededBy), 'succeeded by', 'supersedes', 'relation');
    }
    for (const doc of documents.values()) if (doc.kind === 'entity') {
        const sources = validEntitySources.get(doc.id);
        for (const id of sources) pair(doc.id, keyOf('passage', id), 'evidenced by', 'identifies', 'source');
        if (doc.row.profileId) pair(doc.id, keyOf('profile', doc.row.profileId), 'profile', 'describes', 'mention');
    }
    // Chronological links never join unrelated sessions or branch continuations.
    const sessions = Map.groupBy([...corpus.raw.values()].filter(doc => doc.row.sessionId !== 'default'),
        doc => JSON.stringify([doc.row.branch, doc.row.sessionId]));
    for (const group of sessions.values()) {
        group.sort((a, b) => a.row.seq - b.row.seq);
        for (let i = 1; i < group.length; i++) pair(group[i - 1].id, group[i].id, 'later turn', 'earlier turn', 'time');
    }
    const phrases = new Map(), cache = new Map();
    const maxDegree = Math.max(4, Math.min(24, Math.ceil(documents.size * 0.06)));
    function withPhrase(term) {
        if (!phrases.has(term)) {
            const ids = new Set();
            for (const view of views) {
                for (const key of view.phrase(term)) ids.add(view.byKey.get(key).doc.id);
                if (ids.size > maxDegree) break;
            }
            phrases.set(term, ids.size > maxDegree ? [] : [...ids]);
        }
        return phrases.get(term);
    }
    const denseHeads = dense.slice(0, 18).map(hit => documents.get(hit.id));
    const weights = {relation: 0.40, source: 0.30, mention: 0.12, phrase: 0.11, semantic: 0.05, time: 0.02};
    return id => {
        if (cache.has(id)) return cache.get(id);
        const span = documents.get(id).span, groups = new Map(adjacency.get(id));
        const shared = [...span.passage.phrases].map(([term, boost]) => {
            const others = withPhrase(term);
            return {term, others, weight: others.length > 1 ? boost / Math.sqrt(others.length) : 0};
        }).filter(edge => edge.weight).sort((a, b) => b.weight - a.weight).slice(0, 8);
        groups.set('phrase', shared.flatMap(({term, others, weight}) => others.filter(to => to !== id)
            .map(to => ({to, weight: weight / (others.length - 1), label: 'phrase ' + term}))));
        const vector = spanVector(span);
        const semantic = vector ? denseHeads.flatMap(doc => {
            const other = spanVector(doc.span);
            if (doc.id === id || other?.values.length !== vector.values.length) return [];
            const similarity = cosine(vector, other);
            return similarity > 0.55 ? [{to: doc.id, weight: similarity - 0.55, label: 'semantic neighbor'}] : [];
        }).sort((a, b) => b.weight - a.weight).slice(0, 3) : [];
        groups.set('semantic', semantic);
        const links = [...groups].filter(([, edges]) => edges.length).map(([group, edges]) => ({weight: weights[group], edges}));
        cache.set(id, links);
        return links;
    };
}

function timelineRanks(corpus, text, {temporal, queries, plan, referenceTime, history}) {
    if (temporal === false) return [];
    const windows = plan.windows ?? plan.timeWindows ?? temporalPlan(queries[0], temporal, referenceTime).windows;
    const order = temporal?.order ?? plan.order;
    const explicit = corpus.clock.explicit;
    const relevance = new Map();
    for (const rows of [text.lexical, text.dense]) for (const [i, hit] of rows.slice(0, 32).entries()) {
        relevance.set(hit.id, Math.max(relevance.get(hit.id) ?? 0, 1 / (1 + i / 6)));
    }
    if (!windows.length && !explicit && !order && !history) {
        const related = [...corpus.raw.values()].filter(doc => relevance.has(doc.id) && doc.row.sessionId !== 'default');
        const sessions = Map.groupBy(related, doc => JSON.stringify([doc.row.branch, doc.row.sessionId]));
        const neighbors = new Map();
        for (const session of sessions.values()) {
            session.sort((a, b) => a.row.seq - b.row.seq);
            for (let i = 1; i < session.length; i++) {
                const a = session[i - 1], b = session[i];
                if (b.row.seq - a.row.seq > 2) continue;
                for (const doc of [a, b]) neighbors.set(doc.id, {id: doc.id, score: relevance.get(doc.id)});
            }
        }
        return [...neighbors.values()].sort(descending);
    }
    const ranked = new Map();
    function add(doc, score, at) {
        if (doc && score > (ranked.get(doc.id)?.score ?? 0)) ranked.set(doc.id, {id: doc.id, score, at});
    }
    for (const doc of corpus.documents.values()) {
        if (doc.kind === 'entity' || doc.kind === 'profile') continue;
        const match = windows.some(window => intersects(window, doc.interval));
        const support = relevance.get(doc.id) ?? 0;
        if (windows.length && !match || !match && !explicit && !support) continue;
        const score = (match ? 1.3 : explicit ? 1 : 0.5) * (1 + support);
        add(doc, score, doc.interval.from);
        if (doc.kind === 'cell' || doc.kind === 'relation') {
            for (const source of doc.sourceIds) add(corpus.raw.get(source), score / Math.sqrt(doc.sourceIds.length), doc.interval.from);
        }
    }
    const direction = order === 'asc' ? 1 : -1;
    return [...ranked.values()].sort((a, b) => b.score - a.score || direction * (a.at - b.at) || a.id.localeCompare(b.id));
}

// All five channels operate on one materialized ACL/branch/time projection.
// Vector and posting access is local. No per-candidate storage call is made.
export function retrieveFiveWays({state, keys, projection, queries, queryVectors = [], plan = {}, temporal, referenceTime,
    history = false, limit = 48, graph = true, archivePrefilter = false, sessions, adaptiveDepth = false, ann = true}) {
    const archiveIds = archivePrefilter && !history && !queryVectors.some(Boolean) && !plan.windows?.length &&
        !Object.values(temporal || {}).some(value => value != null && value !== false) ?
        state.index.archiveCandidates(queries, state.active) : undefined;
    const corpus = scopedCorpus({state, keys, projection, temporal, history, referenceTime, plan, archiveIds, graph,
        useAnn: ann !== false && queryVectors.some(Boolean)});
    const text = rankText(corpus, queries, queryVectors, sessions, sessions || adaptiveDepth ? Math.max(64, limit) : 64);
    const linked = graph ? heterogeneousPageRank(corpus.documents, text.lexical, text.dense,
        graphNeighbors(corpus, projection, text.dense)) : [];
    const timeline = timelineRanks(corpus, text, {temporal, queries, plan, referenceTime, history});
    const lists = {lexical: text.lexical, dense: text.dense, graph: linked, temporal: timeline, standing: text.standing};
    const fused = new Map(), channels = {};
    for (const [channel, rows] of Object.entries(lists)) {
        channels[channel] = rows.length;
        const n = Math.max(64, limit);
        const selected = sessions && rows.length > n ? new Set(diversify(rows, n, sessions, hit => {
            const doc = corpus.documents.get(hit.id);
            return doc.kind === 'passage' ? doc.row.sessionId : null;
        })) : null;
        for (const [rank, hit] of (selected ? rows : rows.slice(0, n)).entries()) {
            if (selected && !selected.has(hit)) continue;
            const doc = corpus.documents.get(hit.id);
            if (doc.kind === 'profile' && !text.standing.some(hit => hit.id === doc.id)) continue;
            const record = fused.get(hit.id) ?? {id: doc.id, kind: doc.kind, group: doc.group, row: doc.row, sourceIds: doc.sourceIds,
                passage: doc.span.passage, text: doc.kind === 'passage' ? doc.row.speaker + ': ' + doc.span.passage.text : doc.text,
                score: 0, channels: {}, terms: [], paths: [], queryIndices: new Set()};
            record.score += channelWeights[channel] / (32 + rank);
            record.channels[channel] = hit.score;
            if (hit.paths) record.paths = hit.paths;
            for (const q of hit.queryIndices ?? []) record.queryIndices.add(q);
            fused.set(hit.id, record);
        }
    }
    const ranked = [...fused.values()].sort(descending);
    // Reserve shortlist capacity for original reports when numerous facts,
    // edges and profiles describe the same few turns.
    const passages = ranked.filter(doc => doc.kind === 'passage'), reserved = Math.ceil(limit * 0.5);
    const selected = new Set(sessions ? diversify(passages, reserved, sessions, doc => doc.row.sessionId) : passages.slice(0, reserved));
    for (const doc of ranked) {
        if (selected.size >= limit) break;
        selected.add(doc);
    }
    const candidates = [...selected].sort(descending).map(doc => ({...doc, queryIndices: [...doc.queryIndices],
        matches: [...text.queryWeights.keys()].filter(term => doc.passage.terms.has(term))}));
    return {candidates, weights: text.queryWeights, speakers: text.speakers, channels, denseScores: text.denseScores,
        usedAnn: text.usedAnn, archiveCandidates: archiveIds?.size};
}
