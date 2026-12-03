// Cohere / Jina return document indexes. Some OpenAI-compatible gateways
// return data[] and score instead. Only map positions in the submitted batch.
export function createReranker({endpoint = 'http://127.0.0.1:8019/v1/rerank',
    model = 'Qwen3-Reranker-0.6B', apiKey, timeoutMs = 15000, fetcher = fetch} = {}) {
    async function scoreBatch(query, candidates, signal) {
        const response = await fetcher(endpoint, {method: 'POST',
            headers: {'content-type': 'application/json', ...(apiKey && {authorization: 'Bearer ' + apiKey})},
            signal,
            body: JSON.stringify({model, query, documents: candidates.map(row => row.text), top_n: candidates.length})});
        if (!response.ok) throw new Error('Reranker HTTP ' + response.status);
        const body = await response.json();
        const rows = body.results ?? body.data;
        if (!Array.isArray(rows)) throw new Error('Invalid reranker response');
        const scores = new Map();
        for (const {index, relevance_score, score} of rows) {
            const value = relevance_score ?? score;
            if (Number.isInteger(index) && index >= 0 && index < candidates.length && Number.isFinite(value)) {
                scores.set(candidates[index].id, value);
            }
        }
        if (!scores.size) throw new Error('No usable reranker scores');
        return [...scores].map(([id, score]) => ({id, score}));
    }
    return async ({query, candidates, signal}) => {
        if (!candidates.length) return [];
        const deadline = AbortSignal.timeout(timeoutMs);
        const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const scores = [];
        // The local CUDA service accepts 64 pairs per request. Rebind returned
        // positional indexes against the batch which actually produced them.
        for (let offset = 0; offset < candidates.length; offset += 64) {
            scores.push(...await scoreBatch(query, candidates.slice(offset, offset + 64), combined));
        }
        return scores;
    };
}
