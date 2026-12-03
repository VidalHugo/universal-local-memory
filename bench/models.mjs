import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const defaults = {
    base: 'http://127.0.0.1:11434/v1', answer: 'qwen2.5:7b',
    judge: 'gemma3:4b', embed: 'qwen3-embedding:0.6b'
};
const embeddingTask = 'Given a question about prior information, retrieve relevant passages with evidence for the answer.';

function endpoint(base, route) {
    const url = new URL(base);
    assert.ok(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash,
        'Use an HTTP(S) endpoint without embedded credentials, query strings or fragments');
    const path = url.pathname.replace(/\/+$/, '');
    const defaultPath = url.hostname === 'api.deepseek.com' ? '' : '/v1';
    url.pathname = path.endsWith('/' + route) ? path : (path || defaultPath) + '/' + route;
    return url;
}

function settings(env) {
    const base = env.MEMORY_LLM_URL || defaults.base;
    const key = env.MEMORY_LLM_KEY;
    const chatBase = endpoint(base, 'chat/completions');
    chatBase.pathname = chatBase.pathname.slice(0, -'/chat/completions'.length);
    const answer = {base, model: env.MEMORY_LLM_MODEL || defaults.answer, key, digest: env.MEMORY_LLM_DIGEST};
    const judge = {base: env.MEMORY_JUDGE_URL || base, model: env.MEMORY_JUDGE_MODEL || defaults.judge,
        key: env.MEMORY_JUDGE_KEY ?? (env.MEMORY_JUDGE_URL ? undefined : key), digest: env.MEMORY_JUDGE_DIGEST};
    const embed = {base: env.MEMORY_EMBED_URL || chatBase.href, model: env.MEMORY_EMBED_MODEL || defaults.embed,
        key: env.MEMORY_EMBED_KEY ?? (env.MEMORY_EMBED_URL ? undefined : key), digest: env.MEMORY_EMBED_DIGEST};
    const rerank = env.MEMORY_RERANK_URL ? {base: env.MEMORY_RERANK_URL, model: env.MEMORY_RERANK_MODEL,
        key: env.MEMORY_RERANK_KEY, digest: env.MEMORY_RERANK_DIGEST} : null;
    return {answer, judge, embed, rerank};
}

export const emptyUsage = () => ({
    calls: 0, attempts: 0, failures: 0, inputTokens: 0, outputTokens: 0, missingInputUsage: 0,
    missingOutputUsage: 0, cachedInputTokens: 0, timeMs: 0
});

export function addUsage(total, usage) {
    for (const key of Object.keys(total)) total[key] += usage[key] ?? 0;
}

function takeTokens(target, usage, generates) {
    if (Number.isFinite(usage?.prompt_tokens)) target.inputTokens += usage.prompt_tokens;
    else target.missingInputUsage++;
    if (Number.isFinite(usage?.completion_tokens)) target.outputTokens += usage.completion_tokens;
    else if (generates) target.missingOutputUsage++;
    target.cachedInputTokens += usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0;
}

class RequestError extends Error {
    constructor(route, status) {
        super(route + ' returned HTTP ' + status);
        this.retryable = status === 408 || status === 429 || status >= 500;
    }
}

function requester({url, key, kind}, fetcher) {
    return async (payload, usage = emptyUsage()) => {
        const start = performance.now();
        usage.calls++;
        try {
            for (let attempt = 0; ; attempt++) {
                usage.attempts++;
                try {
                    const response = await fetcher(url, {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json', ...(key && {Authorization: 'Bearer ' + key})},
                        body: JSON.stringify(payload), signal: AbortSignal.timeout(180_000)
                    });
                    if (!response.ok) {
                        await response.body?.cancel();
                        throw new RequestError(kind, response.status);
                    }
                    const result = await response.json();
                    takeTokens(usage, result.usage, kind === 'answer' || kind === 'judge');
                    return result;
                } catch (error) {
                    const retryable = error instanceof RequestError ? error.retryable :
                        ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name);
                    if (attempt === 2 || !retryable) throw error;
                    await sleep(500 * 2 ** attempt);
                }
            }
        } catch (error) {
            usage.failures++;
            throw error;
        } finally {
            usage.timeMs += performance.now() - start;
        }
    };
}

function completionParams(model, hostname, maxTokens) {
    if (hostname === 'api.deepseek.com') {
        return {max_tokens: maxTokens, temperature: 0, thinking: {type: 'disabled'}};
    }
    if (hostname === 'generativelanguage.googleapis.com') {
        return {max_tokens: Math.max(maxTokens, 2048), temperature: 0, reasoning_effort: 'minimal'};
    }
    if (/^(?:gpt-5|o[134])(?:-|$)/i.test(model)) {
        return {max_completion_tokens: Math.max(maxTokens, 512),
            ...(/^gpt-5-mini(?:-|$)/i.test(model) && {reasoning_effort: 'minimal'})};
    }
    return {max_tokens: maxTokens, temperature: 0};
}

async function ollamaIdentity(url, fetcher) {
    if (!loopback.has(url.hostname)) return null;
    const read = async path => {
        const response = await fetcher(new URL(path, url.origin), {signal: AbortSignal.timeout(3000)});
        if (!response.ok) throw new Error('Unavailable Ollama metadata');
        return response.json();
    };
    try {
        const [{version}, {models}] = await Promise.all([read('/api/version'), read('/api/tags')]);
        return typeof version === 'string' && Array.isArray(models) ? {version, models} : null;
    } catch {
        return null;
    }
}

export async function connectModels(env = process.env, fetcher = fetch) {
    const config = settings(env), origins = new Map();
    const endpoints = await Promise.all(Object.entries(config).filter(([, spec]) => spec).map(async ([kind, spec]) => {
        const route = kind === 'embed' ? 'embeddings' : kind === 'rerank' ? 'rerank' : 'chat/completions';
        const url = endpoint(spec.base, route);
        if (!origins.has(url.origin)) origins.set(url.origin, ollamaIdentity(url, fetcher));
        const ollama = await origins.get(url.origin);
        const tag = ollama?.models.find(row => row.name === spec.model || row.name === spec.model + ':latest');
        if (ollama && kind !== 'rerank' && !tag) throw new Error('Ollama model is unavailable: ' + spec.model + ' at ' + url.origin);
        if (tag && spec.digest) assert.equal(tag.digest, spec.digest, 'Ollama digest does not match ' + kind);
        const metadata = {url: url.href, requestedModel: spec.model ?? null,
            digest: tag?.digest ?? spec.digest ?? null, digestSource: tag ? 'ollama/api/tags' : spec.digest ? 'operator' : null,
            ollamaVersion: ollama?.version ?? null, fingerprints: [], returnedModels: []};
        if (kind === 'answer' || kind === 'judge') {
            metadata.requestParams = completionParams(spec.model, url.hostname, kind === 'answer' ? 64 : 8);
        }
        const request = requester({url, key: spec.key, kind}, fetcher);
        const run = async (payload, usage) => {
            const result = await request({...(spec.model && {model: spec.model}), ...payload}, usage);
            for (const [key, value] of [['fingerprints', result.system_fingerprint], ['returnedModels', result.model]]) {
                if (typeof value === 'string' && !metadata[key].includes(value)) metadata[key].push(value);
            }
            return result;
        };
        return [kind, {run, metadata, model: spec.model}];
    }));
    const {answer, judge, embed, rerank} = Object.fromEntries(endpoints);
    const metadata = Object.fromEntries(endpoints.map(([kind, api]) => [kind, api.metadata]));
    async function chat(api, messages, usage) {
        const output = await api.run({messages, ...api.metadata.requestParams}, usage);
        const choice = output.choices?.[0];
        assert.equal(typeof choice?.message?.content, 'string', 'Missing chat completion body');
        return {text: choice.message.content.trim(), finishReason: choice.finish_reason ?? null};
    }
    return {
        metadata,
        answer: (messages, usage) => chat(answer, messages, usage),
        judge: (messages, usage) => chat(judge, messages, usage),
        async extract({messages, schema, maxTokens}) {
            const usage = emptyUsage();
            try {
                const output = await answer.run({messages, response_format: schema ?
                    {type: 'json_schema', json_schema: {name: 'memory_window', schema}} : {type: 'json_object'},
                    ...completionParams(answer.model, new URL(answer.metadata.url).hostname, maxTokens)}, usage);
                const choice = output.choices?.[0];
                return {text: choice?.message?.content, finishReason: choice?.finish_reason, usage};
            } catch (error) {
                error.usage = usage;
                throw error;
            }
        },
        embeddingInput(text) {
            return /^qwen3-embedding\b/i.test(embed.model) ? 'Instruct: ' + embeddingTask + '\nQuery: ' + text : text;
        },
        async embed(texts, usage) {
            const output = await embed.run({input: texts, encoding_format: 'float'}, usage);
            const rows = output.data?.slice().sort((a, b) => a.index - b.index);
            assert.ok(rows?.length === texts.length &&
                rows.every((row, i) => row.index === i && Array.isArray(row.embedding) &&
                    row.embedding.length && row.embedding.every(Number.isFinite)), 'Invalid embedding batch');
            return rows.map(row => Float32Array.from(row.embedding));
        },
        rerank: rerank && (async (query, candidates, usage) => {
            const output = await rerank.run({query, documents: candidates.map(row => row.text), top_n: candidates.length}, usage);
            const results = output.results ?? output.data;
            assert.ok(Array.isArray(results) && results.length === candidates.length, 'Incomplete reranker response');
            const scores = new Map();
            for (const {index, relevance_score: score} of results) {
                assert.ok(candidates[index] && !scores.has(candidates[index].id) && Number.isFinite(score), 'Invalid reranker result');
                scores.set(candidates[index].id, score);
            }
            return scores;
        })
    };
}
