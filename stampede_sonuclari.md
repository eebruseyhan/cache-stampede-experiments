# Cache Stampede Test Sonuçları ve Koruma Fonksiyonu

## 1. Stratejiler

- **S0 (`naive`)**: Saf cache-aside; eşzamanlı isteklerin tamamı veritabanına gider.
- **S1 (`sfDraft`)**: Single-flight taslağı; hata durumunda `inflight` temizlenmez.
- **S2 (`sf`)**: Single-flight + `finally` ile kilit temizliği.
- **S3 (`swr`)**: `S2` + zaman aşımı (`200ms`) + sınırlı stale-while-revalidate (`maxStale: 5000ms`).
- **GUARD (`createStampedeSafeCache`)**: Çok anahtarlı (`Map` tabanlı), yeniden kullanılabilir single-flight + `finally` temizliği + zaman aşımı + sınırlı stale-while-revalidate + opsiyonel TTL jitter sarmalayıcısı.

---

## 2. `createStampedeSafeCache` Fonksiyonu

```js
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
```

### Özellikler
- **Single-flight (`inflight` Map):** Aynı anahtar için eşzamanlı gelen istekleri tek bir yükleme sözünde (`Promise`) birleştirir.
- **`finally` ile kilit temizliği:** Yükleme başarısız olsa veya zaman aşımına uğrasa da `inflight` kaydını temizler.
- **Zaman aşımı (`timeoutMs`):** Asılı kalan DB sorgularının istekleri sonsuza dek kilitlemesini engeller.
- **Sınırlı Stale-While-Revalidate (`maxStaleMs`):** Süresi yeni dolmuş veri varsa anında dönerken arka planda tek sorguyla yeniler; arka plan hatalarında unhandled rejection oluşmasını önler.
- **Opsiyonel TTL jitter (`jitterMs`):** Toplu süre dolumlarını zamana yaymak için kullanılabilir.

---

## 3. Karşılaştırmalı Test Sonuçları (T1–T6)

| Senaryo | Strateji | `db` | `ok` | `err` | `asili` | `stale` | `p99 (ms)` | `yeniSorgu` |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| T1 sıcak anahtar | S0 | 500 | 500 | 0 | 0 | 0 | 2578 | - |
| T1 sıcak anahtar | S1 | 1 | 500 | 0 | 0 | 0 | 57 | - |
| T1 sıcak anahtar | S2 | 1 | 500 | 0 | 0 | 0 | 52 | - |
| T1 sıcak anahtar | S3 | 1 | 500 | 0 | 0 | 500 | 1 | - |
| T1 sıcak anahtar | **GUARD** | **1** | **500** | **0** | **0** | **500** | **1** | - |
| T2 ilk sorgu hata / 2. dalga | S1 | 1 | 0 | 500 | 0 | 0 | 1 | 0 |
| T2 ilk sorgu hata / 2. dalga | S2 | 2 | 500 | 0 | 0 | 0 | 52 | 1 |
| T2 ilk sorgu hata / 2. dalga | S3 | 2 | 500 | 0 | 0 | 500 | 1 | 1 |
| T2 ilk sorgu hata / 2. dalga | **GUARD** | **2** | **500** | **0** | **0** | **500** | **5** | **1** |
| T3 asılı sorgu | S2 | 1 | 0 | 0 | 500 | 0 | - | - |
| T3 asılı sorgu | S3 | 1 | 500 | 0 | 0 | 500 | 1 | - |
| T3 asılı sorgu | **GUARD** | **1** | **500** | **0** | **0** | **500** | **1** | - |
| T4 soğuk başlangıç | S2 | 1 | 500 | 0 | 0 | 0 | 51 | - |
| T4 soğuk başlangıç | S3 | 1 | 500 | 0 | 0 | 0 | 51 | - |
| T4 soğuk başlangıç | **GUARD** | **1** | **500** | **0** | **0** | **0** | **52** | - |
| T5 4 örnek | S2 | 4 | 500 | 0 | 0 | 0 | 52 | - |
| T5 4 örnek | S3 | 4 | 500 | 0 | 0 | 500 | 4 | - |
| T5 4 örnek | **GUARD** | **4** | **500** | **0** | **0** | **500** | **0** | - |
| T6 asılı + soğuk | S3 | 1 | 0 | 500 | 0 | 0 | 200 | - |
| T6 asılı + soğuk | **GUARD** | **1** | **0** | **500** | **0** | **0** | **202** | - |

---

## 4. Ham Çıktılar

### `node stampede.js`
```text
T1 sicak anahtar       S0 {"db":500,"ok":500,"err":0,"asili":0,"stale":0,"p99":2578}
T1 sicak anahtar       S1 {"db":1,"ok":500,"err":0,"asili":0,"stale":0,"p99":57}
T1 sicak anahtar       S2 {"db":1,"ok":500,"err":0,"asili":0,"stale":0,"p99":52}
T1 sicak anahtar       S3 {"db":1,"ok":500,"err":0,"asili":0,"stale":500,"p99":1}
T2 ilk sorgu hata/2.dalga S1 {"db":1,"ok":0,"err":500,"asili":0,"stale":0,"p99":1,"yeniSorgu":0}
T2 ilk sorgu hata/2.dalga S2 {"db":2,"ok":500,"err":0,"asili":0,"stale":0,"p99":52,"yeniSorgu":1}
T2 ilk sorgu hata/2.dalga S3 {"db":2,"ok":500,"err":0,"asili":0,"stale":500,"p99":1,"yeniSorgu":1}
T3 asili sorgu         S2 {"db":1,"ok":0,"err":0,"asili":500,"stale":0,"p99":"-"}
T3 asili sorgu         S3 {"db":1,"ok":500,"err":0,"asili":0,"stale":500,"p99":1}
T4 soguk baslangic     S2 {"db":1,"ok":500,"err":0,"asili":0,"stale":0,"p99":51}
T4 soguk baslangic     S3 {"db":1,"ok":500,"err":0,"asili":0,"stale":0,"p99":51}
T5 4 ornek             S2 {"db":4,"ok":500,"err":0,"asili":0,"stale":0,"p99":52}
T5 4 ornek             S3 {"db":4,"ok":500,"err":0,"asili":0,"stale":500,"p99":4}
T6 asili+soguk         S3 {"db":1,"ok":0,"err":500,"asili":0,"stale":0,"p99":200}
```

### `node stampede_guard.js`
```text
T1 sicak anahtar          GUARD {"db":1,"ok":500,"err":0,"asili":0,"stale":500,"p99":1}
T2 ilk sorgu hata/2.dalga GUARD {"db":2,"ok":500,"err":0,"asili":0,"stale":500,"p99":5,"yeniSorgu":1}
T3 asili sorgu            GUARD {"db":1,"ok":500,"err":0,"asili":0,"stale":500,"p99":1}
T4 soguk baslangic        GUARD {"db":1,"ok":500,"err":0,"asili":0,"stale":0,"p99":52}
T5 4 ornek                GUARD {"db":4,"ok":500,"err":0,"asili":0,"stale":500,"p99":0}
T6 asili+soguk            GUARD {"db":1,"ok":0,"err":500,"asili":0,"stale":0,"p99":202}
```

---

## 5. Kısa Değerlendirme

- **T1 (Sıcak anahtar):** `S0` 500 DB sorgusuyla `2578ms` p99 gecikmeye ulaşırken, `GUARD` tek sorgu (`db: 1`) ve stale yanıtla `1ms` p99 sağlar.
- **T2 (İlk sorgu hata / 2. dalga):** `S1` hata sonrası kilidi temizlemediği için 2. dalgada da tamamen hata verir; `GUARD` `finally` ile temizlik yaptığı için 2. dalgada yeni sorgu atıp (`yeniSorgu: 1`) toparlanır.
- **T3 (Asılı sorgu):** `S2` zaman aşımı olmadığı için 500 isteği asılı bırakır (`asili: 500`); `GUARD` stale veriyi anında döner ve arka plan sorgusunu `200ms` sonra zaman aşımına uğratır.
- **T4 (Soğuk başlangıç):** Önbellek boşken 500 eşzamanlı istek tek bir DB sorgusunda (`db: 1`) birleştirilir (`p99: 52ms`).
- **T5 (4 örnek):** Her örnek kendi bellek içi önbelleğini tuttuğundan örnek başına 1 olmak üzere toplam 4 DB sorgusu oluşur (dağıtık ortamda bunu 1'e indirmek için Redis gibi paylaşımlı kilit gerekir).
- **T6 (Asılı + soğuk):** Stale veri olmadığı için istekler sonsuza dek asılı kalmak yerine `200ms` zaman aşımında kontrollü hata döner (`asili: 0`, `p99: 202ms`).
