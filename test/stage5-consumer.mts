import {createMemory, IndexedDBAdapter, type MemoryUnit, type RecallPack, type RepairResult,
    type Stats, type Timeline, type Feedback, type Trajectory, type StaleProcedure, type ReflectResult} from 'universal-local-memory';
import {createMemory as createNodeMemory, SQLiteAdapter} from 'universal-local-memory/node';
import {createOpenAIEncoder, createOpenAIExtractor} from 'universal-local-memory/openai';
import {createOllamaEncoder} from 'universal-local-memory/ollama';
import {createReranker} from 'universal-local-memory/reranker';
import {createHttpServer, startHttpServer, closeHttpServer} from 'universal-local-memory/server';

const fast = await createMemory({indexedDB: 'local', encoder: createOllamaEncoder()});
const storage = new SQLiteAdapter(':memory:');
const {engine, close} = await createNodeMemory({preset: 'sota', storage, llm: createOpenAIExtractor({model: 'reader'}),
    embedding: createOpenAIEncoder({model: 'embedding'}), reranker: createReranker()});
const event = await engine.ingest({text: 'The key is in the blue drawer.'});
const pack: RecallPack = await engine.recall('Where is the key?');
const traced = await engine.recall('Where is the key?', {countTokens: text => text.length, hopTimeoutMs: 1500});
const bestEvidence: number | undefined = traced.trace.packing?.primaryScores[0]?.relevance;
const plan = traced.trace.queryPlan;
if (plan && 'subQueryCount' in plan) plan.subQueryCount.toFixed();
if (plan && 'subQueries' in plan) plan.subQueries.join(' | ');
await engine.expand(pack.l2Evidence.map(row => row.sourceId));
const trajectory: Trajectory = {task: 'Find key', outcome: 'success', steps: ['Open drawer'], dependsOn: [{id: event.id, kind: 'source'}]};
await engine.ingestTrajectory(trajectory);
const units: MemoryUnit[] = (await engine.consolidateProcedures()).units;
const feedback: Feedback = {reward: 1, scope: {channel: 'stable'}};
await engine.recordFeedback(units.map(row => row.id), feedback);
const stale: StaleProcedure[] = await engine.listStaleProcedures();
const repair: RepairResult = await engine.repairStaleProcedures();
const reflection: ReflectResult = await engine.reflect('Where is the key?');
const timeline: Timeline = await engine.timeline({history: true, order: 'desc', includeProcedural: true});
const stats: Stats = await engine.stats({knownAt: '2026-12-02'});
await createHttpServer(engine).close();
await closeHttpServer(await startHttpServer(engine, {port: 0}));
const idb = await IndexedDBAdapter.open('browser');
idb.close();
await Promise.all([storage.close(), fast.close(), close()]);

// @ts-expect-error Timeline has two chronological orders.
await engine.timeline({order: 'random'});
// @ts-expect-error Simultaneous SQLite and IndexedDB stores are ambiguous.
await createMemory({db: 'one', indexedDB: 'two'});
// @ts-expect-error Feedback requires a success flag or reward.
await engine.recordFeedback('unit', {id: 'trial'});
// @ts-expect-error Fast-mode clients cannot configure write-time completion.
await createMemory({llm: {model: 'extractor'}});
