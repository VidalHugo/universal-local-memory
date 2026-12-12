import {InMemoryAdapter, serialQueue} from './storage.mjs';
import {canRead, count, identifier, ids, isLearnedProcedure, makeEvent, sameData, scopeOf, time} from './model.mjs';
import {branchRecord, readEvent, writeEvent, assertRevision, view} from './events.mjs';
import {consolidateRows, derivedLayers, dirtyDerived, mergeDerived, visibleDerived} from './derived.mjs';
import {bytes, recallPack} from './retrieval.mjs';
import {packVector} from './vectors.mjs';
import {readSnapshot, writeSnapshot} from './snapshot.mjs';
import {appendVectors, BranchIndexCache, derivedKey, keyModel} from './branch-index.mjs';
import {passageVersion} from './text.mjs';
import {rankEvidence, rerankItems, rerankerScores, selectEvidence} from './search.mjs';
import {consolidationLevels, consolidationUsage} from './consolidation.mjs';
import {materializeExtraction} from './materialize.mjs';
import {refreshProfiles} from './reflector.mjs';
import {partitionKey} from './lineage.mjs';
import {foldWindows} from './rolling.mjs';
import {augmentEvidence} from './augment.mjs';
import {QueryPlanner} from './planner.mjs';
import {contextBudget, renderContext} from './context-window.mjs';
import {queryEmbeddings, recallFive} from './stage-two.mjs';
import {reflectPack, reflectionContext, ReflectionAssistant} from './reflect.mjs';
import {assessAbstention, evidenceRows} from './abstention.mjs';
import {needsAssistedReflection} from './reflection-policy.mjs';
import {assistReader} from './abstention-threshold.mjs';
import {ingestTrajectory, consolidateProcedures, recordFeedback, feedbackIndex, utilityView, matchScope, procedureWarning} from './procedural.mjs';
import {procedureDependencyView, listStaleProcedures, repairStaleProcedures} from './procedural-repair.mjs';
import {checkRecallOptions, recallScopedUnits} from './scoped-recall.mjs';
import {advanceWindowProgress, readStatsCached, readTimeline, warmStats} from './inspection.mjs';
import {groundRecall, renderRoleContext} from './role-packing.mjs';
import {diversify, sessionPolicy} from './session-retrieval.mjs';
import {temporalPlan} from './temporal.mjs';

const allTimes = 8.64e15;
const deterministicPlan = Symbol('deterministic reflection plan');
const recallPresets = new Set(['fast-v2', 'fast-v3', 'hyper', 'hyper-v2']);
const enhancedFlags = ['evidenceLedger', 'l1ZoomIn', 'l1DenseRanking', 'assistantFullReveal', 'bridgeExpansion', 'calibratedAbstention'];
const scopedView = options => ['principal', 'branch', 'asOf', 'knownAt'].some(field => field in options);

function recallOptions(input, factory) {
    for (const flag of enhancedFlags) {
        if (input[flag] !== undefined && typeof input[flag] !== 'boolean') throw new TypeError(flag + ' must be boolean');
    }
    const named = recallPresets.has(input.preset) ? input.preset : undefined;
    const selected = input.memoryPreset ?? named ?? (factory === 'sota' ? undefined : factory);
    const next = selected === 'hyper-v2' || selected === 'fast-v3';
    const preset = input.layers === 'hyper' && !next ? 'hyper' : selected;
    if (preset !== undefined && !recallPresets.has(preset)) throw new TypeError('Unknown recall preset');
    if (input.layers !== undefined && input.layers !== 'hyper') throw new TypeError('Unknown memory layers');
    const options = {...input};
    if (named) delete options.preset;
    if (preset) {
        options.roleAwarePacking ??= true;
        options.sessionDiversity ??= true;
        options.adaptiveDepth ??= true;
        options.temporalHeaders ??= true;
    }
    if (next) {
        options.proceduralFraming ??= true;
        options.evidenceLedger ??= true;
        options.assistantFullReveal ??= true;
        options.bridgeExpansion ??= true;
        options.calibratedAbstention ??= true;
    }
    if (preset === 'hyper-v2') {
        options.l1ZoomIn ??= true;
        options.l1DenseRanking ??= true;
        options.l1BudgetRatio ??= 0.72;
    }
    if (preset === 'hyper' || preset === 'hyper-v2' || options.l1ZoomIn || options.l1DenseRanking) options.layers = 'hyper';
    const strictSources = next || enhancedFlags.some(flag => options[flag]);
    const enhanced = preset || options.roleAwarePacking || options.sessionDiversity || options.temporalHeaders ||
        options.adaptiveDepth || strictSources;
    if (enhanced && (options.budgetTokens === undefined || strictSources && options.budgetTokens === null) && options.preset === undefined) {
        options.budgetTokens = preset === 'hyper-v2' ? 12000 : preset === 'hyper' ? 8000 : 4000;
    }
    return {options, enhanced, strictSources};
}

export class MemoryEngine {
    #storage;
    #clock;
    #encoder;
    #consolidator;
    #reranker;
    #mode;
    #pipeline;
    #extractor;
    #repairModel;
    #planner;
    #observer;
    #recallPreset;
    #localPlanner = new QueryPlanner();
    #reflector;
    #integrate = serialQueue();
    #index = new BranchIndexCache();

    constructor({storage = new InMemoryAdapter(), clock = Date.now, encoder, consolidator, reranker,
        mode = 'fast', pipeline, planner = new QueryPlanner(), reflector, extractor, observer, recallPreset} = {}) {
        if (encoder) identifier(encoder.id, 'encoder id');
        this.#storage = storage;
        this.#clock = clock;
        this.#encoder = encoder;
        this.#consolidator = consolidator;
        this.#mode = writeMode(mode);
        this.#pipeline = pipeline;
        this.#extractor = extractor ?? (pipeline?.extractStructured && {
            modelKey: pipeline.id, extract: request => pipeline.extractStructured(request)});
        this.#repairModel = this.#extractor ?? reflector;
        this.#observer = observer ?? this.#extractor;
        this.#recallPreset = recallPreset;
        if (typeof planner.plan !== 'function') throw new TypeError('planner must implement plan(query, options)');
        this.#planner = planner;
        if (reflector) this.#reflector = new ReflectionAssistant(reflector);
        if (reranker !== undefined && typeof reranker !== 'function') throw new TypeError('reranker must be a function');
        this.#reranker = reranker;
    }

    #now() { return time(this.#clock(), 'clock'); }
    #model() { return this.#encoder && this.#encoder.id + '/passages-' + passageVersion; }

    ingestTrajectory(trajectory, options = {}) {
        return ingestTrajectory(this.#storage, () => this.#now(), trajectory, options);
    }

    consolidateProcedures(options = {}) {
        return this.#integrate(() => consolidateProcedures(this.#storage, () => this.#now(),
            options, options.extractor ?? this.#extractor));
    }

    recordFeedback(memoryIds, options = {}) {
        return recordFeedback(this.#storage, () => this.#now(), memoryIds, options);
    }

    listStaleProcedures(options = {}) {
        return listStaleProcedures(this.#storage, {...scopeOf(options, this.#now()), procedural: true, strictSources: true}, options);
    }

    repairStaleProcedures(options = {}) {
        return this.#integrate(() => {
            const now = this.#now(), scope = {...scopeOf(options, now), procedural: true, strictSources: true};
            if (scope.asOf !== now || scope.knownAt !== now) throw new Error('Repair requires the current branch view');
            const model = options.extractor ?? options.reflector ?? this.#repairModel;
            return repairStaleProcedures(this.#storage, scope, {...options, extractor: model?.extract ?? model, now: () => this.#now()});
        });
    }

    async listUnits(options = {}) {
        checkRecallOptions(options);
        const scope = {...scopeOf(options, this.#now()), procedural: true, strictSources: true};
        return this.#storage.transaction('readonly', async tx => {
            const state = await view(tx, scope);
            const merged = mergeDerived(await derivedLayers(tx, scope, state.spans), scope, state);
            const visible = visibleDerived(merged, scope, options.history === true);
            return projectUnits(visible, merged, state, scope, {...options, includeStale: options.includeStale ?? true})
                .items.map(item => item.row).filter(row => row.kind && (options.kinds?.includes(row.kind) ?? true));
        });
    }

    async ingest(input, options = {}) {
        const batch = Array.isArray(input) ? input : [input];
        if (!batch.length) return [];
        const now = this.#now();
        const scope = scopeOf({namespace: batch[0]?.namespace, branch: batch[0]?.branch, ...options}, now);
        const rows = await this.#storage.transaction('readwrite', async tx => {
            let branch = await branchRecord(tx, scope.namespace, scope.branch);
            const output = [];
            for (const item of batch) {
                if (['trajectory', 'feedback'].includes(item?.metadata?.memoryType)) {
                    throw new TypeError('Use ingestTrajectory or recordFeedback for procedural events');
                }
                const id = item?.id;
                const prior = id == null ? undefined : await readEvent(tx, scope.namespace, identifier(id, 'event id'));
                const event = makeEvent(item, scope, prior?.seq ?? branch.head + 1, prior?.ingestedAt ?? now);
                if (prior) {
                    if (item.occurredAt == null) event.occurredAt = prior.occurredAt;
                    if (!canRead(prior, scope.principal) || !sameData(prior, event)) {
                        throw new Error('Event id already used with different content or scope');
                    }
                    output.push(prior);
                    continue;
                }
                if (event.replaces) {
                    const state = await view(tx, {...scope, asOf: allTimes, knownAt: allTimes});
                    assertRevision(event, state.active.get(event.replaces));
                    await dirtyDerived(tx, scope, state, [event.replaces], event);
                }
                await writeEvent(tx, event);
                branch = {...branch, head: event.seq};
                await tx.put('branches', scope.namespace, scope.branch, branch);
                output.push(event);
            }
            if (options.rolling) await foldWindows(tx, scope, branch, options.rolling, now);
            return output;
        });
        return Array.isArray(input) ? rows : rows[0];
    }

    async foldHistory(options = {}) {
        const now = this.#now(), scope = scopeOf(options, now);
        return this.#storage.transaction('readwrite', async tx =>
            foldWindows(tx, scope, await branchRecord(tx, scope.namespace, scope.branch), options, now));
    }

    async invalidate(sourceId, options = {}) {
        identifier(sourceId, 'sourceId');
        const now = this.#now(), scope = scopeOf(options, now);
        return this.#storage.transaction('readwrite', async tx => {
            const state = await view(tx, {...scope, asOf: allTimes, knownAt: allTimes});
            let source = state.known.get(sourceId);
            if (!source) return {invalidated: false};
            const successors = new Map([...state.known.values()].filter(row => row.replaces)
                .map(row => [row.replaces, row]));
            while (successors.has(source.id)) source = successors.get(source.id);
            const branch = state.spans[0].record;
            const tombstone = makeEvent({role: 'system', tombstone: true, replaces: source.id,
                visibility: source.visibility, occurredAt: Math.max(now, source.occurredAt), ingestedAt: now},
            scope, branch.head + 1, now, true);
            assertRevision(tombstone, source);
            const chain = [];
            for (let row = source; row; row = state.known.get(row.replaces)) chain.push(row.id);
            await dirtyDerived(tx, scope, state, chain, tombstone);
            await writeEvent(tx, tombstone);
            await tx.put('branches', scope.namespace, scope.branch, {...branch, head: tombstone.seq});
            return {invalidated: true};
        });
    }

    async fork({branch, from = 'main', atSeq, ...options} = {}) {
        identifier(branch, 'branch');
        identifier(from, 'parent branch');
        if (branch === 'main' || branch === from) throw new Error('Choose a new branch id');
        const {namespace} = scopeOf(options, this.#now());
        return this.#storage.transaction('readwrite', async tx => {
            const parent = await branchRecord(tx, namespace, from);
            const forkSeq = count(atSeq ?? parent.head, 'atSeq');
            if (forkSeq > parent.head) throw new RangeError('Fork is beyond the parent head');
            const prior = await tx.get('branches', namespace, branch);
            if (prior) {
                if (prior.parent === from && prior.forkSeq === forkSeq) return prior;
                throw new Error('Branch id already exists');
            }
            const parentDerivedVersion = await tx.get('derivedVersions', '', partitionKey(namespace, from)) ?? 0;
            const row = {id: branch, parent: from, forkSeq, head: forkSeq, parentDerivedVersion};
            await tx.put('branches', namespace, branch, row);
            return row;
        });
    }

    async diff({left = 'main', right, ...options} = {}) {
        const now = this.#now();
        const a = scopeOf({...options, branch: identifier(left, 'left branch')}, now);
        const b = scopeOf({...options, branch: identifier(right, 'right branch')}, now);
        return this.#storage.transaction('readonly', async tx => {
            const [l, r] = await Promise.all([view(tx, a), view(tx, b)]);
            const commonSourceIds = [...l.active.keys()].filter(id => r.active.has(id));
            const difference = {commonSourceIds,
                left: [...l.active.values()].filter(event => !r.active.has(event.id)),
                right: [...r.active.values()].filter(event => !l.active.has(event.id))};
            if (options.procedural) {
                const current = async (scope, state) => {
                    const scoped = {...scope, procedural: true, strictSources: true};
                    const merged = mergeDerived(await derivedLayers(tx, scoped, state.spans), scoped, state);
                    const rows = projectUnits(visibleDerived(merged, scoped, false), merged, state, scoped,
                        {kinds: ['procedure'], includeStale: true}).items;
                    return new Map(rows.map(({row}) => [row.id, row]));
                };
                const [one, two] = await Promise.all([current(a, l), current(b, r)]);
                const changed = (from, other) => [...from.values()].filter(row => !sameData(row, other.get(row.id)));
                difference.procedures = {left: changed(one, two), right: changed(two, one)};
            }
            if (options.observations) {
                const observations = async (scope, state) => {
                    const merged = mergeDerived(await derivedLayers(tx, scope, state.spans), {...scope, strictSources: true}, state);
                    return merged.summaries.filter(row => row.observation && row.sourceIds.every(id => state.active.has(id)));
                };
                const [one, two] = await Promise.all([observations(a, l), observations(b, r)]);
                const unique = (rows, other) => {
                    const ids = new Set(other.map(row => row.id));
                    return rows.filter(row => !ids.has(row.id));
                };
                difference.observations = {left: unique(one, two), right: unique(two, one)};
            }
            return difference;
        });
    }

    async expand(sourceIds, options = {}) {
        const requested = ids(sourceIds, 'sourceIds');
        const scope = scopeOf(options, this.#now());
        return this.#storage.transaction('readonly', async tx => {
            const {known, active} = await view(tx, scope);
            const source = options.history === true ? known : active;
            return requested.filter(id => source.has(id)).map(id => source.get(id));
        });
    }

    async timeline(options = {}) {
        const scope = scopeOf(options, this.#now());
        return this.#storage.transaction('readonly', async tx => readTimeline(tx, await view(tx, scope), scope, options));
    }

    async stats(options = {}) {
        const scope = scopeOf(options, this.#now());
        return readStatsCached(this.#storage, scope, options, this.#statsConfig(scope));
    }

    #statsConfig(scope) {
        const model = this.#model();
        return {model, pipeline: this.#pipeline, index: this.#index, pendingIds: async (tx, state) => {
            const raw = [], keys = [];
            for (const job of pendingVectors(await this.#vectorInput(tx, scope, model, state))) {
                (job.augmented ? keys : raw).push(job.id);
            }
            return [raw, keys];
        }};
    }

    async #updateIndexes(work) {
        try {
            return await this.#storage.transaction('readwrite', work);
        } catch (error) {
            // The live graph may already have accepted the uncommitted batch.
            this.#index.clear();
            throw error;
        }
    }

    async warmIndexes(options = {}) {
        const scope = scopeOf(options, this.#now()), model = this.#model();
        const scoped = scopedView(options);
        return this.#updateIndexes(async tx => {
            let annVectors = model ? await this.#index.persistAnn(tx, scope.namespace, model) : 0;
            let keyAnnVectors = model ? await this.#index.persistAnn(tx, scope.namespace, keyModel(model)) : 0;
            const state = await warmStats(tx, scope, options, this.#statsConfig(scope));
            // Only a namespace-wide maintenance call reports physical index
            // sizes. A scoped caller sees spans from its own projection.
            if (model && scoped) {
                const {active, vectors, keys, keyIds} = await this.#vectorInput(tx, scope, model, state);
                const spans = (ids, index) => ids.keys().reduce((n, id) => n + (index.get(id)?.length ?? 0), 0);
                annVectors = spans(active, vectors);
                keyAnnVectors = spans(keyIds, keys.vectors);
            }
            return {annVectors, keyAnnVectors, statsCached: true, procedureGraphCached: true};
        });
    }

    async observeSessions(options = {}) {
        const {observeSessions} = await import('./observer.mjs');
        return this.#integrate(() => observeSessions(this.#storage, () => this.#now(), options, this.#observer));
    }

    async consolidate(options = {}) {
        if (options.mode === 'observe') return this.observeSessions(options);
        const initialTime = this.#now();
        const current = now => scopeOf({...options, asOf: now, knownAt: now}, now);
        let batch = options;
        const mode = writeMode(options.mode ?? this.#mode);
        const explicit = ['units', 'summaries', 'closures', 'entities', 'relations'].some(key => options[key] !== undefined);
        if (!explicit && mode === 'full') return this.#integrate(() => this.#consolidateFull(options, current));
        if (!explicit && options.mode !== 'fast' && this.#consolidator) {
            const scope = current(initialTime);
            const events = await this.#storage.transaction('readonly', async tx => [...(await view(tx, scope)).active.values()]);
            batch = await this.#consolidator({events, namespace: scope.namespace, branch: scope.branch});
        }
        const now = this.#now(), scope = current(now);
        return this.#storage.transaction('readwrite', async tx => {
            const state = await view(tx, scope);
            return consolidateRows(tx, scope, state, batch ?? {}, now);
        });
    }

    async #consolidateFull(options, current) {
        if (!this.#pipeline) throw new Error('Full mode requires a ConsolidationPipeline');
        const level = options.level ?? 'graph';
        if (!consolidationLevels.includes(level)) throw new TypeError('Unknown consolidation level');
        const workers = Math.min(32, count(options.concurrency ?? 4, 'concurrency'));
        const threshold = count(options.dirtyThreshold ?? 2, 'dirtyThreshold');
        if (!workers || !threshold) throw new RangeError('concurrency and dirtyThreshold must be positive');
        const scope = current(this.#now());
        const progress = partitionKey(scope.key, this.#pipeline.id, level);
        const {events, completed} = await this.#storage.transaction('readonly', async tx => ({
            events: [...(await view(tx, scope)).active.values()],
            completed: new Set((await tx.list('consolidationProgress', progress)).map(row => row.key))
        }));
        const plan = this.#pipeline.plan(events, completed);
        const limit = count(options.maxWindows ?? plan.length, 'maxWindows');
        const usage = consolidationUsage();
        const output = {units: [], summaries: [], entities: [], relations: [], closures: [], graphClosures: [], usage,
            pendingWindows: plan.length};
        for (let start = 0; start < Math.min(limit, plan.length); start += workers) {
            options.signal?.throwIfAborted();
            const results = await Promise.allSettled(plan.slice(start, Math.min(start + workers, limit)).map(async window => ({window,
                batch: await materializeExtraction(await this.#pipeline.prepare(window, {storage: this.#storage, usage}), level)})));
            const ready = results.filter(result => result.status === 'fulfilled').map(result => result.value);
            options.signal?.throwIfAborted();
            const now = this.#now(), scope = current(now);
            await this.#storage.transaction('readwrite', async tx => {
                const state = await view(tx, scope);
                const pending = ready.filter(({window}) => window.every(({event}) => state.active.has(event.id)));
                usage.skippedWindows += ready.length - pending.length;
                if (!pending.length) return;
                const batch = Object.fromEntries(['units', 'summaries', 'entities', 'relations'].map(key =>
                    [key, pending.flatMap(row => row.batch[key])]));
                const stored = await consolidateRows(tx, scope, state, batch, now);
                for (const key of Object.keys(stored)) output[key].push(...stored[key]);
                usage.rejected += pending.reduce((total, row) => total + row.batch.ungroundedTriples, 0);
                for (const {window} of pending) for (const part of window) if (part.target) {
                    await tx.put('consolidationProgress', progress, part.key, true);
                }
                await advanceWindowProgress(tx, scope, progress, this.#pipeline, state);
                usage.committedWindows += pending.length;
            });
            const failure = results.find(result => result.status === 'rejected');
            if (failure) throw new Error('Consolidation window failed', {cause: failure.reason});
        }
        if (level !== 'cells') {
            const now = this.#now(), scope = current(now);
            output.summaries.push(...await this.#storage.transaction('readwrite', async tx =>
                refreshProfiles(tx, scope, await view(tx, scope), now, threshold)));
        }
        output.pendingWindows -= usage.committedWindows;
        return output;
    }

    // Schedule this operation from an idle task. Model work never holds a write transaction.
    async indexPending(options = {}) {
        if (!this.#encoder) return 0;
        const model = this.#model(), batchSize = count(options.batchSize ?? 12, 'batchSize');
        if (!batchSize) return 0;
        const scope = scopeOf(options, this.#now());
        const jobs = await this.#storage.transaction('readonly', async tx => {
            const pending = [];
            for (const {id, augmented, text, passages} of pendingVectors(await this.#vectorInput(tx, scope, model))) {
                pending.push({id, augmented, texts: passages.map(({start, end}) => text.slice(start, end))});
                if (pending.length >= batchSize) break;
            }
            return pending;
        });
        if (!jobs.length) return 0;
        const texts = jobs.flatMap(job => job.texts);
        const vectors = await this.#encoder.passages(texts);
        if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new Error('Incomplete embedding batch');
        const packed = vectors.map(packVector);
        if (packed.some(vector => vector.values.length !== packed[0].values.length)) throw new Error('Inconsistent embedding dimensions');
        return this.#updateIndexes(async tx => {
            const {active, vectors, keys, keyIds} = await this.#vectorInput(tx,
                scopeOf({...options, asOf: undefined, knownAt: undefined}, this.#now()), model);
            let offset = 0;
            const records = [], derived = [];
            for (const job of jobs) {
                const end = offset + job.texts.length;
                const eligible = job.augmented ? keyIds.has(job.id) && !keys.vectors.has(job.id) : active.has(job.id) && !vectors.has(job.id);
                if (eligible) (job.augmented ? derived : records).push({id: job.id, vectors: packed.slice(offset, end)});
                offset = end;
            }
            for (const [name, batch] of [[model, records], [keyModel(model), derived]]) {
                if (!batch.length) continue;
                await appendVectors(tx, scope.namespace, name, batch);
                await this.#index.persistAnn(tx, scope.namespace, name, batch);
            }
            return records.length + derived.length;
        });
    }

    async #vectorInput(tx, scope, model, state) {
        state ??= await this.#index.read(tx, scope, model);
        const {visible, keys} = await this.#readDerived(tx, {...scope, strictSources: true}, state, model, true);
        return {...state, keys, keyIds: new Set(visible.items.map(item => derivedKey(item.row)).filter(Boolean))};
    }

    async #projectDerived(tx, scope, state) {
        const layers = await derivedLayers(tx, scope, state.spans, (tx, key) => this.#index.loadDerived(tx, key));
        const merged = mergeDerived(layers, scope, state);
        return {merged, layers};
    }

    async #readDerived(tx, scope, state, model, history) {
        const {merged, layers} = await this.#projectDerived(tx, scope, state);
        const visible = visibleDerived(merged, scope, history);
        const keys = await this.#index.readKeys(tx, scope, state, layers, model);
        return {merged, visible, keys};
    }

    async #reflect(query, pack, options) {
        const mode = options.reflectionMode ?? 'deterministic';
        if (!['deterministic','assisted','adaptive'].includes(mode)) throw new RangeError('Unknown reflectionMode');
        const referenceTime = options.referenceTime ?? options.queryTime ?? options.asOf ?? this.#now();
        const result = reflectPack(query, pack, {referenceTime});
        if (mode === 'deterministic') return result;
        if (mode === 'adaptive' && (!this.#reflector || !pack.contextText ||
            pack.trace.contextTokens + 20 > pack.trace.packing.tokenCap || pack.trace.contextBytes >= pack.trace.budget ||
            !needsAssistedReflection(query,evidenceRows(pack),result,pack.trace.packing))) return result;
        if (!this.#reflector) throw new Error('Assisted reflection requires a configured reflector');
        const scope = [options.namespace ?? 'default', options.branch ?? 'main', options.principal ?? null,
            options.asOf ?? null, options.knownAt ?? null];
        const assisted = await this.#reflector.assist(query, pack, result, {scope, signal: options.signal, compact:mode === 'adaptive'});
        return mode === 'adaptive' ? {...assisted,policy:mode} : assisted;
    }

    async reflect(query, options = {}) {
        const now = this.#now(), fixed = {asOf: now, knownAt: now, ...options};
        const mode = options.reflectionMode ?? 'deterministic';
        const pack = await this.recall(query, {...fixed, retrievalStage: 'S3-A',
            [deterministicPlan]: mode === 'deterministic' || mode === 'adaptive' && !this.#reflector});
        const reflection = await this.#reflect(query, pack, {...options, referenceTime: options.referenceTime ?? options.queryTime ?? fixed.asOf});
        const abstention = pack.abstention ?? assessAbstention(query, pack, {threshold: options.abstentionThreshold});
        return {...reflection, abstention, shouldAbstain: abstention.shouldAbstain, confidence: abstention.confidence};
    }

    async recall(query, options = {}) {
        if (typeof query !== 'string') throw new TypeError('query must be a string');
        const resolved = recallOptions(options, this.#recallPreset);
        options = resolved.options;
        const {enhanced} = resolved;
        checkRecallOptions(options);
        const gatedReader = this.#reranker && (options.budgetTokens !== undefined || options.preset !== undefined);
        const stage = options.retrievalStage ?? ((gatedReader || this.#recallPreset === 'sota') && !enhanced ? 'S3-C' : 'S2-D');
        if (!['S1','S2-A','S2-B','S2-C','S2-D','S3-A','S3-B','S3-C'].includes(stage)) throw new RangeError('Unknown retrieval stage');
        if (options.expandNeighbors !== undefined && ![0, 1].includes(options.expandNeighbors)) throw new RangeError('expandNeighbors must be 0 or 1');
        const scope = scopeOf(options, this.#now());
        scope.procedural = ['scopeContext', 'kinds', 'includeStale'].some(key => options[key] !== undefined);
        scope.strictSources = resolved.strictSources || scope.procedural;
        const limits = await contextBudget(stage.startsWith('S3-') ? {preset: 'balanced', ...options} : options);
        const budget = limits.budget, limit = count(options.limit ?? (limits.countTokens ? 10 : 3), 'limit');
        const model = options.semantic === false ? null : this.#model();
        const referenceTime = time(options.referenceTime ?? options.queryTime ?? scope.asOf, 'referenceTime');
        const planner = options[deterministicPlan] ? this.#localPlanner : this.#planner;
        const plan = stage === 'S1' && !enhanced ? null : await planner.plan(query, {referenceTime, signal: options.signal});
        const searchQuery = plan?.expandedQuery || query;
        const temporal = !plan || options.temporal === false ? options.temporal :
            {...options.temporal, order: options.temporal?.order ?? plan.order, windows: plan.windows};
        const {state, prepared, history, visible, merged, keys, augmented} = await this.#storage.transaction('readonly', async tx => {
            let state = await this.#index.read(tx, scope, model);
            const isLegacy = stage === 'S1' || stage === 'S2-A';
            let prepared = isLegacy ? state.index.prepare(searchQuery, {allowed: new Set(state.active.keys()), temporal, referenceTime}) : null;
            const history = options.history === true || options.temporal?.history === true || plan?.intent === 'historical_evolution' ||
                (plan?.windows.length ?? prepared?.clock.windows.length) > 1;
            scope.sourceClock = scope.strictSources && options.temporal && temporalPlan('', options.temporal, referenceTime);
            let {merged, visible, keys} = await this.#readDerived(tx, scope, state, model, history);
            visible = {...visible, items: visible.items.filter(({row}) => !row.observation &&
                (!enhanced || row.sourceIds.every(id => state.known.has(id))))};
            if (scope.procedural || state.active.values().some(event => event.metadata.memoryType === 'feedback') ||
                merged.units.some(row => isLearnedProcedure(row) || options.proceduralFraming && row.kind === 'procedure')) {
                let dependencies = merged;
                if (!scope.procedural && state.spans.length > 1) {
                    const frozen = {...scope, procedural: true};
                    dependencies = (await this.#projectDerived(tx, frozen, state)).merged;
                    const isLearned = item => isLearnedProcedure(item.row);
                    visible = {...visible, items: [...visible.items.filter(item => !isLearned(item)),
                        ...visibleDerived(dependencies, scope, history).items.filter(isLearned)]};
                }
                visible = projectUnits(visible, dependencies, state, scope, options);
                const omitted = visible.omitted;
                const filter = rows => new Map([...rows].filter(([id, event]) => !omitted.has(id) && event.metadata.memoryType !== 'feedback'));
                state = {...state, active: filter(state.active), known: filter(state.known), warnings: visible.warnings,
                    retired: new Set([...state.retired].filter(id => !omitted.has(id)))};
                // Retired evidence can be cited by a current repaired procedure.
                const evidence = filter(merged.evidence);
                for (const {row} of visible.items) if (row.repairOf) {
                    for (const id of row.sourceIds) if (state.known.has(id)) evidence.set(id, state.known.get(id));
                }
                merged = {...merged, evidence};
                if (isLegacy) prepared = state.index.prepare(searchQuery, {allowed: state.active, temporal, referenceTime});
            }
            const allowed = new Set(visible.items.map(item => derivedKey(item.row)).filter(Boolean));
            const augmented = isLegacy && allowed.size ? keys.index.prepare(searchQuery, {allowed, temporal, referenceTime}) : null;
            return {state, prepared, history, visible, merged, keys, augmented};
        });
        if (options.kinds || stage !== 'S1' && stage !== 'S2-A') {
            const input = {query, plan, stage, state, keys, visible, merged,
                encoder: this.#encoder, reranker: this.#reranker, model, history, referenceTime, scope, limits, limit, options};
            const pack = await (options.kinds ? recallScopedUnits(input) : recallFive(input));
            if (options.evidenceLedger || options.calibratedAbstention) await groundRecall(pack, input);
            if (stage === 'S3-B' || stage === 'S3-C') {
                const reflectionMode = options.reflectionMode ?? (this.#reflector && assistReader ? 'adaptive' : 'deterministic');
                pack.reflection = await this.#reflect(query, pack, {...options, referenceTime, reflectionMode});
                pack.contextText = reflectionContext(pack.reflection, pack, {countTokens: limits.countTokens,
                    budgetTokens: limits.tokens, budgetBytes: limits.budget});
                pack.trace.contextBytes = bytes(pack.contextText);
                pack.trace.contextTokens = limits.countTokens(pack.contextText);
            }
            if (stage === 'S3-C' && !options.calibratedAbstention) {
                pack.abstention = assessAbstention(query, pack, {threshold: options.abstentionThreshold});
                pack.confidence = pack.abstention.confidence;
                pack.shouldAbstain = pack.abstention.shouldAbstain;
            }
            return pack;
        }
        const vectorFor = passage => state.vectors.get(passage.id)?.[passage.index];
        const derivedVector = passage => keys.vectors.get(passage.id)?.[passage.index];
        const hasVectors = dimensions => {
            const matches = vector => vector && (!dimensions || vector.values.length === dimensions);
            return prepared.rows.some(row => matches(vectorFor(row))) || augmented?.rows.some(row => matches(derivedVector(row)));
        };
        const enabled = model && hasVectors();
        let queryVector, semantic = 'off';
        if (enabled && query.trim() && budget && (limit || history)) {
            try {
                queryVector = packVector(await this.#encoder.query(searchQuery));
                if (!hasVectors(queryVector.values.length)) throw new Error('Encoder dimensions changed');
                semantic = 'int8';
            } catch {
                queryVector = undefined;
                semantic = 'unavailable';
            }
        }
        const policy = enhanced && sessionPolicy(plan, limit, options);
        const rankOptions = {queryVector, vectorFor, ann: options.ann !== false && state.ann, limit: policy ? policy.width : limit,
            adaptive: !policy && options.adaptive !== false, graph: options.graph !== false,
            temporalRoute: options.temporal !== false};
        const ranking = rankEvidence(prepared, rankOptions);
        let usedAnn = ranking.usedAnn;
        if (plan?.subQueries.length) {
            const parts = plan.subQueries.filter(text => text !== searchQuery);
            const encoded = await queryEmbeddings(this.#encoder, parts, enabled, options.signal);
            const combined = new Map();
            const rankings = [ranking, ...parts.map((part, i) => rankEvidence(state.index.prepare(part, {
                allowed: new Set(state.active.keys()), temporal, referenceTime
            }), {...rankOptions, queryVector: encoded[i]}))];
            rankings.forEach((result, i) => {
                usedAnn ||= result.usedAnn;
                if (i && options.l1DenseRanking) for (const [id, score] of result.denseScores) {
                    ranking.denseScores.set(id, Math.max(score, ranking.denseScores.get(id) ?? -Infinity));
                }
                for (const [key, weight] of result.weights) ranking.weights.set(key, Math.max(weight, ranking.weights.get(key) ?? 0));
                result.candidates.forEach((hit, rank) => {
                    const prior = combined.get(hit.passage.id);
                    const contribution = (i ? 0.75 : 1) / (32 + rank);
                    if (prior) prior.score += contribution;
                    else combined.set(hit.passage.id, {...hit, score: contribution});
                });
            });
            ranking.candidates = [...combined.values()].sort((a,b) => b.score - a.score).slice(0, 32);
        }
        let scores, reranker = 'heuristic';
        if (stage === 'S1' && this.#reranker && options.rerank !== false && ranking.candidates.length) {
            try {
                const candidates = rerankItems(ranking);
                scores = rerankerScores(await this.#reranker({query, candidates}), candidates);
                if (scores.size) reranker = 'custom';
            } catch { reranker = 'fallback'; }
        }
        const ordered = selectEvidence(ranking, scores);
        const chosen = options.sessionDiversity ? diversify(ordered, policy.depth, policy, hit => hit.passage.sessionId) :
            policy ? ordered.slice(0, policy.depth) : ordered;
        const past = history && state.retired.size ? rankEvidence(state.index.prepare(searchQuery, {
            allowed: state.retired, temporal, referenceTime
        }), {...rankOptions, limit: 3, adaptive: false}) : null;
        const historical = past ? selectEvidence(past) : [];
        const withSources = enhanced || merged.evidence === state.active ? state : {...state, known: new Map([...state.known, ...merged.evidence]), asOf: scope.asOf};
        const evolution = options.history === true && visible.states.rows.length > 0;
        const extra = augmented || evolution ? augmentEvidence({state: withSources, keys, prepared: augmented, projection: visible, chosen,
            ann: options.ann !== false && keys.ann,
            weights: prepared.weights, queryVector, limit: policy ? policy.depth : limit, clock: prepared.clock, query, history: evolution}) : null;
        const pack = recallPack({state: withSources, chosen: extra?.chosen ?? chosen, historical, derived: visible.items,
            derivedScores: extra?.scores, obsolete: extra?.obsolete, nodes: visible.nodes, weights: prepared.weights, query,
            budget: enhanced ? 2**26 : budget, limit: policy ? policy.depth : limit});
        if (prepared.clock.order) {
            const direction = prepared.clock.order === 'asc' ? 1 : -1;
            pack.l2Evidence.sort((a, b) => direction * (a.occurredAt - b.occurredAt ||
                withSources.known.get(a.sourceId).seq - withSources.known.get(b.sourceId).seq));
        }
        pack.trace.semantic = semantic;
        pack.trace.vectorIndex = usedAnn || past?.usedAnn || extra?.usedAnn ? 'hnsw-int8' : 'exact-int8';
        pack.trace.plan = ranking.plan;
        pack.trace.reranker = reranker;
        pack.trace.stage = stage;
        pack.trace.queryPlan = plan;
        pack.trace.rerankMs = 0;
        pack.trace.primarySourceIds = pack.l2Evidence.map(row => row.sourceId);
        if (enhanced) await renderRoleContext(pack, {state, primary: chosen, primaryIds: pack.trace.primarySourceIds,
            neighborIds: [], clock: prepared.clock, plan, query, weights: prepared.weights, summaries: merged.summaries,
            referenceTime, limits, order: prepared.clock.order, options, denseScores: ranking.denseScores, reranker: this.#reranker});
        else if (limits.countTokens) renderContext(pack, {state: withSources, primaryIds: pack.trace.primarySourceIds,
            neighborIds: [], limits, order: prepared.clock.order, options});
        if (options.evidenceLedger || options.calibratedAbstention) {
            await groundRecall(pack, {query, state, plan, options, referenceTime, limits});
        }
        return pack;
    }

    async exportSnapshot(options = {}) {
        const full = options.full === true;
        if (full && scopedView(options)) {
            throw new TypeError('A full snapshot cannot include a principal, branch or time cutoff');
        }
        const scope = scopeOf(options, this.#now());
        return this.#storage.transaction('readonly', tx => readSnapshot(tx, scope, full));
    }

    async importSnapshot(snapshot, options = {}) {
        const namespace = identifier(options.namespace ?? snapshot?.namespace, 'namespace');
        const result = await this.#storage.transaction('readwrite', tx => writeSnapshot(tx, namespace, snapshot));
        this.#index.clear();
        return result;
    }
}

function* pendingVectors({active, entries, vectors, keyIds, keys}) {
    for (const [id, event] of active) {
        if (vectors.has(id)) continue;
        const passages = entries.get(id)?.passages;
        if (passages?.length) yield {id, text: event.text, passages};
    }
    for (const id of keyIds) {
        if (keys.vectors.has(id)) continue;
        const entry = keys.entries.get(id);
        if (entry?.passages?.length) yield {id, augmented: true, ...entry};
    }
}

function writeMode(value) {
    if (value !== 'fast' && value !== 'full') throw new TypeError('mode must be fast or full');
    return value;
}

function projectUnits(visible, merged, state, scope, options) {
    // Feedback affects both scores and quoted failure reasons. Apply explicit
    // session, sequence and date filters before deriving either.
    const clock = scope.sourceClock || options.temporal && temporalPlan('', options.temporal, scope.asOf);
    const feedback = feedbackIndex(state.active, merged.units, clock);
    const {procedures} = procedureDependencyView(merged, state, scope, clock);
    const omitted = new Set(), retained = new Set(), items = [], warnings = new Map();
    for (const {row: original, group} of visible.items) {
        if (options.kinds && !options.kinds.includes(original.kind)) continue;
        let row = original;
        const scoped = row.scopeConditions && Object.keys(row.scopeConditions).length > 0;
        if (scope.procedural && (row.kind === 'procedure' || scoped) || options.proceduralFraming && row.kind === 'procedure' ||
            isLearnedProcedure(row) || row.kind && feedback.has(row.id)) {
            const match = options.scopeContext ? matchScope(row.scopeConditions ?? {}, options.scopeContext) : {compatible: true, multiplier: 1};
            // IDs are unique only within each derived table. A dependency
            // projection can annotate a procedure, never replace its content.
            const status = row.kind === 'procedure' && procedures.get(row.id);
            row = {...row, ...(status && {status: status.status, needsVerification: status.needsVerification,
                staleReasons: status.staleReasons}), ...utilityView(row, feedback, options.scopeContext, state.active)};
            if (!match.compatible || row.status === 'stale' && !options.includeStale) {
                for (const id of row.sourceIds) omitted.add(id);
                continue;
            }
            const ageDays = Math.max(0, scope.asOf - row.validFrom) / 86400000;
            const recencyFactor = 0.98 + 0.02 / (1 + ageDays / 365);
            const utilityMultiplier = (0.2 + 1.6 * row.effectiveUtility) * (row.cautionary ? 0.4 : 1);
            row.rankingMultiplier = match.multiplier * utilityMultiplier * recencyFactor * (row.status === 'stale' ? 0.05 : 1);
        }
        // Bind a warning to the execution trace itself. A small reader budget
        // can omit the full procedure or show only an observation of the run.
        const warning = options.proceduralFraming && group === 'procedures' && procedureWarning(row, options.chinese);
        for (const id of row.sourceIds) {
            retained.add(id);
            if (warning && state.active.get(id)?.metadata.memoryType === 'trajectory') warnings.set(id, warning);
        }
        items.push({row, group});
    }
    for (const id of retained) omitted.delete(id);
    for (const event of state.active.values()) {
        if (event.metadata.memoryType === 'trajectory' && !retained.has(event.id)) omitted.add(event.id);
    }
    return {...visible, items, omitted, warnings};
}
