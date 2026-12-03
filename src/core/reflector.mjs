import {bumpDerivedVersion, consolidateRows, derivedLayers, mergeDerived, visibleDerived} from './derived.mjs';
import {nameKey} from './entity-graph.mjs';
import {partitionKey} from './lineage.mjs';

const uniq = values => [...new Set(values)];
const profileKey = (name, access) => partitionKey(nameKey(name), access);
const eventStamp = value => new Date(value).toISOString().slice(0, 10);

export async function refreshProfiles(tx, scope, state, now, dirtyThreshold) {
    const layers = await derivedLayers(tx, scope, state.spans);
    const merged = mergeDerived(layers, scope, state);
    const active = state.active;
    function accessOf(row) {
        const events = row.sourceIds.map(id => active.get(id));
        if (events.some(event => !event)) return null;
        const access = JSON.stringify(events[0].visibility);
        return events.every(event => JSON.stringify(event.visibility) === access) ? access : null;
    }
    const profilesByAccess = Object.fromEntries(['units', 'summaries', 'entities', 'relations'].map(table =>
        [table, Map.groupBy(merged[table], accessOf)]));
    const accessKeys = new Set([...profilesByAccess.units.keys(), ...profilesByAccess.summaries.keys()]);
    const items = [...accessKeys].filter(Boolean).flatMap(access => {
        const {items, nodes, identitySources} = visibleDerived({closures: merged.closures,
            ...Object.fromEntries(Object.entries(profilesByAccess).map(([table, rows]) => [table, rows.get(access) ?? []]))}, scope, false);
        const names = new Map([...nodes.values()].flatMap(({id, canonicalName, aliases}) => [canonicalName, ...aliases]
            .map(alias => [nameKey(alias), {canonicalName, sources: nameKey(alias) === nameKey(canonicalName) ? [] : identitySources.get(id)}])));
        return items.map(item => ({...item, names}));
    });
    const groups = new Map(), episodes = new Map();
    for (const {row, group, names} of items) {
        if (!row.generated || row.level === 0) continue;
        const events = row.sourceIds.map(id => active.get(id));
        const access = JSON.stringify(events[0].visibility);
        const target = group === 'l1Episodes' ? episodes : groups;
        const facets = new Map();
        for (const name of row.entities ?? []) {
            const {canonicalName, sources} = names.get(nameKey(name)) ?? {canonicalName: name, sources: []};
            if (!facets.has(canonicalName)) facets.set(canonicalName, new Set());
            for (const id of sources) facets.get(canonicalName).add(id);
        }
        for (const [name, sources] of facets) {
            const key = profileKey(name, access);
            if (!target.has(key)) target.set(key, {name, entries: []});
            target.get(key).entries.push({row, events: [...events, ...[...sources].map(id => active.get(id))]});
        }
    }
    const origin = new Map(layers.flatMap(layer => layer.summaries.map(row => [row.id, layer.branch])));
    const pointers = new Map(merged.summaries.filter(row => row.profileKey).map(row => [row.profileKey, row]));
    const next = [];
    let changed = false;
    for (const [key, {name, entries}] of groups) {
        const prior = pointers.get(key), events = [...new Map(entries.flatMap(({events}) => events.map(event => [event.id, event]))).values()];
        if (!prior && new Set(events.map(event => event.sessionId)).size < 2) continue;
        const fresh = prior ? events.filter(event => event.seq > (prior.watermark ?? 0)) : events;
        if (prior && fresh.length < dirtyThreshold) {
            for (const event of fresh) {
                const notice = {id: prior.id, origin: origin.get(prior.id), sourceId: event.id, cause: event.id};
                const id = partitionKey(notice.id, notice.origin, notice.sourceId, notice.cause);
                if (!await tx.get('dirty', scope.key, id)) {
                    await tx.put('dirty', scope.key, id, notice);
                    changed = true;
                }
            }
            continue;
        }
        const compact = [...new Map(entries.sort((a, b) => b.row.validFrom - a.row.validFrom)
            .map(entry => [entry.row.content, entry])).values()].slice(0, 4);
        const recent = episodes.get(key)?.entries.filter(({events: sources}) => sources.some(event =>
            compact.some(row => row.events.some(source => source.id === event.id))))
            .sort((a, b) => b.row.timeline - a.row.timeline)[0];
        const lines = compact.map(({row}) => row.content.startsWith('[') ? row.content : '[' + eventStamp(row.validFrom) + '] ' + row.content);
        if (recent) lines.push(recent.row.content);
        const cited = [...compact, ...(recent ? [recent] : [])].flatMap(entry => entry.events);
        next.push({level: 0, profileKey: key, topic: name, content: lines.join('\n'), generated: true,
            sourceIds: uniq(cited.map(event => event.id)), timeline: Math.max(...cited.map(event => event.occurredAt)),
            watermark: Math.max(...events.map(event => event.seq))});
    }
    if (changed) await bumpDerivedVersion(tx, scope.key);
    return next.length ? (await consolidateRows(tx, scope, state, {summaries: next}, now)).summaries : [];
}
