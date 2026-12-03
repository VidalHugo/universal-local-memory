import {sequenceKey} from './lineage.mjs';
import {bumpDerivedVersion, storeDerived} from './derived.mjs';
import {count, makeSummary, sameData} from './model.mjs';

// The frontier is a binary counter per topic and audience. A leaf represents
// one completed turn window. Two adjacent generations of equal size merge.
// Old nodes remain available to forks, historical reads and source erasures.
function representatives(items) {
    if (items.length <= 4) return items;
    return Array.from({length: 4}, (_, i) => items[Math.round(i * (items.length - 1) / 3)]);
}

export async function foldWindows(tx, scope, branch, options, now) {
    const window = count(options.windowTurns ?? 64, 'windowTurns');
    if (window < 2) throw new RangeError('windowTurns must be at least 2');
    const key = String(window);
    const prior = await tx.get('rollingFrontier', scope.key, key);
    let throughSeq = prior?.throughSeq ?? branch.forkSeq;
    const frontiers = new Map(prior?.streams);
    const endpoint = branch.head - (branch.head - throughSeq) % window;
    if (endpoint === throughSeq) return {throughSeq, pendingTurns: branch.head - throughSeq};
    let changed = false;
    async function persist(node, stream, topic) {
        const id = JSON.stringify(['rolling-l1-v1', stream, node.start, node.end]);
        const row = makeSummary({id, level: 1, topic, content: node.items.map(item => item.line).join('\n'),
            sourceIds: node.items.map(item => item.id), generated: true, timeline: node.time,
            fold: {stream, from: node.start, to: node.end}}, now);
        const saved = await tx.get('summaries', scope.key, id);
        if (!saved) {
            await storeDerived(tx, scope.key, 'summaries', row);
            changed = true;
        } else if (!sameData({...row, updatedAt: saved.updatedAt}, saved)) {
            throw new Error('Conflicting rolling summary ID');
        }
    }
    while (throughSeq < endpoint) {
        const end = throughSeq + window;
        const rows = await tx.list('events', scope.key, {start: sequenceKey(throughSeq + 1), end: sequenceKey(end)});
        const groups = new Map();
        for (const {value: event} of rows) {
            if (event.tombstone || event.visibility.readers?.length === 0) continue;
            const topic = typeof event.metadata?.topic === 'string' && event.metadata.topic.trim() ? event.metadata.topic : 'Conversation';
            const stream = JSON.stringify([scope.branch, window, topic, event.visibility]);
            if (!groups.has(stream)) groups.set(stream, {topic, events: []});
            groups.get(stream).events.push(event);
        }
        for (const [stream, {topic, events}] of groups) {
            const bins = frontiers.get(stream) ?? [];
            let node = {start: events[0].seq, end: events.at(-1).seq,
                time: events.reduce((max, event) => Math.max(max, event.occurredAt), -Infinity),
                items: representatives(events).map(event => ({id: event.id, line: event.speaker + ': ' +
                    Array.from(event.text).slice(0, 120).join('')}))};
            await persist(node, stream, topic);
            let level = 0;
            while (bins[level]) {
                const left = bins[level];
                bins[level++] = null;
                node = {start: left.start, end: node.end, time: Math.max(left.time, node.time),
                    items: representatives([...left.items, ...node.items])};
                await persist(node, stream, topic);
            }
            bins[level] = node;
            frontiers.set(stream, bins);
        }
        throughSeq = end;
    }
    await tx.put('rollingFrontier', scope.key, key, {throughSeq, streams: [...frontiers]});
    if (changed) await bumpDerivedVersion(tx, scope.key);
    return {throughSeq, pendingTurns: branch.head - throughSeq};
}
