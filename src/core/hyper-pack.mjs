import {bytes} from './retrieval.mjs';
import {textFeatures} from './text.mjs';
import {relativeDateHeader} from './anchors.mjs';
import {escapeTokenMarkers} from './context-window.mjs';

const heading = 'Layer 1 — Chronological L1 Observation Timeline';
const zoomHeading = 'Layer 2 — Verbatim L2 Zoom-In Excerpts';
const chronological = (a, b) => a.timeline - b.timeline || a.id.localeCompare(b.id);

export function fitsContext(text, limits) {
    return bytes(text) <= limits.budget && (limits.tokens === undefined || limits.countTokens(text) <= limits.tokens);
}

export function joinContextLayers(timeline, sourceLines, derivedLines) {
    return [timeline.text, ...(sourceLines.length && timeline.rows.length ? [zoomHeading] : []),
        ...sourceLines, ...derivedLines].filter(Boolean).join('\n');
}

export function attachProvenance(pack, timeline, events, derived, hyper) {
    const links = [...events.map(event => [event.id, [event.id]]),
        ...[...timeline.rows, ...derived].map(row => [row.id, [...row.sourceIds]])];
    pack.provenance = Object.fromEntries(links);
    if (hyper) {
        pack.l1Episodes = timeline.rows.map(row => ({...structuredClone(row), score: 1}));
        pack.trace.hyper = {visibleObservations: timeline.visible, includedObservations: timeline.rows.length,
            selection: timeline.mode, uniqueSources: new Set(links.flatMap(([,ids]) => ids)).size};
    }
}

// The source gate is deliberately independent of the L2 shortlist. An
// observation spanning two reports is visible only when *both* are in scope.
export function observationTimeline({summaries, state, clock, limits, ratio, plan, primary, query, referenceTime}) {
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) throw new RangeError('l1BudgetRatio must be between 0 and 1');
    const eligible = summaries.filter(row => row.level === 1 && row.observation && row.sourceIds.length &&
        row.sourceIds.every(id => state.active.has(id) && clock.allows(state.active.get(id))));
    const quota = {budget: Math.floor(limits.budget * ratio), countTokens: limits.countTokens,
        tokens: limits.tokens === undefined ? undefined : Math.floor(limits.tokens * ratio)};
    const result = {visible: eligible.length, rows: [], text: '', mode: 'all'};
    if (!eligible.length) return result;
    function dateFor(row) {
        return referenceTime === undefined ? new Date(row.timeline).toISOString().slice(0, 10) : relativeDateHeader(row.timeline, referenceTime);
    }
    function render(rows) {
        if (!rows.length) return '';
        const out = [heading];
        let prevGroup = null;
        for (const row of rows) {
            const date = dateFor(row);
            const sid = row.observation.sessionId;
            const group = date + '\0' + sid;
            if (group !== prevGroup) {
                out.push(escapeTokenMarkers('## ' + date + ' (' + sid + ')'));
                prevGroup = group;
            }
            out.push(escapeTokenMarkers('- [' + row.sourceIds.join(',') + '] ' + row.content));
        }
        return out.join('\n');
    }
    const sorted = [...eligible].sort(chronological);
    // Check the full grouped timeline incrementally in bounded chunks.
    let full = heading, prevGroup = null;
    for (let start = 0; start < sorted.length; start += 32) {
        const chunk = [];
        for (const row of sorted.slice(start, start + 32)) {
            const date = dateFor(row), sid = row.observation.sessionId, group = date + '\0' + sid;
            if (group !== prevGroup) {
                chunk.push(escapeTokenMarkers('## ' + date + ' (' + sid + ')'));
                prevGroup = group;
            }
            chunk.push(escapeTokenMarkers('- [' + row.sourceIds.join(',') + '] ' + row.content));
        }
        full += '\n' + chunk.join('\n');
        if (!fitsContext(full, quota)) break;
        if (start + 32 >= sorted.length) return {...result, rows: sorted, text: full};
    }
    const weights = textFeatures(query).features;
    const sources = new Map(primary.map(hit => [hit.passage.id, hit.score]));
    const candidates = eligible.map(row => {
        const words = textFeatures(row.content).features;
        let lexical = 0;
        for (const [term, [,boost]] of weights) if (words.has(term)) lexical += boost;
        const support = Math.max(0, ...row.sourceIds.map(id => sources.get(id) ?? 0));
        const window = plan.windows.some(w => row.timeline >= w.from && row.timeline <= w.to);
        return {row, score: lexical / (1 + lexical) + support + Number(window)};
    }).sort((a, b) => b.score - a.score || b.row.timeline - a.row.timeline || a.row.id.localeCompare(b.row.id));
    result.mode = 'ranked';
    let remainingBytes = quota.budget - bytes(heading), remainingTokens = quota.tokens ?? Infinity;
    for (const {row} of candidates) {
        const entry = escapeTokenMarkers('- [' + row.sourceIds.join(',') + '] ' + row.content);
        if (bytes(entry) >= remainingBytes || (limits.tokens !== undefined && limits.countTokens(entry) > remainingTokens + 2)) continue;
        const trial = [...result.rows, row].sort(chronological);
        const text = render(trial);
        if (fitsContext(text, quota)) {
            result.rows = trial;
            result.text = text;
            remainingBytes = quota.budget - bytes(text);
            if (limits.tokens !== undefined) remainingTokens = quota.tokens - limits.countTokens(text);
            if (remainingBytes < 8 || remainingTokens < 3) break;
        }
    }
    return result;
}
