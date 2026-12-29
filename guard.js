function createStampedeSafeCache({
    ttlMs = 1000,
    timeoutMs = 200,
    maxStaleMs = 5000,
    jitterMs = 0,
} = {}) {
    const store = new Map();    // key -> { value, exp }
    const inflight = new Map(); // key -> Promise

    function withTimeout(promise, ms) {
        let timer;
        return Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('timeout')), ms);
            }),
        ]).finally(() => clearTimeout(timer));
    }

    function invokeLoader(loader) {
        try {
            return Promise.resolve(loader());
        } catch (err) {
            return Promise.reject(err);
        }
    }

    async function getOrLoad(key, loader) {
        const now = Date.now();
        const entry = store.get(key);

        if (entry && entry.exp > now) {
            return entry.value;
        }

        let promise = inflight.get(key);
        if (!promise) {
            const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
            promise = withTimeout(invokeLoader(loader), timeoutMs)
                .then(value => {
                    store.set(key, { value, exp: Date.now() + ttlMs + jitter });
                    return value;
                })
                .finally(() => {
                    if (inflight.get(key) === promise) {
                        inflight.delete(key);
                    }
                });
            inflight.set(key, promise);
        }

        if (entry && now - entry.exp < maxStaleMs) {
            promise.catch(() => { });
            return entry.value;
        }

        return promise;
    }

    return {
        getOrLoad,
        seed(key, value, exp) { store.set(key, { value, exp }); },
        clear() { store.clear(); inflight.clear(); },
    };
}
module.exports = createStampedeSafeCache;