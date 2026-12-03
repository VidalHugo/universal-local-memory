const leaseMs = 60_000;

// The claim is durable across connections and processes. Keep model work
// outside the transaction. A crashed writer's lease can be reclaimed.
export async function cachedObservation(cache, key, usage, signal, produce) {
    const token = crypto.randomUUID();
    let delay = 25;
    for (;;) {
        signal?.throwIfAborted();
        const claim = await cache.transaction('readwrite', async tx => {
            const value = await tx.get('observerCache', '', key);
            if (value !== undefined) return {value};
            const lease = await tx.get('observerLeases', '', key);
            if (lease?.until > Date.now()) return {};
            await tx.put('observerLeases', '', key, {token, until: Date.now() + leaseMs});
            return {owner: true};
        });
        if (claim.value !== undefined) { usage.cacheHits++; return claim.value; }
        if (claim.owner) break;
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(500, delay * 2);
    }
    const owned = async tx => (await tx.get('observerLeases', '', key))?.token === token;
    const timer = setInterval(() => {
        cache.transaction('readwrite', async tx => {
            if (await owned(tx)) await tx.put('observerLeases', '', key, {token, until: Date.now() + leaseMs});
        }).catch(() => {});
    }, leaseMs / 3);
    timer.unref?.();
    try {
        const produced = await produce();
        return await cache.transaction('readwrite', async tx => {
            const prior = await tx.get('observerCache', '', key);
            if (prior !== undefined) return prior;
            if (await owned(tx)) await tx.put('observerCache', '', key, produced);
            return produced;
        });
    } finally {
        clearInterval(timer);
        await cache.transaction('readwrite', async tx => {
            if (await owned(tx)) await tx.delete('observerLeases', '', key);
        });
    }
}
