import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {sha256} from './files.mjs';
import {emptyUsage} from './models.mjs';

const ledger = () => ({...emptyUsage(), items: 0, reusedItems: 0, embeddedItems: 0});

export async function openEmbeddings(models, path, batchSize, {countRows = true} = {}) {
    if (path !== ':memory:') await mkdir(dirname(path), {recursive: true});
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; ' +
        'CREATE TABLE IF NOT EXISTS embeddings (key TEXT PRIMARY KEY, vector BLOB NOT NULL) WITHOUT ROWID');
    const get = db.prepare('SELECT vector FROM embeddings WHERE key=?');
    const put = db.prepare('INSERT OR IGNORE INTO embeddings VALUES (?, ?)');
    const usage = {write: ledger(), query: ledger()};
    const id = 'bench/openai/' + sha256(JSON.stringify(models.metadata.embed));
    let memo = new Map();
    return {
        id, usage, initialRows: countRows ? db.prepare('SELECT count(*) AS n FROM embeddings').get().n : undefined,
        beginScope() { memo = new Map(); },
        async vectors(texts, phase) {
            const total = usage[phase];
            const keys = texts.map(sha256);
            const missing = new Map();
            total.items += keys.length;
            keys.forEach((key, index) => {
                if (memo.has(key) || missing.has(key)) return;
                const entry = get.get(key);
                if (entry) {
                    const copy = Uint8Array.from(entry.vector);
                    memo.set(key, new Float32Array(copy.buffer));
                } else {
                    missing.set(key, texts[index]);
                }
            });
            total.reusedItems += keys.length - missing.size;
            const entries = [...missing];
            for (let offset = 0; offset < entries.length; offset += batchSize) {
                const batch = entries.slice(offset, offset + batchSize);
                const vectors = await models.embed(batch.map(([, text]) => text), total);
                db.exec('BEGIN');
                try {
                    for (const [[key], vector] of batch.map((entry, index) => [entry, vectors[index]])) {
                        put.run(key, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
                        memo.set(key, vector);
                    }
                    db.exec('COMMIT');
                } catch (error) {
                    db.exec('ROLLBACK');
                    throw error;
                }
                total.embeddedItems += batch.length;
            }
            return keys.map(key => memo.get(key));
        },
        close() { db.close(); }
    };
}
