import {count} from './model.mjs';
import {cosine} from './vectors.mjs';

export function annThreshold(value = 256) {
    return count(value, 'exactThreshold');
}

function positive(value, name) {
    if (!count(value, name)) throw new RangeError(name + ' must be positive');
    return value;
}

function levelFor(key, {M, maxLayer}) {
    if (typeof key !== 'string' && !Number.isFinite(key)) throw new TypeError('Expected a string or numeric key');
    // FNV-1a with a final avalanche so adjacent numeric suffixes scatter across levels.
    const text = String(key);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    hash = Math.imul(hash ^ hash >>> 16, 0x85ebca6b);
    hash = Math.imul(hash ^ hash >>> 13, 0xc2b2ae35);
    const u = (((hash ^ hash >>> 16) >>> 0) + 1) / 4294967296;
    return Math.min(maxLayer, Math.floor(-Math.log(u) / Math.log(M)));
}

function checkVector(vector, dimensions) {
    if (!(vector?.values instanceof Int8Array) || !vector.values.length ||
        !Number.isFinite(vector.norm) || vector.norm <= 0) throw new TypeError('Expected a packed Int8 vector');
    if (dimensions && dimensions !== vector.values.length) throw new Error('Encoder dimensions changed for the same id');
    let squared = 0;
    for (const value of vector.values) squared += value * value;
    if (Math.abs(Math.sqrt(squared) - vector.norm) > 1e-9 * vector.norm) throw new Error('Invalid vector norm');
}

function unpack(values, dimensions) {
    if (values instanceof Int8Array) return values.slice();
    // JSON.stringify encodes an Int8Array as an object with decimal index keys.
    if (Object.keys(values).length !== dimensions) throw new Error('Invalid vector dimensions');
    const bytes = new Int8Array(dimensions);
    for (let i = 0; i < dimensions; i++) {
        if (!Number.isInteger(values[i]) || values[i] < -128 || values[i] > 127) throw new Error('Invalid Int8 value');
        bytes[i] = values[i];
    }
    return bytes;
}

const rank = (a, b) => b.score - a.score || String(a.key).localeCompare(String(b.key));

// A sorted beam doubles as the frontier. Rewind the cursor when a closer
// candidate arrives. Ranking by cosine avoids rounding from converting distances back.
function beam(nodes, start, layer, width, score) {
    const seen = new Set([start]);
    const best = [{id: start, score: score(start), expanded: false}];
    let cursor = 0;
    while (cursor < best.length) {
        const current = best[cursor++];
        if (current.expanded) continue;
        current.expanded = true;
        for (const id of nodes[current.id].links[layer]) {
            if (seen.has(id)) continue;
            seen.add(id);
            const value = score(id);
            if (best.length === width && value <= best.at(-1).score) continue;
            let lo = 0, hi = best.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (value > best[mid].score) hi = mid;
                else lo = mid + 1;
            }
            best.splice(lo, 0, {id, score: value, expanded: false});
            if (best.length > width) best.pop();
            cursor = Math.min(cursor, lo);
        }
    }
    return best;
}

// Prefer distinct directions, then fill any spare degree with the nearest skipped nodes.
function neighbors(nodes, candidates, limit) {
    const selected = [], skipped = [];
    for (const {id, score} of candidates) {
        // Identical vectors must not crowd out the only route to a new direction.
        const cutoff = Math.min(score, 1 - 2 * Number.EPSILON);
        if (selected.some(other => cosine(nodes[id], nodes[other]) > cutoff)) skipped.push(id);
        else selected.push(id);
        if (selected.length === limit) break;
    }
    return selected.concat(skipped.slice(0, limit - selected.length));
}

export class HnswIndex {
    #options;
    #nodes = [];
    #ids = new Map();
    #entry = -1;
    #dimensions = 0;
    #deleted = new Set();

    constructor(options = {}) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Expected HNSW options');
        const {M = 16, efConstruction = 100, efSearch = 64, exactThreshold, maxLayer = 6} = options;
        if (count(M, 'M') < 2) throw new RangeError('M must be at least 2');
        this.#options = {M, efConstruction: positive(efConstruction, 'efConstruction'), efSearch: positive(efSearch, 'efSearch'),
            exactThreshold: annThreshold(exactThreshold), maxLayer: count(maxLayer, 'maxLayer')};
    }

    get size() { return this.#nodes.length - this.#deleted.size; }
    get totalSlots() { return this.#nodes.length; }
    get deletedCount() { return this.#deleted.size; }
    get dimensions() { return this.#dimensions; }
    get layers() { return this.#nodes[this.#entry]?.links.length ?? 0; }

    has(key) {
        const id = this.#ids.get(key);
        return id !== undefined && !this.#deleted.has(id);
    }

    // Restore the exact-search map without reading a second copy of the
    // entire vector log or exposing mutable graph nodes.
    *entries() {
        for (const [key, id] of this.#ids) if (!this.#deleted.has(id)) {
            const {values, norm} = this.#nodes[id];
            yield [key, {values: values.slice(), norm}];
        }
    }

    // Pruning can leave asymmetric edges. Track inbound links so replacing a
    // vector only touches its neighborhood, even if it moved across clusters.
    #unlink(id) {
        const node = this.#nodes[id];
        for (let layer = 0; layer < node.links.length; layer++) {
            for (const other of node.links[layer]) this.#nodes[other].incoming[layer].delete(id);
            for (const other of node.incoming[layer]) {
                const links = this.#nodes[other].links[layer];
                links.splice(links.indexOf(id), 1);
            }
        }
    }

    #connect(id, layer, other) {
        const peer = this.#nodes[other], links = peer.links[layer];
        links.push(id);
        this.#nodes[id].incoming[layer].add(other);
        const limit = this.#options.M * (layer ? 1 : 2);
        if (links.length <= limit) return;
        const active = links.filter(i => !this.#deleted.has(i));
        const keep = active.length <= limit ? active : neighbors(this.#nodes,
            active.map(i => ({id: i, score: cosine(peer, this.#nodes[i])})).sort((a, b) => b.score - a.score), limit);
        for (const i of links) if (!keep.includes(i)) this.#nodes[i].incoming[layer].delete(other);
        peer.links[layer] = keep;
    }

    add(key, vector) {
        checkVector(vector, this.#dimensions);
        const level = levelFor(key, this.#options), {M, efConstruction} = this.#options;
        const id = this.#ids.get(key) ?? this.#nodes.length;
        if (id < this.#nodes.length) {
            this.#unlink(id);
            this.#deleted.delete(id);
        }
        if (this.#entry === id || this.#deleted.has(this.#entry)) {
            this.#entry = -1;
            for (let i = 0; i < this.#nodes.length; i++) {
                if (i !== id && !this.#deleted.has(i) && this.#nodes[i].links.length > this.layers) this.#entry = i;
            }
        }
        const links = Array.from({length: level + 1}, () => []);
        const node = {key, values: vector.values.slice(), norm: vector.norm, links, incoming: links.map(() => new Set())};
        this.#nodes[id] = node;
        this.#ids.set(key, id);
        this.#dimensions = vector.values.length;
        const score = i => cosine(node, this.#nodes[i]);
        let start = this.#entry;
        for (let layer = this.layers - 1; layer >= 0; layer--) {
            const width = layer > level ? 1 : Math.max(M, efConstruction);
            const candidates = beam(this.#nodes, start, layer, width, score);
            start = candidates[0].id;
            if (layer > level) continue;
            links[layer] = neighbors(this.#nodes, candidates.filter(hit => !this.#deleted.has(hit.id)), M);
            for (const other of links[layer]) {
                this.#nodes[other].incoming[layer].add(id);
                this.#connect(id, layer, other);
            }
        }
        if (level >= this.layers) this.#entry = id;
        return this;
    }

    delete(key) {
        if (!this.has(key)) return false;
        // Keep routing through tombstones until a list is pruned or the graph is rebuilt.
        this.#deleted.add(this.#ids.get(key));
        if (this.totalSlots > 64 && this.deletedCount > this.totalSlots * 0.3) this.compact();
        return true;
    }

    compact() {
        const nodes = this.#nodes, deleted = this.#deleted;
        this.#nodes = [];
        this.#ids.clear();
        this.#deleted = new Set();
        this.#entry = -1;
        for (const [id, node] of nodes.entries()) if (!deleted.has(id)) this.add(node.key, node);
        return this;
    }

    search(query, k, options) {
        return this.searchWithStats(query, k, options).results;
    }

    searchWithStats(query, k, {filter, efSearch, exactThreshold, minScore = -Infinity} = {}) {
        checkVector(query, this.#dimensions);
        count(k, 'k');
        const threshold = annThreshold(exactThreshold ?? this.#options.exactThreshold);
        // One spare candidate detects a tie crossing the requested cutoff
        // even for the large k used by the retrieval engine.
        const ef = Math.max(k + 1, positive(efSearch ?? this.#options.efSearch, 'efSearch'));
        const allowed = filter instanceof Set ? key => filter.has(key) : filter;
        if (allowed !== undefined && typeof allowed !== 'function') throw new TypeError('Expected a Set or predicate filter');
        if (typeof minScore !== 'number' || Number.isNaN(minScore)) throw new TypeError('Invalid minScore');
        if (!k || !this.size) return {results: [], visited: 0, exact: true};
        const scores = new Map();
        const score = id => {
            if (!scores.has(id)) scores.set(id, cosine(query, this.#nodes[id]));
            return scores.get(id);
        };
        const direct = filter instanceof Set && filter.size <= Math.max(threshold, k);
        const exact = () => {
            const results = [];
            for (const key of direct ? filter : this.#ids.keys()) {
                if (!this.has(key) || !direct && allowed && !allowed(key)) continue;
                const value = score(this.#ids.get(key));
                if (value >= minScore) results.push({key, score: value});
            }
            return {results: results.sort(rank).slice(0, k), visited: scores.size, exact: true};
        };
        if (direct || this.size <= threshold) return exact();

        let start = this.#entry;
        for (let layer = this.layers - 1; layer > 0; layer--) start = beam(this.#nodes, start, layer, 1, score)[0].id;
        const eligible = ({id}) => !this.#deleted.has(id) && (!allowed || allowed(this.#nodes[id].key));
        let width = ef, candidates = beam(this.#nodes, start, 0, width, score);
        let hits = candidates.filter(eligible);
        // A weakly connected neighborhood needs a wider beam, as does a
        // restrictive filter. Reuse every distance already evaluated.
        const {M} = this.#options;
        if (ef < this.totalSlots) {
            const near = new Set(candidates.map(hit => hit.id));
            let links = 0;
            for (const {id} of candidates.slice(0, k)) {
                for (const other of this.#nodes[id].links[0]) if (near.has(other)) links++;
            }
            const sparse = links < k * Math.min(ef, M) / 4;
            if (sparse || hits.length < Math.max(k, Math.min(ef / 2, k * 2))) {
                width *= sparse ? 3 : 2;
                candidates = beam(this.#nodes, start, 0, width, score);
                hits = candidates.filter(eligible);
            }
        }
        // A disconnected frontier or a tie extending past the beam cannot
        // reliably determine the first k keys.
        if (candidates.length < Math.min(width, this.size) ||
            hits.length > k && hits[k - 1].score === candidates.at(-1).score) return exact();
        const results = hits.filter(hit => hit.score >= minScore).map(({id, score}) => ({key: this.#nodes[id].key, score}));
        if (results.length < k && (allowed || hits.length < Math.min(this.size, k))) return exact();
        return {results: results.sort(rank).slice(0, k), visited: scores.size, exact: false};
    }

    serialize() {
        const nodes = this.#nodes.map(({key, values, norm, links}, id) => ({key, values: values.slice(), norm,
            links: links.map(row => row.slice()), deleted: this.#deleted.has(id)}));
        return {formatVersion: 1, options: {...this.#options}, dimensions: this.#dimensions, entry: this.#entry, nodes};
    }

    static deserialize(snapshot) {
        if (snapshot?.formatVersion !== 1 || !snapshot.options || !Array.isArray(snapshot.nodes)) {
            throw new Error('Invalid HNSW snapshot format');
        }
        const {nodes, dimensions, entry} = snapshot;
        const index = new HnswIndex(snapshot.options);
        if (Object.keys(index.#options).some(key => snapshot.options[key] === undefined)) throw new Error('Missing HNSW options');
        index.#dimensions = count(dimensions, 'dimensions');
        index.#entry = entry;
        if (!Number.isInteger(entry) || (nodes.length ? !nodes[entry] || !dimensions : entry !== -1)) {
            throw new Error('Invalid HNSW entry');
        }
        for (const [id, row] of nodes.entries()) {
            const {key, norm, deleted, links} = row;
            if (index.#ids.has(key) || typeof deleted !== 'boolean' || !Array.isArray(links) ||
                links.length !== levelFor(key, index.#options) + 1 || !deleted && links.length > nodes[entry].links.length) {
                throw new Error('Invalid HNSW node');
            }
            const values = unpack(row.values, dimensions);
            checkVector({values, norm}, dimensions);
            index.#ids.set(key, id);
            if (deleted) index.#deleted.add(id);
            index.#nodes.push({key, values, norm, links: links.map(row => row.slice()), incoming: links.map(() => new Set())});
        }
        for (const [id, node] of index.#nodes.entries()) for (const [layer, links] of node.links.entries()) {
            if (!Array.isArray(links) || links.length > index.#options.M * (layer ? 1 : 2) ||
                links.length !== new Set(links).size) throw new Error('Invalid HNSW links');
            for (const other of links) {
                if (other === id || !Number.isInteger(other) || !index.#nodes[other]?.incoming[layer]) {
                    throw new Error('Invalid HNSW neighbor');
                }
                index.#nodes[other].incoming[layer].add(id);
            }
        }
        return index;
    }
}
