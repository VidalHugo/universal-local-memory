import {partitionKey} from './lineage.mjs';
import {identifier, isLearnedProcedure, makeEntity, makeRelation, makeSummary, makeUnit, sameData} from './model.mjs';
import {visibleState} from './events.mjs';
import {canonicalGraph, graphStates, relationConflicts} from './entity-graph.mjs';

export const sourcedTables = {units: [makeUnit, 'ingestedAt'], summaries: [makeSummary, 'updatedAt'],
    entities: [makeEntity, 'updatedAt'], relations: [makeRelation, 'ingestedAt']};

export async function readDerived(tx, key) {
    const tables = [...Object.keys(sourcedTables), 'closures', 'graphClosures', 'dirty'];
    const rows = await Promise.all(tables.map(table => tx.list(table, key)));
    return Object.fromEntries(tables.map((table, index) => [table, rows[index].map(row => row.value)]));
}

export async function bumpDerivedVersion(tx, key) {
    const next = (await tx.get('derivedVersions', '', key) ?? 0) + 1;
    await tx.put('derivedVersions', '', key, next);
}

export async function storeDerived(tx, key, table, row) {
    await tx.put(table, key, row.id, row);
    if (row.sourceIds) {
        await Promise.all(row.sourceIds.map(id => tx.put('derivedSources', partitionKey(key, id), partitionKey(table, row.id),
            {table, id: row.id})));
    }
}

export async function dirtyDerived(tx, scope, state, sourceIds, cause) {
    const timeline = new Set(state.events.map(event => event.id));
    let changed = false;
    for (const {branch} of state.spans) {
        const origin = partitionKey(scope.namespace, branch);
        for (const sourceId of sourceIds) {
            const reverse = partitionKey(origin, sourceId);
            const [current, legacy] = await Promise.all([tx.list('derivedSources', reverse), tx.list('summarySources', reverse)]);
            for (const {table, id} of [...current.map(row => row.value), ...legacy.map(row => ({table: 'summaries', id: row.key}))]) {
                const row = await tx.get(table, origin, id);
                if (!row || !row.sourceIds.every(id => timeline.has(id))) continue;
                const notice = {id, origin: branch, sourceId, cause: cause.id, ...(table !== 'summaries' && {table})};
                await tx.put('dirty', scope.key, JSON.stringify(Object.values(notice)), notice);
                changed = true;
            }
        }
    }
    if (changed) await bumpDerivedVersion(tx, scope.key);
}

export async function derivedLayers(tx, scope, spans, load = readDerived) {
    const layers = await Promise.all(spans.map(async ({branch, end}, index) => {
        const key = partitionKey(scope.namespace, branch);
        const layer = {branch, ...await load(tx, key)};
        if (!index) return layer;
        const cutoff = spans[index - 1].record.parentDerivedVersion ?? Infinity;
        if (!scope.procedural && !layer.units.some(row => row.kind === 'procedure') &&
            !layer.summaries.some(row => row.observation)) return layer;
        const births = await tx.list('derivedBirths', key);
        const blocked = new Map();
        const observations = new Set(layer.summaries.filter(row => row.observation).map(row => row.id));
        for (const {value: {table, id, version, seq}} of births) {
            if (version <= cutoff && (seq <= end || table === 'summaries' && observations.has(id))) continue;
            // Ordinary Stage 3 projections can derive facts from an inherited
            // source after a fork. Procedural decisions freeze their inputs.
            if (!scope.procedural && table !== 'units' && table !== 'summaries') continue;
            if (!blocked.has(table)) blocked.set(table, new Set());
            blocked.get(table).add(id);
        }
        for (const [table, excluded] of blocked) {
            layer[table] = layer[table].filter(row => !scope.procedural && !isLearnedProcedure(row) && !row.observation ||
                !excluded.has(table === 'graphClosures' ? partitionKey(row.id, row.by) : row.id));
        }
        return layer;
    }));
    return layers.reverse();
}

// Fold ancestors first. Only rows supported by the selected timeline are
// eligible to shadow another row. A parent's later revision is absent from
// an earlier fork, so its dirty notice stays outside that fork as well.
export function mergeDerived(layers, scope, {events, active, known, latest}) {
    const units = new Map(), summaries = new Map(), closures = new Map(), counts = new Map(), graphClosures = new Map();
    const entities = new Map(), relations = new Map();
    let knowledge;
    // Legacy retrospective graph queries admit later reports of earlier events.
    // A strict projection requires visible sources.
    const sources = () => latest || scope.strictSources ? active : knowledge ??= new Map([...active,
        ...[...visibleState(events, {...scope, asOf: 8.64e15}).active].filter(([, event]) => event.occurredAt > scope.asOf)]);
    const supported = (row, graph = false) => {
        // Filter before a same-id descendant can shadow an inherited row,
        // or a later successor can close a still-current unit or graph edge.
        if (scope.strictSources && row.validFrom > scope.asOf) return false;
        if (scope.sourceClock && !row.sourceIds.every(id => known.has(id) && scope.sourceClock.allows(known.get(id)))) return false;
        if (row.observation) return row.sourceIds.every(id => active.has(id));
        // Repair lineage retains superseded evidence, but never erased evidence.
        if (row.kind === 'procedure' && row.repairOf) return row.sourceIds.every(id => (known ?? active).has(id));
        if (row.kind === 'procedure' && row.outcome) return row.sourceIds.every(id => active.has(id));
        return row.sourceIds.every(id => (graph || row.generated ? sources() : active).has(id));
    };
    let inTime;
    for (const layer of layers) {
        for (const row of layer.units) {
            if (row.ingestedAt <= scope.knownAt && supported(row)) units.set(row.id, row);
        }
        for (const row of layer.summaries) {
            if (row.updatedAt <= scope.knownAt && (row.timeline ?? -Infinity) <= scope.asOf && supported(row)) {
                summaries.set(row.id, {row, origin: layer.branch});
            }
        }
        for (const row of layer.entities) if (row.updatedAt <= scope.knownAt && supported(row, true)) entities.set(row.id, row);
        for (const row of layer.relations) if (row.ingestedAt <= scope.knownAt && supported(row, true)) relations.set(row.id, row);
        for (const notice of layer.dirty) {
            if (notice.table) continue;
            inTime ??= new Set(events.filter(e => e.ingestedAt <= scope.knownAt && e.occurredAt <= scope.asOf).map(e => e.id));
            if (!inTime.has(notice.cause)) continue;
            const key = partitionKey(notice.origin, notice.id);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    for (const layer of layers) {
        for (const row of layer.closures) {
            const old = units.get(row.id), next = units.get(row.by);
            if (row.ingestedAt <= scope.knownAt && orderedSuccessor(old, next)) closures.set(row.id, row);
        }
        for (const row of layer.graphClosures) {
            if (row.ingestedAt <= scope.knownAt && relations.has(row.id) && relations.has(row.by)) {
                graphClosures.set(partitionKey(row.id, row.by), row);
            }
        }
    }
    const profileHeads = new Map();
    const visibleSummaries = [...summaries.values()].map(({row, origin}) => {
            const dirtyCount = row.dirtyCount + (counts.get(partitionKey(origin, row.id)) ?? 0);
            const resolved = dirtyCount === row.dirtyCount ? row : {...row, dirtyCount};
            if (row.profileKey) {
                const prior = profileHeads.get(row.profileKey);
                if (!prior || prior.updatedAt <= row.updatedAt) profileHeads.set(row.profileKey, resolved);
            }
            return resolved;
        }).filter(row => !row.profileKey || profileHeads.get(row.profileKey) === row);
    const folded = Map.groupBy(visibleSummaries.filter(row => row.fold), row => row.fold.stream);
    const children = new Set();
    for (const nodes of folded.values()) {
        let coveredTo = -1;
        // Only a visible parent may replace its children on this read.
        for (const row of nodes.sort((a, b) => a.fold.from - b.fold.from || b.fold.to - a.fold.to)) {
            if (row.fold.to <= coveredTo) children.add(row);
            else coveredTo = row.fold.to;
        }
    }
    return {units: [...units.values()], closures: [...closures.values()], summaries: visibleSummaries.filter(row => !children.has(row)),
        entities: [...entities.values()], relations: [...relations.values()], graphClosures: [...graphClosures.values()],
        evidence: knowledge ?? active};
}

export function assertSources(row, allowed) {
    if (row.sourceIds.some(id => !allowed.has(id))) {
        throw new Error('Every source must be visible and valid on this branch');
    }
}

function orderedSuccessor(old, next) {
    return old && next && (next.validFrom > old.validFrom || old.kind === 'procedure' && next.kind === 'procedure' &&
        next.validFrom === old.validFrom && next.id !== old.id && next.ingestedAt >= old.ingestedAt && next.repairOf === old.id);
}

export function validateClosure(id, by, units) {
    const old = units.get(id), next = units.get(by);
    if (!orderedSuccessor(old, next)) {
        throw new Error('A successor must be a later unit in this branch');
    }
    if (next.validFrom === old.validFrom) {
        const seen = new Set([by]);
        for (let row = old; row; row = units.get(row.repairOf)) {
            if (seen.has(row.id)) throw new Error('A repair lineage must be acyclic');
            seen.add(row.id);
        }
    }
}

// Derived records can be read by the intersection of all their sources' readers.
export function sourceAudience(sourceIds, evidence) {
    let readers = null;
    for (const id of sourceIds) {
        const event = evidence.get(id);
        if (!event) throw new Error('Dependency must be visible on this branch');
        if (event.visibility === 'public') continue;
        const allowed = new Set(event.visibility.readers);
        readers = readers === null ? allowed : readers.intersection(allowed);
    }
    return readers === null ? 'public' : {readers: [...readers].sort()};
}

export function assertAudience(audience, permitted) {
    if (permitted !== 'public' && (audience === 'public' || audience.readers.some(id => !permitted.readers.includes(id)))) {
        throw new Error('Record visibility would disclose a private dependency');
    }
}

export function assertDependencies(refs, audience, derived, state) {
    const tables = {unit: derived.units, relation: derived.relations, entity: derived.entities};
    for (const {kind, id} of refs) {
        const row = kind === 'source' ? state.known.get(id) : tables[kind].find(row => row.id === id);
        if (!row) throw new Error('Dependency must be visible on this branch');
        assertAudience(audience, kind === 'source' ? row.visibility : sourceAudience(row.sourceIds, state.known ?? state.active));
    }
}

export async function consolidateRows(tx, scope, state, batch, now) {
    const {active} = state;
    const output = {units: [], summaries: [], closures: []};
    const version = (await tx.get('derivedVersions', '', scope.key) ?? 0) + 1;
    const birth = (table, id) => tx.put('derivedBirths', scope.key, partitionKey(table, id),
        {table, id, version, seq: state.spans[0].end});
    let changed = false;
    for (const [table, [make, date]] of Object.entries(sourcedTables)) {
        const inputs = batch[table] ?? [];
        if (!Array.isArray(inputs)) throw new TypeError(table + ' must be an array');
        if (batch[table] !== undefined) output[table] ??= [];
        for (const input of inputs) {
            const old = input?.id == null ? undefined : await tx.get(table, scope.key, identifier(input.id, 'derived id'));
            const row = make(input, old?.[date] ?? now);
            assertSources(row, row.repairOf ? state.known : active);
            if (old && !sameData(old, row)) throw new Error('Derived id already used with different content');
            if (!old) {
                await storeDerived(tx, scope.key, table, row);
                await birth(table, row.id);
                changed = true;
            }
            output[table].push(row);
        }
    }
    const closures = batch.closures ?? [];
    if (!Array.isArray(closures)) throw new TypeError('closures must be an array');
    if (!closures.length && !output.units.some(unit => unit.supersededBy || unit.dependsOn?.length) &&
        !output.relations?.length && !output.entities?.length) {
        if (changed) await bumpDerivedVersion(tx, scope.key);
        return output;
    }
    const readScope = output.units.some(unit => unit.kind === 'procedure') ? {...scope, procedural: true} : scope;
    const inherited = mergeDerived(await derivedLayers(tx, readScope, state.spans), readScope, state);
    const units = new Map(inherited.units.map(row => [row.id, row]));
    for (const row of output.units) if (row.dependsOn?.length) {
        // A trajectory checked its references and their ACL at ingestion. If a
        // dependency has since been erased, this same public/private reference
        // can still yield a stale lesson; no erased evidence is read or copied.
        const source = row.sourceIds.length === 1 ? state.active.get(row.sourceIds[0]) : undefined;
        if (source?.metadata.memoryType === 'trajectory' && sameData(row.dependsOn, source.metadata.trajectory.dependsOn)) continue;
        assertDependencies(row.dependsOn, sourceAudience(row.sourceIds, state.known), inherited, state);
    }
    if (output.relations?.length || output.entities?.length) {
        const nodes = new Map(inherited.entities.map(row => [row.id, row]));
        const byId = new Map(inherited.relations.map(row => [row.id, row]));
        for (const row of output.relations ?? []) {
            assertGraphReferences(row, nodes, units);
            if (row.supersededBy) validateClosure(row.id, row.supersededBy, byId);
        }
        if (changed) {
            const graph = canonicalGraph(inherited.entities, inherited.relations);
            const saved = new Set(inherited.graphClosures.map(row => partitionKey(row.id, row.by)));
            output.graphClosures = [];
            for (const {old, next} of relationConflicts(graph).values()) {
                const key = partitionKey(old.id, next.id);
                if (saved.has(key)) continue;
                const row = {id: old.id, by: next.id, unitId: old.unitId, byUnitId: next.unitId, ingestedAt: now};
                await tx.put('graphClosures', scope.key, key, row);
                await birth('graphClosures', key);
                output.graphClosures.push(row);
            }
        }
    }
    for (const unit of output.units) {
        if (!unit.supersededBy) continue;
        validateClosure(unit.id, unit.supersededBy, units);
        assertSources(units.get(unit.supersededBy), active);
    }
    for (const input of closures) {
        const id = identifier(input?.id, 'unit id'), by = identifier(input?.by, 'successor id');
        validateClosure(id, by, units);
        for (const unit of [units.get(id), units.get(by)]) assertSources(unit, unit.repairOf ? state.known : active);
        const old = await tx.get('closures', scope.key, id);
        if (old && old.by !== by) throw new Error('This unit has a recorded successor');
        const row = old ?? {id, by, ingestedAt: now};
        if (!old) {
            await tx.put('closures', scope.key, id, row);
            await birth('closures', id);
            changed = true;
        }
        output.closures.push(row);
    }
    if (changed) await bumpDerivedVersion(tx, scope.key);
    return output;
}

export function assertGraphReferences(row, entities, units) {
    if (!entities.has(row.subjectId) || row.objectId && !entities.has(row.objectId) || row.unitId && !units.has(row.unitId)) {
        throw new Error('Relation refers to an unavailable entity or unit');
    }
}

export function visibleDerived({units, summaries, closures, entities, relations}, scope, history) {
    const readable = new Map(units.map(unit => [unit.id, unit]));
    const transitions = new Map(closures.filter(row => row.ingestedAt <= scope.knownAt).map(row => [row.id, row.by]));
    const graph = canonicalGraph(entities, relations.filter(row => !row.unitId || readable.has(row.unitId)), summaries.filter(row => row.level === 0));
    const states = graphStates(graph, scope.asOf, history);
    const result = [];
    for (const unit of readable.values()) {
        if (unit.validFrom > scope.asOf) continue;
        const successor = readable.get(transitions.get(unit.id) ?? unit.supersededBy);
        const inferred = states.units.get(unit.id);
        const validTo = Math.min(unit.validTo ?? Infinity, successor?.validFrom ?? Infinity, inferred?.validTo ?? Infinity);
        const by = inferred?.validTo === validTo ? inferred.by : successor?.id ?? null;
        const historical = Number.isFinite(validTo) && validTo <= scope.asOf;
        if (historical && !history) continue;
        result.push({row: {...unit, validTo: Number.isFinite(validTo) ? validTo : null, supersededBy: by,
            ...(unit.generated && {state: historical ? 'superseded' : 'active'})},
            group: historical ? 'historicalStates' : unit.kind === 'procedure' ? 'procedures' : 'memoryUnits'});
    }
    for (const summary of summaries) {
        result.push({row: summary, group: summary.level === 0 ? 'l0Profiles' : 'l1Episodes'});
    }
    for (const row of states.rows) {
        result.push({row: {...row, content: `${row.subject} · ${row.predicate} · ${row.objectText}`, type: 'relation'},
            group: row.state === 'superseded' ? 'historicalStates' : 'relations'});
    }
    return {items: result, nodes: graph.nodes, identitySources: graph.identitySources, states};
}
