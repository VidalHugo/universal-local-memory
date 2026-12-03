export const partitionKey = (namespace, branch) => JSON.stringify([namespace, branch]);
export const sequenceKey = seq => String(seq).padStart(16, '0');

// A descendant sees each ancestor only up to the earliest fork on its path.
export async function lineageSpans(branch, getBranch) {
    const spans = [], visited = new Set();
    let current = await getBranch(branch);
    let end = current.head;
    while (current) {
        if (visited.has(current.id)) throw new Error('Branch lineage contains a cycle');
        visited.add(current.id);
        spans.push({branch: current.id, start: current.forkSeq + 1, end, record: current});
        if (current.parent === null) break;
        end = Math.min(end, current.forkSeq);
        current = await getBranch(current.parent);
    }
    return spans;
}

export async function timelineRows(tx, collection, namespace, spans) {
    const segments = await Promise.all([...spans].reverse().map(async ({branch, start, end}) => {
        if (end < start) return [];
        const rows = await tx.list(collection, partitionKey(namespace, branch), {
            start: sequenceKey(start), end: sequenceKey(end)
        });
        return rows.map(row => row.value);
    }));
    return segments.flat();
}
