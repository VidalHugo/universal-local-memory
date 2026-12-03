import assert from 'node:assert/strict';
import {readFile, open} from 'node:fs/promises';
import {join} from 'node:path';
import {datasets, loadDataset, longmemCategories, longmemCategory, longmemScope} from './data.mjs';
import {fileHash, root, sha256, sourceManifest} from './files.mjs';
import {decision} from '../src/core/abstention.mjs';

export const read = path => readFile(path, 'utf8').then(JSON.parse);
export const qaSeed = 'stage1-dev-qa-v1';
export const holdoutSeed = 'stage3-locked-longmemeval-s-v1';
export const protocol = {k: 10, budgetTokens: 2000, qaSeed, holdoutSeed, locomoQaPerCategory: 45,
    longmemPerCategory: 20, splitSeedVersion: 1, contextTokenizer: 'o200k_base', workers: 6};
export const results = join(root, 'bench/results');
export const freezePath = join(results, 'stage3-freeze.json');
export const devPath = join(results, 'stage3-dev-ablation.json');
export const lockedPath = join(results, 'stage3-locked-holdout.json');

export async function fingerprint() {
    const {files} = await sourceManifest();
    for (const path of ['src/adapters/qwen-reranker-server.py','bench/local-ollama.ps1','bench/stage3-local.ps1',
        'bench/stage3-public.ps1','bench/fixtures/bitemporal-updates.json','bench/fixtures/zh-paraphrases.json']) {
        files[path] = await fileHash(join(root, path));
    }
    const ordered = Object.fromEntries(Object.entries(files).sort(([a],[b]) => a.localeCompare(b, 'en')));
    return {files: ordered, sha256: sha256(JSON.stringify(ordered))};
}

export async function exclusiveJson(path, data) {
    const handle = await open(path, 'wx');
    try { await handle.writeFile(JSON.stringify(data, null, 2) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
}

export function stratify(rows, categories, categoryOf, idOf, seed, cap) {
    const byCategory = Map.groupBy(rows, categoryOf);
    const selected = [], counts = {};
    for (const category of categories) {
        const group = byCategory.get(category) ?? [];
        const ranked = group.map(row => ({row, hash: sha256(seed + '\0' + idOf(row))}))
            .sort((a,b) => a.hash.localeCompare(b.hash));
        const take = ranked.slice(0, cap);
        selected.push(...take.map(r => r.row));
        counts[category] = {available: group.length, requested: cap, selected: take.length};
    }
    assert.equal(new Set(selected.map(idOf)).size, selected.length);
    return {selected, counts};
}

export async function readExamDataset(name, mode, prior, noFutureCutoff) {
    if (name !== 'longmemeval') return loadDataset(name, 'holdout');
    const spec = datasets[name], path = join(root, spec.file);
    assert.equal(await fileHash(path), spec.sha256);
    const rows = await read(path);
    const devIds = new Set(prior.datasets.longmemeval.devIds);
    assert.equal(devIds.size, 63);
    assert.equal(new Set(rows.map(r => r.question_id)).size, 500);
    const pool = rows.filter(r => !devIds.has(r.question_id));
    assert.equal(pool.length, 437);
    const {selected, counts} = mode === 'public' ? {selected: rows} :
        stratify(pool, longmemCategories, longmemCategory, r => r.question_id, holdoutSeed, protocol.longmemPerCategory);
    if (mode !== 'public') assert.ok(selected.every(row => !devIds.has(row.question_id)));
    return {manifest: {split: mode, sha256: spec.sha256, seed: holdoutSeed, counts, noFutureCutoff,
        available: pool.length, selectedIds: selected.map(row => row.question_id)},
    scopes: selected.map(row => longmemScope(row, devIds.has(row.question_id) ? 'dev' : 'holdout', {noFutureCutoff}))};
}

// Decode only allowlisted Dev rows from the historical mixed-split report.
export async function originalLongmemTrials(ids) {
    const bytes = await readFile(join(results,'stage0-baseline.json'));
    const start = bytes.indexOf('"rows": [');
    assert.ok(start>=0);
    return new Map(ids.map(id=>{
        const offset = bytes.indexOf('\n    {\n      "id": '+JSON.stringify(id)+',',start);
        assert.ok(offset>=0);
        const end = bytes.indexOf('\n    }',offset+6);
        const row = JSON.parse(bytes.subarray(offset,end+6));
        assert.ok(row.id===id && row.dataset==='longmemeval' && row.split==='dev');
        return [id,row.methods];
    }));
}

export function abstentionMetrics(rows, method, gateOnly = false) {
    let tp = 0, fp = 0, positives = 0, negatives = 0;
    for (const row of rows) {
        const trial = row.methods[method];
        if (!trial || trial.qa === false) continue;
        const refuses = gateOnly ? trial.gate?.shouldAbstain === true : isRefusal(trial.answer?.text);
        if (row.abstention) { positives++; if (refuses) tp++; }
        else { negatives++; if (refuses) fp++; }
    }
    return {tp, fp, positives, negatives, precision: tp+fp ? tp/(tp+fp) : null,
        falseAbstentionRate: negatives ? fp/negatives : null, recall: positives ? tp/positives : null};
}

// The reader is explicitly instructed to use these English or Chinese refusal forms.
export const isRefusal = text => /^\s*(?:(?:there (?:is|isn't)\s+)?(?:not enough|insufficient|no (?:relevant )?)\s*information|信息不足|没有足够的信息|无法(?:确定|判断)|根据.{0,16}(?:无法确定|信息不足))/iu.test(text ?? '');

export function selectThreshold(rows) {
    assert.ok(rows.length && rows.every(r => r.split === 'dev'));
    const trials = rows.filter(r => r.methods['S3-B'].qa !== false);
    const positives = trials.filter(r => r.abstention).length;
    const negatives = trials.length - positives;
    assert.ok(positives && negatives);
    const grid = Array.from({length: 20}, (_, i) => Number((i*0.05).toFixed(2)));
    const controls = [0.25,0.35,0.45,0.55,0.65,0.75,0.85,1];
    const ownership = [[1.01,1.01],[0.45,0.85],[0.6,0.85],[0.6,0.95],[0.75,0.95]];
    const curve = ownership.flatMap(([actorGap,actorSupport])=>grid.flatMap(threshold => controls.map(retryAt => {
        let fp = 0, tp = 0, gained = 0, lost = 0, finalFalse = 0, finalTrue = 0;
        for (const row of trials) {
            const trial = row.methods['S3-B'];
            const forced = decision(trial.gate,{threshold,actorGap,actorSupport});
            if (forced) { if (row.abstention) tp++; else fp++; }
            const retry = trial.gate.confidence >= retryAt && row.methods.Recheck;
            const correct = forced ? !!row.abstention : (retry || trial).judged;
            const refuses = forced || isRefusal((retry || trial).answer?.text);
            if (correct && !trial.judged) gained++;
            if (!correct && trial.judged) lost++;
            if (refuses) { if (row.abstention) finalTrue++; else finalFalse++; }
        }
        return {threshold, retryAt, actorGap, actorSupport, fp, tp, gained, lost, finalFalse, finalTrue,
            precision: tp+fp ? tp/(tp+fp) : null, falseAbstentionRate: fp/negatives};
    })));
    const eligible = curve.filter(c => c.falseAbstentionRate <= 0.04);
    const best = (eligible.length ? eligible : curve).toSorted((a,b) =>
        (b.gained-b.lost)-(a.gained-a.lost) || b.finalTrue/positives-b.finalFalse/negatives-(a.finalTrue/positives-a.finalFalse/negatives) ||
        b.tp/positives-b.fp/negatives-(a.tp/positives-a.fp/negatives) || a.threshold-b.threshold || b.retryAt-a.retryAt)[0];
    return {rule: 'maximize net Dev QA gain over B with forced false-abstention rate <=4%, break ties by final then gate balanced discrimination, then fewer interventions', positives, negatives, curve, selected: best};
}

export function applyThreshold(gate, threshold, actor = {actorGap:1.01,actorSupport:1.01}) {
    const {visibleSourceCount,topScore,subjectMatches} = gate.features;
    const reasons = gate.reasons.filter(r=>!['weak_cross_encoder_support','weak_subject_support','competing_actor_gate'].includes(r));
    if (topScore!==null && topScore<threshold) reasons.push('weak_cross_encoder_support');
    if (subjectMatches.some(s=>s.support<threshold)) reasons.push('weak_subject_support');
    if (visibleSourceCount && decision(gate,{threshold:0,...actor})) reasons.push('competing_actor_gate');
    return {...gate, ...actor, threshold, reasons, shouldAbstain:decision(gate,{threshold,...actor})};
}

export function paired(rows, current, previous) {
    let concordant = 0, gained = 0, lost = 0;
    for (const row of rows) {
        const a = row.methods[current]?.judged, b = row.methods[previous]?.judged;
        if (typeof a !== 'boolean' || typeof b !== 'boolean') continue;
        if (a === b) concordant++;
        else if (a) gained++; else lost++;
    }
    const n = gained+lost;
    let term = 2**-n, tail = term;
    for (let i=1; i<=Math.min(gained,lost); i++) { term *= (n-i+1)/i; tail += term; }
    return {pairs: concordant+n, gained, lost, exactMcNemarP: Math.min(1,2*tail)};
}

export function costs(report) {
    const sum = (rows, fn) => rows.reduce((n,r)=>n+(fn(r)??0),0);
    const byScope = Object.values(report.datasets).flatMap(dataset=>dataset.scopes);
    const writes = key => ({sqliteBytes:sum(byScope,s=>key?s[key]?.sqliteBytes:s.sqliteBytes),
        buildMs:sum(byScope,s=>key?s[key]?.writeMs:s.writeMs),
        logicalEmbeddingInputs:sum(byScope,s=>key?s[key]?.embedding.items:s.embedding.items)});
    return {stage3Write:writes(),rawWrite:writes('raw'),sharedExtractor:report.extractionPrewarm,assistedReflection:report.assistedUsage,
        sharedEmbedding:report.embedding,measuredReranker:report.reranker.end,
        arms:Object.fromEntries(report.arms.map(arm=>{
            const trials=report.rows.map(r=>r.methods[arm]), qa=trials.filter(t=>t.qa!==false);
            const tokens=key=>({input:sum(qa,t=>t[key]?.inputTokens),output:sum(qa,t=>t[key]?.outputTokens)});
            return [arm,{qa:qa.length,contextTokens:sum(qa,t=>t.context.tokens),
                meanQaContextTokens:sum(qa,t=>t.context.tokens)/qa.length,
                answer:tokens('answerUsage'),judge:tokens('judgeUsage'),
                evidenceRetrievalShared:arm.startsWith('S3-'),historicalLedger:arm.startsWith('S2-')}];
        }))};
}
