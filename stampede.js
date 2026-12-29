// Calistirma: node stampede.js   (Node 18+, bagimlilik yok)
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
// S0: saf cache-aside
const naive = (db, c) => async () => {
    if (c.e && c.e.exp > Date.now()) return c.e.value;
    const v = await db.query(); c.e = { value: v, exp: Date.now() + 1000 }; return v;
};
// S1: single-flight taslagi (hata yolunda temizlik yok)
const sfDraft = (db, c) => async () => {
    if (c.e && c.e.exp > Date.now()) return c.e.value;
    if (!c.p) c.p = db.query().then(v => { c.e = { value: v, exp: Date.now() + 1000 }; c.p = null; return v; });
    return c.p;
};
// S2: single-flight + finally
const sf = (db, c) => async () => {
    if (c.e && c.e.exp > Date.now()) return c.e.value;
    c.p ??= db.query().then(v => { c.e = { value: v, exp: Date.now() + 1000 }; return v; })
        .finally(() => { c.p = null; });
    return c.p;
};
// S3: S2 + zaman asimi + sinirli stale-while-revalidate
const withTimeout = (p, ms) => {
    let t; return Promise.race([p,
        new Promise((_, j) => { t = setTimeout(() => j(new Error('timeout')), ms) })]).finally(() => clearTimeout(t));
};
const swr = (db, c, { timeout = 200, maxStale = 5000 } = {}) => async () => {
    const now = Date.now();
    if (c.e && c.e.exp > now) return c.e.value;
    c.p ??= withTimeout(db.query(), timeout)
        .then(v => { c.e = { value: v, exp: Date.now() + 1000 }; return v; })
        .finally(() => { c.p = null; });
    if (c.e && now - c.e.exp < maxStale) { c.p.catch(() => { }); return c.e.value; }
    return c.p;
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
const S = { S0: naive, S1: sfDraft, S2: sf, S3: swr };
async function run(name, strat, dbOpt = {}, { inst = 1, cold = false, second = false } = {}) {
    const db = makeDb(dbOpt);
    const fns = Array.from({ length: inst }, () => S[strat](db, { e: cold ? null : expired() }));
    let r = await burst(fns);
    if (second) { await sleep(100); const before = db.calls; r = await burst(fns); r.yeniSorgu = db.calls - before; }
    console.log(name.padEnd(22), strat, JSON.stringify({ db: db.calls, ...r }));
}
(async () => {
    for (const s of ['S0', 'S1', 'S2', 'S3']) await run('T1 sicak anahtar', s);
    for (const s of ['S1', 'S2', 'S3']) await run('T2 ilk sorgu hata/2.dalga', s, { fail: 1 }, { second: true });
    for (const s of ['S2', 'S3']) await run('T3 asili sorgu', s, { hang: 1 });
    for (const s of ['S2', 'S3']) await run('T4 soguk baslangic', s, {}, { cold: true });
    for (const s of ['S2', 'S3']) await run('T5 4 ornek', s, {}, { inst: 4 });
    await run('T6 asili+soguk', 'S3', { hang: 1 }, { cold: true });
})();