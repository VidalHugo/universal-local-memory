export function createOpenAIExtractor({endpoint = 'http://127.0.0.1:11434/v1/chat/completions',
    model, apiKey, revision = 'local', fetcher = fetch, timeout = 180_000, structured = true,
    retries = 3, retryDelayMs = 500} = {}) {
    if (typeof model !== 'string' || !model.trim()) throw new TypeError('An extraction model is required');
    if (!Number.isSafeInteger(retries) || retries < 0 || retries > 10 ||
        !Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new RangeError('Invalid extraction retry options');
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new TypeError('Use an HTTP(S) completion endpoint without embedded credentials');
    }
    if (!url.pathname.endsWith('/chat/completions')) url.pathname = url.pathname.replace(/\/$/u, '') + '/chat/completions';
    return {
        modelKey: JSON.stringify([url.href, model, revision, structured]),
        async extract({messages, schema, maxTokens, signal}) {
            const reasoning = /^(?:gpt-5(?:-|$)|o[1-9](?:-|$))/iu.test(model);
            const params = reasoning ? {max_completion_tokens: maxTokens, reasoning_effort: 'low'} : {temperature: 0, max_tokens: maxTokens};
            const body = JSON.stringify({model, messages, ...params, response_format: structured ?
                {type: 'json_schema', json_schema: {name: 'memory_window', schema}} : {type: 'json_object'}});
            const usage = {attempts: 0};
            for (;;) {
                signal?.throwIfAborted();
                const deadline = AbortSignal.timeout(timeout);
                usage.attempts++;
                let response;
                try {
                    response = await fetcher(url, {method: 'POST', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
                        headers: {'Content-Type': 'application/json', ...(apiKey && {Authorization: 'Bearer ' + apiKey})}, body});
                } catch (cause) {
                    throw Object.assign(new Error('Extraction request failed: ' + cause.message, {cause}), {usage});
                }
                const result = await response.json().catch(() => null) ?? {};
                for (const [field, value] of Object.entries({inputTokens: result.usage?.prompt_tokens,
                    outputTokens: result.usage?.completion_tokens, cachedInputTokens: result.usage?.prompt_tokens_details?.cached_tokens})) {
                    if (Number.isFinite(value)) usage[field] = (usage[field] ?? 0) + value;
                }
                const choice = result.choices?.[0];
                const empty = response.ok && !choice?.message?.content?.trim() && choice?.finish_reason !== 'length';
                if ((empty || response.status === 429 || response.status >= 500) && usage.attempts <= retries) {
                    const wait = Math.min(30_000, retryDelayMs * 2 ** (usage.attempts - 1));
                    await new Promise(resolve => setTimeout(resolve, wait));
                    continue;
                }
                if (!response.ok || empty) {
                    const error = new Error(empty ? 'Empty extraction response' : 'Extraction endpoint returned HTTP ' + response.status);
                    error.truncated = result.error?.code === 'context_length_exceeded';
                    error.empty = empty;
                    error.usage = usage;
                    throw error;
                }
                return {text: choice.message.content, finishReason: choice.finish_reason, usage};
            }
        }
    };
}

export function createOpenAIEncoder({endpoint = 'http://127.0.0.1:11434/v1/embeddings',
    model, apiKey, revision = 'local', fetcher = fetch, timeout = 30_000} = {}) {
    if (typeof model !== 'string' || !model.trim()) throw new TypeError('An embedding model is required');
    const url = new URL(endpoint);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new TypeError('Use an HTTP(S) embedding endpoint without embedded credentials');
    }
    if (!url.pathname.endsWith('/embeddings')) url.pathname = url.pathname.replace(/\/$/u, '') + '/embeddings';
    async function passages(input) {
        if (!input.length) return [];
        const response = await fetcher(url, {method: 'POST', signal: AbortSignal.timeout(timeout),
            headers: {'content-type': 'application/json', ...(apiKey && {authorization: 'Bearer ' + apiKey})},
            body: JSON.stringify({model, input})});
        if (!response.ok) throw new Error('Embedding endpoint returned HTTP ' + response.status);
        const {data} = await response.json();
        if (!Array.isArray(data) || data.length !== input.length) throw new Error('Incomplete embedding batch');
        const rows = data.toSorted((a, b) => a.index - b.index);
        if (rows.some((row, i) => row.index !== i || !Array.isArray(row.embedding) || !row.embedding.length ||
            row.embedding.length !== rows[0].embedding.length || !row.embedding.every(Number.isFinite))) throw new Error('Invalid embedding batch');
        return rows.map(row => row.embedding);
    }
    return {id: JSON.stringify(['openai', url.href, model, revision]), passages, async query(text) { return (await passages([text]))[0]; }};
}
