import {discourseAnchors, dateLabel, relativeDateHeader} from './anchors.mjs';
import {escapeTokenMarkers, formatDerived} from './context-window.mjs';
import {attachProvenance, fitsContext, joinContextLayers, observationTimeline} from './hyper-pack.mjs';
import {bytes} from './retrieval.mjs';
import {passageSpans, textFeatures} from './text.mjs';
import {count} from './model.mjs';

const iso = stamp => new Date(stamp).toISOString().slice(0, 10);
const layers = ['memoryUnits', 'procedures', 'relations', 'historicalStates', 'l1Episodes', 'l0Profiles'];
const lowSurrogate = /[\uDC00-\uDFFF]/u;

function precedingUsers(state, clock) {
    const last = new Map(), result = new Map();
    // Visit actual turn positions. A hidden or future turn blocks adjacency.
    for (const event of state.events) {
        // state.events is the already fork-truncated lineage. A continuation
        // can follow its inherited user turn, but never sees a sibling's turn.
        const session = event.sessionId;
        const before = last.get(session);
        if (event.role === 'assistant' && before?.role === 'user' && state.active.has(before.id) && clock.allows(before)) {
            result.set(event.id, before);
        }
        last.set(session, event);
    }
    return result;
}

// Select a contiguous slice around a query hit. anchor === end keeps the
// trailing edge. Never bisect an astral character at either slice boundary.
function clip(text, start, end, anchor, size, counter) {
    if (counter(text.slice(start, end)) <= size) return {start, end};
    let lo = 1, hi = end - start, best;
    while (lo <= hi) {
        const width = Math.floor((hi + lo) / 2);
        let a = Math.max(start, Math.min(end - width, anchor - Math.floor(width / 3)));
        let b = a + width;
        if (lowSurrogate.test(text[a] ?? '')) a--;
        if (lowSurrogate.test(text[b] ?? '')) b++;
        if (counter(text.slice(a, b)) <= size) { best = {start: a, end: b}; lo = width + 1; }
        else hi = width - 1;
    }
    return best;
}

export function assistantWindows(event, weights, passage, cap, counter) {
    const text = event.text;
    if (counter(text) <= cap) return [{start: 0, end: text.length}];
    const candidates = passageSpans(text, 180).map(({start, end}) => {
        const piece = text.slice(start, end), words = textFeatures(piece).features;
        let score = 0, anchor = start, peak = 0;
        for (const [term, weight] of weights) if (words.has(term)) {
            score += weight;
            const at = piece.toLowerCase().indexOf(term);
            if (weight > peak && at >= 0) { anchor = start + at; peak = weight; }
        }
        if (start < passage.end && end > passage.start) score += 0.01;
        return {start, end, anchor, score};
    }).sort((a, b) => b.score - a.score || a.start - b.start);
    const anchorSize = Math.min(16, Math.floor(cap / 6));
    const windows = [clip(text, 0, text.length, 0, anchorSize, counter),
        clip(text, 0, text.length, text.length, anchorSize, counter)];
    const top = candidates.filter(row => row.score > 0).slice(0, cap >= 100 ? 3 : 1);
    const size = Math.floor((cap - 2 * anchorSize) / Math.max(1, top.length));
    for (const {start, end, anchor} of top) windows.push(clip(text, start, end, anchor, size, counter));
    const merged = [];
    for (const span of windows.filter(Boolean).sort((a,b) => a.start - b.start)) {
        const last = merged.at(-1);
        if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
        else merged.push(span);
    }
    return merged;
}

function sourceLine(event, spans, referenceTime, temporal) {
    const parts = spans.map(span => event.text.slice(span.start, span.end));
    const date = iso(event.occurredAt);
    const label = [event.id, event.sessionId, event.speaker, ...parts];
    if (!temporal) return escapeTokenMarkers(JSON.stringify([event.id, date, event.speaker, ...parts]));
    const header = relativeDateHeader(event.occurredAt, referenceTime);
    const notes = new Set(parts.flatMap(part => discourseAnchors(part, event.occurredAt)
        .filter(({phrase}) => !/^\d{4}[-/年]/u.test(phrase))
        .map(({phrase, interval}) => phrase + ' = ' + dateLabel(interval))));
    return header + ' ' + escapeTokenMarkers(JSON.stringify(label)) + (notes.size ? ' [' + [...notes].join(', ') + ']' : '');
}

export async function renderRoleContext(pack, {state, primary, primaryIds, neighborIds, clock, plan, query, weights,
    summaries, referenceTime, limits, order, options}) {
    const counter = options.countTokens ?? (await import('./tokenizer/count.mjs')).countTokens;
    const sourceCost = text => counter(escapeTokenMarkers(text));
    const threshold = count(options.assistantThresholdTokens ?? 192, 'assistantThresholdTokens');
    if (!threshold) throw new RangeError('assistantThresholdTokens must be positive');
    const hyper = options.layers === 'hyper';
    const timeline = observationTimeline({summaries: hyper ? summaries : [], state, clock, limits,
        ratio: options.l1BudgetRatio ?? 0.55, plan, primary, query, referenceTime: options.temporalHeaders ? referenceTime : undefined});
    const records = new Map([...pack.l2Evidence, ...pack.historicalStates.filter(r => r.sourceId)].map(r => [r.sourceId, r]));
    const premises = options.roleAwarePacking ? precedingUsers(state, clock) : new Map();
    const picked = new Map(), derived = [];
    const rank = new Map(primary.map((hit, i) => [hit.passage.id, {hit, i}]));
    function render(groups, additions = derived) {
        let sources = [...groups];
        if (order) sources.sort((a,b) => (order === 'asc' ? 1 : -1) *
            (a.event.occurredAt - b.event.occurredAt || a.event.seq - b.event.seq));
        return joinContextLayers(timeline, sources.map(item => item.line), additions.map(item => item.line));
    }
    function admit(event, row, premiseOf) {
        if (picked.has(event.id)) return true;
        const full = {start: 0, end: event.text.length}, meta = rank.get(event.id);
        const strong = meta && meta.i < 2 && (meta.hit.relevance ?? meta.hit.score) >= 0.7;
        const guarded = options.roleAwarePacking && event.role === 'assistant' && sourceCost(event.text) > threshold;
        const allowance = Math.max(1, Math.round(threshold * (strong ? 2 : 0.6)));
        let cap = allowance;
        do {
            const spans = guarded ? assistantWindows(event, weights, row ?? full, cap, sourceCost) :
                [options.roleAwarePacking ? full : {start: row.start, end: row.end}];
            if (!spans.length) return false;
            const line = sourceLine(event, spans, referenceTime, options.temporalHeaders);
            const group = {event, spans, row, line, premiseOf};
            if (fitsContext(render([...picked.values(), group]), limits)) {
                picked.set(event.id, group);
                return true;
            }
            cap = Math.floor(cap / 2);
        } while (guarded && cap >= 8);
        return false;
    }
    function include(id, premiseOnly = false) {
        const event = state.known.get(id), row = records.get(id);
        if (!event || !row) return;
        const before = premises.get(id);
        if (before && !admit(before, records.get(before.id), id)) return;
        if (!premiseOnly || event.role === 'user') admit(event, row);
    }
    if (primaryIds.length) include(primaryIds[0]);
    for (const id of primaryIds) include(id, true);
    for (const id of [...primaryIds, ...neighborIds, ...records.keys()]) include(id);
    const evidence = [...picked.values()];
    if (order) evidence.sort((a,b) => (order === 'asc' ? 1 : -1) *
        (a.event.occurredAt - b.event.occurredAt || a.event.seq - b.event.seq));
    const historic = [];
    pack.l2Evidence = [];
    for (const {event, spans, row, premiseOf} of evidence) for (const {start, end} of spans) {
        const entry = {...row, sourceId: event.id, sourceIds: [event.id], sessionId: event.sessionId, role: event.role,
            speaker: event.speaker, occurredAt: event.occurredAt, ingestedAt: event.ingestedAt, score: row?.score ?? 0,
            start, end, text: event.text.slice(start, end), ...(premiseOf && {premiseOf})};
        (state.retired.has(event.id) ? historic : pack.l2Evidence).push(entry);
    }
    for (const group of layers) {
        const rows = pack[group].filter(row => row.content && row.sourceIds.every(id => state.known.has(id)));
        pack[group] = [];
        if (hyper) continue;
        for (const row of rows) {
            const record = {row, line: escapeTokenMarkers(formatDerived(row, group))};
            if (fitsContext(render(evidence, [...derived, record]), limits)) {
                derived.push(record);
                pack[group].push(row);
            }
        }
    }
    pack.historicalStates.push(...historic);
    const entities = new Set([...pack.relations, ...pack.historicalStates].flatMap(r => [r.subjectId, r.objectId]));
    pack.entities = pack.entities.filter(r => entities.has(r.id));
    attachProvenance(pack, timeline, evidence.map(item => item.event), derived.map(item => item.row), hyper);
    pack.contextText = render(evidence);
    pack.trace.contextBytes = bytes(pack.contextText);
    pack.trace.contextTokens = counter(pack.contextText);
    pack.trace.budget = limits.budget;
    pack.trace.budgetTokens = limits.tokens;
    pack.shouldAbstain = !pack.contextText;
    pack.confidence = pack.shouldAbstain ? 0 : Math.max(pack.confidence, timeline.rows.length ? 0.5 : 0);
    return pack;
}
