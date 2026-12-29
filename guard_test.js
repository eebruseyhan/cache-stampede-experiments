// node guard_test.js  (guard.js = Gemini'nin fonksiyonu, degistirilmeden)
const make = require('./guard.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
function db({ ms = 50, pool = 10, hang = false } = {}) {
    const d = { calls: 0, active: 0, q: [] };
    d.query = async () => {
        d.calls++;
        if (d.active >= pool) await new Promise(r => d.q.push(r)); else d.active++;
        try { if (hang) await new Promise(() => { }); await sleep(ms); return 'v2'; }
        finally { const n = d.q.shift(); n ? n() : d.active--; }
    };
    return d;
}
async function wave(c, d, n = 500, key = 'k') {
    let ok = 0, err = 0;
    await Promise.all(Array.from({ length: n }, () => c.getOrLoad(key, d.query).then(() => ok++, () => err++)));
    return { ok, err };
}
(async () => {
    {
        const d = db({ hang: true }), c = make(); let r;
        for (let i = 0; i < 20; i++) { r = await wave(c, d, 50); await sleep(10); }
        console.log('G1 asili DB, 20 dalga', JSON.stringify({ sorgu: d.calls, dolu: d.active, kuyruk: d.q.length, ...r }));
    }
    {
        const d = db({ ms: 250 }), c = make(); let ok = 0, err = 0;
        for (let i = 0; i < 5; i++) { const r = await wave(c, d); ok += r.ok; err += r.err; await sleep(100); }
        console.log('G2 250ms DB, soguk, 5 dalga', JSON.stringify({ sorgu: d.calls, ok, err }));
    }
    {
        const d = db(), c = make();
        await Promise.all(Array.from({ length: 500 }, (_, i) => c.getOrLoad('k' + i, d.query).then(() => 0, e => e)));
        let ok = 0, err = 0; const c2 = make(), d2 = db();
        await Promise.all(Array.from({ length: 500 }, (_, i) => c2.getOrLoad('k' + i, d2.query).then(() => ok++, () => err++)));
        console.log('G3 500 farkli anahtar', JSON.stringify({ sorgu: d2.calls, ok, err }));
    }
    {
        const d = db(), c = make(); c.seed('k', 'v1'); const v = await c.getOrLoad('k', d.query);
        console.log('G4 seed, exp verilmeden', JSON.stringify({ donen: v, sorgu: d.calls }));
    }
    process.exit(0);
})();
