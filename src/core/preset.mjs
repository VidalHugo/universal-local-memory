import {MemoryEngine} from './engine.mjs';
import {IndexedDBAdapter} from './indexeddb.mjs';
import {InMemoryAdapter} from './storage.mjs';
import {ConsolidationPipeline} from './consolidation.mjs';
import {QueryPlanner} from './planner.mjs';
import {createOpenAIEncoder, createOpenAIExtractor} from '../adapters/openai.mjs';
import {createOllamaEncoder} from '../adapters/ollama.mjs';
import {createReranker} from '../adapters/reranker.mjs';
import {identifier} from './model.mjs';

class SotaEngine extends MemoryEngine {
    consolidateProcedures(options = {}) {
        return super.consolidateProcedures({mode: 'full', ...options});
    }

    repairStaleProcedures(options = {}) {
        return super.repairStaleProcedures({mode: 'full', ...options});
    }

    reflect(query, options = {}) {
        return super.reflect(query, {reflectionMode: 'adaptive', ...options});
    }
}

function extractor(options) {
    if (typeof options.extract === 'function') return {modelKey: identifier(options.modelKey, 'modelKey'), extract: options.extract.bind(options)};
    return createOpenAIExtractor(options);
}

function queryPlanner(options, model) {
    if (typeof options?.plan === 'function') return options;
    const provider = options?.model !== undefined || options?.extract ? extractor(options) : model;
    return new QueryPlanner({...options, ...provider});
}

function embedding(options) {
    if (options === undefined) return;
    if (options.id !== undefined) {
        if (typeof options.query !== 'function' || typeof options.passages !== 'function') {
            throw new TypeError('An encoder must implement passages and query');
        }
        return options;
    }
    if (options.provider === 'openai') return createOpenAIEncoder(options);
    if (options.provider === undefined || options.provider === 'ollama') return createOllamaEncoder(options);
    throw new TypeError('Unknown embedding provider');
}

async function sqlite(path) {
    identifier(path, 'SQLite path');
    if (!globalThis.process?.versions?.node) throw new Error('SQLite paths require Node.js');
    const {SQLiteAdapter} = await import('./sqlite.mjs');
    return new SQLiteAdapter(path);
}

async function openStorage({db, indexedDB}) {
    if (db !== undefined) return sqlite(db);
    if (indexedDB === undefined) return new InMemoryAdapter();
    const name = typeof indexedDB === 'string' ? indexedDB : indexedDB.name ?? 'universal-memory';
    const factory = typeof indexedDB.open === 'function' ? indexedDB : indexedDB.factory;
    return IndexedDBAdapter.open(identifier(name, 'IndexedDB name'), {factory});
}

export async function createMemory(options = {}) {
    const {preset = 'fast', storage: supplied, llm, observer, cacheDb, clock, planner, reflector, reranker} = options;
    if (!['sota', 'fast', 'fast-v2', 'fast-v3', 'hyper', 'hyper-v2'].includes(preset)) throw new TypeError('Unknown memory preset');
    if ([supplied, options.db, options.indexedDB].filter(value => value !== undefined).length > 1) {
        throw new TypeError('Choose one storage, db or indexedDB option');
    }
    if (options.encoder !== undefined && options.embedding !== undefined) throw new TypeError('Choose one encoder or embedding');
    if (preset === 'fast' && [llm, cacheDb, planner, reflector, reranker].some(value => value !== undefined)) {
        throw new TypeError('Model pipeline options require the sota preset');
    }
    if (['fast-v2', 'fast-v3'].includes(preset) && [llm, cacheDb, planner, reflector, observer].some(value => value !== undefined)) {
        throw new TypeError(preset + ' accepts an encoder and a reranker');
    }
    const owned = [];
    let closing;
    function close() {
        closing ??= Promise.all(owned.map(async adapter => adapter.close?.())).then(() => {});
        return closing;
    }
    try {
        const storage = supplied === undefined ? await openStorage(options) : supplied;
        if (supplied === undefined) owned.push(storage);
        if (typeof storage?.transaction !== 'function') throw new TypeError('storage must implement transaction');
        const full = preset === 'sota';
        const encoder = embedding(options.encoder ?? options.embedding ?? (full ? {} : undefined));
        const config = {storage, clock, encoder, mode: full ? 'full' : 'fast'};
        if (full || preset === 'hyper' || preset === 'hyper-v2' || observer) {
            const spec = observer ?? llm ?? {model: 'qwen2.5:7b'};
            const model = extractor(spec);
            const cache = cacheDb === undefined ? undefined : await sqlite(cacheDb);
            if (cache) owned.push(cache);
            config.observer = {...model, cache: cache ?? spec.cache};
            if (full) {
                const pipelineModel = observer && llm ? extractor(llm) : model;
                config.pipeline = new ConsolidationPipeline({...pipelineModel, cache});
                config.planner = queryPlanner(planner, pipelineModel);
                config.reflector = reflector ? extractor(reflector) : pipelineModel;
            }
        }
        if (full || reranker !== undefined) config.reranker = typeof reranker === 'function' ? reranker : createReranker(reranker);
        if (preset !== 'fast') config.recallPreset = preset;
        const engine = full ? new SotaEngine(config) : new MemoryEngine(config);
        return {storage, engine, close};
    } catch (error) {
        await close();
        throw error;
    }
}
