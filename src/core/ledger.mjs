import {anchorsIn, dateLabel, discourseAnchors, resolveAnchor} from './anchors.mjs';
import {escapeTokenMarkers} from './context-window.mjs';
import {nameKey} from './entity-graph.mjs';
import {time} from './model.mjs';
import {bytes} from './retrieval.mjs';
import {textFeatures} from './text.mjs';
import {countTokens as defaultCounter} from './tokenizer/count.mjs';

/**
 * @typedef {string|number} Timestamp
 * @typedef {{from: Timestamp, to: Timestamp}} TimeWindow
 * @typedef {{mode?: string, windows?: TimeWindow[]}} WindowPlan
 * @typedef {object} LedgerRecord
 * @property {string} [id]
 * @property {string[]} [sourceIds]
 * @property {string} [sourceId]
 * @property {string} [sessionId]
 * @property {{sessionId: string, role?: string}} [observation]
 * @property {string} [speaker]
 * @property {string} [role]
 * @property {string} [content]
 * @property {string} [text]
 * @property {string} [subject]
 * @property {string} [predicate]
 * @property {string} [objectText]
 * @property {Timestamp} [occurredAt]
 * @property {Timestamp} [timeline]
 * @property {Timestamp} [validFrom]
 * @property {TimeWindow} [eventTime]
 * @property {number} [score]
 */

const dayMs = 86_400_000;
const day = ms => Math.floor(ms / dayMs);
const unique = values => [...new Set(values)];
const citations = rows => unique(rows.flatMap(row => row.sourceIds));
const stamp = value => value == null ? null : time(value, 'ledger timestamp');
const words = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ');
const digits = '零一二三四五六七八九';
const hanNumber = '(?:[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九两])';
const wordNumber = '(?:' + words.join('|') + '|an?|half)';
const units = {年:'year', 月:'month', 个月:'month', 周:'week', 星期:'week', 日:'day', 天:'day', 小时:'hour', 分钟:'minute'};
const classifiers = '[次个本种枚株盆件项张辆人只位家条台套份把场节门堂册根支箱瓶杯袋双所座颗幅笔部卷批]';
const durationUnit = Object.keys(units).join('|');
const countQuestion = new RegExp('多少|几' + classifiers, 'u');
const durationQuestion = new RegExp('(?:多少|几)(?:' + durationUnit + ')|多久|相隔|间隔', 'u');

function number(raw) {
    const text = raw.toLowerCase().replaceAll(',', '').replace('两', '二');
    if (/^\d/u.test(text)) return Number(text);
    if (text.startsWith('half')) return 0.5;
    if (/^an?$/u.test(text)) return 1;
    if (words.includes(text)) return words.indexOf(text);
    if (!/\p{Script=Han}/u.test(text)) return NaN;
    if (text.length === 1 && digits.includes(text)) return digits.indexOf(text);
    const [tens, ones] = text.split('十');
    return (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0);
}

const lookback = new RegExp('\\b(?:last|past|previous) (?:(' + wordNumber + '|\\d+) )?(days?|weeks?|months?|years?)\\b|' +
    '(?:最近|过去|近)(\\d+|' + hanNumber + ')(?:个)?(天|日|周|星期|月|年)', 'giu');
const yearInText = /(?<=\b(?:in|during|since|from|to|between|and|until|before|after)\s+)[12]\d{3}\b(?![-/]\d)|(?<!\d)[12]\d{3}年(?!\d)/giu;

// Shift a UTC calendar date, clamping the day at month end (March 31 -> February 28/29).
function shifted(reference, amount, span) {
    const date = new Date(reference);
    if (span === 'day' || span === 'week') return (day(reference) - amount * (span === 'week' ? 7 : 1)) * dayMs;
    const year = date.getUTCFullYear(), month = date.getUTCMonth() - amount * (span === 'year' ? 12 : 1);
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(year, month, Math.min(last, date.getUTCDate()));
}

function windows(query, plan, reference) {
    const planned = plan?.windows?.map(row => ({from: stamp(row.from), to: stamp(row.to)})) ?? [];
    // The heuristic planner resolves "last month" even inside "in the last
    // month". Keep explicit bounds, but refine that exact calendar fallback.
    if (planned.length) {
        const calendar = plan.mode === 'heuristic' && planned.length === 1 && anchorsIn(query, reference ?? undefined)[0]?.interval;
        if (!calendar || calendar.from !== planned[0].from || calendar.to !== planned[0].to) return planned;
    }
    const result = [];
    const rest = query.replace(lookback, (phrase, en, unit, cn, span) => {
        // Bare "last week" is a named calendar period. "In the last week" rolls up to the question.
        if (!en && !cn && /^last /iu.test(phrase) && !/\b(?:in|over|during|within|for) the last\b/iu.test(query)) return phrase;
        const amount = number(en ?? cn ?? 'one');
        if (reference != null && amount > 0 && amount < 10_000) {
            const from = shifted(reference, amount, units[span] ?? unit.toLowerCase().replace(/s$/u, ''));
            result.push({from, to: reference});
        }
        return ' ';
    });
    if (planned.length && !result.length) return planned;
    for (const {interval} of anchorsIn(rest, reference ?? undefined)) result.push(interval);
    for (const [year] of rest.matchAll(yearInText)) result.push(resolveAnchor(year, reference));
    return [...new Map(result.map(row => [row.from + '/' + row.to, row])).values()];
}

const ordinal = new RegExp('\\b(\\d+)(?:st|nd|rd|th)\\b|第\\s*(\\d+|' + hanNumber + ')\\s*(?:个|项|条|次|位|步|种)?', 'giu');
const numberedItem = /\b(?:item|entry|line|row|option)\s+#?(\d+)\b/giu;
const ordinalsIn = text => unique([ordinal, numberedItem].flatMap(pattern =>
    Array.from(text.matchAll(pattern), match => number(match[1] ?? match[2]))));
const assistantRequest = /\b(?:you (?:previously |once )?(?:gave|recommended|suggested|listed|wrote|provided|shared|sent)|did you (?:list|give|recommend|suggest|write|provide|share|send))\b|你(?:之前|上次|曾经)?(?:给|推荐|列出|建议|提供|分享|写)/iu;

/**
 * @param {string} query
 * @param {{plan?: WindowPlan, referenceTime?: Timestamp}} [options]
 */
export function analyzeQuerySignals(query, {plan, referenceTime} = {}) {
    const text = query.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    const ordinals = ordinalsIn(text);
    return {
        needsCount: /\b(?:how many|number of|count|how often|list all)\b|一共|总共|列出所有/iu.test(text) || countQuestion.test(text),
        needsSum: /\b(?:total|how much|altogether|combined|sum|spent|saved|cost)\b|(?:总共|一共)花|合计|累计|总计|花(?:费)?了?多少/iu.test(text),
        needsDelta: /\b(?:now|currently|left|remaining|after adding|current total)\b|现在有|目前有|如今有|还有|还剩/iu.test(text),
        needsOrder: /\b(?:chronological(?:ly)?|earliest|latest|order|first|before|after)\b|先后|顺序|最早|最晚/iu.test(text),
        needsDuration: /\b(?:how long|how many (?:days|weeks|months|years|hours|minutes)|between|elapsed|apart|ago)\b/iu.test(text) || durationQuestion.test(text),
        needsAssistantRecall: !!ordinals.length || assistantRequest.test(text) ||
            /\b(?:parameters?|rotations?|recipes?|schedules?|tables?|lists?|code|snippets?)\b|参数|食谱|日程表|代码/iu.test(text),
        ordinals, timeWindows: windows(text, plan, stamp(referenceTime)),
        currencyHint: /[$€£¥￥]|钱|费用|[花省](?:了|费|去|下|多少)|[日美欧港]元|(?<!\p{Script=Han})[花元省](?!\p{Script=Han})|\b(?:money|spend|spent|cost|price|budget|save|saved|dollars?|yen|yuan|bucks?|usd|eur|jpy|gbp|cny)\b/iu.test(text),
        chinese: /\p{Script=Han}/u.test(query)
    };
}

const currency = new Map([
    ['USD', '$ usd dollar dollars buck bucks'], ['JPY', '¥ jpy yen 日元'],
    ['CNY', '￥ cny rmb yuan 元 块 块钱 人民币'], ['EUR', '€ eur euro euros'], ['GBP', '£ gbp pound pounds']
].flatMap(([code, labels]) => labels.split(' ').map(label => [label, code])));
const yearSpan = /(?<![\d/-])(?:from\s+)?([12]\d{3})(?:\s*年)?\s*(?:[-–—]|to|through|到|至)\s*([12]\d{3})(?:\s*年)?(?![\d/-])/iu;
const dateOrId = /(?:\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4}(?![-–—/]\d))?\b|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}月\d{1,2}[日号]?|\d{4}年(?:\d{1,2}月(?:\d{1,2}[日号]?)?)?|\b(?:id|ref|serial|code|number|no\.?|flight|order|zip)\s*[:#-]?\s*\d+|(?:第|#)\s*(?:\d+|[一二三四五六七八九十两]+)|\d+:\d+|\d+(?:st|nd|rd|th)\b)/iu;
const numeric = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?';
const amount = new RegExp(yearSpan.source + '|' + dateOrId.source + '|(?<![\\w#./-])' +
    '(?:(\\$|€|£|¥|￥|USD|JPY|CNY|RMB|EUR|GBP)\\s*)?(' + numeric + '(?![\\w/-])|half an?\\b|' + wordNumber + '\\b|' + hanNumber + ')', 'giu');
const suffix = new RegExp(/^\s*(?:(?:more|extra|additional|another)\s+)?(dollars?|bucks?|yen|yuan|euros?|pounds?|usd|gbp|eur|jpy|cny|rmb|years?|months?|weeks?|days?|hours?|minutes?)\b/u.source +
    '|^\\s*(块钱|块|元|人民币|日元|' + durationUnit + '|' + classifiers + ')', 'iu');
const noun = /^\s+(?:(?:more|extra|additional|another|new)\s+)?([a-z]+)\b/iu;
const nonUnits = new Set(('a an the i of for to in on at by from with as and or but then now today yesterday last next since after before ' +
    'more extra additional another fewer less left remaining total altogether so far each per timespan ago later ' +
    'is was were are had have has added gained bought acquired earned received lost sold spent gave returned removed dropped ' +
    'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december').split(' '));

function singular(word) {
    if (/^(?:movies|cookies|pies|ties)$/u.test(word)) return word.slice(0, -1);
    if (/ies$/u.test(word)) return word.slice(0, -3) + 'y';
    if (/(?:sses|ches|shes|xes|zes)$/u.test(word)) return word.slice(0, -2);
    return word.replace(/(?<![sui])s$/u, '');
}

const plus = /\b(?:add(?:ed|ing)?|gain(?:ed)?|bought|buy|purchased|acquired|earned|received|more|another|extra|increased|grew|saved)\b|新增|又买|买了|增加了?|多了|涨了|获得|收到/iu;
const minus = /\b(?:lost|sold|spent|paid|gave away|returned|removed|dropped|decreased)\b|少了|卖了|花了|减少了?|送出/iu;
const state = /\b(?:have|has|had|total|currently|now|is|was|at|up to|down to)\b|有|共|目前|现在/iu;
const governor = new RegExp([minus.source, plus.source, state.source].join('|'), 'giu');

function polarity(before, after) {
    const clause = before.split(/[.;!?，。！？；\n]/u).at(-1);
    const verb = [...clause.matchAll(governor)].at(-1)?.[0] ?? '';
    if (minus.test(verb)) return -1;
    if (plus.test(verb) || /^\s+(?:more|extra|additional)\b/iu.test(after)) return 1;
    return 0;
}

/** @typedef {{kind: 'currency'|'duration'|'count', unit: string, value: number, raw: string, delta: -1|0|1}} Quantity */

/** @param {string} text @returns {Quantity[]} */
export function extractQuantities(text) {
    const result = [];
    let end = 0;
    for (const match of text.matchAll(amount)) {
        const [token, startYear, endYear, prefix, valueText] = match;
        if (match.index < end) continue;
        if (startYear && +endYear > +startYear) {
            result.push({kind: 'duration', unit: 'year', value: endYear - startYear, raw: token, delta: 0});
        }
        if (!valueText) continue;
        const value = number(valueText), after = text.slice(match.index + token.length);
        if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) continue;
        const before = text.slice(end, match.index);
        const previous = result.at(-1);
        const joined = /^\s*(?:,|and|\p{Script=Han}*(?:和|与|以及|、))\s*$/iu.test(before);
        const delta = previous && joined ? previous.delta : polarity(before, after);
        const tail = !prefix && suffix.exec(after);
        const label = (prefix || tail?.[1] || tail?.[2] || '').toLowerCase();
        let kind = 'count', unit = label, raw = token + (tail?.[0] ?? '');
        if (currency.has(label)) {
            kind = 'currency';
            unit = currency.get(label);
        } else if (Object.hasOwn(units, label) || /^[a-z]/u.test(label)) {
            kind = 'duration';
            unit = units[label] ?? singular(label);
        } else if (!label) {
            const found = noun.exec(after), word = found?.[1].toLowerCase();
            const explicit = word && !nonUnits.has(word);
            if (!delta && !explicit || /^(?:an?|half(?: an?)?)$/iu.test(token) && (!delta || !explicit)) continue;
            if (/^[12]\d{3}$/u.test(token) && (!explicit || !word.endsWith('s'))) continue;
            if (!explicit && !/^\d/u.test(token) && !new RegExp('^' + wordNumber + '$', 'iu').test(token)) continue;
            unit = explicit ? singular(word) : 'item';
            if (explicit) raw += found[0];
        }
        result.push({kind, unit, value, raw, delta});
        end = match.index + raw.length;
    }
    return result;
}

function eventInterval(row, text, reported) {
    if (row.eventTime) return {from: stamp(row.eventTime.from), to: stamp(row.eventTime.to ?? row.eventTime.from), basis: 'eventTime'};
    const range = yearSpan.exec(text);
    if (range && +range[2] > +range[1]) {
        return {from: Date.UTC(+range[1], 0), to: Date.UTC(+range[2] + 1, 0) - 1, basis: 'source_phrase'};
    }
    const anchor = discourseAnchors(text, reported ?? undefined)[0];
    if (anchor) {
        const {phrase, interval} = anchor;
        const ago = /^(.+?) (months?|years?) ago$|^(.+?)(?:个)?(月|年)前$/iu.exec(phrase);
        if (ago) {
            const span = units[ago[4]] ?? singular(ago[2].toLowerCase());
            const from = shifted(reported, number(ago[1] ?? ago[3]), span);
            if (Number.isFinite(from)) return {from, to: from + dayMs - 1, basis: 'source_phrase'};
        }
        return {...interval, basis: 'source_phrase'};
    }
    const year = [...text.matchAll(yearInText)][0]?.[0];
    if (year) return {...resolveAnchor(year, reported), basis: 'source_phrase'};
    return {from: reported, to: reported, basis: 'report_time'};
}

const filler = new Set(('a an the i my me mine we our he she they their his her you your this that those it its these there in on at with for by from to of ' +
    'during over within through and or before after first last earliest latest chronological chronologically order which between apart ago elapsed ' +
    'do does did am is are was were have has had be been being can could would will should please tell remind about how what where when who why long ' +
    'came count many much often all list time times distinct different total sum altogether combined now current currently left remaining ' +
    'previously gave suggested recommended listed wrote provided shared sent today yesterday tomorrow past previous most recent').split(' '));
const action = new Set(['buy', 'spend', 'save', 'cost', 'money', 'price', 'budget', 'attend', 'get', 'add', 'gain', 'receive', 'earn', 'work', 'bake']);
const forms = new Map([
    ['take', 'took taken taking'], ['win', 'won winning'], ['give', 'gave given giving'],
    ['write', 'wrote written writing'], ['send', 'sent sending'],
    ['buy', 'buy buys bought purchase purchases purchased acquire acquired acquiring'], ['bake', 'baked baking bakes'],
    ['spend', 'spend spent spending paid pay'], ['save', 'saved saving'], ['get', 'got getting'],
    ['attend', 'attended attending attendance attendances'], ['gain', 'gained'], ['add', 'added adding'],
    ['receive', 'received'], ['earn', 'earned'], ['recover', 'recovery recovered'], ['jog', 'jogged jogging'],
    ['school', 'schooling education college university'], ['recommend', 'recommended recommendation recommendations']
].flatMap(([base, aliases]) => aliases.split(' ').map(alias => [alias, base])));
const root = term => forms.get(term) ?? singular(term);
const hanWords = new Intl.Segmenter('zh', {granularity: 'word'});

// An aspect particle can separate a verb from its object in a report even
// when absent in the question. Preserve characters inside lexical words.
function withoutAspect(text) {
    if (!/[了过着]/u.test(text)) return text;
    return Array.from(hanWords.segment(text), ({segment}) => /^[了过着]$/u.test(segment) ? '' : segment).join('');
}

const matchesAnchor = (keys, text, term) => keys.has(term) || /\p{Script=Han}/u.test(term) && text.includes(term);

// Keep the same word forms and Han spans when scoring a speaker's clause or a
// heading as when matching ledger items. Retrieval n-grams are not extra votes.
export function supportedAnchors(text, anchors) {
    const keys = new Set([...textFeatures(text).features.keys()].map(root));
    const content = withoutAspect(text);
    return anchors.filter(term => matchesAnchor(keys, content, term));
}

function englishContent(text, signals) {
    // These nouns and verbs also have literal uses ("where did I put ...?",
    // "which currency?"). Strip them only in the corresponding instruction.
    if (signals.ordinals.length) text = text.replace(numberedItem, ' ')
        .replace(/\b(?:entry|entries|items?|rows?|lines?|verbatim|exact(?:ly)?|wording|word for word)\b/giu, ' ');
    if (signals.needsOrder) text = text.replace(/^(?:please\s+)?(?:put|sort|arrange|place|rank|sequence)\b(?=.+\b(?:order|chronologically|sequence)\b)/iu, ' ');
    if (signals.needsSum) text = text.replace(/\b(?:(?:group(?:ed)?|split|separate(?:d)?|broken down|break down)?\s*(?:by|per|in each|for each)\s+currenc(?:y|ies)|separately)\b/giu, ' ');
    return text;
}
// A classifier only specifies the requested unit. Consume it with the question
// so it cannot match another object, a year in a date, or 天 inside 昨天.
const hanQuantity = new RegExp('(?:多少|几)(?:块钱|钱|元|' + durationUnit + '|' + classifiers + ')|多少', 'gu');
const chineseFiller = /你(?:之前|上次|曾经)?(?:给|推荐|列出|提供|分享|写)(?:过|了)?(?:我)?的?|列出所有|请问|什么时候|什么|哪里|哪儿|哪些|何时|何处|多久|一共|总共|合计|累计|总计|现在|目前|如今|还有|还剩|最早|最晚|先后|顺序|相隔|间隔|天数|昨天|上周/gu;
const repetitions = new RegExp('(?:\\d+|' + hanNumber + ')次', 'gu');
const functionWord = /^(?:[我你他她它]们?[的在是有]?|[谁有的了过在是和与及把请])$/u;

function stripHanGrammar(run) {
    // Remove function words at word boundaries. Rejoin adjacent content
    // characters even if ICU happened to split an unfamiliar name or verb.
    return Array.from(hanWords.segment(run), ({segment}) => functionWord.test(segment) ? ' ' : segment).join('');
}

function chineseContent(text, signals) {
    let clean = text.replace(hanQuantity, ' ').replace(chineseFiller, ' ');
    if (signals.ordinals.length) clean = clean.replace(/原文|原话|原句/gu, ' ');
    if (signals.needsOrder || signals.needsDuration) clean = clean.replace(repetitions, ' ').replace(/按(?:照)?(?:时间|日期)|排序|排列/gu, ' ');
    if (signals.needsSum) clean = clean.replace(/花费了?|花了|(?<=^|我|\s)花(?=\s|$)|按(?:照)?(?:币种|货币)|分开|分别/gu, ' ');
    return clean.replace(/\p{Script=Han}+/gu, stripHanGrammar);
}

function queryVocabulary(query, reference, signals) {
    let clean = query.normalize('NFKC').replace(/\bnumber of\b/giu, ' ').replace(lookback, ' ').replace(yearInText, ' ').replace(ordinal, ' ');
    for (const {phrase} of anchorsIn(clean, reference ?? undefined)) clean = clean.replace(phrase, ' ');
    clean = englishContent(clean, signals).replace(/\b(?:days?|weeks?|months?|years?|hours?|minutes?)\b/giu, ' ');
    if (signals.chinese) clean = chineseContent(clean, signals);
    const features = textFeatures(clean), terms = new Set();
    for (const [term, [, boost]] of features.features) {
        if (boost < 1 || filler.has(term) || term.includes(' ') || /\p{Script=Han}/u.test(term)) continue;
        terms.add(root(term));
    }
    for (const [run] of clean.matchAll(/\p{Script=Han}+/gu)) terms.add(run);
    const phrases = [...features.phrases].filter(([phrase, boost]) => boost > 1 && !filler.has(phrase));
    return {terms: [...terms], phrases};
}

// Prefer a numbered line to an inline reference. Use the same positions for
// L2 clipping, checking an adjacent pair and rendering the ledger excerpt.
export function targetPositions(text) {
    const list = /(?:^|\n|[:：])[ \t]*(?:[-*•][ \t]*)?(?:\*\*)?(?:#\s*(\d+)\b|(\d+)[.)）、:：](?!\d)|(?:parameter|item|step|entry|option|row|line)\s*#?(\d+)\b)(?=[ \t]*[^\s.。])/giu;
    const label = /\b(?:parameter|item|step|entry|option|row|line)\s*#?(\d+)\b(?=\s+(?:is|was|means)\b|\s*[:=])|#\s*(\d+)\b(?=\s*\S)/giu;
    const positions = new Map();
    for (const pattern of [list, ordinal, label]) for (const m of text.matchAll(pattern)) {
        const value = number(m[1] ?? m[2] ?? m[3]);
        if (positions.has(value)) continue;
        if (pattern !== list && /(?:\b(?:no|not|without|missing)\s+(?:an?\s+|the\s+)?|没有|缺少|不存在)$/iu.test(text.slice(Math.max(0, m.index - 24), m.index))) continue;
        positions.set(value, m.index + m[0].length - m[0].trimStart().length);
    }
    return positions;
}

const validId = id => typeof id === 'string' && !!id.trim() && !id.includes('\0');
const compareId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const chronological = (a, b) => (a.effectiveFrom ?? Infinity) - (b.effectiveFrom ?? Infinity) || compareId(a, b);
const strongest = (a, b) => b.relevance - a.relevance || chronological(a, b);

const unasserted = /\b(?:did not|didn['’]t|never|won['’]t|will|might|would|planning to|plan to|want to|hope to|if I)\b|没有|没(?:买|花|去|参加|做)|打算|计划|准备要/iu;
const expense = /\b(?:spend|spending|spent|cost|pay|paid|expenses?)\b|花(?=[了费去\d$¥￥]|多少)/iu;
const saving = /\bsav(?:e|ed|ings)\b|省(?=[了下去\d$¥￥]|多少)/iu;
const otherMoney = /\b(?:earn(?:ed)?|income|received|budget(?:ed)?|salary|refund(?:ed)?|sold)\b|收入|赚了|预算|退款/iu;
const splitClaims = /(?<=[.!?])\s+|(?<=[。！？；])|，(?=(?:我)?(?:花|省|赚|收入|卖|预算|退款))|;\s*|(?:,\s*|\s+(?:and|but)\s+)(?=(?:I\s+)?(?:paid|spent|saved|earned|received|sold|budgeted)\b)/iu;

const classified = q => q.kind === 'count' && /\p{Script=Han}/u.test(q.unit);

// Parse the original clause first to preserve the governing verb. Two nouns
// joined by 和 may share both a verb and a classifier, but not a balance.
function topicQuantities(text, signals, topic) {
    const quantities = extractQuantities(text);
    if (!signals.needsDelta || !signals.chinese || quantities.length < 2) return quantities;
    let offset = 0;
    const objects = quantities.map(q => {
        offset = text.indexOf(q.raw, offset) + q.raw.length;
        return classified(q) && /^\s*(\p{Script=Han}+?)(?=以及|[和与]|[^\p{Script=Han}]|$)/u.exec(text.slice(offset))?.[1];
    });
    const matches = objects.map(noun => noun && topic.some(term => noun.includes(term)));
    return matches.some(Boolean) ? quantities.filter((_, i) => !objects[i] || matches[i]) : quantities;
}

// A Chinese classifier can occur without its noun, just as an English
// counter can be omitted. Neither a prefixed nor a trailing noun is implicit.
function bareDelta(text, quantities = extractQuantities(text)) {
    if (quantities.some(q => q.unit === 'item' && q.delta)) return true;
    const [q] = quantities;
    return quantities.length === 1 && classified(q) && q.delta &&
        /^[我又了\s\p{P}]*$/u.test(text.replace(q.raw, '').replace(governor, ''));
}

function focusClaims(text, query, signals, topic) {
    if (!signals.ordinals.length && /\b(?:when|where|why|how) did\b|哪[里儿天]|何时|什么时候/iu.test(query) &&
        !unasserted.test(query) && unasserted.test(text)) {
        text = text.split(splitClaims).filter(part => !unasserted.test(part)).join(' ');
    }
    if (!(signals.needsCount || signals.needsSum || signals.needsDelta) || signals.ordinals.length) return text;
    const money = signals.currencyHint && signals.needsSum;
    const parts = text.split(splitClaims).filter(part => {
        if (/[?？]$/u.test(part) || !unasserted.test(query) && unasserted.test(part)) return false;
        if (!money) return true;
        if (saving.test(query)) return saving.test(part);
        return !expense.test(query) || expense.test(part) || !(otherMoney.test(part) || saving.test(part));
    });
    if (parts.length < 2 || !topic.length || signals.needsDelta && !signals.chinese ||
        signals.needsDuration && !signals.needsSum) return parts.join(' ');
    let grounded = false;
    const focused = parts.filter(part => {
        if (signals.needsDelta && grounded && bareDelta(part)) return true;
        grounded = supportedAnchors(part, topic).length === topic.length;
        return grounded;
    });
    return (focused.length ? focused : parts).join(' ');
}

// Hyper observations have already passed the caller's scope gate. Their sources
// need not all have been zoomed into L2. Never substitute a summary ID for a citation.
function candidate(row, raw, reference, signals, topic, query) {
    const ids = raw && row.sourceId != null ? [row.sourceId] : row.sourceIds;
    if (!Array.isArray(ids) || !ids.length || !ids.every(validId)) return;
    let text = (row.text ?? row.content ?? [row.subject, row.predicate, row.objectText].filter(Boolean).join(' ')).trim();
    if (!text || /^[^.!?。！？]*[?？]$/u.test(text)) return;
    text = focusClaims(text, query, signals, topic);
    if (!text) return;
    const sourceIds = unique(ids), role = row.role ?? row.observation?.role ?? row.speaker ?? null;
    const reported = stamp(row.occurredAt ?? row.timeline ?? row.validFrom);
    const {from, to, basis} = eventInterval(row, text, reported);
    const inTimeWindow = !signals.timeWindows.length || from != null && signals.timeWindows.some(w => from <= w.to && w.from <= to);
    const item = {id: row.id ?? sourceIds[0], sessionId: row.sessionId ?? row.observation?.sessionId ?? null,
        speaker: row.speaker ?? role, role, text, effectiveFrom: from, effectiveTo: to, basis,
        effectiveLabel: from == null ? null : dateLabel({from, to}),
        daysFromRef: reference == null || from == null || day(from) !== day(to) ? null : day(reference) - day(from),
        inTimeWindow, relevance: 0, quantities: topicQuantities(text, signals, topic), sourceIds};
    const {features, phrases} = textFeatures(text);
    const terms = new Set([...features.keys()].map(root));
    if (item.speaker && /\b(?:I|my|we|our)\b|我/iu.test(text)) {
        for (const term of textFeatures(item.speaker).features.keys()) terms.add(root(term));
    }
    if (item.quantities.some(q => q.kind === 'currency')) terms.add('money');
    if (terms.has('get') || terms.has('receive')) terms.add('buy');
    if (/\bwent to\b/iu.test(text)) terms.add('attend');
    const score = Number.isFinite(row.score) ? Math.max(0, Math.min(1, row.score)) : 0;
    return {item, raw, score, terms, phrases, content: withoutAspect(text), targets: targetPositions(text)};
}

function rankCandidates(rows, vocabulary, signals, query) {
    const {terms, phrases} = vocabulary;
    const matches = (row, term) => matchesAnchor(row.terms, row.content, term);
    const weights = terms.map(term => {
        const df = rows.filter(row => matches(row, term)).length;
        const boost = action.has(term) ? 0.4 : /\d/u.test(term) ? 1.5 : 1;
        return [term, boost * Math.log1p((rows.length + 1) / (df + 1))];
    });
    const mass = weights.reduce((sum, [, weight]) => sum + weight, 0);
    const topic = terms.filter(term => !action.has(term));
    const assistant = assistantRequest.test(query) || signals.needsAssistantRecall && /\b(?:parameter|recipe|rotation|snippet|schedule)|参数|建议/iu.test(query);
    const userSources = assistant && new Set(rows.filter(row => row.raw && row.item.role === 'user').flatMap(row => row.item.sourceIds));
    const relevant = [];
    for (const row of rows) {
        const {item, targets} = row;
        if (assistant && (item.role === 'user' || item.sourceIds.some(id => userSources.has(id)))) continue;
        if (!signals.needsAssistantRecall && item.role === 'assistant' && /\b(?:I|my)\b|我/iu.test(query)) continue;
        const ordinalHit = signals.ordinals.some(n => targets.has(n));
        // A list header and the requested entry may be in different L2
        // excerpts. Only borrow topic support from that same turn.
        const context = ordinalHit && row.raw ? rows.filter(other => other.raw &&
            other.item.sourceIds[0] === item.sourceIds[0]) : [row];
        row.hits = terms.filter(term => context.some(other => matches(other, term)));
        const lexical = weights.reduce((sum, [term, weight]) => sum + (row.hits.includes(term) ? weight : 0), 0) / (mass || 1);
        const phrase = phrases.some(([value]) => row.phrases.has(value));
        const money = signals.currencyHint && item.quantities.some(q => q.kind === 'currency');
        const numeric = (signals.needsSum || signals.needsDuration) && item.quantities.some(q => q.kind === 'duration');
        const typed = money || numeric && !signals.currencyHint || signals.needsAssistantRecall && item.role === 'assistant';
        if (signals.currencyHint && signals.needsSum && !money) continue;
        const bare = signals.needsDelta && bareDelta(item.text, item.quantities);
        const topical = topic.length ? topic.some(term => row.hits.includes(term)) : row.hits.length || typed;
        if (!topical && !bare) {
            if (signals.needsDelta && !signals.ordinals.length && item.quantities.some(classified)) {
                row.competingCounter = true;
                relevant.push(row);
            }
            continue;
        }
        item.relevance = lexical + 0.18 * Number(phrase) + 0.25 * Number(ordinalHit) + 0.1 * row.score +
            0.12 * Number(typed) + 0.12 * Number(assistant && item.role === 'assistant');
        row.elliptical = !topical;
        relevant.push(row);
    }
    // Prefer specific matches for aggregation. A shared verb ("spent") or
    // a single modifier ("hiking") must not admit a different purchase.
    if (signals.needsOrder || signals.needsDuration && !signals.needsSum || signals.needsDelta || !(signals.needsCount || signals.needsSum)) return relevant;
    const complete = relevant.filter(row => topic.every(term => row.hits.includes(term)));
    const focused = complete.length ? complete : relevant;
    const predicate = terms.find(term => ['buy', 'attend', 'bake'].includes(term));
    if (!predicate) return focused;
    const events = focused.filter(row => row.hits.includes(predicate));
    return events.length ? events : focused;
}

function similar(left, right) {
    if (nameKey(left.item.text) === nameKey(right.item.text)) return true;
    const signature = row => row.item.quantities.map(q => [q.kind, q.unit, q.value, q.delta]);
    if (JSON.stringify(signature(left)) !== JSON.stringify(signature(right))) return false;
    const content = row => new Set([...row.terms].filter(term => !filler.has(term)));
    const a = content(left), b = content(right);
    const overlap = [...a].filter(term => b.has(term)).length;
    return overlap >= 2 && overlap / Math.max(a.size, b.size) >= 0.85;
}

function distinctRows(rows) {
    // Prefer an actual turn to a summary spanning several turns. A summary
    // referencing A and B must not collapse two independently visible payments.
    const bySource = new Map(), groups = new Map(), result = [];
    rows.sort((a,b) => Number(b.raw) - Number(a.raw) || a.item.sourceIds.length - b.item.sourceIds.length ||
        strongest(a.item, b.item));
    for (const row of rows) {
        const {item} = row;
        const overlap = item.sourceIds.filter(id => bySource.has(id));
        if (overlap.length === item.sourceIds.length || overlap.some(id => {
            const prior = bySource.get(id);
            return prior.single || similar(row, prior.row);
        })) continue;
        // Echoes add citations below. They must not turn a single-source
        // update into a shared antecedent eligible for a second L1 update.
        const origin = {row, single: item.sourceIds.length === 1};
        for (const id of item.sourceIds) bySource.set(id, origin);
        const key = JSON.stringify([item.sessionId, item.effectiveLabel]);
        if (!groups.has(key)) groups.set(key, []);
        const group = groups.get(key);
        const same = item.sessionId && item.effectiveLabel && group.find(other =>
            (!item.speaker || !other.item.speaker || item.speaker === other.item.speaker) && similar(row, other));
        if (same) same.item.sourceIds.push(...item.sourceIds);
        else { group.push(row); result.push(row); }
    }
    return result.sort((a,b) => chronological(a.item, b.item));
}

// "Gained 150" can update a single known metric. A bare number cannot
// disambiguate multiple counters or introduce a baseline on its own.
function bindUpdates(rows) {
    const known = new Map();
    return rows.filter(({item, elliptical, competingCounter}) => {
        // A different named object with the same classifier ends the
        // antecedent for a later "sold two" until the target is named again.
        if (competingCounter) {
            for (const q of item.quantities.filter(classified)) known.delete(q.unit);
            return false;
        }
        let bound = false;
        for (const q of item.quantities) {
            if (q.kind !== 'count' || item.effectiveFrom == null) continue;
            if (q.unit !== 'item' && !elliptical) known.set(q.unit, item);
            else if (known.size === 1) {
                const [[unit, previous]] = known;
                if (q.unit !== 'item' && q.unit !== unit) continue;
                if (previous.speaker && item.speaker && previous.speaker !== item.speaker) continue;
                q.unit = unit;
                bound = true;
            }
        }
        return !elliptical || bound;
    });
}

function alignmentFor(terms, rows, signals, query, reference) {
    const matchedTerms = terms.filter(term => rows.some(row => row.hits.includes(term)));
    const salient = terms.filter(term => !action.has(term) || ['attend','buy','bake'].includes(term));
    const missingSalientTerms = salient.filter(term => !matchedTerms.includes(term));
    // A hit for the number in a different list cannot borrow this list's
    // subject. rankCandidates already joins excerpts of one and the same turn.
    const ordinalTargetFound = signals.ordinals.every(n => {
        // "between A and the nth B" qualifies B alone. The other event
        // still has to be present somewhere in the visible chronology.
        const facets = (signals.needsOrder || signals.needsDuration) && !assistantRequest.test(query) &&
            query.split(/\b(?:and|or|versus)\b|[,，、和与]/iu).filter(part => ordinalsIn(part).includes(n));
        const local = facets?.length ? queryVocabulary(facets.join(' '), reference, signals).terms : terms;
        return !missingSalientTerms.length && rows.some(row =>
            row.targets.has(n) && local.every(term => row.hits.includes(term)));
    });
    const coverageRatio = terms.length ? matchedTerms.length / terms.length : Number(!!rows.length);
    const reasons = [];
    if (!rows.length) reasons.push('no_matching_evidence');
    if (!ordinalTargetFound) reasons.push('missing_ordinal');
    if (missingSalientTerms.length) reasons.push('missing_salient_terms');
    if (coverageRatio < 0.5) reasons.push('low_term_coverage');
    const separate = !signals.needsOrder && !signals.needsDuration && salient.length > 1 &&
        !rows.some(row => salient.every(term => row.hits.includes(term)));
    if (separate && coverageRatio === 1) reasons.push('terms_in_separate_items');
    const high = !rows.length || !ordinalTargetFound || missingSalientTerms.length > 0;
    return {queryTerms: terms, matchedTerms, missingSalientTerms, coverageRatio, ordinalTargetFound,
        nearMissRisk: high ? 'high' : separate || coverageRatio < 1 ? 'medium' : 'low', reasons};
}

function tally(items) {
    const bySession = [...Map.groupBy(items, item => item.sessionId)].map(([sessionId, rows]) => ({
        sessionId, dateLabel: rows[0].effectiveLabel, daysFromRef: rows[0].daysFromRef,
        inTimeWindow: rows.some(row => row.inTimeWindow), items: rows, sourceIds: citations(rows)
    }));
    return {totalDistinctSessions: bySession.length, inWindowDistinctSessions: bySession.filter(row => row.inTimeWindow).length,
        totalDistinctItems: items.length, inWindowDistinctItems: items.filter(row => row.inTimeWindow).length, bySession};
}

// Amounts are parsed decimal literals. Add at the precision of the operands
// so a pair of prices like 0.10 and 0.20 cannot render as 0.30000000000000004.
function add(left, right) {
    const scale = n => String(n).split('.')[1]?.length ?? 0;
    const factor = 10 ** Math.max(scale(left), scale(right));
    return (Math.round(left * factor) + Math.round(right * factor)) / factor;
}

// A receipt may list its own total. Keep the individual amounts when
// that total can be reconciled exactly within the same turn and currency.
function repeatedTotal(item, q, offset) {
    if (q.kind !== 'currency' || item.quantities.length < 2) return false;
    const prefix = item.text.slice(0, offset);
    if (!/(?:\b(?:total|altogether|combined)(?: was| is| of)?|合计|总计|一共|共花了|=)\s*[:：]?\s*$/iu.test(prefix)) return false;
    const other = item.quantities.filter(other => other !== q && other.kind === q.kind && other.unit === q.unit);
    return other.length && other.reduce((sum, entry) => add(sum, entry.value), 0) === q.value;
}

function aggregate(items) {
    const entries = [];
    for (const item of items) {
        let offset = 0;
        for (const q of item.quantities) {
            const start = item.text.indexOf(q.raw, offset);
            offset = start + q.raw.length;
            if (q.kind === 'duration' && /^(?: ago\b|前)/iu.test(item.text.slice(offset))) continue;
            if (repeatedTotal(item, q, start)) continue;
            entries.push({...q, dateLabel: item.effectiveLabel, sessionId: item.sessionId, text: item.text,
                inTimeWindow: item.inTimeWindow, sourceIds: item.sourceIds});
        }
    }
    const sums = [], stateTrajectories = [];
    for (const group of Map.groupBy(entries, q => q.kind + '/' + q.unit).values()) {
        const {kind, unit} = group[0];
        const sum = rows => rows.reduce((total, row) => add(total, row.value), 0);
        sums.push({kind, unit, total: sum(group), inWindowTotal: sum(group.filter(q => q.inTimeWindow)),
            count: group.length, items: group, sourceIds: citations(group)});
        const steps = [];
        let latestAbsolute, runningTotal;
        for (const q of group) {
            if (q.dateLabel == null || !steps.length && q.delta) continue;
            if (!q.delta) latestAbsolute = runningTotal = q.value;
            else runningTotal = add(runningTotal, q.delta * q.value);
            steps.push({...q, runningTotal});
        }
        if (steps.length > 1) stateTrajectories.push({kind, unit, baseline: steps[0].value,
            latestAbsolute, runningTotal, steps, sourceIds: citations(steps)});
    }
    return {sums, stateTrajectories};
}

const brief = text => {
    const chars = [...text.replace(/\s+/gu, ' ')];
    return chars.length <= 96 ? chars.join('') : chars.slice(0, 95).join('') + '…';
};

function chronologyFor(items) {
    const top = items.filter(item => item.effectiveFrom != null).sort(strongest).slice(0, 12).sort(chronological);
    const ordered = top.map(row => ({dateLabel: row.effectiveLabel, daysFromRef: row.daysFromRef, sessionId: row.sessionId,
        summary: brief(row.text), basis: row.basis, sourceIds: row.sourceIds}));
    const pairs = [];
    for (const [i, a] of top.entries()) for (const b of top.slice(i + 1)) {
        const interval = {fromLabel: a.effectiveLabel, toLabel: b.effectiveLabel,
            minDays: Math.max(0, day(b.effectiveFrom) - day(a.effectiveTo)),
            maxDays: Math.max(day(b.effectiveTo) - day(a.effectiveFrom), day(a.effectiveTo) - day(b.effectiveFrom)),
            fromSummary: brief(a.text), toSummary: brief(b.text), sourceIds: citations([a, b])};
        pairs.push({interval, relevance: a.relevance + b.relevance});
    }
    return {ordered, pairwiseIntervals: pairs.sort((a,b) => b.relevance - a.relevance).slice(0, 8).map(row => row.interval)};
}

/**
 * Build only from visible, scoped records. No clock, storage or model calls.
 * @param {{query: string, plan?: WindowPlan, referenceTime?: Timestamp, observations?: LedgerRecord[],
 *   l2Evidence?: LedgerRecord[], relations?: LedgerRecord[], historicalStates?: LedgerRecord[]}} input
 */
export function buildEvidenceLedger({query, plan, referenceTime, observations = [], l2Evidence = [], relations = [], historicalStates = []}) {
    const reference = stamp(referenceTime), signals = analyzeQuerySignals(query, {plan, referenceTime});
    const vocabulary = queryVocabulary(query, reference, signals);
    const topic = vocabulary.terms.filter(term => !action.has(term));
    const collect = (row, raw) => candidate(row, raw, reference, signals, topic, query);
    const rows = [...l2Evidence.map(row => collect(row, true)), ...[...observations, ...relations].map(row => collect(row, false)),
        ...historicalStates.map(row => collect(row, !!row.sourceId))].filter(Boolean);
    const ranked = rankCandidates(rows, vocabulary, signals, query);
    const matched = bindUpdates(distinctRows(ranked));
    const matchedItems = matched.map(row => row.item);
    return {signals, matchedItems, sessionTally: tally(matchedItems), numericAggregations: aggregate(matchedItems),
        // Disjoint ordinal windows may share a citation. Deduplication for
        // arithmetic must not discard a second visible requested line.
        chronology: chronologyFor(matchedItems),
        alignment: alignmentFor(vocabulary.terms, signals.ordinals.length ? ranked : matched, signals, query, reference),
        sourceIds: citations(matchedItems)};
}

const cite = row => '[' + row.sourceIds.join(',') + ']';
const formatNumber = new Intl.NumberFormat('en-US', {maximumFractionDigits: 16});
const dayOffset = (days, zh) => days == null ? '' : ', ' + (zh ? '距提问 ' + days + '天' : 'Δ' + days + 'd');
const rangeText = (a, b) => a === b ? String(a) : a + '–' + b;

function arithmeticLines(ledger, zh, offer) {
    const {signals, numericAggregations: {sums, stateTrajectories}} = ledger;
    const relevant = row => !signals.currencyHint || row.kind === 'currency';
    if (signals.needsDelta) for (const row of stateTrajectories.filter(relevant)) {
        const steps = row.steps.slice(row.steps.findLastIndex(step => !step.delta));
        const expression = steps.map(step => (step.delta < 0 ? ' − ' : step.delta > 0 ? ' + ' : '') +
            formatNumber.format(step.value) + ' ' + cite(step)).join('');
        offer('trajectory', row.unit + (zh ? ' 变化 ' : ' trajectory ') + expression + ' = ' +
            formatNumber.format(row.runningTotal), citations(steps));
    }
    if (!signals.needsSum) return;
    for (const row of sums.filter(relevant)) {
        if (signals.needsDelta && stateTrajectories.some(t => t.kind === row.kind && t.unit === row.unit)) continue;
        const window = signals.timeWindows.length > 0;
        const items = row.items.filter(q => !window || q.inTimeWindow);
        if (!items.length) continue;
        const label = window ? (zh ? '窗口内合计' : 'in-window sum') : (zh ? '合计' : 'sum');
        const total = row.unit + ' ' + label + ' = ' + (window ? row.inWindowTotal : row.total) +
            ' (' + items.length + (zh ? ' 项)' : items.length === 1 ? ' item)' : ' items)');
        const amount = q => q.kind === 'duration' && yearSpan.test(q.raw) ? q.value + ' (' + q.raw + ')' : q.raw;
        const expression = items.map(q => amount(q) + ' ' + cite(q)).join(' + ');
        const ids = citations(items);
        if (!offer('sum', total + '  ' + expression, ids)) offer('sum', total + ' [' + ids.join(',') + ']', ids);
    }
}

function chronologyLines({ordered, pairwiseIntervals}, zh, offer) {
    for (const row of ordered) {
        const basis = row.basis === 'report_time' ? (zh ? ' 发言时间' : ' reported') : '';
        const label = row.dateLabel + dayOffset(row.daysFromRef, zh) + basis;
        offer('chronology', (zh ? '时间线 ' : 'Time ') + label + ' ' + cite(row) + ' ' + row.summary, row.sourceIds);
    }
    for (const pair of pairwiseIntervals) {
        const span = rangeText(pair.minDays, pair.maxDays);
        offer('intervals', pair.fromLabel + ' → ' + pair.toLabel + ' = ' + span + (zh ? ' 天 ' : ' calendar days ') + cite(pair), pair.sourceIds);
    }
}

function countLines(ledger, zh, offer) {
    const {sessionTally: t, signals, sourceIds} = ledger, window = signals.timeWindows.length > 0;
    const counts = (sessions, items) => zh ? sessions + ' 个不同会话 / ' + items + ' 条记录' : sessions + ' distinct sessions / ' + items + ' items';
    const total = counts(t.totalDistinctSessions, t.totalDistinctItems);
    const inside = window ? (zh ? '，窗口内 ' : ', in-window ') + counts(t.inWindowDistinctSessions, t.inWindowDistinctItems) : '';
    offer('count', total + inside + ' [' + sourceIds.join(',') + ']', sourceIds);
    for (const session of t.bySession) for (const row of session.items) {
        const label = (row.effectiveLabel ?? '?') + dayOffset(row.daysFromRef, zh);
        const mark = !window ? '' : row.inTimeWindow ? (zh ? '内 ' : 'in ') : (zh ? '外 ' : 'out ');
        const header = mark + '[' + label + ', ' + (row.sessionId ?? '?') + ', ' + row.sourceIds.join(',') + '] ';
        offer('count', header + brief(row.text), row.sourceIds);
    }
}

/**
 * Charge whole escaped lines, including the heading and citations, to both limits.
 * @param {ReturnType<typeof buildEvidenceLedger>} ledger
 * @param {{maxTokens?: number, maxBytes?: number, countTokens?: (text: string) => number, chinese?: boolean}} [options]
 */
export function renderLedger(ledger, {maxTokens = 450, maxBytes = Infinity, countTokens = defaultCounter, chinese = ledger.signals.chinese} = {}) {
    const result = {text: '', sourceIds: [], tokens: 0, bytes: 0, sectionsIncluded: []};
    const {signals, alignment, matchedItems} = ledger, zh = chinese;
    if (!matchedItems.length) return result;
    const heading = zh ? '第 0 层 — 已核验证据账本' : 'Layer 0 — Verified Evidence Ledger';
    const used = new Set(), sections = new Set();
    function offer(section, line, ids) {
        const text = (result.text || heading) + '\n' + escapeTokenMarkers(line.replace(/[\r\n]+/gu, ' '));
        const size = bytes(text);
        if (size > maxBytes) return false;
        const tokens = countTokens(text);
        if (tokens > maxTokens) return false;
        Object.assign(result, {text, tokens, bytes: size});
        ids.forEach(id => used.add(id));
        sections.add(section);
        return true;
    }
    if (alignment.nearMissRisk === 'high') {
        const missing = [...alignment.missingSalientTerms];
        if (!alignment.ordinalTargetFound) missing.push(...signals.ordinals.map(n => '#' + n));
        offer('caution', (zh ? '注意，缺少直接证据 ' : 'Caution, missing direct evidence for ') +
            missing.join(', ') + ' ' + cite(ledger), ledger.sourceIds);
    }
    if (signals.needsAssistantRecall) for (const row of matchedItems.filter(row => row.role === 'assistant').sort(strongest)) {
        const targets = targetPositions(row.text);
        const positions = signals.ordinals.length ? signals.ordinals.map(n => targets.get(n)).filter(Number.isFinite) : [0];
        for (const pos of positions) {
            const excerpt = pos > 48 ? '…' + row.text.slice(pos).trimStart() : row.text;
            offer('assistant', (zh ? '助手 ' : 'Assistant ') + cite(row) + ' ' + brief(excerpt), row.sourceIds);
        }
    }
    if (signals.needsDelta || signals.needsSum) arithmeticLines(ledger, zh, offer);
    if (signals.needsOrder || signals.needsDuration) chronologyLines(ledger.chronology, zh, offer);
    if (signals.needsCount) countLines(ledger, zh, offer);
    return {...result, sourceIds: [...used], sectionsIncluded: [...sections]};
}
