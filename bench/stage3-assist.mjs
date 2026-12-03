import assert from 'node:assert/strict';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {ReflectionAssistant} from '../src/core/reflect.mjs';
import {appendAssistedNotes, needsAssistedReflection} from '../src/core/reflection-policy.mjs';
import {addUsage, emptyUsage} from './models.mjs';
import {sha256} from './files.mjs';
import {protocol} from './stage3-protocol.mjs';

export async function prepareAssisted(rows, {local, cache, mode}) {
    const total = {...emptyUsage(), eligible:0, applied:0, cacheHits:0, fallbacks:0, wallMs:0};
    const model = local.metadata.answer;
    const modelKey = JSON.stringify([model.requestedModel, model.digest, model.ollamaVersion, model.requestParams]);
    let next = 0;
    async function prepare(row) {
        const trial = row.methods['S3-B'] ?? row.methods['S3-C'];
        if (!trial || trial.qa === false) return;
        const {evidence, reflection, packing} = trial;
        if (!needsAssistedReflection(row.question,evidence,reflection,packing)) return;
        const base = trial.retrievedContext ?? row.methods['S3-A']?.context?.layered ??
            trial.context.layered.split('\nEvidence notes:\n')[0];
        assert.ok(typeof base === 'string' && trial.context.layered.startsWith(base), 'Missing exact L2 context');
        const cap = Math.min(protocol.budgetTokens, packing?.tokenCap ?? protocol.budgetTokens);
        if (!base || countTokens(base)+20 > cap) return;
        total.eligible++;
        const visible = new Set(evidence.map(e => e.sourceId));
        assert.ok(reflection.sourceIds.every(id => visible.has(id)), 'Reflection contains an invisible source');
        const scope = JSON.stringify([row.dataset, row.scopeId]);
        const usage = {...emptyUsage(), cacheHits:0};
        const assistant = new ReflectionAssistant({modelKey, extract: async ({messages, schema, maxTokens}) => {
            const request = {messages,schema,maxTokens};
            const key = sha256(JSON.stringify([modelKey,scope,request]));
            const saved = await cache.transaction('readonly', tx => tx.get('stage3-reflection',scope,key));
            if (saved) { usage.cacheHits++; return {...saved,usage:emptyUsage()}; }
            let result;
            try { result = await local.extract(request); }
            catch (error) { addUsage(usage,error.usage ?? {calls:1,failures:1}); throw error; }
            addUsage(usage,result.usage ?? {calls:1,missingInputUsage:1,missingOutputUsage:1});
            if (result.finishReason === 'length') return result;
            const parsed = JSON.parse(result.text);
            if (Array.isArray(parsed.inferences) && parsed.inferences.every(i => typeof i?.statement === 'string' &&
                i.statement.trim() && Array.isArray(i.sourceIds) && i.sourceIds.length && i.sourceIds.every(id => visible.has(id)))) {
                const record = {text:result.text,finishReason:result.finishReason};
                await cache.transaction('readwrite', tx => tx.put('stage3-reflection',scope,key,record));
            }
            return result;
        }});
        const start = performance.now();
        const assisted = await assistant.assist(row.question,{l2Evidence:evidence,historicalStates:[]},reflection,{scope,compact:true});
        assisted.policy = 'adaptive';
        const augmented = appendAssistedNotes(base, assisted.inferences, visible, countTokens, cap);
        const applied = augmented !== base;
        const text = applied ? augmented : trial.context.layered;
        const duration = performance.now()-start;
        const context = {...trial.context,layered:text,tokens:countTokens(text),bytes:Buffer.byteLength(text)};
        assert.ok(context.tokens <= cap && text.startsWith(base));
        row.methods.Assisted = {...trial, reflection:assisted, context, assistApplied:applied, assistUsage:usage,
            assistMs:duration, wallMs:(trial.wallMs ?? 0)+duration};
        addUsage(total,usage);
        total.applied += Number(applied);
        total.fallbacks += Number(assisted.mode === 'fallback');
    }
    const started = performance.now();
    const tasks = await Promise.allSettled(Array.from({length:protocol.workers},async () => {
        while (next < rows.length) await prepare(rows[next++]);
    }));
    const failed = tasks.find(task => task.status === 'rejected');
    if (failed) throw failed.reason;
    total.wallMs = performance.now()-started;
    return {...total,mode};
}
