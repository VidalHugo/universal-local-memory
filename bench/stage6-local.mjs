import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory, createReranker, SQLiteAdapter} from '../src/core/node.mjs';
import {startReranker, health, rerankUrl} from './cuda-reranker.mjs';
import {benchmarkPrincipal} from './data.mjs';
import {openEmbeddings} from './embeddings.mjs';
import {fileHash, root, sha256, writeJson} from './files.mjs';
import {addUsage, emptyUsage} from './models.mjs';
import {answerMessages, judgeMessages, judgeVerdict, percentiles} from './scoring.mjs';
import {fastSources} from './stage5-fast.mjs';
import {read, results} from './stage3-protocol.mjs';
import {delivery, localScopes, sampleSeed} from './stage6-local-data.mjs';
import {endTime, ingest, localSchemaLimits, observeConfig, observeScopes} from './stage6-local-observe.mjs';
import {directory, unload, withOllama} from './stage6-local-runtime.mjs';

const {values:args} = parseArgs({options:{'full-dev':{type:'boolean'},'sample-dev':{type:'boolean'},'prepare-only':{type:'boolean'}}});
assert.ok(!(args['sample-dev'] && args['full-dev']), 'Choose a single Dev split');
const full = !args['sample-dev'];
const parallelCorpora = full ? 3 : 1;
const arms = ['Fast-V1','Fast-V2','Fast-V2 + GPU','Hyper'];
const budgetTokens = 2000;
const sum = values => values.reduce((n,x)=>n+x,0);
const average = values => { const seen = values.filter(x=>x!=null); return seen.length ? sum(seen)/seen.length : null; };
const getUsage = () => ({...emptyUsage(),frozenHits:0,overlayLookups:0});

async function cachedEncoder(models) {
    const digest = sha256(JSON.stringify(models.metadata.embed));
    const frozenPath = join(root,'.cache/bench','embedding-'+digest+'.sqlite');
    const frozen = new DatabaseSync(frozenPath,{readOnly:true});
    const get = frozen.prepare('SELECT vector FROM embeddings WHERE key=?');
    const overlay = await openEmbeddings(models,join(directory,'new-embeddings-'+digest+'.sqlite'),48);
    const usage = {write:getUsage(),query:getUsage()};
    async function vectors(texts,phase) {
        const missing = [], output = texts.map((text,i)=>{
            const row = get.get(sha256(text));
            if (!row) { missing.push(i); return null; }
            usage[phase].frozenHits++;
            return new Float32Array(Uint8Array.from(row.vector).buffer);
        });
        const fetched = await overlay.vectors(missing.map(i=>texts[i]),phase);
        missing.forEach((index,i)=>{output[index]=fetched[i];});
        usage[phase].overlayLookups += missing.length;
        return output;
    }
    return {id:overlay.id,get usage() {
        return Object.fromEntries(['write','query'].map(p => [p, {...usage[p], ...Object.fromEntries(
            Object.keys(emptyUsage()).map(k=>[k,overlay.usage[p][k]]))}]));
    },passages:input=>vectors(input,'write'),
        query:async text=>(await vectors([models.embeddingInput(text)],'query'))[0],
        close(){frozen.close(); overlay.close();}};
}

async function runArm(arm, scope, encoder, receipts, reranker, signal) {
    const hyper = arm === 'Hyper', preset = hyper ? 'hyper' : arm==='Fast-V1' ? 'fast' : 'fast-v2';
    const receipt=receipts.get(scope.id), clock={now:endTime(scope)};
    const db = await createMemory({preset,db:':memory:',clock:()=>clock.now,encoder,...(reranker && {reranker})});
    const {engine}=db;
    const acl={principal:benchmarkPrincipal};
    const events=new Map(scope.events.map(e=>[e.id,e]));
    const before=structuredClone(encoder.usage);
    try {
        const start=performance.now();
        if (hyper) await engine.importSnapshot((await read(receipt.file)).snapshot,acl);
        else await ingest(scope,engine,clock);
        while(await engine.indexPending({...acl,batchSize:128})) { /* finish this corpus before reading */ }
        const indexMs=performance.now()-start;
        const rows=[];
        for (const q of scope.questions) {
            signal.throwIfAborted();
            const begin=performance.now();
            const pack=await engine.recall(q.text,{...acl,asOf:q.visibilityTime ?? q.questionTime,knownAt:q.knownAt,
                queryTime:q.questionTime,referenceTime:q.questionTime,limit:10,adaptive:false,
                rerankTimeoutMs:180000,budgetTokens,countTokens,signal});
            const retrievalMs=performance.now()-begin;
            assert.notEqual(pack.trace.semantic,'unavailable','Embedding failed during local recall');
            const evidence=[...pack.l2Evidence,...pack.historicalStates.filter(e=>e.sourceId && e.text)];
            const asOf = q.visibilityTime ?? q.questionTime, knownAt = q.knownAt ?? clock.now;
            for (const e of evidence) {
                const event = events.get(e.sourceId);
                assert.equal(event.text.slice(e.start,e.end),e.text);
                assert.ok(event.occurredAt <= asOf && (scope.stagedWrites ? event.occurredAt : clock.now) <= knownAt);
            }
            const tokens=countTokens(pack.contextText);
            assert.ok(tokens<=budgetTokens);
            if (reranker && evidence.length) assert.equal(pack.trace.reranker,'custom','GPU reranking fell back');
            const {text:question,...fields}=q;
            rows.push({...fields,id:q.id,dataset:scope.name,scope:scope.id,question,arm,
                context:{layered:pack.contextText, tokens,bytes:Buffer.byteLength(pack.contextText)},
                evidence:evidence.map(({sourceId,start,end})=>({sourceId,start,end})),
                evidenceMetrics:delivery(scope,q,evidence,pack.l1Episodes??[],events),
                timeAudit:{asOf,knownAt,sourceIdsAfterAsOf:(q.exactGold??q.gold).filter(id=>events.get(id)?.occurredAt>asOf),
                    observerCommitTime:clock.now,l1WrittenAfterKnownAt:clock.now>knownAt},
                retrievalMs,trace:{semantic:pack.trace.semantic,reranker:pack.trace.reranker,hyper:pack.trace.hyper}});
        }
        const embeddings=Object.fromEntries(['write','query'].map(phase=>[phase,Object.fromEntries(
            Object.keys(encoder.usage[phase]).map(key=>[key,encoder.usage[phase][key]-before[phase][key]]))]));
        return {scope:scope.id,dataset:scope.name,indexMs,observerMs:hyper?receipt.ms:0,embeddings,
            observerReceiptReused:hyper?receipt.receiptReused:false,observerInitialIngestMs:hyper?receipt.initialIngestMs:0,
            observer:hyper?receipt.usage:null,observations:hyper?receipt.observations:0,rows};
    } finally { await db.close(); }
}

async function infer(rows, phase, models, db) {
    const inflight = new Map();
    let next=0;
    async function request(row) {
        const messages = phase==='answer' ? answerMessages(row,row) : judgeMessages(row,row.answer.text);
        const id = sha256(JSON.stringify([phase,models.metadata[phase].digest,models.metadata[phase].requestParams,messages]));
        const hit=await db.transaction('readonly',tx=>tx.get('localQA',phase,id));
        if (hit) return {...hit,requestSha256:id,cacheHit:true};
        if (inflight.has(id)) return {...await inflight.get(id),requestSha256:id,cacheHit:true};
        const call=(async()=>{
            const usage=emptyUsage();
            const response=await models[phase](messages,usage);
            assert.ok(response.text.trim(), 'Empty local ' + phase);
            if (phase==='judge') assert.notEqual(judgeVerdict(response.text),null,'Invalid judge verdict '+response.text);
            const entry={...response,usage};
            await db.transaction('readwrite',tx=>tx.put('localQA',phase,id,entry));
            return entry;
        })();
        inflight.set(id,call);
        try{return {...await call,requestSha256:id,cacheHit:false};}finally{inflight.delete(id);}
    }
    const workers = Array.from({length:2},async()=>{
        while(next<rows.length){
            const row=rows[next++];
            row[phase]=await request(row);
            if(phase==='judge') row.correct=judgeVerdict(row.judge.text);
        }
    });
    const settled=await Promise.allSettled(workers), failed=settled.find(r=>r.status==='rejected');
    if(failed) throw failed.reason;
}

function totals(rows, scopes) {
    const metric = key => {
        const values=rows.map(r=>r.evidenceMetrics[key]).filter(m=>m.all!==null);
        return {eligible:values.length,any:average(values.map(m=>m.any)),all:average(values.map(m=>m.all)),
            recall:average(values.map(m=>m.recall)),hits:sum(values.map(m=>m.hits.length)),expected:sum(values.map(m=>m.expected.length))};
    };
    const billed = phase => {
        const logical=emptyUsage(),actual=emptyUsage();
        for (const row of rows) {
            addUsage(logical,row[phase].usage);
            if (!row[phase].cacheHit) addUsage(actual,row[phase].usage);
        }
        return {logical, actualThisQAPass:actual, reuse:rows.filter(r=>r[phase].cacheHit).length,
            lengthTerminated:rows.filter(r=>r[phase].finishReason==='length').length};
    };
    const writes=scopes.map(s=>s.indexMs+s.observerMs);
    const obs=Object.fromEntries(['calls','cacheHits','inputTokens','outputTokens','cachedInputTokens','sourceTokens','retainedTokens',
        'submittedTokens','recoveredWindows','fallbackWindows'].map(k=>[k,sum(scopes.map(s=>s.observer?.[k]??0))]));
    return {questions:rows.length, correct:rows.filter(r=>r.correct).length, accuracy:average(rows.map(r=>r.correct)),
        completeEvidence:metric('gold'),exactAnswerTurn:metric('exactTurn'),fullAnswerTurnText:metric('fullExactTurn'),
        exactSessions:metric('sessions'),l1OrL2Sessions:metric('l1OrL2Sessions'),
        meanContextTokens:average(rows.map(r=>r.context.tokens)),meanWriteMsPerCorpus:average(writes),
        totalWriteMs:sum(writes),meanRecallMs:average(rows.map(r=>r.retrievalMs)),recallMs:percentiles(rows.map(r=>r.retrievalMs)),
        observer:obs,observerActualThisPass:Object.fromEntries(Object.keys(obs).map(k=>[k,sum(scopes.filter(s=>!s.observerReceiptReused)
            .map(s=>s.observer?.[k]??0))])),observerReceiptsReused:scopes.filter(s=>s.observerReceiptReused).length,
        embeddings:Object.fromEntries(['write','query'].map(p=>[p,Object.fromEntries(Object.keys(getUsage())
            .map(k=>[k,sum(scopes.map(s=>s.embeddings[p][k]))]))])),answer:billed('answer'),judge:billed('judge')};
}

async function main(models) {
    const {scopes,manifests}=await localScopes(full);
    const selected=scopes.map(s=>({dataset:s.name,id:s.id,turns:s.events.length,sessions:new Set(s.events.map(e=>e.sessionId)).size,
        questionIds:s.questions.map(q=>q.id)}));
    const source=await fastSources('bench/stage6-local.mjs');
    for(const file of ['bench/stage6-local-data.mjs','bench/stage6-local-observe.mjs','bench/stage6-local-runtime.mjs','bench/stage6-observer-input-comparison.mjs',
        'bench/cuda-reranker.mjs','src/adapters/qwen-reranker-server.py']) source[file]=await fileHash(join(root,file));
    const sourceSha256=sha256(JSON.stringify(source));
    const receipts=await observeScopes(scopes,models,parallelCorpora);
    if (args['prepare-only']) return;
    await unload();
    const encoder=await cachedEncoder(models);
    const cache=new SQLiteAdapter(join(directory,'qa.sqlite'));
    const hardware={},runs={};
    let stop;
    try {
        for(const arm of arms){
            const gpu=arm==='Fast-V2 + GPU'||arm==='Hyper';
            if(gpu&&!stop){
                if(!process.env.STAGE2_CUDA_PYTHON){
                    const probe=await read(join(results,'gpu-probe.json'));
                    process.env.STAGE2_CUDA_PYTHON=probe.python.find(p=>p.torch?.cudaAvailable).python;
                }
                stop=await startReranker(hardware);
            }
            const rerank=gpu?createReranker({endpoint:rerankUrl+'/v1/rerank',timeoutMs:180000}):undefined;
            runs[arm]=[];
            for(const scope of scopes){
                models.signal.throwIfAborted();
                const key=sha256(JSON.stringify([sourceSha256,manifests[scope.name],arm,scope.id,scope.questions.map(q=>q.id),
                    budgetTokens,models.metadata.embed.digest,scope.name, gpu && hardware.reranker.weightsSha256]));
                const path=join(directory,'recall-'+key+'.json');
                let item=await read(path).catch(e=>{if(e.code!=='ENOENT') throw e;});
                const replayed=Boolean(item);
                if (!item) {
                    item=await runArm(arm,scope,encoder,receipts,rerank,models.signal);
                    await writeJson(path,item);
                }
                item.retrievalReceiptReused=replayed;
                if (arm==='Hyper') item.observerReceiptReused=receipts.get(scope.id).receiptReused;
                runs[arm].push(item);
            }
            console.error('Retrieved',arm);
        }
        hardware.reranker.end=await health();
        await stop();stop=undefined;
        await unload();
        const rows=arms.flatMap(a=>runs[a].flatMap(s=>s.rows));
        for(const phase of ['answer','judge']) {
            await infer(rows,phase,models,cache);console.error('Finished',phase,rows.length);
        }
        const summary={},byDataset={};
        for(const arm of arms){
            const items=runs[arm], rows=items.flatMap(s=>s.rows);
            summary[arm]=totals(rows,items);
            byDataset[arm]=Object.fromEntries([...Map.groupBy(rows,r=>r.dataset)].map(([name,group])=>
                [name,totals(group,items.filter(s=>s.dataset===name))]));
        }
        const path=full?join(results,'stage6-local-ablation.json'):join(directory,'dev-sample-ablation.json');
        const audits=runs['Fast-V1'].flatMap(run=>run.rows).map(r=>({dataset:r.dataset,id:r.id,...r.timeAudit}));
        const qaReceipts=Object.fromEntries(['answer','judge'].map(phase=>{
            const unique=new Map(rows.map(r=>[r[phase].requestSha256,r[phase].usage]));
            const tokens=emptyUsage();
            for(const usage of unique.values()) addUsage(tokens,usage);
            return [phase,{distinctGenerations:unique.size,...tokens}];
        }));
        const {compareObserverInputs}=await import('./stage6-observer-input-comparison.mjs');
        const inputComparison=await compareObserverInputs(scopes,observeConfig);
        const calibration=await read(join(directory,'first-measured-pass.json')).catch(e=>{if(e.code!=='ENOENT')throw e;});
        const priorSample=calibration && {description:'Earlier 37-question calibration receipt, outside this Dev run. Successful unchanged message windows can be served by the persistent observer cache.',
            sourceSha256:calibration.sourceSha256,observerConfig:calibration.protocol.observeConfig,
            observerCosts:calibration.summary.Hyper.observer};
        await writeJson(path,{status:'completed',finishedAt:new Date().toISOString(),cloudUSD:0,source,sourceSha256,
            split:full?'Stage 3 Dev (LoCoMo QA quota and all LongMemEval/bitemporal Dev questions)':
                'Stage 3 Dev subset: one complete LoCoMo corpus, up to two locked QA questions per category; one complete LongMemEval-S corpus; all bitemporal Dev histories',
            selection:'Ascending SHA256(seed + slash + id) for corpus and eligible question selection.',sampleSeed,selected,manifests,
            timeAudit:{goldAfterAsOf:audits.filter(r=>r.sourceIdsAfterAsOf.length),
                l1WrittenAfterKnownAt:audits.filter(r=>r.l1WrittenAfterKnownAt),
                treatment:'All questions retain their original gold denominators. L1 was generated once at the end of each history. A later-known fact can have a gold L2 statement after the as-of cutoff.'},
            protocol:{budgetTokens,baseLimit:10,noFutureCutoff:false,observeConfig,localSchemaLimits,
                parallelObserverCorpora:parallelCorpora,ollamaParallel:2*parallelCorpora,ollamaContext:6144,
                exactTurn:'Annotated L2 turn IDs delivered at least in part; fullAnswerTurnText requires contiguous coverage of the complete source. LongMemEval uses upstream has_answer, LoCoMo uses annotated dia_ids.',
                completeEvidence:'L2 coverage at dataset-native granularity. Questions without gold have null metrics.',
                localAccuracy:'Fraction judged yes by local gemma3:4b using Stage 3 QA prompts.',
                writeTiming:'Ingest/index on Fast arms. Hyper includes original observer generation, snapshot import and index construction. Initial ingest before observation is excluded and separately recorded if timed. A reused receipt triggers zero new observer calls.',
                cache:'Frozen local embedding SQLite is read-only; misses use the same local model. QA receipts record the original real generation for each distinct prompt. Summing per-arm logical usage can count shared requests twice.'},
            inputComparison,priorSample,runtime:{node:process.version,platform:process.platform,arch:process.arch},models:models.metadata,hardware,qaReceipts,summary,byDataset,runs});
        console.table(Object.fromEntries(arms.map(a=>[a,{correct:summary[a].correct,n:summary[a].questions,
            exactTurnAll:summary[a].exactAnswerTurn.all,meanContext:summary[a].meanContextTokens}])));
    } finally { try{await stop?.();}finally{await cache.close();encoder.close();} }
}
await withOllama(main,{parallel:2*parallelCorpora});
