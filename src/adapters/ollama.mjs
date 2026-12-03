export function createOllamaEncoder({
    endpoint = 'http://127.0.0.1:11434/', model = 'qwen3-embedding:0.6b', revision = 'local',
    task = 'Given a question about prior information, retrieve relevant passages with evidence for the answer.',
    fetcher = fetch, timeout = 30_000
} = {}) {
    const url = new URL('/api/embed', endpoint);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.username || url.password) throw new TypeError('Use a credential-free loopback Ollama endpoint');
    async function passages(texts) {
        if (!texts.length) return [];
        const response = await fetcher(url, {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({model, input: texts, truncate: false}), signal: AbortSignal.timeout(timeout)
        });
        if (!response.ok) throw new Error('Ollama embedding request failed with HTTP ' + response.status);
        const {embeddings} = await response.json();
        if (!Array.isArray(embeddings) || embeddings.length !== texts.length) throw new Error('Incomplete Ollama embedding batch');
        return embeddings;
    }
    return {
        id: ['ollama', url.origin, model, revision, task].join('/'),
        passages,
        async query(text) { return (await passages(['Instruct: ' + task + '\nQuery: ' + text]))[0]; }
    };
}
