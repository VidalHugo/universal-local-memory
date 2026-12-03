import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {datasets} from './data.mjs';
import {fileHash, root, sha256, writeJson} from './files.mjs';
import {freezePath, read, results} from './stage3-protocol.mjs';

const revision = '9e0b455f4ef0e2ab8f2e582289761153549043fc';
const scripts = {
    'evaluate_qa.py': 'ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251',
    'print_qa_metrics.py': 'e9283933a0cefb7a0ded7365e436ae3d1be5aac41853325e6155d83bf07607f0'
};
const model = 'gpt-4o-2024-08-06';
const suffix = '.eval-results-gpt-4o';
const jsonLines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const cache = join(root, '.cache/bench/stage3-official');
async function fetchScript(name) {
    const path = join(cache, name);
    const existing = await readFile(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!existing || sha256(existing) !== scripts[name]) {
        const response = await fetch('https://raw.githubusercontent.com/xiaowu0162/LongMemEval/' + revision + '/src/evaluation/' + name);
        assert.ok(response.ok, 'Evaluator download failed: ' + response.status);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(sha256(bytes), scripts[name], 'Unexpected upstream evaluator contents');
        await writeFile(path, bytes);
    }
    return path;
}
function parseLines(text, recoverTail = false) {
    const lines = text.split('\n');
    return lines.flatMap((line, i) => {
        if (!line.trim()) return [];
        try { return [JSON.parse(line)]; }
        catch (e) { if (recoverTail && i === lines.length - 1) return []; throw e; }
    });
}

const [reader, python] = process.argv.slice(2);
assert.ok(['gpt-5-mini','gpt-4o'].includes(reader) && python);
const base = join(results, 'stage3-public-' + reader);
const report = await read(base + '.json'), freeze = await read(freezePath);
assert.ok(report.status === 'completed' && report.mode === 'public' && report.noFutureCutoff === true);
assert.equal(report.sourceSha256, freeze.sourceSha256, 'Public answers differ from the frozen source');
assert.equal(report.models.answer.requestedModel, reader);
const hypotheses = parseLines(await readFile(base + '.jsonl', 'utf8'));
const byId = new Map(hypotheses.map(row => [row.question_id, row.hypothesis]));
assert.ok(hypotheses.length === 500 && byId.size === 500 && report.rows.length === 500, 'Expected 500 distinct public answers');
assert.equal(new Set(report.rows.map(r => r.id)).size, 500);
for (const row of report.rows) {
    const answer = byId.get(row.id);
    assert.ok(typeof answer === 'string' && answer.trim() && answer === row.methods['S3-C'].answer.text,
        'Missing or mismatched answer: ' + row.id);
}
const referencePath = join(root, datasets.longmemeval.file);
assert.equal(await fileHash(referencePath), datasets.longmemeval.sha256);
// These are exactly the four reference fields read by the pinned evaluator.
const refs = (await read(referencePath)).map(({question_id, question_type, question, answer}) =>
    ({question_id, question_type, question, answer}));
assert.ok(refs.length === 500 && new Set(refs.map(r => r.question_id)).size === 500 && refs.every(r => byId.has(r.question_id)));
const key = sha256(JSON.stringify([revision, scripts, model, datasets.longmemeval.sha256, await fileHash(base + '.jsonl')]));
const directory = join(cache, key);
await mkdir(directory, {recursive: true});
const ref = join(directory, 'references.json');
await writeJson(ref, refs);
const labels = new Map();
function collect(rows) {
    for (const row of rows) {
        assert.ok(byId.has(row.question_id) && byId.get(row.question_id) === row.hypothesis);
        assert.ok(row.autoeval_label?.model === model && typeof row.autoeval_label.label === 'boolean', 'Invalid official label');
        const prior = labels.get(row.question_id);
        if (prior) assert.deepEqual(row, prior, 'Conflicting cached labels');
        labels.set(row.question_id, row);
    }
}
for (const name of await readdir(directory)) if (name.endsWith(suffix)) {
    collect(parseLines(await readFile(join(directory,name), 'utf8'), true));
}
const pythonOptions = {cwd: directory, windowsHide: true, stdio: 'inherit', timeout: 15 * 60_000,
    env: {...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', OPENAI_BASE_URL: 'https://api.openai.com/v1'}};
const evaluate = await fetchScript('evaluate_qa.py');
const metrics = await fetchScript('print_qa_metrics.py');
const pending = hypotheses.filter(row => !labels.has(row.question_id));
for (let i = 0; i < pending.length; i += 20) {
    const batch = pending.slice(i, i + 20);
    const hyp = join(directory, 'batch-' + randomUUID() + '.jsonl');
    await writeFile(hyp, jsonLines(batch));
    execFileSync(python, [evaluate, 'gpt-4o', hyp, ref], pythonOptions);
    const scored = parseLines(await readFile(hyp + suffix, 'utf8'));
    assert.deepEqual(scored.map(x => x.question_id), batch.map(x => x.question_id), 'Incomplete grading batch');
    collect(scored);
    console.log('Official labels:', labels.size, '/ 500');
}
assert.equal(labels.size, 500);
const scored = hypotheses.map(row => labels.get(row.question_id));
const out = base + '.jsonl' + suffix;
const temporary = out + '.' + randomUUID() + '.tmp';
await writeFile(temporary, jsonLines(scored));
await rename(temporary, out);
execFileSync(python, [metrics, out, ref], pythonOptions);
const rate = rows => ({correct: rows.filter(row => labels.get(row.question_id).autoeval_label.label).length, total: rows.length});
const tasks = Object.fromEntries([...Map.groupBy(refs, row => row.question_type)].map(([task, rows]) => [task, rate(rows)]));
await writeJson(base + '-scores.json', {reader, evaluator: model, revision, scripts, sourceSha256: report.sourceSha256,
    hypothesesSha256: await fileHash(base + '.jsonl'), labelsSha256: await fileHash(out),
    noFutureCutoff: true, overall: rate(refs), tasks, abstention: rate(refs.filter(row => row.question_id.includes('_abs'))),
    taskAveragedAccuracy: Object.values(tasks).reduce((acc,v) => acc + v.correct / v.total, 0) / Object.keys(tasks).length});
