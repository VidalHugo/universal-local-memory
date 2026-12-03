import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {mkdtemp, readdir, readFile, rm, stat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {root, fileHash, sha256, writeJson} from './files.mjs';
import {percentiles, judgeVerdict, evaluateAnswer} from './scoring.mjs';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {read, results} from './stage3-protocol.mjs';
import {probePythonEnvironment} from './stage5-environment.mjs';

const names = ['locomo','longmemeval','zh-cross-event','zh-paraphrases'];
const select = (rows, name) => name === 'all' ? rows : rows.filter(r => r.dataset === name);
const sum = (rows, key) => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
const rate = values => ({n: values.filter(Boolean).length, total: values.length,
    rate: values.length ? values.filter(Boolean).length / values.length : null});
function measures(rows, arm, scopes) {
    const trials = rows.map(r => r.methods[arm]), qa = trials.filter(t => t.qa !== false);
    assert.ok(qa.every(t => typeof t.judged === 'boolean'));
    const headline = rows.filter(r=>r.methods[arm].qa!==false).map(r=>r.dataset.startsWith('zh-') ? r.methods[arm].strict : r.methods[arm].judged);
    assert.ok(headline.every(v=>typeof v==='boolean'));
    return {questions: trials.length, qa: qa.length, headlineAccuracy: rate(headline),
        judgeAccuracy: rate(qa.map(t => t.judged)),
        strictAccuracy: rate(qa.map(t => t.strict).filter(v => typeof v === 'boolean')),
        deliveredComplete: rate(trials.map(t => t.delivered.complete).filter(v => typeof v === 'boolean')),
        qaDeliveredComplete: rate(qa.map(t => t.delivered.complete).filter(v => typeof v === 'boolean')),
        meanQaContextTokens: qa.reduce((n,t) => n+t.context.tokens,0)/qa.length,
        retrievalMs: percentiles(trials.map(r => r.retrievalMs)), wallMs: percentiles(trials.map(r => r.wallMs).filter(Number.isFinite)),
        sqliteBytes: sum(scopes, 'sqliteBytes'), indexBuildMs: sum(scopes, 'writeMs')};
}
function summarize(rows, arm, scopes, writeLlmTokens, origin) {
    const summary = datasets => Object.fromEntries(datasets.map(d => [d, measures(select(rows,d), arm, select(scopes,d))]));
    const available = names.filter(d => rows.some(r => r.dataset === d));
    const chinese = r => r.dataset.startsWith('zh-');
    return {origin, writeLlmTokens, datasets: summary(available), overall: measures(rows,arm,scopes),
        chineseHoldout: measures(rows.filter(chinese),arm,scopes.filter(chinese))};
}
function receipt(row, arm) {
    const t = row.methods[arm];
    return {id: row.id, dataset: row.dataset, scopeId: row.scopeId, qa: t.qa !== false, gold: row.gold,
        contextIds: t.contextIds, deliveredComplete: t.delivered.complete, contextTokens: t.context.tokens,
        retrievalMs: t.retrievalMs, wallMs: t.wallMs,
        ...(t.qa !== false && {question: row.question, reference: row.reference, answer: t.answer.text, judge: t.judge.text,
            strict: t.strict, evidence: t.evidence.map(e => ({sourceId:e.sourceId,start:e.start,end:e.end})),
            ...(t.context.layered !== undefined ? {readerContext:t.context.layered} : {excerpts:t.context.indices.map(i=>t.evidence[i])}),
            answerUsage:t.answerUsage, judgeUsage:t.judgeUsage})};
}
export async function finishLeaderboard({locked, fast, artifacts, cacheRoot, cachedPeers = false}) {
    assert.deepEqual(fast.artifacts.locks, artifacts.locks);
    assert.equal(fast.scopes.length,150);
    assert.equal(fast.rows.length,1135);
    const original = new Map(locked.rows.map(r=>[r.dataset+'/'+r.id,r]));
    function verifyRows(rows, arm) {
        assert.equal(new Set(rows.map(r=>r.dataset+'/'+r.id)).size, rows.length);
        for (const row of rows) {
            const q=original.get(row.dataset+'/'+row.id);
            assert.equal(q?.question,row.question);
            assert.equal(q.reference,row.reference);
            assert.deepEqual(q.gold,row.gold);
            assert.equal(q.methods['S3-C'].qa!==false,row.methods[arm].qa!==false);
            assert.ok(row.methods[arm].context.tokens<=locked.protocol.budgetTokens);
        }
    }
    function verifyModels(models) {
        for(const phase of ['answer','judge','embed']) for(const key of ['requestedModel','digest','ollamaVersion','requestParams'])
            assert.deepEqual(models[phase][key],locked.models[phase][key]);
    }
    verifyRows(fast.rows,'Fast'); verifyModels(fast.models);
    const fullScopes = Object.entries(locked.datasets).flatMap(([dataset,v]) => v.scopes.map(scope => ({...scope,dataset})));
    const write = locked.costs.writeLlmAcrossAttempts;
    const arms = {
        Fast: summarize(fast.rows, 'Fast', fast.scopes, 0, 'Stage 5 local run'),
        'Full SOTA': summarize(locked.rows, 'S3-C', fullScopes, write.inputTokens+write.outputTokens, 'SHA-256-verified Stage 3 S3-C result'),
        'Raw-RAG': summarize(locked.rows, 'Raw-RAG', fullScopes.map(s => ({...s.raw,dataset:s.dataset})), 0, 'SHA-256-verified Stage 3 Raw-RAG result')
    };
    const output = {schemaVersion:1, generatedAt:new Date().toISOString(), protocol:locked.protocol,
        datasets:Object.fromEntries(Object.entries(locked.datasets).map(([name,{scopes,...manifest}])=>
            [name,{...manifest,scopeIds:scopes.map(s=>s.id)}])),
        frozenArtifactSha256:artifacts.locks, machine:fast.artifacts, localModels:fast.models,
        architectureMatrix:{path:'bench/oss-capabilities.md',sha256:await fileHash(join(root,'bench/oss-capabilities.md'))},
        notes: {qa:'373 QA: LoCoMo 225, LongMemEval-S 140, Chinese 4+4. Retrieval covers all 987 LoCoMo rows plus 148 other rows.',
            accuracy:'Headline = English local judge + Chinese strict checks. judgeAccuracy uses the local judge for every language.',
            evidence:'All annotated retrieval queries. Gold is compared to budget-delivered source IDs (session IDs in LongMemEval).',
            latency:'Nearest rank P50/P95. Core excludes embedding and any cross-encoder call. For Full, wall includes rerank and applicable reflection. Raw starts with a prepared query vector.',
            writes:'Fast and upstream semantic indexes have zero generative write tokens. Embedding usage is separate. Full counts completed extraction calls across recovery; interrupted requests are recorded separately.',
            upstreamSubset:'All eight Chinese locked QA, five corpora. All rows use the same local reader, judge, ACL, top K and token budget. No external paper scores.',
            disk:'Sum of closed physical corpus databases; excludes shared embedding/QA caches.'},
        fastRun:{startedAt:fast.start,finishedAt:fast.finishedAt,sourceSha256:fast.source,runKey:fast.runKey,
            qaSha256:fast.qaSha256,verifiedEarlierQA:fast.verifiedEarlierQA,
            embeddingInitialRows:fast.vectorDbInitialRows,embeddingUsage:fast.embeddingUsage,scopes:fast.scopes},
        fullWrite:{completed:write, interrupted:locked.recovery.preResumeAudit.originalIncompleteAttempts}, arms,
        procedural: {}, upstreamProbes:[], fastRows:fast.rows.map(r=>receipt(r,'Fast'))};
    const procedural = await read(join(results,'stage4-procedural.json'));
    const proceduralLock='stage4-procedural-freeze.json';
    const lockText=(await readFile(join(results,proceduralLock),'utf8')).replaceAll('\r\n','\n');
    assert.equal(sha256(lockText),'1f986871b609f49cb78c20c0db0ac3f116d5ed7a58eae4bed37d03193d603362');
    const freeze=JSON.parse(lockText);
    for(const k of ['fixtureSha256','scoringSha256','engineSha256'])assert.deepEqual(freeze[k],procedural[k]);
    output.frozenArtifactSha256={...output.frozenArtifactSha256,[proceduralLock]:sha256(lockText)};
    output.longHorizon=locked.longHorizon.rows.map(({targetTokens,measuredTokens,turns,timedQueries,recallAt1,recallAt5,coldFirstQueryMs,p50Ms,p95Ms,sqliteBytes})=>
        ({targetTokens,measuredTokens,turns,timedQueries,recallAt1,recallAt5,coldFirstQueryMs,p50Ms,p95Ms,sqliteBytes}));
    output.procedural = {fixtureSha256:procedural.fixtureSha256,scoringSha256:procedural.scoringSha256,
        deterministic:procedural.deterministic.holdout.arms,local:procedural.localHoldout.arms,modelLedger:procedural.localHoldout.ledger};
    for (const name of ['Mem0','Mastra']) {
        const file = join(cacheRoot, name+'.json');
        if (!cachedPeers) {
            const work = await mkdtemp(join(cacheRoot, 'peer-'));
            try {
                const run = await promisify(execFile)(process.execPath,
                    [join(root,'bench/stage5-upstream.mjs'), name, join(work,'receipt.json'), work], {windowsHide:true,timeout:60*60_000,maxBuffer:4*1024*1024});
                if (run.stderr) console.error(run.stderr.trim());
                const report=await read(join(work,'receipt.json'));
                for (const scope of report.scopes??[]) {
                    assert.match(scope.diskDirectory,/^corpus-[a-zA-Z0-9]+$/);
                    const dir=join(work,scope.diskDirectory);
                    const files=await readdir(dir);
                    assert.ok(files.some(f=>f.endsWith('.db')));
                    const sizes=await Promise.all(files.map(async f=>[f,(await stat(join(dir,f))).size]));
                    scope.files=Object.fromEntries(sizes);
                    scope.sqliteBytes=sizes.reduce((n,[,size])=>n+size,0);
                    delete scope.diskDirectory;
                }
                await writeJson(file,report);
            } finally {
                // libSQL can retain Windows file handles until its process exits.
                await rm(work, {recursive:true, force:true, maxRetries:5});
            }
        }
        const probe = await read(file), {rows, ...summary} = probe;
        output.upstreamProbes.push({...summary,...(rows && {rows:rows.map(r=>receipt(r,name))})});
        if (probe.status === 'measured') {
            verifyRows(rows,name); verifyModels(probe.models);
            assert.deepEqual(rows.map(r=>r.id),fast.rows.filter(r=>r.dataset.startsWith('zh-')).map(r=>r.id));
            output.arms[name] = {...summarize(rows,name,probe.scopes,0,'Stage 5 local run; Chinese holdout only'),
                configuration:probe.configuration};
        } else assert.equal(probe.status,'blocked');
    }
    const file = join(results, 'stage5-final-leaderboard.json');
    const probeFile=join(cacheRoot,'python-environment.json');
    let python;
    if(cachedPeers) {
        python=await read(probeFile).catch(e=>{if(e.code!=='ENOENT')throw e;});
        if(!python) {
            const previous=await read(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
            const saved=previous?.upstreamProbes.filter(p=>['Graphiti','Letta','OpenViking'].includes(p.framework));
            if(saved?.length===3)python=saved;
        }
    }
    python??=await probePythonEnvironment();
    await writeJson(probeFile,python);
    output.upstreamProbes.push(...python);
    output.harnessSha256=Object.fromEntries(await Promise.all(
        ['stage5-fast.mjs','stage5-upstream.mjs','stage5-environment.mjs','stage5-report.mjs'].map(async f=>[f,await fileHash(join(root,'bench',f))])));
    await writeJson(file, output);
    await verifyPublished(file);
    console.log(file, await fileHash(file));
}

// Recheck the shipped report using only tracked artifacts and the frozen scorer.
async function verifyPublished(file) {
    const report=await read(file), locked=await read(join(results,'stage3-locked-holdout.json'));
    const exam=new Map(locked.rows.map(r=>[r.dataset+'/'+r.id,r]));
    for(const [name,digest] of Object.entries(report.frozenArtifactSha256)) {
        assert.equal(sha256((await readFile(join(results,name),'utf8')).replaceAll('\r\n','\n')),digest);
    }
    for(const [arm,rows] of [['Fast',report.fastRows],...report.upstreamProbes.filter(p=>p.status==='measured').map(p=>[p.framework,p.rows])]) {
        assert.equal(rows.length,arm==='Fast'?1135:8);
        assert.equal(new Set(rows.map(r=>r.dataset+'/'+r.id)).size,rows.length);
        const recovered=[];
        for(const row of rows) {
            const original=exam.get(row.dataset+'/'+row.id);
            assert.ok(original, 'Unexpected ID '+row.id);
            assert.deepEqual(original.gold,row.gold);
            const complete=row.gold?.length?row.gold.every(id=>row.contextIds.includes(id)):null;
            assert.equal(row.deliveredComplete,complete);
            if(row.qa) {
                assert.equal(row.question,original.question);
                assert.equal(row.reference,original.reference);
                const judged=judgeVerdict(row.judge);
                assert.equal(typeof judged,'boolean');
                const trial={answer:{text:row.answer},judged,retrieval:{recall:1,complete:true},delivered:{recall:1,complete:true}};
                evaluateAnswer(original,trial);
                assert.equal(trial.strict,row.strict);
                const context=row.readerContext??row.excerpts.map(e=>JSON.stringify([new Date(e.occurredAt).toISOString(),e.speaker,e.text])).join('\n');
                assert.equal(countTokens(context),row.contextTokens);
                recovered.push({dataset:row.dataset,judged,head:row.dataset.startsWith('zh-')?trial.strict:judged});
            }
        }
        for(const d of ['all',...Object.keys(report.arms[arm].datasets)]) {
            const m=d==='all'?report.arms[arm].overall:report.arms[arm].datasets[d], qa=select(recovered,d), retrieved=select(rows,d);
            assert.deepEqual(m.headlineAccuracy,rate(qa.map(r=>r.head)));
            assert.deepEqual(m.judgeAccuracy,rate(qa.map(r=>r.judged)));
            assert.deepEqual(m.deliveredComplete,rate(retrieved.map(r=>r.deliveredComplete).filter(x=>typeof x==='boolean')));
        }
    }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
    assert.deepEqual(process.argv.slice(2),['--verify']);
    await verifyPublished(join(results,'stage5-final-leaderboard.json'));
    console.log('Verified frozen files, original question IDs, model verdicts, strict grades, evidence counts, published context token counts and aggregate scores.');
}
