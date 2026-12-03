import type {Reranker} from './index.js';
export interface RerankerOptions {model?: string; endpoint?: string; apiKey?: string; timeoutMs?: number; fetcher?: typeof fetch}
export function createReranker(options?: RerankerOptions): Reranker;
