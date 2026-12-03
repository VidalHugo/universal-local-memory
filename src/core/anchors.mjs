import {dateWindow, relativeWindow, temporalPlan} from './temporal.mjs';

const dayMs = 86_400_000;
const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const small = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const tens = 'zero ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const chinese = '零一二三四五六七八九';
const spans = {天: 'day', 日: 'day', 周: 'week', 週: 'week', 星期: 'week', 月: 'month', 年: 'year'};
const compoundNumber = `(?:${tens.slice(2).join('|')})(?:[- ](?:${small.slice(1, 10).join('|')}))?`;
const englishNumber = `(?:\\d+|${compoundNumber}|${small.join('|')}|an?)`;
const duration = new RegExp(`\\b(?:in ${englishNumber} (?:days?|weeks?|months?|years?)|${englishNumber} (?:days?|weeks?|months?|years?) (?:ago|later|from now))\\b`, 'giu');
const months = 'january february march april may june july august september october november december'.split(' ');
const monthPattern = months.map(month => month.length === 3 ? month : month.slice(0, 3) + '(?:' + month.slice(3) + ')?').join('|');
const namedMonth = new RegExp(`^(?:(last|this|next) )?(${monthPattern})\\.?(?: (\\d{1,2})(?:st|nd|rd|th)?)?(?:,? (\\d{4}))?$`, 'u');
const dayAndYear = '\\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?';
const namedMonthsInText = new RegExp(`\\b(?:(?:last|next|this) (?:${monthPattern})(?:\\.? (?:${dayAndYear}))?|(?:${monthPattern})\\.? (?:\\d{4}|${dayAndYear}))\\b`, 'giu');

function number(text) {
    if (/^\d+$/u.test(text)) return +text;
    if (text === 'a' || text === 'an') return 1;
    if (text === '两' || text === '兩') return 2;
    if (text.length === 1 && chinese.includes(text)) return chinese.indexOf(text);
    if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(text)) {
        const [first, last] = text.split('十');
        return (first ? chinese.indexOf(first) : 1) * 10 + (last ? chinese.indexOf(last) : 0);
    }
    const [first, second] = text.split(/[- ]/u);
    if (!second && small.includes(first)) return small.indexOf(first);
    const group = tens.indexOf(first), unit = second ? small.indexOf(second) : 0;
    return group >= 2 && unit >= 0 && unit <= 9 ? group * 10 + unit : NaN;
}

function weekday(reference, day, direction) {
    const base = new Date(reference), weekDay = base.getUTCDay();
    const days = direction === 'last' ? -((weekDay - day + 6) % 7 + 1) :
        (day + 6) % 7 - (weekDay + 6) % 7 + (direction === 'next' ? 7 : 0);
    return relativeWindow(reference, 'day', days);
}

export function resolveAnchor(phrase, reference) {
    const text = phrase.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
    const stamp = new Date(reference).getTime();
    const absolute = /^(\d{4})(?:[-/]|年)(\d{1,2})(?:(?:[-/]|月)(\d{1,2})[日号號]?|月)?$/u.exec(text);
    if (absolute) return dateWindow(absolute[1], absolute[2], absolute[3]);
    if (/^\d{4}年?$/u.test(text)) {
        const year = +text.slice(0, 4);
        if (year >= 1000) return {from: Date.UTC(year, 0, 1), to: Date.UTC(year + 1, 0, 1) - 1};
    }
    const monthName = namedMonth.exec(text);
    if (monthName && (monthName[1] || monthName[3] || monthName[4])) {
        const [, direction, name, day, year] = monthName;
        const month = months.findIndex(label => label.startsWith(name)) + 1, base = new Date(stamp);
        const offset = direction === 'last' && month >= base.getUTCMonth() + 1 ? -1 :
            direction === 'next' && month <= base.getUTCMonth() + 1 ? 1 : 0;
        if (year || Number.isFinite(stamp)) return dateWindow(year ?? base.getUTCFullYear() + offset, month, day);
    }
    if (!Number.isFinite(stamp)) return;
    reference = stamp;
    if (/^(?:last night|昨晚|昨夜|昨天晚上)$/u.test(text)) return relativeWindow(reference, 'day', -1);
    const namedDay = /^(last|this|next) (\w+)$/u.exec(text);
    if (namedDay && weekdays.includes(namedDay[2])) return weekday(reference, weekdays.indexOf(namedDay[2]), namedDay[1]);
    const cnDay = /^([上本这這下])(?:周|週|星期)([一二三四五六日天])$/u.exec(text);
    if (cnDay) {
        const week = relativeWindow(reference, 'week', cnDay[1] === '上' ? -1 : cnDay[1] === '下' ? 1 : 0);
        const from = week.from + (cnDay[2] === '天' ? 6 : '一二三四五六日'.indexOf(cnDay[2])) * dayMs;
        return {from, to: from + dayMs - 1};
    }
    const en = /^(?:in )?(\d+|[a-z]+(?:[- ][a-z]+)?) (days?|weeks?|months?|years?)(?: (ago|later|from now))?$/u.exec(text);
    if (en && (en[3] || text.startsWith('in '))) {
        const step = number(en[1]) * (en[3] === 'ago' ? -1 : 1);
        if (Number.isFinite(step) && Math.abs(step) < 10_000) return relativeWindow(reference, en[2].replace(/s$/u, ''), step);
    }
    const cn = /^(\d+|[零一二三四五六七八九十两兩]{1,3})(?:个|個)?(天|日|周|週|星期|月|年)(前|后|後)$/u.exec(text);
    if (cn) {
        const step = number(cn[1]) * (cn[3] === '前' ? -1 : 1);
        if (Number.isFinite(step) && Math.abs(step) < 10_000) return relativeWindow(reference, spans[cn[2]], step);
    }
    const next = /^(?:next (day|week|month|year)|(tomorrow|明天|后天|後天|下周|下週|下个月|下個月|明年))$/u.exec(text);
    if (next) {
        const nextSpan = next[1] ?? {tomorrow: 'day', 明天: 'day', 后天: 'day', 後天: 'day', 下周: 'week', 下週: 'week',
            下个月: 'month', 下個月: 'month', 明年: 'year'}[next[2]];
        return relativeWindow(reference, nextSpan, /^(?:后天|後天)$/u.test(text) ? 2 : 1);
    }
    const relative = temporalPlan(text, {}, reference).windows;
    if (relative.length === 1) return relative[0];
    const monthDay = /^(\d{1,2})月(\d{1,2})[日号號]$/u.exec(text);
    if (monthDay) return dateWindow(new Date(reference).getUTCFullYear(), monthDay[1], monthDay[2]);
}

export function dateLabel({from, to}) {
    const start = new Date(from).toISOString().slice(0, 10), end = new Date(to).toISOString().slice(0, 10);
    return start === end ? start : start + '–' + end;
}

export function relativeDateHeader(occurredAt, referenceTime) {
    const date = new Date(occurredAt).toISOString().slice(0, 10);
    const ref = new Date(referenceTime).toISOString().slice(0, 10);
    const days = Math.floor(referenceTime / dayMs) - Math.floor(occurredAt / dayMs);
    return '[' + date + ' | ' + Math.abs(days) + 'd ' + (days < 0 ? 'after' : 'before') + ' ref ' + ref + ']';
}

export function anchorsIn(text, reference) {
    const patterns = [
        /\b(?:today|yesterday|tomorrow|last night|(?:last|this|next) (?:week|month|year|sunday|monday|tuesday|wednesday|thursday|friday|saturday))\b/giu,
        duration, namedMonthsInText,
        /(?:\d+|[零一二三四五六七八九十两兩]{1,3})(?:个|個)?(?:天|日|周|週|星期|月|年)(?:前|后|後)|(?:昨晚|昨夜|昨天晚上|前天|昨天|今天|明天|后天|後天|上个月|上個月|下个月|下個月|去年|今年|明年|(?:上|本|这|這|下)(?:周|週|星期)[一二三四五六日天]?)/gu,
        /(?<!\d)\d{4}(?:[-/]|年)\d{1,2}(?:(?:[-/]|月)\d{1,2}[日号號]?|月)?|\d{1,2}月\d{1,2}[日号號]/gu
    ];
    const matches = patterns.flatMap(pattern => [...text.matchAll(pattern)])
        .sort((a, b) => a.index - b.index || b[0].length - a[0].length);
    let end = -1;
    return matches.flatMap(({0: phrase, index}) => {
        if (index < end) return [];
        end = index + phrase.length;
        const interval = resolveAnchor(phrase, reference);
        return interval ? [{phrase, interval, index}] : [];
    });
}

// Retrieval treats "two weeks ago" as a broad search window. An annotation
// next to someone's exact words can additionally pin a counted week to the
// day fourteen days back; "last week" continues to denote the entire week.
export function discourseAnchors(text, reference) {
    return anchorsIn(text, reference).map(anchor => {
        const phrase = anchor.phrase.toLowerCase();
        const en = /^(?:in )?(.+?) weeks?(?: (ago|later|from now))?$/u.exec(phrase);
        const zh = /^(.+?)(?:个|個)?(?:周|週|星期)(前|后|後)$/u.exec(phrase);
        const match = en ?? zh;
        if (!match) return anchor;
        const weeks = number(match[1]);
        if (!Number.isFinite(weeks)) return anchor;
        const days = weeks * 7 * (match[2] === 'ago' || match[2] === '前' ? -1 : 1);
        return {...anchor, interval: relativeWindow(reference, 'day', days)};
    });
}
