import {bytes} from './retrieval.mjs';
import {textFeatures} from './text.mjs';
import {relativeDateHeader} from './anchors.mjs';
import {contextLine} from './context-window.mjs';
import {jointRerank} from './hop-search.mjs';

const heading = 'Layer 1 — Chronological L1 Observation Timeline';
const zoomHeading = 'Layer 2 — Verbatim L2 Zoom-In Excerpts';
const chronological = (a, b) => a.timeline - b.timeline || a.id.localeCompare(b.id);
function observationLine(row, warnings) {
    const labels = warnings?.size ? [...new Set(row.sourceIds.map(id => warnings.get(id)))].join('') : '';
    return contextLine('- [' + row.sourceIds.join(',') + '] ' + labels + row.content);
}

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

// The same source gate precedes scoring, external reranking and display.
function prepareTimeline({summaries, state, clock, limits, ratio, referenceTime}) {
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) throw new RangeError('l1BudgetRatio must be between 0 and 1');
    const eligible = summaries.filter(row => row.level === 1 && row.observation && row.sourceIds.length &&
        row.sourceIds.every(id => state.active.has(id) && clock.allows(state.active.get(id))));
    const quota = {budget: Math.floor(limits.budget * ratio), countTokens: limits.countTokens,
        tokens: limits.tokens === undefined ? undefined : Math.floor(limits.tokens * ratio)};
    function dateFor(row) {
        return referenceTime === undefined ? new Date(row.timeline).toISOString().slice(0, 10) : relativeDateHeader(row.timeline, referenceTime);
    }
    function render(rows, checkChunks = false) {
        if (!rows.length) return '';
        const out = [heading];
        let prevGroup = null;
        for (const [index, row] of rows.entries()) {
            const date = dateFor(row);
            const sid = row.observation.sessionId;
            const group = date + '\0' + sid;
            if (group !== prevGroup) {
                out.push(contextLine('## ' + date + ' (' + sid + ')'));
                prevGroup = group;
            }
            out.push(observationLine(row, state.warnings));
            if (checkChunks && index % 32 === 31 && !fitsContext(out.join('\n'), quota)) return;
        }
        return out.join('\n');
    }
    const sorted = eligible.toSorted(chronological);
    const full = render(sorted, true);
    const all = full !== undefined && fitsContext(full, quota);
    return {eligible, quota, render, result: {visible: eligible.length, rows: all ? sorted : [],
        text: all ? full : '', mode: all ? 'all' : 'ranked', topMatchedSourceIds: []}};
}

// Keep the original Hyper scoring path for calls without the new capabilities.
const filler = new Set(('a an the and to of in for from on my your i we me you he she it did do does was were is are ' +
    'have has how many much what which when where who why all total count order about').split(' '));

function scoreObservations(eligible, {query, plan, primary = [], signals, denseScores, l1RerankScores, l1DenseRanking}) {
    const weights = textFeatures(query).features;
    const sources = new Map(primary.map(hit => [hit.passage.id, hit.score]));
    const enhanced = signals || l1DenseRanking || l1RerankScores;
    const frequencies = new Map();
    const documents = eligible.map(row => {
        const words = textFeatures(row.content).features, matches = [];
        for (const term of weights.keys()) {
            if (!words.has(term) || enhanced && filler.has(term)) continue;
            frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
            matches.push(term);
        }
        return {row, matches};
    });
    const terms = new Map();
    for (const [term, df] of frequencies) {
        const idf = enhanced ? Math.log1p((eligible.length - df + 0.5) / (df + 0.5)) : 1;
        terms.set(term, weights.get(term)[1] * idf);
    }
    const windows = [...(plan?.windows ?? []), ...(signals?.timeWindows ?? [])];
    return documents.map(({row, matches}) => {
        let lexical = 0;
        for (const term of matches) lexical += terms.get(term);
        const support = Math.max(0, ...row.sourceIds.map(id => sources.get(id) ?? 0));
        const dense = l1DenseRanking ? Math.max(...row.sourceIds.map(id => denseScores?.get(id) ?? 0)) : 0;
        const rerank = l1RerankScores?.get(row.id) ?? 0;
        const window = windows.some(w => row.timeline >= w.from && row.timeline <= w.to);
        const score = lexical / (1 + lexical) + support + Number(window) + dense + 2 * rerank;
        return {row, score, matched: lexical > 0 || dense >= 0.5 || rerank >= 0.5};
    }).sort((a, b) => b.score - a.score || b.row.timeline - a.row.timeline || a.row.id.localeCompare(b.row.id));
}

function sessionRounds(candidates) {
    const rounds = [], seen = new Map();
    for (const candidate of candidates) {
        if (!candidate.matched) continue;
        const id = candidate.row.observation.sessionId, seat = seen.get(id) ?? 0;
        (rounds[seat] ??= []).push(candidate);
        seen.set(id, seat + 1);
    }
    return [...rounds.flat(), ...candidates.filter(hit => !hit.matched)];
}

function selectTimeline(input, prepared) {
    const {eligible, result, quota, render} = prepared;
    const {limits, signals} = input;
    if (!eligible.length) return result;
    const ranked = scoreObservations(eligible, input);
    function finish() {
        const included = new Set(result.rows);
        const targets = ranked.filter(hit => hit.matched && included.has(hit.row));
        result.topMatchedSourceIds = [...new Set(targets.flatMap(hit => hit.row.sourceIds))];
        return result;
    }
    if (result.mode === 'all') return finish();
    const candidates = signals?.needsCount || signals?.needsSum || signals?.needsOrder ? sessionRounds(ranked) : ranked;
    let remainingBytes = quota.budget - bytes(heading), remainingTokens = quota.tokens ?? Infinity;
    for (const {row} of candidates) {
        const entry = observationLine(row, input.state.warnings);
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
    return finish();
}

export function observationTimeline(input) {
    return selectTimeline(input, prepareTimeline(input));
}

export async function rankTimeline(input, rankOptions) {
    const prepared = prepareTimeline(input);
    if (!input.signals && !input.l1DenseRanking && prepared.result.mode === 'all') return prepared.result;
    if (input.l1DenseRanking && rankOptions.reranker && prepared.result.mode === 'ranked' &&
        prepared.quota.budget && prepared.quota.tokens !== 0) {
        const pool = prepared.eligible.map(row => ({id: row.id, kind: 'observation', text: row.content,
            sourceIds: row.sourceIds, score: 0}));
        const ranked = await jointRerank(input.query, pool, rankOptions);
        const l1RerankScores = new Map(ranked.map(hit => [hit.id, hit.relevance]));
        input = {...input, l1RerankScores};
    }
    return selectTimeline(input, prepared);
}
