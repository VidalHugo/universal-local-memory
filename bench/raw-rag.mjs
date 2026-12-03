import {DatabaseSync} from 'node:sqlite';
import {passageSpans, textFeatures} from '../src/core/text.mjs';
import {cosine, packVector} from '../src/core/vectors.mjs';

// The shared tokenizer adds Han bigrams. Hex preserves token boundaries for
// SQLite's ASCII tokenizer, including quoted and mixed-script features.
const token = value => Buffer.from(value, 'utf8').toString('hex');
const terms = text => [...textFeatures(text).features]
    .flatMap(([word, [frequency]]) => Array(frequency).fill(token(word))).join(' ');

const candidatePool = 100;
const rerankPool = 24;
const rrfOffset = 60;
const byScore = (a, b) => b.score - a.score || a.key - b.key;

export class RawRag {
    #db;
    #passages = [];
    #find;
    #insert;
    #fts;
    constructor(path) {
        this.#db = new DatabaseSync(path);
        this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; ' +
            'CREATE TABLE passages (key INTEGER PRIMARY KEY, source TEXT, session_id TEXT, occurred_at INTEGER, ' +
            'speaker TEXT, role TEXT, start INTEGER, end INTEGER, text TEXT, vector BLOB, norm REAL); ' +
            "CREATE VIRTUAL TABLE search USING fts5(terms, tokenize='ascii', content='')");
        this.#find = this.#db.prepare('SELECT rowid FROM search WHERE search MATCH ? ORDER BY rank, rowid LIMIT ?');
        this.#insert = this.#db.prepare('INSERT INTO passages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        this.#fts = this.#db.prepare('INSERT INTO search(rowid, terms) VALUES (?, ?)');
    }

    async ingest(events, encode, batchSize) {
        for (let i = 0; i < events.length; i += batchSize) {
            const rows = events.slice(i, i + batchSize).flatMap(event => passageSpans(event.text)
                .map(({start, end}) => ({sourceId: event.id, sessionId: event.sessionId, occurredAt: event.occurredAt,
                    speaker: event.speaker, role: event.role, start, end, text: event.text.slice(start, end)})));
            const vectors = await encode(rows.map(row => row.text));
            this.#db.exec('BEGIN');
            try {
                for (const [index, row] of rows.entries()) {
                    const key = this.#passages.length + 1, vector = packVector(vectors[index]);
                    this.#insert.run(key, row.sourceId, row.sessionId, row.occurredAt, row.speaker, row.role,
                        row.start, row.end, row.text, vector.values, vector.norm);
                    this.#fts.run(key, terms(row.text));
                    this.#passages.push({...row, key, vector});
                }
                this.#db.exec('COMMIT');
            } catch (error) {
                this.#db.exec('ROLLBACK');
                throw error;
            }
        }
    }

    async recall(query, vector, limit, rerank) {
        const tokens = [...textFeatures(query).features.keys()].map(token);
        const sparse = tokens.length ? this.#find.all(tokens.join(' OR '), candidatePool).map(row => row.rowid) : [];
        const dense = this.#passages.map(row => ({key: row.key, score: cosine(vector, row.vector)}))
            .sort(byScore).slice(0, candidatePool).map(row => row.key);
        const votes = new Map();
        for (const rank of [sparse, dense]) rank.forEach((key, positional) => {
            votes.set(key, (votes.get(key) ?? 0) + 1 / (rrfOffset + positional + 1));
        });
        const ranked = [...votes].map(([key, score]) => ({key, score})).sort(byScore);
        if (rerank && ranked.length) {
            const shortlist = ranked.splice(0, rerankPool);
            const scores = await rerank({query, candidates: shortlist.map(({key}) => ({
                id: String(key), text: this.#passages[key - 1].text
            }))});
            shortlist.sort((a, b) => scores.get(String(b.key)) - scores.get(String(a.key)) || byScore(a, b));
            ranked.unshift(...shortlist);
        }
        const seen = new Set(), evidence = [];
        for (const {key, score} of ranked) {
            const {vector: _vector, key: _key, ...row} = this.#passages[key - 1];
            if (seen.has(row.sourceId)) continue;
            seen.add(row.sourceId);
            evidence.push({...row, score});
            if (evidence.length === limit) break;
        }
        return evidence;
    }

    close() { this.#db.close(); }
}
