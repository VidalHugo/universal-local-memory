import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

// Use native counters for both generation and embeddings. A missing counter aborts the run.
export const hash = value => createHash('sha256').update(value).digest('hex');
export async function proceduralModels(base) {
    const origin = new URL(base);
    assert.ok(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname));
    const answer = 'qwen2.5:7b', embed = 'qwen3-embedding:0.6b', ledger = [], cache = new Map();
    async function request(path, body) {
        const response = await fetch(new URL(path, origin), body ? {method: 'POST',
            headers: {'content-type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.timeout(180000)} : {});
        if (!response.ok) throw Error(`Ollama ${path} returned ${response.status}: ${await response.text()}`);
        return response.json();
    }
    const [{models}, {version}] = await Promise.all([request('/api/tags'), request('/api/version')]);
    const digests = Object.fromEntries([answer, embed].map(name => {
        const model = models.find(row => row.name === name);
        assert.ok(model?.digest, 'Missing cached model ' + name);
        return [name, model.digest];
    }));
    async function vectors(texts) {
        const fresh = [...new Set(texts.filter(text => !cache.has(text)))];
        if (fresh.length) {
            const body = {model: embed, input: fresh, truncate: false};
            const data = await request('/api/embed', body);
            assert.ok(Number.isSafeInteger(data.prompt_eval_count) && data.prompt_eval_count > 0);
            assert.equal(data.embeddings?.length, fresh.length);
            ledger.push({kind: 'embedding', model: embed, inputs: fresh.length, requestHash: hash(JSON.stringify(body)),
                inputTokens: data.prompt_eval_count, outputTokens: 0});
            fresh.forEach((text, index) => cache.set(text, data.embeddings[index]));
        }
        return texts.map(text => cache.get(text));
    }
    const instruction = 'Instruct: Retrieve procedures for the given task.\nQuery: ';
    const encoder = {id: embed + '/' + digests[embed], passages: vectors,
        query: async text => (await vectors([instruction + text]))[0]};
    return {ledger, metadata: {version, digests, seed: 413, temperature: 0, maxCandidates: 2}, encoder,
        async generate(kind, key, {messages, schema, maxTokens = 128}) {
            const body = {model: answer, messages, stream: false, format: schema ?? 'json',
                options: {seed: 413, temperature: 0, num_ctx: 4096, num_predict: maxTokens}};
            const raw = await request('/api/chat', body);
            assert.equal(typeof raw.message?.content, 'string');
            assert.ok([raw.prompt_eval_count, raw.eval_count].every(value => Number.isSafeInteger(value) && value >= 0));
            ledger.push({kind, key, model: answer, requestHash: hash(JSON.stringify(body)), inputTokens: raw.prompt_eval_count,
                outputTokens: raw.eval_count, finishReason: raw.done_reason});
            return {text: raw.message.content, finishReason: raw.done_reason,
                usage: {inputTokens: raw.prompt_eval_count, outputTokens: raw.eval_count}};
        }};
}
