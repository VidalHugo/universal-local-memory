import {partitionKey} from './lineage.mjs';

export const nameKey = name => name.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]+/gu, ' ').trim();
const contextual = new Set('i me my mine you your he him his she her hers it its we us our they them their there this that user assistant 我 俺 你 您 他 她 它 他们 她们 它们 它們 他們 她們 我们 我們 这里 那里 那家店'.split(' '));
export const entityAlias = name => !!nameKey(name) && !contextual.has(nameKey(name));
const uniq = values => [...new Set(values)];

function slotKey(predicate) {
    const parts = predicate.split(':').map(part => nameKey(part.replace(/([a-z])([A-Z])/gu, '$1 $2')));
    return parts.map(part => part.replace(/\b([a-z]{4,})(?:ing|ed|es)\b/gu, '$1')).join(':');
}

export function canonicalGraph(entities, relations, profiles = []) {
    const parent = new Map(), labels = new Map();
    function root(id) {
        let node = id;
        while (parent.get(node) !== node) node = parent.get(node);
        for (let item = id; item !== node;) {
            const previous = parent.get(item);
            parent.set(item, node);
            item = previous;
        }
        return node;
    }
    const names = new Map();
    for (const entity of entities) {
        parent.set(entity.id, entity.id);
        for (const label of [entity.canonicalName, ...entity.aliases.filter(entityAlias)].map(nameKey)) {
            if (!label) continue;
            const known = labels.get(label);
            if (known) parent.set(root(entity.id), root(known));
            else labels.set(label, entity.id);
        }
        names.set(entity.id, entity.canonicalName);
    }
    const groups = Map.groupBy(entities, entity => root(entity.id)), aliasIds = new Map(), nodes = new Map(), identitySources = new Map();
    const profilesByName = Map.groupBy(profiles, profile => nameKey(profile.topic));
    const profileIds = new Set(profiles.map(profile => profile.id));
    for (const group of groups.values()) {
        group.sort((a, b) => Number(b.aliases.some(entityAlias)) - Number(a.aliases.some(entityAlias)) ||
            a.updatedAt - b.updatedAt || a.canonicalName.localeCompare(b.canonicalName));
        const first = group[0];
        const aliases = uniq(group.flatMap(row => [row.canonicalName, ...row.aliases.filter(entityAlias)]))
            .filter(name => name !== first.canonicalName);
        const profile = [first.canonicalName, ...aliases].flatMap(name => profilesByName.get(nameKey(name)) ?? [])
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
        const node = {...first, aliases, profileId: profile?.id ?? (profileIds.has(first.profileId) ? first.profileId : null),
            kind: group.find(row => row.kind !== 'unknown')?.kind ?? first.kind,
            sourceIds: uniq(group.flatMap(row => row.sourceIds)), updatedAt: Math.max(...group.map(row => row.updatedAt))};
        nodes.set(first.id, node);
        identitySources.set(first.id, uniq(group.filter(row => row.aliases.some(entityAlias)).flatMap(row => row.sourceIds)));
        for (const row of group) aliasIds.set(row.id, first.id);
    }
    const edges = relations.flatMap(edge => {
        const subjectId = aliasIds.get(edge.subjectId);
        const objectId = edge.objectId === null ? null : aliasIds.get(edge.objectId);
        if (!subjectId || edge.objectId !== null && !objectId) return [];
        return [{...edge, subjectId, objectId, subject: nodes.get(subjectId).canonicalName,
            objectText: edge.objectText ?? names.get(edge.objectId)}];
    });
    return {nodes, edges, identitySources};
}

function valueKey(edge, nodes) {
    return nameKey(edge.objectId ? nodes.get(edge.objectId).canonicalName : edge.objectText);
}

// Exclusive slots close on the first later *different* value. A repeated
// assertion reinforces a state, and independent relationships remain open.
export function relationConflicts({nodes, edges}) {
    const slots = Map.groupBy(edges.filter(edge => edge.cardinality === 'one'), edge =>
        partitionKey(edge.subjectId, slotKey(edge.predicate)));
    const transitions = new Map();
    for (const rows of slots.values()) {
        rows.sort((a, b) => a.validFrom - b.validFrom || a.ingestedAt - b.ingestedAt || a.id.localeCompare(b.id));
        const values = rows.map(row => valueKey(row, nodes));
        let nextChanges = new Map();
        for (let end = rows.length; end > 0;) {
            let start = end - 1;
            while (start > 0 && rows[start - 1].validFrom === rows[end - 1].validFrom) start--;
            for (let i = start; i < end; i++) {
                const next = [...nextChanges.values()].find(entry => entry.value !== values[i]);
                if (next && (rows[i].validTo === null || next.edge.validFrom <= rows[i].validTo)) {
                    transitions.set(rows[i].id, {old: rows[i], next: next.edge});
                }
            }
            // Only the closest two distinct later values can be successors.
            const group = new Map(rows.slice(start, end).map((edge, i) => [values[start + i], {edge, value: values[start + i]}]));
            nextChanges = new Map([...group, ...[...nextChanges].filter(([key]) => !group.has(key))].slice(0, 2));
            end = start;
        }
    }
    return transitions;
}

export function graphStates(graph, asOf, history) {
    const transitions = relationConflicts(graph), byId = new Map(graph.edges.map(edge => [edge.id, edge]));
    const units = new Map(), rows = [];
    for (const edge of graph.edges) {
        const explicit = byId.get(edge.supersededBy);
        const implicit = transitions.get(edge.id)?.next;
        const next = !explicit || implicit?.validFrom < explicit.validFrom ? implicit : explicit;
        const validTo = next ? Math.min(edge.validTo ?? Infinity, next.validFrom) : edge.validTo;
        if (edge.unitId && validTo !== null) {
            const prior = units.get(edge.unitId);
            if (!prior || validTo < prior.validTo) units.set(edge.unitId, {validTo, by: next?.unitId ?? null});
        }
        if (edge.validFrom > asOf) continue;
        const closed = validTo !== null && validTo <= asOf;
        if (!closed || history) rows.push({...edge, validTo, supersededBy: next?.id ?? null, state: closed ? 'superseded' : 'active'});
    }
    return {rows, units, transitions};
}
