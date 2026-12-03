import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory} from '../src/core/node.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {evaluateRetrieval} from './scoring.mjs';
import {visibleEvents} from './stage1-warm.mjs';
import {protocol} from './stage3-protocol.mjs';
import {root, fileHash} from './files.mjs';

export async function fastSources(entry) {
    const paths = ['package-lock.json',entry];
    for (const part of ['src/core','src/adapters']) {
        const modules = await readdir(join(root,part),{recursive:true});
        paths.push(...modules.filter(f => /\.(mjs|json)$/.test(f)).map(f => part+'/'+f.replaceAll('\\','/')));
    }
    paths.push(...['stage5-fast','stage1-warm','models','embeddings','data','scoring','stage3-qa','stage3-protocol',
        'fixtures/zh-cross-event'].map(f=>'bench/'+f+'.mjs'));
    const source = {};
    for (const f of paths.sort()) source[f] = await fileHash(join(root,f));
    return source;
}

// One physical SQLite file per corpus, including the cold first query for each corpus.
export async function fastScope(name, scope, models, vectors, qaIds, cacheRoot) {
    const dir = await mkdtemp(join(cacheRoot, 'index-'));
    const file = join(dir, 'memory.sqlite');
    const visible = new Map(visibleEvents(scope.events).map(e => [e.id, e]));
    let now = scope.events.length ? Math.max(...scope.events.map(e => e.occurredAt)) : scope.questions[0].questionTime;
    let queryMs = 0, pending = 0, startEmbed;
    const encoder = {id: vectors.id, passages: texts => vectors.vectors(texts, 'write'),
        async query(text) {
            if (pending++ === 0) startEmbed = performance.now();
            try { return (await vectors.vectors([models.embeddingInput(text)], 'query'))[0]; }
            finally { if (--pending === 0) queryMs += performance.now() - startEmbed; }
        }};
    const {engine,close} = await createMemory({preset:'fast', db:file, clock:() => now, encoder});
    const acl = {principal: benchmarkPrincipal};
    const rows = [];
    const before = structuredClone(vectors.usage);
    try {
        const start = performance.now();
        if (scope.stagedWrites) {
            for (const event of scope.events) {
                now = event.occurredAt;
                await engine.ingest(event, acl);
            }
        } else await engine.ingest(scope.events, acl);
        while (await engine.indexPending({...acl, batchSize: 256})) { /* Index the next batch. */ }
        const writeMs = performance.now() - start;
        for (const q of scope.questions) {
            const asOf = q.visibilityTime ?? q.questionTime;
            queryMs = 0;
            const start = performance.now();
            const pack = await engine.recall(q.text, {...acl, asOf, knownAt: q.knownAt, queryTime: q.questionTime,
                referenceTime: q.questionTime, adaptive: false, limit: protocol.k, budgetTokens: protocol.budgetTokens, countTokens});
            const wallMs = performance.now() - start;
            assert.notEqual(pack.trace.semantic, 'unavailable');
            const evidence = [...pack.l2Evidence, ...pack.historicalStates.filter(r => r.sourceId && r.text)].map(r => {
                const e = visible.get(r.sourceId);
                assert.ok(e && e.text.slice(r.start, r.end) === r.text && e.occurredAt <= asOf, 'Evidence must be verbatim and visible');
                return {...r, sessionId: e.sessionId};
            });
            const context = {layered: pack.contextText, tokens: countTokens(pack.contextText),
                bytes: Buffer.byteLength(pack.contextText), indices: evidence.map((_, i) => i),
                anchoredCount: pack.memoryUnits.filter(u => u.eventTime).length};
            assert.ok(context.tokens <= protocol.budgetTokens);
            const qa = qaIds.has(q.id), {text: question, ...fields} = q;
            rows.push({...fields, dataset: name, scopeId: scope.id, question, methods: {Fast: evaluateRetrieval(name, scope, q,
                {qa, context, evidence, retrievalMs: Math.max(0, wallMs-queryMs), wallMs}, protocol.budgetTokens)}});
        }
        await close();
        const embedding = Object.fromEntries(Object.entries(vectors.usage).map(([phase, ledger]) =>
            [phase, Object.fromEntries(Object.entries(ledger).map(([key, v]) => [key, v-before[phase][key]]))]));
        return {rows, scopeId: scope.id, dataset: name, writeMs, sqliteBytes: (await stat(file)).size, embedding};
    } finally {
        await close();
        await rm(dir, {recursive: true, force: true});
    }
}
