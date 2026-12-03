import {anchorsIn, dateLabel} from './anchors.mjs';
import {entityAlias, nameKey} from './entity-graph.mjs';
import {contentHash} from './extraction.mjs';
import {textFeatures} from './text.mjs';

const kinds = new Set(['person', 'place', 'organization', 'thing']);
const uniq = values => [...new Set(values)];
const roles = new Map([['user', 'user'], ['用户', 'user'], ['使用者', 'user'], ['assistant', 'assistant'], ['助手', 'assistant']]);
const stateKinds = new Set(['fact', 'preference', 'commitment', 'relationship']);
const stateSlots = new Set(['residence', 'address', 'employer', 'occupation', 'status', 'relationship', 'membership', 'preference', 'schedule']);
const occurrenceSlots = new Set(['event', 'activity', 'action', 'occurrence']);

function stateCardinality(kind, predicate, cardinality) {
    const family = nameKey(predicate.split(':', 1)[0]);
    // Event occurrences can coexist. Some event statements also assert a
    // durable state, such as starting a job or booking an appointment.
    if (occurrenceSlots.has(family) || (!stateKinds.has(kind) && !stateSlots.has(family))) return 'many';
    return cardinality;
}

function namedSpeaker(subject, events) {
    if (/^(?:I|me|my|mine|我|本人)$/iu.test(subject)) return firstPersonSpeaker(events);
    const role = roles.get(nameKey(subject));
    if (!role) return subject;
    const speakers = uniq(events.filter(event => event.role === role).map(event => event.speaker));
    return speakers.length === 1 ? speakers[0] : subject;
}

const firstPerson = /\b(?:I|me|my|mine|we|our)\b|[我俺]/iu;
function firstPersonSpeaker(events) {
    const speakers = uniq(events.filter(event => firstPerson.test(event.text)).map(event => event.speaker));
    return speakers.length === 1 ? speakers[0] : undefined;
}

function attributedContent(content, events) {
    const speaker = firstPersonSpeaker(events);
    if (!speaker) return content;
    const leading = /^(\[\d{4}[^\]]*\]\s*)?(.*)$/su.exec(content);
    const prefix = leading[1] ?? '', claim = leading[2];
    const role = /^(?:the\s+)?(user\b|assistant\b|用户|使用者|助手)/iu.exec(claim);
    if (role && namedSpeaker(role[1], events) === speaker) return prefix + speaker + claim.slice(role[0].length);
    if (claim.toLowerCase().startsWith(speaker.toLowerCase())) return content;
    // Retain the source speaker even when the model omits the subject or leaves “I” untranslated.
    return prefix + speaker + ': ' + claim;
}

function refreshCachedAnchor(row, events) {
    if (row.eventTime) return row;
    const windows = new Map();
    const claim = row.content.replace(/^\[\d{4}[^\]]*\]\s*/u, '').toLowerCase();
    for (const event of events) for (const {phrase, interval} of anchorsIn(event.text, event.occurredAt)) {
        if (claim.includes(phrase.toLowerCase())) windows.set(JSON.stringify(interval), interval);
    }
    if (windows.size !== 1) return row;
    const [eventTime] = windows.values();
    const validFrom = row.kind === 'commitment' && eventTime.from > row.assertedAt ? row.assertedAt : eventTime.from;
    return {...row, eventTime, validFrom, content: '[' + dateLabel(eventTime) + '] ' + row.content.replace(/^\[\d{4}[^\]]*\]\s*/u, '')};
}

function mentions(value, text) {
    const phrase = nameKey(value), shared = nameKey(text);
    if (!phrase) return false;
    if (/\p{Script=Han}/u.test(phrase) ? shared.includes(phrase) : ` ${shared} `.includes(` ${phrase} `)) return true;
    const dateTime = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::00)?$/iu.exec(value);
    if (dateTime) {
        const [, date, clock] = dateTime;
        const citedText = text.normalize('NFKC');
        if (citedText.includes(date) && citedText.includes(clock)) return true;
    }
    const terms = [...textFeatures(phrase).features.keys()];
    if (terms.length < 2) return false;
    const found = textFeatures(shared).features;
    return terms.filter(term => found.has(term)).length >= Math.ceil(terms.length * 0.8);
}

function groundedTriples(result, eventsFor) {
    return result.triples.flatMap(triple => {
        const unit = result.units[triple.unit], originals = eventsFor(unit.refs);
        const subject = namedSpeaker(triple.subject, originals);
        const sources = originals.map(row => `${row.speaker} ${row.text}`).join(' ');
        const attached = mentions(triple.object, unit.content);
        if (!subject || !mentions(subject, sources) && !mentions(subject, unit.content)) return [];
        if (!attached && !mentions(triple.object, sources)) return [];
        return [{...triple, subject, attached}];
    });
}

function datedObservation(content, events) {
    const times = new Map();
    for (const event of events) for (const {phrase, interval} of anchorsIn(event.text, event.occurredAt)) {
        if (!times.has(phrase)) times.set(phrase, new Set());
        times.get(phrase).add(dateLabel(interval));
    }
    for (const [phrase, labels] of times) {
        if (labels.size === 1) content = content.replace(phrase, '[' + [...labels][0] + ']');
    }
    return content;
}

export async function materializeExtraction({result, window, key}, level) {
    const id = 'consolidation/' + await contentHash(JSON.stringify([key, window.map(part => part.key)]));
    const eventsFor = refs => refs.map(index => window[index - 1].event)
        .sort((a, b) => a.occurredAt - b.occurredAt || a.seq - b.seq);
    const sourcesFor = refs => uniq(eventsFor(refs).map(event => event.id));
    const grounded = groundedTriples(result, eventsFor);
    const byUnit = Map.groupBy(grounded, row => row.unit);
    const units = result.units.map((cached, index) => {
        const triples = byUnit.get(index) ?? [], events = eventsFor(cached.refs);
        const {refs, assertedAt, ...row} = refreshCachedAnchor(cached, events);
        const entities = uniq([...triples.filter(row => row.attached).map(row => row.subject), ...events.map(event => event.speaker)]);
        const validFrom = triples.some(row => row.attached && row.predicate.startsWith('schedule:')) ? Math.min(row.validFrom, assertedAt) : row.validFrom;
        return {...row, content: attributedContent(row.content, events), validFrom, id: id + '/u' + index,
            sourceIds: sourcesFor(refs), entities, generated: true};
    });
    const summaries = level === 'cells' ? [] : result.observations.map(({refs, content}, index) => {
        const events = eventsFor(refs), entities = uniq(events.map(event => event.speaker));
        const from = events[0].occurredAt, timeline = events.at(-1).occurredAt;
        return {id: id + '/s' + index, level: 1, topic: entities.join(', '), entities, timeline,
            content: '[' + dateLabel({from, to: timeline}) + '] ' + datedObservation(content, events),
            sourceIds: sourcesFor(refs), generated: true};
    });
    const entities = [], relations = [];
    if (level === 'graph') {
        function node(canonicalName, sourceIds, kind, aliases = []) {
            const idForNode = id + '/e' + entities.length;
            entities.push({id: idForNode, canonicalName, sourceIds, kind: kinds.has(kind) ? kind : 'unknown', aliases});
            return idForNode;
        }
        for (const {canonicalName, aliases, refs, kind} of result.aliases) {
            const scopedAliases = aliases.filter(alias => entityAlias(alias) && nameKey(alias) !== nameKey(canonicalName));
            if (scopedAliases.length) node(canonicalName, sourcesFor(refs), kind, scopedAliases);
        }
        for (const {unit, subject, predicate, object, cardinality, objectKind, confidence, attached} of grounded) {
            const {id: unitId, sourceIds, validFrom, kind: unitKind} = units[unit];
            const kind = units[unit].entities.some(name => nameKey(name) === nameKey(subject)) ? 'person' : 'unknown';
            const subjectId = node(subject, sourceIds, kind);
            const objectId = kinds.has(objectKind) && entityAlias(object) ? node(object, sourceIds, objectKind) : null;
            relations.push({id: id + '/r' + relations.length, unitId: attached ? unitId : null, subjectId, predicate, objectId, objectText: object,
                cardinality: stateCardinality(unitKind, predicate, cardinality), confidence,
                validFrom: attached ? validFrom : result.units[unit].assertedAt, sourceIds});
        }
    }
    return {units, summaries, entities, relations, ungroundedTriples: result.triples.length - grounded.length};
}
