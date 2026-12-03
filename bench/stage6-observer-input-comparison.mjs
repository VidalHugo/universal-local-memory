import assert from 'node:assert/strict';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {InMemoryAdapter, MemoryEngine} from '../src/core/index.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {endTime, ingest, localObservationSchema} from './stage6-local-observe.mjs';

// Each logical window must be counted, even when its content repeats inside
// the corpus. Keep the normal transaction/lease semantics and discard only
// generated cache entries. The extractor below never issues a model request.
function uncached() {
    const storage = new InMemoryAdapter();
    return {transaction: (mode, work) => storage.transaction(mode, tx => work({...tx,
        put: (table, group, key, value) => table === 'observerCache' ? undefined : tx.put(table, group, key, value)}))};
}

async function measure(engine, settings, name) {
    let messageTokens = 0, schemaTokens = 0, windows = 0;
    const counter = {modelKey: 'offline-input-comparison/' + name, async extract({messages, schema}) {
        const turns = JSON.parse(messages[1].content).turns;
        const effectiveSchema = localObservationSchema(schema, turns.length);
        messageTokens += messages.reduce((sum, msg) => sum + countTokens(msg.content), 0);
        schemaTokens += countTokens(JSON.stringify(effectiveSchema));
        windows++;
        return {text: '{"observations":[]}'};
    }};
    const {usage} = await engine.observeSessions({...settings, principal: benchmarkPrincipal, observer: counter,
        cache: uncached(), concurrency: 1});
    assert.equal(usage.cacheHits, 0);
    assert.equal(usage.calls, windows);
    return {windows, messageTokens, schemaTokens, promptTokens: messageTokens + schemaTokens,
        sourceTokens: usage.sourceTokens, retainedTokens: usage.retainedTokens};
}

function aggregate(rows) {
    const sum = key => Object.fromEntries(Object.keys(rows[0][key]).map(metric =>
        [metric, rows.reduce((n, row) => n + row[key][metric], 0)]));
    const full = sum('full'), projected = sum('projected');
    return {full, projected, promptReductionFactor: full.promptTokens / projected.promptTokens,
        bodyReductionFactor: projected.sourceTokens / projected.retainedTokens};
}

export async function compareObserverInputs(scopes, {maxInputTokens, assistantTokens, maxTokens}) {
    const perScope = [];
    for (const scope of scopes) {
        const clock = {now: endTime(scope)};
        const engine = new MemoryEngine({clock: () => clock.now});
        await ingest(scope, engine, clock);
        const settings = {maxInputTokens, maxTokens};
        const full = await measure(engine, {...settings, assistantTokens: Number.MAX_SAFE_INTEGER}, 'full');
        const projected = await measure(engine, {...settings, assistantTokens}, 'projected');
        perScope.push({dataset: scope.name, scope: scope.id, full, projected});
    }
    return {
        metric: 'o200k_base tokens in message content plus serialized effective JSON schema, before cache. ' +
            'Both paths use engine.observeSessions with identical session, ACL, clocks and input limit. Only the assistant cap changes. ' +
            'Each path independently chunks oversized turns and builds the schema for its actual window. ' +
            'Excludes provider chat framing and output. Provider-reported tokens for the real observer are in the write ledger.',
        externalRequests: 0, ...aggregate(perScope),
        byDataset: Object.fromEntries([...Map.groupBy(perScope, row => row.dataset)].map(([name, rows]) => [name, aggregate(rows)])),
        perScope
    };
}
