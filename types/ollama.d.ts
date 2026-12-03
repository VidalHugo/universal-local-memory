import type {Encoder} from './index.js';
export interface OllamaOptions {model?: string; endpoint?: string; revision?: string; task?: string; fetcher?: typeof fetch; timeout?: number}
export function createOllamaEncoder(options?: OllamaOptions): Encoder;
