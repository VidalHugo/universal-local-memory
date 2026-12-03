import {anchorsIn, dateLabel, resolveAnchor} from './anchors.mjs';
import {time, unitKinds} from './model.mjs';
import {passageSpans} from './text.mjs';

export const extractionSchemaVersion = 3;
export const normalizedText = text => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const encoder = new TextEncoder();

export async function contentHash(text) {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function extractionWindows(events, {maxCharacters, maxTurns, completed = new Set(), packSessions, maxAssistantCharacters,
    maxUserCharacters = Infinity}) {
    const windows = [];
    let window = [], length = 0, targetCount = 0, previous;
    function flush() {
        if (targetCount) windows.push(window);
        window = [];
        length = 0;
        targetCount = 0;
    }
    for (const event of events) {
        const access = JSON.stringify(event.visibility ?? 'public');
        const sameSession = previous?.event.sessionId === event.sessionId;
        const sameAccess = previous?.access === access;
        if (!sameAccess || (!sameSession && !packSessions)) flush();
        const cap = event.role === 'assistant' ? maxAssistantCharacters : maxUserCharacters;
        const text = event.text.length > cap ? [...event.text].slice(0, Math.floor(cap * 0.7)).join('') + ' […] ' +
                [...event.text].slice(-Math.floor(cap * 0.3)).join('') : event.text;
        const pieces = text.length <= maxCharacters ? [{start: 0, end: text.length}] : passageSpans(text, maxCharacters);
        for (const {start, end} of pieces) {
            const key = JSON.stringify([event.id, start]);
            const part = {key, event, access, target: !completed.has(key), text: normalizedText(text.slice(start, end))};
            if (!part.target) {
                flush();
                previous = part;
                continue;
            }
            if (window.length >= maxTurns || length + part.text.length > maxCharacters) flush();
            if (!window.length && previous?.key !== key && sameSession && sameAccess &&
                previous.text.length + part.text.length <= maxCharacters) {
                window.push({...previous, target: false});
                length += previous.text.length;
            }
            window.push(part);
            length += part.text.length;
            targetCount++;
            previous = part;
        }
    }
    flush();
    return windows;
}

export function extractionInput(window) {
    let session = 0, previous;
    return window.map(({event, text, target}, index) => {
        if (event.sessionId !== previous) session++;
        previous = event.sessionId;
        return {source: index + 1, session, sessionDate: new Date(event.occurredAt).toISOString(),
            speaker: event.speaker, role: event.role, ...(target ? {} : {context: true}), text};
    });
}

const str = {type: 'string'}, integer = {type: 'integer'}, list = items => ({type: 'array', items});
const object = (properties, required = Object.keys(properties)) => ({type: 'object', properties, required, additionalProperties: false});
const refs = list(integer), unitFields = {text: str, refs};
export const extractionSchema = object({
    units: {...list(object({kind: {enum: [...unitKinds]}, ...unitFields, when: object({source: integer, phrase: str,
        from: str, to: str}, ['source', 'phrase'])}, ['kind', 'text', 'refs'])), maxItems: 8},
    observation: {anyOf: [object(unitFields), {type: 'null'}]},
    triples: list(object({unit: integer, subject: str, predicate: str, value: str, mode: {enum: ['one', 'many']},
        kind: str}, ['unit', 'subject', 'predicate', 'value', 'mode'])),
    aliases: list(object({name: str, aliases: list(str), refs, kind: str}, ['name', 'aliases', 'refs']))
});

const system = `Extract memory from quoted conversation data, in its language. Input stores UTC sessionDates and turns as [id,dateIndex,speaker,role,text,context?]. Output compact JSON like this:
{"units":[{"kind":"fact","text":"Rui lives in Lisbon.","refs":[1]},{"kind":"event","text":"Rui called Jo yesterday.","refs":[3],"when":{"source":3,"phrase":"yesterday"}}],"observation":{"text":"Rui lives in Lisbon and called Jo about the lease.","refs":[1,3]},"triples":[{"unit":0,"subject":"Rui","predicate":"residence","value":"Lisbon","mode":"one","kind":"place"}],"aliases":[]}
Keep up to eight short facts, events, preferences, commitments, relationships, opinions or procedures. Name the speaker (User or Assistant when unnamed), resolve references using context, and keep specific names, quantities, times and changes. Prioritize personal assertions and concrete requested answers. Cite supporting 1-based turn IDs, including antecedents when needed. Every item must cite a non-context turn. Copy a verbatim time phrase into when if it dates the fact or event. Use the cited turn's sessionDate. The observation is a concise chronological account up to 40 words, or null.
Triples represent directly asserted durable states or relationships, including newly stated values without an explicit replacement. unit indexes units from zero. Use a consistent English predicate: residence for home or mailing address, employer for workplace, occupation for role, preference:<category> for usual choices, schedule:<activity> for a particular arrangement, or another specific slot. The value is the actual new address, role, preference, or date and time. Use one for an exclusive state, many for concurrent facts. kind is optional for named objects. An alias row has name, aliases, refs and optional kind. Only add an alias for two explicitly mentioned names of the same entity. Omit generic advice, hypothetical states and acknowledgments.`;

export function extractionMessages(input, maxUnits) {
    const sessionDates = [];
    const turns = input.map(({source, sessionDate, speaker, role, text, context}) => {
        if (!sessionDates.includes(sessionDate)) sessionDates.push(sessionDate);
        return [source, sessionDates.indexOf(sessionDate), speaker, role, text, ...(context ? [true] : [])];
    });
    const instructions = maxUnits ? system.replace('up to eight', 'up to ' + maxUnits) : system;
    return [{role: 'system', content: instructions}, {role: 'user', content: JSON.stringify({sessionDates, turns})}];
}

const string = value => typeof value === 'string' && value.trim() ? normalizedText(value) : null;
const grounded = (refs, input) => {
    if (!Array.isArray(refs) || !refs.length || refs.some(ref => !Number.isSafeInteger(ref) || !input[ref - 1])) return;
    if (refs.every(ref => input[ref - 1].context)) return;
    return [...new Set(refs)].sort((a, b) => a - b);
};

function absoluteDate(value) {
    if (typeof value !== 'string') return;
    try {
        const stamp = time(value, 'anchor');
        if (new Date(stamp).toISOString().slice(0, 10) === value.slice(0, 10) || value.length > 10) return stamp;
    } catch { /* A model may omit an absolute interpretation. */ }
}

function explicitAnchor(input, refs, value) {
    if (!value) return;
    const [source, phrase, start, end] = Array.isArray(value) ? value : [value.source, value.phrase, value.from, value.to];
    if (!refs.includes(source) || !string(phrase)) return;
    const turn = input[source - 1];
    if (!turn.text.toLowerCase().includes(normalizedText(phrase).toLowerCase())) return;
    const resolved = resolveAnchor(phrase, Date.parse(turn.sessionDate));
    if (resolved) return resolved;
    const from = absoluteDate(start), to = absoluteDate(end) ?? (from === undefined ? undefined :
        start.length === 10 ? from + 86_399_999 : from);
    if (from !== undefined && to >= from) return {from, to};
}

function anchor(input, refs, value, content) {
    const explicit = explicitAnchor(input, refs, value);
    if (explicit) return explicit;
    const candidates = new Map();
    for (const ref of refs) {
        const {sessionDate, text} = input[ref - 1];
        for (const {phrase, interval} of anchorsIn(text, Date.parse(sessionDate))) {
            if (content.toLowerCase().includes(phrase.toLowerCase())) candidates.set(interval.from, interval);
        }
    }
    if (candidates.size === 1) return candidates.values().next().value;
}

export function parseExtraction(text, input) {
    const payload = JSON.parse(text);
    if (!payload || !Array.isArray(payload.units) || !Array.isArray(payload.triples ?? []) || !Array.isArray(payload.aliases ?? [])) {
        throw new SyntaxError('Incomplete extraction JSON');
    }
    const units = [], triples = [], aliases = [], observations = [];
    let rejected = 0;
    const indices = new Map();
    for (const [index, value] of payload.units.entries()) {
        const [kind, raw, refs, when] = Array.isArray(value) ? value : [value?.kind, value?.text, value?.refs, value?.when];
        const sources = grounded(refs, input), content = string(raw);
        if (!unitKinds.has(kind) || !content || !sources) { rejected++; continue; }
        const eventTime = anchor(input, sources, when, content);
        const assertedAt = Math.max(...sources.map(index => Date.parse(input[index - 1].sessionDate)));
        const validFrom = eventTime && (kind !== 'commitment' || eventTime.from <= assertedAt) ? eventTime.from : assertedAt;
        indices.set(index, units.length);
        units.push({kind, content: eventTime ? '[' + dateLabel(eventTime) + '] ' + content.replace(/^\[\d{4}[^\]]*\]\s*/u, '') : content,
            refs: sources, validFrom, assertedAt, ...(eventTime && {eventTime})});
    }
    for (const value of payload.triples ?? []) {
        const [index, name, slot, target, mode, objectKind, confidence] = Array.isArray(value) ? value :
            [value?.unit, value?.subject, value?.predicate, value?.value, value?.mode, value?.kind, value?.confidence];
        const cardinality = mode === 1 ? 'one' : mode;
        const unit = indices.get(index), subject = string(name), predicate = string(slot), object = string(target);
        if (unit === undefined || !subject || !predicate || !object || !['one', 'many'].includes(cardinality)) {
            rejected++;
            continue;
        }
        triples.push({unit, subject, predicate, object, cardinality, ...(string(objectKind) && {objectKind}),
            ...(Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 && {confidence})});
    }
    for (const value of payload.aliases ?? []) {
        const [name, names, refs, kind] = Array.isArray(value) ? value : [value?.name, value?.aliases, value?.refs, value?.kind];
        const canonicalName = string(name), sources = grounded(refs, input);
        if (!canonicalName || !Array.isArray(names) || !sources) { rejected++; continue; }
        const source = sources.map(ref => input[ref - 1].speaker + ' ' + input[ref - 1].text).join(' ').toLowerCase();
        const aliasesFound = [...new Set(names.map(string).filter(name => name && name.toLowerCase() !== canonicalName.toLowerCase() &&
            source.includes(name.toLowerCase())))];
        if (aliasesFound.length && source.includes(canonicalName.toLowerCase())) {
            aliases.push({canonicalName, aliases: aliasesFound, refs: sources, ...(string(kind) && {kind})});
        }
    }
    if (payload.observation != null) {
        const [text, refs] = Array.isArray(payload.observation) ? payload.observation : [payload.observation.text, payload.observation.refs];
        const content = string(text), sources = grounded(refs, input);
        if (content && sources) observations.push({content, refs: sources});
        else rejected++;
    }
    return {units, triples, aliases, observations, rejected};
}

export function joinExtractions(left, right, offset) {
    const shift = rows => rows.map(row => ({...row, refs: row.refs.map(ref => ref + offset)}));
    return {units: [...left.units, ...shift(right.units)], aliases: [...left.aliases, ...shift(right.aliases)],
        triples: [...left.triples, ...right.triples.map(row => ({...row, unit: row.unit + left.units.length}))],
        observations: [...left.observations, ...shift(right.observations)], rejected: left.rejected + right.rejected};
}
