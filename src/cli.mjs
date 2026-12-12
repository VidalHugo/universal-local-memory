#!/usr/bin/env node
import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {parseArgs} from 'node:util';
import {createMemory} from './core/node.mjs';
import {createHttpServer} from './server/http.mjs';
import {observerEndpoint, runMcpServer} from './mcp/server.mjs';
import pkg from '../package.json' with {type: 'json'};

const help = `Usage: ulm <command> [options]

  serve         [--db <path>] [--host 127.0.0.1] [--port 8765] [--api-key <token>] [--preset <name>]
  mcp           [--db <path>]
  ingest        --text "<text>" [--session default] [--speaker user] [--id <id>]
  recall        "<query>" [--preset <name>] [--budget-tokens <n>] [--budget-bytes <n>] [--limit 10] [--json]
                [--role-aware-packing] [--session-diversity] [--adaptive-depth] [--temporal-headers]
                [--evidence-ledger] [--l1-zoom-in] [--l1-dense-ranking] [--assistant-full-reveal]
                [--bridge-expansion] [--calibrated-abstention] [--procedural-framing] [--ann]
  observe       [--session <id>] [--concurrency <n>] [--max-input-tokens <n>]
                [--structured] [--preserve-list-summary] [--json]
  consolidate   --mode observe [same options as observe]
  warm          [--branch <branch>] [--json]
  reflect       "<query>" [--json]
  timeline      [--limit 20] [--json]
  stats         [--no-persist-cache] [--json]
  branch fork   --name <branch> [--from main] [--at-seq <n>]
  branch diff   --left <branch> --right <branch>
  --help | --version

Presets for recall and serve: fast (default), fast-v2, fast-v3, sota, hyper, hyper-v2.
Use --no-<flag> to turn off a boolean preset default.
All commands accept --db <path> (default: MEMORY_DB or .cache/universal-memory.sqlite).
Memory commands accept --branch (default: MEMORY_BRANCH or main).
MEMORY_NAMESPACE and MEMORY_PRINCIPAL bind the scope. MEMORY_API_KEY sets the serve token.`;

const observeFlags = ['branch', 'as-of', 'known-at', 'session', 'concurrency', 'max-input-tokens', 'assistant-tokens',
    'max-tokens', 'structured', 'preserve-list-summary', 'json'];
const packingFlags = ['role-aware-packing', 'session-diversity', 'adaptive-depth', 'temporal-headers',
    'evidence-ledger', 'l1-zoom-in', 'l1-dense-ranking', 'assistant-full-reveal', 'bridge-expansion',
    'calibrated-abstention', 'procedural-framing', 'ann'];
const boolFlags = new Set(['json', 'observations', 'structured', 'preserve-list-summary', 'persist-cache', ...packingFlags]);
const flags = {
    serve: ['host', 'port', 'api-key', 'preset'], mcp: [], ingest: ['branch', 'session', 'speaker', 'id', 'text', 'role', 'occurred-at'],
    recall: ['branch', 'as-of', 'known-at', 'reference-time', 'budget-tokens', 'budget-bytes', 'limit', 'layers', 'preset', 'json',
        ...packingFlags, 'assistant-threshold-tokens', 'session-seats', 'max-sessions', 'l1-budget-ratio'],
    observe: observeFlags, consolidate: ['mode', ...observeFlags], reflect: ['branch', 'json'],
    timeline: ['branch', 'limit', 'json'], stats: ['branch', 'persist-cache', 'json'], warm: ['branch', 'json'],
    fork: ['name', 'from', 'at-seq'],
    diff: ['left', 'right', 'observations']
};

function integer(value, name, fallback) {
    if (value === undefined) return fallback;
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid --' + name);
    return Number(value);
}

function required(value, name) {
    if (!value?.trim()) throw new Error('Missing ' + name);
    return value;
}

function printTimeline({events, transitions}) {
    if (!events.length && !transitions.length) return console.log('No visible events.');
    for (const event of events) {
        console.log(new Date(event.occurredAt).toISOString(), '[' + event.id + ']', event.speaker, event.text);
    }
    for (const change of transitions) {
        console.log(new Date(change.at).toISOString(), change.kind, change.fromId, '->', change.toId ?? '(closed)');
    }
}

function printStats(stats) {
    const {namespace, branch, events, units, summaries} = stats;
    console.log(namespace + '/' + branch, '(' + stats.branches.length + ' branches)');
    console.log('Events', events.active, 'active /', events.total, 'total /', events.tombstones, 'tombstones');
    console.log('Sessions', stats.sessions, '| Units', units.total, JSON.stringify(units.byKind));
    console.log('Summaries', summaries.total, '(L0', summaries.L0, '/ L1', summaries.L1 + ')');
    console.log('Entities', stats.entities, '| Relations', stats.relations);
    console.log('Stale procedures', stats.staleProcedures, '| Feedback', stats.feedbackCount);
    console.log('Estimated bytes', stats.estimatedBytes);
    if (stats.pendingWindows !== undefined) console.log('Pending windows', stats.pendingWindows);
    if (stats.pendingVectors !== undefined) console.log('Pending vectors', stats.pendingVectors);
}

async function serve(engine, scope, args) {
    const http = createHttpServer(engine, {...scope, host: args.host, port: integer(args.port, 'port', 8765),
        apiKey: args['api-key'] ?? process.env.MEMORY_API_KEY});
    let stop;
    const stopped = new Promise(resolve => { stop = resolve; });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
        console.log(await http.start());
        await stopped;
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        await http.close();
    }
}

async function main(argv) {
    if (!argv.length || argv[0] === '--help' || argv[0] === '-h') return console.log(help);
    if (argv[0] === '--version') return console.log(pkg.version);
    let command = argv.shift();
    if (command === 'branch') {
        command = argv.shift();
        if (!['fork', 'diff'].includes(command)) throw new Error('Use ulm branch fork or ulm branch diff');
    } else if (!Object.hasOwn(flags, command) || ['fork', 'diff'].includes(command)) {
        throw new Error('Unknown command: ' + command);
    }
    const options = Object.fromEntries(['db', ...flags[command]].map(key => [key, {type: boolFlags.has(key) ? 'boolean' : 'string'}]));
    const {values, positionals} = parseArgs({args: argv, options, allowPositionals: true, allowNegative: true});
    const takesQuery = ['recall', 'reflect'].includes(command);
    if (positionals.length !== Number(takesQuery)) throw new Error(takesQuery ? 'Supply one quoted query' : 'Unexpected positional argument');
    if (takesQuery) required(positionals[0], 'query');
    const db = required(values.db ?? process.env.MEMORY_DB ?? '.cache/universal-memory.sqlite', '--db');
    if (command === 'mcp') return runMcpServer({db});
    if (db !== ':memory:') await mkdir(dirname(db), {recursive: true});
    const scope = {branch: values.branch ?? process.env.MEMORY_BRANCH ?? 'main',
        namespace: process.env.MEMORY_NAMESPACE ?? 'default', principal: process.env.MEMORY_PRINCIPAL ?? null};
    const preset = values.preset ?? 'fast';
    const needsObserver = command === 'observe' || command === 'consolidate' ||
        command === 'serve' && !['fast-v2', 'fast-v3'].includes(preset);
    const {engine, close} = await createMemory({db, preset, ...(needsObserver && {observer: observerEndpoint()})});
    try {
        let result;
        switch (command) {
        case 'serve': return await serve(engine, scope, values);
        case 'ingest': result = await engine.ingest({text: required(values.text, '--text'), id: values.id,
            sessionId: values.session, speaker: values.speaker, role: values.role, occurredAt: values['occurred-at']}, scope); break;
        case 'observe':
        case 'consolidate':
            result = await engine.consolidate({...scope, asOf: values['as-of'], knownAt: values['known-at'],
                mode: command === 'observe' ? 'observe' : required(values.mode, '--mode'), sessionId: values.session,
                structured: values.structured, preserveListSummary: values['preserve-list-summary'],
                concurrency: integer(values.concurrency, 'concurrency'), maxInputTokens: integer(values['max-input-tokens'], 'max-input-tokens'),
                assistantTokens: integer(values['assistant-tokens'], 'assistant-tokens'), maxTokens: integer(values['max-tokens'], 'max-tokens')});
            break;
        case 'recall': {
            const options = {...scope, asOf: values['as-of'], knownAt: values['known-at'], referenceTime: values['reference-time'],
                limit: integer(values.limit, 'limit', 10), layers: values.layers, budgetBytes: integer(values['budget-bytes'], 'budget-bytes'),
                budgetTokens: integer(values['budget-tokens'], 'budget-tokens', preset === 'fast' && !values.layers ? 2000 : undefined)};
            for (const flag of [...packingFlags, 'session-seats', 'max-sessions', 'l1-budget-ratio', 'assistant-threshold-tokens']) {
                if (values[flag] === undefined) continue;
                const key = flag.replace(/-([a-z])/gu, (_, next) => next.toUpperCase());
                options[key] = boolFlags.has(flag) ? values[flag] : flag === 'l1-budget-ratio' ? Number(values[flag]) : integer(values[flag], flag);
            }
            result = await engine.recall(positionals[0], options);
            if (!values.json) return console.log(result.contextText || 'No evidence found.');
            break;
        }
        case 'reflect':
            result = await engine.reflect(positionals[0], scope);
            if (!values.json) {
                console.log(result.shouldAbstain ? 'Insufficient evidence.' : 'Evidence for ' + positionals[0]);
                for (const row of [...result.inferences, ...result.chronology]) {
                    console.log('[' + row.sourceIds.join(', ') + ']', row.statement);
                }
                return;
            }
            break;
        case 'timeline':
            result = await engine.timeline({...scope, limit: integer(values.limit, 'limit', 20)});
            if (!values.json) return printTimeline(result);
            break;
        case 'stats':
            result = await engine.stats({...scope, persistCache: values['persist-cache']});
            if (!values.json) return printStats(result);
            break;
        case 'warm':
            result = await engine.warmIndexes(scope);
            if (!values.json) return console.log(scope.namespace + '/' + scope.branch, 'cached stats and procedure graph |',
                result.annVectors, 'passage vectors |', result.keyAnnVectors, 'key vectors');
            break;
        case 'fork': result = await engine.fork({...scope, branch: required(values.name, '--name'),
            from: values.from ?? scope.branch, atSeq: integer(values['at-seq'], 'at-seq')}); break;
        case 'diff': result = await engine.diff({...scope, left: values.left ?? scope.branch,
            right: required(values.right, '--right'), observations: values.observations}); break;
        }
        console.log(JSON.stringify(result, null, values.json ? undefined : 2));
    } finally { await close(); }
}

main(process.argv.slice(2)).catch(error => {
    console.error('ulm: ' + error.message);
    process.exitCode = 1;
});
