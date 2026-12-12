import {HnswIndex} from './ann.mjs';
import {partitionKey} from './lineage.mjs';
import {canRead, count} from './model.mjs';

const formatVersion = 1;

export async function branchStamp(tx, scope, spans) {
    const versions = await Promise.all(spans.map(async ({branch, end, record}) => [branch, end, record.parentDerivedVersion,
        await tx.get('derivedVersions', '', partitionKey(scope.namespace, branch)) ?? 0]));
    return JSON.stringify([scope.key, scope.principal, versions]);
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

async function readProjection(tx, collection, scope, spans) {
    const entry = await tx.get(collection, scope.key, scope.principal ?? 'snapshot');
    if (entry?.formatVersion !== formatVersion ||
        !(scope.asOf >= entry.asOf && scope.asOf < entry.nextEffective &&
          scope.knownAt >= entry.knownAt && scope.knownAt < entry.nextKnown)) return null;
    return entry.stamp === await branchStamp(tx, scope, spans) ? entry : null;
}

async function writeProjection(tx, collection, scope, spans, data, {nextEffective, nextKnown}) {
    const stamp = await branchStamp(tx, scope, spans);
    await tx.put(collection, scope.key, scope.principal ?? 'snapshot', {formatVersion, stamp,
        asOf: scope.asOf, knownAt: scope.knownAt, nextEffective, nextKnown, ...data});
}

// Cache readStats' projection. A fork also changes the namespace-wide branch
// list, and engine-specific pending work is independent of the branch stamp.
export async function readCachedStats(tx, scope, spans) {
    const entry = await readProjection(tx, 'statsCache', scope, spans);
    return entry ? structuredClone(entry.stats) : null;
}

export function writeCachedStats(tx, scope, spans, stats, boundaries) {
    return writeProjection(tx, 'statsCache', scope, spans, {stats}, boundaries);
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

export async function readCachedProcedureGraph(tx, scope, spans) {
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
    const scope = partitionKey(namespace, branch);
    for (const collection of ['statsCache', 'procGraphCache']) {
        const rows = await tx.list(collection, scope);
        await Promise.all(rows.map(({key}) => tx.delete(collection, scope, key)));
    }
}
