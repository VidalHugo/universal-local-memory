import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {deserialize, serialize} from 'node:v8';
import {DatabaseSync} from 'node:sqlite';
import {StorageAdapter, assertWritable, serialQueue, validateMode} from './storage.mjs';

export class SQLiteAdapter extends StorageAdapter {
    #db;
    #run = serialQueue();
    #queries;

    constructor(file = ':memory:') {
        super();
        this.#db = new DatabaseSync(file === ':memory:' ? file : resolve(file));
        try {
            this.#db.exec('PRAGMA busy_timeout = 3000');
            this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
            this.#db.exec('CREATE TABLE IF NOT EXISTS memory_records (' +
                'collection TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, ' +
                'PRIMARY KEY (collection, scope, key)) WITHOUT ROWID');
            this.#db.exec('PRAGMA busy_timeout = 0');
            this.#queries = {
                get: this.#db.prepare('SELECT value FROM memory_records WHERE collection = ? AND scope = ? AND key = ?'),
                list: this.#db.prepare('SELECT key, value FROM memory_records WHERE collection = ? AND scope = ? ' +
                    'AND key >= ? ORDER BY key'),
                range: this.#db.prepare('SELECT key, value FROM memory_records WHERE collection = ? AND scope = ? ' +
                    'AND key BETWEEN ? AND ? ORDER BY key'),
                put: this.#db.prepare('INSERT INTO memory_records VALUES (?, ?, ?, ?) ' +
                    'ON CONFLICT(collection, scope, key) DO UPDATE SET value = excluded.value'),
                delete: this.#db.prepare('DELETE FROM memory_records WHERE collection = ? AND scope = ? AND key = ?')
            };
        } catch (error) {
            this.#db.close();
            throw error;
        }
    }

    async #sql(statement) {
        const until = Date.now() + 3000;
        for (;;) {
            try {
                this.#db.exec(statement);
                return;
            } catch (error) {
                // A second connection in this process must get a chance to commit.
                if ((error.errcode & 255) !== 5 || Date.now() >= until) throw error;
                await delay(10);
            }
        }
    }

    transaction(mode, work) {
        validateMode(mode);
        return this.#run(async () => {
            await this.#sql(mode === 'readwrite' ? 'BEGIN IMMEDIATE' : 'BEGIN');
            const queries = this.#queries;
            let active = true;
            function check() {
                if (!active) throw new Error('Transaction is closed');
            }
            try {
                const result = await work({
                    get(collection, scope, key) {
                        check();
                        const row = queries.get.get(collection, scope, key);
                        return row && deserialize(row.value);
                    },
                    list(collection, scope, {start = '', end} = {}) {
                        check();
                        const rows = end === undefined ? queries.list.all(collection, scope, start) :
                            queries.range.all(collection, scope, start, end);
                        return rows.map(({key, value}) => ({key, value: deserialize(value)}));
                    },
                    put(collection, scope, key, value) {
                        check();
                        assertWritable(mode);
                        queries.put.run(collection, scope, key, serialize(value));
                    },
                    delete(collection, scope, key) {
                        check();
                        assertWritable(mode);
                        queries.delete.run(collection, scope, key);
                    }
                });
                active = false;
                await this.#sql('COMMIT');
                return result;
            } catch (error) {
                this.#db.exec('ROLLBACK');
                throw error;
            } finally {
                active = false;
            }
        });
    }

    close() { return this.#run(() => this.#db.close()); }
}
