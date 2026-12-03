import assert from 'node:assert/strict';
import test from 'node:test';
import {checkpoint, hostedClient} from '../bench/stage6-public-io.mjs';

test('public observer sums paid empty responses across retries and counts transport attempts', async t => {
    const db = checkpoint(':memory:');
    t.after(() => db.close());
    const requests = [];
    const fetcher = async (_, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        if (requests.length === 1) return new Response('busy', {status: 429});
        return Response.json({choices: [{message: {content: requests.length === 2 ? '' : '{"observations":[]}'}}],
            usage: {prompt_tokens: 20, completion_tokens: 4, prompt_tokens_details: {cached_tokens: 8}}});
    };
    const call = hostedClient({key: 'fixture', db, run: 'retry', concurrency: 1,
        signal: new AbortController().signal, fetcher, backoffMs: 0});
    const reply = await call('observer', 'chat/completions', {model: 'fixture', max_completion_tokens: 96});
    assert.deepEqual(reply.observerUsage, {attempts: 3, inputTokens: 40, outputTokens: 8, cachedInputTokens: 16});
    assert.equal(db.report('retry')[0].calls, 2);
    assert.equal(requests[0].max_completion_tokens, 96);
    assert.ok(requests[2].max_completion_tokens > 96);
});
