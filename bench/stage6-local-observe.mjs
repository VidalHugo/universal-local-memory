import {join} from 'node:path';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory, SQLiteAdapter} from '../src/core/node.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {fileHash, root, sha256, writeJson} from './files.mjs';
import {read} from './stage3-protocol.mjs';
import {directory} from './stage6-local-runtime.mjs';

export const observeConfig = {assistantTokens:64,maxInputTokens:1400,maxTokens:1024,concurrency:2};
export const localSchemaLimits = {observations:12,refs:4,characters:180};
export function localObservationSchema(baseSchema,turnCount) {
    const schema = structuredClone(baseSchema);
    const items = schema.properties.observations;
    items.maxItems = Math.min(localSchemaLimits.observations,2*turnCount);
    items.items.properties.text.maxLength = localSchemaLimits.characters;
    const refs = items.items.properties.refs;
    refs.minItems = 1;
    refs.maxItems = Math.min(localSchemaLimits.refs,turnCount);
    refs.items.enum = Array.from({length:turnCount},(_,index)=>index+1);
    return schema;
}
export const endTime = scope => Math.max(...scope.events.map(e=>e.occurredAt));
export async function ingest(scope, engine, clock) {
    if (scope.stagedWrites) {
        for (const event of scope.events) {
            clock.now = event.occurredAt;
            await engine.ingest(event,{principal:benchmarkPrincipal});
        }
    } else await engine.ingest(scope.events,{principal:benchmarkPrincipal});
}

export async function observeScopes(scopes, models, parallelCorpora=1) {
    const cache = new SQLiteAdapter(join(directory,'observer.sqlite'));
    const observerCode = await fileHash(join(root,'src/core/observer.mjs'));
    const receipts = new Map();
    const modelKey = 'ollama/' + models.metadata.answer.digest + '/schema-' + JSON.stringify(localSchemaLimits);
    let completed = 0;
    const extract = async request => {
        const turns = JSON.parse(request.messages[1].content).turns;
        const schema = localObservationSchema(request.schema,turns.length);
        const response = await models.extract({...request,schema});
        console.error('Observer window',++completed,'turns',turns.length,'tokens',response.usage.inputTokens,response.usage.outputTokens);
        return response;
    };
    try {
        let next=0, failure;
        async function build(scope) {
            models.signal?.throwIfAborted();
            const key = sha256(JSON.stringify([modelKey,observeConfig,observerCode,scope.events,scope.stagedWrites ?? false]));
            const file = join(directory, 'observed-'+key+'.json');
            let record = await read(file).catch(error=>{if(error.code!=='ENOENT') throw error;});
            const receiptReused = Boolean(record);
            if (!record) {
                const clock = {now:endTime(scope)};
                const {engine,close} = await createMemory({preset:'hyper',db:':memory:',clock:()=>clock.now,
                    observer:{modelKey,extract,cache}});
                try {
                    const beforeIngest=performance.now();
                    await ingest(scope,engine,clock);
                    const initialIngestMs=performance.now()-beforeIngest;
                    const started=performance.now();
                    const result = await engine.observeSessions({...observeConfig,principal:benchmarkPrincipal,countTokens,signal:models.signal});
                    record={scope:scope.id,modelKey,observerCode,observeConfig,initialIngestMs,ms:performance.now()-started,usage:result.usage,
                        observations:result.summaries.length,snapshot:await engine.exportSnapshot({principal:benchmarkPrincipal,full:true})};
                    await writeJson(file,record);
                } finally { await close(); }
            }
            receipts.set(scope.id,{file,ms:record.ms,initialIngestMs:record.initialIngestMs??null,
                receiptReused,usage:record.usage,observations:record.observations});
            console.error('Observer corpus',scope.id,record.observations);
        }
        await Promise.all(Array.from({length:parallelCorpora},async()=>{
            while(!failure && next<scopes.length) {
                try{await build(scopes[next++]);}catch(e){failure??=e;}
            }
        }));
        if(failure)throw failure;
    } finally { await cache.close(); }
    return receipts;
}
