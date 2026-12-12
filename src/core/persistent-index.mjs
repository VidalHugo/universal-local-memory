import {HnswIndex} from './ann.mjs';
import {branchSpans} from './events.mjs';
import {partitionKey} from './lineage.mjs';
import {canRead, count} from './model.mjs';

const formatVersion = 1;
// V2 projections exclude future reports from scoped backlogs and stats.
const projectionVersion = 2;

export async function branchStamp(tx, scope, spans) {
    const versions = await Promise.all(spans.map(async ({branch, end, record}) => [branch, end, record.parentDerivedVersion,
        await tx.get('derivedVersions', '', partitionKey(scope.namespace, branch)) ?? 0]));
    return JSON.stringify([scope.key, scope.principal, versions]);
}

// Explicit time travel gets its own slot so it cannot evict the current view.
// A partitionKey is a JSON array and can never end in either suffix.
export function cacheScope(scope, options) {
    return options.asOf == null && options.knownAt == null ? scope : {...scope, cacheKey: scope.key + ':history'};
}

export async function writeIfCurrent(storage, scope, stamp, save) {
    try {
        return await storage.transaction('readwrite', async tx => {
            const spans = await branchSpans(tx, scope);
            if (await branchStamp(tx, scope, spans) !== stamp) return false;
            await save(tx, spans);
            return true;
        });
    } catch {
        // Cache publication is optional, including on read-only storage.
        return false;
    }
}

export function computeTemporalBoundaries(spans, state, layers, scope) {
    let nextEffective = Infinity, nextKnown = Infinity;
    function boundary(effective, known) {
        if (effective != null && effective > scope.asOf) nextEffective = Math.min(nextEffective, effective);
        if (known > scope.knownAt) nextKnown = Math.min(nextKnown, known);
    }
    for (const row of state.events) boundary(row.occurredAt, row.ingestedAt);
    // The view has already filtered out future snapshot revisions and erasures.
    for (const {end, record} of spans) for (const table of ['erasureMarkers', 'redactedSources']) {
        for (const row of record[table] ?? []) {
            if (row.seq <= end && canRead(row, scope.principal)) boundary(row.occurredAt, row.ingestedAt);
        }
    }
    for (const layer of layers) for (const table of ['units', 'entities', 'relations', 'closures', 'graphClosures', 'summaries']) {
        for (const row of layer[table] ?? []) {
            boundary(row.validFrom ?? row.timeline, row.ingestedAt ?? row.updatedAt);
            boundary(row.validTo);
        }
    }
    return {nextEffective, nextKnown};
}

export function withinBoundaries(scope, entry) {
    return scope.asOf >= entry.asOf && scope.asOf < entry.nextEffective &&
        scope.knownAt >= entry.knownAt && scope.knownAt < entry.nextKnown;
}

async function readProjection(tx, collection, scope, spans, stamp) {
    const entry = await tx.get(collection, scope.cacheKey ?? scope.key, scope.principal ?? 'snapshot');
    if (entry?.formatVersion !== projectionVersion || !withinBoundaries(scope, entry)) return null;
    return entry.stamp === (stamp ?? await branchStamp(tx, scope, spans)) ? entry : null;
}

async function writeProjection(tx, collection, scope, spans, data, {nextEffective, nextKnown}) {
    const stamp = await branchStamp(tx, scope, spans);
    const key = scope.cacheKey ?? scope.key, principal = scope.principal ?? 'snapshot';
    const header = {formatVersion: projectionVersion, stamp, asOf: scope.asOf, knownAt: scope.knownAt, nextEffective, nextKnown};
    await tx.put(collection, key, principal, {...header, ...data});
    // A stale-list read should never deserialize all healthy procedures or edges.
    if (collection === 'procGraphCache') await tx.put(collection, key + ':stale', principal, {...header, stale: data.stale});
}

// Cache readStats' projection. A fork also changes the namespace-wide branch
// list, and engine-specific pending work is independent of the branch stamp.
export async function readCachedStats(tx, scope, spans, {withWork = false} = {}) {
    const entry = await readProjection(tx, 'statsCache', scope, spans);
    if (withWork) return entry;
    return entry ? structuredClone(entry.stats) : null;
}

// Pending IDs can be large on an unindexed branch. Read them only when
// reconciling a changed vector log, never on an unchanged stats hit.
export function readPendingIds(tx, scope) {
    return tx.get('statsCache', (scope.cacheKey ?? scope.key) + ':pending', scope.principal ?? 'snapshot');
}

export async function writeCachedStats(tx, scope, spans, stats, boundaries, work, pendingIds) {
    await writeProjection(tx, 'statsCache', scope, spans, {stats, work}, boundaries);
    if (!work) return;
    const slot = (scope.cacheKey ?? scope.key) + ':pending', principal = scope.principal ?? 'snapshot';
    if (work.counts.pendingVectors) await tx.put('statsCache', slot, principal, pendingIds);
    else await tx.delete('statsCache', slot, principal);
}

function reverseDependencies(procedures) {
    const deps = new Map();
    for (const row of procedures.values()) for (const ref of row.dependsOn ?? []) {
        const key = typeof ref === 'string' ? partitionKey('unit', ref) : partitionKey(ref.kind, ref.id);
        if (!deps.has(key)) deps.set(key, new Set());
        deps.get(key).add(row.id);
    }
    return deps;
}

export function writeCachedProcedureGraph(tx, scope, spans, graph, boundaries) {
    const {procedures, reverseDeps = reverseDependencies(procedures)} = graph;
    const stale = graph.stale ? [...graph.stale] : [...procedures.values()].filter(row => row.needsVerification);
    const counts = graph.counts ?? {procedures: procedures.size, stale: stale.length};
    // Do not persist the source records or the unfiltered branch state used by repair.
    return writeProjection(tx, 'procGraphCache', scope, spans, {
        stale, procedureStatuses: [...procedures], reverseDeps: Array.from(reverseDeps, ([key, ids]) => [key, [...ids]]),
        counts: counts instanceof Map ? Object.fromEntries(counts) : counts
    }, boundaries);
}

export async function readCachedProcedureGraph(tx, scope, spans, {staleOnly = false, stamp} = {}) {
    if (staleOnly) {
        const slot = {...scope, cacheKey: (scope.cacheKey ?? scope.key) + ':stale'};
        // Older persisted graphs have the same header but no compact stale list.
        return await readProjection(tx, 'procGraphCache', slot, spans, stamp) ??
            readProjection(tx, 'procGraphCache', scope, spans, stamp);
    }
    const entry = await readProjection(tx, 'procGraphCache', scope, spans);
    if (!entry) return null;
    return {stale: entry.stale, procedures: new Map(entry.procedureStatuses),
        reverseDeps: new Map(entry.reverseDeps.map(([key, ids]) => [key, new Set(ids)]))};
}

export async function writePersistedAnn(tx, namespace, model, vectorVersion, ann) {
    count(vectorVersion, 'vectorVersion');
    await tx.put('annCache', partitionKey(namespace, model), 'index', {formatVersion, vectorVersion, snapshot: ann.serialize()});
}

export async function readPersistedAnn(tx, namespace, model, vectorVersion) {
    count(vectorVersion, 'vectorVersion');
    const entry = await tx.get('annCache', partitionKey(namespace, model), 'index');
    if (entry?.formatVersion !== formatVersion || !Number.isSafeInteger(entry.vectorVersion) ||
        entry.vectorVersion < 0 || entry.vectorVersion > vectorVersion) return null;
    try {
        return {ann: HnswIndex.deserialize(entry.snapshot), fromVersion: entry.vectorVersion};
    } catch {
        // A corrupt or incompatible derived index can be rebuilt from vectorLog.
        return null;
    }
}

export async function invalidatePersistentIndexes(tx, namespace, branch) {
    const base = partitionKey(namespace, branch);
    for (const scope of [base, base + ':history']) {
        for (const [collection, key] of [['statsCache', scope], ['statsCache', scope + ':pending'],
            ['procGraphCache', scope], ['procGraphCache', scope + ':stale']]) {
            const rows = await tx.list(collection, key);
            await Promise.all(rows.map(row => tx.delete(collection, key, row.key)));
        }
    }
}
