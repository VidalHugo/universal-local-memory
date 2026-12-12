import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {fileHash, sha256, writeJson} from './files.mjs';

const exec = promisify(execFile);
export const judgeModel = 'gpt-4o-2024-08-06';
export const embeddingModel = 'text-embedding-3-small';
export const observerModel = 'gpt-4o-mini-2024-07-18';
export const official = {
    revision: '9e0b455f4ef0e2ab8f2e582289761153549043fc',
    hashes: {'evaluate_qa.py': 'ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251',
        'print_qa_metrics.py': 'e9283933a0cefb7a0ded7365e436ae3d1be5aac41853325e6155d83bf07607f0'}
};
export async function verifyOfficial(directory) {
    for (const [name, expected] of Object.entries(official.hashes)) {
        assert.equal(await fileHash(join(directory, name)), expected, 'Official script SHA-256 mismatch: ' + name);
    }
}

export async function pool(items, width, worker) {
    const output = [];
    let at = 0, failure;
    await Promise.all(Array.from({length: Math.min(items.length, width)}, async () => {
        while (!failure && at < items.length) {
            const i = at++;
            try { output[i] = await worker(items[i], i); }
            catch (error) { failure ??= error; }
        }
    }));
    if (failure) throw failure;
    return output;
}

// The frozen Stage 5 vector DB is read-only. New query expansions use a second
// cache. A missing original passage is an integrity failure, never a paid write.
export function frozenVectors(path) {
    const db = new DatabaseSync(path, {readOnly: true});
    const read = db.prepare('SELECT vector FROM embeddings WHERE key = ?');
    return {
        rows: db.prepare('SELECT count(*) AS n FROM embeddings').get().n,
        get(text) {
            const row = read.get(sha256(text));
            if (!row) return;
            assert.equal(row.vector.byteLength, 1536 * 4, 'Expected 1536 float32 dimensions');
            return new Float32Array(Uint8Array.from(row.vector).buffer);
        },
        close: () => db.close()
    };
}

export function checkpoint(path) {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS cache ' +
        '(scope TEXT, key TEXT, json TEXT NOT NULL, PRIMARY KEY(scope,key)) WITHOUT ROWID; ' +
        'CREATE TABLE IF NOT EXISTS charges (run TEXT, phase TEXT, model TEXT, input INTEGER, cached INTEGER, output INTEGER); ' +
        'CREATE INDEX IF NOT EXISTS charges_run ON charges(run,phase)');
    const get = db.prepare('SELECT json FROM cache WHERE scope=? AND key=?');
    const save = db.prepare('INSERT INTO cache VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET json=excluded.json');
    const charge = db.prepare('INSERT INTO charges VALUES (?,?,?,?,?,?)');
    const report = db.prepare('SELECT phase,model,count(*) as calls,sum(input) as inputTokens,sum(cached) as cachedInputTokens,' +
        'sum(output) as outputTokens FROM charges WHERE run=? GROUP BY phase,model ORDER BY phase,model');
    return {
        get(scope, key) { const row = get.get(scope, key); return row && JSON.parse(row.json); },
        put(scope, key, value) { save.run(scope, key, JSON.stringify(value)); },
        charge(run, phase, model, usage) {
            assert.ok(Number.isSafeInteger(usage?.prompt_tokens), 'Provider omitted input token usage');
            charge.run(run, phase, model, usage.prompt_tokens, usage.prompt_tokens_details?.cached_tokens ?? 0,
                usage.completion_tokens ?? 0);
        },
        report: run => report.all(run),
        close: () => db.close()
    };
}

export function hostedClient({key, db, run, concurrency, signal, fetcher = fetch, backoffMs = 1000, readerRetryCap = 4096}) {
    let available = concurrency;
    const waiting = [];
    async function request(phase, route, payload) {
        if (available) available--; else await new Promise(resolve => waiting.push(resolve));
        const usage = {attempts: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0};
        try {
            const body = {...payload};
            for (let attempt = 0; attempt < 6; attempt++) {
                signal.throwIfAborted();
                let wait = backoffMs * 2 ** attempt, response;
                usage.attempts++;
                try {
                    response = await fetcher('https://api.openai.com/v1/' + route, {method: 'POST',
                        headers: {'content-type': 'application/json', authorization: 'Bearer ' + key},
                        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)])});
                } catch (error) {
                    signal.throwIfAborted();
                    if (attempt === 5) throw error;
                }
                if (response?.ok) {
                    const result = await response.json();
                    db.charge(run, phase, body.model, result.usage);
                    usage.inputTokens += result.usage.prompt_tokens;
                    usage.outputTokens += result.usage.completion_tokens ?? 0;
                    usage.cachedInputTokens += result.usage.prompt_tokens_details?.cached_tokens ?? 0;
                    if (route === 'embeddings' || result.choices?.[0]?.message?.content?.trim()) {
                        return phase === 'observer' ? {...result, observerUsage: usage} : result;
                    }
                    if (body.max_completion_tokens) body.max_completion_tokens =
                        Math.min(phase === 'observer' ? 8192 : readerRetryCap, payload.max_completion_tokens * (attempt + 2));
                } else if (response) {
                    if (response.status !== 429 && response.status < 500) {
                        throw new Error(body.model + ' HTTP ' + response.status + ': ' + await response.text());
                    }
                    wait = Math.max(wait, Number(response.headers.get('retry-after')) * 1000 || 0);
                    await response.body?.cancel();
                }
                if (attempt < 5) await delay(wait, undefined, {signal});
            }
            throw new Error('No usable response after six attempts from ' + body.model);
        } catch (error) {
            throw Object.assign(error, {usage});
        } finally {
            if (waiting.length) waiting.shift()(); else available++;
        }
    }
    return request;
}

export async function writeLines(path, rows) {
    const temporary = path + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    await rename(temporary, path);
}

// The official evaluator constructs its own OpenAI client. A run-owned,
// authenticated loopback transport preserves its request, response and labels
// while allowing token accounting, empty-response retries and durable resumption.
async function judgeTransport(complete) {
    const secret = randomUUID();
    const server = createServer(async (req, res) => {
        try {
            if (req.method !== 'POST' || req.url !== '/v1/chat/completions' ||
                req.headers.authorization !== 'Bearer ' + secret) { res.writeHead(403).end(); return; }
            const chunks = [];
            let bytes = 0;
            for await (const chunk of req) {
                bytes += chunk.length;
                assert.ok(bytes <= 1024 * 1024, 'Excessive official judge request');
                chunks.push(chunk);
            }
            const payload = JSON.parse(Buffer.concat(chunks));
            assert.equal(payload.model, judgeModel);
            const answer = await complete(payload);
            res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(answer));
        } catch (error) {
            // Report a terminal provider error without the SDK silently issuing
            // another paid request. The official script then exits on timeout
            // or can be stopped immediately by grade()'s shared abort signal.
            res.writeHead(400, {'content-type': 'application/json'}).end(JSON.stringify({error: {message: error.message}}));
            server.emit('judgeFailure', error);
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {server, secret, url: 'http://127.0.0.1:' + server.address().port + '/v1',
        close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })};
}

export async function grade({predictions, references, directory, officialDir, python, workers, complete, signal}) {
    await mkdir(directory, {recursive: true});
    const referencePath = join(directory, 'references.json');
    await writeJson(referencePath, references);
    const local = await judgeTransport(complete);
    const failure = new AbortController();
    local.server.once('judgeFailure', error => failure.abort(error));
    const env = {...process.env, OPENAI_BASE_URL: local.url, OPENAI_API_KEY: local.secret,
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1'};
    const options = {cwd: directory, windowsHide: true, env, timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024,
        signal: AbortSignal.any([failure.signal, signal])};
    const batches = [];
    for (let i = 0; i < predictions.length; i += 20) batches.push(predictions.slice(i, i + 20));
    try {
        const groups = await pool(batches, workers, async (batch, i) => {
            const path = join(directory, 'batch-' + i + '.jsonl');
            await writeLines(path, batch);
            await exec(python, [join(officialDir, 'evaluate_qa.py'), 'gpt-4o', path, referencePath], options);
            const labels = (await readFile(path + '.eval-results-gpt-4o', 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
            assert.equal(batch.length, labels.length);
            labels.forEach((row, j) => {
                assert.equal(row.question_id, batch[j].question_id);
                assert.equal(row.hypothesis, batch[j].hypothesis);
                assert.equal(row.autoeval_label.model, judgeModel);
                assert.equal(typeof row.autoeval_label.label, 'boolean');
            });
            return labels;
        });
        const labels = groups.flat(), path = join(directory, 'all.eval-results-gpt-4o');
        await writeLines(path, labels);
        const metrics = await exec(python, [join(officialDir, 'print_qa_metrics.py'), path, referencePath], options);
        return {labels, stdout: metrics.stdout.trim()};
    } catch (error) {
        throw failure.signal.reason ?? error;
    } finally { await local.close(); }
}
