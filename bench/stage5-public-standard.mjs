import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import {mkdir, readdir, readFile, writeFile, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs, promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {SQLiteAdapter} from '../src/core/node.mjs';
import {datasets} from './data.mjs';
import {root, fileHash, sha256, writeJson} from './files.mjs';
import {read, results} from './stage3-protocol.mjs';

const execFileAsync = promisify(execFile);
const {values} = parseArgs({options: {
    readers: {type: 'string', default: 'gpt-4o,gpt-5-mini'},
    python: {type: 'string'}
}});

const snapshots = {
    'gpt-4o': {model: 'gpt-4o-2024-08-06', params: {max_tokens: 512, temperature: 0}},
    'gpt-5-mini': {model: 'gpt-5-mini-2025-08-07', params: {max_completion_tokens: 1536, reasoning_effort: 'low'}}
};
const selectedReaders = values.readers.split(',').map(s => s.trim()).filter(Boolean);
for (const r of selectedReaders) assert.ok(snapshots[r], 'Unsupported reader: ' + r);

const api = 'https://api.openai.com/v1';
const judge = 'gpt-4o-2024-08-06';
const cache = join(root, '.cache/bench/stage5-public');
const pyExe = values.python || join(cache, 'venv/Scripts/python.exe');
assert.ok(process.env.OPENAI_API_KEY, 'OPENAI_API_KEY is required');

const scopeDirs = (await readdir(cache, {withFileTypes: true}))
    .filter(d => d.isDirectory() && d.name.startsWith('scopes-')).map(d => d.name);
assert.ok(scopeDirs.length > 0, 'Run public-leaderboard.ps1 first to cache the 500 retrieved scopes');
const scopeDir = join(cache, scopeDirs[0]);
const refs = join(scopeDir, 'references.json');
const data = await read(join(root, datasets.longmemeval.file));
assert.equal(data.length, 500);

const baselineScore = await read(join(results, 'stage5-public-gpt-4o-scores.json'));
const items = [];
const contexts = [];
for (const raw of data) {
    const item = await read(join(scopeDir, sha256(raw.question_id) + '.json'));
    const r = item.rows[0];
    assert.equal(r.id, raw.question_id);
    items.push(r);
    contexts.push([r.id, sha256(r.methods.Fast.context.layered)]);
}
const contextSetSha256 = sha256(JSON.stringify(contexts));
assert.equal(contextSetSha256, baselineScore.contextSetSha256,
    'Retrieved contexts must match the exact 500 Fast contexts byte-for-byte');
console.error(new Date().toISOString(), 'verified 500 identical Fast contexts:', contextSetSha256);

const systemPrompt =
    'You are a helpful AI assistant answering a user question using retrieved excerpts from past conversations. ' +
    'Each excerpt includes its conversation timestamp and speaker. ' +
    'Use the retrieved excerpts as primary evidence and respect timestamps (for state updates, prefer the latest valid state as of the reference time; for relative dates, anchor them to the excerpt timestamp). ' +
    'When the user asks for recommendations, ideas, or advice, personalize your suggestions using any relevant preferences, interests, or background mentioned in the excerpts. ' +
    'Only say you do not have enough information when the question asks for a specific personal fact or past event that is genuinely absent from the excerpts.';

function buildMessages(row) {
    return [
        {role: 'system', content: systemPrompt},
        {role: 'user', content: 'Retrieved conversation excerpts:\n' + row.methods.Fast.context.layered +
            '\n\nReference time: ' + new Date(row.questionTime).toISOString() +
            '\nUser question: ' + row.question}
    ];
}

async function mapPool(list, concurrency, worker) {
    const out = new Array(list.length);
    let cursor = 0;
    const runners = Array.from({length: Math.min(concurrency, list.length)}, async () => {
        while (cursor < list.length) {
            const idx = cursor++;
            out[idx] = await worker(list[idx], idx);
        }
    });
    const settled = await Promise.allSettled(runners);
    const err = settled.find(s => s.status === 'rejected');
    if (err) throw err.reason;
    return out;
}

async function chatOnce(model, params, messages) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const currentParams = {...params};
        if (attempt > 0 && currentParams.max_completion_tokens) {
            currentParams.max_completion_tokens = Math.min(4096, currentParams.max_completion_tokens * (attempt + 1));
        }
        const res = await fetch(api + '/chat/completions', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY},
            body: JSON.stringify({model, messages, ...currentParams}),
            signal: AbortSignal.timeout(180_000)
        });
        if (res.status === 429 || res.status >= 500) {
            await res.body?.cancel();
            await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
            continue;
        }
        if (!res.ok) throw new Error('OpenAI chat failed HTTP ' + res.status + ': ' + await res.text());
        const body = await res.json();
        const text = (body.choices?.[0]?.message?.content ?? '').trim();
        if (text) return {text, finishReason: body.choices?.[0]?.finish_reason ?? null, usage: body.usage ?? null};
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
    throw new Error('Empty reply after retries for model ' + model);
}

const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const pyOpts = script => ({cwd: scopeDir, windowsHide: true, timeout: script === 'evaluate_qa.py' ? 20 * 60_000 : 60_000,
    env: {...process.env, PYTHONUTF8: '1', OPENAI_BASE_URL: api}});

const summaries = [];
for (const reader of selectedReaders) {
    const {model, params} = snapshots[reader];
    console.error(new Date().toISOString(), 'standard-reader start:', reader, model);
    const qaDb = new SQLiteAdapter(join(cache, 'standard-reader-' + reader + '.sqlite'));
    let done = 0;
    let totalIn = 0, totalOut = 0;
    let predictions;
    try {
        predictions = await mapPool(items, 8, async row => {
            const messages = buildMessages(row);
            const key = sha256(JSON.stringify(['std-v1', model, params, messages]));
            let hit = await qaDb.transaction('readonly', tx => tx.get('qa', 'answer', key));
            if (!hit) {
                hit = await chatOnce(model, params, messages);
                await qaDb.transaction('readwrite', tx => tx.put('qa', 'answer', key, hit));
            }
            totalIn += hit.usage?.prompt_tokens ?? 0;
            totalOut += hit.usage?.completion_tokens ?? 0;
            if (++done % 100 === 0 || done === items.length) {
                console.error(new Date().toISOString(), reader, 'answer', done + '/' + items.length);
            }
            return {question_id: row.id, hypothesis: hit.text};
        });
    } finally { await qaDb.close(); }

    const stem = join(results, 'stage5-public-standard-' + reader);
    const answers = stem + '.jsonl';
    const tmp = answers + '.' + randomUUID() + '.tmp';
    await writeFile(tmp, jsonl(predictions));
    await rename(tmp, answers);

    const state = join(scopeDir, 'standard-' + reader + '-' + sha256(jsonl(predictions)));
    await mkdir(state, {recursive: true});
    const batches = [];
    for (let i = 0; i < predictions.length; i += 20) batches.push({i, batch: predictions.slice(i, i + 20)});
    let judged = 0;
    const batchLabels = await mapPool(batches, 4, async ({i, batch}) => {
        const path = join(state, 'batch-' + i + '.jsonl');
        const scored = path + '.eval-results-gpt-4o';
        const parse = async () => (await readFile(scored, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
        const valid = list => list.length === batch.length && list.every((r, j) => r.question_id === batch[j].question_id &&
            r.hypothesis === batch[j].hypothesis && r.autoeval_label?.model === judge && typeof r.autoeval_label.label === 'boolean');
        let list = await parse().catch(() => []);
        if (!valid(list)) {
            await writeFile(path, jsonl(batch));
            await execFileAsync(pyExe, [join(cache, 'evaluate_qa.py'), 'gpt-4o', path, refs], pyOpts('evaluate_qa.py'));
            list = await parse();
            assert.ok(valid(list), 'Incomplete official grading batch');
        }
        if (++judged % 5 === 0 || judged === batches.length) {
            console.error(new Date().toISOString(), reader, 'judge', judged + '/' + batches.length);
        }
        return list;
    });
    const labels = batchLabels.flat();
    const scored = answers + '.eval-results-gpt-4o';
    await writeFile(scored, jsonl(labels));
    execFileSync(pyExe, [join(cache, 'print_qa_metrics.py'), scored, refs], {...pyOpts('print_qa_metrics.py'), stdio: 'inherit'});

    const byId = new Map(labels.map(r => [r.question_id, r.autoeval_label.label]));
    const metric = list => ({correct: list.filter(r => byId.get(r.question_id)).length, total: list.length});
    const tasks = Object.fromEntries([...Map.groupBy(data, r => r.question_type)].map(([type, list]) => [type, metric(list)]));
    const summary = {
        track: 'Stage 5 hosted Fast (standard conversational reader)',
        promptStyle: 'conversational-general-v1',
        contextSetSha256,
        matchesStrictTrackContexts: true,
        reader, model, requestParams: params, judge,
        questions: 500,
        usage: {inputTokens: totalIn, outputTokens: totalOut},
        predictionsSha256: await fileHash(answers),
        labelsSha256: await fileHash(scored),
        tasks,
        overall: metric(data),
        taskAveragedAccuracy: Object.values(tasks).reduce((n, t) => n + t.correct / t.total, 0) / Object.keys(tasks).length,
        abstention: metric(data.filter(r => r.question_id.includes('_abs')))
    };
    await writeJson(stem + '-scores.json', summary);
    summaries.push(summary);
    console.error(new Date().toISOString(), 'standard-reader done:', reader,
        summary.overall.correct + '/' + summary.overall.total,
        'macro=' + (summary.taskAveragedAccuracy * 100).toFixed(2) + '%');
}
console.table(summaries.map(s => ({
    reader: s.reader,
    overall: `${s.overall.correct}/${s.overall.total} (${(s.overall.correct / s.overall.total * 100).toFixed(1)}%)`,
    macro: `${(s.taskAveragedAccuracy * 100).toFixed(2)}%`,
    abstention: `${s.abstention.correct}/${s.abstention.total} (${(s.abstention.correct / s.abstention.total * 100).toFixed(1)}%)`
})));
