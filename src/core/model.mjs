import {partitionKey} from './lineage.mjs';

export function identifier(value, name) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
        throw new TypeError(name + ' must be a non-empty string');
    }
    return value;
}

export function time(value, name) {
    if (typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}(?:T.+(?:Z|[+-]\d{2}:\d{2}))?$/iu.test(value)) {
        throw new TypeError(name + ' must have an explicit timezone or be a UTC date');
    }
    const result = typeof value === 'string' ? Date.parse(value) : value;
    if (!Number.isSafeInteger(result) || Math.abs(result) > 8.64e15) {
        throw new TypeError(name + ' must be a UTC date, ISO timestamp or epoch milliseconds');
    }
    return result;
}

export function count(value, name) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(name + ' must be a non-negative integer');
    return value;
}

export function numberInRange(value, name) {
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new RangeError(name + ' must be between 0 and 1');
    return value;
}

function record(value, name) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(name + ' must be an object');
    return value;
}

export function jsonObject(value, name) {
    const result = JSON.parse(JSON.stringify(record(value, name), (_, entry) => {
        if (typeof entry === 'undefined' || typeof entry === 'function' || typeof entry === 'symbol' ||
            (typeof entry === 'number' && !Number.isFinite(entry))) throw new TypeError(name + ' must contain JSON values');
        return entry;
    }));
    return record(result, name);
}

export function ids(value, name) {
    if (!Array.isArray(value)) throw new TypeError(name + ' must be an array');
    return [...new Set(Array.from(value, item => identifier(item, name)))];
}

function sources(value) {
    const sourceIds = ids(value, 'sourceIds');
    if (!sourceIds.length) throw new Error('A derived record requires at least one source');
    return sourceIds;
}

export function visibility(value = 'public', principal = null) {
    if (value === 'public') return 'public';
    if (value === 'private') return {readers: principal === null ? [] : [principal]};
    return {readers: ids(record(value, 'visibility').readers, 'readers').sort()};
}

export function canRead(event, principal) {
    return event.visibility === 'public' || (principal !== null && event.visibility.readers.includes(principal));
}

export function sameData(left, right) {
    if (Object.is(left, right)) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
        Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
    if (left instanceof Date) return left.getTime() === right.getTime();
    if (Array.isArray(left) && left.length !== right.length) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length &&
        keys.every(key => Object.hasOwn(right, key) && sameData(left[key], right[key]));
}

export function scopeOf(options, now) {
    const namespace = identifier(options.namespace ?? 'default', 'namespace');
    const branch = identifier(options.branch ?? 'main', 'branch');
    const principal = options.principal == null ? null : identifier(options.principal, 'principal');
    return {namespace, branch, principal, key: partitionKey(namespace, branch),
        asOf: time(options.asOf ?? now, 'asOf'), knownAt: time(options.knownAt ?? now, 'knownAt')};
}

export function makeEvent(input, scope, seq, now, replay = false) {
    record(input, 'Event');
    const {namespace, branch, principal} = scope;
    if ((input.namespace !== undefined && input.namespace !== namespace) ||
        (input.branch !== undefined && input.branch !== branch)) throw new Error('Event is outside the write scope');
    const tombstone = replay && input.tombstone === true;
    const role = identifier(input.role ?? 'user', 'role');
    return {
        id: identifier(input.id ?? crypto.randomUUID(), 'event id'),
        namespace, branch, seq: count(seq, 'seq'),
        sessionId: identifier(input.sessionId ?? 'default', 'sessionId'),
        speaker: identifier(input.speaker ?? role, 'speaker'), role,
        text: tombstone ? '' : identifier(input.text, 'text'),
        occurredAt: time(input.occurredAt ?? now, 'occurredAt'),
        ingestedAt: replay ? time(input.ingestedAt, 'ingestedAt') : now,
        visibility: visibility(input.visibility, principal),
        replaces: input.replaces == null ? null : identifier(input.replaces, 'replaces'),
        metadata: jsonObject(input.metadata ?? {}, 'metadata'),
        ...(tombstone ? {tombstone: true} : {})
    };
}

export const unitKinds = new Set(['fact', 'event', 'preference', 'commitment', 'procedure', 'opinion', 'relationship']);

export const isLearnedProcedure = row => row.kind === 'procedure' &&
    (row.outcome !== undefined || row.dependsOn !== undefined || row.repairOf !== undefined);

const dependencyKinds = new Set(['unit', 'relation', 'entity', 'source']);

export function normalizeDependencies(input) {
    if (!Array.isArray(input)) throw new TypeError('dependsOn must be an array');
    const refs = new Map();
    for (const item of input) {
        const {kind, id} = typeof item === 'string' ? {kind: 'unit', id: item} : record(item, 'dependency');
        if (!dependencyKinds.has(kind)) throw new TypeError('Unknown dependency kind');
        identifier(id, 'dependency id');
        refs.set(partitionKey(kind, id), {kind, id});
    }
    return [...refs.values()];
}

export function outcome(value) {
    if (!['success', 'failure', 'mixed'].includes(value)) throw new TypeError('Invalid procedure outcome');
    return value;
}

function steps(value, name) {
    if (!Array.isArray(value)) throw new TypeError(name + ' must be an array');
    return Array.from(value, step => identifier(step, name));
}

export function procedureFields(input) {
    const result = {};
    if (input.outcome !== undefined) result.outcome = outcome(input.outcome);
    if (input.strategy !== undefined) result.strategy = typeof input.strategy === 'string' ?
        identifier(input.strategy, 'strategy') : Array.isArray(input.strategy) ?
            steps(input.strategy, 'strategy') : jsonObject(input.strategy, 'strategy');
    if (input.steps !== undefined) result.steps = steps(input.steps, 'steps');
    if (input.antiPattern !== undefined) result.antiPattern = identifier(input.antiPattern, 'antiPattern');
    if (input.dependsOn !== undefined) result.dependsOn = normalizeDependencies(input.dependsOn);
    if (input.verificationChecks !== undefined) result.verificationChecks = steps(input.verificationChecks, 'verificationChecks');
    if (input.retryOf !== undefined) result.retryOf = identifier(input.retryOf, 'retryOf');
    if (input.repairOf !== undefined) result.repairOf = identifier(input.repairOf, 'repairOf');
    return result;
}

export function sortedJson(value) {
    if (Array.isArray(value)) return value.map(sortedJson);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson(value[key])]));
}

const scopeOperators = new Set(['$eq', '$ne', '$in', '$gt', '$gte', '$lt', '$lte', '$exists']);

export function normalizeConditions(input = {}) {
    const obj = sortedJson(jsonObject(input, 'scopeConditions'));
    const allowedValues = values => [...new Map(values.map(value => [JSON.stringify(value), value])).entries()]
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, value]) => value);
    for (const [key, condition] of Object.entries(obj)) {
        identifier(key, 'scope key');
        if (Array.isArray(condition)) { obj[key] = allowedValues(condition); continue; }
        if (condition === null || typeof condition !== 'object') continue;
        if (!Object.keys(condition).some(op => op.startsWith('$'))) continue;
        for (const [op, value] of Object.entries(condition)) {
            if (!scopeOperators.has(op) || op === '$in' && !Array.isArray(value) ||
                op === '$exists' && typeof value !== 'boolean' ||
                ['$gt', '$gte', '$lt', '$lte'].includes(op) && typeof value !== 'number' && typeof value !== 'string') {
                throw new TypeError('Invalid scope comparator ' + op);
            }
            if (op === '$in') condition[op] = allowedValues(value);
        }
    }
    return obj;
}

export function makeUnit(input, now) {
    record(input, 'MemoryUnit');
    if (!unitKinds.has(input.kind)) throw new TypeError('Invalid MemoryUnit kind');
    const validFrom = time(input.validFrom ?? now, 'validFrom');
    const validTo = input.validTo == null ? null : time(input.validTo, 'validTo');
    if (validTo !== null && validTo < validFrom) throw new RangeError('validTo is earlier than validFrom');
    let eventTime;
    if (input.eventTime != null) {
        record(input.eventTime, 'eventTime');
        const from = time(input.eventTime.from, 'eventTime.from'), to = time(input.eventTime.to ?? input.eventTime.from, 'eventTime.to');
        if (from > to) throw new RangeError('Invalid eventTime interval');
        eventTime = {from, to};
    }
    return {
        id: identifier(input.id ?? crypto.randomUUID(), 'memory unit id'), kind: input.kind,
        content: identifier(input.content, 'content'), entities: ids(input.entities ?? [], 'entities'),
        validFrom, validTo, ingestedAt: now,
        supersededBy: input.supersededBy == null ? null : identifier(input.supersededBy, 'supersededBy'),
        scopeConditions: input.kind === 'procedure' ? normalizeConditions(input.scopeConditions) : jsonObject(input.scopeConditions ?? {}, 'scopeConditions'),
        utility: numberInRange(input.utility ?? 0.5, 'utility'),
        confidence: numberInRange(input.confidence ?? 1, 'confidence'),
        sourceIds: sources(input.sourceIds), ...(eventTime && {eventTime}),
        ...(input.kind === 'procedure' && procedureFields(input)),
        ...(input.generated === true && {generated: true})
    };
}

export const observationKinds = Object.freeze(['fact', 'event', 'preference', 'update', 'quantity', 'assistant_output']);

export function observationMetadata({kind, entities}) {
    if (kind !== undefined && !observationKinds.includes(kind)) throw new TypeError('Invalid observation kind');
    return {...(kind !== undefined && {kind}), ...(entities !== undefined && {entities: ids(entities, 'observation entities')})};
}

export function makeSummary(input, now) {
    record(input, 'SummaryNode');
    if (input.level !== 0 && input.level !== 1) throw new TypeError('SummaryNode level must be 0 or 1');
    let fold;
    if (input.fold !== undefined) {
        const {stream, from, to} = record(input.fold, 'fold');
        fold = {stream: identifier(stream, 'fold stream'), from: count(from, 'fold start'), to: count(to, 'fold end')};
        if (input.level !== 1 || !from || to < from || input.id !== JSON.stringify(['rolling-l1-v1', stream, from, to])) {
            throw new TypeError('Invalid rolling summary');
        }
    }
    let observation;
    if (input.observation !== undefined) {
        const {sessionId} = record(input.observation, 'observation');
        if (input.level !== 1 || input.timeline === undefined) throw new TypeError('An observation needs L1 and a timeline');
        observation = {sessionId: identifier(sessionId, 'observation sessionId'), ...observationMetadata(input.observation),
            ...(input.observation.fallback === true && {fallback: true})};
    }
    return {
        id: identifier(input.id ?? crypto.randomUUID(), 'summary id'), level: input.level,
        topic: identifier(input.topic, 'topic'), content: identifier(input.content, 'content'),
        dirtyCount: count(input.dirtyCount ?? 0, 'dirtyCount'), sourceIds: sources(input.sourceIds),
        updatedAt: now,
        ...(fold && {fold}),
        ...(observation && {observation}),
        ...(input.generated === true && {generated: true}),
        ...(input.entities !== undefined && {entities: ids(input.entities, 'entities')}),
        ...(input.profileKey !== undefined && {profileKey: identifier(input.profileKey, 'profileKey')}),
        ...(input.timeline !== undefined && {timeline: time(input.timeline, 'summary timeline')}),
        ...(input.watermark !== undefined && {watermark: count(input.watermark, 'summary watermark')})
    };
}

export function makeEntity(input, now) {
    record(input, 'EntityNode');
    return {id: identifier(input.id ?? crypto.randomUUID(), 'entity id'),
        canonicalName: identifier(input.canonicalName, 'canonicalName'), aliases: ids(input.aliases ?? [], 'aliases'),
        kind: identifier(input.kind ?? 'unknown', 'entity kind'),
        profileId: input.profileId == null ? null : identifier(input.profileId, 'profileId'),
        sourceIds: sources(input.sourceIds), updatedAt: now};
}

export function makeRelation(input, now) {
    record(input, 'RelationEdge');
    const objectId = input.objectId == null ? null : identifier(input.objectId, 'objectId');
    const objectText = input.objectText == null ? null : identifier(input.objectText, 'objectText');
    if (objectId === null && objectText === null) throw new Error('Relation requires an object');
    const validFrom = time(input.validFrom ?? now, 'validFrom');
    const validTo = input.validTo == null ? null : time(input.validTo, 'validTo');
    if (validTo !== null && validTo < validFrom) throw new RangeError('validTo is earlier than validFrom');
    const cardinality = input.cardinality ?? 'many';
    if (cardinality !== 'one' && cardinality !== 'many') throw new TypeError('Invalid relation cardinality');
    return {id: identifier(input.id ?? crypto.randomUUID(), 'relation id'),
        subjectId: identifier(input.subjectId, 'subjectId'), predicate: identifier(input.predicate, 'predicate'), objectId,
        objectText, validFrom, validTo, ingestedAt: now,
        supersededBy: input.supersededBy == null ? null : identifier(input.supersededBy, 'relation successor'),
        confidence: numberInRange(input.confidence ?? 1, 'confidence'), sourceIds: sources(input.sourceIds), cardinality,
        unitId: input.unitId == null ? null : identifier(input.unitId, 'unitId')};
}
