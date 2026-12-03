import {StorageAdapter, validateMode} from './storage.mjs';

const storeName = 'records';

export function requestValue(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

export async function idbTransaction(db, stores, mode, work) {
    const tx = db.transaction(stores, mode);
    const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
    try {
        const result = await work(tx);
        await done;
        return result;
    } catch (error) {
        try { tx.abort(); } catch { /* The request may already have aborted the transaction. */ }
        await done.catch(() => {});
        throw error;
    }
}

function records(tx) {
    const store = tx.objectStore(storeName);
    return {
        get: (collection, scope, key) => requestValue(store.get([collection, scope, key])).then(row => row?.value),
        list: async (collection, scope, {start = '', end = []} = {}) => {
            if (typeof end === 'string' && start > end) return [];
            const range = IDBKeyRange.bound([collection, scope, start], [collection, scope, end]);
            const rows = await requestValue(store.getAll(range));
            return rows.map(({id, value}) => ({key: id[2], value}));
        },
        put: (collection, scope, key, value) => requestValue(store.put({id: [collection, scope, key], value})),
        delete: (collection, scope, key) => requestValue(store.delete([collection, scope, key]))
    };
}

export class IndexedDBAdapter extends StorageAdapter {
    #db;

    constructor(db) {
        super();
        this.#db = db;
        db.onversionchange = () => db.close();
    }

    static open(name = 'universal-memory', {version = 1, upgrade, factory = globalThis.indexedDB} = {}) {
        return new Promise((resolve, reject) => {
            if (!factory) throw new Error('IndexedDB is unavailable in this environment');
            const open = factory.open(name, version);
            let blocked = false;
            let upgradeError;
            open.onblocked = () => {
                blocked = true;
                reject(new Error('Close other tabs using this database and reload to finish the upgrade.'));
            };
            open.onupgradeneeded = ({oldVersion}) => {
                const db = open.result, tx = open.transaction;
                const abort = error => {
                    upgradeError = error;
                    try { tx.abort(); } catch { /* The transaction already failed. */ }
                };
                if (blocked) { tx.abort(); return; }
                try {
                    if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, {keyPath: 'id'});
                    Promise.resolve(upgrade?.({db, oldVersion, tx, records: records(tx)})).catch(abort);
                } catch (error) {
                    abort(error);
                }
            };
            open.onerror = () => reject(upgradeError ?? open.error);
            open.onsuccess = () => {
                if (blocked) open.result.close();
                else resolve(new IndexedDBAdapter(open.result));
            };
        });
    }

    transaction(mode, work) {
        validateMode(mode);
        return idbTransaction(this.#db, [storeName], mode, tx => work(records(tx)));
    }

    close() { this.#db.close(); }
}
