import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {checkpoint, hostedClient, official} from '../bench/stage6-public-io.mjs';

const exec = promisify(execFile);
const denyFetch = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = () => { process.exit(95) }');
const invoke = (...args) => exec(process.execPath, ['--import', denyFetch, 'bench/stage7-public-hyper-v2.mjs', ...args],
    {env: {...process.env, OPENAI_API_KEY: ''}, windowsHide: true, timeout: 30_000});

test('Stage 7 offline preflight exercises both presets without network access or a key', async () => {
    const {stdout} = await invoke('--preflight', '--readers', 'gpt-5-mini,gpt-4o', '--reasoning-effort', 'high');
    const report = JSON.parse(stdout);
    assert.equal(report.offline, true);
    assert.equal(report.externalRequests, 0);
    assert.equal(report.inputsReady, report.missing.length === 0);
    assert.deepEqual(report.official, official);
    assert.deepEqual(report.readers, ['gpt-5-mini', 'gpt-4o']);
    assert.equal(report.reasoningEffort, 'high');
    assert.deepEqual(report.tracks.map(t => [t.track, t.fixture.observations]), [['hyper-v2', 2], ['fast-v3', 0]]);
    for (const {fixture, budgetTokens} of report.tracks) {
        assert.equal(fixture.l2Excerpts, 2);
        assert.ok(fixture.tokens > 0 && fixture.tokens <= budgetTokens);
        assert.ok(fixture.ledger.sections.includes('sum'));
        assert.equal(fixture.billingChecks, 2);
    }
});

test('Stage 7 rejects either altered evaluator script, unsupported flags and a paid run without credentials', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ulm-stage7-pin-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    for (const name of Object.keys(official.hashes)) {
        const file = join(dir, name);
        await writeFile(file, '# altered');
        await assert.rejects(invoke('--preflight', '--official-dir', dir), e => e.stderr.includes('SHA-256 mismatch: ' + name));
        await rm(file);
    }
    await assert.rejects(invoke('--preflight', '--reasoning-effort', 'low'), /medium or high/);
    await assert.rejects(invoke('--preflight', '--track', 'fast-v2'), /Unknown public track/);
    await assert.rejects(invoke('--track', 'fast-v3'), /OPENAI_API_KEY/);
});

test('Stage 7 high-effort retries preserve the token budget and charge both paid responses', async t => {
    const db = checkpoint(':memory:');
    t.after(() => db.close());
    const caps = [];
    const submit = hostedClient({key: 'offline', run: 'test', db, concurrency: 1, signal: new AbortController().signal,
        backoffMs: 0, readerRetryCap: 8192, fetcher: async (_, init) => {
            caps.push(JSON.parse(init.body).max_completion_tokens);
            return Response.json({choices: [{message: {content: caps.length === 1 ? '' : 'yes'}}],
                usage: {prompt_tokens: 24, completion_tokens: 8192}});
        }});
    await submit('reader/gpt-5-mini-high', 'chat/completions', {model: 'fixture', max_completion_tokens: 8192});
    assert.deepEqual(caps, [8192, 8192]);
    assert.equal(db.report('test')[0].outputTokens, 16384);
});
