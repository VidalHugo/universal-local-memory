/// <reference lib="dom" />
import type {OpenAIOptions, OpenAIEmbeddingOptions} from './openai.js';
import type {OllamaOptions} from './ollama.js';
import type {RerankerOptions} from './reranker.js';

export type Time = string | number;
export type Scalar = string | number | boolean | null;
export type Json = Scalar | Json[] | {[key: string]: Json};
export type JsonObject = {[key: string]: Json};
type Awaitable<T> = T | Promise<T>;
export interface Scope {
    namespace?: string;
    branch?: string;
    principal?: string | null;
    asOf?: Time;
    knownAt?: Time;
}
export type Visibility = 'public' | 'private' | {readers: string[]};
export interface EventInput {
    text: string;
    id?: string;
    namespace?: string;
    branch?: string;
    role?: string;
    speaker?: string;
    sessionId?: string;
    occurredAt?: Time;
    visibility?: Visibility;
    replaces?: string | null;
    metadata?: JsonObject;
}
export interface MemoryEvent {
    id: string; text: string; namespace: string; branch: string; seq: number;
    role: string; speaker: string; sessionId: string; occurredAt: number; ingestedAt: number;
    visibility: Exclude<Visibility, 'private'>; replaces: string | null; metadata: JsonObject; tombstone?: true;
}
export type UnitKind = 'fact' | 'event' | 'preference' | 'commitment' | 'procedure' | 'opinion' | 'relationship';
export type Outcome = 'success' | 'failure' | 'mixed';
export interface Dependency {kind: 'unit' | 'entity' | 'source' | 'relation'; id: string}
export interface SourceReferences {sourceIds: string[]}
export interface Interval {from: number; to: number}
export interface StaleReason {
    dependencyKind: Dependency['kind']; dependencyId: string;
    cause: 'dependency-cycle' | 'invalidated' | 'unavailable' | 'outside-validity' | 'superseded' | 'upstream-stale';
    replacedBy: string | null;
}
export interface ProcedureFields {
    outcome?: Outcome; strategy?: string | string[] | JsonObject; steps?: string[]; antiPattern?: string;
    dependsOn?: Dependency[]; verificationChecks?: string[]; retryOf?: string; repairOf?: string;
}
export interface ProceduralUtilityView {
    effectiveUtility: number; cautionary: boolean; wilsonLower: number; sampleCount: number;
    confidenceTier: 'proven' | 'emerging' | 'cautionary' | 'unverified';
    failureReason?: string | JsonObject;
    feedbackStats: {successCount: number; failureCount: number; scopeCount: number; scopeUtility: number;
        globalUtility: number; lastOutcome: Outcome | null};
}
export interface MemoryUnit extends ProcedureFields, SourceReferences, Partial<ProceduralUtilityView> {
    id: string; kind: UnitKind; content: string; entities: string[]; validFrom: number; validTo: number | null;
    ingestedAt: number; supersededBy: string | null; scopeConditions: JsonObject; utility: number; confidence: number;
    eventTime?: Interval; generated?: true; state?: 'active' | 'superseded'; status?: 'stale' | 'fresh'; staleReasons?: StaleReason[];
    needsVerification?: boolean; rankingMultiplier?: number;
}
export interface StaleProcedure extends MemoryUnit {
    kind: 'procedure'; status: 'stale'; needsVerification: true; staleReasons: StaleReason[];
}
export type Trajectory = ({task: string} | {goal: string}) & Omit<ProcedureFields, 'steps' | 'dependsOn' | 'repairOf'> & Scope & {
    outcome: Outcome; steps?: (string | JsonObject)[]; dependsOn?: (string | Dependency)[];
    id?: string; sessionId?: string; occurredAt?: Time; scope?: JsonObject; scopeConditions?: JsonObject;
    failureReason?: string | JsonObject; error?: string | JsonObject; visibility?: Visibility;
};
export type Feedback = Scope & ({success: boolean; reward?: number} | {success?: boolean; reward: number}) & {
    id?: string; reason?: string; occurredAt?: Time; scope?: Record<string, Scalar>; visibility?: Visibility;
};
export interface ObservationMetadata {
    sessionId: string; fallback?: true; entities?: string[];
    kind?: 'fact' | 'event' | 'preference' | 'update' | 'quantity' | 'assistant_output';
}
export interface Summary extends SourceReferences {
    id: string; level: 0 | 1; topic: string; content: string; dirtyCount: number; updatedAt: number;
    generated?: true; entities?: string[]; profileKey?: string; timeline?: number; watermark?: number;
    fold?: {stream: string; from: number; to: number};
    observation?: ObservationMetadata;
}
export interface Entity extends SourceReferences {
    id: string; canonicalName: string; aliases: string[]; kind: string; profileId: string | null; updatedAt: number;
}
export interface Relation extends SourceReferences {
    id: string; subjectId: string; predicate: string; objectId: string | null; objectText: string | null;
    confidence: number; cardinality: 'one' | 'many'; unitId: string | null;
    validFrom: number; validTo: number | null; ingestedAt: number; supersededBy: string | null;
}
export interface Evidence extends SourceReferences {
    sourceId: string; text: string; speaker: string; role: string; sessionId: string; occurredAt: number;
    ingestedAt: number; start: number; end: number; score: number; replaces?: string; supersededBy?: string; neighborOf?: string; premiseOf?: string;
}
export interface QuerySignalOptions {
    plan?: {mode?: string; windows?: {from: Time; to: Time}[]} | QueryPlan | QueryPlanSummary | null;
    referenceTime?: Time;
}
export interface QuerySignals {
    needsCount: boolean; needsSum: boolean; needsDelta: boolean; needsOrder: boolean; needsDuration: boolean;
    needsAssistantRecall: boolean; ordinals: number[]; timeWindows: Interval[]; currencyHint: boolean; chinese: boolean;
}
export interface ExtractedQuantity {
    kind: 'currency' | 'duration' | 'count'; unit: string; value: number; raw: string; delta: -1 | 0 | 1;
}
/** Use only records already visible in the caller's scope. Uncited records are ignored. */
export interface LedgerRecord {
    id?: string; sourceId?: string; sourceIds?: string[]; sessionId?: string;
    observation?: ObservationMetadata & {role?: string}; speaker?: string; role?: string;
    content?: string; text?: string; subject?: string; predicate?: string; objectText?: string | null;
    occurredAt?: Time; timeline?: Time; validFrom?: Time; eventTime?: {from: Time; to?: Time}; score?: number;
}
export interface EvidenceLedgerInput extends QuerySignalOptions {
    query: string; observations?: LedgerRecord[]; l2Evidence?: LedgerRecord[]; relations?: LedgerRecord[];
    historicalStates?: LedgerRecord[];
}
export interface LedgerItem extends SourceReferences {
    id: string; sessionId: string | null; speaker: string | null; role: string | null; text: string;
    effectiveFrom: number | null; effectiveTo: number | null; effectiveLabel: string | null;
    basis: 'eventTime' | 'source_phrase' | 'report_time'; daysFromRef: number | null; inTimeWindow: boolean;
    relevance: number; quantities: ExtractedQuantity[];
}
export interface SessionTally {
    totalDistinctSessions: number; inWindowDistinctSessions: number; totalDistinctItems: number; inWindowDistinctItems: number;
    bySession: (SourceReferences & {sessionId: string | null; dateLabel: string | null; daysFromRef: number | null;
        inTimeWindow: boolean; items: LedgerItem[]})[];
}
export interface LedgerQuantity extends ExtractedQuantity, SourceReferences {
    sessionId: string | null; dateLabel: string | null; text: string; inTimeWindow: boolean;
}
export interface QuantitySum extends SourceReferences {
    kind: ExtractedQuantity['kind']; unit: string; total: number; inWindowTotal: number; count: number; items: LedgerQuantity[];
}
export interface StateTrajectory extends SourceReferences {
    kind: ExtractedQuantity['kind']; unit: string; baseline: number; latestAbsolute: number; runningTotal: number;
    steps: (LedgerQuantity & {runningTotal: number})[];
}
export interface LedgerChronology {
    ordered: (SourceReferences & {dateLabel: string; daysFromRef: number | null; sessionId: string | null;
        summary: string; basis: LedgerItem['basis']})[];
    pairwiseIntervals: (SourceReferences & {fromLabel: string; toLabel: string; minDays: number; maxDays: number;
        fromSummary: string; toSummary: string})[];
}
export type NearMissRisk = 'low' | 'medium' | 'high';
export interface LedgerAlignment {
    queryTerms: string[]; matchedTerms: string[]; missingSalientTerms: string[]; coverageRatio: number;
    ordinalTargetFound: boolean; nearMissRisk: NearMissRisk; reasons: string[];
}
export interface EvidenceLedger extends SourceReferences {
    signals: QuerySignals; matchedItems: LedgerItem[]; sessionTally: SessionTally;
    numericAggregations: {sums: QuantitySum[]; stateTrajectories: StateTrajectory[]};
    chronology: LedgerChronology; alignment: LedgerAlignment;
}
export type LedgerSection = 'caution' | 'assistant' | 'trajectory' | 'sum' | 'chronology' | 'intervals' | 'count';
export interface RenderedLedger extends SourceReferences {
    text: string; tokens: number; bytes: number; sectionsIncluded: LedgerSection[];
}
export interface RenderLedgerOptions {
    maxTokens?: number; maxBytes?: number; countTokens?(text: string): number; chinese?: boolean;
}
export function analyzeQuerySignals(query: string, options?: QuerySignalOptions): QuerySignals;
export function extractQuantities(text: string): ExtractedQuantity[];
export function buildEvidenceLedger(input: EvidenceLedgerInput): EvidenceLedger;
export function renderLedger(ledger: EvidenceLedger, options?: RenderLedgerOptions): RenderedLedger;

export interface Usage {calls: number; inputTokens: number | null; outputTokens: number | null}
export interface ModelRequest {
    messages: {role: string; content: string}[]; schema: JsonObject; maxTokens: number; signal?: AbortSignal;
}
export interface ModelResponse {
    text: string; finishReason?: string | null; truncated?: boolean;
    usage?: {inputTokens?: number | null; outputTokens?: number | null; cachedInputTokens?: number; attempts?: number};
}
export interface Extractor {modelKey: string; extract(request: ModelRequest): Awaitable<ModelResponse>}
export type Observer = Extractor & {cache?: StorageAdapter};
export interface ObserveOptions extends Scope {
    structured?: boolean; preserveListSummary?: boolean;
    observer?: Observer; extractor?: Observer; sessionId?: string; cache?: StorageAdapter; concurrency?: number;
    maxInputTokens?: number; assistantTokens?: number; maxTokens?: number; promptVersion?: string; signal?: AbortSignal;
}
export interface ObserveResult {
    summaries: Summary[];
    usage: {calls: number; cacheHits: number; inputTokens: number; outputTokens: number; cachedInputTokens: number;
        sourceTokens: number; retainedTokens: number; submittedTokens: number; missingUsage: number;
        committedWindows: number; skippedWindows: number; recoveredWindows: number; fallbackWindows: number};
}
export type Vector = number[] | Float32Array | Float64Array;
export interface Encoder {
    id: string; passages(texts: string[]): Awaitable<Vector[]>; query(text: string): Awaitable<Vector>;
}
export type Reranker = (input: {query: string; candidates: {id: string; text: string; sourceId?: string;
    kind?: string; channels?: Record<string, number>}[];
    signal?: AbortSignal}) => Awaitable<{id: string; score: number}[]>;
export interface Abstention {
    shouldAbstain: boolean; confidence: number; threshold: number; actorGap: number; actorSupport: number;
    reasons: string[]; features: {topScore: number | null; normalizedEntropy: number; subQueryCoverage: number;
        lexicalCoverage: number; visibleSourceCount: number; nearMissRisk?: NearMissRisk;
        coverageRatio?: number; ordinalTargetFound?: boolean; ordinalPair?: [string, string]; subjectMatches: (SourceReferences & {
            subject: string; direct: number; indirect: number; competing: number; gap: number; support: number;
            competingSourceIds: string[]})[]};
}
export interface QueryPlan {
    query: string; expandedQuery: string; intent: 'current_state' | 'historical_evolution' | 'multi_hop' |
        'aggregation_count' | 'temporal_order' | 'profile_preference' | 'procedural' | 'abstention_sensitive';
    subQueries: string[]; windows: Interval[]; timeHints: string[]; order?: 'asc' | 'desc';
    mode: 'heuristic' | 'llm' | 'fallback'; cacheHit?: boolean; coalesced?: boolean; usage: Usage;
}
export interface Planner {plan(query: string, options?: {referenceTime?: Time; signal?: AbortSignal}): Awaitable<QueryPlan>}
export interface PlannerOptions extends Partial<Extractor> {
    capacity?: number; timeout?: number;
    cache?: {get(key: string): Awaitable<QueryPlan | undefined>; set(key: string, value: QueryPlan): unknown};
}
export class QueryPlanner implements Planner {
    constructor(options?: PlannerOptions);
    plan(query: string, options?: {referenceTime?: Time; signal?: AbortSignal}): Promise<QueryPlan>;
}
export interface TemporalOptions {
    from?: Time; to?: Time; fromSeq?: number; toSeq?: number; sessionId?: string; order?: 'asc' | 'desc';
    history?: boolean; windows?: Interval[];
}
export type RecallPreset = 'fast-v2' | 'fast-v3' | 'hyper' | 'hyper-v2';
export type MemoryPreset = 'fast' | 'sota' | RecallPreset;
export interface RecallOptions extends Scope {
    budget?: number; budgetBytes?: number; budgetTokens?: number; limit?: number; preset?: 'compact' | 'balanced' | 'deep' | RecallPreset;
    roleAwarePacking?: boolean; sessionDiversity?: boolean; adaptiveDepth?: boolean; temporalHeaders?: boolean;
    layers?: 'hyper'; memoryPreset?: RecallPreset; assistantThresholdTokens?: number; sessionSeats?: number; maxSessions?: number; l1BudgetRatio?: number;
    ann?: boolean; proceduralFraming?: boolean; chinese?: boolean;
    l1DenseRanking?: boolean; l1ZoomIn?: boolean; evidenceLedger?: boolean; assistantFullReveal?: boolean;
    calibratedAbstention?: boolean; bridgeExpansion?: boolean;
    retrievalStage?: 'S1' | 'S2-A' | 'S2-B' | 'S2-C' | 'S2-D' | 'S3-A' | 'S3-B' | 'S3-C';
    reflectionMode?: 'deterministic' | 'adaptive' | 'assisted'; abstentionThreshold?: number;
    referenceTime?: Time; queryTime?: Time; temporal?: TemporalOptions | false; history?: boolean;
    explain?: boolean; adaptive?: boolean; semantic?: boolean; rerank?: boolean; graph?: boolean; hop2?: boolean;
    countTokens?(text: string): number; rerankTimeoutMs?: number; hopTimeoutMs?: number; archivePrefilter?: boolean;
    expandNeighbors?: 0 | 1; kinds?: UnitKind[]; scopeContext?: Record<string, Scalar>; includeStale?: boolean; signal?: AbortSignal;
}
export type QueryPlanSummary = Pick<QueryPlan, 'intent' | 'windows' | 'mode' | 'usage' | 'cacheHit'> & {subQueryCount: number};
export interface PackingTrace {
    mode: 'complementary' | 'compact' | 'unscored' | 'scoped-units'; tokenCap?: number;
    primaryScores: {sourceId: string; relevance: number; kind?: string}[]; subQueryCoverage: number;
    scoreFloor?: number; sparseFloor?: number; topScore?: number; scoreDistribution?: number[];
    subQueryCount?: number; coveredSubQueries?: number[]; protectedSourceIds?: string[];
    facets?: ({sourceId: string; probability: number | null} | null)[];
    bridges?: (SourceReferences & {label: string; targetIds: string[]})[];
    adjacent?: {sourceId: string; parent: string; relevance: number; pairGain: number}[];
}
export interface HyperTrace {
    visibleObservations: number; includedObservations: number; selection: 'all' | 'ranked'; uniqueSources: number;
    zoomedFromL1?: boolean; zoomedSourceIds?: string[];
}
export interface LedgerTrace {
    included: boolean; tokens: number; sections: LedgerSection[]; nearMissRisk: NearMissRisk;
}
export interface RecallTrace {
    candidates: number; contextBytes: number; budget: number; limit: number; contextTokens?: number; budgetTokens?: number;
    stage: NonNullable<RecallOptions['retrievalStage']>; rerankMs?: number; reranker?: 'heuristic' | 'custom' | 'fallback';
    semantic: 'off' | 'unavailable' | 'int8'; primarySourceIds: string[];
    vectorIndex: 'hnsw-int8' | 'exact-int8';
    queryPlan: QueryPlan | QueryPlanSummary | null; paths?: string[][]; querySpeakers?: string[]; packing?: PackingTrace;
    rerankBatches?: number[]; rerankError?: string; hops?: number; hopError?: string; bridgeQueries?: string[];
    newHopCandidates?: number; admittedHopCandidates?: number; archiveCandidates?: number;
    beforeChronologicalBudgetCorrection?: {tokens: number; bytes: number};
    hyper?: HyperTrace; ledger?: LedgerTrace; primaryScores?: PackingTrace['primaryScores'];
    sessionSelection?: {depth: number; candidateWidth: number; sessions: number};
    plan?: Ranking['plan'] | {channels: Record<string, number>; intent: QueryPlan['intent']; limit: number};
}
type Scored<T> = T & {score: number; relevance?: number; combinedScore?: number};
export interface ProjectedRelation extends Relation {type: 'relation'; content: string; subject: string; objectText: string; state: 'active' | 'superseded'}
export interface RecallPack {
    ledger?: EvidenceLedger;
    l0Profiles: Scored<Summary>[]; l1Episodes: Scored<Summary>[]; l2Evidence: Evidence[];
    memoryUnits: Scored<MemoryUnit>[]; procedures: Scored<MemoryUnit>[]; entities: Entity[];
    relations: Scored<ProjectedRelation>[];
    historicalStates: (Evidence | Scored<ProjectedRelation | MemoryUnit>)[]; provenance: Record<string, string[]>;
    contextText?: string; trace: RecallTrace; confidence: number; shouldAbstain: boolean; reflection?: Reflection; abstention?: Abstention;
}
export interface CitedStatement extends SourceReferences {statement: string}
interface DescribedState extends CitedStatement {id: string; validFrom: number; validTo: number | null; supersededBy?: string | null}
export interface Reflection extends SourceReferences {
    mode: 'deterministic' | 'assisted' | 'fallback'; policy?: 'adaptive'; query: string; referenceTime?: number; intent?: QueryPlan['intent'];
    requestedSubjects: string[]; chronology: (CitedStatement & Interval & {basis: string; reportedAt?: number; speaker?: string; phrase?: string})[];
    temporalCalculations: (SourceReferences & {operation: 'resolve_phrase' | 'query_window' | 'days_to_reference' | 'days_between';
        phrase?: string; from?: number; to?: number; anchor?: number; referenceTime?: number; minDays?: number; maxDays?: number;
        earlier?: Interval & SourceReferences; later?: Interval & SourceReferences; basis?: string | string[]})[];
    entityAttribution: (CitedStatement & {subject?: string; speaker?: string; sessionId?: string; basis: string; predicate?: string; object?: string})[];
    aggregations: (SourceReferences & {kind: string; group: string; count: number; items: (SourceReferences & {value: string})[]})[];
    conflictResolution: (SourceReferences & {historical: DescribedState; current: DescribedState | null; successor?: DescribedState})[];
    chains: (SourceReferences & {bridge: string; hop1: SourceReferences & {statement?: string}; hop2: SourceReferences & {statement?: string}})[];
    inferences: CitedStatement[]; usage: Usage; cacheHit?: boolean; coalesced?: boolean;
}
export interface ReflectResult extends Reflection {abstention: Abstention; shouldAbstain: boolean; confidence: number}
export function matchScope(conditions?: JsonObject, context?: Record<string, Scalar>): {compatible: boolean; matches: number; multiplier: number};
export type ProceduralDirectiveInput = Pick<MemoryUnit, 'content' | 'sourceIds'> & Partial<MemoryUnit>;
export function formatProceduralDirective(row: ProceduralDirectiveInput, options?: {scopeContext?: Record<string, Scalar>; chinese?: boolean}): string;
export function reflectPack(query: string, pack: RecallPack, options?: {referenceTime?: Time}): Reflection;
export function reflectionContext(reflection: Reflection, pack: RecallPack, options: {
    countTokens(text: string): number; budgetTokens?: number; budgetBytes?: number}): string;
export interface AbstentionOptions {threshold?: number; actorGap?: number; actorSupport?: number}
export function assessAbstention(query: string, pack: RecallPack, options?: AbstentionOptions): Abstention;
export interface NearMissOptions extends AbstentionOptions {
    plan?: Pick<QueryPlan, 'intent'> | QueryPlan | QueryPlanSummary | null; primaryScores?: PackingTrace['primaryScores'];
}
export interface NearMissAbstention extends Abstention {
    features: Abstention['features'] & {nearMissRisk: NearMissRisk; coverageRatio: number; ordinalTargetFound: boolean};
}
export function assessNearMissAbstention(query: string, pack: RecallPack, ledger: EvidenceLedger, options?: NearMissOptions): NearMissAbstention;

export interface TimelineOptions extends Scope {
    from?: Time; to?: Time; sessionId?: string; order?: 'asc' | 'desc'; limit?: number; history?: boolean; includeProcedural?: boolean;
}
export interface Timeline {
    namespace: string; branch: string; events: MemoryEvent[];
    transitions: (SourceReferences & {kind: 'source' | 'relation' | 'unit'; fromId: string; toId: string | null; at: number})[];
}
export interface StatsOptions extends Scope {persistCache?: boolean}
export interface ListStaleOptions extends Scope {persistCache?: boolean}
export interface WarmIndexesResult {
    /** Visible spans with an explicit principal, branch or clock. Namespace-wide physical counts otherwise. */
    annVectors: number; keyAnnVectors: number;
    statsCached: true; procedureGraphCached: true;
}
export interface Stats {
    namespace: string; branch: string; branches: string[]; events: {active: number; total: number; tombstones: number};
    sessions: number; units: {total: number; byKind: Partial<Record<UnitKind, number>>};
    summaries: {total: number; L0: number; L1: number}; entities: number; relations: number;
    staleProcedures: number; feedbackCount: number; estimatedBytes: number; pendingWindows?: number; pendingVectors?: number;
}
export interface Transaction {
    get<T = unknown>(collection: string, partition: string, key: string): Awaitable<T | undefined>;
    list<T = unknown>(collection: string, partition: string, range?: {start?: string; end?: string}): Awaitable<{key: string; value: T}[]>;
    put(collection: string, partition: string, key: string, value: unknown): Awaitable<unknown>;
    delete(collection: string, partition: string, key: string): Awaitable<unknown>;
}
export class StorageAdapter {
    transaction<T>(mode: 'readonly' | 'readwrite', work: (tx: Transaction) => Awaitable<T>): Promise<T>;
}
export class InMemoryAdapter extends StorageAdapter {}
export class IndexedDBAdapter extends StorageAdapter {
    constructor(db: IDBDatabase);
    static open(name?: string, options?: {version?: number; factory?: IDBFactory;
        upgrade?(context: {db: IDBDatabase; oldVersion: number; tx: IDBTransaction; records: Transaction}): Awaitable<void>}): Promise<IndexedDBAdapter>;
    close(): void;
}
export interface UnitInput extends Omit<Partial<MemoryUnit>, 'validFrom' | 'validTo' | 'eventTime' | 'dependsOn'>, SourceReferences {
    kind: UnitKind; content: string; sourceIds: string[]; validFrom?: Time; validTo?: Time | null;
    eventTime?: {from: Time; to?: Time}; dependsOn?: (string | Dependency)[];
}
export interface DerivedInput {
    units?: UnitInput[];
    summaries?: (Omit<Partial<Summary>, 'timeline'> & Pick<Summary, 'topic' | 'content' | 'level' | 'sourceIds'> & {timeline?: Time})[];
    entities?: (Partial<Entity> & Pick<Entity, 'canonicalName' | 'sourceIds'>)[];
    relations?: (Omit<Partial<Relation>, 'validFrom' | 'validTo'> & Pick<Relation, 'subjectId' | 'predicate' | 'sourceIds'> &
        ({objectId: string} | {objectText: string}) & {validFrom?: Time; validTo?: Time | null})[];
    closures?: {id: string; by: string}[];
}
export interface Closure {id: string; by: string; ingestedAt: number}
export interface DerivedResult {
    units: MemoryUnit[]; summaries: Summary[]; closures: Closure[]; entities?: Entity[]; relations?: Relation[];
    graphClosures?: (Closure & {unitId: string | null; byUnitId: string | null})[];
    usage?: ConsolidationUsage; pendingWindows?: number;
}
export type ConsolidationUsage = Record<'calls' | 'attempts' | 'failures' | 'inputTokens' | 'outputTokens' |
    'missingInputUsage' | 'missingOutputUsage' | 'cachedInputTokens' | 'timeMs' | 'cacheHits' | 'cacheMisses' |
    'coalesced' | 'truncated' | 'rejected' | 'committedWindows' | 'skippedWindows', number>;
export interface WindowPart {key: string; event: MemoryEvent; access: string; target: boolean; text: string}
export interface Extraction {
    units: {kind: UnitKind; content: string; refs: number[]; validFrom: number; assertedAt: number; eventTime?: Interval}[];
    triples: {unit: number; subject: string; predicate: string; object: string; cardinality: 'one' | 'many';
        objectKind?: string; confidence?: number}[];
    aliases: {canonicalName: string; aliases: string[]; refs: number[]; kind?: string}[];
    observations: {content: string; refs: number[]}[]; rejected: number;
}
export class ConsolidationPipeline {
    readonly id: string;
    constructor(options: Extractor & {cache?: StorageAdapter; maxCharacters?: number; maxTurns?: number;
        maxTokens?: number; packSessions?: boolean; maxAssistantCharacters?: number | null; maxUserCharacters?: number; maxUnits?: number});
    extractStructured(request: ModelRequest): Awaitable<ModelResponse>;
    plan(events: MemoryEvent[], completed: Set<string>): WindowPart[][];
    prepare(window: WindowPart[], options?: {storage?: StorageAdapter; usage?: ConsolidationUsage}): Promise<{
        key: string; window: WindowPart[]; result: Extraction}>;
}
export interface Branch {id: string; parent: string | null; head: number; forkSeq: number; parentDerivedVersion?: number}
export interface BranchDiff {commonSourceIds: string[]; left: MemoryEvent[]; right: MemoryEvent[];
    procedures?: {left: MemoryUnit[]; right: MemoryUnit[]}; observations?: {left: Summary[]; right: Summary[]}}
export interface Snapshot {
    format: 'universal-memory'; version: 1; namespace: string; branches: (Branch & {
        events: MemoryEvent[]; units: MemoryUnit[]; summaries: Summary[]; entities?: Entity[]; relations?: Relation[];
        closures?: Closure[]; graphClosures?: NonNullable<DerivedResult['graphClosures']>; derivedVersion?: number;
        observerProgress?: {configuration: string; parts: [string, number][]; recordedAt: number; version: number}[];
        dirty?: {id: string; origin: string; sourceId: string; cause: string; table?: string}[];
        derivedBirths?: {table: string; id: string; version: number; seq: number}[];
        erasureMarkers?: Pick<MemoryEvent, 'id' | 'occurredAt' | 'ingestedAt' | 'visibility' | 'seq'>[];
        redactedSources?: Pick<MemoryEvent, 'id' | 'occurredAt' | 'ingestedAt' | 'visibility' | 'seq' | 'replaces'>[]})[];
}
export interface RepairResult {
    units: MemoryUnit[]; closures: Closure[]; repairedCount: number; skippedHealthyCount: number; repairTokens: number;
    usage: Usage; unresolved: {id: string; staleReasons: StaleReason[]}[]; conflicts: string[];
}
export interface RepairOptions extends Scope {
    mode?: 'fast' | 'full'; maxRepairs?: number; maxTokens?: number; signal?: AbortSignal;
    extractor?: Extractor | Extractor['extract']; reflector?: Extractor | Extractor['extract'];
    repairer?(input: {procedure: StaleProcedure; changes: {kind: Dependency['kind'];
        before: MemoryEvent | MemoryUnit | Relation | Entity; after: MemoryEvent | MemoryUnit | Relation | Entity}[]}):
        Awaitable<Partial<Pick<MemoryUnit, 'content' | 'steps' | 'strategy' | 'antiPattern' | 'verificationChecks'>>>;
}
export interface EngineOptions {
    storage?: StorageAdapter; clock?: () => number; encoder?: Encoder; mode?: 'fast' | 'full';
    pipeline?: ConsolidationPipeline; planner?: Planner; reflector?: Extractor; extractor?: Extractor; reranker?: Reranker;
    observer?: Observer; recallPreset?: RecallPreset | 'sota';
    consolidator?(input: {events: MemoryEvent[]; namespace: string; branch: string}): Awaitable<DerivedInput>;
}
export type IngestOptions = Scope & {rolling?: {windowTurns?: number}};
export class MemoryEngine {
    constructor(options?: EngineOptions);
    ingest(input: EventInput, options?: IngestOptions): Promise<MemoryEvent>;
    ingest(input: EventInput[], options?: IngestOptions): Promise<MemoryEvent[]>;
    foldHistory(options?: Scope & {windowTurns?: number}): Promise<{throughSeq: number; pendingTurns: number}>;
    invalidate(sourceId: string, options?: Scope): Promise<{invalidated: boolean}>;
    fork(options: Scope & {branch: string; from?: string; atSeq?: number}): Promise<Branch>;
    diff(options: Scope & {right: string; left?: string; procedural?: boolean; observations?: boolean}): Promise<BranchDiff>;
    expand(sourceIds: string[], options?: Scope & {history?: boolean}): Promise<MemoryEvent[]>;
    observeSessions(options?: ObserveOptions): Promise<ObserveResult>;
    consolidate(options: ObserveOptions & {mode: 'observe'}): Promise<ObserveResult>;
    consolidate(options?: DerivedInput & Scope & {mode?: 'fast' | 'full'; level?: 'cells' | 'profiles' | 'graph';
        maxWindows?: number; dirtyThreshold?: number; concurrency?: number; signal?: AbortSignal}): Promise<DerivedResult>;
    indexPending(options?: Scope & {batchSize?: number}): Promise<number>;
    warmIndexes(options?: Scope): Promise<WarmIndexesResult>;
    recall(query: string, options?: RecallOptions): Promise<RecallPack>;
    reflect(query: string, options?: RecallOptions): Promise<ReflectResult>;
    ingestTrajectory(input: Trajectory, options?: Scope & {id?: string; occurredAt?: Time; sessionId?: string; visibility?: Visibility}):
        Promise<{trajectoryId: string; event: MemoryEvent}>;
    consolidateProcedures(options?: Scope & {mode?: 'fast' | 'full'; extractor?: Extractor | Extractor['extract'];
        pipeline?: ConsolidationPipeline | Extractor; modelKey?: string; maxTokens?: number; signal?: AbortSignal}): Promise<{
            units: MemoryUnit[]; distilledCount: number; skippedCount: number; usage: Usage & {
                cacheHits: number; missingInputUsage: number; missingOutputUsage: number}}>;
    recordFeedback(memoryIds: string | string[], options: Feedback): Promise<{event: MemoryEvent; memoryIds: string[]}>;
    listStaleProcedures(options?: ListStaleOptions): Promise<StaleProcedure[]>;
    listUnits(options?: Scope & Pick<RecallOptions, 'kinds' | 'history' | 'scopeContext' | 'includeStale'>): Promise<MemoryUnit[]>;
    repairStaleProcedures(options?: RepairOptions): Promise<RepairResult>;
    timeline(options?: TimelineOptions): Promise<Timeline>;
    stats(options?: StatsOptions): Promise<Stats>;
    /** Full backups are namespace-wide and cannot be combined with principal, branch or clock filters. */
    exportSnapshot(options?: Scope & {full?: boolean}): Promise<Snapshot>;
    importSnapshot(snapshot: Snapshot, options?: {namespace?: string}): Promise<{namespace: string; branches: number; events: number}>;
}
type StorageChoice = {storage: StorageAdapter; db?: never; indexedDB?: never} | {db: string; storage?: never; indexedDB?: never} |
    {storage?: never; db?: never; indexedDB?: true | string | IDBFactory | {name?: string; factory?: IDBFactory}};
type EmbeddingChoice = {encoder?: Encoder; embedding?: never} | {encoder?: never; embedding?:
    Encoder | (OllamaOptions & {provider?: 'ollama'}) | (OpenAIEmbeddingOptions & {provider: 'openai'})};
export type MemoryOptions = StorageChoice & EmbeddingChoice & {clock?: () => number} & (
    // A dynamically selected preset can use the options common to all six factories.
    {preset: MemoryPreset; observer?: never; llm?: never; cacheDb?: never; planner?: never; reflector?: never; reranker?: never} |
    {preset?: 'fast'; observer?: Observer | OpenAIOptions; llm?: never; cacheDb?: never; planner?: never; reflector?: never; reranker?: never} |
    {preset: 'fast-v2' | 'fast-v3'; reranker?: Reranker | RerankerOptions; observer?: never; llm?: never;
        planner?: never; reflector?: never; cacheDb?: never} |
    {preset: 'hyper' | 'hyper-v2'; llm?: Extractor | OpenAIOptions; observer?: Observer | OpenAIOptions; cacheDb?: string; reranker?: Reranker | RerankerOptions} |
    {preset: 'sota'; llm?: Extractor | OpenAIOptions; observer?: Observer | OpenAIOptions; cacheDb?: string;
        planner?: Planner | PlannerOptions | (OpenAIOptions & Pick<PlannerOptions, 'capacity' | 'cache'>);
        reflector?: Extractor | OpenAIOptions; reranker?: Reranker | RerankerOptions});
export interface MemoryHandle {engine: MemoryEngine; storage: StorageAdapter; close(): Promise<void>}
export function createMemory(options?: MemoryOptions): Promise<MemoryHandle>;

export interface Passage {
    id: string; key: string; seq: number; sessionId: string; occurredAt: number; speaker: string;
    role?: string; part: number; index: number; start: number; end: number; text: string; length: number;
    terms: Map<string, [number, number]>; phrases: Map<string, number>;
}
export interface SearchView {
    query: string; rows: Passage[]; byKey: Map<string, Passage>; position: Map<string, number>;
    weights: Map<string, number>; lexical: {passage: Passage; score: number}[]; speakers: Set<string>;
    word(term: string): string[]; phrase(term: string): string[]; preferRole?: string;
    clock: {windows: Interval[]; order?: string; explicit: boolean; allows(row: Passage): boolean; weight(row: Passage): number};
}
export interface RankedHit {passage: Passage; score: number; matches: string[]; channels: Record<string, number>;
    strongest: number; terms: string[]; via?: string}
export interface Ranking {
    candidates: RankedHit[]; weights: Map<string, number>; speakers: Set<string>;
    usedAnn: boolean; denseScores: Map<string, number>;
    plan: {limit: number; deep: boolean; rounds: number; breadth: number; denseWeight: number; channels: Record<string, number>};
}
export class RetrievalIndex {
    delete(id: string): void;
    set(row: {id: string; seq: number; sessionId: string; occurredAt: number; speaker: string; annotation?: string;
        parts: {text: string; speaker?: string; role?: string; passages?: {start: number; end: number; length: number;
            terms: Iterable<[string, [number, number]]>; phrases: Iterable<[string, number]>}[]}[]}): void;
    archiveCandidates(queries: string[], allowed: Set<string>, width?: number): Set<string> | undefined;
    postingView<T>(allowed: Set<string> | Map<string, unknown>, project: (passage: Passage) => T):
        Pick<SearchView, 'word' | 'phrase'> & {byKey: Map<string, T>};
    prepare(query: string, options?: {allowed?: Set<string>; temporal?: TemporalOptions | false; referenceTime?: Time; preferRole?: string}): SearchView;
}
export interface PackedVector {values: Int8Array; norm: number}
export type HnswKey = string | number;
export interface HnswOptions {
    M?: number; efConstruction?: number; efSearch?: number; exactThreshold?: number; maxLayer?: number;
}
export interface HnswSearchOptions<K extends HnswKey = HnswKey> {
    filter?: Set<K> | ((key: K) => boolean); efSearch?: number; exactThreshold?: number; minScore?: number;
}
export interface HnswHit<K extends HnswKey = HnswKey> {key: K; score: number}
export interface HnswSearchStats<K extends HnswKey = HnswKey> {
    results: HnswHit<K>[]; visited: number; exact: boolean;
}
export interface HnswSnapshot<K extends HnswKey = HnswKey, V = Int8Array> {
    formatVersion: 1; options: Required<HnswOptions>; dimensions: number; entry: number;
    nodes: {key: K; norm: number; values: V; links: number[][]; deleted: boolean}[];
}
export function annThreshold(value?: number): number;
export class HnswIndex<K extends HnswKey = HnswKey> {
    constructor(options?: HnswOptions);
    readonly size: number; readonly totalSlots: number; readonly deletedCount: number;
    readonly dimensions: number; readonly layers: number;
    has(key: K): boolean;
    entries(): Generator<[K, PackedVector], void, unknown>;
    add(key: K, vector: PackedVector): this;
    delete(key: K): boolean;
    compact(): this;
    search(query: PackedVector, k: number, options?: HnswSearchOptions<K>): HnswHit<K>[];
    searchWithStats(query: PackedVector, k: number, options?: HnswSearchOptions<K>): HnswSearchStats<K>;
    serialize(): HnswSnapshot<K>;
    static deserialize<K extends HnswKey>(snapshot: HnswSnapshot<K, Int8Array | Record<number, number>>): HnswIndex<K>;
}
export function rankEvidence(view: SearchView, options?: {queryVector?: PackedVector; vectorFor?(passage: Passage): PackedVector | undefined;
    ann?: false | {size: number; dimensions: number; has?(key: string): boolean;
        search(query: PackedVector, k: number, options: {filter: Set<string>}): {key: string; score: number}[]};
    semantic?: {source: string; score: number}[]; limit?: number; adaptive?: boolean; graph?: boolean; walk?: boolean; temporalRoute?: boolean}): Ranking;
export function selectEvidence(ranking: Ranking, externalScores?: Map<string, number>): RankedHit[];
