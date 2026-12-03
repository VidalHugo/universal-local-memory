#!/usr/bin/env node
import {mkdir} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import manifest from '../../package.json' with {type: 'json'};
import {ConsolidationPipeline, createOpenAIExtractor, MemoryEngine, SQLiteAdapter} from '../core/node.mjs';
import {createReranker} from '../adapters/reranker.mjs';
import {QueryPlanner} from '../core/planner.mjs';
import {createActions, isObject, matches, tools} from '../server/operations.mjs';

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
// Earlier clients consume the original seven-tool page. MCP clients follow nextCursor.
const secondPage = 'dWxtLXRvb2xzLXYy';

export function observerEndpoint(env = process.env) {
    return {model: env.MEMORY_OBSERVER_MODEL || env.MEMORY_CONSOLIDATION_MODEL || 'qwen2.5:7b',
        endpoint: env.MEMORY_OBSERVER_URL || env.MEMORY_CONSOLIDATION_URL || undefined,
        apiKey: env.MEMORY_OBSERVER_KEY || (!env.MEMORY_OBSERVER_URL && env.MEMORY_CONSOLIDATION_KEY) || undefined,
        revision: env.MEMORY_OBSERVER_REVISION || env.MEMORY_CONSOLIDATION_REVISION || undefined};
}

export function createMcpHandler(engine, options = {}) {
    const action = createActions(engine, options);
    let protocol, ready = false;
    return async message => {
        const {id, method, params} = message ?? {};
        const reply = result => ({jsonrpc: '2.0', id, result});
        const error = (code, errorMessage, errorId = id ?? null) =>
            ({jsonrpc: '2.0', id: errorId, error: {code, message: errorMessage}});
        const invalidId = id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id);
        if (!isObject(message) || message.jsonrpc !== '2.0' || typeof method !== 'string' || invalidId) {
            return error(-32600, 'Invalid Request', null);
        }
        if (id === undefined) {
            if (protocol && method === 'notifications/initialized') ready = true;
            return;
        }
        if (params !== undefined && !isObject(params)) return error(-32602, 'Invalid params');
        if (method === 'ping') return reply({});
        if (method === 'initialize') {
            if (protocol || typeof params?.protocolVersion !== 'string' || !isObject(params.capabilities) ||
                typeof params.clientInfo?.name !== 'string' || typeof params.clientInfo?.version !== 'string') {
                return error(-32602, 'Invalid initialization');
            }
            protocol = protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0];
            return reply({protocolVersion: protocol, capabilities: {tools: {listChanged: false}},
                serverInfo: {name: manifest.name, version: manifest.version}});
        }
        if (!ready) return error(-32002, 'Server is not initialized');
        if (method === 'tools/list') {
            if (params?.cursor === undefined) return reply({tools: tools.slice(0, 7), nextCursor: secondPage});
            if (params.cursor === secondPage) return reply({tools: tools.slice(7)});
            return error(-32602, 'Invalid cursor');
        }
        if (method !== 'tools/call') return error(-32601, 'Method not found');
        const definition = tools.find(tool => tool.name === params?.name);
        const args = params?.arguments === undefined ? {} : params.arguments;
        if (!definition || !matches(args, definition.inputSchema)) return error(-32602, 'Invalid tool name or arguments');
        try {
            const result = await action[definition.name](args);
            return reply({content: [{type: 'text', text: JSON.stringify(result)}],
                ...(protocol >= '2025-06-18' ? {structuredContent: result} : {})});
        } catch (failure) {
            return reply({isError: true, content: [{type: 'text', text: String(failure.message ?? failure)}]});
        }
    };
}

export async function runMcpServer({db = process.env.MEMORY_DB} = {}) {
    const {MEMORY_NAMESPACE, MEMORY_PRINCIPAL, MEMORY_BRANCH, MEMORY_CONSOLIDATION_MODEL,
        MEMORY_CONSOLIDATION_URL, MEMORY_CONSOLIDATION_KEY, MEMORY_CONSOLIDATION_REVISION} = process.env;
    const file = db === ':memory:' ? db : resolve(db || '.cache/universal-memory.sqlite');
    if (file !== ':memory:') await mkdir(dirname(file), {recursive: true});
    const pipeline = MEMORY_CONSOLIDATION_MODEL ? new ConsolidationPipeline(createOpenAIExtractor({
        endpoint: MEMORY_CONSOLIDATION_URL, model: MEMORY_CONSOLIDATION_MODEL, apiKey: MEMORY_CONSOLIDATION_KEY,
        revision: MEMORY_CONSOLIDATION_REVISION})) : undefined;
    const reranker = process.env.MEMORY_RERANK_URL ? createReranker({endpoint: process.env.MEMORY_RERANK_URL,
        model: process.env.MEMORY_RERANK_MODEL, apiKey: process.env.MEMORY_RERANK_KEY}) : undefined;
    const planner = process.env.MEMORY_PLANNER_MODEL ? new QueryPlanner(createOpenAIExtractor({model: process.env.MEMORY_PLANNER_MODEL,
        endpoint: process.env.MEMORY_PLANNER_URL, apiKey: process.env.MEMORY_PLANNER_KEY})) : undefined;
    const reflector = process.env.MEMORY_REFLECT_MODEL ? createOpenAIExtractor({model: process.env.MEMORY_REFLECT_MODEL,
        endpoint: process.env.MEMORY_REFLECT_URL, apiKey: process.env.MEMORY_REFLECT_KEY, revision: process.env.MEMORY_REFLECT_REVISION}) : undefined;
    const storage = new SQLiteAdapter(file);
    const observer = createOpenAIExtractor(observerEndpoint());
    const handle = createMcpHandler(new MemoryEngine({storage, pipeline, reranker, planner, reflector, observer}), {
        namespace: MEMORY_NAMESPACE, principal: MEMORY_PRINCIPAL, branch: MEMORY_BRANCH
    });
    const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
    const stop = () => lines.close();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
        for await (const line of lines) {
            let result;
            try { result = JSON.parse(line); }
            catch {
                process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}}) + '\n');
                continue;
            }
            const response = await handle(result);
            if (response) process.stdout.write(JSON.stringify(response) + '\n');
        }
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        lines.close();
        await storage.close();
    }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
    runMcpServer().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
