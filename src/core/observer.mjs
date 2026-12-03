import {discourseAnchors, dateLabel} from './anchors.mjs';
import {bumpDerivedVersion, consolidateRows} from './derived.mjs';
import {view} from './events.mjs';
import {contentHash} from './extraction.mjs';
import {partitionKey} from './lineage.mjs';
import {count, identifier, scopeOf} from './model.mjs';
import {cachedObservation} from './observer-cache.mjs';
import {progressKey, visibleProgress} from './observer-progress.mjs';

const version = 'session-observer-v1';
const system = 'Extract atomic observations from the quoted turns in their language. Write one short standalone fact per item. ' +
    'Preserve names, numbers, prices, units, preferences, decisions, changed states, and specific assistant recommendations. ' +
    'Keep relative dates exactly as spoken. Attribute claims to the speaker. Omit greetings and generic advice. ' +
    'Return JSON {"observations":[{"text":"...","refs":[1]}]}. Cite every supporting turn by its 1-based position, including antecedents.';
const schemaFor = length => ({type: 'object', additionalProperties: false, required: ['observations'], properties: {
    observations: {type: 'array', items: {type: 'object', additionalProperties: false, required: ['text', 'refs'],
        properties: {text: {type: 'string'}, refs: {type: 'array', minItems: 1,
            items: {type: 'integer', enum: Array.from({length}, (_, i) => i + 1)}}}}}
}});
// The model sees the literal through JSON decoding. Escaping "<" also makes
// tokenizer control-token spellings in quoted user data ordinary input.
const encode = value => JSON.stringify(value).replaceAll('<', '\\u003c');
const messages = turns => [{role: 'system', content: system}, {role: 'user', content: encode({turns})}];

function* pieces(text, fits) {
    while (!fits(text)) {
        let low = 1, high = text.length - 1, best = 0;
        while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            let end = mid;
            if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
            if (fits(text.slice(0, end))) { best = Math.max(best, end); low = mid + 1; }
            else high = mid - 1;
        }
        if (!best) throw new RangeError('maxInputTokens cannot fit one source character and its speaker');
        yield text.slice(0, best);
        text = text.slice(best);
    }
    yield text;
}

// Select original sentences. Concrete list items, measurements, quotations,
// identifiers and proper names outrank conversational framing.
function shortenAssistant(text, limit, tokens) {
    const size = value => tokens(encode(value));
    if (size(text) <= limit) return text;
    const seen = new Set(), candidates = [];
    for (const sentence of text.split(/\n+|(?<=[.!?。！？])\s+/u)) {
        for (const value of pieces(sentence.trim(), part => size(part) <= Math.max(12, Math.floor(limit / 2)))) {
            if (!value || seen.has(value)) continue;
            seen.add(value);
            const detail = value.replace(/^\s*\d+[.)、]\s*/u, '');
            const number = /\d|[%€¥£$￥]/u.test(detail);
            const names = [...detail.matchAll(/(?:^|\s)[A-Z][\p{L}\d-]+/gu)].length;
            const marked = /[`"“「《*]|^\s*(?:[-•]|\d+[.)、])/u.test(value);
            const decision = /\b(?:recommend|choose|selected|agreed|prefer)\b|建议|推荐|决定|選擇/u.test(value);
            candidates.push({value, at: candidates.length, score: number * 4 + Math.min(3, names) + marked * 2 + decision * 2});
        }
    }
    const keep = [];
    for (const row of candidates.toSorted((a, b) => b.score - a.score || a.at - b.at)) {
        const proposed = [...keep, row].sort((a, b) => a.at - b.at);
        if (size(proposed.map(item => item.value).join('\n')) <= limit) keep.push(row);
    }
    return keep.sort((a, b) => a.at - b.at).map(row => row.value).join('\n');
}

function planWindows(events, completed, {maxInputTokens, assistantTokens}, tokens) {
    const overhead = tokens(system) + 32, schemas = new Map();
    const fits = turns => {
        if (!schemas.has(turns.length)) schemas.set(turns.length, tokens(encode(schemaFor(turns.length))));
        return overhead + schemas.get(turns.length) + tokens(encode({turns})) <= maxInputTokens;
    };
    if (!fits([])) throw new RangeError('maxInputTokens cannot fit observer instructions and schema');
    const windows = [];
    const groups = Map.groupBy(events, event => partitionKey(event.sessionId, event.visibility));
    for (const group of groups.values()) {
        let window = [], turns = [];
        for (const event of group.sort((a, b) => a.occurredAt - b.occurredAt || a.seq - b.seq)) {
            const text = event.role === 'assistant' ? shortenAssistant(event.text, assistantTokens, tokens) : event.text;
            const turn = text => ({role: event.role, speaker: event.speaker, text});
            let offset = 0;
            for (const part of pieces(text, fragment => fits([turn(fragment)]))) {
                const key = partitionKey(event.id, offset);
                offset += part.length;
                if (completed.has(key)) continue;
                const input = turn(part);
                if (window.length && !fits([...turns, input])) { windows.push(window); window = []; turns = []; }
                window.push({event, offset: offset - part.length, input, clipped: text !== event.text});
                turns.push(input);
            }
        }
        if (window.length) windows.push(window);
    }
    return windows;
}

function parse(text, count) {
    const {observations} = JSON.parse(text);
    if (!Array.isArray(observations)) throw new TypeError('Missing observer observations');
    return observations.map(row => {
        const {text, refs} = row;
        if (!Array.isArray(refs) || !refs.length || refs.some(n => !Number.isInteger(n) || n < 1 || n > count)) {
            throw new TypeError('Observer cited an unknown or empty source');
        }
        return {text: identifier(text, 'observation text').trim(), refs: [...new Set(refs)].sort((a, b) => a - b)};
    });
}

function account(usage, result) {
    usage.calls += result?.usage?.attempts ?? 1;
    for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens']) usage[key] += result?.usage?.[key] ?? 0;
    if (!Number.isFinite(result?.usage?.inputTokens) || !Number.isFinite(result?.usage?.outputTokens)) usage.missingUsage++;
}

async function extractCached(cache, model, window, settings, usage, tokens, signal) {
    const turns = window.map(part => part.input);
    const key = await contentHash(JSON.stringify([settings.configuration, turns,
        window.map(part => part.clipped ? part.event.text : null)]));
    return cachedObservation(cache, key, usage, signal, async () => {
        const prompt = messages(turns);
        const schema = schemaFor(turns.length);
        async function attempt(maxTokens) {
            signal?.throwIfAborted();
            usage.submittedTokens += tokens(prompt[0].content) + tokens(prompt[1].content) + tokens(encode(schema));
            let result;
            try { result = await model.extract({messages: prompt, schema, maxTokens, signal}); }
            catch (error) {
                account(usage, error);
                if (error.truncated || error.empty) return;
                throw error;
            }
            account(usage, result);
            if (result?.truncated || ['length', 'max_tokens'].includes(result?.finishReason)) return;
            try { return parse(result?.text, turns.length); }
            catch (error) {
                if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
            }
        }
        const first = await attempt(settings.maxTokens);
        if (first) return first;
        usage.recoveredWindows++;
        if (window.length === 1) {
            const retry = await attempt(settings.maxTokens * 2);
            if (retry) return retry;
            // Preserve the actual speaker and input fragment if the model
            // repeatedly produces unusable JSON. Never trust invalid citations.
            usage.fallbackWindows++;
            return [{text: turns[0].speaker + ': ' + turns[0].text, refs: [1], fallback: true}];
        }
        const cut = Math.ceil(window.length / 2);
        const left = await extractCached(cache, model, window.slice(0, cut), settings, usage, tokens, signal);
        const right = await extractCached(cache, model, window.slice(cut), settings, usage, tokens, signal);
        return [...left, ...right.map(row => ({...row, refs: row.refs.map(ref => ref + cut)}))];
    });
}

async function materialize(window, rows) {
    return Promise.all(rows.map(async ({text, refs, fallback}) => {
        const sources = refs.map(ref => window[ref - 1].event);
        const sourceIds = [...new Set(sources.map(row => row.id))];
        const timeline = Math.max(...sources.map(row => row.occurredAt));
        // Resolve only phrases copied from a cited source, after cache lookup.
        const anchors = new Set(sources.flatMap(source => discourseAnchors(text, source.occurredAt)
            .filter(anchor => source.text.toLowerCase().includes(anchor.phrase.toLowerCase()))
            .map(anchor => anchor.phrase + ' = ' + dateLabel(anchor.interval))));
        const content = anchors.size ? text + ' [' + [...anchors].join(', ') + ']' : text;
        const id = 'observation:' + await contentHash(JSON.stringify([sourceIds, content, !!fallback]));
        return {id, sourceIds, content, level: 1, topic: 'Session observation', timeline, generated: true,
            observation: {sessionId: sources[0].sessionId, ...(fallback && {fallback: true})}};
    }));
}

export async function observeSessions(storage, clock, options = {}, configuredModel) {
    const model = options.observer ?? options.extractor ?? configuredModel;
    if (typeof model?.extract !== 'function') throw new TypeError('observeSessions requires an observer extractor');
    const modelKey = identifier(model.modelKey, 'observer modelKey');
    const cache = options.cache ?? model.cache ?? storage;
    const maxInputTokens = count(options.maxInputTokens ?? 3200, 'maxInputTokens');
    const assistantTokens = count(options.assistantTokens ?? 64, 'assistantTokens');
    const maxTokens = count(options.maxTokens ?? 1200, 'maxTokens');
    const concurrency = count(options.concurrency ?? 4, 'concurrency');
    if (!concurrency || concurrency > 32 || assistantTokens < 16 || maxTokens < 32) throw new RangeError('Invalid observer limits');
    const configuration = [version, identifier(options.promptVersion ?? version, 'promptVersion'), modelKey, maxTokens];
    const progressId = await contentHash(JSON.stringify([...configuration, maxInputTokens, assistantTokens]));
    const scope = scopeOf(options, clock());
    const session = options.sessionId === undefined ? undefined : identifier(options.sessionId, 'sessionId');
    const {events, completed} = await storage.transaction('readonly', async tx => {
        const state = await view(tx, scope);
        const prior = await visibleProgress(tx, scope, state, progressId);
        const completed = new Set(prior.flatMap(row => row.parts.map(([id, offset]) => partitionKey(id, offset))));
        return {events: [...state.active.values()].filter(row => (!session || row.sessionId === session) &&
            !['trajectory', 'feedback'].includes(row.metadata.memoryType)), completed};
    });
    const {countTokens} = await import('./tokenizer/count.mjs');
    const windows = planWindows(events, completed, {maxInputTokens, assistantTokens}, countTokens);
    const usage = {calls: 0, cacheHits: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, missingUsage: 0,
        submittedTokens: 0, sourceTokens: 0, retainedTokens: 0, committedWindows: 0, skippedWindows: 0,
        recoveredWindows: 0, fallbackWindows: 0};
    const ready = [];
    let cursor = 0;
    const workers = Array.from({length: Math.min(windows.length, concurrency)}, async () => {
        while (cursor < windows.length) {
            options.signal?.throwIfAborted();
            const window = windows[cursor++];
            for (const part of window) {
                usage.retainedTokens += countTokens(encode(part.input.text));
                if (!part.clipped || !part.offset) usage.sourceTokens += countTokens(encode(part.clipped ? part.event.text : part.input.text));
            }
            const rows = await extractCached(cache, model, window, {maxTokens, configuration}, usage, countTokens, options.signal);
            ready.push({window, summaries: await materialize(window, rows)});
        }
    });
    const results = await Promise.allSettled(workers);
    options.signal?.throwIfAborted();
    const now = clock(), current = scopeOf(options, now);
    const summaries = await storage.transaction('readwrite', async tx => {
        const state = await view(tx, current);
        const valid = ready.filter(({window}) => window.every(part => state.active.has(part.event.id)));
        usage.skippedWindows += ready.length - valid.length;
        usage.committedWindows = valid.length;
        const rows = new Map(valid.flatMap(({summaries}) => summaries).map(row => [row.id, row]));
        const before = await tx.get('derivedVersions', '', current.key) ?? 0;
        const saved = await consolidateRows(tx, current, state, {summaries: [...rows.values()]}, now);
        let version = await tx.get('derivedVersions', '', current.key) ?? 0;
        if (valid.length && version === before) { await bumpDerivedVersion(tx, current.key); version++; }
        for (const {window} of valid) {
            const parts = window.map(part => [part.event.id, part.offset]);
            const row = {configuration: progressId, parts, recordedAt: now, version};
            await tx.put('observerProgress', current.key, progressKey(row), row);
        }
        return saved.summaries.sort((a, b) => a.timeline - b.timeline || a.id.localeCompare(b.id));
    });
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw Object.assign(new Error('Observation window failed: ' + failure.reason.message, {cause: failure.reason}), {usage});
    return {summaries, usage};
}
