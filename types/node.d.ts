import {StorageAdapter, type MemoryHandle, type MemoryOptions} from './index.js';
export * from './index.js';
export {createOllamaEncoder} from './ollama.js';
export {createOpenAIExtractor, createOpenAIEncoder} from './openai.js';
export {createReranker} from './reranker.js';
export class SQLiteAdapter extends StorageAdapter {
    constructor(file?: string);
    close(): Promise<void>;
}
export interface SQLiteMemoryHandle extends MemoryHandle {storage: SQLiteAdapter}
export function createMemory(options: MemoryOptions & {db: string}): Promise<SQLiteMemoryHandle>;
export function createMemory(options?: MemoryOptions): Promise<MemoryHandle>;
