import {
    analyzeQuerySignals, annThreshold, assessNearMissAbstention, buildEvidenceLedger, createMemory,
    extractQuantities, formatProceduralDirective, HnswIndex, renderLedger,
    type EvidenceLedger, type ExtractedQuantity, type HnswSnapshot, type LedgerSection,
    type ListStaleOptions, type MemoryPreset, type ObserveOptions, type PackedVector, type ProceduralUtilityView,
    type QuerySignals, type RecallOptions, type RecallPreset, type RenderedLedger, type StatsOptions
} from 'universal-local-memory';
import {createMemory as createNodeMemory, HnswIndex as NodeIndex, type SQLiteAdapter,
    type WarmIndexesResult} from 'universal-local-memory/node';
import {createHttpServer, type HttpOperations, type HttpRecallRequest} from 'universal-local-memory/server';

const presets: MemoryPreset[] = ['fast', 'fast-v2', 'fast-v3', 'sota', 'hyper', 'hyper-v2'];
for (const preset of presets) await (await createMemory({preset})).close();
const memory = await createNodeMemory({db: ':memory:', preset: 'hyper-v2',
    observer: {modelKey: 'local', extract: () => ({text: '{"observations":[]}'})}});
const {engine} = memory;
const db: SQLiteAdapter = memory.storage;
const observe: ObserveOptions = {structured: true, preserveListSummary: true};
const observation = (await engine.observeSessions(observe)).summaries[0]?.observation;
observation?.entities?.join(', ');
observation?.kind?.toUpperCase();
await engine.consolidate({...observe, mode: 'observe'});
const stats: StatsOptions = {persistCache: false};
const stale: ListStaleOptions = {branch: 'main', persistCache: true};
await engine.stats(stats);
await engine.listStaleProcedures(stale);
const warm: WarmIndexesResult = await engine.warmIndexes({branch: 'main'});
const cached: true = warm.statsCached && warm.procedureGraphCached;
const count: number = warm.annVectors + warm.keyAnnVectors;
await engine.warmIndexes();

const vector: PackedVector = {values: Int8Array.of(3, 4), norm: 5};
const graph = new HnswIndex<string>({M: 4, exactThreshold: annThreshold(1), maxLayer: 3, efConstruction: 16, efSearch: 8});
graph.add('one', vector).compact();
for (const [key, entry] of graph.entries()) if (graph.has(key)) entry.norm.toFixed();
const snapshot: HnswSnapshot<string> = graph.serialize();
const restored: NodeIndex<string> = NodeIndex.deserialize(snapshot);
const best: string = restored.search(vector, 1, {filter: key => key.startsWith('o')})[0].key;
const visited: number = graph.searchWithStats(vector, 1, {filter: new Set([best]), minScore: 0}).visited;
const removed: boolean = graph.delete(best);
new NodeIndex<number>().add(2, vector);

const query = 'How much did I pay for seeds?';
const options = {ann: true, proceduralFraming: true, l1ZoomIn: true, l1DenseRanking: true,
    assistantFullReveal: true, calibratedAbstention: true, evidenceLedger: true, bridgeExpansion: true} satisfies RecallOptions;
const tracks: RecallPreset[] = ['fast-v2', 'fast-v3', 'hyper', 'hyper-v2'];
for (const memoryPreset of tracks) await engine.recall(query, {...options, memoryPreset, preset: 'compact'});
const pack = await engine.recall(query, {preset: 'fast-v3', ...options});
const source: 'hnsw-int8' | 'exact-int8' = pack.trace.vectorIndex;
const sections: LedgerSection[] | undefined = pack.trace.ledger?.sections;
const targets: string[] | undefined = pack.trace.hyper?.zoomedSourceIds;
const signals: QuerySignals = analyzeQuerySignals(query, {plan: pack.trace.queryPlan, referenceTime: '2025-03-01'});
const quantities: ExtractedQuantity[] = extractQuantities('I paid $3 for seeds.');
const ledger: EvidenceLedger = pack.ledger ?? buildEvidenceLedger({query, plan: pack.trace.queryPlan,
    observations: pack.l1Episodes, l2Evidence: pack.l2Evidence, historicalStates: pack.historicalStates, relations: pack.relations});
ledger.sessionTally.bySession[0]?.items[0]?.effectiveLabel?.toUpperCase();
ledger.numericAggregations.stateTrajectories[0]?.steps[0]?.runningTotal.toFixed();
ledger.numericAggregations.sums[0]?.inWindowTotal.toFixed();
ledger.chronology.pairwiseIntervals[0]?.minDays.toFixed();
const rendered: RenderedLedger = renderLedger(ledger, {maxBytes: 3000, maxTokens: 120, countTokens: text => text.length});
const decision = assessNearMissAbstention(query, pack, ledger, {plan: pack.trace.queryPlan, primaryScores: pack.trace.primaryScores});
const coverage: number = decision.features.coverageRatio;
for (const procedure of pack.procedures) {
    const utility: Partial<ProceduralUtilityView> = procedure;
    const label: string = formatProceduralDirective(procedure, {scopeContext: {version: 2}, chinese: true});
    utility.wilsonLower?.toFixed();
    utility.sampleCount?.toFixed();
    utility.confidenceTier?.toUpperCase();
}
const request: HttpRecallRequest = {...options, query, memoryPreset: 'hyper-v2', preset: 'deep'};
const response: HttpOperations['POST /v1/warm']['response'] = warm;
await createHttpServer(engine, {principal: 'user'}).close();
await memory.close();

// @ts-expect-error A server client cannot choose its host principal.
const forged: HttpOperations['POST /v1/warm']['body'] = {principal: 'other'};
// @ts-expect-error Recall options do not accept factory-only presets.
await engine.recall(query, {memoryPreset: 'sota'});
// @ts-expect-error Fast-V3 has no observer pipeline.
await createMemory({preset: 'fast-v3', observer: {model: 'unavailable'}});
// @ts-expect-error These options require actual booleans.
await engine.recall(query, {ann: 1});
// @ts-expect-error Graph keys retain their type across serialization.
restored.delete(7);
