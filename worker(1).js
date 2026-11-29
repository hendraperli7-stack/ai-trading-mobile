// Trading AI Saham Amerika - Cloudflare Worker
// Rute:
//   /                      -> dashboard (browser) atau JSON NVDA (kompatibel versi lama)
//   /api/analisis?symbol=  -> analisis satu saham
//   /api/watchlist         -> analisis banyak saham (?symbols=NVDA,AAPL atau env WATCHLIST)
//   /api/backtest?symbol=  -> backtest sederhana 2 tahun
//   /api/backtest-banyak   -> backtest banyak saham sekaligus (?symbols= atau env WATCHLIST)
//   /api/optimasi          -> uji pengaturan + strategi ikut-tren: pilih di data latih 60%, nilai di data uji 40%
//   /api/paper             -> status paper trading (uang virtual, butuh KV PAPER)
//   /api/paper/jalankan?key= , /api/paper/reset?key=  -> mulai/jalankan manual, atau ulang dari nol (butuh ADMIN_KEY)
//   /api/notify?key=       -> kirim ringkasan ke Telegram (butuh ADMIN_KEY)
// Cron (scheduled)         -> kirim ringkasan harian ke Telegram

const DEFAULT_SYMBOLS = ["NVDA", "AAPL", "MSFT", "TSLA", "AMZN"];
const CATATAN = "Analisis indikator otomatis. Bukan nasihat keuangan dan bukan jaminan keuntungan.";
const TP = 0.05; // target profit 5%
const SL = 0.03; // stop loss 3%

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "content-type",
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });

const r2 = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 100) / 100);
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const tgl = (ms) => new Date(ms).toISOString().slice(0, 10);

function validSymbol(s) {
  s = (s || "").toUpperCase().trim();
  return /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s) ? s : null;
}

function getSymbols(env, url) {
  const raw = url.searchParams.get("symbols") || (env && env.WATCHLIST) || DEFAULT_SYMBOLS.join(",");
  const list = raw.split(",").map(validSymbol).filter(Boolean);
  return [...new Set(list)].slice(0, 10);
}

// ---------- Data ----------
async function getCandles(symbol) {
  const path = "/v8/finance/chart/" + encodeURIComponent(symbol) + "?range=2y&interval=1d";
  let lastErr;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const res = await fetch("https://" + host + path, {
        headers: { "User-Agent": "Mozilla/5.0" },
        cf: { cacheTtl: 300, cacheEverything: true },
      });
      if (!res.ok) throw new Error("Sumber data error (" + res.status + ")");
      const j = await res.json();
      const r = j && j.chart && j.chart.result && j.chart.result[0];
      if (!r) throw new Error((j && j.chart && j.chart.error && j.chart.error.description) || "Simbol tidak ditemukan");
      const q = r.indicators.quote[0];
      const candles = [];
      r.timestamp.forEach((t, i) => {
        if (q.close[i] != null && q.high[i] != null && q.low[i] != null && q.open[i] != null) {
          candles.push({ t: t * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] || 0 });
        }
      });
      if (candles.length < 80) throw new Error("Data historis kurang (minimal 80 hari)");
      return { nama: r.meta.longName || r.meta.shortName || symbol, currency: r.meta.currency, candles };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// ---------- Indikator ----------
function sma(a, n) {
  const o = new Array(a.length).fill(null);
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i];
    if (i >= n) s -= a[i - n];
    if (i >= n - 1) o[i] = s / n;
  }
  return o;
}

function ema(a, n) {
  const o = new Array(a.length).fill(null);
  const f = a.findIndex((x) => x != null);
  if (f < 0 || a.length < f + n) return o;
  const k = 2 / (n + 1);
  let s = 0;
  for (let j = f; j < f + n; j++) s += a[j];
  let prev = s / n;
  o[f + n - 1] = prev;
  for (let i = f + n; i < a.length; i++) {
    prev = a[i] * k + prev * (1 - k);
    o[i] = prev;
  }
  return o;
}

function rsi(c, n = 14) {
  const o = new Array(c.length).fill(null);
  if (c.length <= n) return o;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) {
    const d = c[i] - c[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  g /= n; l /= n;
  o[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n;
    l = (l * (n - 1) + Math.max(-d, 0)) / n;
    o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return o;
}

function bollinger(c, n = 20, k = 2) {
  const mid = sma(c, n);
  const up = [], lo = [];
  for (let i = 0; i < c.length; i++) {
    if (mid[i] == null) { up.push(null); lo.push(null); continue; }
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (c[j] - mid[i]) ** 2;
    const sd = Math.sqrt(v / n);
    up.push(mid[i] + k * sd);
    lo.push(mid[i] - k * sd);
  }
  return { mid, up, lo };
}

function buildIndicators(candles) {
  const close = candles.map((x) => x.c);
  const volume = candles.map((x) => x.v);
  const e12 = ema(close, 12), e26 = ema(close, 26);
  const macd = close.map((_, i) => (e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null));
  const signal = ema(macd, 9);
  const hist = macd.map((m, i) => (m != null && signal[i] != null ? m - signal[i] : null));
  const bb = bollinger(close, 20, 2);
  return {
    close, volume,
    ma20: sma(close, 20), ma50: sma(close, 50),
    rsi: rsi(close, 14),
    macd, signal, hist,
    bbUp: bb.up, bbLo: bb.lo,
    volAvg: sma(volume, 20),
  };
}

// ---------- Sinyal ----------
function signalAt(I, i) {
  if (I.ma50[i] == null || I.hist[i] == null || I.rsi[i] == null || I.bbUp[i] == null) {
    return { skor: 0, sinyal: "HOLD", alasan: ["Data belum cukup"], volRatio: 1 };
  }
  const c = I.close[i];
  const alasan = [];
  let skor = 0;

  if (c > I.ma20[i]) { skor++; alasan.push("Harga di atas MA20"); } else { skor--; alasan.push("Harga di bawah MA20"); }
  if (I.ma20[i] > I.ma50[i]) { skor++; alasan.push("MA20 di atas MA50 (tren naik)"); } else { skor--; alasan.push("MA20 di bawah MA50 (tren turun)"); }
  if (I.hist[i] > 0) { skor++; alasan.push("MACD histogram positif"); } else { skor--; alasan.push("MACD histogram negatif"); }

  const r = I.rsi[i];
  if (r < 30) { skor++; alasan.push("RSI oversold (<30), potensi pantulan"); }
  else if (r > 70) { skor--; alasan.push("RSI overbought (>70), rawan koreksi"); }
  else alasan.push("RSI netral (" + r.toFixed(1) + ")");

  if (c < I.bbLo[i]) { skor++; alasan.push("Harga di bawah Bollinger bawah"); }
  else if (c > I.bbUp[i]) { skor--; alasan.push("Harga di atas Bollinger atas"); }

  const vr = I.volAvg[i] ? I.volume[i] / I.volAvg[i] : 1;
  if (vr > 1.5 && i > 0) {
    const arah = Math.sign(c - I.close[i - 1]);
    if (arah !== 0) {
      skor += arah;
      alasan.push("Volume tinggi (" + vr.toFixed(1) + "x rata-rata) menguatkan " + (arah > 0 ? "kenaikan" : "penurunan"));
    }
  }

  const sinyal = skor >= 3 ? "BUY" : skor <= -3 ? "SELL" : "HOLD";
  return { skor, sinyal, alasan, volRatio: vr };
}

function levels(sinyal, price, tp = TP, sl = SL) {
  if (sinyal === "BUY") {
    return { arah: "LONG (beli)", target_profit: r2(price * (1 + tp)), stop_loss: r2(price * (1 - sl)) };
  }
  if (sinyal === "SELL") {
    // Untuk sinyal jual/short: target di bawah harga, stop-loss di atas harga
    return { arah: "SHORT / hindari beli", target_profit: r2(price * (1 - tp)), stop_loss: r2(price * (1 + sl)) };
  }
  return { arah: "TUNGGU", target_profit: null, stop_loss: null };
}

// Label aksi untuk pengguna: kapan beli dan kapan jual
function aksiInfo(sinyal, price, lv) {
  if (sinyal === "BUY") {
    return {
      aksi: "BELI",
      aksi_detail:
        "Sinyal beli. Masuk sekitar $" + r2(price) + ". JUAL ambil untung di $" + lv.target_profit +
        ", JUAL batasi rugi di $" + lv.stop_loss + ", atau jual lebih awal bila sinyal berubah ke JUAL atau sudah 20 hari.",
    };
  }
  if (sinyal === "SELL") {
    return {
      aksi: "JUAL",
      aksi_detail: "Sinyal jual. Jika sedang memegang saham ini, pertimbangkan jual atau keluar. Jangan beli baru.",
    };
  }
  return {
    aksi: "TAHAN",
    aksi_detail: "Belum ada sinyal jelas. Belum punya: tunggu. Sudah punya: tahan sambil pantau stop-loss.",
  };
}

// ---------- Analisis ----------
async function analyze(symbol) {
  const { nama, currency, candles } = await getCandles(symbol);
  const I = buildIndicators(candles);
  const i = candles.length - 1;
  const s = signalAt(I, i);
  const price = candles[i].c;
  const lv = levels(s.sinyal, price);
  const ai = aksiInfo(s.sinyal, price, lv);
  return {
    nama,
    saham: symbol,
    mata_uang: currency,
    harga: r2(price),
    perubahan_hari_persen: r2((price / candles[i - 1].c - 1) * 100),
    MA20: r2(I.ma20[i]),
    MA50: r2(I.ma50[i]),
    RSI14: r2(I.rsi[i]),
    macd: { macd: r2(I.macd[i]), signal: r2(I.signal[i]), histogram: r2(I.hist[i]) },
    bollinger: { atas: r2(I.bbUp[i]), bawah: r2(I.bbLo[i]) },
    rasio_volume: r2(s.volRatio),
    skor: s.skor,
    sinyal: s.sinyal,
    alasan: s.alasan,
    aksi: ai.aksi,
    aksi_detail: ai.aksi_detail,
    arah: lv.arah,
    target_profit_5_persen: lv.target_profit,
    stop_loss_3_persen: lv.stop_loss,
    target_profit: lv.target_profit,
    stop_loss: lv.stop_loss,
    tanggal_data: tgl(candles[i].t),
    waktu: new Date().toISOString(),
    catatan: CATATAN,
  };
}

// ---------- Data grafik (harga + MA + penanda BELI/JUAL) ----------
async function grafik(symbol, hari = 120) {
  const { nama, candles } = await getCandles(symbol);
  const I = buildIndicators(candles);
  const n = candles.length;
  const mulai = Math.max(1, n - hari);
  let prev = signalAt(I, mulai - 1).sinyal;
  const titik = [], penanda = [];
  for (let i = mulai; i < n; i++) {
    const s = signalAt(I, i).sinyal;
    const idx = titik.length;
    titik.push({
      t: tgl(candles[i].t),
      c: r2(candles[i].c),
      ma20: I.ma20[i] == null ? null : r2(I.ma20[i]),
      ma50: I.ma50[i] == null ? null : r2(I.ma50[i]),
    });
    if (s !== prev && (s === "BUY" || s === "SELL")) {
      penanda.push({ i: idx, aksi: s === "BUY" ? "BELI" : "JUAL", harga: r2(candles[i].c), t: tgl(candles[i].t) });
    }
    prev = s;
  }
  const akhir = signalAt(I, n - 1).sinyal;
  const lv = levels(akhir, candles[n - 1].c);
  return {
    saham: symbol,
    nama,
    hari: titik.length,
    titik,
    penanda,
    target_profit: akhir === "BUY" ? lv.target_profit : null,
    stop_loss: akhir === "BUY" ? lv.stop_loss : null,
    catatan: "Penanda BELI/JUAL muncul saat sinyal berubah. Berdasarkan penutupan harian. " + CATATAN,
  };
}

// ---------- Akurasi sinyal 1 bulan (terukur dari data lalu, bukan janji) ----------
const HORIZON = 21; // ±1 bulan bursa
function hitungAkurasi(candles, I, h = HORIZON) {
  const n = candles.length;
  const ev = { BUY: [], SELL: [] };
  let prev = "HOLD", naik = 0, total = 0;
  for (let i = 60; i < n - h; i++) {
    const ret = candles[i + h].c / candles[i].c - 1;
    total++;
    if (ret > 0) naik++;
    const s = signalAt(I, i).sinyal;
    if (s !== prev && (s === "BUY" || s === "SELL")) ev[s].push(ret);
    prev = s;
  }
  const rata = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const ringkas = (a, benarJikaNaik) => {
    const benar = a.filter((x) => (benarJikaNaik ? x > 0 : x < 0)).length;
    return {
      jumlah_sinyal: a.length,
      benar,
      akurasi_persen: a.length ? r2((benar / a.length) * 100) : null,
      rata2_hasil_1_bulan_persen: a.length ? r2(rata(a) * 100) : null,
    };
  };
  return {
    beli: ringkas(ev.BUY, true),
    jual: ringkas(ev.SELL, false),
    harga_naik_semua_hari_persen: total ? r2((naik / total) * 100) : null,
    hari_diuji: total,
  };
}
async function akurasi(symbol) {
  const { nama, candles } = await getCandles(symbol);
  const I = buildIndicators(candles);
  const a = hitungAkurasi(candles, I);
  const kecil = a.beli.jumlah_sinyal < 10 || a.jual.jumlah_sinyal < 10;
  return {
    saham: symbol,
    nama,
    horizon_hari_bursa: HORIZON,
    ...a,
    peringatan_sampel: kecil
      ? "Jumlah sinyal masih sedikit (<10), angka akurasi belum bisa dipercaya."
      : null,
    cara_membaca:
      "BELI dianggap benar jika harga " + HORIZON + " hari bursa kemudian lebih tinggi; JUAL benar jika lebih rendah. " +
      "Bandingkan dengan 'harga naik semua hari': akurasi BELI baru berarti jika jauh di atas angka itu. Hanya sinyal yang BARU berubah dihitung.",
    catatan: "Hasil masa lalu tidak menjamin masa depan. " + CATATAN,
  };
}

// ---------- Backtest (long-only) ----------
function backtest(candles, I) {
  const start = 60;
  const trades = [];
  let pos = null;
  let equity = 1, peak = 1, maxDD = 0;

  for (let i = start; i < candles.length; i++) {
    const bar = candles[i];
    if (pos) {
      let exit = null, why = null;
      if (bar.l <= pos.sl) { exit = pos.sl; why = "stop-loss"; }
      else if (bar.h >= pos.tp) { exit = pos.tp; why = "target profit"; }
      else {
        const s = signalAt(I, i);
        if (s.sinyal === "SELL") { exit = bar.c; why = "sinyal SELL"; }
        else if (i - pos.i >= 20) { exit = bar.c; why = "batas 20 hari"; }
      }
      if (exit != null) {
        const ret = exit / pos.entry - 1;
        trades.push({ masuk: tgl(pos.t), keluar: tgl(bar.t), hasil_persen: r2(ret * 100), alasan_keluar: why });
        equity *= 1 + ret;
        pos = null;
      }
    } else if (i < candles.length - 1) {
      const s = signalAt(I, i);
      if (s.sinyal === "BUY") {
        pos = { entry: bar.c, i, t: bar.t, tp: bar.c * (1 + TP), sl: bar.c * (1 - SL) };
      }
    }
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, 1 - equity / peak);
  }

  const wins = trades.filter((t) => t.hasil_persen > 0).length;
  const bh = candles[candles.length - 1].c / candles[start].c - 1;
  return {
    periode: tgl(candles[start].t) + " s.d. " + tgl(candles[candles.length - 1].t),
    jumlah_transaksi: trades.length,
    win_rate_persen: trades.length ? r2((wins / trades.length) * 100) : 0,
    total_return_persen: r2((equity - 1) * 100),
    buy_and_hold_persen: r2(bh * 100),
    max_drawdown_persen: r2(maxDD * 100),
    transaksi_terakhir: trades.slice(-10),
    catatan:
      "Backtest sederhana: masuk di harga penutupan saat BUY, keluar di target +5%, stop-loss -3%, sinyal SELL, atau maks 20 hari. " +
      "Tanpa biaya transaksi/slippage. Hasil masa lalu tidak menjamin hasil masa depan.",
  };
}

async function runBacktest(symbol) {
  const { candles } = await getCandles(symbol);
  const I = buildIndicators(candles);
  return { saham: symbol, ...backtest(candles, I) };
}

async function runBacktestBanyak(symbols) {
  const settled = await Promise.allSettled(
    symbols.map(async (s) => {
      const { candles } = await getCandles(s);
      const b = backtest(candles, buildIndicators(candles));
      return {
        saham: s,
        jumlah_transaksi: b.jumlah_transaksi,
        win_rate_persen: b.win_rate_persen,
        total_return_persen: b.total_return_persen,
        buy_and_hold_persen: b.buy_and_hold_persen,
        max_drawdown_persen: b.max_drawdown_persen,
      };
    })
  );
  const hasil = settled.map((h, i) => (h.status === "fulfilled" ? h.value : { saham: symbols[i], error: h.reason.message }));
  const ok = hasil.filter((r) => !r.error);
  const avg = (f) => (ok.length ? r2(ok.reduce((s, r) => s + f(r), 0) / ok.length) : null);
  return {
    hasil,
    ringkasan: {
      jumlah_saham: ok.length,
      rata2_return: avg((r) => r.total_return_persen),
      rata2_buy_and_hold: avg((r) => r.buy_and_hold_persen),
      mengalahkan_buy_and_hold: ok.filter((r) => r.total_return_persen > r.buy_and_hold_persen).length,
    },
    catatan:
      "Long-only, target +5%, stop-loss -3%, maks 20 hari, tanpa biaya transaksi/slippage. " +
      "Hasil masa lalu tidak menjamin hasil masa depan. " + CATATAN,
  };
}

// ---------- Uji pengaturan: data latih (60%) vs data uji (40%) ----------
const GRID = { tp: [0.05, 0.1, 0.15], sl: [0.03, 0.05, 0.08], hold: [20, 60, 120], thr: [2, 3, 4] };
const BASE = { tp: 0.05, sl: 0.03, hold: 20, thr: 3 };
const label = (p) => "TP" + Math.round(p.tp * 100) + "/SL" + Math.round(p.sl * 100) + "/" + p.hold + "h/skor" + p.thr;

function skorSeries(I, n) {
  const s = new Array(n).fill(0);
  for (let i = 0; i < n; i++) s[i] = signalAt(I, i).skor;
  return s;
}

// Backtest cepat memakai skor yang sudah dihitung. thr = ambang skor untuk masuk (BUY) dan keluar (SELL).
function fastBacktest(candles, skor, p, from, to) {
  let pos = null, equity = 1, peak = 1, maxDD = 0, n = 0;
  for (let i = from; i < to; i++) {
    const b = candles[i];
    if (pos) {
      let exit = null;
      if (b.l <= pos.sl) exit = pos.sl;
      else if (b.h >= pos.tp) exit = pos.tp;
      else if (skor[i] <= -p.thr || i - pos.i >= p.hold) exit = b.c;
      if (exit != null) { equity *= exit / pos.e; n++; pos = null; }
    } else if (skor[i] >= p.thr && i < to - 1) {
      pos = { e: b.c, i, tp: b.c * (1 + p.tp), sl: b.c * (1 - p.sl) };
    }
    if (equity > peak) peak = equity;
    const dd = 1 - equity / peak;
    if (dd > maxDD) maxDD = dd;
  }
  return { n, ret: (equity - 1) * 100, dd: maxDD * 100 };
}

// ---------- Strategi ikut tren ----------
// Masuk saat harga > MA50 dan MA20 > MA50. Keluar saat aturan keluar terpenuhi atau kena stop keras.
// Posisi terbuka di akhir periode dinilai dengan harga penutupan terakhir. Drawdown dihitung harian.
function trendBacktest(candles, I, rule, from, to) {
  let pos = null, equity = 1, peak = 1, maxDD = 0, n = 0, hari = 0;
  for (let i = from; i < to; i++) {
    const b = candles[i];
    if (pos) {
      hari++;
      let exit = null;
      if (rule.stop && b.l <= pos.e * (1 - rule.stop)) exit = pos.e * (1 - rule.stop);
      else if (rule.exit === "ma50" ? b.c < I.ma50[i] : rule.exit === "ma20" ? b.c < I.ma20[i] : I.ma20[i] < I.ma50[i]) exit = b.c;
      if (exit != null) { equity *= exit / pos.e; n++; pos = null; }
    } else if (I.ma50[i] != null && b.c > I.ma50[i] && I.ma20[i] > I.ma50[i] && i < to - 1) {
      pos = { e: b.c };
    }
    const nilai = pos ? equity * (b.c / pos.e) : equity;
    if (nilai > peak) peak = nilai;
    const dd = 1 - nilai / peak;
    if (dd > maxDD) maxDD = dd;
  }
  const last = candles[to - 1].c;
  const akhir = pos ? equity * (last / pos.e) : equity;
  return { n, ret: (akhir - 1) * 100, dd: maxDD * 100, pemaparan: (hari / (to - from)) * 100 };
}

function buyHoldStat(candles, from, to) {
  let peak = candles[from].c, maxDD = 0;
  for (let i = from; i < to; i++) {
    const c = candles[i].c;
    if (c > peak) peak = c;
    const dd = 1 - c / peak;
    if (dd > maxDD) maxDD = dd;
  }
  return { ret: (candles[to - 1].c / candles[from].c - 1) * 100, dd: maxDD * 100 };
}

const ATURAN_TREN = [];
for (const exit of ["ma50", "ma20", "cross"]) for (const stop of [0, 0.08, 0.12]) ATURAN_TREN.push({ exit, stop });
const labelTren = (r) =>
  "Keluar " + (r.exit === "ma50" ? "harga<MA50" : r.exit === "ma20" ? "harga<MA20" : "MA20<MA50") +
  (r.stop ? " + stop " + Math.round(r.stop * 100) + "%" : " tanpa stop");

function evaluasiTren(data, start, splitFn) {
  const rentang = (d, bagian) => {
    const sp = splitFn(d);
    return bagian === "latih" ? [start, sp] : [sp, d.candles.length];
  };
  const agg = (rule, bagian) => {
    let ret = 0, dd = 0, n = 0, pm = 0;
    for (const d of data) {
      const [a, b] = rentang(d, bagian);
      const r = trendBacktest(d.candles, d.I, rule, a, b);
      ret += r.ret; dd += r.dd; n += r.n; pm += r.pemaparan;
    }
    const k = data.length;
    return { return_rata2_persen: r2(ret / k), drawdown_rata2_persen: r2(dd / k), jumlah_transaksi: n, pemaparan_persen: r2(pm / k) };
  };
  const bhAgg = (bagian) => {
    let ret = 0, dd = 0;
    for (const d of data) {
      const [a, b] = rentang(d, bagian);
      const s = buyHoldStat(d.candles, a, b);
      ret += s.ret; dd += s.dd;
    }
    return { return_rata2_persen: r2(ret / data.length), drawdown_rata2_persen: r2(dd / data.length) };
  };

  const buy_and_hold = { latih: bhAgg("latih"), uji: bhAgg("uji") };
  const hasil = ATURAN_TREN.map((rule) => ({ pengaturan: labelTren(rule), latih: agg(rule, "latih"), uji: agg(rule, "uji") }))
    .sort((a, b) => b.latih.return_rata2_persen - a.latih.return_rata2_persen);

  const best = hasil[0];
  const bu = buy_and_hold.uji;
  let kesimpulan =
    "Aturan ikut-tren terbaik di data latih (" + best.pengaturan + ") menghasilkan " + best.uji.return_rata2_persen +
    "% di data uji (buy and hold " + bu.return_rata2_persen + "%) dengan drawdown " + best.uji.drawdown_rata2_persen +
    "% (buy and hold " + bu.drawdown_rata2_persen + "%). ";
  if (best.uji.return_rata2_persen >= bu.return_rata2_persen) {
    kesimpulan += "Mengalahkan buy and hold di data uji, tetapi hanya dari " + data.length + " saham pada satu periode pasar; ujilah di periode lain sebelum mempercayainya.";
  } else if (best.uji.drawdown_rata2_persen < bu.drawdown_rata2_persen) {
    kesimpulan += "Return lebih rendah tetapi drawdown lebih kecil: lebih cocok sebagai pengurang risiko, bukan penambah keuntungan.";
  } else {
    kesimpulan += "Return lebih rendah dan drawdown tidak lebih baik: belum ada manfaat dibanding menahan saham.";
  }
  return {
    buy_and_hold,
    hasil,
    kesimpulan,
    catatan:
      "Masuk saat harga di atas MA50 dan MA20 di atas MA50. Posisi terbuka di akhir periode dinilai dengan harga penutupan terakhir. " +
      "Drawdown dihitung harian. Tanpa biaya transaksi dan pajak.",
  };
}

async function runOptimasi(symbols) {
  const settled = await Promise.allSettled(
    symbols.map(async (s) => {
      const { candles } = await getCandles(s);
      const I = buildIndicators(candles);
      return { s, candles, I, skor: skorSeries(I, candles.length) };
    })
  );
  const data = settled.filter((h) => h.status === "fulfilled").map((h) => h.value);
  const gagal = settled
    .map((h, i) => (h.status === "fulfilled" ? null : { saham: symbols[i], error: h.reason.message }))
    .filter(Boolean);
  if (!data.length) throw new Error("Data saham tidak bisa diambil: " + (gagal[0] ? gagal[0].error : "kosong"));

  const start = 60;
  const split = (d) => start + Math.floor((d.candles.length - start) * 0.6);

  const evaluasi = (p, bagian) => {
    let ret = 0, dd = 0, n = 0;
    for (const d of data) {
      const sp = split(d);
      const [from, to] = bagian === "latih" ? [start, sp] : [sp, d.candles.length];
      const r = fastBacktest(d.candles, d.skor, p, from, to);
      ret += r.ret; dd += r.dd; n += r.n;
    }
    return { return_rata2_persen: r2(ret / data.length), drawdown_rata2_persen: r2(dd / data.length), jumlah_transaksi: n };
  };

  const buyHold = (bagian) => {
    let t = 0;
    for (const d of data) {
      const sp = split(d);
      const [a, b] = bagian === "latih" ? [start, sp] : [sp, d.candles.length];
      t += (d.candles[b - 1].c / d.candles[a].c - 1) * 100;
    }
    return r2(t / data.length);
  };

  const semua = [];
  for (const tp of GRID.tp) for (const sl of GRID.sl) for (const hold of GRID.hold) for (const thr of GRID.thr) {
    const p = { tp, sl, hold, thr };
    semua.push({ pengaturan: label(p), latih: evaluasi(p, "latih"), uji: evaluasi(p, "uji") });
  }

  const bhLatih = buyHold("latih");
  const bhUji = buyHold("uji");
  // Pemilihan hanya memakai data latih, dan hanya kombinasi dengan transaksi cukup (>= 15)
  const top = semua
    .filter((x) => x.latih.jumlah_transaksi >= 15)
    .sort((a, b) => b.latih.return_rata2_persen - a.latih.return_rata2_persen)
    .slice(0, 5);
  const baseline = { pengaturan: label(BASE), latih: evaluasi(BASE, "latih"), uji: evaluasi(BASE, "uji") };

  const d0 = data[0];
  const tglSplit = tgl(d0.candles[split(d0)].t);
  const best = top[0];
  let kesimpulan;
  if (!best) {
    kesimpulan = "Transaksi terlalu sedikit untuk menyimpulkan apa pun.";
  } else if (best.uji.return_rata2_persen < bhUji) {
    kesimpulan =
      "Pengaturan terbaik di data latih (" + best.pengaturan + ") menghasilkan " + best.uji.return_rata2_persen +
      "% di data uji, di bawah buy and hold (" + bhUji + "%). Belum ada bukti strategi ini lebih baik daripada sekadar menahan saham.";
  } else {
    kesimpulan =
      "Pengaturan terbaik di data latih (" + best.pengaturan + ") menghasilkan " + best.uji.return_rata2_persen +
      "% di data uji, di atas buy and hold (" + bhUji + "%). Namun ini hanya " + data.length +
      " saham pada satu periode pasar, jadi uji di periode lain sebelum mempercayainya.";
  }

  return {
    periode: {
      jumlah_saham: data.length,
      latih: tgl(d0.candles[start].t) + " s.d. " + tglSplit,
      uji: tglSplit + " s.d. " + tgl(d0.candles[d0.candles.length - 1].t),
    },
    buy_and_hold: { latih: bhLatih, uji: bhUji },
    baseline,
    terbaik_latih: top,
    ringkasan: {
      jumlah_kombinasi: semua.length,
      kombinasi_mengalahkan_buy_and_hold_di_uji: semua.filter((x) => x.uji.return_rata2_persen > bhUji).length,
      rata2_return_uji_semua_kombinasi: r2(semua.reduce((s, x) => s + x.uji.return_rata2_persen, 0) / semua.length),
    },
    kesimpulan,
    strategi_tren: evaluasiTren(data, start, split),
    gagal,
    catatan:
      "Pengaturan dipilih hanya dari data latih (60% awal), lalu dinilai di data uji (40% akhir) yang tidak dipakai memilih. " +
      "Long-only, tanpa biaya transaksi/slippage. Hasil masa lalu tidak menjamin hasil masa depan. " + CATATAN,
  };
}

// ---------- Telegram ----------
// Mengembalikan true bila terkirim; bila gagal, mengembalikan teks alasan (tanpa token)
async function kirimTelegram(env, text) {
  if (!env.TELEGRAM_TOKEN) return "TELEGRAM_TOKEN belum terbaca oleh Worker";
  if (!env.TELEGRAM_CHAT_ID) return "TELEGRAM_CHAT_ID belum terbaca oleh Worker";
  try {
    const token = String(env.TELEGRAM_TOKEN).trim();
    const chat = String(env.TELEGRAM_CHAT_ID).trim();
    if (!/^\d{6,12}:[A-Za-z0-9_-]{30,50}$/.test(token)) {
      const i = token.indexOf(":");
      return (
        "Format TELEGRAM_TOKEN tidak valid (panjang " + token.length + ", titik dua: " + (i >= 0 ? "ada" : "tidak ada") +
        ", digit sebelum titik dua: " + (i >= 0 ? i : token.length) +
        "). Token yang benar sekitar 45-46 karakter: 9-10 digit, titik dua, lalu 35 huruf/angka."
      );
    }
    if (!/^(-?\d+|@\w+)$/.test(chat)) {
      return "Format TELEGRAM_CHAT_ID tidak valid (panjang " + chat.length + "). Isi hanya angka Id dari @userinfobot.";
    }
    const r = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: "HTML" }),
    });
    if (r.ok) return true;
    let d = "";
    try { d = (await r.json()).description || ""; } catch (e) { d = ""; }
    return "Telegram menolak (" + r.status + "): " + (d || "tanpa keterangan");
  } catch (e) {
    return "Gagal menghubungi Telegram: " + (e && e.message ? e.message : "tidak diketahui");
  }
}

async function ringkasan(symbols) {
  const hasil = await Promise.allSettled(symbols.map(analyze));
  const baris = hasil.map((h, i) => {
    if (h.status !== "fulfilled") return "⚪ " + symbols[i] + ": gagal (" + esc(h.reason.message) + ")";
    const a = h.value;
    const ic = a.sinyal === "BUY" ? "🟢" : a.sinyal === "SELL" ? "🔴" : "🟡";
    let t = ic + " <b>" + a.saham + "</b> $" + a.harga + " (" + a.perubahan_hari_persen + "%) - " + a.aksi;
    if (a.target_profit != null) t += "\n   TP " + a.target_profit + " | SL " + a.stop_loss;
    return t;
  });
  return "📊 <b>Ringkasan Trading AI</b>\n" + baris.join("\n") + "\n\n<i>Bukan nasihat keuangan.</i>";
}

// ---------- Paper trading (uang virtual, disimpan di KV "PAPER") ----------
// Dua strategi dijalankan paralel dengan modal virtual yang sama dan dibandingkan dengan buy and hold (bobot sama).
// Hanya bar harian yang sudah selesai dipakai, dan hanya bar setelah titik mulai (tanpa melihat masa lalu).
const PAPER_STRATEGI = {
  skor: "Sinyal skor (TP5/SL3/maks 20 hari)",
  tren: "Ikut tren (keluar MA20<MA50, stop 12%)",
};

function paperBarSelesai(barTgl, now) {
  const hariIni = now.toISOString().slice(0, 10);
  return barTgl < hariIni || (barTgl === hariIni && now.getUTCHours() >= 21);
}

function paperLangkah(kode, st, sym, bar, skor, I, i, biaya) {
  const S = st.strategi[kode];
  const pos = S.pos[sym];
  if (pos) {
    pos.hari++;
    let exit = null, alasan = null;
    if (kode === "skor") {
      if (bar.l <= pos.sl) { exit = pos.sl; alasan = "stop-loss"; }
      else if (bar.h >= pos.tp) { exit = pos.tp; alasan = "target profit"; }
      else if (skor <= -3) { exit = bar.c; alasan = "sinyal SELL"; }
      else if (pos.hari >= 20) { exit = bar.c; alasan = "batas 20 hari"; }
    } else {
      if (bar.l <= pos.sl) { exit = pos.sl; alasan = "stop 12%"; }
      else if (I.ma20[i] < I.ma50[i]) { exit = bar.c; alasan = "MA20 di bawah MA50"; }
    }
    if (exit != null) {
      S.kas[sym] = pos.unit * exit * (1 - biaya);
      const hasil = (S.kas[sym] / pos.modal - 1) * 100;
      S.n++;
      if (hasil > 0) S.menang++;
      S.transaksi.push({ saham: sym, masuk: pos.tgl, keluar: tgl(bar.t), harga_masuk: r2(pos.e), harga_keluar: r2(exit), hasil_persen: r2(hasil), alasan });
      if (S.transaksi.length > 100) S.transaksi.shift();
      S.pos[sym] = null;
    }
    return;
  }
  const masuk = kode === "skor" ? skor >= 3 : I.ma50[i] != null && bar.c > I.ma50[i] && I.ma20[i] > I.ma50[i];
  if (masuk && S.kas[sym] > 0) {
    const modal = S.kas[sym];
    S.pos[sym] = {
      e: bar.c,
      unit: (modal * (1 - biaya)) / bar.c,
      modal,
      tgl: tgl(bar.t),
      hari: 0,
      tp: bar.c * (1 + TP),
      sl: bar.c * (kode === "skor" ? 1 - SL : 0.88),
    };
    S.kas[sym] = 0;
  }
}

function paperNilai(st) {
  const out = {};
  for (const k of Object.keys(st.strategi)) {
    const S = st.strategi[k];
    let v = 0;
    for (const s of st.simbol) {
      const p = S.pos[s];
      v += p ? p.unit * st.harga[s] : S.kas[s];
    }
    out[k] = r2(v);
  }
  let bh = 0;
  for (const s of st.simbol) bh += st.slot * (1 - st.biaya) * (st.harga[s] / st.bh[s]);
  out.bh = r2(bh);
  return out;
}

function maksDrawdown(seri) {
  let puncak = -Infinity, m = 0;
  for (const v of seri) {
    if (v > puncak) puncak = v;
    const d = 1 - v / puncak;
    if (d > m) m = d;
  }
  return m * 100;
}

function paperStatus(st) {
  const nilai = paperNilai(st);
  const baris = [...Object.keys(st.strategi), "bh"].map((k) => ({
    kode: k,
    nama: k === "bh" ? "Buy and hold (bobot sama)" : st.strategi[k].nama,
    nilai: nilai[k],
    return_persen: r2((nilai[k] / st.modal - 1) * 100),
    drawdown_persen: r2(maksDrawdown([st.modal, ...st.riwayat.map((x) => x[k])])),
    jumlah_transaksi: k === "bh" ? 0 : st.strategi[k].n,
    win_rate_persen: k === "bh" || !st.strategi[k].n ? null : r2((st.strategi[k].menang / st.strategi[k].n) * 100),
  }));
  const posisi = [], transaksi = [];
  for (const k of Object.keys(st.strategi)) {
    const S = st.strategi[k];
    for (const s of st.simbol) {
      const p = S.pos[s];
      if (p) posisi.push({ strategi: k, saham: s, masuk: p.tgl, harga_masuk: r2(p.e), harga_kini: r2(st.harga[s]), untung_persen: r2((st.harga[s] / p.e - 1) * 100), hari: p.hari });
    }
    for (const t of S.transaksi) transaksi.push({ strategi: k, ...t });
  }
  transaksi.sort((a, b) => (a.keluar < b.keluar ? 1 : a.keluar > b.keluar ? -1 : 0));
  const hari = st.riwayat.length;
  return {
    mulai: st.mulai,
    modal: st.modal,
    biaya_persen: r2(st.biaya * 100),
    data_sampai: st.simbol.map((s) => st.lastDate[s]).sort().pop(),
    jumlah_hari_data: hari,
    saham: st.simbol,
    strategi: baris,
    posisi,
    transaksi_terakhir: transaksi.slice(0, 15),
    catatan:
      (hari < 60 ? "Data baru " + hari + " hari: terlalu sedikit untuk menyimpulkan apa pun, tunggu minimal 3 bulan. " : "") +
      "Uang virtual, biaya " + r2(st.biaya * 100) + "% per transaksi, tanpa slippage dan pajak. Hasil masa lalu tidak menjamin hasil masa depan. " + CATATAN,
  };
}

async function paperJalankan(env, symbols, now = new Date()) {
  if (!env || !env.PAPER) throw new Error("KV namespace PAPER belum dipasang (lihat README)");
  let st = await env.PAPER.get("state", "json");
  const baru = !st;
  const target = baru ? symbols : st.simbol;
  const settled = await Promise.allSettled(
    target.map(async (s) => {
      const { candles } = await getCandles(s);
      const I = buildIndicators(candles);
      return { s, candles, I, skor: skorSeries(I, candles.length) };
    })
  );
  const data = {};
  const gagal = [];
  settled.forEach((h, i) => {
    if (h.status === "fulfilled") data[h.value.s] = h.value;
    else gagal.push({ saham: target[i], error: h.reason.message });
  });

  if (baru) {
    const ok = Object.keys(data);
    if (!ok.length) throw new Error("Data saham tidak bisa diambil");
    const modal = Number(env.PAPER_MODAL) > 0 ? Number(env.PAPER_MODAL) : 10000;
    const bi = env.PAPER_BIAYA != null && env.PAPER_BIAYA !== "" ? Number(env.PAPER_BIAYA) : 0.001;
    const biaya = bi >= 0 && bi < 0.05 ? bi : 0.001;
    st = { versi: 1, mulai: now.toISOString().slice(0, 10), modal, biaya, slot: modal / ok.length, simbol: ok, lastDate: {}, bh: {}, harga: {}, strategi: {}, riwayat: [] };
    for (const k of Object.keys(PAPER_STRATEGI)) st.strategi[k] = { nama: PAPER_STRATEGI[k], kas: {}, pos: {}, n: 0, menang: 0, transaksi: [] };
    for (const s of ok) {
      const d = data[s];
      let idx = d.candles.length - 1;
      while (idx > 0 && !paperBarSelesai(tgl(d.candles[idx].t), now)) idx--;
      st.lastDate[s] = tgl(d.candles[idx].t);
      st.bh[s] = d.candles[idx].c;
      st.harga[s] = d.candles[idx].c;
      for (const k of Object.keys(st.strategi)) {
        st.strategi[k].kas[s] = st.slot;
        st.strategi[k].pos[s] = null;
      }
    }
  } else {
    for (const s of st.simbol) {
      const d = data[s];
      if (!d) continue;
      for (let i = 0; i < d.candles.length; i++) {
        const bar = d.candles[i];
        const t = tgl(bar.t);
        if (t <= st.lastDate[s] || !paperBarSelesai(t, now)) continue;
        for (const k of Object.keys(st.strategi)) paperLangkah(k, st, s, bar, d.skor[i], d.I, i, st.biaya);
        st.lastDate[s] = t;
        st.harga[s] = bar.c;
      }
    }
  }

  const titik = { tgl: st.simbol.map((s) => st.lastDate[s]).sort().pop(), ...paperNilai(st) };
  const akhir = st.riwayat[st.riwayat.length - 1];
  if (akhir && akhir.tgl === titik.tgl) st.riwayat[st.riwayat.length - 1] = titik;
  else st.riwayat.push(titik);
  if (st.riwayat.length > 500) st.riwayat.shift();

  await env.PAPER.put("state", JSON.stringify(st));
  return { baru, gagal, status: paperStatus(st) };
}

function paperTeks(s) {
  return (
    "\n\n🧪 <b>Paper trading</b> (" + s.mulai + " s.d. " + s.data_sampai + ")\n" +
    s.strategi.map((x) => esc(x.nama) + ": " + x.return_persen + "%").join("\n")
  );
}

// Peringatan saat sinyal berubah (disimpan di KV, terpisah dari state paper trading)
const NAMA_AKSI = { BUY: "BELI", SELL: "JUAL", HOLD: "TAHAN" };
async function sinyalBerubah(env, symbols) {
  if (!env.PAPER) return "";
  const hasil = await Promise.allSettled(symbols.map(analyze));
  const baru = {}, info = {};
  hasil.forEach((h) => {
    if (h.status === "fulfilled") {
      baru[h.value.saham] = h.value.sinyal;
      info[h.value.saham] = h.value;
    }
  });
  const lama = await env.PAPER.get("sinyal_terakhir", "json");
  await env.PAPER.put("sinyal_terakhir", JSON.stringify(baru));
  if (!lama) return "";
  const baris = [];
  for (const s of Object.keys(baru)) {
    if (lama[s] && lama[s] !== baru[s]) {
      const a = info[s];
      let t = "• <b>" + s + "</b>: " + NAMA_AKSI[lama[s]] + " → <b>" + NAMA_AKSI[baru[s]] + "</b> ($" + a.harga + ")";
      if (baru[s] === "BUY") t += "\n   JUAL untung $" + a.target_profit + " | JUAL rugi $" + a.stop_loss;
      baris.push(t);
    }
  }
  return baris.length ? "🔔 <b>Sinyal berubah</b>\n" + baris.join("\n") + "\n\n" : "";
}

// ---------- Dashboard ----------
const HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trading AI Saham AS</title>
<style>
:root{--bg:#0f1419;--card:#18202a;--tx:#e6edf3;--mut:#8b98a5;--buy:#22c55e;--sell:#ef4444;--hold:#eab308;--bd:#263241}
*{box-sizing:border-box}
body{margin:0 auto;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--tx);padding:16px;max-width:900px}
h1{font-size:20px;margin:0 0 4px}
.mut{color:var(--mut);font-size:13px}
form{display:flex;gap:8px;margin:14px 0}
input{flex:1;padding:10px;border-radius:8px;border:1px solid var(--bd);background:var(--card);color:var(--tx);text-transform:uppercase}
button{padding:10px 14px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-weight:600}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:12px;cursor:pointer}
.sym{font-weight:700}.px{font-size:18px}
.b{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:700;color:#000}
.buy{background:var(--buy)}.sell{background:var(--sell)}.hold{background:var(--hold)}
.panel{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:14px;margin-top:14px}
.panel h2{font-size:17px;margin:0 0 8px}
.kv{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;margin:10px 0}
.kv div{background:var(--bg);border-radius:8px;padding:8px}
.kv small{display:block;color:var(--mut)}
ul{padding-left:18px;margin:6px 0}
.err{color:var(--sell)}
.sc{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px;margin:8px 0}
th,td{padding:6px 8px;border-bottom:1px solid var(--bd);text-align:right;white-space:nowrap}
th:first-child,td:first-child{text-align:left}
th{color:var(--mut);font-weight:600}
.sec{background:#334155}
.papan{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:12px;margin:12px 0}
.papan h2{font-size:15px;margin:0 0 8px}
.pr{margin:6px 0}.pr .b{min-width:60px;text-align:center;margin-right:8px}
.aksi{display:inline-block;margin:10px 0 4px;padding:6px 14px;border-radius:8px;font-weight:800;font-size:18px;color:#000}
</style></head><body>
<h1>Trading AI Saham Amerika</h1>
<div class="mut">Analisis indikator otomatis. Bukan nasihat keuangan dan bukan jaminan keuntungan.</div>
<form id="f"><input id="q" placeholder="Kode saham, mis. NVDA" maxlength="10"><button>Analisis</button></form>
<div id="papan" class="papan"></div>
<div id="list" class="grid"></div>
<div style="margin:12px 0;display:flex;gap:8px;flex-wrap:wrap"><button id="bt" type="button" class="sec">Backtest semua watchlist</button><button id="ut" type="button" class="sec">Uji pengaturan (latih/uji)</button><button id="pt" type="button" class="sec">Paper trading</button></div>
<div id="detail"></div>
<script>
var $=function(s){return document.querySelector(s)};
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
function api(p){return fetch(p).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Gagal memuat");return j})})}
function cls(s){return s==="BUY"?"buy":s==="SELL"?"sell":"hold"}
function kv(parent,label,val){var d=el("div");d.appendChild(el("small",null,label));d.appendChild(el("span",null,val==null?"-":String(val)));parent.appendChild(d)}
function papan(list){
  var b=$("#papan");b.textContent="";
  b.appendChild(el("h2",null,"Papan sinyal"));
  var g={BUY:[],SELL:[],HOLD:[]};
  list.forEach(function(x){if(!x.error&&g[x.sinyal])g[x.sinyal].push(x.saham)});
  [["BUY","BELI"],["SELL","JUAL"],["HOLD","TAHAN"]].forEach(function(k){
    var r=el("div","pr");r.appendChild(el("span","b "+cls(k[0]),k[1]));
    r.appendChild(el("span",null,g[k[0]].length?g[k[0]].join(", "):"-"));b.appendChild(r)});
  b.appendChild(el("div","mut","BELI = sinyal masuk. JUAL = keluar jika punya, jangan beli. TAHAN = tunggu. Berdasarkan penutupan harian terakhir. Bukan nasihat keuangan."));
}
function loadList(){
  var box=$("#list");
  api("/api/watchlist").then(function(d){
    box.textContent="";papan(d.hasil);
    d.hasil.forEach(function(x){
      var c=el("div","card");
      c.appendChild(el("div","sym",x.saham));
      if(x.error){c.appendChild(el("div","err",x.error));box.appendChild(c);return}
      c.appendChild(el("div","px","$"+x.harga));
      c.appendChild(el("span","b "+cls(x.sinyal),x.aksi));
      c.onclick=function(){show(x.saham)};
      box.appendChild(c);
    });
  }).catch(function(e){box.textContent="";box.appendChild(el("div","err",e.message))});
}
function svgel(t,a,x){var e=document.createElementNS("http://www.w3.org/2000/svg",t);for(var k in a)e.setAttribute(k,a[k]);if(x!=null)e.textContent=x;return e}
function chart(g){
  var W=720,H=300,L=8,R=56,T=18,B=26,pts=g.titik,n=pts.length;
  var lo=1e18,hi=-1e18;
  pts.forEach(function(p){[p.c,p.ma20,p.ma50].forEach(function(v){if(v!=null){if(v<lo)lo=v;if(v>hi)hi=v}})});
  if(g.target_profit!=null){hi=Math.max(hi,g.target_profit);lo=Math.min(lo,g.stop_loss)}
  var pad=(hi-lo)*0.06||1;lo-=pad;hi+=pad;
  function X(i){return L+(W-L-R)*i/Math.max(1,n-1)}
  function Y(v){return T+(H-T-B)*(1-(v-lo)/(hi-lo))}
  var s=svgel("svg",{viewBox:"0 0 "+W+" "+H,width:"100%","font-family":"system-ui,sans-serif"});
  for(var k=0;k<=4;k++){
    var v=lo+(hi-lo)*k/4,y=Y(v);
    s.appendChild(svgel("line",{x1:L,x2:W-R,y1:y,y2:y,stroke:"#263241","stroke-width":1}));
    s.appendChild(svgel("text",{x:W-R+4,y:y+4,fill:"#8b98a5","font-size":11},"$"+v.toFixed(hi-lo>=20?0:2)));
  }
  [0,Math.floor((n-1)/2),n-1].forEach(function(i,j){
    s.appendChild(svgel("text",{x:X(i),y:H-8,fill:"#8b98a5","font-size":11,"text-anchor":j===0?"start":j===2?"end":"middle"},pts[i].t.slice(5)));
  });
  function garis(key,warna,lebar){
    var d="",mulai=true;
    pts.forEach(function(p,i){var val=p[key];if(val==null){mulai=true;return}d+=(mulai?"M":"L")+X(i).toFixed(1)+" "+Y(val).toFixed(1)+" ";mulai=false});
    s.appendChild(svgel("path",{d:d,fill:"none",stroke:warna,"stroke-width":lebar,"stroke-linejoin":"round"}));
  }
  garis("ma50","#f59e0b",1.5);garis("ma20","#38bdf8",1.5);garis("c","#e6edf3",2);
  if(g.target_profit!=null){
    [[g.target_profit,"#22c55e","Target"],[g.stop_loss,"#ef4444","Stop"]].forEach(function(z){
      s.appendChild(svgel("line",{x1:L,x2:W-R,y1:Y(z[0]),y2:Y(z[0]),stroke:z[1],"stroke-width":1,"stroke-dasharray":"5 4"}));
      s.appendChild(svgel("text",{x:L+4,y:Y(z[0])-4,fill:z[1],"font-size":11},z[2]+" $"+z[0]));
    });
  }
  g.penanda.forEach(function(m){
    var beli=m.aksi==="BELI",warna=beli?"#22c55e":"#ef4444",x=X(m.i),y=Y(m.harga);
    var lx=Math.min(Math.max(x,L+20),W-R-20),ly=beli?y+10:y-26;
    s.appendChild(svgel("line",{x1:x,x2:lx,y1:y,y2:beli?ly:ly+16,stroke:warna,"stroke-width":1}));
    s.appendChild(svgel("circle",{cx:x,cy:y,r:4,fill:warna,stroke:"#0f1419","stroke-width":1.5}));
    s.appendChild(svgel("rect",{x:lx-20,y:ly,width:40,height:16,rx:8,fill:warna}));
    s.appendChild(svgel("text",{x:lx,y:ly+12,fill:"#000","font-size":11,"font-weight":700,"text-anchor":"middle"},m.aksi));
  });
  var last=pts[n-1];
  s.appendChild(svgel("circle",{cx:X(n-1),cy:Y(last.c),r:3.5,fill:"#e6edf3"}));
  s.appendChild(svgel("rect",{x:W-R+2,y:Y(last.c)-9,width:R-4,height:18,rx:4,fill:"#e6edf3"}));
  s.appendChild(svgel("text",{x:W-R+4,y:Y(last.c)+4,fill:"#000","font-size":11,"font-weight":700},"$"+last.c));
  return s;
}
function legenda(){
  var l=el("div","mut");
  [["#e6edf3","Harga"],["#38bdf8","MA20"],["#f59e0b","MA50"],["#22c55e","BELI"],["#ef4444","JUAL"]].forEach(function(x){
    var b=el("span",null,"● ");b.style.color=x[0];l.appendChild(b);l.appendChild(el("span",null,x[1]+"  "));
  });
  return l;
}
function show(sym){
  var d=$("#detail");d.textContent="Memuat "+sym+"...";
  var s=encodeURIComponent(sym);
  Promise.all([api("/api/analisis?symbol="+s),api("/api/backtest?symbol="+s),api("/api/grafik?symbol="+s).catch(function(){return null}),api("/api/akurasi?symbol="+s).catch(function(){return null})]).then(function(r){
    var a=r[0],b=r[1],gf=r[2],ak=r[3];d.textContent="";
    var p=el("div","panel");
    p.appendChild(el("h2",null,a.saham+" - "+a.nama));
    p.appendChild(el("div","aksi "+cls(a.sinyal),"AKSI: "+a.aksi));
    p.appendChild(el("div",null,a.aksi_detail));
    p.appendChild(el("span","b "+cls(a.sinyal),a.sinyal+" (skor "+a.skor+")"));
    var g=el("div","kv");
    kv(g,"Harga","$"+a.harga);kv(g,"Perubahan hari ini",a.perubahan_hari_persen+"%");
    kv(g,"MA20",a.MA20);kv(g,"MA50",a.MA50);kv(g,"RSI14",a.RSI14);kv(g,"MACD histogram",a.macd.histogram);
    kv(g,"Target profit",a.target_profit);kv(g,"Stop loss",a.stop_loss);
    p.appendChild(g);
    p.appendChild(el("div","mut","Posisi: "+a.arah+" | data s.d. "+a.tanggal_data));
    var ul=el("ul");a.alasan.forEach(function(t){ul.appendChild(el("li",null,t))});p.appendChild(ul);
    d.appendChild(p);
    if(gf&&gf.titik&&gf.titik.length>5){
      var cp=el("div","panel");cp.appendChild(el("h2",null,"Grafik "+gf.saham+" ("+gf.hari+" hari terakhir)"));
      cp.appendChild(chart(gf));cp.appendChild(legenda());
      cp.appendChild(el("div","mut","Label BELI/JUAL muncul di hari sinyal berubah. Garis putus-putus hijau/merah = target profit dan stop loss saat sinyal BELI. "+gf.penanda.length+" perubahan sinyal dalam periode ini. Bukan nasihat keuangan."));
      d.appendChild(cp);
    }
    if(ak){
      var ap=el("div","panel");ap.appendChild(el("h2",null,"Akurasi sinyal 1 bulan ("+ak.horizon_hari_bursa+" hari bursa)"));
      var ag=el("div","kv");
      var pc=function(v){return v==null?"-":v+"%"};
      kv(ag,"BELI benar",pc(ak.beli.akurasi_persen)+" ("+ak.beli.benar+"/"+ak.beli.jumlah_sinyal+")");
      kv(ag,"Rata-rata hasil setelah BELI",pc(ak.beli.rata2_hasil_1_bulan_persen));
      kv(ag,"JUAL benar",pc(ak.jual.akurasi_persen)+" ("+ak.jual.benar+"/"+ak.jual.jumlah_sinyal+")");
      kv(ag,"Rata-rata hasil setelah JUAL",pc(ak.jual.rata2_hasil_1_bulan_persen));
      kv(ag,"Harga naik di semua hari (pembanding)",pc(ak.harga_naik_semua_hari_persen));
      ap.appendChild(ag);
      if(ak.peringatan_sampel){var w=el("div","err",ak.peringatan_sampel);ap.appendChild(w)}
      ap.appendChild(el("div","mut",ak.cara_membaca));
      ap.appendChild(el("div","mut",ak.catatan));
      d.appendChild(ap);
    }
    var q=el("div","panel");q.appendChild(el("h2",null,"Backtest 2 tahun (long-only)"));
    var g2=el("div","kv");
    kv(g2,"Jumlah transaksi",b.jumlah_transaksi);kv(g2,"Win rate",b.win_rate_persen+"%");
    kv(g2,"Return strategi",b.total_return_persen+"%");kv(g2,"Buy and hold",b.buy_and_hold_persen+"%");
    kv(g2,"Max drawdown",b.max_drawdown_persen+"%");
    q.appendChild(g2);
    q.appendChild(el("div","mut",b.catatan));d.appendChild(q);
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
function tabel(h,rows){
  var w=el("div","sc");var t=el("table");var hr=el("tr");
  h.forEach(function(x){hr.appendChild(el("th",null,x))});t.appendChild(hr);
  rows.forEach(function(r){var tr=el("tr");
    r.forEach(function(v,i){var td=el("td",null,String(v));if(r.length===2&&i===1){td.colSpan=h.length-1;td.className="err"}tr.appendChild(td)});
    t.appendChild(tr)});
  w.appendChild(t);return w}
function backtestAll(){
  var d=$("#detail");d.textContent="Menjalankan backtest semua saham...";
  api("/api/backtest-banyak").then(function(r){
    d.textContent="";
    var p=el("div","panel");p.appendChild(el("h2",null,"Backtest watchlist (2 tahun)"));
    var rows=r.hasil.map(function(x){return x.error?[x.saham,x.error]:[x.saham,x.jumlah_transaksi,x.win_rate_persen+"%",x.total_return_persen+"%",x.buy_and_hold_persen+"%",x.max_drawdown_persen+"%"]});
    p.appendChild(tabel(["Saham","Trx","Win rate","Return","Buy and hold","Drawdown"],rows));
    var s=r.ringkasan;
    p.appendChild(el("div","mut","Rata-rata return strategi "+s.rata2_return+"% vs buy and hold "+s.rata2_buy_and_hold+"%. Mengalahkan buy and hold: "+s.mengalahkan_buy_and_hold+" dari "+s.jumlah_saham+" saham."));
    p.appendChild(el("div","mut",r.catatan));
    d.appendChild(p);
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
function uji(){
  var d=$("#detail");d.textContent="Menguji kombinasi pengaturan...";
  api("/api/optimasi").then(function(r){
    d.textContent="";
    var p=el("div","panel");p.appendChild(el("h2",null,"Uji pengaturan (latih 60% / uji 40%)"));
    p.appendChild(el("div","mut","Latih: "+r.periode.latih+" | Uji: "+r.periode.uji+" | "+r.periode.jumlah_saham+" saham"));
    var rows=[["Buy and hold","-",r.buy_and_hold.latih+"%",r.buy_and_hold.uji+"%","-"]];
    rows.push(["Saat ini "+r.baseline.pengaturan,r.baseline.uji.jumlah_transaksi,r.baseline.latih.return_rata2_persen+"%",r.baseline.uji.return_rata2_persen+"%",r.baseline.uji.drawdown_rata2_persen+"%"]);
    r.terbaik_latih.forEach(function(x,i){rows.push(["#"+(i+1)+" "+x.pengaturan,x.uji.jumlah_transaksi,x.latih.return_rata2_persen+"%",x.uji.return_rata2_persen+"%",x.uji.drawdown_rata2_persen+"%"])});
    p.appendChild(tabel(["Pengaturan","Trx uji","Return latih","Return uji","Drawdown uji"],rows));
    p.appendChild(el("div",null,r.kesimpulan));
    p.appendChild(el("div","mut","Dari "+r.ringkasan.jumlah_kombinasi+" kombinasi, "+r.ringkasan.kombinasi_mengalahkan_buy_and_hold_di_uji+" mengalahkan buy and hold di data uji. Rata-rata return uji semua kombinasi: "+r.ringkasan.rata2_return_uji_semua_kombinasi+"%."));
    p.appendChild(el("div","mut",r.catatan));
    d.appendChild(p);
    if(r.strategi_tren){
      var q=el("div","panel");q.appendChild(el("h2",null,"Strategi ikut tren (tahan selama tren naik)"));
      var bt=r.strategi_tren.buy_and_hold;
      var rows2=[["Buy and hold","-",bt.latih.return_rata2_persen+"%",bt.uji.return_rata2_persen+"%",bt.uji.drawdown_rata2_persen+"%","100%"]];
      r.strategi_tren.hasil.forEach(function(x){rows2.push([x.pengaturan,x.uji.jumlah_transaksi,x.latih.return_rata2_persen+"%",x.uji.return_rata2_persen+"%",x.uji.drawdown_rata2_persen+"%",x.uji.pemaparan_persen+"%"])});
      q.appendChild(tabel(["Aturan","Trx uji","Return latih","Return uji","Drawdown uji","Waktu di pasar"],rows2));
      q.appendChild(el("div",null,r.strategi_tren.kesimpulan));
      q.appendChild(el("div","mut",r.strategi_tren.catatan));
      d.appendChild(q);
    }
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
function paper(){
  var d=$("#detail");d.textContent="Memuat paper trading...";
  api("/api/paper").then(function(r){
    d.textContent="";
    var p=el("div","panel");p.appendChild(el("h2",null,"Paper trading (uang virtual)"));
    if(r.belum_mulai){p.appendChild(el("div",null,r.petunjuk));d.appendChild(p);return}
    p.appendChild(el("div","mut","Mulai "+r.mulai+" | data s.d. "+r.data_sampai+" ("+r.jumlah_hari_data+" hari) | modal $"+r.modal+" | biaya "+r.biaya_persen+"% per transaksi | "+r.saham.join(", ")));
    p.appendChild(tabel(["Strategi","Nilai","Return","Drawdown","Trx","Win rate"],r.strategi.map(function(x){return [x.nama,"$"+x.nilai,x.return_persen+"%",x.drawdown_persen+"%",x.jumlah_transaksi,x.win_rate_persen==null?"-":x.win_rate_persen+"%"]})));
    if(r.posisi.length){p.appendChild(el("h2",null,"Posisi terbuka"));p.appendChild(tabel(["Strategi","Saham","Masuk","Harga masuk","Harga kini","Untung","Hari"],r.posisi.map(function(x){return [x.strategi,x.saham,x.masuk,x.harga_masuk,x.harga_kini,x.untung_persen+"%",x.hari]})))}
    if(r.transaksi_terakhir.length){p.appendChild(el("h2",null,"Transaksi terakhir"));p.appendChild(tabel(["Strategi","Saham","Masuk","Keluar","Hasil","Alasan"],r.transaksi_terakhir.map(function(x){return [x.strategi,x.saham,x.masuk,x.keluar,x.hasil_persen+"%",x.alasan]})))}
    p.appendChild(el("div","mut",r.catatan));
    d.appendChild(p);
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
$("#bt").onclick=backtestAll;$("#ut").onclick=uji;$("#pt").onclick=paper;
$("#f").onsubmit=function(e){e.preventDefault();var s=$("#q").value.trim().toUpperCase();if(s)show(s)};
loadList();setInterval(loadList,300000);
</script></body></html>`;

// ---------- Router ----------
export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/") {
        const wantsHtml =
          (req.headers.get("accept") || "").includes("text/html") && url.searchParams.get("format") !== "json";
        if (wantsHtml) return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
        const sym = validSymbol(url.searchParams.get("symbol")) || "NVDA";
        return json(await analyze(sym));
      }

      if (path === "/api/analisis") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=NVDA" }, 400);
        return json(await analyze(sym));
      }

      if (path === "/api/grafik") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=NVDA" }, 400);
        return json(await grafik(sym));
      }

      if (path === "/api/akurasi") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=NVDA" }, 400);
        return json(await akurasi(sym));
      }

      if (path === "/api/backtest") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=NVDA" }, 400);
        return json(await runBacktest(sym));
      }

      if (path === "/api/backtest-banyak") {
        return json(await runBacktestBanyak(getSymbols(env, url)));
      }

      if (path === "/api/optimasi") {
        return json(await runOptimasi(getSymbols(env, url)));
      }

      if (path === "/api/paper") {
        if (!env.PAPER) return json({ error: "KV namespace PAPER belum dipasang. Lihat petunjuk di README." }, 503);
        const st = await env.PAPER.get("state", "json");
        if (!st) {
          return json({ belum_mulai: true, petunjuk: "Paper trading belum dimulai. Buka /api/paper/jalankan?key=ADMIN_KEY sekali untuk memulai. Setelah itu cron harian menjalankannya otomatis." });
        }
        return json(paperStatus(st));
      }

      if (path === "/api/paper/jalankan" || path === "/api/paper/reset") {
        if (!env.ADMIN_KEY || url.searchParams.get("key") !== env.ADMIN_KEY) return json({ error: "Tidak diizinkan" }, 401);
        if (!env.PAPER) return json({ error: "KV namespace PAPER belum dipasang" }, 503);
        if (path === "/api/paper/reset") {
          await env.PAPER.delete("state");
          return json({ reset: true });
        }
        return json(await paperJalankan(env, getSymbols(env, url)));
      }

      if (path === "/api/watchlist") {
        const symbols = getSymbols(env, url);
        const settled = await Promise.allSettled(symbols.map(analyze));
        const hasil = settled.map((h, i) =>
          h.status === "fulfilled" ? h.value : { saham: symbols[i], error: h.reason.message }
        );
        return json({ hasil, waktu: new Date().toISOString(), catatan: CATATAN });
      }

      if (path === "/api/notify") {
        if (!env.ADMIN_KEY || url.searchParams.get("key") !== env.ADMIN_KEY) {
          return json({ error: "Tidak diizinkan" }, 401);
        }
        const hasilKirim = await kirimTelegram(env, await ringkasan(getSymbols(env, url)));
        return json(hasilKirim === true ? { terkirim: true } : { terkirim: false, alasan: hasilKirim });
      }

      return json({ error: "Rute tidak ditemukan" }, 404);
    } catch (e) {
      return json({ error: e.message || "Terjadi kesalahan" }, 502);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const symbols = getSymbols(env, new URL("https://x.local/"));
        let tambahan = "";
        let ubah = "";
        try {
          ubah = await sinyalBerubah(env, symbols);
        } catch (e) {
          ubah = "";
        }
        if (env.PAPER) {
          try {
            tambahan = paperTeks((await paperJalankan(env, symbols)).status);
          } catch (e) {
            tambahan = "\n\n🧪 Paper trading gagal: " + esc(e.message);
          }
        }
        await kirimTelegram(env, ubah + (await ringkasan(symbols)) + tambahan);
      })()
    );
  },
};

export { akurasi, hitungAkurasi, grafik, aksiInfo, sinyalBerubah, sma, ema, rsi, bollinger, buildIndicators, signalAt, levels, backtest, validSymbol, skorSeries, fastBacktest, BASE, trendBacktest, buyHoldStat, paperLangkah, paperJalankan, paperStatus, paperNilai };
