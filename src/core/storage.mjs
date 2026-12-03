/**
 * A StorageAdapter runs an atomic transaction over records addressed by
 * (collection, partition, key). All three components are strings.
 *
 * transaction(mode, work) calls work with get, list, put and delete methods.
 * list returns {key, value} rows in key order, with inclusive start/end bounds.
 * Only transaction requests may be awaited inside work, so the same code can
 * run in IndexedDB. Values are copied at the storage boundary.
 */
export class StorageAdapter {
    transaction() {
        throw new Error('StorageAdapter.transaction must be implemented');
    }
}

export function serialQueue() {
    let tail = Promise.resolve();
    return work => {
        const result = tail.then(work);
        tail = result.catch(() => {});
        return result;
    };
}

export function validateMode(mode) {
    if (mode !== 'readonly' && mode !== 'readwrite') throw new TypeError('Invalid transaction mode');
}

export function assertWritable(mode) {
    if (mode !== 'readwrite') throw new Error('Transaction is read-only');
}

export class InMemoryAdapter extends StorageAdapter {
    #data = new Map();
    #run = serialQueue();

    transaction(mode, work) {
        validateMode(mode);
        return this.#run(async () => {
            const changes = new Map();
            let active = true;
            function partition(collection, scope) {
                if (!active) throw new Error('Transaction is closed');
                return JSON.stringify([collection, scope]);
            }
            const read = (collection, scope) => {
                const id = partition(collection, scope);
                return changes.get(id) ?? this.#data.get(id);
            };
            const write = (collection, scope) => {
                assertWritable(mode);
                const id = partition(collection, scope);
                if (!changes.has(id)) changes.set(id, new Map(this.#data.get(id)));
                return changes.get(id);
            };
            try {
                const result = await work({
                    get: (collection, scope, key) => structuredClone(read(collection, scope)?.get(key)),
                    list: (collection, scope, {start, end} = {}) => {
                        const rows = read(collection, scope);
                        return [...(rows?.keys() ?? [])].filter(key => (start === undefined || key >= start) &&
                            (end === undefined || key <= end)).sort()
                            .map(key => ({key, value: structuredClone(rows.get(key))}));
                    },
                    put: (collection, scope, key, value) => { write(collection, scope).set(key, structuredClone(value)); },
                    delete: (collection, scope, key) => { write(collection, scope).delete(key); }
                });
                for (const [id, rows] of changes) this.#data.set(id, rows);
                return result;
            } finally {
                active = false;
            }
        });
    }
}
