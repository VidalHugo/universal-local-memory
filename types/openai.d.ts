import type {Encoder, Extractor} from './index.js';
export interface OpenAIEmbeddingOptions {
    model: string; endpoint?: string; apiKey?: string; revision?: string; fetcher?: typeof fetch; timeout?: number;
}
export interface OpenAIOptions extends OpenAIEmbeddingOptions {structured?: boolean; retries?: number; retryDelayMs?: number}
export function createOpenAIExtractor(options: OpenAIOptions): Extractor;
export function createOpenAIEncoder(options: OpenAIEmbeddingOptions): Encoder;
