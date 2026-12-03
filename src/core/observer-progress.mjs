import {partitionKey} from './lineage.mjs';
import {count, identifier, time} from './model.mjs';

export const progressKey = row => JSON.stringify([row.configuration, row.parts]);

export async function visibleProgress(tx, scope, state, configuration) {
    const visible = new Map();
    const prefix = JSON.stringify([configuration]).slice(0, -1) + ',';
    const bounds = configuration ? {start: prefix, end: prefix + '\uffff'} : {};
    for (const [i, span] of state.spans.entries()) {
        const through = i ? state.spans[i - 1].record.parentDerivedVersion ?? Infinity : Infinity;
        const origin = partitionKey(scope.namespace, span.branch);
        for (const {key, value} of await tx.list('observerProgress', origin, bounds)) {
            if (value.version <= through && value.recordedAt <= scope.knownAt &&
                value.parts.every(([id]) => state.active.has(id))) visible.set(key, value);
        }
    }
    return [...visible.values()];
}

export async function importProgress(tx, key, records, sources, currentVersion) {
    if (!Array.isArray(records)) throw new TypeError('Invalid observer progress');
    for (const row of records) {
        if (!/^[a-f0-9]{64}$/u.test(row.configuration) || !Array.isArray(row.parts) || !row.parts.length) {
            throw new TypeError('Invalid observer progress configuration or sources');
        }
        const parts = row.parts.map(([id, offset]) => {
            if (!sources.has(identifier(id, 'progress sourceId'))) throw new TypeError('Unknown observer progress source');
            return [id, count(offset, 'progress offset')];
        });
        const version = count(row.version, 'progress version');
        if (version > currentVersion) throw new Error('Invalid observer progress version');
        const normalized = {configuration: row.configuration, parts, recordedAt: time(row.recordedAt, 'recordedAt'), version};
        await tx.put('observerProgress', key, progressKey(normalized), normalized);
    }
}
