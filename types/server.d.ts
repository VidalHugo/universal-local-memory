import type {Server} from 'node:http';
import type {MemoryEngine} from './index.js';
export interface HttpOptions {
    host?: string; port?: number; apiKey?: string; namespace?: string; principal?: string | null; branch?: string; maxBodyBytes?: number;
}
export interface HttpSidecar {server: Server; start(): Promise<string>; close(): Promise<void>}
export function createHttpServer(engine: MemoryEngine, options?: HttpOptions): HttpSidecar;
export function startHttpServer(engine: MemoryEngine, options?: HttpOptions): Promise<HttpSidecar>;
export function closeHttpServer(sidecar: HttpSidecar): Promise<void>;
