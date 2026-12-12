import {lineageSpans, partitionKey, sequenceKey, timelineRows} from './lineage.mjs';
import {canRead, sameData} from './model.mjs';
import {indexPassages} from './text.mjs';

export const emptyMain = () => ({id: 'main', parent: null, forkSeq: 0, head: 0});

export async function branchRecord(tx, namespace, branch) {
    const row = await tx.get('branches', namespace, branch);
    if (row) return row;
    if (branch === 'main') return emptyMain();
    throw new Error('Unknown branch');
}

export function branchSpans(tx, {namespace, branch}) {
    return lineageSpans(branch, id => branchRecord(tx, namespace, id));
}

export async function readEvent(tx, namespace, id) {
    const ref = await tx.get('eventIds', namespace, id);
    if (ref?.redacted) throw new Error('Event id already used with different content or scope');
    return ref && tx.get('events', partitionKey(namespace, ref.branch), sequenceKey(ref.seq));
}

export async function writeEvent(tx, event) {
    const {namespace, branch, id, seq} = event;
    const partition = partitionKey(namespace, branch), position = sequenceKey(seq);
    await Promise.all([
        tx.put('events', partition, position, event),
        tx.put('eventIds', namespace, id, {branch, seq}),
        ...(!event.tombstone && event.visibility.readers?.length !== 0 ?
            [tx.put('branchPassages', partition, position, indexPassages(event.text))] : [])
    ]);
}

export function erasedEvents(events) {
    const byId = new Map(events.map(event => [event.id, event]));
    const erased = new Set();
    for (const event of events) {
        if (!event.tombstone) continue;
        for (let id = event.id; id && !erased.has(id); id = byId.get(id)?.replaces) erased.add(id);
    }
    return erased;
}

export function visibleState(events, {principal, asOf, knownAt}) {
    const visible = events.filter(event => canRead(event, principal));
    const erased = erasedEvents(visible);
    const known = new Map();
    for (const event of visible) {
        if (erased.has(event.id) || event.ingestedAt > knownAt || event.occurredAt > asOf) continue;
        known.set(event.id, event);
    }
    const retired = new Set([...known.values()].map(event => event.replaces).filter(id => known.has(id)));
    const active = new Map([...known].filter(([id]) => !retired.has(id)));
    return {known, active, retired};
}

export async function view(tx, scope) {
    const spans = await branchSpans(tx, scope);
    const events = await timelineRows(tx, 'events', scope.namespace, spans);
    return {spans, events, ...redactionHistory(spans, scope), ...visibleState(events, scope)};
}

// A scoped export omits erased text. Preserve only the identity and time of
// the change so dependent procedures can still distinguish a deletion.
export function redactionHistory(spans, scope) {
    const visible = table => spans.flatMap(({end, record}) => (record[table] ?? []).filter(row =>
        row.seq <= end && canRead(row, scope.principal) && row.occurredAt <= scope.asOf && row.ingestedAt <= scope.knownAt));
    return {erasureMarkers: visible('erasureMarkers'), redactedSources: visible('redactedSources')};
}

export function assertRevision(event, previous) {
    if (!previous || previous.tombstone || !sameData(previous.visibility, event.visibility) ||
        event.occurredAt < previous.occurredAt || event.ingestedAt < previous.ingestedAt) {
        throw new Error('A revision requires a prior source with the same visibility and ordered timestamps');
    }
}
