// Calistirma: node stampede_guard.js   (Node 18+, bagimlilik yok)

/**
 * Cache stampede'i onleyen cok anahtarli (multi-key) cache sarmalayicisi.
 * - Single-flight: ayni anahtar icin eszamanli istekleri tek bir yukleme sozunde birlestirir.
 * - Hata temizligi (finally): basarisiz veya zaman asimina ugrayan sorgu sonrasinda kilit kalmaz.
 * - Zaman asimi (timeout): asili kalan veritabani sorgularinin istekleri sonsuza dek kilitlemesini onler.
 * - Sinirli Stale-While-Revalidate (maxStaleMs): suresi yeni dolmus veri varsa aninda donerken arka planda tek sorguyla yeniler.
 * - Opsiyonel TTL jitter: toplu sure dolumlarini zamana yayar.
 */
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
            promise.catch(() => {});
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

// --- stampede.js ile ayni test duzenegi (T1 - T6) ---
const sleep = ms => new Promise(r => setTimeout(r, ms));
function makeDb({ ms = 50, pool = 10, fail = 0, hang = 0 } = {}) {
    const db = { calls: 0, active: 0, q: [] };
    db.query = async () => {
        const n = ++db.calls;
        if (db.active >= pool) await new Promise(r => db.q.push(r)); else db.active++;
        try {
            if (n <= hang) await new Promise(() => { });
            await sleep(ms);
            if (n <= fail) throw new Error('db');
            return 'v2';
        } finally { const nx = db.q.shift(); nx ? nx() : db.active--; }
    };
    return db;
}
const expired = () => ({ value: 'v1', exp: Date.now() - 1 });

const stampedeSafe = (db, c) => {
    const cache = createStampedeSafeCache({ ttlMs: 1000, timeoutMs: 200, maxStaleMs: 5000 });
    if (c.e) cache.seed('k', c.e.value, c.e.exp);
    return () => cache.getOrLoad('k', () => db.query());
};

async function burst(fns, n = 500) {
    const lat = []; let ok = 0, err = 0, pending = n, stale = 0;
    const all = Array.from({ length: n }, (_, i) => {
        const t = performance.now();
        return fns[i % fns.length]().then(v => { ok++; if (v === 'v1') stale++; }, () => { err++; })
            .then(() => { pending--; lat.push(performance.now() - t); });
    });
    await Promise.race([Promise.all(all), sleep(4000)]);
    lat.sort((a, b) => a - b);
    return { ok, err, asili: pending, stale, p99: lat.length ? Math.round(lat[Math.ceil(lat.length * .99) - 1]) : '-' };
}

async function run(name, dbOpt = {}, { inst = 1, cold = false, second = false } = {}) {
    const db = makeDb(dbOpt);
    const fns = Array.from({ length: inst }, () => stampedeSafe(db, { e: cold ? null : expired() }));
    let r = await burst(fns);
    if (second) { await sleep(100); const before = db.calls; r = await burst(fns); r.yeniSorgu = db.calls - before; }
    console.log(name.padEnd(25), 'GUARD', JSON.stringify({ db: db.calls, ...r }));
}

(async () => {
    await run('T1 sicak anahtar');
    await run('T2 ilk sorgu hata/2.dalga', { fail: 1 }, { second: true });
    await run('T3 asili sorgu', { hang: 1 });
    await run('T4 soguk baslangic', {}, { cold: true });
    await run('T5 4 ornek', {}, { inst: 4 });
    await run('T6 asili+soguk', { hang: 1 }, { cold: true });
})();
