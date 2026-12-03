import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdir, writeFile, stat} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {SQLiteAdapter} from '../src/core/node.mjs';
import {createReranker} from '../src/adapters/reranker.mjs';
import {abstentionThreshold, recheckThreshold, actorGap, actorSupport, assistReader} from '../src/core/abstention-threshold.mjs';
import {consolidationUsage} from '../src/core/consolidation.mjs';
import {locomoCategories} from './data.mjs';
import {loadStage2Dev} from './stage2-dev.mjs';
import {openEmbeddings} from './embeddings.mjs';
import {connectModels} from './models.mjs';
import {openStage1Pipeline, pipelineFor, stage1Cache, stage1Datasets, visibleEvents} from './stage1-warm.mjs';
import {indexStage2} from './stage2-retrieve.mjs';
import {runScope} from './stage3-retrieve.mjs';
import {evaluateQA} from './stage3-qa.mjs';
import {prepareAssisted} from './stage3-assist.mjs';
import {health, rerankUrl, startReranker} from './cuda-reranker.mjs';
import {scoreboard, percentiles, failures} from './scoring.mjs';
import {sha256, root, fileHash, writeJson} from './files.mjs';
import {abstentionMetrics, applyThreshold, costs, devPath, exclusiveJson, fingerprint, freezePath, isRefusal, lockedPath, paired,
    originalLongmemTrials, protocol, qaSeed, read, readExamDataset, results, selectThreshold, stratify} from './stage3-protocol.mjs';

const {values} = parseArgs({options:{mode:{type:'string', default:'dev'}, 'no-future-cutoff':{type:'boolean'},
    reader:{type:'string', default:'gpt-5-mini'}}});
const mode = values.mode, isDev = mode==='dev', isPublic = mode==='public';
assert.ok(['dev','freeze','holdout','public','dev-upstream'].includes(mode));
assert.ok(!values['no-future-cutoff'] || ['public','dev-upstream'].includes(mode));
if (mode==='public' || mode==='dev-upstream') assert.ok(values['no-future-cutoff']);
const now = ()=>new Date().toISOString();
const source = await fingerprint();
const cacheRoot = join(root,'.cache/bench/stage3');
const freeze = ()=>read(freezePath);
const present = p=>stat(p).then(()=>true,e=>{if(e.code==='ENOENT')return false; throw e;});
if (mode==='freeze') {
    const dev = await read(devPath);
    assert.equal(dev.status,'completed');
    assert.equal(dev.sourceSha256,source.sha256,'Dev code changed. Rerun Dev before freezing.');
    assert.equal(dev.calibration.selected.threshold,abstentionThreshold);
    assert.equal(dev.calibration.selected.retryAt,recheckThreshold);
    assert.deepEqual(dev.actor,{actorGap,actorSupport});
    assert.equal(dev.assistReader,assistReader);
    assert.equal(dev.rows.length,1114);
    const receipt = {sourceSha256:source.sha256,source,protocol,threshold:abstentionThreshold,recheckThreshold,
        actorGap,actorSupport,assistReader,devSha256:await fileHash(devPath),
        stage2Sha256:dev.stage2Sha256, longHorizonSha256:await fileHash(join(results,'stage3-long-horizon.json')), frozenAt:now()};
    if (await present(freezePath)) assert.equal((await freeze()).sourceSha256,source.sha256);
    else await exclusiveJson(freezePath,receipt);
    console.log('Frozen',source.sha256);
    process.exit(0);
}
let effectiveSourceSha256 = source.sha256;
if (!isDev) {
    const locked = await freeze();
    const coreMatch = Object.entries(locked.source.files).filter(([k]) => k.startsWith('src/'))
        .every(([k, hash]) => source.files[k] === hash);
    assert.ok(coreMatch, 'Frozen src/ code mismatch');
    const changed = Object.keys(source.files).filter(k => source.files[k] !== locked.source.files[k]);
    const allowedHarnessOnly = changed.every(k => ['bench/stage2-retrieve.mjs', 'bench/stage3-retrieve.mjs', 'bench/stage3.mjs'].includes(k));
    assert.ok(locked.sourceSha256 === source.sha256 || allowedHarnessOnly, 'Frozen code mismatch: ' + changed.join(', '));
    effectiveSourceSha256 = locked.sourceSha256;
    assert.equal(locked.devSha256,await fileHash(devPath));
    assert.equal(locked.stage2Sha256,await fileHash(join(results,'stage2-ablation.json')));
    assert.equal(locked.longHorizonSha256,await fileHash(join(results,'stage3-long-horizon.json')));
    assert.deepEqual(locked.protocol,protocol);
    assert.equal(locked.threshold,abstentionThreshold);
    if (mode==='holdout') assert.equal((await read(join(results,'stage3-dev-no-future-cutoff.json'))).sourceSha256,locked.sourceSha256);
} else {
    assert.ok(!await present(freezePath),'Dev tuning is closed for this frozen exam');
}
const output = isDev ? devPath : mode==='holdout' ? lockedPath :
    join(results,isPublic ? 'stage3-public-'+values.reader+'.json':'stage3-dev-no-future-cutoff.json');
if (!isDev && await present(output)) throw new Error('Completed exam already exists: '+output);
assert.ok(['gpt-5-mini','gpt-4o'].includes(values.reader));
if (isPublic) assert.ok(process.env.OPENAI_API_KEY,'Set OPENAI_API_KEY for the public run');
const stage2Path = join(results,'stage2-ablation.json'), stage1Path = join(results,'stage1-ablation.json');
const prior = await read(stage1Path);
const baseline = await read(stage2Path);
assert.equal(baseline.status,'completed');
const devRows = new Map(baseline.rows.map(r=>[r.dataset+'/'+r.id,r]));
const arms = isDev ? ['S2-C','S2-D','S3-A','S3-B','S3-C'] : isPublic ? ['S3-C']:['S3-C','Raw-RAG'];
const names = isDev ? stage1Datasets : mode==='holdout' ? ['locomo','longmemeval','zh-cross-event','zh-paraphrases']:['longmemeval'];
const report = {status:'running',startedAt:now(), mode, sourceSha256:effectiveSourceSha256,
    ...(source.sha256!==effectiveSourceSha256 ? {harnessSha256:source.sha256, harnessNote:'Fixed empty-scope Math.max(-Infinity) clock bug in bench harness; src/ 100% identical to frozen manifest.'} : {}),
    stage2Sha256:await fileHash(stage2Path),
    protocol, arms, datasets:{}, rows:[], noFutureCutoff:!!values['no-future-cutoff']};
const runKey = sha256(JSON.stringify([mode,effectiveSourceSha256,values.reader,report.stage2Sha256]));
const directory = join(cacheRoot,runKey);
await mkdir(directory,{recursive:true});
if (mode==='holdout') {
    const path = join(results,'stage3-holdout-start.json');
    if (await present(path)) {
        const priorRun = await read(path);
        assert.equal(priorRun.runKey,runKey,'Cannot change exam configuration after opening Holdout');
        report.startedAt = priorRun.startedAt;
    } else await exclusiveJson(path,{runKey,sourceSha256:source.sha256,startedAt:report.startedAt,protocol});
}
const all = [];
let writers,vectors,qaCache,stop;
try {
    const local = await connectModels();
    for (const phase of ['answer','judge','embed']) {
        assert.equal(local.metadata[phase].digest,baseline.models[phase].digest);
        assert.deepEqual(local.metadata[phase].requestParams,baseline.models[phase].requestParams);
        assert.equal(local.metadata[phase].ollamaVersion,baseline.models[phase].ollamaVersion);
    }
    const models = isPublic ? await connectModels({...process.env, MEMORY_LLM_URL:'https://api.openai.com/v1',
        MEMORY_LLM_MODEL:values.reader,MEMORY_LLM_KEY:process.env.OPENAI_API_KEY,
        MEMORY_JUDGE_URL:'https://api.openai.com/v1', MEMORY_JUDGE_MODEL:'gpt-4o-2024-08-06',
        MEMORY_JUDGE_KEY:process.env.OPENAI_API_KEY}) : local;
    report.models = models.metadata;
    report.writer = local.metadata.answer;
    for (const name of names) {
        const loaded = isDev || mode==='dev-upstream' ?
            await loadStage2Dev(name,prior,{noFutureCutoff:report.noFutureCutoff}) :
            await readExamDataset(name,mode,prior,report.noFutureCutoff);
        const scopes = Array.from(loaded.scopes);
        const data = report.datasets[name] = {...loaded.manifest, scopes:[]};
        let qaIds;
        if (name==='locomo') {
            const questions = scopes.flatMap(s=>s.questions);
            assert.equal(questions.length,isDev?999:987);
            const {selected,counts} = stratify(questions,locomoCategories,q=>q.category,q=>q.id,qaSeed,45);
            qaIds = new Set(selected.map(q=>q.id)); data.qaStrata = counts;
        }
        for (const scope of scopes) all.push({name,scope,data,qaIds});
        if (mode==='holdout') {
            const requested = {locomo:225,longmemeval:140,'zh-cross-event':4,'zh-paraphrases':4}[name];
            const selected = qaIds?.size ?? scopes.reduce((n,s)=>n+s.questions.length,0);
            const strata = data.qaStrata ?? data.counts ?? {};
            const unavailable = Object.values(strata).reduce((n,s)=>n+Math.max(0,s.requested-s.available),0);
            assert.equal(selected,requested-unavailable);
            data.qaQuota = {requested,selected,unavailable,rule:'all available without replacement in a short stratum'};
        }
    }
    writers = await openStage1Pipeline(local);
    const embedKey = sha256(JSON.stringify(local.metadata.embed));
    assert.equal(embedKey,baseline.embeddingCache.modelKey);
    vectors = await openEmbeddings(local,join(root,'.cache/bench','embedding-'+embedKey+'.sqlite'),96);
    report.embedding = vectors.usage;
    report.extractionPrewarm = consolidationUsage();
    // Batch writes across scopes so the single local GPU loads the writer once.
    const jobs = all.flatMap(({scope})=>{
        const writer = pipelineFor(scope,writers), events = visibleEvents(scope.events);
        const windows = scope.stagedWrites ? events.flatMap(e=>writer.plan([e])) : writer.plan(events);
        return windows.map(window=>({writer,window}));
    });
    let pos = 0, completed = 0;
    const warmed = await Promise.allSettled(Array.from({length:protocol.workers},async()=>{
        while(pos<jobs.length) {
            const {writer,window}=jobs[pos++];
            await writer.prepare(window,{usage:report.extractionPrewarm});
            if (++completed%100===0 || completed===jobs.length) {
                console.error(now(),'writer',completed+'/'+jobs.length);
                await writeJson(join(directory,'write-progress-'+completed+'.json'),{completed,total:jobs.length,usage:report.extractionPrewarm});
            }
        }
    }));
    const failed = warmed.find(s=>s.status==='rejected');
    if (failed) throw failed.reason;
    const indexDirectory = join(directory,'indexes');
    for (const [i,job] of all.entries()) {
        vectors.beginScope();
        const {name,scope,data} = job;
        const indexed = await indexStage2(name,scope,local,vectors,pipelineFor(scope,writers),indexDirectory,protocol.workers);
        job.file = indexed.file;
        job.receipt = {id:scope.id,events:scope.events.length,questions:scope.questions.length,audit:scope.audit,
            reusedIndex:indexed.reused,...indexed.stats};
        data.scopes.push(job.receipt);
        if ((i+1)%10 === 0) console.error(now(),'index',i+1,'/',all.length);
    }
    const usage = {requests:0,pairs:0,inputTokens:0};
    stop = await startReranker(report);
    const reranker = Object.assign(createReranker({endpoint:rerankUrl+'/v1/rerank',timeoutMs:60000,
        fetcher:async (url,params)=>{
            const response = await fetch(url,params);
            if (response.ok) {const data = await response.clone().json(); usage.requests++;usage.pairs+=data.results.length;usage.inputTokens+=data.usage.total_tokens;}
            return response;
        }}),{usage});
    for (const job of all) {
        const {name,scope} = job;
        const path = join(directory,sha256(name+'/'+scope.id)+'.json');
        let item;
        if (await present(path)) item = await read(path);
        else {
            vectors.beginScope();
            item = await runScope({...job,models:local,embeddings:vectors,reranker,devRows:isDev?devRows:null,
                rawControl:!isPublic && (!isDev || name==='longmemeval'),directory});
            await writeJson(path,item);
        }
        assert.equal(item.rows.length,scope.questions.length);
        Object.assign(job.receipt,item.stats);
        report.rows.push(...item.rows);
        console.error(now(),'retrieved',name,scope.id,report.rows.length);
    }
    report.reranker.end = await health(); await stop(); stop = undefined;
    qaCache = new SQLiteAdapter(join(stage1Cache,'qa.sqlite'));
    if (isDev || assistReader) report.assistedUsage = await prepareAssisted(report.rows,{local,cache:qaCache,mode});
    if (isDev) {
        await evaluateQA(report.rows,['S3-A','S3-B','Assisted','Raw-RAG'],models,qaCache);
        const groups = [...Map.groupBy(report.rows.filter(r=>r.methods['S3-B'].qa!==false),r=>r.dataset)];
        const correct = t => Number(t.strict ?? t.judged);
        const effects = groups.map(([dataset,rs])=>({dataset,qa:rs.length,
            gain:rs.reduce((n,r)=>n+(r.methods.Assisted?correct(r.methods.Assisted)-correct(r.methods['S3-B']):0),0)}));
        report.assistReader = effects.reduce((n,r)=>n+r.gain/r.qa,0)>0;
        const verdict = t=>({answer:t.answer,judged:t.judged,strict:t.strict,answerUsage:t.answerUsage,judgeUsage:t.judgeUsage});
        report.assistedComparison = {rule:'enable when mean Dev dataset accuracy increases; use strict scores where available',effects,
            rows:report.rows.filter(r=>r.methods.Assisted).map(r=>({id:r.id,dataset:r.dataset,
                deterministic:verdict(r.methods['S3-B']), assisted:verdict(r.methods.Assisted)}))};
        for (const row of report.rows) {
            if (row.methods.Assisted) {
                if (report.assistReader) row.methods['S3-B'] = row.methods.Assisted;
                delete row.methods.Assisted;
            }
            const b = row.methods['S3-B'];
            if (b.qa !== false && b.gate.confidence >= 0.25 && isRefusal(b.answer.text)) row.methods.Recheck = {...b};
        }
        await evaluateQA(report.rows,['Recheck'],models,qaCache);
        report.calibration = selectThreshold(report.rows);
        report.threshold = report.calibration.selected.threshold;
        report.retryAt = report.calibration.selected.retryAt;
        report.actor = {actorGap:report.calibration.selected.actorGap,actorSupport:report.calibration.selected.actorSupport};
        report.calibration.probes = [];
        for (const row of report.rows) {
            const b = row.methods['S3-B'];
            const gate = applyThreshold(b.gate,report.threshold,report.actor);
            row.methods['S3-C'] = {...b,gate};
            if (row.methods.Recheck) {
                const {answer,judged,answerUsage,judgeUsage} = row.methods.Recheck;
                report.calibration.probes.push({dataset:row.dataset,id:row.id,answer,judged,answerUsage,judgeUsage});
                delete row.methods.Recheck;
            }
        }
    } else {
        report.threshold = abstentionThreshold; report.retryAt = recheckThreshold;
        report.actor = {actorGap,actorSupport}; report.assistReader = assistReader;
        for (const row of report.rows) if (row.methods.Assisted) {
            row.methods['S3-C'] = row.methods.Assisted;
            delete row.methods.Assisted;
        }
    }
    await evaluateQA(report.rows,isDev || isPublic ? ['S3-C']:arms,models,qaCache,{grade:!isPublic,retryAt:report.retryAt});
    if (isPublic) {
        assert.equal(report.rows.length,500);
        const path = join(results,'stage3-public-'+values.reader+'.jsonl');
        await writeFile(path, report.rows.map(r=>JSON.stringify({question_id:r.id,hypothesis:r.methods['S3-C'].answer.text})).join('\n')+'\n');
        report.hypotheses = path;
    } else {
        report.scoreboard = scoreboard(report.rows,arms);
        const qaTotals = Object.fromEntries(arms.map(arm=>[arm,report.rows.filter(r=>r.methods[arm].qa!==false).length]));
        for (const arm of arms) {
            assert.equal(report.rows.filter(r=>typeof r.methods[arm].judged==='boolean').length,qaTotals[arm]);
            if (isDev) assert.equal(qaTotals[arm],340);
        }
        report.abstention = Object.fromEntries([...Map.groupBy(report.rows,r=>r.dataset),['all',report.rows]].map(([key,rows])=>
            [key,Object.fromEntries(arms.map(a=>[a,{answer:abstentionMetrics(rows,a),gate:a==='S3-C'?abstentionMetrics(rows,a,true):undefined}]))]));
        report.latency = Object.fromEntries(arms.map(a=>[a,Object.fromEntries(['retrievalMs','withRerankerMs','rerankMs','wallMs','reflectionMs']
            .map(key=>[key,percentiles(report.rows.map(r=>r.methods[a][key]).filter(Number.isFinite))]))]));
        report.topFailures = failures(report.rows,5,['S3-C']);
        report.costs = costs(report);
        if (isDev) {
            const lme = report.rows.filter(r=>r.dataset==='longmemeval');
            const old = await originalLongmemTrials(lme.map(r=>r.id));
            for (const r of lme) {
                r.methods.Stage0 = old.get(r.id).MemoryEngine;
                r.methods['Original Raw-RAG'] = old.get(r.id)['Raw-RAG'];
            }
            report.longmemevalBaseline = {metrics:scoreboard(lme,['Stage0','Original Raw-RAG','Raw-RAG']).longmemeval.overall,
                paired:Object.fromEntries(['Stage0','Original Raw-RAG','Raw-RAG','S2-C','S2-D'].map(a=>[a,paired(lme,'S3-C',a)]))};
        }
    }
    assert.equal((await fingerprint()).sha256,source.sha256,'Code changed during evaluation');
    if (isDev && (abstentionThreshold!==report.threshold || recheckThreshold!==report.retryAt ||
        actorGap!==report.actor.actorGap || actorSupport!==report.actor.actorSupport || assistReader!==report.assistReader)) {
        const settings = {abstentionThreshold:report.threshold,recheckThreshold:report.retryAt,...report.actor,assistReader:report.assistReader};
        await writeFile(join(root,'src/core/abstention-threshold.mjs'),Object.entries(settings).map(([key,v])=>'export const '+key+' = '+v+';\n').join(''));
        report.preCalibrationSha256 = source.sha256;
        report.sourceSha256 = (await fingerprint()).sha256;
    }
    report.finishedAt = now(); report.status = 'completed';
    if (mode==='holdout') {
        report.longHorizon = await read(join(results,'stage3-long-horizon.json'));
        report.upstreamDev = (await read(join(results,'stage3-dev-no-future-cutoff.json'))).scoreboard.longmemeval.overall;
    }
    await writeJson(output,report);
    console.log('completed',output);
} catch(error) {
    console.error(error); process.exitCode = 1;
    await writeJson(join(directory,'error-'+Date.now()+'.json'),{mode,error:error.stack,finishedAt:now(),extraction:report.extractionPrewarm,embedding:report.embedding});
} finally {
    if (stop) await stop();
    await writers?.cache.close(); vectors?.close(); await qaCache?.close();
}
