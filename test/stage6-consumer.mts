import {createMemory, type ObserveResult, type RecallOptions, type Observer} from 'universal-local-memory';
import {SQLiteAdapter} from 'universal-local-memory/node';

const cache = new SQLiteAdapter(':memory:');
const observer: Observer = {cache, modelKey: 'fixture', extract: async () => ({text: '{"observations":[]}'})};
const hyper = await createMemory({preset: 'hyper', observer});
const fast = await createMemory({preset: 'fast-v2', reranker: ({candidates}) => candidates.map(c => ({id: c.id, score: 1}))});
const first: ObserveResult = await hyper.engine.observeSessions({sessionId: 'visits', maxInputTokens: 1600});
const second: ObserveResult = await hyper.engine.consolidate({mode: 'observe', concurrency: 3, cache});
const recall: RecallOptions = {layers: 'hyper', adaptiveDepth: true, sessionDiversity: true, roleAwarePacking: true,
    temporalHeaders: true, budgetBytes: 8192, budgetTokens: 500, assistantThresholdTokens: 180, l1BudgetRatio: 0.6};
const pack = await hyper.engine.recall('When?', recall);
await fast.engine.recall('When?', {preset: 'fast-v2', maxSessions: 4, sessionSeats: 2});
const distinct: number | undefined = pack.trace.hyper?.uniqueSources;
const branch = await hyper.engine.diff({right: 'alternate', observations: true});
const session: string | undefined = branch.observations?.left[0].observation?.sessionId;
await hyper.engine.expand([...first.summaries, ...second.summaries].flatMap(row => row.sourceIds));
await Promise.all([hyper.close(), fast.close(), cache.close()]);
