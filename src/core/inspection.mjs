import {derivedLayers, mergeDerived, visibleDerived} from './derived.mjs';
import {keyModel} from './branch-index.mjs';
import {branchSpans, view} from './events.mjs';
import {partitionKey, sequenceKey} from './lineage.mjs';
import {canRead, count, identifier, isLearnedProcedure, time} from './model.mjs';
import {branchStamp, cacheScope, computeTemporalBoundaries, readCachedStats, readPendingIds, writeCachedProcedureGraph,
    writeCachedStats, writeIfCurrent} from './persistent-index.mjs';
import {procedureDependencyView} from './procedural-repair.mjs';
import {bytes} from './retrieval.mjs';

// Ordinary derived facts may be added to inherited sources after a fork.
// Learned procedures resolve against the dependency versions captured at fork.
async function projection(tx, state, scope, history, warm = false) {
    scope = {...scope, strictSources: true};
    const layers = await derivedLayers(tx, scope, state.spans);
    const merged = mergeDerived(layers, scope, state);
    const visible = visibleDerived(merged, scope, history);
    let dependencies = merged;
    if (state.spans.length > 1 && (warm || merged.units.some(row => row.kind === 'procedure'))) {
        const frozen = {...scope, procedural: true};
        dependencies = mergeDerived(await derivedLayers(tx, frozen, state.spans), frozen, state);
        const learned = item => isLearnedProcedure(item.row);
        visible.items = [...visible.items.filter(item => !learned(item)),
            ...visibleDerived(dependencies, frozen, history).items.filter(learned)];
    }
    return {visible, dependencies, layers};
}

const procedural = event => ['feedback', 'trajectory'].includes(event.metadata.memoryType);

export async function readTimeline(tx, state, scope, options) {
    const {history = false, includeProcedural = false, order = 'asc'} = options;
    if (typeof history !== 'boolean' || typeof includeProcedural !== 'boolean') throw new TypeError('Expected boolean timeline flags');
    if (order !== 'asc' && order !== 'desc') throw new RangeError('order must be asc or desc');
    const direction = order === 'asc' ? 1 : -1;
    const limit = count(options.limit ?? Number.MAX_SAFE_INTEGER, 'limit');
    const from = options.from === undefined ? -Infinity : time(options.from, 'from');
    const to = options.to === undefined ? Infinity : time(options.to, 'to');
    if (from > to) throw new RangeError('from must be at or before to');
    const session = options.sessionId === undefined ? null : identifier(options.sessionId, 'sessionId');
    const inRange = at => at >= from && at <= to;
    const allowed = event => (includeProcedural || !procedural(event)) && (session === null || event.sessionId === session);
    const events = [...(history ? state.known : state.active).values()].filter(event => inRange(event.occurredAt) && allowed(event))
        .sort((a, b) => direction * (a.occurredAt - b.occurredAt || a.seq - b.seq));
    const transitions = [];
    for (const event of events) {
        if (event.replaces && state.known.has(event.replaces)) transitions.push({
            kind: 'source', fromId: event.replaces, toId: event.id, at: event.occurredAt, sourceIds: [event.replaces, event.id]
        });
    }
    const {visible} = await projection(tx, state, scope, true);
    const groups = {unit: new Map(), relation: new Map()};
    for (const {row} of visible.items) {
        if (row.type === 'relation') groups.relation.set(row.id, row);
        else if (row.kind) groups.unit.set(row.id, row);
    }
    for (const [kind, rows] of Object.entries(groups)) for (const row of rows.values()) {
        if (row.validTo === null || row.validTo > scope.asOf || !inRange(row.validTo)) continue;
        const successor = rows.get(row.supersededBy);
        const next = successor?.validFrom === row.validTo ? successor : undefined;
        if (!history && next?.validTo != null && next.validTo <= scope.asOf) continue;
        if (!includeProcedural && (row.kind === 'procedure' || next?.kind === 'procedure')) continue;
        const sourceIds = [...new Set([...row.sourceIds, ...next?.sourceIds ?? []])];
        const sources = sourceIds.map(id => state.known.get(id));
        if (sources.some(event => !event || !includeProcedural && procedural(event))) continue;
        if (session !== null && !sources.some(event => event.sessionId === session)) continue;
        transitions.push({kind, fromId: row.id, toId: next?.id ?? null, at: row.validTo, sourceIds});
    }
    transitions.sort((a, b) => direction * (a.at - b.at || a.kind.localeCompare(b.kind) || a.fromId.localeCompare(b.fromId)));
    return {namespace: scope.namespace, branch: scope.branch, events: events.slice(0, limit), transitions: transitions.slice(0, limit)};
}

async function branchNames(tx, namespace) {
    const names = (await tx.list('branches', namespace)).map(({key}) => key);
    return [...new Set(['main', ...names])].sort();
}

async function projectStats(tx, state, scope, branches, warm) {
    const {namespace, branch} = scope;
    const {visible, dependencies, layers} = await projection(tx, state, scope, false, warm);
    const units = visible.items.filter(({row}) => row.kind).map(({row}) => row);
    const summaries = visible.items.filter(({row}) => row.level === 0 || row.level === 1).map(({row}) => row);
    const relations = visible.states.rows;
    const {procedures} = procedureDependencyView(dependencies, state, scope);
    const byKind = {};
    for (const row of units) byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    const L0 = summaries.filter(row => row.level === 0).length;
    const active = [...state.active.values()];
    const raw = state.events.filter(row => canRead(row, scope.principal) && row.ingestedAt <= scope.knownAt && row.occurredAt <= scope.asOf);
    // Scoped snapshot imports retain minimal markers in place of erased rows.
    const tombstones = new Set(state.erasureMarkers.map(row => row.seq));
    for (const row of raw) if (row.tombstone) tombstones.add(row.seq);
    const nonTombs = new Set([...raw.filter(row => !row.tombstone), ...state.redactedSources].map(row => row.id));
    // Logical JSON payload bytes exclude embeddings, indexes and database overhead.
    let estimatedBytes = 0;
    for (const group of [state.known.values(), units, summaries, visible.nodes.values(), relations]) {
        for (const row of group) estimatedBytes += bytes(JSON.stringify(row));
    }
    const stats = {namespace, branch, branches, events: {active: active.length, total: nonTombs.size + tombstones.size, tombstones: tombstones.size},
        sessions: new Set(active.map(row => row.sessionId)).size, units: {total: units.length, byKind},
        summaries: {total: summaries.length, L0, L1: summaries.length - L0}, entities: visible.nodes.size, relations: relations.length,
        staleProcedures: [...procedures.values()].filter(row => row.needsVerification).length,
        feedbackCount: active.filter(row => row.metadata.memoryType === 'feedback').length, estimatedBytes};
    return {stats, layers, procedures};
}

export async function readStats(tx, state, scope) {
    return (await projectStats(tx, state, scope, await branchNames(tx, scope.namespace))).stats;
}

async function pendingWindows(tx, progress, pipeline, state) {
    const completed = new Set((await tx.list('consolidationProgress', progress)).map(row => row.key));
    return pipeline.plan([...state.active.values()], completed).length;
}

// Extraction can commit progress without producing any derived rows. Refresh
// a still-valid counter from the writer's view instead of reopening the entire
// branch on the next stats call. Other views detect the changed version.
export async function advanceWindowProgress(tx, scope, progress, pipeline, state) {
    const version = (await tx.get('consolidationVersions', '', progress) ?? 0) + 1;
    await tx.put('consolidationVersions', '', progress, version);
    const cached = await readCachedStats(tx, scope, state.spans, {withWork: true});
    if (cached?.work?.progress !== progress) return;
    cached.work.counts.pendingWindows = await pendingWindows(tx, progress, pipeline, state);
    cached.work.completedVersion = version;
    await tx.put('statsCache', scope.key, scope.principal ?? 'snapshot', cached);
}

// Vector logs are namespace-wide. Only jobs visible in this projection can
// reduce its backlog, even when another branch or principal ran the indexer.
async function remainingIds(tx, scope, models, before, after) {
    const ids = await readPendingIds(tx, scope);
    if (!ids) return;
    for (const [i, model] of models.entries()) {
        if (!ids[i].length || before[i] === after[i]) continue;
        const log = await tx.list('vectorLog', partitionKey(scope.namespace, model),
            {start: sequenceKey(before[i] + 1), end: sequenceKey(after[i])});
        const done = new Set(log.map(({value}) => value.id));
        ids[i] = ids[i].filter(id => !done.has(id));
    }
    return ids;
}

// Both forms of background work can progress without changing a branch stamp.
async function pendingWork(tx, scope, {model, pipeline, pendingIds}, prior, getState) {
    const counts = {}, work = {counts};
    let changed = false, ids;
    if (pipeline) {
        work.progress = partitionKey(scope.key, pipeline.id);
        work.completedVersion = await tx.get('consolidationVersions', '', work.progress) ?? 0;
        if (prior?.progress === work.progress && prior.completedVersion === work.completedVersion) {
            counts.pendingWindows = prior.counts.pendingWindows;
        } else {
            counts.pendingWindows = await pendingWindows(tx, work.progress, pipeline, await getState());
            changed = true;
        }
    }
    if (model) {
        const models = [model, keyModel(model)];
        work.model = model;
        work.versions = await Promise.all(models.map(async name => await tx.get('vectorVersions', scope.namespace, name) ?? 0));
        const sameModel = prior?.model === model && prior.versions.every((v, i) => v <= work.versions[i]);
        if (sameModel && !prior.counts.pendingVectors) counts.pendingVectors = 0;
        else if (sameModel && !changed && prior.versions.every((v, i) => v === work.versions[i])) {
            counts.pendingVectors = prior.counts.pendingVectors;
        } else {
            if (sameModel) ids = await remainingIds(tx, scope, models, prior.versions, work.versions);
            ids ??= await pendingIds(tx, await getState());
            counts.pendingVectors = ids[0].length + ids[1].length;
            changed = true;
        }
    }
    return {work, ids, changed};
}

async function inspect(tx, scope, config, warm = false) {
    const spans = await branchSpans(tx, scope);
    const branches = await branchNames(tx, scope.namespace);
    const cached = !warm && await readCachedStats(tx, scope, spans, {withWork: true});
    let state;
    const getState = () => state ??= config.model ? config.index.read(tx, scope, config.model) : view(tx, scope);
    const {work, ids, changed} = await pendingWork(tx, scope, config, cached?.work, getState);
    const {stats, layers, procedures} = cached || await projectStats(tx, await getState(), scope, branches, warm);
    const result = {...stats, branches, ...work.counts};
    if (cached && !changed) return {result};
    const boundaries = cached || computeTemporalBoundaries(spans, await getState(), layers, scope);
    const save = (writer, current) => writeCachedStats(writer, scope, current, stats, boundaries, work, ids);
    if (warm) {
        await save(tx, spans);
        await writeCachedProcedureGraph(tx, scope, spans, {procedures}, boundaries);
        return state;
    }
    const stamp = cached?.stamp ?? await branchStamp(tx, scope, spans);
    return {result, stamp, save};
}

export async function readStatsCached(storage, scope, options, config) {
    scope = cacheScope(scope, options);
    const {result, stamp, save} = await storage.transaction('readonly', tx => inspect(tx, scope, config));
    if (save && options.persistCache !== false) await writeIfCurrent(storage, scope, stamp, save);
    return result;
}

export function warmStats(tx, scope, options, config) {
    return inspect(tx, cacheScope(scope, options), config, true);
}
