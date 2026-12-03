import {count, time} from './model.mjs';

export function dateWindow(year, month, day) {
    const first = Date.UTC(Number(year), Number(month) - 1, day === undefined ? 1 : Number(day));
    const date = new Date(first);
    if (date.getUTCMonth() !== Number(month) - 1 || (day !== undefined && date.getUTCDate() !== Number(day))) return;
    return {from: first, to: day === undefined ? Date.UTC(Number(year), Number(month), 1) - 1 : first + 86_399_999};
}

const relative = [];
for (const locale of ['zh', 'en', 'ja', 'es', 'fr']) {
    const format = new Intl.RelativeTimeFormat(locale, {numeric: 'auto'});
    for (const span of ['day', 'week', 'month', 'year']) for (const step of [-2, -1, 0]) {
        if (step === -2 && span !== 'day') continue;
        relative.push({label: format.format(step, span).toLowerCase(), span, step});
    }
}

function containsLabel(text, label) {
    const index = text.indexOf(label);
    if (index < 0) return false;
    if (!/\p{Script=Latin}/u.test(label)) return true;
    return !/\p{L}/u.test(text[index - 1] ?? '') && !/\p{L}/u.test(text[index + label.length] ?? '');
}

export function relativeWindow(reference, span, step) {
    const base = new Date(reference);
    const y = base.getUTCFullYear(), m = base.getUTCMonth(), d = base.getUTCDate();
    if (span === 'year') return {from: Date.UTC(y + step, 0, 1), to: Date.UTC(y + step + 1, 0, 1) - 1};
    if (span === 'month') return {from: Date.UTC(y, m + step, 1), to: Date.UTC(y, m + step + 1, 1) - 1};
    const day = 86_400_000;
    if (span === 'week') {
        const start = Date.UTC(y, m, d - (base.getUTCDay() + 6) % 7) + step * day * 7;
        return {from: start, to: start + day * 7 - 1};
    }
    const from = Date.UTC(y, m, d + step);
    return {from, to: from + day - 1};
}

export function temporalPlan(query, filter = {}, reference) {
    if (filter === false) return {windows: [], explicit: false, allows: () => true, weight: () => 0};
    const {sessionId, order} = filter;
    if (order !== undefined && order !== 'asc' && order !== 'desc') throw new TypeError('Invalid temporal order');
    const from = filter.from === undefined ? -Infinity : time(filter.from, 'temporal.from');
    const to = filter.to === undefined ? Infinity : time(filter.to, 'temporal.to');
    const first = filter.fromSeq === undefined ? 0 : count(filter.fromSeq, 'temporal.fromSeq');
    const last = filter.toSeq === undefined ? Infinity : count(filter.toSeq, 'temporal.toSeq');
    if (from > to || first > last) throw new RangeError('Invalid temporal bounds');
    const windows = [];
    if (filter.windows?.length) {
        for (const interval of filter.windows) {
            const from = time(interval.from, 'window.from'), to = time(interval.to, 'window.to');
            if (from > to) throw new RangeError('Invalid planned time window');
            windows.push({from, to});
        }
    } else {
        for (const m of query.normalize('NFKC').matchAll(/(\d{4})(?:[-/]|年)(\d{1,2})(?:(?:[-/]|月)(\d{1,2})日?|月)?/gu)) {
            const window = dateWindow(m[1], m[2], m[3]);
            if (window) windows.push(window);
        }
        if (Number.isFinite(reference)) {
            const text = query.toLowerCase();
            for (const {label, span, step} of relative) {
                if (containsLabel(text, label)) windows.push(relativeWindow(reference, span, step));
            }
        }
    }
    const explicit = from !== -Infinity || to !== Infinity || first !== 0 || last !== Infinity || sessionId !== undefined || order !== undefined;
    return {
        order, windows, explicit,
        allows(row) {
            return row.seq >= first && row.seq <= last && (sessionId === undefined || row.sessionId === sessionId) &&
                ((from === -Infinity && to === Infinity) || Number.isFinite(row.occurredAt) && row.occurredAt >= from && row.occurredAt <= to);
        },
        weight(row) {
            if (Number.isFinite(row.occurredAt) && windows.some(w => row.occurredAt >= w.from && row.occurredAt <= w.to)) return 1;
            return explicit ? 0.6 : 0;
        }
    };
}
