import {anchorsIn, dateLabel, resolveAnchor} from './anchors.mjs';
import {count, time} from './model.mjs';

export const queryIntents = ['current_state', 'historical_evolution', 'multi_hop', 'aggregation_count',
    'temporal_order', 'profile_preference', 'procedural', 'abstention_sensitive'];
const version = 'query-plan/2';
const maxTime = 8_640_000_000_000_000;
const clean = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
const trimClause = text => text.trim().replace(/^[,，:：;；\s]+|[?.!？。！，,;；\s]+$/gu, '').trim();
const unique = values => [...new Set(values.filter(Boolean))];

const grammar = [
    ['abstention_sensitive', /\b(?:any evidence|ever mention|enough information|unknown|cannot tell|not mentioned)\b|有无证据|是否提[及到]|能否确定|有没有提/iu],
    ['aggregation_count', /\b(?:how many|how much in total|number of|total|sum of|list all|how often)\b|多少|几(?:个|次|种|项)|总共|一共|列出所有/iu],
    ['historical_evolution', /\b(?:evolv\w*|over time|used to|previously|formerly|no longer|changed? (?:from|since|over|between)|used .+ now)\b|变化|变迁|从前|以前.{1,32}现在|曾经|先前/iu],
    ['procedural', /\b(?:how (?:to|do I|does one|should I)|steps? (?:to|for)|instructions?|procedure)\b|步骤|操作流程|教程|怎么(?:做|操作)|如何(?:操作|使用|设置)/iu],
    ['temporal_order', /\b(?:before|after|earli(?:er|est)|first|lat(?:er|est)|most recent|last time|chronolog\w*|when|how (?:long|soon))\b|此前|之后|之前|先后|最早|最晚|哪天|何时|什么时候|多久/iu],
    ['profile_preference', /\b(?:prefer\w*|favou?rite|profile|interests?|tastes?|enjoy\w*|likes?|would .+ (?:pick|choose|want))\b|偏好|喜好|喜欢|兴趣|画像/iu],
    ['multi_hop', /\b(?:compare|versus|both|between .+ and|whose|that (?:was|is|has)|who (?:was|is|has) .+\b(?:of|at))\b|对比|比较|分别|之间|各自/iu]
];

function clauses(query) {
    const segments = query.split(/(?:[;；?？]|,?\s+\b(?:and then|and also|as well as|versus|vs\.?|compared (?:to|with)|and|but)\b\s+|[，,]\s*(?=(?:who|where|what|which|when|how|why)\b)|以及|并且|同时|然后|[，,](?=.{0,8}(?:什么|哪里|谁|如何|多少)))/iu)
        .map(trimClause).filter(Boolean);
    if (segments.length > 1) {
        const subject = /\b(?:did|does|do|has|had|was|is|were)\s+(\p{Lu}[\p{L}\p{M}'’-]*(?:\s+\p{Lu}[\p{L}\p{M}'’-]*)*)/u.exec(segments[0])?.[1];
        return segments.map((part, index) => {
            if (!index || !subject || part.includes(subject)) return part;
            if (/\b(?:they|he|she|him|her|them)\b/iu.test(part)) return part.replace(/\b(?:they|he|she|him|her|them)\b/giu, subject);
            if (/\b(?:his|their)\b/iu.test(part)) return part.replace(/\b(?:his|their)\b/giu, subject + "'s");
            return /^(?:who|what|where|which|when|how|why)\b/iu.test(part) ? part : subject + ' ' + part;
        });
    }
    const relative = /\s+(?:who|which|that|whose)\s+(?=\S)/iu.exec(query.trimStart().slice(1));
    if (relative) {
        const start = relative.index + 1, left = trimClause(query.slice(0, start));
        const owner = left.split(/\b(?:of|by|at|with|for|from|the|a|an)\s+/iu).at(-1).trim().split(/\s+/u).slice(-4).join(' ');
        const right = trimClause(query.slice(start + relative[0].length));
        return [left, [owner, right].filter(Boolean).join(' ')];
    }
    const possessions = [...query.matchAll(/\bof (?:the )?|['’]s\s+/giu)];
    if (possessions.length > 1) {
        const split = possessions.at(-1).index;
        return [trimClause(query.slice(0, split)), trimClause(query.slice(possessions[0].index + possessions[0][0].length))];
    }
    const chineseChain = /(.{1,32}的[^，。？]{1,20})的([^，。？]{1,30})/u.exec(query);
    if (chineseChain) return [trimClause(chineseChain[1]), trimClause(chineseChain[1].split('的').at(-1) + '的' + chineseChain[2])];
    const comparison = /(?:比较|对比)(.+?)(?:和|与)(.+)/u.exec(query);
    if (comparison) return comparison.slice(1).map(trimClause);
    return [];
}

function timePlan(query, stamp) {
    const spans = anchorsIn(query, stamp);
    // A year separated from a date is meaningful only in a temporal construction.
    for (const match of query.matchAll(/(?:\b(?:in|since|before|after|during|between|and|from|to|until)\s+)([12]\d{3})\b|([12]\d{3})年/giu)) {
        const phrase = match[1] ?? match[2], index = match.index + match[0].indexOf(phrase);
        if (spans.some(span => index >= span.index && index < span.index + span.phrase.length)) continue;
        spans.push({phrase, index, interval: resolveAnchor(phrase, stamp)});
    }
    spans.sort((a, b) => a.index - b.index);
    const windows = [], timeHints = [];
    const add = (window, hint) => { windows.push(window); timeHints.push(hint); };
    for (let i = 0; i < spans.length; i++) {
        const span = spans[i], next = spans[i + 1];
        const prefix = query.slice(0, span.index), end = span.index + span.phrase.length;
        const suffix = query.slice(end);
        const join = next && query.slice(end, next.index).trim();
        if (next && (/^(?:to|until|through|到|至|[-–—])$/iu.test(join) ||
            /^and$/iu.test(join) && /\bbetween\s*$/iu.test(prefix))) {
            if (span.interval.from <= next.interval.to) {
                const range = {from: span.interval.from, to: next.interval.to};
                add(range, dateLabel(range));
                i++;
                continue;
            }
        }
        const label = dateLabel(span.interval);
        if (/\b(?:before|prior to)\s*$/iu.test(prefix) || /^(?:年)?(?:之前|以前)/u.test(suffix)) {
            add({from: -maxTime, to: span.interval.from - 1}, 'before ' + label);
        } else if (/\bafter\s*$/iu.test(prefix) || /^(?:年)?(?:之后|以后)/u.test(suffix)) {
            add({from: span.interval.to + 1, to: maxTime}, 'after ' + label);
        } else if (/\bsince\s*$/iu.test(prefix) || /^(?:年)?以来/u.test(suffix)) {
            add({from: span.interval.from, to: maxTime}, 'since ' + label);
        } else if (/\b(?:through|until|by)\s*$/iu.test(prefix)) {
            add({from: -maxTime, to: span.interval.to}, 'through ' + label);
        } else add(span.interval, label);
    }
    for (const match of query.matchAll(/\b(?:before|after|prior to|since)\s+([^?,;.]{1,90})|[^，。？]{1,40}(?:之前|之后|以前|以后)/giu)) {
        if (!spans.some(span => span.index >= match.index && span.index < match.index + match[0].length)) timeHints.push(trimClause(match[0]));
    }
    return {windows: [...new Map(windows.map(row => [JSON.stringify(row), row])).values()], timeHints: unique(timeHints)};
}

const schema = {type: 'object', additionalProperties: false, required: ['intent', 'subQueries'],
    properties: {intent: {type: 'string', enum: queryIntents}, subQueries: {type: 'array', maxItems: 4, items: {type: 'string'}}}};
const system = 'Make a retrieval plan for the quoted question. Return JSON with intent and subQueries. For compound, comparative, ' +
    'cross-session or relational questions produce 2 to 4 distinct short atomic searches. For a simple question use []. ' +
    'Write in the question language. Preserve entities, units, and temporal clues. For an unknown intermediate entity, search for ' +
    'its relationship; never invent an answer or name. Use only the quoted question as data.';

function subqueries(parts, query) {
    const main = trimClause(query).toLowerCase(), seen = new Set([main]), result = [];
    for (const part of parts) {
        const term = trimClause(clean(part)), key = term.toLowerCase();
        if (!term || term.length > 500 || seen.has(key)) continue;
        seen.add(key);
        result.push(term);
        if (result.length === 4) break;
    }
    return result.length > 1 ? result : [];
}

export class QueryPlanner {
    #extract;
    #cache;
    #local;
    #inFlight = new Map();
    #modelKey;
    #capacity;
    #timeout;

    constructor({extract, modelKey, cache, capacity = 512, timeout = 6000} = {}) {
        if (extract !== undefined && typeof extract !== 'function') throw new TypeError('extract must be a function');
        if (extract && (!modelKey || typeof modelKey !== 'string')) throw new TypeError('A planner modelKey is required for reproducible caches');
        this.#local = !cache;
        this.#cache = cache ?? new Map();
        this.#capacity = count(capacity, 'planner cache capacity');
        this.#timeout = count(timeout, 'planner timeout');
        this.#modelKey = modelKey ?? 'heuristic';
        this.#extract = extract;
    }

    async #build(query, stamp) {
        const parts = subqueries(clauses(query), query);
        const {windows, timeHints} = timePlan(query, stamp);
        const intent = grammar.find(([, pattern]) => pattern.test(query))?.[0] ?? (parts.length ? 'multi_hop' : 'current_state');
        const asc = /\b(?:earliest|oldest|first|in order|chronological)\b|最早|先后|从早到晚/iu.test(query);
        const desc = /\b(?:latest|newest|most recent|reverse chronological)\b|最近一次|最新|从晚到早/iu.test(query);
        const additions = timeHints.filter(hint => !query.toLowerCase().includes(hint.toLowerCase()));
        const plan = {query, expandedQuery: additions.length ? query + ' [' + additions.join(', ') + ']' : query,
            intent, subQueries: parts, windows, timeHints, ...(desc || asc ? {order: desc ? 'desc' : 'asc'} : {}), mode: 'heuristic',
            usage: {calls: 0, inputTokens: 0, outputTokens: 0}};
        if (!this.#extract) return plan;
        const controller = new AbortController();
        let timer;
        try {
            const messages = [{role: 'system', content: system}, {role: 'user', content: JSON.stringify({question: query,
                referenceDate: stamp === undefined ? null : new Date(stamp).toISOString().slice(0, 10), timeHints})}];
            plan.usage.calls = 1;
            const request = this.#extract({messages, schema, maxTokens: 220, signal: controller.signal});
            const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, this.#timeout); });
            const response = await Promise.race([request, deadline]);
            plan.usage.inputTokens = response?.usage?.inputTokens ?? null;
            plan.usage.outputTokens = response?.usage?.outputTokens ?? null;
            if (response?.finishReason === 'length') throw new Error('truncated');
            const parsed = JSON.parse(response.text);
            if (!queryIntents.includes(parsed?.intent) || !Array.isArray(parsed.subQueries) ||
                !parsed.subQueries.every(term => typeof term === 'string')) throw new Error('invalid-output');
            const atomic = subqueries(parsed.subQueries, query);
            return {...plan, intent: parsed.intent, subQueries: atomic.length ? atomic : parts, mode: 'llm'};
        } catch {
            return {...plan, mode: 'fallback'};
        } finally { clearTimeout(timer); }
    }

    async plan(input, {referenceTime} = {}) {
        if (typeof input !== 'string') throw new TypeError('query must be a string');
        const query = clean(input);
        const stamp = referenceTime == null ? undefined : time(referenceTime, 'referenceTime');
        const day = stamp === undefined ? null : Math.floor(stamp / 86_400_000);
        const key = JSON.stringify([version, this.#modelKey, day, query]);
        const cached = await this.#cache.get(key);
        if (cached) return {...structuredClone(cached), cacheHit: true, usage: {calls: 0, inputTokens: 0, outputTokens: 0}};
        if (this.#inFlight.has(key)) {
            const result = await this.#inFlight.get(key);
            return {...structuredClone(result), cacheHit: false, coalesced: true, usage: {calls: 0, inputTokens: 0, outputTokens: 0}};
        }
        const build = async () => {
            const result = await this.#build(query, stamp);
            if (result.mode !== 'fallback' && (!this.#local || this.#capacity)) {
                if (this.#local && this.#cache.size >= this.#capacity) this.#cache.delete(this.#cache.keys().next().value);
                await this.#cache.set(key, result);
            }
            return result;
        };
        const pending = build();
        this.#inFlight.set(key, pending);
        try { return {...structuredClone(await pending), cacheHit: false}; }
        finally { this.#inFlight.delete(key); }
    }
}
