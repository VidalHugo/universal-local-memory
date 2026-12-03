import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {cpus} from 'node:os';
import {SQLiteAdapter} from '../src/core/node.mjs';
import {locomoCategories} from './data.mjs';
import {connectModels} from './models.mjs';
import {openEmbeddings} from './embeddings.mjs';
import {root, sha256, writeJson} from './files.mjs';
import {protocol, qaSeed, read, readExamDataset, results, stratify} from './stage3-protocol.mjs';
import {evaluateQA} from './stage3-qa.mjs';
import {answerMessages, judgeMessages} from './scoring.mjs';
import {fastScope,fastSources} from './stage5-fast.mjs';

const {values} = parseArgs({options: {resume: {type: 'boolean'}, 'fast-only': {type: 'boolean'},
    'peers-only': {type: 'boolean'}, 'report-only': {type: 'boolean'}}});
assert.ok(['fast-only','peers-only','report-only'].filter(k=>values[k]).length<=1,'Choose one execution mode');
const hashes = {
    'stage3-locked-holdout.json': '455e8507c0defadbee2be1ac84f867677dd1962ab7c2b177440a03658ec20f53',
    'stage3-freeze.json': '6c1f1af995bda0f5eb4d2d5d7029a78311a41e265bbb1961d52f58a8918c97fd',
    'stage3-long-horizon.json': '02d6825306ea629645dbc1a916a52fdd6252dc4ff7c4c5abf176bfcfdd397a06',
    'stage4-procedural.json': '3f7b65364d42853eb3c532a58ee2eb1b66d6846e12ed05d354c9fd22b1337c6e'
};
for (const [name, digest] of Object.entries(hashes)) assert.equal(
    sha256((await readFile(join(results, name), 'utf8')).replaceAll('\r\n', '\n')), digest, 'Locked artifact changed: ' + name);
const locked = await read(join(results, 'stage3-locked-holdout.json'));
assert.equal(locked.status, 'completed');
assert.deepEqual(locked.protocol, protocol);
const cacheRoot = join(root, '.cache/bench/stage5');
await mkdir(cacheRoot, {recursive: true});
const receiptPath = join(cacheRoot, 'fast-completed.json');
const names = Object.keys(locked.datasets);
const keyOf = row => row.dataset + '/' + row.id;
const exam = new Map(locked.rows.map(r => [keyOf(r), r]));
assert.equal(exam.size, 1135);
const artifacts = {locks: hashes, platform: process.platform, arch: process.arch, node: process.version, cpu: cpus()[0]?.model};
if (!values['report-only'] && !values['peers-only']) {
    const start = new Date().toISOString();
    const base = process.env.MEMORY_LLM_URL || 'http://127.0.0.1:11971/v1';
    assert.ok(['localhost','127.0.0.1','[::1]'].includes(new URL(base).hostname), 'The local leaderboard requires a loopback Ollama');
    const models = await connectModels({MEMORY_LLM_URL: base, MEMORY_JUDGE_URL: base, MEMORY_EMBED_URL: base});
    for (const phase of ['answer','judge','embed']) {
        const actual = models.metadata[phase], expected = locked.models[phase];
        for (const key of ['requestedModel','digest','ollamaVersion','requestParams']) assert.deepEqual(actual[key], expected[key],
            'Frozen ' + phase + ' ' + key + ' mismatch. Start Ollama 0.40.5 with the pinned models.');
    }
    const prior = {datasets: {longmemeval: {devIds: (await read(join(results, 'stage1-ablation.json'))).datasets.longmemeval.devIds}}};
    const embedKey = sha256(JSON.stringify(models.metadata.embed));
    const vectorDb = join(root, '.cache/bench', 'embedding-' + embedKey + '.sqlite');
    const vectors = await openEmbeddings(models, vectorDb, 96);
    const qaCache = new SQLiteAdapter(join(cacheRoot, 'qa.sqlite'));
    const source = await fastSources('bench/compare-oss.mjs');
    const runKey = sha256(JSON.stringify([source, hashes, models.metadata, process.version]));
    const directory = join(cacheRoot, runKey);
    await mkdir(directory, {recursive: true});
    const rows = [], scopes = [];
    const priorRun = await read(receiptPath).catch(e=>{if(e.code!=='ENOENT')throw e;});
    try {
        for (const name of names) {
            const data = await readExamDataset(name, 'holdout', prior, false);
            const loaded = [...data.scopes], questions = loaded.flatMap(s => s.questions);
            const qa = name === 'locomo' ? stratify(questions, locomoCategories, q => q.category, q => q.id, qaSeed, 45).selected : questions;
            const qaIds = new Set(qa.map(q => q.id));
            assert.equal(qaIds.size, locked.datasets[name].qaQuota.selected);
            for (const scope of loaded) {
                const path = join(directory, sha256(JSON.stringify([name, scope.id, scope.events, scope.questions])) + '.json');
                let item = values.resume ? await read(path).catch(e => { if (e.code !== 'ENOENT') throw e; }) : undefined;
                if (!item) {
                    vectors.beginScope();
                    item = await fastScope(name, scope, models, vectors, qaIds, cacheRoot);
                    await writeJson(path, item);
                }
                for (const row of item.rows) {
                    const priorRow = exam.get(keyOf(row));
                    assert.equal(priorRow?.question, row.question);
                    assert.deepEqual(priorRow.gold, row.gold);
                    assert.equal(priorRow.reference, row.reference);
                    assert.equal(row.methods.Fast.qa, priorRow.methods['S3-C'].qa !== false);
                    rows.push(row);
                }
                const {rows: _, ...cost} = item;
                scopes.push(cost);
                if (scopes.length % 10 === 0 || scopes.length <= 5) console.error(new Date().toISOString(), 'retrieved', scopes.length, rows.length);
            }
        }
        assert.equal(rows.length, exam.size);
        assert.equal(new Set(rows.map(keyOf)).size, exam.size);
        await evaluateQA(rows, ['Fast'], models, qaCache);
        assert.equal(rows.filter(r => typeof r.methods.Fast.judged === 'boolean').length, 373);
        assert.deepEqual(await fastSources('bench/compare-oss.mjs'),source,'Release code changed during the Fast run');
        function qaIdentity(scored) {
            return sha256(JSON.stringify(scored.filter(r=>r.methods.Fast.qa!==false).map(r=>{
                const t=r.methods.Fast;
                return [r.dataset,r.id,answerMessages(r,t),t.answer,judgeMessages(r,t.answer.text),t.judge,t.strict,t.judged];
            })));
        }
        const qaSha256=qaIdentity(rows);
        let verifiedEarlierQA;
        if(priorRun && qaIdentity(priorRun.rows)===qaSha256 &&
            ['answer','judge'].every(p=>priorRun.models[p].digest===models.metadata[p].digest &&
                JSON.stringify(priorRun.models[p].requestParams)===JSON.stringify(models.metadata[p].requestParams))) {
            const totals=Object.fromEntries(['answer','judge'].map(phase=>[phase,
                Object.fromEntries(['calls','inputTokens','outputTokens'].map(k=>[k,
                    priorRun.rows.reduce((n,r)=>n+(r.methods.Fast[phase+'Usage']?.[k]??0),0)]))]));
            verifiedEarlierQA=priorRun.verifiedEarlierQA ?? {start:priorRun.start,finishedAt:priorRun.finishedAt,
                runKey:priorRun.runKey,qaSha256,totals};
        }
        await writeJson(receiptPath, {start, finishedAt: new Date().toISOString(), models: models.metadata, scopes, rows,
            runKey, source, artifacts, qaSha256,verifiedEarlierQA,vectorDbInitialRows: vectors.initialRows, embeddingUsage: vectors.usage});
    } finally {
        vectors.close();
        await qaCache.close();
    }
}
const {finishLeaderboard} = await import('./stage5-report.mjs');
await finishLeaderboard({locked, fast: await read(receiptPath), artifacts, cacheRoot, cachedPeers: values['report-only'] || values['fast-only']});
