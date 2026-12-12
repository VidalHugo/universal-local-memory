import {branchSpans, erasedEvents, readEvent, writeEvent, assertRevision, redactionHistory, visibleState} from './events.mjs';
import {assertGraphReferences, assertSources, bumpDerivedVersion, derivedLayers, mergeDerived, readDerived, sourcedTables,
    storeDerived, validateClosure} from './derived.mjs';
import {canonicalGraph, relationConflicts} from './entity-graph.mjs';
import {partitionKey, timelineRows} from './lineage.mjs';
import {canRead, count, identifier, isLearnedProcedure, makeEvent, time, visibility} from './model.mjs';
import {validateProcedureEvent} from './procedural.mjs';
import {invalidatePersistentIndexes} from './persistent-index.mjs';
import {visibleProgress, importProgress} from './observer-progress.mjs';

const format = 'universal-memory';

export async function readSnapshot(tx, scope, full) {
    const {namespace} = scope;
    if (full) {
        const rows = new Map((await tx.list('branches', namespace)).map(({key, value}) => [key, value]));
        if (!rows.has('main')) rows.set('main', {id: 'main', parent: null, forkSeq: 0, head: 0});
        const branches = await Promise.all([...rows.values()].map(async branch => {
            const partition = partitionKey(namespace, branch.id);
            const events = (await tx.list('events', partition)).map(row => row.value);
            const derivedBirths = (await tx.list('derivedBirths', partition)).map(row => row.value);
            const derivedVersion = await tx.get('derivedVersions', '', partition) ?? 0;
            const observerProgress = (await tx.list('observerProgress', partition)).map(row => row.value);
            return {...branch, events, derivedBirths, derivedVersion, ...(observerProgress.length && {observerProgress}),
                ...await readDerived(tx, partition)};
        }));
        return {format, version: 1, namespace, branches};
    }
    const spans = await branchSpans(tx, scope);
    const timeline = await timelineRows(tx, 'events', namespace, spans);
    const erased = erasedEvents(timeline);
    const events = timeline.filter(event => canRead(event, scope.principal) && !erased.has(event.id) &&
        event.ingestedAt <= scope.knownAt && event.occurredAt <= scope.asOf)
        .map(event => ({...event, branch: scope.branch}));
    const state = {events, ...visibleState(events, scope)};
    let layers = await derivedLayers(tx, scope, spans);
    if (layers.some(layer => layer.units.some(isLearnedProcedure))) {
        layers = await derivedLayers(tx, {...scope, procedural: true}, spans);
    }
    const derived = mergeDerived(layers, {...scope, strictSources: true}, state);
    const observerProgress = (await visibleProgress(tx, scope, {...state, spans})).map(row => ({...row, version: 0}));
    const {erasureMarkers, redactedSources} = redactionHistory(spans, scope);
    const originals = new Map(timeline.map(event => [event.id, event]));
    for (const {id, occurredAt, ingestedAt, seq, replaces, visibility} of timeline) {
        const event = originals.get(id);
        if (!event.tombstone && erased.has(id) && canRead(event, scope.principal) &&
            occurredAt <= scope.asOf && ingestedAt <= scope.knownAt) {
            redactedSources.push({id, occurredAt, ingestedAt, seq, replaces, visibility});
        }
    }
    for (const tomb of timeline.filter(row => row.tombstone && canRead(row, scope.principal) &&
        row.ingestedAt <= scope.knownAt && row.occurredAt <= scope.asOf)) {
        for (let id = tomb.replaces; id; id = originals.get(id)?.replaces) {
            erasureMarkers.push({id, occurredAt: tomb.occurredAt, ingestedAt: tomb.ingestedAt,
                visibility: tomb.visibility, seq: tomb.seq});
        }
    }
    const {units, summaries} = derived;
    const unitIds = new Set(units.map(unit => unit.id));
    const profileIds = new Set(summaries.map(row => row.id));
    const entities = derived.entities.map(row => ({...row, profileId: profileIds.has(row.profileId) ? row.profileId : null}));
    const entityIds = new Set(entities.map(row => row.id));
    const relations = derived.relations.filter(row => entityIds.has(row.subjectId) &&
        (row.objectId === null || entityIds.has(row.objectId)) && (row.unitId === null || unitIds.has(row.unitId)));
    const relationIds = new Set(relations.map(row => row.id));
    const validClosures = relationConflicts(canonicalGraph(entities, relations));
    const branches = [{id: scope.branch, parent: null, forkSeq: 0, head: spans[0].end,
        ...(observerProgress.length && {observerProgress}),
        ...(erasureMarkers.length && {erasureMarkers}), ...(redactedSources.length && {redactedSources}),
        events, units: units.map(unit => ({...unit, supersededBy: unitIds.has(unit.supersededBy) ? unit.supersededBy : null})),
        summaries, closures: derived.closures.filter(row => unitIds.has(row.id) && unitIds.has(row.by)), entities,
        relations: relations.map(row => ({...row, supersededBy: relationIds.has(row.supersededBy) ? row.supersededBy : null})),
        graphClosures: derived.graphClosures.filter(row => validClosures.get(row.id)?.next.id === row.by)}];
    return {format, version: 1, namespace, branches};
}

function requireArray(value, name) {
    if (!Array.isArray(value)) throw new TypeError('Snapshot ' + name + ' must be an array');
    return value;
}

function unique(map, id, value) {
    if (map.has(id)) throw new Error('Duplicate id in snapshot');
    map.set(id, value);
}

export async function writeSnapshot(tx, namespace, input) {
    if (input?.format !== format || input.version !== 1) throw new Error('Unsupported memory snapshot');
    identifier(input.namespace, 'snapshot namespace');
    const raw = requireArray(input.branches, 'branches');
    if (!raw.length) throw new Error('Snapshot needs a branch');
    if ((await tx.list('branches', namespace)).length) throw new Error('Snapshot destination namespace is in use');
    const branches = new Map();
    const writes = [];
    for (const row of raw) {
        const id = identifier(row?.id, 'branch'), parent = row.parent === null ? null : identifier(row.parent, 'parent');
        const forkSeq = count(row.forkSeq, 'forkSeq'), head = count(row.head, 'head');
        if (head < forkSeq || (parent === null && forkSeq) || (id === 'main' && parent !== null)) {
            throw new Error('Invalid snapshot branch bounds');
        }
        const readMarkers = table => requireArray(row[table] ?? [], table).map(marker => {
            const seq = count(marker.seq, 'erasure sequence');
            if (seq > head) throw new Error('Invalid erasure sequence');
            return {id: identifier(marker.id, 'erased source id'), seq, occurredAt: time(marker.occurredAt, 'occurredAt'),
                ingestedAt: time(marker.ingestedAt, 'ingestedAt'), visibility: visibility(marker.visibility),
                ...(table === 'redactedSources' && {replaces: marker.replaces == null ? null : identifier(marker.replaces, 'replaces')})};
        });
        const erasureMarkers = readMarkers('erasureMarkers'), redactedSources = readMarkers('redactedSources');
        unique(branches, id, {id, parent, forkSeq, head, ...(erasureMarkers.length && {erasureMarkers}),
            ...(redactedSources.length && {redactedSources}),
            ...(row.parentDerivedVersion !== undefined && {parentDerivedVersion: count(row.parentDerivedVersion, 'parentDerivedVersion')})});
    }
    for (const row of branches.values()) {
        if (row.parent !== null && (!branches.has(row.parent) || row.forkSeq > branches.get(row.parent).head)) {
            throw new Error('Invalid snapshot parent');
        }
        await tx.put('branches', namespace, row.id, row);
        // A scoped snapshot omits erased text. Reserve the omitted identities
        // so a later write cannot reconnect an old dependency to new evidence.
        const erased = [...row.redactedSources ?? [], ...row.erasureMarkers ?? []];
        for (const id of new Set(erased.map(marker => marker.id))) {
            await tx.put('eventIds', namespace, id, {redacted: true});
        }
        await invalidatePersistentIndexes(tx, namespace, row.id);
    }
    let imported = 0;
    for (const row of raw) {
        let last = row.forkSeq;
        for (const event of requireArray(row.events, 'events')) {
            if (event.namespace !== input.namespace || event.branch !== row.id ||
                event.seq <= last || event.seq > row.head) throw new Error('Invalid snapshot event position');
            const normalized = makeEvent({...event, namespace}, {namespace, branch: row.id, principal: null},
                event.seq, event.ingestedAt, true);
            validateProcedureEvent(normalized);
            if (await readEvent(tx, namespace, normalized.id)) throw new Error('Duplicate id in snapshot');
            await writeEvent(tx, normalized);
            last = normalized.seq;
            imported++;
        }
    }
    for (const row of raw) {
        const branch = row.id, key = partitionKey(namespace, branch);
        const spans = await branchSpans(tx, {namespace, branch});
        const events = await timelineRows(tx, 'events', namespace, spans);
        const sources = new Map(), replaced = new Set();
        for (const event of events) {
            if (event.replaces) {
                assertRevision(event, replaced.has(event.replaces) ? undefined : sources.get(event.replaces));
                replaced.add(event.replaces);
            } else if (event.tombstone) throw new Error('Invalid tombstone');
            if (!event.tombstone) sources.set(event.id, event);
        }
        const collections = {}, closures = new Map(), graphClosures = new Map();
        for (const [table, [make, date]] of Object.entries(sourcedTables)) {
            const rows = collections[table] = new Map();
            const entries = row[table] ?? (table === 'entities' || table === 'relations' ? [] : undefined);
            for (const entry of requireArray(entries, table)) {
                const parsed = make(entry, time(entry[date], date));
                assertSources(parsed, sources);
                unique(rows, parsed.id, parsed);
            }
        }
        for (const entry of requireArray(row.closures, 'closures')) {
            const id = identifier(entry.id, 'unit id'), by = identifier(entry.by, 'successor id');
            unique(closures, id, {id, by, ingestedAt: time(entry.ingestedAt, 'ingestedAt')});
        }
        for (const entry of requireArray(row.graphClosures ?? [], 'graphClosures')) {
            const id = identifier(entry.id, 'relation id'), by = identifier(entry.by, 'relation successor');
            const unitId = entry.unitId == null ? null : identifier(entry.unitId, 'unit id');
            const byUnitId = entry.byUnitId == null ? null : identifier(entry.byUnitId, 'unit successor');
            unique(graphClosures, partitionKey(id, by), {id, by, unitId, byUnitId, ingestedAt: time(entry.ingestedAt, 'ingestedAt')});
        }
        for (const [table, rows] of Object.entries({...collections, closures})) {
            for (const entry of rows.values()) await storeDerived(tx, key, table, entry);
        }
        for (const [id, entry] of graphClosures) await tx.put('graphClosures', key, id, entry);
        const path = new Set(spans.map(span => span.branch)), ids = new Set(events.map(event => event.id));
        for (const entry of requireArray(row.dirty ?? [], 'dirty notices')) {
            const {id, origin, sourceId, cause, table} = entry;
            identifier(id, 'summary id');
            if (!path.has(origin) || !ids.has(sourceId) || !ids.has(cause) || table && !Object.hasOwn(sourcedTables, table)) {
                throw new Error('Invalid dirty notice');
            }
            const notice = {id, origin, sourceId, cause, ...(table && {table})};
            await tx.put('dirty', key, JSON.stringify(Object.values(notice)), notice);
        }
        if (Object.values(collections).some(rows => rows.size) || closures.size || graphClosures.size || row.dirty?.length) {
            await bumpDerivedVersion(tx, key);
        }
        if (row.derivedVersion !== undefined) {
            const version = count(row.derivedVersion, 'derived version');
            await tx.put('derivedVersions', '', key, version);
            const tables = {...collections, closures, graphClosures};
            for (const entry of requireArray(row.derivedBirths, 'derived births')) {
                const {table, id} = entry;
                const born = count(entry.version, 'birth version'), seq = count(entry.seq, 'birth sequence');
                if (!Object.hasOwn(tables, table) || !tables[table].has(id) || born > version || seq > row.head) {
                    throw new Error('Invalid derived birth');
                }
                await tx.put('derivedBirths', key, partitionKey(table, id), {table, id, version: born, seq});
            }
        }
        if (row.observerProgress !== undefined) await importProgress(tx, key, row.observerProgress, sources, row.derivedVersion ?? 0);
        writes.push({...collections, closures, graphClosures, sources, spans, branch});
    }
    for (const {units, relations, closures, graphClosures, sources, spans, branch} of writes) {
        const layers = await derivedLayers(tx, {namespace, branch}, spans);
        const inherited = {units: new Map(), relations: new Map(), entities: new Map()};
        for (const layer of layers) for (const [table, entries] of Object.entries(inherited)) {
            for (const row of layer[table]) if (row.sourceIds.every(id => sources.has(id))) entries.set(row.id, row);
        }
        for (const unit of units.values()) if (unit.supersededBy) validateClosure(unit.id, unit.supersededBy, inherited.units);
        for (const {id, by} of closures.values()) validateClosure(id, by, inherited.units);
        for (const row of relations.values()) {
            assertGraphReferences(row, inherited.entities, inherited.units);
            if (row.supersededBy) validateClosure(row.id, row.supersededBy, inherited.relations);
        }
        for (const row of graphClosures.values()) {
            validateClosure(row.id, row.by, inherited.relations);
            if (inherited.relations.get(row.id).unitId !== row.unitId || inherited.relations.get(row.by).unitId !== row.byUnitId) {
                throw new Error('Invalid graph closure unit references');
            }
        }
    }
    return {namespace, branches: branches.size, events: imported};
}
