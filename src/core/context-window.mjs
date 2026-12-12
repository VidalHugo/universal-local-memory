import {bytes, makeExcerpt} from './retrieval.mjs';
import {count} from './model.mjs';
import {formatProceduralDirective} from './procedural.mjs';

const presets = {compact: 700, balanced: 2000, deep: 4000};
const iso = n => new Date(n).toISOString().slice(0, 10);

// Keep token markers and Unicode line breaks as data, including in JSON
// strings (JSON.stringify leaves the Unicode separators verbatim).
export const escapeTokenMarkers = text => text.replaceAll('<|', '\\u003c|')
    .replace(/[\u0085\u2028\u2029]/gu, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
export const contextLine = text => escapeTokenMarkers(text.replace(/[\r\n]+/gu, ' '));

export async function contextBudget(options) {
    if (options.preset !== undefined && !Object.hasOwn(presets, options.preset)) throw new RangeError('Unknown budget preset');
    const tokens = options.budgetTokens ?? presets[options.preset];
    const byteLimit = options.budgetBytes ?? options.budget;
    const mode = tokens !== undefined || options.budgetBytes !== undefined || options.preset !== undefined ||
        options.proceduralFraming === true;
    const budget = count(byteLimit ?? (tokens === undefined ? 700 : Number.MAX_SAFE_INTEGER), 'budget');
    if (!mode) return {budget};
    if (tokens !== undefined) count(tokens, 'budgetTokens');
    const countTokens = tokens === undefined ? () => 0 :
        options.countTokens ?? (await import('./tokenizer/count.mjs')).countTokens;
    return {budget, tokens, countTokens};
}

export function adjacentTurns(state, hits, clock, qualifies) {
    if (!hits.length) return [];
    const index = new Map(), sessions = new Map();
    // Preserve actual turn positions. A hidden, erased or retired turn cannot
    // turn an offset of two into an offset of one after filtering.
    for (const event of state.events) {
        const key = JSON.stringify([event.branch, event.sessionId]);
        if (!sessions.has(key)) sessions.set(key, []);
        const turns = sessions.get(key);
        index.set(event.id, {turns, at: turns.length});
        turns.push(event);
    }
    const seen = new Set(hits.map(hit => hit.passage.id)), result = [];
    for (const hit of hits) {
        const origin = index.get(hit.passage.id);
        if (!origin) continue;
        for (const offset of [-1, 1]) {
            const event = origin.turns[origin.at + offset];
            if (!event || seen.has(event.id) || !state.active.has(event.id) || !clock.allows(event)) continue;
            if (qualifies && !qualifies(origin.turns[origin.at], event, offset)) continue;
            const spans = state.entries.get(event.id).passages;
            const span = offset < 0 ? spans.at(-1) : spans[0];
            if (!span) continue;
            seen.add(event.id);
            result.push({passage: {...span, id: event.id}, terms: [], matches: [], score: hit.score * 0.7,
                neighborOf: hit.passage.id});
        }
    }
    return result;
}

// Only include the turn that supplies a missing question, answer, or antecedent.
// Expand from the actual turn boundary, even when the winning excerpt is short.
export function completesDialogue(origin, neighbor, offset) {
    if (origin.speaker === neighbor.speaker) return false;
    const asks = text => /[?？]\s*["'”’）)]?\s*$/u.test(text);
    if (offset === 1) return asks(origin.text);
    if (asks(neighbor.text)) return true;
    return origin.text.length <= 180 && /^(?:(?:yes|yeah|no|that|it|they|those|there|so did I)\b|是的|对的|没错|那个|就是那|在那里)/iu.test(origin.text.trim());
}

const layers = ['memoryUnits', 'procedures', 'relations', 'historicalStates', 'l1Episodes', 'l0Profiles'];
const groups = {memoryUnits: 'Memory', procedures: 'Procedure', relations: 'Relation', historicalStates: 'Previous',
    l1Episodes: 'Observation', l0Profiles: 'Profile'};
const contextJson = values => escapeTokenMarkers(JSON.stringify(values));
export function formatDerived(row, group, options) {
    if (group === 'procedures' && options?.proceduralFraming === true) return formatProceduralDirective(row, options);
    const interval = row.eventTime ? ' Event ' + iso(row.eventTime.from) + '…' + iso(row.eventTime.to) :
        row.validFrom == null ? '' : ' From ' + iso(row.validFrom) + (row.validTo == null ? '' : ' until ' + iso(row.validTo));
    return groups[group] + interval + ' ' + contextJson([row.content, row.sourceIds]);
}

// Charge exactly the string delivered to the reader, including dates, labels,
// citations and punctuation. Preserve source offsets when growing an excerpt.
export function renderContext(pack, {state, primaryIds, neighborIds, limits, order, grow = false, gated = false, options}) {
    const {tokens = Infinity, budget, countTokens} = limits;
    const lines = [], sources = new Map(), keep = new Set();
    const formatSource = row => (state.warnings?.get(row.sourceId) ?? '') + contextJson([row.sourceId, iso(row.occurredAt), row.speaker, row.text,
        ...(row.supersededBy ? ['superseded'] : [])]);
    const fits = text => bytes(text) <= budget && countTokens(text) <= tokens;
    const append = line => {
        if (!fits([...lines, line].join('\n'))) return false;
        lines.push(line);
        return true;
    };
    function original(row) {
        if (!row || sources.has(row.sourceId)) return;
        const line = formatSource(row);
        if (!append(line)) {
            if (sources.size || !primaryIds.includes(row.sourceId)) return;
            const event = state.known.get(row.sourceId);
            let low = 1, high = bytes(row.text), best;
            while (low <= high) {
                const size = Math.floor((low + high) / 2);
                const excerpt = makeExcerpt(event, row, [], size);
                const next = formatSource({...row, ...excerpt});
                if (fits([...lines, next].join('\n'))) { best = excerpt; low = size + 1; }
                else high = size - 1;
            }
            if (!best?.text.trim() || !append(formatSource({...row, ...best}))) return;
            Object.assign(row, best);
        }
        sources.set(row.sourceId, {row, position: lines.length - 1});
    }
    const rows = new Map(pack.l2Evidence.map(row => [row.sourceId, row]));
    for (const id of primaryIds.slice(0, 3)) original(rows.get(id));
    const records = layers.flatMap(group => pack[group].filter(row => row.content).map(row => ({row, group})))
        .sort((a, b) => b.row.score - a.row.score);
    const derivedLines = [];
    function admit(record, reserve) {
        const {row, group} = record;
        if (keep.has(row) || gated && !row.sourceIds.every(id => sources.has(id))) return;
        const line = formatDerived(row, group, options);
        const portion = [...derivedLines, line].join('\n');
        if (reserve && (bytes(portion) > budget * 0.20 || countTokens(portion) > tokens * 0.20)) return;
        if (append(line)) { keep.add(row); derivedLines.push(line); }
    }
    if (!gated) for (const record of records) admit(record, true);
    for (const id of primaryIds) original(rows.get(id));
    for (const id of neighborIds) original(rows.get(id));
    for (const row of pack.historicalStates.filter(row => row.sourceId)) original(row);
    if (gated) for (const record of records) admit(record, true);
    if (grow) {
        for (const {row, position} of sources.values()) {
            const event = state.known.get(row.sourceId);
            if (!event || row.text.length === event.text.length) continue;
            if (gated && !primaryIds.includes(row.sourceId)) continue;
            // Grow around the winning passage. Binary search also handles
            // long single turns whose full text exceeds the reader budget.
            let low = 0, high = Math.max(row.start, event.text.length - row.end);
            if (gated) high = Math.min(high, 480);
            let best;
            while (low <= high) {
                const extra = Math.floor((low + high) / 2);
                let start = Math.max(0, row.start - extra), end = Math.min(event.text.length, row.end + extra);
                if (/[\uDC00-\uDFFF]/u.test(event.text[start] ?? '')) start--;
                if (/[\uDC00-\uDFFF]/u.test(event.text[end] ?? '')) end++;
                const value = {...row, start, end, text: event.text.slice(start, end)};
                const proposed = lines.with(position, formatSource(value)).join('\n');
                if (fits(proposed)) { best = value; low = extra + 1; } else high = extra - 1;
            }
            if (best) { Object.assign(row, best); lines[position] = formatSource(row); }
        }
    }
    for (const row of rows.values()) original(row);
    if (!gated) for (const record of records) admit(record, false);
    for (const group of layers) pack[group] = pack[group].filter(row => row.content ? keep.has(row) : sources.has(row.sourceId));
    pack.l2Evidence = [...sources.values()].map(item => item.row).filter(row => rows.has(row.sourceId));
    if (order) {
        const direction = order === 'asc' ? 1 : -1;
        pack.l2Evidence.sort((a,b) => direction * (a.occurredAt - b.occurredAt ||
            state.known.get(a.sourceId).seq - state.known.get(b.sourceId).seq));
        const positions = [...sources.values()].filter(item => rows.has(item.row.sourceId)).map(item => item.position);
        pack.l2Evidence.forEach((row, i) => { lines[positions[i]] = formatSource(row); });
        // BPE can merge punctuation with the following newline. Moving the
        // final line can change the token count even when every byte is kept.
        if (!fits(lines.join('\n'))) {
            const orderedText = lines.join('\n');
            pack.trace.beforeChronologicalBudgetCorrection = {tokens: countTokens(orderedText), bytes: bytes(orderedText)};
            for (const {row} of [...sources.values()].reverse()) {
                const position = lines.indexOf(formatSource(row));
                const event = state.known.get(row.sourceId);
                let low = 1, high = bytes(row.text) - 1, best;
                while (low <= high) {
                    const size = Math.floor((low + high) / 2);
                    const excerpt = makeExcerpt(event, row, [], size);
                    if (fits(lines.with(position, formatSource({...row, ...excerpt})).join('\n'))) {
                        best = excerpt; low = size + 1;
                    } else high = size - 1;
                }
                if (best?.text.trim()) {
                    Object.assign(row, best);
                    lines[position] = formatSource(row);
                    break;
                }
                lines.splice(position, 1);
                pack.l2Evidence = pack.l2Evidence.filter(item => item !== row);
                pack.historicalStates = pack.historicalStates.filter(item => item !== row);
                if (fits(lines.join('\n'))) break;
            }
        }
    }
    if (gated && order) {
        const delivered = new Set([...pack.l2Evidence, ...pack.historicalStates].map(row => row.sourceId));
        for (const {group, row} of records) if (keep.has(row) && !row.sourceIds.every(id => delivered.has(id))) {
            keep.delete(row);
            lines.splice(lines.indexOf(formatDerived(row, group, options)), 1);
            pack[group] = pack[group].filter(record => record !== row);
        }
    }
    const relationIds = new Set([...pack.relations, ...pack.historicalStates].flatMap(row => [row.subjectId, row.objectId]));
    pack.entities = pack.entities.filter(row => relationIds.has(row.id));
    pack.provenance = Object.fromEntries([...keep].map(row => [row.id, row.sourceIds]));
    pack.contextText = lines.join('\n');
    pack.trace.contextBytes = bytes(pack.contextText);
    if (limits.tokens !== undefined) pack.trace.contextTokens = countTokens(pack.contextText);
    pack.trace.budget = budget;
    pack.trace.budgetTokens = limits.tokens;
    pack.shouldAbstain = !lines.length;
    if (pack.shouldAbstain) pack.confidence = 0;
    return pack;
}
