import {unitKinds} from '../core/model.mjs';
const text = {type: 'string', minLength: 1};
const count = {type: 'integer', minimum: 0};
const time = {anyOf: [text, {type: 'integer'}]};
const object = {type: 'object'};
const arrayOf = items => ({type: 'array', items});
const record = (properties, required = []) => ({type: 'object', additionalProperties: false, properties, required});
const oneOfTypes = (...options) => ({anyOf: options});
const bool = {type: 'boolean'};
const visibility = oneOfTypes({enum: ['public', 'private']}, record({readers: arrayOf(text)}, ['readers']));
const texts = arrayOf(text);
const dependency = oneOfTypes(text, record({kind: {enum: ['unit', 'relation', 'source', 'entity']}, id: text}, ['kind', 'id']));
const nullable = spec => oneOfTypes(spec, {type: 'null'});
const score = {type: 'number', minimum: 0, maximum: 1};
const derived = {id: text, sourceIds: {...texts, minItems: 1}};
const validity = {validFrom: time, validTo: nullable(time), supersededBy: nullable(text), confidence: score};
const procedure = {outcome: {enum: ['success', 'failure', 'mixed']}, strategy: oneOfTypes(text, texts, object),
    dependsOn: arrayOf(dependency), verificationChecks: texts, antiPattern: text, retryOf: text};
const unit = record({...derived, ...validity, ...procedure, kind: {enum: [...unitKinds]}, content: text, entities: texts,
    eventTime: record({from: time, to: time}, ['from']), scopeConditions: object, utility: score, steps: texts,
    generated: bool, repairOf: text, ingestedAt: time}, ['sourceIds', 'kind', 'content']);
const summary = record({...derived, level: {enum: [0, 1]}, topic: text, content: text, entities: texts, generated: bool,
    dirtyCount: count, fold: record({stream: text, from: count, to: count}, ['stream', 'from', 'to']),
    profileKey: text, timeline: time, watermark: count, updatedAt: time}, ['sourceIds', 'level', 'topic', 'content']);
const entity = record({...derived, canonicalName: text, aliases: texts, kind: text, profileId: nullable(text), updatedAt: time},
    ['sourceIds', 'canonicalName']);
const relation = record({...derived, ...validity, subjectId: text, predicate: text, objectId: nullable(text),
    objectText: nullable(text), cardinality: {enum: ['one', 'many']}, unitId: nullable(text), ingestedAt: time},
    ['sourceIds', 'subjectId', 'predicate']);
relation.anyOf = [{properties: {objectId: text}, required: ['objectId']}, {properties: {objectText: text}, required: ['objectText']}];
const scalar = {anyOf: [{type: 'string'}, {type: 'number'}, {type: 'boolean'}, {type: 'null'}]};
const context = {type: 'object', additionalProperties: scalar};
const view = {branch: text, asOf: time, knownAt: time};
const history = {...view, history: bool};
const inspection = {...view, persistCache: bool};
const observationOptions = {...view, sessionId: text, concurrency: count,
    maxInputTokens: count, assistantTokens: count, maxTokens: count, structured: bool, preserveListSummary: bool};
const temporal = {type: 'object', additionalProperties: false, required: [], properties: {
    from: time, to: time, fromSeq: count, toSeq: count, sessionId: text,
    order: {enum: ['asc', 'desc']}, history: {type: 'boolean'}
}};
const tool = (name, description, properties, required = []) => ({
    name: 'memory_' + name, description, inputSchema: record(properties, required)
});
const recallOptions = {...history, query: {type: 'string'}, budget: count, budgetBytes: count, budgetTokens: count,
    preset: {enum: ['compact','balanced','deep']}, memoryPreset: {enum: ['fast-v2', 'fast-v3', 'hyper', 'hyper-v2']},
    expandNeighbors: {enum: [0,1]}, hop2: {type: 'boolean'},
    roleAwarePacking: bool, sessionDiversity: bool, adaptiveDepth: bool, temporalHeaders: bool,
    evidenceLedger: bool, l1ZoomIn: bool, l1DenseRanking: bool, assistantFullReveal: bool,
    bridgeExpansion: bool, calibratedAbstention: bool, proceduralFraming: bool, ann: bool,
    layers: {enum: ['hyper']}, assistantThresholdTokens: count, l1BudgetRatio: score,
    sessionSeats: count, maxSessions: count, rerank: bool,
    limit: count, temporal: {anyOf: [temporal, {enum: [false]}]}, queryTime: time, referenceTime: time,
    reflectionMode: {enum: ['deterministic','assisted','adaptive']},
    scopeContext: context, kinds: arrayOf({enum: [...unitKinds]}), includeStale: {type: 'boolean'}};
export const tools = [
    tool('ingest', 'Append one immutable source event. Supply an id to safely retry a write.',
        {branch: text, id: text, text, speaker: text, role: text, sessionId: text, occurredAt: time, replaces: text,
            metadata: object, visibility}, ['text']),
    tool('recall', 'Find scoped evidence. Use budgetTokens for tokens, or budgetBytes for UTF-8 bytes.',
        {...recallOptions, retrievalStage: {enum: ['S1','S2-A','S2-B','S2-C','S2-D','S3-A','S3-B','S3-C']}}, ['query']),
    tool('reflect', 'Return scoped, L2-cited chronology, attribution, state changes, aggregates and evidence chains.',
        recallOptions, ['query']),
    tool('expand', 'Open full original events by source ID in the selected branch.',
        {...history, sourceIds: arrayOf(text)}, ['sourceIds']),
    tool('consolidate', 'Store derived records, consolidate windows, observe sessions or warm indexes for a scoped view.',
        {mode: {enum: ['fast', 'full', 'observe', 'warm']}, level: {enum: ['cells', 'profiles', 'graph']}, maxWindows: count,
            ...observationOptions,
            units: arrayOf(unit), summaries: arrayOf(summary), closures: arrayOf(record({id: text, by: text, ingestedAt: time}, ['id', 'by'])),
            entities: arrayOf(entity), relations: arrayOf(relation)}),
    tool('branch', 'Fork a shared history prefix or compare the visible originals in two branches.',
        {action: {enum: ['fork', 'diff']}, branch: text, from: text, atSeq: count, left: text, right: text,
            procedural: bool, observations: bool, asOf: time, knownAt: time}, ['action']),
    tool('feedback', 'Record an idempotent outcome for visible memory units in this branch.',
        {memoryIds: {type: 'array', items: text, minItems: 1}, success: {type: 'boolean'},
            reward: {type: 'number', minimum: 0, maximum: 1}, scope: context, reason: text, id: text,
            branch: text, occurredAt: time}, ['memoryIds']),
    tool('invalidate', 'Erase a visible source and its revision chain on this branch using a tombstone.',
        {branch: text, sourceId: text}, ['sourceId']),
    tool('timeline', 'Read scoped original events and state transitions within a time range.',
        {...history, from: time, to: time, sessionId: text, order: {enum: ['asc', 'desc']}, limit: count, includeProcedural: bool}),
    tool('stats', 'Inspect scoped events, units, summaries, graph counts and pending work.',
        inspection)
];

const branchFork = {anyOf: [record({branch: text, from: text, atSeq: count}, ['branch']),
    record({name: text, from: text, atSeq: count}, ['name'])]};
const branchDiff = record({left: text, right: text, procedural: bool, observations: bool, asOf: time, knownAt: time}, ['right']);
const trajectory = record({
    ...procedure, id: text, task: text, goal: text, steps: arrayOf(oneOfTypes(text, object)),
    scopeConditions: object, scope: object, failureReason: oneOfTypes(text, object),
    error: oneOfTypes(text, object), occurredAt: time, sessionId: text, visibility
}, ['outcome']);
trajectory.anyOf = [{required: ['task']}, {required: ['goal']}];
// Stage 4 records may contain domain-specific trace detail inside step objects.
const trajectoryRequest = record({...trajectory.properties, branch: text, consolidate: bool, mode: {enum: ['fast', 'full']}},
    trajectory.required);
trajectoryRequest.anyOf = trajectory.anyOf;

export const schemas = Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema]));
Object.assign(schemas, {
    observe: record(observationOptions),
    warm: record(view),
    fork: branchFork, diff: branchDiff, trajectories: oneOfTypes(trajectoryRequest,
        record({trajectory, branch: text, consolidate: bool, mode: {enum: ['fast', 'full']}}, ['trajectory'])),
    stale: record(inspection),
    repair: record({branch: text, mode: {enum: ['fast', 'full']}, maxRepairs: count})
});
// Never silently discard a write payload on a warm-only request.
schemas.memory_consolidate.anyOf = [
    {properties: {mode: {enum: ['fast', 'full', 'observe']}}},
    record({...view, mode: {enum: ['warm']}}, ['mode'])
];
schemas.memory_branch.anyOf = [
    {properties: {action: {enum: ['fork']}}, required: ['branch']},
    {properties: {action: {enum: ['diff']}}, required: ['right']}
];
schemas.memory_feedback.anyOf = [{required: ['success']}, {required: ['reward']}];

export function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function matches(value, schema) {
    if (schema.anyOf && !schema.anyOf.some(option => matches(value, option))) return false;
    if (schema.enum && !schema.enum.includes(value)) return false;
    if (schema.type === 'object' || schema.required || schema.properties) {
        if (!isObject(value)) return false;
        if (schema.required && !schema.required.every(key => Object.hasOwn(value, key))) return false;
        return Object.entries(value).every(([key, entry]) => {
            if (schema.properties && Object.hasOwn(schema.properties, key)) return matches(entry, schema.properties[key]);
            if (schema.additionalProperties === false) return false;
            return !isObject(schema.additionalProperties) || matches(entry, schema.additionalProperties);
        });
    }
    if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems ?? 0) &&
        value.every(item => matches(item, schema.items));
    if (schema.type === 'null') return value === null;
    if (schema.type === 'number') return Number.isFinite(value) && value >= (schema.minimum ?? -Infinity) &&
        value <= (schema.maximum ?? Infinity);
    if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= (schema.minimum ?? -Infinity);
    if (schema.type === 'string') return typeof value === 'string' && value.length >= (schema.minLength ?? 0);
    return !schema.type || typeof value === schema.type;
}

export class TrajectoryConsolidationError extends Error {
    constructor(trajectoryId, cause) {
        super('Trajectory saved, consolidation failed', {cause});
        this.trajectoryId = trajectoryId;
    }
}

export function createActions(engine, {namespace = 'default', principal = null, branch = 'main'} = {}) {
    const scope = {namespace, principal};
    const warm = args => engine.warmIndexes({branch, ...args, ...scope});
    return {
        memory_ingest: async args => ({event: await engine.ingest(args, {branch: args.branch ?? branch, ...scope})}),
        memory_recall: ({query, ...options}) => engine.recall(query, {branch, ...options, ...scope}),
        memory_reflect: ({query, ...options}) => engine.reflect(query, {branch, ...options, ...scope}),
        memory_expand: async ({sourceIds, ...options}) => ({events: await engine.expand(sourceIds, {branch, ...options, ...scope})}),
        memory_consolidate: ({mode, ...args}) => mode === 'warm' ? warm(args) : engine.consolidate({branch, mode, ...args, ...scope}),
        warm,
        observe: args => engine.observeSessions({branch, ...args, ...scope}),
        memory_feedback: ({memoryIds, ...args}) => engine.recordFeedback(memoryIds, {branch, ...args, ...scope}),
        memory_invalidate: ({sourceId, ...args}) => engine.invalidate(sourceId, {branch, ...args, ...scope}),
        memory_timeline: args => engine.timeline({branch, ...args, ...scope}),
        memory_stats: args => engine.stats({branch, ...args, ...scope}),
        stale: async args => ({procedures: await engine.listStaleProcedures({branch, ...args, ...scope})}),
        repair: args => engine.repairStaleProcedures({branch, ...args, ...scope}),
        trajectories: async ({consolidate, mode, branch: selected = branch, trajectory, ...fields}) => {
            const view = {branch: selected, ...scope};
            const input = trajectory ?? fields;
            // Persist the generated id in the raw trace too, so replaying this body with that id is idempotent.
            const result = await engine.ingestTrajectory({...input, id: input.id ?? crypto.randomUUID()}, view);
            if (consolidate) {
                try { result.consolidation = await engine.consolidateProcedures({...view, mode}); }
                catch (failure) { throw new TrajectoryConsolidationError(result.trajectoryId, failure); }
            }
            return result;
        },
        fork: ({name, branch: target, ...args}) => engine.fork({branch: target ?? name, from: branch, ...args, ...scope}),
        diff: args => engine.diff({left: branch, ...args, ...scope}),
        memory_branch: ({action, ...args}) => action === 'fork' ?
            engine.fork({from: branch, ...args, ...scope}) : engine.diff({left: branch, ...args, ...scope})
    };
}
