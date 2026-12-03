import {extractionInput, extractionMessages, extractionSchema, extractionSchemaVersion, extractionWindows, joinExtractions, parseExtraction, contentHash} from './extraction.mjs';
import {InMemoryAdapter} from './storage.mjs';
import {count, identifier} from './model.mjs';

export const consolidationLevels = ['cells', 'profiles', 'graph'];
export const consolidationUsage = () => ({calls: 0, attempts: 0, failures: 0, inputTokens: 0, outputTokens: 0,
    missingInputUsage: 0, missingOutputUsage: 0, cachedInputTokens: 0, timeMs: 0, cacheHits: 0, cacheMisses: 0,
    coalesced: 0, truncated: 0, rejected: 0, committedWindows: 0, skippedWindows: 0});

function tokens(usage, result) {
    const input = result?.usage?.inputTokens, output = result?.usage?.outputTokens;
    if (Number.isFinite(input)) usage.inputTokens += input;
    else usage.missingInputUsage++;
    if (Number.isFinite(output)) usage.outputTokens += output;
    else usage.missingOutputUsage++;
    usage.cachedInputTokens += result?.usage?.cachedInputTokens ?? 0;
}

export class ConsolidationPipeline {
    #extract;
    #cache;
    #fallback = new InMemoryAdapter();
    #inFlight = new Map();
    #options;

    constructor({extract, modelKey, cache, maxCharacters = 8_000, maxTurns = 32, maxTokens = 768,
        packSessions = true, maxAssistantCharacters = null, maxUserCharacters, maxUnits} = {}) {
        if (typeof extract !== 'function') throw new TypeError('extract must be a structured completion function');
        identifier(modelKey, 'modelKey');
        if (count(maxCharacters, 'maxCharacters') < 128 || count(maxTurns, 'maxTurns') < 2 || count(maxTokens, 'maxTokens') < 64) {
            throw new RangeError('Extraction window and output limits are too small');
        }
        this.#extract = extract;
        this.#cache = cache;
        if (maxAssistantCharacters !== null && count(maxAssistantCharacters, 'maxAssistantCharacters') < 128) {
            throw new RangeError('Assistant turn limit is too small');
        }
        if (maxUserCharacters !== undefined && count(maxUserCharacters, 'maxUserCharacters') < 128) throw new RangeError('User turn limit is too small');
        if (maxUnits !== undefined && (!count(maxUnits, 'maxUnits') || maxUnits > 8)) throw new RangeError('maxUnits must be 1 through 8');
        this.#options = {modelKey, maxCharacters, maxTurns, maxTokens, packSessions, maxAssistantCharacters, maxUserCharacters, maxUnits};
        this.id = JSON.stringify([extractionSchemaVersion, this.#options]);
    }

    extractStructured(request) {
        return this.#extract(request);
    }

    plan(events, completed) {
        return extractionWindows(events, {...this.#options, completed, maxAssistantCharacters: this.#options.maxAssistantCharacters ?? Infinity});
    }

    async #completion(input, maxTokens, usage) {
        const start = performance.now();
        usage.calls++;
        usage.attempts++;
        let result;
        try {
            const {maxUnits} = this.#options;
            const schema = maxUnits ? {...extractionSchema, properties: {...extractionSchema.properties,
                units: {...extractionSchema.properties.units, maxItems: maxUnits}}} : extractionSchema;
            result = await this.#extract({messages: extractionMessages(input, maxUnits), schema, maxTokens});
        } catch (error) {
            result = error;
            usage.failures++;
            usage.attempts += Math.max(0, (error?.usage?.attempts ?? 1) - 1);
            if (error?.truncated !== true) throw error;
            return;
        } finally {
            tokens(usage, result);
            usage.timeMs += performance.now() - start;
        }
        usage.attempts += Math.max(0, (result?.usage?.attempts ?? 1) - 1);
        if (result?.truncated || ['length', 'max_tokens'].includes(result?.finishReason)) return;
        try {
            if (typeof result?.text !== 'string') throw new SyntaxError('Missing extraction response');
            return parseExtraction(result.text, input);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
    }

    async #produce(storage, key, input, usage) {
        let result = await this.#completion(input, this.#options.maxTokens, usage);
        if (!result) {
            usage.truncated++;
            const pivot = Math.ceil(input.length / 2);
            if (input.length === 1) {
                result = await this.#completion(input, this.#options.maxTokens * 2, usage);
                if (!result) throw new Error('Could not recover a single-turn extraction');
            } else {
                // Keep the previous turn as context in the right half. Local source
                // numbers stay relative to the original window when results rejoin.
                const cut = (start, end, context = false) => input.slice(start, end).map((turn, i) =>
                    ({...turn, source: i + 1, ...(context && i === 0 && {context: true})}));
                const left = await this.#cached(storage, cut(0, pivot), usage);
                const overlap = pivot > 1 ? 1 : 0;
                const right = await this.#cached(storage, cut(pivot - overlap, input.length, !!overlap), usage);
                result = joinExtractions(left.result, right.result, pivot - overlap);
            }
        }
        await storage.transaction('readwrite', async tx => {
            if (!await tx.get('extractionCache', '', key)) await tx.put('extractionCache', '', key, result);
        });
        return result;
    }

    async #cached(storage, input, usage) {
        const key = await contentHash(JSON.stringify([this.id, input]));
        if (input.every(turn => turn.context)) {
            return {key, result: {units: [], triples: [], aliases: [], observations: [], rejected: 0}};
        }
        const cached = await storage.transaction('readonly', tx => tx.get('extractionCache', '', key));
        if (cached !== undefined) {
            usage.cacheHits++;
            return {key, result: cached};
        }
        const running = this.#inFlight.get(key);
        if (running) {
            usage.coalesced++;
            return {key, result: await running};
        }
        usage.cacheMisses++;
        const pending = this.#produce(storage, key, input, usage);
        this.#inFlight.set(key, pending);
        try { return {key, result: await pending}; }
        finally { this.#inFlight.delete(key); }
    }

    async prepare(window, {storage = this.#fallback, usage = consolidationUsage()} = {}) {
        const {key, result} = await this.#cached(this.#cache ?? storage, extractionInput(window), usage);
        usage.rejected += result.rejected;
        return {key, result, window};
    }
}
