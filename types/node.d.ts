import {StorageAdapter} from './index.js';
export * from './index.js';
export {createOllamaEncoder} from './ollama.js';
export {createOpenAIExtractor, createOpenAIEncoder} from './openai.js';
export {createReranker} from './reranker.js';
export class SQLiteAdapter extends StorageAdapter {
    constructor(file?: string);
    close(): Promise<void>;
}
