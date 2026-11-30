// =====================================================================
//  asetkripto v2 — Sinyal Kripto 1 Jam "Level Maksimal" (Cloudflare Worker)
//
//  Isi:
//   1. Model AI (logistic regression) dari 18 fitur teknikal, dilatih ulang
//      tiap jam per koin, diuji WALK-FORWARD (data uji tidak pernah dilihat
//      saat latihan) -> akurasi yang ditampilkan adalah akurasi jujur.
//   2. Konfirmasi multi-timeframe: tren 1 jam, ~4 jam, jangka panjang + ADX.
//   3. Uji kekuatan BELI vs JUAL dari 3 sumber: tekanan candle, order book
//      (antrian beli/jual ±1% dari harga), dan transaksi terakhir (taker).
//   4. Perintah BELI / JUAL / TAHAN + TP, SL, ukuran posisi (kalkulator).
//   5. Paper trading otomatis pada data uji: win rate, profit factor,
//      max drawdown, kurva modal — sudah termasuk biaya trading.
//   6. Dashboard: grafik candlestick berlabel BELI/JUAL, garis TP/SL.
//   7. Notifikasi Telegram tiap jam untuk sinyal KUAT (opsional).
//
//  JUJUR: tidak ada model yang akurat 100%. Pasar 1 jam sangat acak;
//  akurasi out-of-sample 53–60% sudah tergolong baik. Selalu pakai SL.
//
//  Endpoint:  /   |   /api/signal?coin=BTC   |   /api/all
//
//  wrangler.toml (opsional, untuk Telegram):
//    [triggers]
//    crons = ["2 * * * *"]
//  Secret: TELEGRAM_TOKEN, TELEGRAM_CHAT_ID
//
//  CPU: pelatihan model butuh ±20–80 ms per koin. Paket Workers Free
//  (10 ms CPU) bisa kena limit -> disarankan Workers Paid. Hasil di-cache
//  5 menit untuk menghemat CPU.
// =====================================================================

const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE', 'VET', 'XAUT', 'TAO', 'NEAR'];
const HOUR = 3600;
const CANDLES = 1000;      // ±41 hari data 1 jam
const FEE = 0.003;         // biaya per sisi (0,3%) — sesuaikan dengan exchange Anda
const TP_ATR = 1.2, SL_ATR = 0.8;

// ===================== DATA =====================
async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function getCandles(coin) {
  const now = Math.floor(Date.now() / 1000);
  const closed = (a) => a.filter((k) => k.t + HOUR <= now && k.c > 0 && k.h >= k.l).sort((x, y) => x.t - y.t);
  try {
    const d = await getJSON(`https://indodax.com/tradingview/history_v2?symbol=${coin}IDR&tf=60&from=${now - CANDLES * HOUR}&to=${now}`);
    if (Array.isArray(d)) {
      const c = closed(d.map((x) => ({ t: +x.Time > 1e12 ? +x.Time / 1000 : +x.Time, o: +x.Open, h: +x.High, l: +x.Low, c: +x.Close, v: +x.Volume })));
      if (c.length > 300) return { src: 'Indodax', cur: 'IDR', c };
    }
  } catch (e) { /* cadangan */ }
  for (const host of ['https://data-api.binance.vision', 'https://api.binance.com']) {
    try {
      const d = await getJSON(`${host}/api/v3/klines?symbol=${coin}USDT&interval=1h&limit=${CANDLES}`);
      const c = closed(d.map((k) => ({ t: k[0] / 1000, o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })));
      if (c.length > 300) return { src: 'Binance', cur: 'USDT', c, host };
    } catch (e) { /* host berikutnya */ }
  }
  throw new Error(`Data 1 jam ${coin} tidak tersedia`);
}

// Order book & transaksi terakhir (selalu segar, tidak di-cache)
async function orderFlow(coin, src, host, price) {
  try {
    let bids, asks, trades;
    if (src === 'Indodax') {
      const p = coin.toLowerCase() + 'idr';
      const [dep, tr] = await Promise.all([getJSON(`https://indodax.com/api/depth/${p}`), getJSON(`https://indodax.com/api/trades/${p}`)]);
      bids = dep.buy.map((x) => [+x[0], +x[1]]); asks = dep.sell.map((x) => [+x[0], +x[1]]);
      trades = tr.map((t) => ({ buy: t.type === 'buy', q: +t.price * +t.amount }));
    } else {
      const s = coin + 'USDT';
      const [dep, tr] = await Promise.all([getJSON(`${host}/api/v3/depth?symbol=${s}&limit=500`), getJSON(`${host}/api/v3/trades?symbol=${s}&limit=500`)]);
      bids = dep.bids.map((x) => [+x[0], +x[1]]); asks = dep.asks.map((x) => [+x[0], +x[1]]);
      trades = tr.map((t) => ({ buy: !t.isBuyerMaker, q: +t.quoteQty }));
    }
    const bidV = bids.filter(([p]) => p >= price * 0.99).reduce((s, [p, a]) => s + p * a, 0);
    const askV = asks.filter(([p]) => p <= price * 1.01).reduce((s, [p, a]) => s + p * a, 0);
    const tb = trades.filter((t) => t.buy).reduce((s, t) => s + t.q, 0);
    const ts = trades.filter((t) => !t.buy).reduce((s, t) => s + t.q, 0);
    return {
      buku_beli: bidV + askV ? Math.round((bidV / (bidV + askV)) * 100) : 50,
      transaksi_beli: tb + ts ? Math.round((tb / (tb + ts)) * 100) : 50,
      jumlah_transaksi: trades.length,
    };
  } catch (e) { return null; }
}

// ===================== INDIKATOR =====================
const ema = (a, p) => { const k = 2 / (p + 1), o = []; a.forEach((x, i) => o.push(i ? x * k + o[i - 1] * (1 - k) : x)); return o; };
const clamp = (x, m = 1) => Math.max(-m, Math.min(m, Number.isFinite(x) ? x : 0));

function rsi(c, p = 14) {
  const o = Array(c.length).fill(50); let g = 0, l = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= p) { g += up / p; l += dn / p; } else { g = (g * (p - 1) + up) / p; l = (l * (p - 1) + dn) / p; }
    if (i >= p) o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return o;
}

function atr(C, p = 14) {
  const o = []; let a = 0;
  C.forEach((k, i) => {
    const tr = i ? Math.max(k.h - k.l, Math.abs(k.h - C[i - 1].c), Math.abs(k.l - C[i - 1].c)) : k.h - k.l;
    a = i < p ? (a * i + tr) / (i + 1) : (a * (p - 1) + tr) / p; o.push(a);
  });
  return o;
}

function adx(C, p = 14) {
  const n = C.length, A = Array(n).fill(0), P = Array(n).fill(0), M = Array(n).fill(0);
  let tr = 0, pd = 0, md = 0, ax = 0;
  for (let i = 1; i < n; i++) {
    const up = C[i].h - C[i - 1].h, dn = C[i - 1].l - C[i].l;
    const p1 = up > dn && up > 0 ? up : 0, m1 = dn > up && dn > 0 ? dn : 0;
    const t = Math.max(C[i].h - C[i].l, Math.abs(C[i].h - C[i - 1].c), Math.abs(C[i].l - C[i - 1].c));
    if (i <= p) { tr += t; pd += p1; md += m1; } else { tr += t - tr / p; pd += p1 - pd / p; md += m1 - md / p; }
    const pdi = tr ? (100 * pd) / tr : 0, mdi = tr ? (100 * md) / tr : 0;
    const dx = pdi + mdi ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
    ax = i < 2 * p ? (ax * (i - 1) + dx) / i : (ax * (p - 1) + dx) / p;
    A[i] = ax; P[i] = pdi; M[i] = mdi;
  }
  return { A, P, M };
}

function rolling(a, p, fn) { const o = []; for (let i = 0; i < a.length; i++) o.push(fn(a.slice(Math.max(0, i - p + 1), i + 1))); return o; }

// ===================== FITUR =====================
const FEATURE_NAMES = [
  'Return 1 jam', 'Return 3 jam', 'Return 12 jam', 'EMA9 vs EMA21', 'Harga vs EMA50', 'MACD histogram',
  'RSI', 'Stoch RSI', 'Posisi Bollinger', 'Lebar Bollinger', 'Tekanan beli 6j', 'Tekanan beli 24j',
  'Lonjakan volume', 'ADX arah', 'OBV 12j', 'Tren ~4 jam', 'Tren jangka panjang', 'Sumbu candle',
];

function buildFeatures(C) {
  const n = C.length, cl = C.map((k) => k.c), lg = cl.map(Math.log);
  const e9 = ema(cl, 9), e21 = ema(cl, 21), e50 = ema(cl, 50), e36 = ema(cl, 36), e84 = ema(cl, 84), e200 = ema(cl, 200);
  const e12 = ema(cl, 12), e26 = ema(cl, 26), macd = cl.map((_, i) => e12[i] - e26[i]), sg = ema(macd, 9);
  const R = rsi(cl), A = atr(C), D = adx(C);
  const rMin = rolling(R, 14, (w) => Math.min(...w)), rMax = rolling(R, 14, (w) => Math.max(...w));
  const sma20 = rolling(cl, 20, (w) => w.reduce((s, x) => s + x, 0) / w.length);
  const sd20 = rolling(cl, 20, (w) => { const m = w.reduce((s, x) => s + x, 0) / w.length; return Math.sqrt(w.reduce((s, x) => s + (x - m) ** 2, 0) / w.length); });
  const flow = C.map((k) => { const r = k.h - k.l, b = r > 0 ? (k.c - k.l) / r : 0.5; return [k.v * b, k.v * (1 - b)]; });
  const press = (i, len) => { let b = 0, s = 0; for (let j = Math.max(0, i - len + 1); j <= i; j++) { b += flow[j][0]; s += flow[j][1]; } return b + s ? b / (b + s) : 0.5; };
  const obv = []; C.forEach((k, i) => obv.push(i ? obv[i - 1] + (k.c > C[i - 1].c ? k.v : k.c < C[i - 1].c ? -k.v : 0) : 0));
  const vSum = (i, len) => { let t = 0; for (let j = Math.max(0, i - len + 1); j <= i; j++) t += C[j].v; return t; };
  const volPct = (i) => (A[i] / cl[i]) || 1e-9;

  const X = C.map((k, i) => {
    if (i < 200) return null;
    const a = A[i] || 1e-12, vp = volPct(i);
    const body = Math.abs(k.c - k.o), rng = k.h - k.l || 1e-12;
    const wick = ((Math.min(k.o, k.c) - k.l) - (k.h - Math.max(k.o, k.c))) / rng; // + = sumbu bawah panjang (penolakan turun)
    return [
      clamp((lg[i] - lg[i - 1]) / vp, 3), clamp((lg[i] - lg[i - 3]) / vp / 1.7, 3), clamp((lg[i] - lg[i - 12]) / vp / 3.5, 3),
      clamp((e9[i] - e21[i]) / a, 3), clamp((cl[i] - e50[i]) / a / 2, 3), clamp((macd[i] - sg[i]) / a * 2, 3),
      (R[i] - 50) / 25, rMax[i] - rMin[i] ? (R[i] - rMin[i]) / (rMax[i] - rMin[i]) - 0.5 : 0,
      sd20[i] ? clamp((cl[i] - sma20[i]) / (2 * sd20[i]), 2) : 0, clamp(Math.log((4 * sd20[i]) / cl[i] / vp + 1e-9), 3),
      (press(i, 6) - 0.5) * 4, (press(i, 24) - 0.5) * 4,
      clamp(Math.log((vSum(i, 3) / 3 + 1e-12) / (vSum(i, 24) / 24 + 1e-12)), 3),
      clamp((D.A[i] / 25) * Math.sign(D.P[i] - D.M[i]), 3),
      clamp((obv[i] - obv[i - 12]) / (vSum(i, 12) || 1), 1) * 2,
      clamp((e36[i] - e84[i]) / a / 2, 3), clamp((cl[i] - e200[i]) / a / 5, 3),
      clamp(wick * (body / rng < 0.6 ? 1 : 0.3), 1),
    ];
  });
  return { X, cl, A, R, D, e9, e21, e36, e84, e200, press };
}

// ===================== MODEL (logistic regression) =====================
function fitScaler(rows) {
  const d = rows[0].length, m = Array(d).fill(0), s = Array(d).fill(0);
  rows.forEach((r) => r.forEach((v, j) => (m[j] += v / rows.length)));
  rows.forEach((r) => r.forEach((v, j) => (s[j] += (v - m[j]) ** 2 / rows.length)));
  return { m, s: s.map((v) => Math.sqrt(v) || 1) };
}
const scale = (r, sc) => r.map((v, j) => (v - sc.m[j]) / sc.s[j]);

function trainLR(X, y, iters = 250, lr = 0.3, l2 = 0.02) {
  const n = X.length, d = X[0].length, w = new Float64Array(d); let b = 0;
  // bobot sampel: data terbaru lebih penting
  const sw = X.map((_, i) => 0.5 + (i / n));
  const swSum = sw.reduce((s, x) => s + x, 0);
  for (let it = 0; it < iters; it++) {
    const g = new Float64Array(d); let gb = 0;
    for (let i = 0; i < n; i++) {
      const x = X[i]; let z = b; for (let j = 0; j < d; j++) z += w[j] * x[j];
      const e = (1 / (1 + Math.exp(-z)) - y[i]) * sw[i]; gb += e; for (let j = 0; j < d; j++) g[j] += e * x[j];
    }
    b -= (lr * gb) / swSum; for (let j = 0; j < d; j++) w[j] -= lr * (g[j] / swSum + l2 * w[j]);
  }
  return { w: Array.from(w), b };
}
const predict = (m, x) => { let z = m.b; x.forEach((v, j) => (z += m.w[j] * v)); return 1 / (1 + Math.exp(-z)); };
const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))]; };

// ===================== SKOR TEKNIKAL (konfirmasi) =====================
function techScore(F, i) {
  const x = F.X[i]; if (!x) return 0;
  return Math.round(25 * clamp(x[3]) + 20 * clamp(x[5]) + 15 * clamp(x[6] * 1.25) + 15 * clamp(x[15]) + 25 * clamp(x[10]));
}

function decide(p, s, th, adxVal) {
  const trending = adxVal >= 18;
  if (p >= th.buyStrong && s >= 20 && trending) return { label: 'BELI KUAT', side: 'BELI', kuat: true };
  if (p <= th.sellStrong && s <= -20 && trending) return { label: 'JUAL KUAT', side: 'JUAL', kuat: true };
  if (p >= th.buyWeak && s >= 0) return { label: 'BELI LEMAH', side: 'BELI', kuat: false };
  if (p <= th.sellWeak && s <= 0) return { label: 'JUAL LEMAH', side: 'JUAL', kuat: false };
  return { label: 'TAHAN / NETRAL', side: 'TAHAN', kuat: false };
}

function thresholds(probs) {
  return {
    buyStrong: Math.max(0.53, quantile(probs, 0.85)), buyWeak: Math.max(0.51, quantile(probs, 0.65)),
    sellStrong: Math.min(0.47, quantile(probs, 0.15)), sellWeak: Math.min(0.49, quantile(probs, 0.35)),
  };
}

function strengthLabel(pct, who = ['Pembeli', 'Penjual']) {
  if (pct >= 60) return who[0] + ' KUAT';
  if (pct >= 53) return who[0] + ' LEMAH';
  if (pct > 47) return 'Seimbang';
  if (pct > 40) return who[1] + ' LEMAH';
  return who[1] + ' KUAT';
}

// ===================== ANALISIS =====================
async function analyzeModel(coin) {
  const { src, cur, c: C, host } = await getCandles(coin);
  const F = buildFeatures(C), n = C.length;
  const idx = []; for (let i = 200; i < n - 1; i++) idx.push(i);
  const lab = (i) => (F.cl[i + 1] > F.cl[i] ? 1 : 0);
  const split = Math.floor(idx.length * 0.7);
  const trI = idx.slice(0, split), teI = idx.slice(split);

  // --- Walk-forward: latih 70% awal, uji 30% akhir (tak pernah dilihat) ---
  const sc1 = fitScaler(trI.map((i) => F.X[i]));
  const m1 = trainLR(trI.map((i) => scale(F.X[i], sc1)), trI.map(lab));
  const th1 = thresholds(trI.map((i) => predict(m1, scale(F.X[i], sc1))));

  const st = { all: [0, 0], kuat: [0, 0], lemah: [0, 0], beli: [0, 0], jual: [0, 0] };
  let naik = 0, eq = 1, peak = 1, maxDD = 0, wins = 0, losses = 0, gp = 0, gl = 0;
  const curve = [], marks = [];
  teI.forEach((i) => {
    const p = predict(m1, scale(F.X[i], sc1)), s = techScore(F, i), dcs = decide(p, s, th1, F.D.A[i]);
    const up = lab(i) === 1; if (up) naik++;
    if (dcs.side !== 'TAHAN') {
      const ok = (dcs.side === 'BELI') === up;
      const add = (k) => { st[k][0]++; if (ok) st[k][1]++; };
      add('all'); add(dcs.kuat ? 'kuat' : 'lemah'); add(dcs.side === 'BELI' ? 'beli' : 'jual');
      // Paper trade: masuk di close, keluar di TP/SL/close candle berikutnya (SL dicek dulu = konservatif)
      const e = F.cl[i], a = F.A[i], nx = C[i + 1], buy = dcs.side === 'BELI';
      const tp = buy ? e + TP_ATR * a : e - TP_ATR * a, sl = buy ? e - SL_ATR * a : e + SL_ATR * a;
      let exit = nx.c;
      if (buy) { if (nx.l <= sl) exit = sl; else if (nx.h >= tp) exit = tp; } else { if (nx.h >= sl) exit = sl; else if (nx.l <= tp) exit = tp; }
      const r = (buy ? exit / e - 1 : e / exit - 1) - 2 * FEE;
      eq *= 1 + r; if (r > 0) { wins++; gp += r; } else { losses++; gl -= r; }
      peak = Math.max(peak, eq); maxDD = Math.max(maxDD, 1 - eq / peak);
    }
    curve.push(Math.round(eq * 10000) / 100);
    if (i >= n - 96 && dcs.kuat) marks.push({ t: C[i].t, side: dcs.side });
  });
  const pct = (x) => (x[0] ? Math.round((x[1] / x[0]) * 1000) / 10 : null);

  // --- Model final: latih ulang dengan SEMUA data untuk prediksi sekarang ---
  const sc = fitScaler(idx.map((i) => F.X[i]));
  const m = trainLR(idx.map((i) => scale(F.X[i], sc)), idx.map(lab));
  const th = thresholds(idx.map((i) => predict(m, scale(F.X[i], sc))));
  const i = n - 1, xs = scale(F.X[i], sc), p = predict(m, xs), s = techScore(F, i), dcs = decide(p, s, th, F.D.A[i]);
  const price = F.cl[i], a = F.A[i];

  let tp = null, sl = null;
  if (dcs.side === 'BELI') { tp = price + TP_ATR * a; sl = price - SL_ATR * a; }
  if (dcs.side === 'JUAL') { tp = price - TP_ATR * a; sl = price + SL_ATR * a; }

  const faktor = xs.map((v, j) => ({ nama: FEATURE_NAMES[j], nilai: Math.round(v * m.w[j] * 100) / 100 }))
    .sort((x, y) => Math.abs(y.nilai) - Math.abs(x.nilai)).slice(0, 6);

  const trend = (v) => (v > 0.3 ? 'NAIK' : v < -0.3 ? 'TURUN' : 'DATAR');
  const akurasiKini = dcs.side === 'TAHAN' ? null : dcs.kuat ? pct(st.kuat) : pct(st.lemah);

  return {
    coin, sumber: src, mata_uang: cur, host, waktu_candle: C[i].t, harga: price, atr: a,
    prob_naik: Math.round(p * 1000) / 10, skor_teknikal: s,
    sinyal: dcs.label, sisi: dcs.side, kuat: dcs.kuat,
    arah_1_jam: p >= th.buyWeak ? 'NAIK' : p <= th.sellWeak ? 'TURUN' : 'SIDEWAYS',
    perintah: dcs.side === 'TAHAN' ? `TAHAN — tunggu sinyal ${coin}` : `${dcs.side} ${coin}`,
    target_tp: tp, stop_loss: sl, akurasi_sinyal_ini: akurasiKini,
    timeframe: {
      tren_1j: trend(F.X[i][3]), tren_4j: trend(F.X[i][15]), tren_panjang: trend(F.X[i][16]),
      adx: Math.round(F.D.A[i]), pasar: F.D.A[i] >= 25 ? 'Tren kuat' : F.D.A[i] >= 18 ? 'Tren lemah' : 'Sideways (sinyal kuat dimatikan)',
      rsi: Math.round(F.R[i]),
    },
    candle_tekanan: { beli_6j: Math.round(F.press(i, 6) * 100), beli_24j: Math.round(F.press(i, 24) * 100) },
    faktor_utama: faktor,
    uji_out_of_sample: {
      jam_diuji: teI.length, akurasi_semua: pct(st.all), jumlah_sinyal: st.all[0],
      akurasi_kuat: pct(st.kuat), jumlah_kuat: st.kuat[0], akurasi_lemah: pct(st.lemah), jumlah_lemah: st.lemah[0],
      akurasi_beli: pct(st.beli), akurasi_jual: pct(st.jual), naik_alami: Math.round((naik / teI.length) * 1000) / 10,
    },
    paper_trading: {
      transaksi: wins + losses, win_rate: wins + losses ? Math.round((wins / (wins + losses)) * 1000) / 10 : null,
      hasil_persen: Math.round((eq - 1) * 10000) / 100, max_drawdown: Math.round(maxDD * 10000) / 100,
      profit_factor: gl ? Math.round((gp / gl) * 100) / 100 : null, biaya_per_sisi: FEE * 100, kurva: curve.filter((_, k) => k % 3 === 0),
    },
    grafik: { candle: C.slice(-96), ema9: F.e9.slice(-96), ema21: F.e21.slice(-96), label: marks },
  };
}

async function cached(key, ttl, fn) {
  let cache; try { cache = caches.default; } catch (e) { return fn(); }
  const req = new Request('https://cache.asetkripto/' + key);
  try { const hit = await cache.match(req); if (hit) return hit.json(); } catch (e) { /* abaikan */ }
  const d = await fn();
  try { await cache.put(req, new Response(JSON.stringify(d), { headers: { 'cache-control': 'max-age=' + ttl } })); } catch (e) { /* abaikan */ }
  return d;
}

async function analyze(coin) {
  const d = await cached('v2-' + coin + '-' + Math.floor(Date.now() / 1000 / HOUR), 300, () => analyzeModel(coin));
  const of = await orderFlow(coin, d.sumber, d.host, d.harga);
  // Indeks kekuatan gabungan: candle 6j (40%) + order book (30%) + transaksi (30%)
  const parts = [[d.candle_tekanan.beli_6j, 0.4]];
  if (of) { parts.push([of.buku_beli, 0.3]); parts.push([of.transaksi_beli, 0.3]); }
  const wsum = parts.reduce((s, x) => s + x[1], 0);
  const idx = Math.round(parts.reduce((s, x) => s + x[0] * x[1], 0) / wsum);
  d.kekuatan = {
    indeks_beli: idx, indeks_jual: 100 - idx, label: strengthLabel(idx),
    candle_6j: { beli: d.candle_tekanan.beli_6j, label: strengthLabel(d.candle_tekanan.beli_6j) },
    candle_24j: { beli: d.candle_tekanan.beli_24j, label: strengthLabel(d.candle_tekanan.beli_24j) },
    order_book: of ? { beli: of.buku_beli, label: strengthLabel(of.buku_beli, ['Antrian beli', 'Antrian jual']) } : null,
    transaksi: of ? { beli: of.transaksi_beli, label: strengthLabel(of.transaksi_beli), jumlah: of.jumlah_transaksi } : null,
    searah_sinyal: d.sisi === 'TAHAN' ? null : (d.sisi === 'BELI') === idx >= 50,
  };
  delete d.host;
  return d;
}

async function analyzeAll() {
  const res = await Promise.allSettled(COINS.map(analyze));
  return res.map((r, k) => r.status === 'fulfilled'
    ? { coin: r.value.coin, sinyal: r.value.sinyal, sisi: r.value.sisi, kuat: r.value.kuat, harga: r.value.harga, mata_uang: r.value.mata_uang,
        prob_naik: r.value.prob_naik, kekuatan: r.value.kekuatan.label, indeks_beli: r.value.kekuatan.indeks_beli,
        akurasi: r.value.uji_out_of_sample.akurasi_semua, target_tp: r.value.target_tp, stop_loss: r.value.stop_loss }
    : { coin: COINS[k], error: r.reason.message });
}

// ===================== TELEGRAM =====================
async function notify(env) {
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const all = (await analyzeAll()).filter((x) => !x.error && x.kuat);
  if (!all.length) return;
  const f = (x, c) => (x == null ? '-' : x.toLocaleString('id-ID', { maximumFractionDigits: x >= 1000 ? 0 : x >= 1 ? 2 : 6 }) + ' ' + c);
  const text = '⏰ Sinyal KUAT 1 Jam\n\n' + all.map((x) =>
    `${x.sinyal} ${x.coin} @ ${f(x.harga, x.mata_uang)}\nTP ${f(x.target_tp, x.mata_uang)} | SL ${f(x.stop_loss, x.mata_uang)}\n` +
    `Prob naik ${x.prob_naik}% | ${x.kekuatan} (${x.indeks_beli}/${100 - x.indeks_beli}) | Akurasi uji ${x.akurasi ?? '-'}%`).join('\n\n') +
    '\n\nBukan jaminan. Selalu pasang stop loss.';
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
  });
}

// ===================== ROUTER =====================
const json = (d, status = 200) => new Response(JSON.stringify(d), {
  status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
});

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/api/signal') {
        const coin = (url.searchParams.get('coin') || 'BTC').toUpperCase();
        if (!COINS.includes(coin)) return json({ error: 'Koin tidak dikenal' }, 400);
        return json(await analyze(coin));
      }
      if (url.pathname === '/api/all') return json(await analyzeAll());
      return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    } catch (e) { return json({ error: e.message }, 500); }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(notify(env)); },
};

// ===================== DASHBOARD =====================
const PAGE = `<!DOCTYPE html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sinyal Kripto 1 Jam v2</title>
<style>
:root{--bg:#0a101d;--card:#121b2d;--ink:#e8eefc;--mut:#8ea0c2;--up:#22c55e;--dn:#ef4444;--hold:#eab308;--line:#22304a;--acc:#2563eb}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:1000px;margin:auto;padding:12px}
h1{font-size:19px;margin:4px 0 10px}h2{font-size:15px;margin:0 0 6px}
.coins{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px}
.coins button{flex:none;min-height:40px;padding:0 14px;border-radius:20px;border:1px solid var(--line);background:var(--card);color:var(--ink);font-size:14px}
.coins button.on{background:var(--acc);border-color:var(--acc)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-top:12px}
.sig{font-size:30px;font-weight:800;line-height:1.1;margin:4px 0}
.up{color:var(--up)}.dn{color:var(--dn)}.hold{color:var(--hold)}
.mut{color:var(--mut);font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:10px;margin-top:10px}
.grid b{display:block;font-size:17px;white-space:nowrap}
.bar{display:flex;height:26px;border-radius:8px;overflow:hidden;margin:5px 0 10px;font-size:12px;font-weight:700;background:var(--line)}
.bar div{display:flex;align-items:center;padding:0 8px;white-space:nowrap;overflow:hidden}
.bar .b{background:var(--up);color:#04210f}.bar .s{background:var(--dn);color:#2a0606;justify-content:flex-end}
.prob{height:12px;border-radius:6px;background:linear-gradient(90deg,var(--dn),#334155 50%,var(--up));position:relative;margin:8px 0 4px}
.prob i{position:absolute;top:-5px;width:4px;height:22px;background:#fff;border-radius:2px}
svg{width:100%;display:block}#chart{height:330px}#eq{height:120px}
table{width:100%;border-collapse:collapse;font-size:13px}
td,th{padding:8px 6px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
td:first-child,th:first-child{text-align:left}
.scroll{overflow-x:auto}
.calc{display:flex;flex-wrap:wrap;gap:8px;align-items:end}
.calc label{font-size:13px;color:var(--mut);display:flex;flex-direction:column;gap:3px}
.calc input{font-size:16px;min-height:42px;width:150px;padding:6px 10px;border-radius:8px;border:1px solid var(--line);background:#0a101d;color:var(--ink)}
.pill{display:inline-block;padding:2px 10px;border-radius:12px;font-size:12px;font-weight:700;background:var(--line)}
.warn{font-size:12px;color:var(--mut);margin:14px 2px}
</style></head><body><main>
<h1>Sinyal Kripto 1 Jam · AI v2</h1>
<div class="coins" id="coins"></div>
<div class="card" id="main"><span class="mut">Memuat…</span></div>
<div class="card"><div class="mut" id="legend">Grafik 1 jam · EMA9 kuning · EMA21 biru · BELI/JUAL = sinyal kuat · garis putus = TP/SL</div><svg id="chart"></svg></div>
<div class="card"><h2>Uji kekuatan Beli vs Jual</h2><div id="power"></div></div>
<div class="card"><h2>Multi-timeframe & faktor AI</h2><div id="tf"></div></div>
<div class="card"><h2>Akurasi jujur (data uji yang tidak dilihat model)</h2><div id="bt"></div></div>
<div class="card"><h2>Paper trading otomatis (termasuk biaya)</h2><div id="pt"></div><svg id="eq"></svg></div>
<div class="card"><h2>Kalkulator posisi</h2>
<div class="calc"><label>Modal (Rp/USDT)<input id="modal" type="number" inputmode="decimal" value="1000000"></label>
<label>Risiko per transaksi (%)<input id="risk" type="number" inputmode="decimal" value="1" step="0.5"></label></div>
<div id="pos" class="mut" style="margin-top:8px"></div></div>
<div class="card"><h2>Semua koin</h2><div class="scroll"><table id="all"></table></div></div>
<p class="warn">Tidak ada sinyal yang akurat 100%. Semua angka akurasi berasal dari data masa lalu dan bisa berubah. Bukan saran keuangan — selalu pasang stop loss, uji dulu dengan paper trading.</p>
</main>
<script>
{
var COINS=__COINS__, cur='BTC', last=null;
function $(id){return document.getElementById(id);}
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function fmt(x){if(x==null||isNaN(x))return '-';var d=Math.abs(x)>=1000?0:Math.abs(x)>=1?2:6;return Number(x).toLocaleString('id-ID',{maximumFractionDigits:d});}
function pc(x){return x==null?'-':String(x).replace('.',',')+'%';}
function cls(t){t=String(t);return /BELI|NAIK|Pembeli|Antrian beli/.test(t)?'up':/JUAL|TURUN|Penjual|Antrian jual/.test(t)?'dn':'hold';}
try{var sv=JSON.parse(localStorage.getItem('ak2')||'{}');if(sv.coin&&COINS.indexOf(sv.coin)>=0)cur=sv.coin;if(sv.modal)$('modal').value=sv.modal;if(sv.risk)$('risk').value=sv.risk;}catch(e){}
function save(){try{localStorage.setItem('ak2',JSON.stringify({coin:cur,modal:$('modal').value,risk:$('risk').value}));}catch(e){}}

$('coins').innerHTML=COINS.map(function(c){return '<button data-c="'+c+'">'+c+'</button>';}).join('');
$('coins').addEventListener('click',function(e){var c=e.target.getAttribute('data-c');if(c){cur=c;save();load();}});
$('modal').addEventListener('input',function(){save();posCalc();});$('risk').addEventListener('input',function(){save();posCalc();});

function load(){
  [].forEach.call(document.querySelectorAll('.coins button'),function(b){b.className=b.getAttribute('data-c')===cur?'on':'';});
  $('main').innerHTML='<span class="mut">Melatih model '+cur+'… (bisa 2–5 detik)</span>';
  fetch('/api/signal?coin='+cur).then(function(r){return r.json();}).then(function(d){
    if(d.error){$('main').innerHTML='<span class="dn">'+esc(d.error)+'</span>';return;}
    last=d;render(d);drawChart();drawEq();posCalc();
  }).catch(function(){$('main').innerHTML='<span class="dn">Gagal memuat data</span>';});
}

function bar(p,lab,judul){
  if(p==null)return '<div class="mut">'+judul+': tidak tersedia</div>';
  return '<div><span class="mut">'+judul+'</span> — <b class="'+cls(lab)+'">'+esc(lab)+'</b><div class="bar"><div class="b" style="width:'+p+'%">Beli '+p+'%</div><div class="s" style="width:'+(100-p)+'%">Jual '+(100-p)+'%</div></div></div>';
}

function render(d){
  var u=' '+esc(d.mata_uang), k=d.kekuatan, t=d.timeframe, b=d.uji_out_of_sample, p=d.paper_trading;
  var jam=new Date((d.waktu_candle+3600)*1000).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'});
  var arahOk=k.searah_sinyal==null?'':k.searah_sinyal?'<span class="pill up">Kekuatan pasar searah sinyal</span>':'<span class="pill dn">Kekuatan pasar berlawanan — hati-hati</span>';
  $('main').innerHTML=
    '<div class="mut">'+esc(d.coin)+' · '+esc(d.sumber)+' · candle tutup '+jam+'</div>'+
    '<div class="sig '+cls(d.sinyal)+'">'+esc(d.sinyal)+'</div>'+
    '<div>Perintah: <b>'+esc(d.perintah)+'</b> '+arahOk+'</div>'+
    '<div class="prob"><i style="left:calc('+d.prob_naik+'% - 2px)"></i></div>'+
    '<div class="mut">Peluang NAIK 1 jam ke depan menurut model: <b class="'+(d.prob_naik>=50?'up':'dn')+'">'+pc(d.prob_naik)+'</b></div>'+
    '<div class="grid">'+
      '<div><span class="mut">Harga</span><b>'+fmt(d.harga)+u+'</b></div>'+
      '<div><span class="mut">Arah 1 jam</span><b class="'+cls(d.arah_1_jam)+'">'+esc(d.arah_1_jam)+'</b></div>'+
      '<div><span class="mut">Target (TP)</span><b>'+fmt(d.target_tp)+(d.target_tp?u:'')+'</b></div>'+
      '<div><span class="mut">Stop loss</span><b>'+fmt(d.stop_loss)+(d.stop_loss?u:'')+'</b></div>'+
      '<div><span class="mut">Skor teknikal</span><b class="'+(d.skor_teknikal>=0?'up':'dn')+'">'+d.skor_teknikal+'</b></div>'+
      '<div><span class="mut">Akurasi uji sinyal ini</span><b>'+pc(d.akurasi_sinyal_ini)+'</b></div>'+
    '</div>';
  $('power').innerHTML=
    '<div style="margin-bottom:6px">Indeks gabungan: <b class="'+cls(k.label)+'" style="font-size:20px">'+esc(k.label)+'</b></div>'+
    bar(k.indeks_beli,k.label,'Gabungan (candle 40% · order book 30% · transaksi 30%)')+
    bar(k.candle_6j.beli,k.candle_6j.label,'Tekanan candle 6 jam')+
    bar(k.candle_24j.beli,k.candle_24j.label,'Tekanan candle 24 jam')+
    bar(k.order_book?k.order_book.beli:null,k.order_book?k.order_book.label:'','Order book ±1% dari harga')+
    bar(k.transaksi?k.transaksi.beli:null,k.transaksi?k.transaksi.label:'','Transaksi terakhir'+(k.transaksi?' ('+k.transaksi.jumlah+' trade)':''));
  $('tf').innerHTML='<div class="grid">'+
    '<div><span class="mut">Tren 1 jam</span><b class="'+cls(t.tren_1j)+'">'+t.tren_1j+'</b></div>'+
    '<div><span class="mut">Tren ~4 jam</span><b class="'+cls(t.tren_4j)+'">'+t.tren_4j+'</b></div>'+
    '<div><span class="mut">Tren panjang</span><b class="'+cls(t.tren_panjang)+'">'+t.tren_panjang+'</b></div>'+
    '<div><span class="mut">ADX '+t.adx+' · RSI '+t.rsi+'</span><b style="font-size:14px;white-space:normal">'+esc(t.pasar)+'</b></div></div>'+
    '<div class="mut" style="margin-top:10px">Faktor paling berpengaruh saat ini (+ dorong naik, − dorong turun):</div>'+
    d.faktor_utama.map(function(f){var w=Math.min(100,Math.abs(f.nilai)*60);return '<div style="display:flex;gap:8px;align-items:center;margin-top:4px"><span style="flex:0 0 140px;font-size:13px">'+esc(f.nama)+'</span><div style="flex:1;height:10px;background:var(--line);border-radius:5px"><div style="height:10px;border-radius:5px;width:'+w+'%;background:'+(f.nilai>=0?'var(--up)':'var(--dn)')+'"></div></div><span style="font-size:12px;width:44px;text-align:right">'+String(f.nilai).replace('.',',')+'</span></div>';}).join('');
  $('bt').innerHTML='<div class="grid">'+
    '<div><span class="mut">Semua sinyal</span><b>'+pc(b.akurasi_semua)+'</b><span class="mut">'+b.jumlah_sinyal+' sinyal</span></div>'+
    '<div><span class="mut">Sinyal KUAT</span><b>'+pc(b.akurasi_kuat)+'</b><span class="mut">'+b.jumlah_kuat+' sinyal</span></div>'+
    '<div><span class="mut">Sinyal LEMAH</span><b>'+pc(b.akurasi_lemah)+'</b><span class="mut">'+b.jumlah_lemah+' sinyal</span></div>'+
    '<div><span class="mut">Sinyal BELI / JUAL</span><b>'+pc(b.akurasi_beli)+' / '+pc(b.akurasi_jual)+'</b></div>'+
    '<div><span class="mut">Pembanding: naik alami</span><b>'+pc(b.naik_alami)+'</b><span class="mut">'+b.jam_diuji+' jam diuji</span></div>'+
    '</div><div class="mut" style="margin-top:6px">Layak dipertimbangkan bila akurasi jelas di atas 55% dengan jumlah sinyal cukup (≥30). Di bawah itu, anggap hanya informasi.</div>';
  $('pt').innerHTML='<div class="grid">'+
    '<div><span class="mut">Transaksi</span><b>'+p.transaksi+'</b></div>'+
    '<div><span class="mut">Win rate</span><b>'+pc(p.win_rate)+'</b></div>'+
    '<div><span class="mut">Hasil total</span><b class="'+(p.hasil_persen>=0?'up':'dn')+'">'+pc(p.hasil_persen)+'</b></div>'+
    '<div><span class="mut">Max drawdown</span><b class="dn">'+pc(p.max_drawdown)+'</b></div>'+
    '<div><span class="mut">Profit factor</span><b>'+(p.profit_factor==null?'-':String(p.profit_factor).replace('.',','))+'</b></div>'+
    '</div><div class="mut" style="margin-top:6px">Biaya '+String(p.biaya_per_sisi).replace('.',',')+'% per beli/jual sudah dihitung. Kurva modal di bawah (100% = modal awal).</div>';
}

function posCalc(){
  var d=last; if(!d)return;
  if(!d.stop_loss){$('pos').textContent='Belum ada sinyal BELI/JUAL — tidak ada posisi yang disarankan.';return;}
  var modal=parseFloat($('modal').value)||0, risk=(parseFloat($('risk').value)||0)/100, jarak=Math.abs(d.harga-d.stop_loss);
  var nilai=Math.min(modal, modal*risk/(jarak/d.harga)), unit=nilai/d.harga, rugi=unit*jarak, untung=unit*Math.abs(d.target_tp-d.harga);
  $('pos').innerHTML='Gunakan <b>'+fmt(nilai)+' '+esc(d.mata_uang)+'</b> ('+fmt(unit)+' '+esc(d.coin)+'). Jika kena SL rugi ±'+fmt(rugi)+'; jika kena TP untung ±'+fmt(untung)+' (sebelum biaya).';
}

function drawChart(){
  var d=last; if(!d)return;
  var s=$('chart'), W=s.clientWidth||600, H=s.clientHeight||330, C=d.grafik.candle, small=W<520;
  var C2=small?C.slice(-48):C, off=C.length-C2.length;
  var pad={l:4,r:small?54:64,t:20,b:22}, lo=Infinity, hi=-Infinity;
  C2.forEach(function(k){lo=Math.min(lo,k.l);hi=Math.max(hi,k.h);});
  if(d.target_tp){lo=Math.min(lo,d.target_tp,d.stop_loss);hi=Math.max(hi,d.target_tp,d.stop_loss);}
  var rg=(hi-lo)||1; lo-=rg*0.08; hi+=rg*0.08;
  var cw=(W-pad.l-pad.r)/C2.length, y=function(v){return pad.t+(hi-v)/(hi-lo)*(H-pad.t-pad.b);}, x=function(i){return pad.l+cw*i+cw/2;};
  var o='';
  for(var g=0;g<=4;g++){var v=lo+(hi-lo)*g/4;o+='<line x1="'+pad.l+'" x2="'+(W-pad.r)+'" y1="'+y(v)+'" y2="'+y(v)+'" stroke="#22304a"/><text x="'+(W-pad.r+4)+'" y="'+(y(v)+4)+'" fill="#8ea0c2" font-size="10">'+fmt(v)+'</text>';}
  C2.forEach(function(k,i){
    var col=k.c>=k.o?'#22c55e':'#ef4444', bw=Math.max(1,cw*0.65);
    o+='<line x1="'+x(i)+'" x2="'+x(i)+'" y1="'+y(k.h)+'" y2="'+y(k.l)+'" stroke="'+col+'"/>';
    o+='<rect x="'+(x(i)-bw/2)+'" y="'+Math.min(y(k.o),y(k.c))+'" width="'+bw+'" height="'+Math.max(1,Math.abs(y(k.o)-y(k.c)))+'" fill="'+col+'"/>';
    var t=new Date(k.t*1000); if(t.getHours()%(small?12:6)===0)o+='<text x="'+x(i)+'" y="'+(H-6)+'" fill="#8ea0c2" font-size="10" text-anchor="middle">'+t.getHours()+':00</text>';
  });
  function line(a,col){return '<polyline fill="none" stroke="'+col+'" stroke-width="1.5" points="'+a.slice(off).map(function(v,i){return x(i)+','+y(v);}).join(' ')+'"/>';}
  o+=line(d.grafik.ema9,'#facc15')+line(d.grafik.ema21,'#60a5fa');
  d.grafik.label.forEach(function(m){
    var i=-1; C2.forEach(function(k,j){if(k.t===m.t)i=j;}); if(i<0)return;
    var k=C2[i], buy=m.side==='BELI', col=buy?'#22c55e':'#ef4444', yb=buy?y(k.l)+4:y(k.h)-4;
    o+='<path d="M'+x(i)+' '+yb+' l-5 '+(buy?8:-8)+' h10z" fill="'+col+'"/><text x="'+x(i)+'" y="'+(buy?yb+20:yb-12)+'" fill="'+col+'" font-size="10" font-weight="700" text-anchor="middle">'+m.side+'</text>';
  });
  function hl(v,col,txt){var yy=y(v);return '<line x1="'+pad.l+'" x2="'+(W-pad.r)+'" y1="'+yy+'" y2="'+yy+'" stroke="'+col+'" stroke-dasharray="4 3"/><rect x="'+(W-pad.r+1)+'" y="'+(yy-9)+'" width="'+(pad.r-2)+'" height="18" rx="3" fill="'+col+'"/><text x="'+(W-pad.r+4)+'" y="'+(yy+4)+'" fill="#06101f" font-size="10" font-weight="700">'+txt+'</text>';}
  if(d.target_tp){o+=hl(d.target_tp,'#22c55e','TP');o+=hl(d.stop_loss,'#ef4444','SL');}
  o+=hl(d.harga,'#e8eefc',fmt(d.harga));
  s.innerHTML=o;
}

function drawEq(){
  var d=last; if(!d)return; var s=$('eq'), W=s.clientWidth||600, H=s.clientHeight||120, a=d.paper_trading.kurva;
  if(a.length<2){s.innerHTML='';return;}
  var lo=Math.min.apply(null,a.concat([100])), hi=Math.max.apply(null,a.concat([100])), r=(hi-lo)||1;
  var x=function(i){return 4+i*(W-8)/(a.length-1);}, y=function(v){return 8+(hi-v)/r*(H-24);};
  var col=a[a.length-1]>=100?'#22c55e':'#ef4444';
  s.innerHTML='<line x1="4" x2="'+(W-4)+'" y1="'+y(100)+'" y2="'+y(100)+'" stroke="#8ea0c2" stroke-dasharray="3 3"/>'+
    '<polyline fill="none" stroke="'+col+'" stroke-width="2" points="'+a.map(function(v,i){return x(i)+','+y(v);}).join(' ')+'"/>'+
    '<text x="6" y="'+(H-4)+'" fill="#8ea0c2" font-size="10">Akhir: '+fmt(a[a.length-1])+'%</text>';
}
var ro1=new ResizeObserver(drawChart); ro1.observe($('chart'));
var ro2=new ResizeObserver(drawEq); ro2.observe($('eq'));

function loadAll(){
  $('all').innerHTML='<tr><td class="mut">Memuat semua koin…</td></tr>';
  fetch('/api/all').then(function(r){return r.json();}).then(function(a){
    $('all').innerHTML='<tr><th>Koin</th><th>Sinyal</th><th>Harga</th><th>Prob naik</th><th>Kekuatan</th><th>Akurasi</th></tr>'+
      a.map(function(d){if(d.error)return '<tr><td>'+esc(d.coin)+'</td><td colspan="5" class="mut">'+esc(d.error)+'</td></tr>';
        return '<tr><td><b>'+esc(d.coin)+'</b></td><td class="'+cls(d.sinyal)+'"><b>'+esc(d.sinyal)+'</b></td><td>'+fmt(d.harga)+' '+esc(d.mata_uang)+'</td><td>'+pc(d.prob_naik)+'</td><td class="'+cls(d.kekuatan)+'">'+esc(d.kekuatan)+'</td><td>'+pc(d.akurasi)+'</td></tr>';}).join('');
  }).catch(function(){$('all').innerHTML='<tr><td class="dn">Gagal memuat</td></tr>';});
}
load(); loadAll();
setInterval(function(){load();loadAll();},5*60*1000);
}
</script></body></html>`.replace('__COINS__', JSON.stringify(COINS));
