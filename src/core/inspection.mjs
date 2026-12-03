import {derivedLayers, mergeDerived, visibleDerived} from './derived.mjs';
import {canRead, count, identifier, isLearnedProcedure, time} from './model.mjs';
import {procedureDependencyView} from './procedural-repair.mjs';
import {bytes} from './retrieval.mjs';

// Ordinary derived facts may be added to inherited sources after a fork.
// Learned procedures resolve against the dependency versions captured at fork.
async function projection(tx, state, scope, history) {
    const read = async current => mergeDerived(await derivedLayers(tx, current, state.spans), current, state);
    const merged = await read(scope);
    const visible = visibleDerived(merged, scope, history);
    let dependencies = merged;
    if (state.spans.length > 1 && merged.units.some(row => row.kind === 'procedure')) {
        const frozen = {...scope, procedural: true};
        dependencies = await read(frozen);
        const learned = item => isLearnedProcedure(item.row);
        visible.items = [...visible.items.filter(item => !learned(item)),
            ...visibleDerived(dependencies, frozen, history).items.filter(learned)];
    }
    return {visible, dependencies};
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

export async function readStats(tx, state, scope) {
    const {namespace, branch} = scope;
    const {visible, dependencies} = await projection(tx, state, scope, false);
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
    const branchNames = (await tx.list('branches', namespace)).map(({key}) => key);
    const branches = [...new Set(['main', ...branchNames])].sort();
    // Logical JSON payload bytes exclude embeddings, indexes and database overhead.
    let estimatedBytes = 0;
    for (const group of [state.known.values(), units, summaries, visible.nodes.values(), relations]) {
        for (const row of group) estimatedBytes += bytes(JSON.stringify(row));
    }
    return {namespace, branch, branches, events: {active: active.length, total: nonTombs.size + tombstones.size, tombstones: tombstones.size},
        sessions: new Set(active.map(row => row.sessionId)).size, units: {total: units.length, byKind},
        summaries: {total: summaries.length, L0, L1: summaries.length - L0}, entities: visible.nodes.size, relations: relations.length,
        staleProcedures: [...procedures.values()].filter(row => row.needsVerification).length,
        feedbackCount: active.filter(row => row.metadata.memoryType === 'feedback').length, estimatedBytes};
}
