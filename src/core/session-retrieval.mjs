import {count} from './model.mjs';

const broadIntents = new Set(['aggregation_count', 'historical_evolution', 'multi_hop', 'temporal_order']);

export function sessionPolicy(plan, limit, options) {
    const broad = options.adaptiveDepth && broadIntents.has(plan.intent);
    const depth = broad && limit ? Math.max(limit, Math.min(40, limit * 2)) : limit;
    const seats = count(options.sessionSeats ?? 1, 'sessionSeats');
    if (seats !== 1 && seats !== 2) throw new RangeError('sessionSeats must be 1 or 2');
    const sessions = count(options.maxSessions ?? (broad ? 12 : 6), 'maxSessions');
    return {depth, width: Math.max(depth, broad ? 64 : 48), sessions, seats};
}

// Input order is already the fused or cross-encoder ranking. Round-robin only
// the reserved seats, then spend the remaining slots in original score order.
export function diversify(ranked, limit, policy, sessionOf) {
    const groups = new Map();
    for (const row of ranked) {
        const key = sessionOf(row);
        if (key == null) continue;
        if (!groups.has(key) && groups.size < policy.sessions) groups.set(key, []);
        const group = groups.get(key);
        if (group && group.length < policy.seats) group.push(row);
    }
    const selected = new Set();
    for (let seat = 0; seat < policy.seats; seat++) for (const group of groups.values()) {
        if (selected.size < limit && group[seat]) selected.add(group[seat]);
    }
    for (const row of ranked) {
        if (selected.size >= limit) break;
        selected.add(row);
    }
    return [...selected];
}
