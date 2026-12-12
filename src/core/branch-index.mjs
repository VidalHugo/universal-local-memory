import {branchSpans, redactionHistory, visibleState} from './events.mjs';
import {partitionKey, sequenceKey} from './lineage.mjs';
import {readDerived} from './derived.mjs';
import {indexPassages, passageVersion} from './text.mjs';
import {RetrievalIndex} from './search.mjs';
import {annThreshold, HnswIndex} from './ann.mjs';
import {readPersistedAnn, writePersistedAnn} from './persistent-index.mjs';
import {vectorSpanKey} from './vectors.mjs';

const emptyVectors = {vectors: new Map(), size: 0, version: 0};
// A generated id is immutable only within its originating branch. Preserve
// that identity through projected rows without adding it to JSON or exports.
const origin = Symbol('derived origin');

export function derivedKey(row) {
    if (row.observation) return;
    if (!row.generated || row.level === 0 || row.type === 'relation' || row.state === 'superseded' && row.level !== undefined) return;
    return JSON.stringify([row[origin], row.level === 1 ? 'observation' : 'unit', row.id]);
}

export const keyModel = model => model && model + '/fact-keys-2';

function remember(cache, key, value, capacity) {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > capacity) cache.delete(cache.keys().next().value);
    return value;
}

function addSpans(ann, id, spans) {
    for (const [i, vector] of spans.entries()) ann.add(vectorSpanKey(id, i), vector);
}

function buildAnn(entry) {
    const ann = new HnswIndex();
    for (const [id, spans] of entry.vectors) addSpans(ann, id, spans);
    entry.ann = ann;
}

function restoreVectors({ann, fromVersion}) {
    const vectors = new Map();
    for (const [key, vector] of ann.entries()) {
        const [id, part, i] = JSON.parse(key);
        if (typeof id !== 'string' || part !== 0 || !Number.isSafeInteger(i) || i < 0 || i >= ann.size ||
            key !== vectorSpanKey(id, i)) throw new Error('Invalid vector span key');
        if (!vectors.has(id)) vectors.set(id, []);
        vectors.get(id)[i] = vector;
    }
    // Unique keys must fill a contiguous zero-based array for every source.
    // An index with a missing span would otherwise suppress re-indexing.
    if (vectors.values().reduce((n, spans) => n + spans.length, 0) !== ann.size) throw new Error('Sparse vector spans');
    return {vectors, ann, size: ann.size, version: fromVersion};
}

function extendVectors(entry, rows, version) {
    const {ann} = entry, vectors = new Map(entry.vectors);
    let size = entry.size;
    for (const {id, vectors: spans} of rows) {
        const previous = vectors.get(id)?.length ?? 0;
        size += spans.length - previous;
        vectors.set(id, spans);
        if (ann) {
            for (let i = spans.length; i < previous; i++) ann.delete(vectorSpanKey(id, i));
            addSpans(ann, id, spans);
        }
    }
    const next = {version, vectors, size, ann};
    if (!ann && size > annThreshold()) buildAnn(next);
    return next;
}

export async function appendVectors(tx, namespace, model, entries) {
    if (!entries.length) return;
    const partition = partitionKey(namespace, model);
    const version = await tx.get('vectorVersions', namespace, model) ?? 0;
    await Promise.all([
        ...entries.map((value, index) => tx.put('vectorLog', partition, sequenceKey(version + index + 1), value)),
        tx.put('vectorVersions', namespace, model, version + entries.length)
    ]);
}

export class BranchIndexCache {
    #branches = new Map();
    #derived = new Map();
    #vectors = new Map();
    #keys = new Map();
    #latest = new WeakMap();

    async #readVectors(tx, namespace, model, appended) {
        if (!model) return emptyVectors;
        const key = partitionKey(namespace, model);
        const version = await tx.get('vectorVersions', namespace, model) ?? 0;
        let cached = this.#vectors.get(key);
        if (cached?.version > version) cached = undefined;
        if (cached?.version === version) return remember(this.#vectors, key, cached, 8);
        // A different engine may have explicitly warmed a small index since
        // this one last read it. Its graph also contains the exact Int8 values.
        if (version && (!cached || appended && !cached.ann)) {
            const saved = await readPersistedAnn(tx, namespace, model, version);
            if (saved) {
                try { cached = restoreVectors(saved); }
                catch { /* A different span-key format requires log replay. */ }
            }
        }
        if (!cached) {
            // Phase 1 used namespace/model + event id keys. Read the legacy
            // range once per cache lifetime, alongside the append-only log.
            const prefix = JSON.stringify([model]).slice(0, -1) + ',';
            const legacy = await tx.list('vectors', namespace, {start: prefix, end: prefix + '\uffff'});
            cached = extendVectors(emptyVectors, legacy.map(row => ({id: JSON.parse(row.key)[1], vectors: row.value})), 0);
        }
        if (cached.version < version) {
            const bounds = {start: sequenceKey(cached.version + 1), end: sequenceKey(version)};
            const delta = appended?.length === version - cached.version ? appended :
                (await tx.list('vectorLog', key, bounds)).map(row => row.value);
            cached = extendVectors(cached, delta, version);
        }
        return remember(this.#vectors, key, cached, 8);
    }

    // Called only inside the writer's transaction. With no batch this is an
    // explicit warm-up, including for indexes below the promotion threshold.
    async persistAnn(tx, namespace, model, appended) {
        const entry = await this.#readVectors(tx, namespace, model, appended);
        if (!appended && !entry.ann) buildAnn(entry);
        if (entry.ann) await writePersistedAnn(tx, namespace, model, entry.version, entry.ann);
        return entry.size;
    }

    async #readTimeline(tx, scope, spans) {
        const prior = this.#branches.get(scope.key);
        if (prior && prior.spans.length === spans.length && spans.every((span, index) => {
            const old = prior.spans[index];
            return old.branch === span.branch && old.start === span.start && old.end === span.end;
        })) return remember(this.#branches, scope.key, prior, 24);
        const incremental = prior && prior.spans.length === spans.length && spans.every(({branch, start, end}) => {
            const segment = prior.segments.get(branch);
            return segment?.start === start && segment.end <= end;
        });
        const segments = await Promise.all([...spans].reverse().map(async ({branch, start, end}) => {
            const old = prior?.segments.get(branch);
            const keep = old && old.start === start && old.end <= end;
            const first = keep ? Math.max(start, old.end + 1) : start;
            if (end < first) return [branch, {start, end, entries: keep ? old.entries : []}];
            const bounds = {start: sequenceKey(first), end: sequenceKey(end)}, partition = partitionKey(scope.namespace, branch);
            const [events, passages] = await Promise.all([
                tx.list('events', partition, bounds), tx.list('branchPassages', partition, bounds)
            ]);
            const bySeq = new Map(passages.map(({key, value}) => [key, value]));
            const next = events.map(({key, value: event}) => {
                const saved = bySeq.get(key);
                const passages = event.tombstone || event.visibility.readers?.length === 0 ? [] :
                    saved?.[0]?.version === passageVersion ? saved : indexPassages(event.text);
                return {event, passages};
            });
            return [branch, {start, end, entries: keep ? [...old.entries, ...next] : next}];
        }));
        const entries = new Map(incremental ? prior.entries : undefined);
        const index = incremental ? prior.index : new RetrievalIndex();
        for (const [branch, segment] of segments) for (const entry of segment.entries.slice(
            incremental ? prior.segments.get(branch).entries.length : 0)) {
            const {event, passages} = entry;
            entries.set(event.id, entry);
            if (passages.length) index.set({...event, parts: [{text: event.text, role: event.role, passages}]});
        }
        const events = [...entries.values()].map(row => row.event);
        return remember(this.#branches, scope.key, {
            spans, segments: new Map(segments), entries, index, events,
            lastOccurrence: events.reduce((n, event) => Math.max(n, event.occurredAt), -Infinity),
            lastIngestion: events.reduce((n, event) => Math.max(n, event.ingestedAt), -Infinity)
        }, 24);
    }

    async loadDerived(tx, key) {
        const version = await tx.get('derivedVersions', '', key) ?? 0;
        const cached = this.#derived.get(key);
        if (cached?.version === version) return remember(this.#derived, key, cached, 64).rows;
        const rows = await readDerived(tx, key);
        for (const table of [rows.units, rows.summaries]) for (const row of table) if (row.generated) row[origin] = key;
        return remember(this.#derived, key, {version, rows}, 64).rows;
    }

    async readKeys(tx, scope, state, layers, model) {
        const prior = this.#keys.get(scope.key);
        const signature = layers.flatMap(layer => [layer.units, layer.summaries]);
        let current = prior;
        if (!prior || signature.length !== prior.signature.length || signature.some((rows, i) => rows !== prior.signature[i])) {
            const index = prior?.index ?? new RetrievalIndex(), entries = new Map();
            for (const layer of layers) for (const row of [...layer.units, ...layer.summaries]) {
                const key = derivedKey(row);
                if (!key) continue;
                const events = row.sourceIds.map(id => state.entries.get(id)?.event);
                if (events.some(event => !event)) continue;
                const source = events.at(-1);
                const text = row.content;
                const previous = prior?.entries.get(key);
                const passages = previous?.text === text ? previous.passages : indexPassages(text);
                const entry = {text, passages};
                if (!previous || previous.text !== text) index.set({id: key, seq: source.seq, sessionId: source.sessionId,
                    occurredAt: row.eventTime?.from ?? row.validFrom ?? row.timeline ?? source.occurredAt, speaker: source.speaker,
                    parts: [{text, passages, role: source.role}], annotation: (row.entities ?? []).join(' ')});
                entries.set(key, entry);
            }
            for (const key of prior?.entries.keys() ?? []) if (!entries.has(key)) index.delete(key);
            current = remember(this.#keys, scope.key, {index, entries, signature}, 24);
        }
        const {vectors, ann} = current.entries.size ? await this.#readVectors(tx, scope.namespace, keyModel(model)) : emptyVectors;
        return {...current, vectors, ann};
    }

    async read(tx, scope, model) {
        const spans = await branchSpans(tx, scope);
        const [timeline, {vectors, ann}] = await Promise.all([this.#readTimeline(tx, scope, spans), this.#readVectors(tx, scope.namespace, model)]);
        const latest = scope.asOf >= timeline.lastOccurrence && scope.knownAt >= timeline.lastIngestion;
        let state;
        if (latest) {
            if (!this.#latest.has(timeline)) this.#latest.set(timeline, new Map());
            const views = this.#latest.get(timeline);
            state = views.get(scope.principal) ?? visibleState(timeline.events, scope);
            remember(views, scope.principal, state, 4);
        } else state = visibleState(timeline.events, scope);
        return {spans, entries: timeline.entries, events: timeline.events, index: timeline.index, vectors, ann, latest,
            ...redactionHistory(spans, scope), ...state};
    }

    clear() {
        for (const cache of [this.#branches, this.#derived, this.#vectors, this.#keys]) cache.clear();
    }
}
