import type {Server} from 'node:http';
import type {ListStaleOptions, MemoryEngine, ObserveOptions, ObserveResult, RecallOptions, RecallPack, Scope,
    StaleProcedure, Stats, StatsOptions, WarmIndexesResult} from './index.js';
export interface HttpOptions extends Pick<Scope, 'namespace' | 'principal' | 'branch'> {
    host?: string; port?: number; apiKey?: string; maxBodyBytes?: number;
}
/** The server binds namespace and principal. Request bodies cannot change them. */
type ScopedRequest<T> = Omit<T, 'namespace' | 'principal'>;
export type HttpWarmRequest = ScopedRequest<Scope>;
export type HttpStatsQuery = ScopedRequest<StatsOptions>;
export type HttpListStaleQuery = ScopedRequest<ListStaleOptions>;
export type HttpObserveRequest = ScopedRequest<Omit<ObserveOptions, 'observer' | 'extractor' | 'cache' | 'signal' | 'promptVersion'>>;
export type HttpRecallRequest = ScopedRequest<Omit<RecallOptions, 'preset' | 'temporal' | 'chinese' | 'abstentionThreshold' |
    'explain' | 'adaptive' | 'semantic' | 'graph' | 'countTokens' | 'rerankTimeoutMs' | 'hopTimeoutMs' | 'archivePrefilter' | 'signal'>> & {
    query: string; preset?: 'compact' | 'balanced' | 'deep';
    temporal?: false | Omit<Exclude<RecallOptions['temporal'], false | undefined>, 'windows'>;
};
export interface HttpOperations {
    'POST /v1/warm': {body: HttpWarmRequest; response: WarmIndexesResult};
    'POST /v1/recall': {body: HttpRecallRequest; response: RecallPack};
    'POST /v1/observe': {body: HttpObserveRequest; response: ObserveResult};
    'GET /v1/stats': {query: HttpStatsQuery; response: Stats};
    'GET /v1/procedures/stale': {query: HttpListStaleQuery; response: {procedures: StaleProcedure[]}};
}
export interface HttpSidecar {server: Server; start(): Promise<string>; close(): Promise<void>}
export function createHttpServer(engine: MemoryEngine, options?: HttpOptions): HttpSidecar;
export function startHttpServer(engine: MemoryEngine, options?: HttpOptions): Promise<HttpSidecar>;
export function closeHttpServer(sidecar: HttpSidecar): Promise<void>;
