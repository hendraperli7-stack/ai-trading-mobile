// Trading AI Kripto - Cloudflare Worker (versi kripto dari trading-ai-api koin AS)
// Data: Yahoo Finance (BTC-USD, ETH-USD, ...). Pasar kripto buka 24/7, candle harian ditutup 00:00 UTC (07:00 WIB).
// env MATA_UANG = "USD" (bawaan) atau "IDR" (harga dikonversi dengan kurs USD/IDR terbaru, sinyal tetap sama).
// Rute:
//   /                      -> dashboard (browser) atau JSON NVDA (kompatibel versi lama)
//   /api/analisis?symbol=  -> analisis satu koin
//   /api/watchlist         -> analisis banyak koin (?symbols=NVDA,AAPL atau env WATCHLIST)
//   /api/backtest?symbol=  -> backtest sederhana 2 tahun
//   /api/backtest-banyak   -> backtest banyak koin sekaligus (?symbols= atau env WATCHLIST)
//   /api/optimasi          -> uji pengaturan + strategi ikut-tren: pilih di data latih 60%, nilai di data uji 40%
//   /api/paper             -> status paper trading (uang virtual, butuh KV PAPER)
//   /api/paper/jalankan?key= , /api/paper/reset?key=  -> mulai/jalankan manual, atau ulang dari nol (butuh ADMIN_KEY)
//   /api/notify?key=       -> kirim ringkasan ke Telegram (butuh ADMIN_KEY)
// Cron (scheduled)         -> kirim ringkasan harian ke Telegram

const DEFAULT_SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD", "BNB-USD", "XRP-USD"];
const CATATAN = "Analisis indikator otomatis. Bukan nasihat keuangan dan bukan jaminan keuntungan.";
// Kripto jauh lebih fluktuatif daripada koin, jadi target & stop lebih lebar (koin: 5% / 3%).
const TP = 0.1; // target profit 10%
const SL = 0.05; // stop loss 5%
const MAKS_HARI = 28; // batas lama posisi (kripto 7 hari/minggu: 28 hari ~ 20 hari bursa saham)
const STOP_TREN = 0.15; // stop keras strategi ikut tren
const PERSEN = (x) => Math.round(x * 100) + "%";

// Mata uang tampilan: diisi dari env.MATA_UANG di awal setiap permintaan/cron
let QUOTE = "USD";
let KURS = 1; // USD -> mata uang tampilan
let kursWaktu = 0;
function aturMataUang(env) {
  QUOTE = String((env && env.MATA_UANG) || "USD").toUpperCase().trim() === "IDR" ? "IDR" : "USD";
  if (QUOTE === "USD") KURS = 1;
}
const CUR = () => (QUOTE === "IDR" ? "Rp" : "$");
// Format uang untuk teks (Telegram, aksi_detail): Rp1.625.000.000 atau $65,000 / $0.00001234
function uang(x) {
  if (x == null) return "-";
  const a = Math.abs(x);
  if (a < 1000) return CUR() + r2(x);
  return CUR() + String(Math.round(x)).replace(/\B(?=(\d{3})+(?!\d))/g, QUOTE === "IDR" ? "." : ",");
}
const pct = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 100) / 100); // persen: 2 desimal
async function siapkanKurs() {
  if (QUOTE !== "IDR") { KURS = 1; return; }
  if (KURS > 1 && Date.now() - kursWaktu < 30 * 60000) return;
  const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/USDIDR%3DX?range=5d&interval=1d", {
    headers: { "User-Agent": "Mozilla/5.0" },
    cf: { cacheTtl: 1800, cacheEverything: true },
  });
  if (!res.ok) throw new Error("Kurs USD/IDR tidak bisa diambil (" + res.status + ")");
  const j = await res.json();
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  const k = r && r.meta && r.meta.regularMarketPrice;
  if (!(k > 1000)) throw new Error("Kurs USD/IDR tidak valid");
  KURS = k;
  kursWaktu = Date.now();
}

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

const r2 = (x) => {
  if (x == null || Number.isNaN(x)) return null;
  if (Math.abs(x) >= 1 || x === 0) return Math.round(x * 100) / 100;
  return Number(x.toPrecision(4)); // contoh: 0.00001234
};
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const tgl = (ms) => new Date(ms).toISOString().slice(0, 10);

function validSymbol(s) {
  s = (s || "").toUpperCase().trim().replace(/\/|_/g, "-");
  if (/^[A-Z0-9]{1,12}-?(USD|USDT|IDR)$/.test(s) && !s.includes("-")) s = s.replace(/(USDT|USD|IDR)$/, "");
  s = s.replace(/-(USDT|IDR)$/, "-USD"); // data selalu diambil dalam USD, lalu dikonversi bila MATA_UANG=IDR
  if (!s.includes("-")) s = ALIAS[s] || s + "-USD";
  return /^[A-Z0-9]{1,15}-USD$/.test(s) ? s : null;
}

function getSymbols(env, url) {
  const raw = url.searchParams.get("symbols") || (env && env.WATCHLIST) || DEFAULT_SYMBOLS.join(",");
  const list = raw.split(",").map(validSymbol).filter(Boolean);
  return [...new Set(list)].slice(0, 10);
}
const kodeKoin = (sym) => String(sym).replace(/\d*-USD$/, ""); // BTC-USD -> BTC, TON11419-USD -> TON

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
      if (QUOTE === "IDR") {
        await siapkanKurs();
        for (const c of candles) { c.o *= KURS; c.h *= KURS; c.l *= KURS; c.c *= KURS; c.v *= KURS; }
      }
      const nama = String(r.meta.longName || r.meta.shortName || symbol).replace(/ USD$/, "");
      return { nama, currency: QUOTE, candles };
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
        "Sinyal beli. Masuk sekitar " + uang(r2(price)) + ". JUAL ambil untung di " + uang(lv.target_profit) +
        ", JUAL batasi rugi di " + uang(lv.stop_loss) + ", atau jual lebih awal bila sinyal berubah ke JUAL atau sudah " + MAKS_HARI + " hari.",
    };
  }
  if (sinyal === "SELL") {
    return {
      aksi: "JUAL",
      aksi_detail: "Sinyal jual. Jika sedang memegang koin ini, pertimbangkan jual atau keluar. Jangan beli baru.",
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
    koin: symbol,
    mata_uang: currency,
    harga: r2(price),
    perubahan_hari_persen: pct((price / candles[i - 1].c - 1) * 100),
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
    kurs_usd: QUOTE === "IDR" ? r2(KURS) : undefined,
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
    koin: symbol,
    nama,
    hari: titik.length,
    titik,
    penanda,
    target_profit: akhir === "BUY" ? lv.target_profit : null,
    stop_loss: akhir === "BUY" ? lv.stop_loss : null,
    catatan: "Penanda BELI/JUAL muncul saat sinyal berubah. Berdasarkan penutupan harian. " + CATATAN,
  };
}

// ---------- Tekanan beli vs jual (ESTIMASI dari volume harian) ----------
// Data resmi pemisahan volume beli/jual tidak tersedia gratis. Estimasi: volume hari itu dibagi menurut posisi
// harga penutupan di dalam rentang harian. Tutup dekat harga tertinggi = dominan beli, dekat terendah = dominan jual.
function labelTekanan(persenBeli) {
  if (persenBeli >= 58) return { label: "BELI KUAT", kelas: "buy" };
  if (persenBeli >= 52) return { label: "Beli cenderung kuat", kelas: "buy" };
  if (persenBeli > 48) return { label: "SEIMBANG", kelas: "hold" };
  if (persenBeli > 42) return { label: "Jual cenderung kuat", kelas: "sell" };
  return { label: "JUAL KUAT", kelas: "sell" };
}
function hitungTekanan(candles, hari = 30) {
  const n = candles.length;
  const mulai = Math.max(0, n - hari);
  const titik = [];
  for (let i = mulai; i < n; i++) {
    const c = candles[i];
    const rentang = c.h - c.l;
    const frak = rentang > 0 ? (c.c - c.l) / rentang : 0.5;
    const beli = c.v * frak;
    titik.push({ t: tgl(c.t), total: c.v, beli: Math.round(beli), jual: Math.round(c.v - beli), naik: c.c >= c.o });
  }
  const jumlah = (arr) => arr.reduce((a, x) => ({ beli: a.beli + x.beli, jual: a.jual + x.jual }), { beli: 0, jual: 0 });
  const ring = (arr) => {
    const s = jumlah(arr);
    const tot = s.beli + s.jual;
    const pb = tot ? (s.beli / tot) * 100 : 50;
    return { beli: s.beli, jual: s.jual, persen_beli: r2(pb), persen_jual: r2(100 - pb), rasio_beli_per_jual: s.jual ? r2(s.beli / s.jual) : null };
  };
  const t20 = titik.slice(-20), t5 = titik.slice(-5);
  const r20 = ring(t20), r5 = ring(t5);
  const rataVol20 = t20.reduce((a, x) => a + x.total, 0) / (t20.length || 1);
  const volTerakhir = titik[titik.length - 1].total;
  const selisih = r5.persen_beli - r20.persen_beli;
  return {
    titik,
    hari20: r20,
    hari5: r5,
    volume_terakhir: volTerakhir,
    rata2_volume_20: Math.round(rataVol20),
    rasio_volume_terakhir_vs_rata2: rataVol20 ? r2(volTerakhir / rataVol20) : null,
    tekanan_20: labelTekanan(r20.persen_beli),
    tekanan_5: labelTekanan(r5.persen_beli),
    arah_perubahan: selisih > 3 ? "Tekanan beli menguat dibanding 20 hari" : selisih < -3 ? "Tekanan jual menguat dibanding 20 hari" : "Relatif sama dengan 20 hari",
  };
}
async function tekananVolume(symbol) {
  const { nama, candles } = await getCandles(symbol);
  const t = hitungTekanan(candles, 30);
  return {
    koin: symbol,
    nama,
    ...t,
    catatan:
      "ESTIMASI: pemisahan volume beli/jual dihitung dari posisi harga penutupan dalam rentang harian, bukan data transaksi sebenarnya. " +
      "Volume tinggi dengan tekanan satu sisi lebih bermakna daripada volume rendah. Hanya penguat, bukan sinyal tunggal. " + CATATAN,
  };
}

// ---------- Akurasi sinyal 1 bulan (terukur dari data lalu, bukan janji) ----------
const HORIZON = 30; // ±1 bulan (kripto diperdagangkan setiap hari)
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
    koin: symbol,
    nama,
    horizon_hari: HORIZON,
    ...a,
    peringatan_sampel: kecil
      ? "Jumlah sinyal masih sedikit (<10), angka akurasi belum bisa dipercaya."
      : null,
    cara_membaca:
      "BELI dianggap benar jika harga " + HORIZON + " hari kemudian lebih tinggi; JUAL benar jika lebih rendah. " +
      "Bandingkan dengan 'harga naik semua hari': akurasi BELI baru berarti jika jauh di atas angka itu. Hanya sinyal yang BARU berubah dihitung.",
    catatan: "Hasil masa lalu tidak menjamin masa depan. " + CATATAN,
  };
}

// ---------- Uji arah sinyal: ikut sinyal vs terbalik (latih 60% / uji 40%) ----------
function kumpulSinyal(candles, I, h = HORIZON) {
  const out = [];
  let prev = "HOLD";
  for (let i = 60; i < candles.length - h; i++) {
    const s = signalAt(I, i).sinyal;
    if (s !== prev && (s === "BUY" || s === "SELL")) out.push({ i, s, ret: candles[i + h].c / candles[i].c - 1 });
    prev = s;
  }
  return out;
}
function statArah(ev) {
  const beli = ev.filter((e) => e.s === "BUY").map((e) => e.ret);
  const jual = ev.filter((e) => e.s === "SELL").map((e) => e.ret);
  const rata = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const benar = beli.filter((x) => x > 0).length + jual.filter((x) => x < 0).length;
  const n = beli.length + jual.length;
  const rb = rata(beli), rj = rata(jual);
  return {
    jumlah_sinyal: n,
    akurasi_ikut_persen: n ? r2((benar / n) * 100) : null,
    akurasi_terbalik_persen: n ? r2(((n - benar) / n) * 100) : null,
    // selisih rata-rata hasil 1 bulan: setelah BELI dikurangi setelah JUAL (>0 = ikut sinyal berhasil, <0 = terbalik lebih baik)
    selisih_persen: rb != null && rj != null ? r2((rb - rj) * 100) : null,
  };
}
async function ujiArah(symbols) {
  const settled = await Promise.allSettled(
    symbols.map(async (s) => {
      const { candles } = await getCandles(s);
      const I = buildIndicators(candles);
      const ev = kumpulSinyal(candles, I);
      const batas = Math.floor(candles.length * 0.6);
      const evL = ev.filter((e) => e.i < batas), evU = ev.filter((e) => e.i >= batas);
      return { koin: s, evL, evU };
    })
  );
  const hasil = [], semL = [], semU = [];
  settled.forEach((r, k) => {
    if (r.status === "fulfilled") {
      semL.push(...r.value.evL);
      semU.push(...r.value.evU);
      hasil.push({ koin: r.value.koin, latih: statArah(r.value.evL), uji: statArah(r.value.evU) });
    } else {
      hasil.push({ koin: symbols[k], error: String(r.reason && r.reason.message ? r.reason.message : r.reason) });
    }
  });
  const gabungan = { latih: statArah(semL), uji: statArah(semU) };
  const L = gabungan.latih, U = gabungan.uji;
  let kesimpulan;
  if (U.jumlah_sinyal < 30) {
    kesimpulan = "Sinyal di data uji hanya " + U.jumlah_sinyal + " (<30): terlalu sedikit untuk menyimpulkan apa pun. Jangan mengubah aturan.";
  } else if (L.selisih_persen != null && U.selisih_persen != null && L.selisih_persen < 0 && U.selisih_persen < 0) {
    kesimpulan = "Aturan TERBALIK lebih baik di data latih DAN data uji (selisih negatif di keduanya). Ini petunjuk, belum bukti: pantau lewat paper trading sebelum mengubah apa pun.";
  } else if (L.selisih_persen != null && U.selisih_persen != null && L.selisih_persen > 0 && U.selisih_persen > 0) {
    kesimpulan = "Mengikuti sinyal lebih baik di data latih dan data uji. Tidak ada alasan membalik aturan.";
  } else {
    kesimpulan = "Hasil latih dan uji tidak searah: tidak ada bukti bahwa membalik (atau mengikuti) sinyal konsisten lebih baik. Jangan mengubah aturan.";
  }
  return {
    horizon_hari: HORIZON,
    hasil,
    gabungan,
    kesimpulan,
    cara_membaca:
      "Sinyal dihitung hanya saat BARU berubah. 'Selisih' = rata-rata hasil 1 bulan setelah BELI dikurangi setelah JUAL: positif berarti mengikuti sinyal menguntungkan, negatif berarti terbalik lebih baik. " +
      "Data dibagi 60% awal (latih) dan 40% akhir (uji). Aturan terbalik hanya layak dipertimbangkan jika menang di KEDUANYA dengan sinyal cukup banyak.",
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
        else if (i - pos.i >= MAKS_HARI) { exit = bar.c; why = "batas " + MAKS_HARI + " hari"; }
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
      "Backtest sederhana: masuk di harga penutupan saat BUY, keluar di target +" + PERSEN(TP) + ", stop-loss -" + PERSEN(SL) + ", sinyal SELL, atau maks " + MAKS_HARI + " hari. " +
      "Tanpa biaya transaksi/slippage. Hasil masa lalu tidak menjamin hasil masa depan.",
  };
}

async function runBacktest(symbol) {
  const { candles } = await getCandles(symbol);
  const I = buildIndicators(candles);
  return { koin: symbol, ...backtest(candles, I) };
}

async function runBacktestBanyak(symbols) {
  const settled = await Promise.allSettled(
    symbols.map(async (s) => {
      const { candles } = await getCandles(s);
      const b = backtest(candles, buildIndicators(candles));
      return {
        koin: s,
        jumlah_transaksi: b.jumlah_transaksi,
        win_rate_persen: b.win_rate_persen,
        total_return_persen: b.total_return_persen,
        buy_and_hold_persen: b.buy_and_hold_persen,
        max_drawdown_persen: b.max_drawdown_persen,
      };
    })
  );
  const hasil = settled.map((h, i) => (h.status === "fulfilled" ? h.value : { koin: symbols[i], error: h.reason.message }));
  const ok = hasil.filter((r) => !r.error);
  const avg = (f) => (ok.length ? r2(ok.reduce((s, r) => s + f(r), 0) / ok.length) : null);
  return {
    hasil,
    ringkasan: {
      jumlah_koin: ok.length,
      rata2_return: avg((r) => r.total_return_persen),
      rata2_buy_and_hold: avg((r) => r.buy_and_hold_persen),
      mengalahkan_buy_and_hold: ok.filter((r) => r.total_return_persen > r.buy_and_hold_persen).length,
    },
    catatan:
      "Long-only, target +" + PERSEN(TP) + ", stop-loss -" + PERSEN(SL) + ", maks " + MAKS_HARI + " hari, tanpa biaya transaksi/slippage. " +
      "Hasil masa lalu tidak menjamin hasil masa depan. " + CATATAN,
  };
}

// ---------- Uji pengaturan: data latih (60%) vs data uji (40%) ----------
const GRID = { tp: [0.1, 0.15, 0.25], sl: [0.05, 0.08, 0.12], hold: [MAKS_HARI, 60, 120], thr: [2, 3, 4] };
const BASE = { tp: TP, sl: SL, hold: MAKS_HARI, thr: 3 };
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
for (const exit of ["ma50", "ma20", "cross"]) for (const stop of [0, 0.1, STOP_TREN]) ATURAN_TREN.push({ exit, stop });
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
    kesimpulan += "Mengalahkan buy and hold di data uji, tetapi hanya dari " + data.length + " koin pada satu periode pasar; ujilah di periode lain sebelum mempercayainya.";
  } else if (best.uji.drawdown_rata2_persen < bu.drawdown_rata2_persen) {
    kesimpulan += "Return lebih rendah tetapi drawdown lebih kecil: lebih cocok sebagai pengurang risiko, bukan penambah keuntungan.";
  } else {
    kesimpulan += "Return lebih rendah dan drawdown tidak lebih baik: belum ada manfaat dibanding menahan koin (buy and hold).";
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
    .map((h, i) => (h.status === "fulfilled" ? null : { koin: symbols[i], error: h.reason.message }))
    .filter(Boolean);
  if (!data.length) throw new Error("Data koin tidak bisa diambil: " + (gagal[0] ? gagal[0].error : "kosong"));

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
      "% di data uji, di bawah buy and hold (" + bhUji + "%). Belum ada bukti strategi ini lebih baik daripada sekadar menahan koin (buy and hold).";
  } else {
    kesimpulan =
      "Pengaturan terbaik di data latih (" + best.pengaturan + ") menghasilkan " + best.uji.return_rata2_persen +
      "% di data uji, di atas buy and hold (" + bhUji + "%). Namun ini hanya " + data.length +
      " koin pada satu periode pasar, jadi uji di periode lain sebelum mempercayainya.";
  }

  return {
    periode: {
      jumlah_koin: data.length,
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
    let t = ic + " <b>" + kodeKoin(a.koin) + "</b> " + uang(a.harga) + " (" + a.perubahan_hari_persen + "%) - " + a.aksi;
    if (a.target_profit != null) t += "\n   TP " + uang(a.target_profit) + " | SL " + uang(a.stop_loss);
    return t;
  });
  return "🪙 <b>Ringkasan Trading AI Kripto</b>\n" + baris.join("\n") + "\n\n<i>Bukan nasihat keuangan.</i>";
}

// ---------- Paper trading (uang virtual, disimpan di KV "PAPER") ----------
// Dua strategi dijalankan paralel dengan modal virtual yang sama dan dibandingkan dengan buy and hold (bobot sama).
// Hanya bar harian yang sudah selesai dipakai, dan hanya bar setelah titik mulai (tanpa melihat masa lalu).
const PAPER_STRATEGI = {
  skor: "Sinyal skor (TP" + Math.round(TP * 100) + "/SL" + Math.round(SL * 100) + "/maks " + MAKS_HARI + " hari)",
  tren: "Ikut tren (keluar MA20<MA50, stop " + PERSEN(STOP_TREN) + ")",
};

// Kripto: candle harian bertanggal D selesai pada 00:00 UTC hari berikutnya (07:00 WIB).
function paperBarSelesai(barTgl, now) {
  const hariIni = now.toISOString().slice(0, 10);
  return barTgl < hariIni;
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
      else if (pos.hari >= MAKS_HARI) { exit = bar.c; alasan = "batas " + MAKS_HARI + " hari"; }
    } else {
      if (bar.l <= pos.sl) { exit = pos.sl; alasan = "stop " + PERSEN(STOP_TREN); }
      else if (I.ma20[i] < I.ma50[i]) { exit = bar.c; alasan = "MA20 di bawah MA50"; }
    }
    if (exit != null) {
      S.kas[sym] = pos.unit * exit * (1 - biaya);
      const hasil = (S.kas[sym] / pos.modal - 1) * 100;
      S.n++;
      if (hasil > 0) S.menang++;
      S.transaksi.push({ koin: sym, masuk: pos.tgl, keluar: tgl(bar.t), harga_masuk: r2(pos.e), harga_keluar: r2(exit), hasil_persen: r2(hasil), alasan });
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
      sl: bar.c * (kode === "skor" ? 1 - SL : 1 - STOP_TREN),
    };
    S.kas[sym] = 0;
  }
}

function cekMataUang(st) {
  if (st && (st.mata_uang || "USD") !== QUOTE) {
    throw new Error("Paper trading dimulai dalam " + (st.mata_uang || "USD") + ", sekarang MATA_UANG=" + QUOTE + ". Kembalikan MATA_UANG atau reset paper trading.");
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
      if (p) posisi.push({ strategi: k, koin: s, masuk: p.tgl, harga_masuk: r2(p.e), harga_kini: r2(st.harga[s]), untung_persen: r2((st.harga[s] / p.e - 1) * 100), hari: p.hari });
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
    koin: st.simbol,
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
  cekMataUang(st);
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
    else gagal.push({ koin: target[i], error: h.reason.message });
  });

  if (baru) {
    const ok = Object.keys(data);
    if (!ok.length) throw new Error("Data koin tidak bisa diambil");
    const modal = Number(env.PAPER_MODAL) > 0 ? Number(env.PAPER_MODAL) : QUOTE === "IDR" ? 10000000 : 10000;
    const bi = env.PAPER_BIAYA != null && env.PAPER_BIAYA !== "" ? Number(env.PAPER_BIAYA) : BIAYA_BAWAAN;
    const biaya = bi >= 0 && bi < 0.05 ? bi : BIAYA_BAWAAN;
    st = { versi: 1, mata_uang: QUOTE, mulai: now.toISOString().slice(0, 10), modal, biaya, slot: modal / ok.length, simbol: ok, lastDate: {}, bh: {}, harga: {}, strategi: {}, riwayat: [] };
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
    "\n\n🧪 <b>Paper trading kripto</b> (" + s.mulai + " s.d. " + s.data_sampai + ")\n" +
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
      baru[h.value.koin] = h.value.sinyal;
      info[h.value.koin] = h.value;
    }
  });
  const lama = await env.PAPER.get("sinyal_terakhir", "json");
  await env.PAPER.put("sinyal_terakhir", JSON.stringify(baru));
  if (!lama) return "";
  const baris = [];
  for (const s of Object.keys(baru)) {
    if (lama[s] && lama[s] !== baru[s]) {
      const a = info[s];
      let t = "• <b>" + kodeKoin(s) + "</b>: " + NAMA_AKSI[lama[s]] + " → <b>" + NAMA_AKSI[baru[s]] + "</b> (" + uang(a.harga) + ")";
      if (baru[s] === "BUY") t += "\n   JUAL untung " + uang(a.target_profit) + " | JUAL rugi " + uang(a.stop_loss);
      baris.push(t);
    }
  }
  return baris.length ? "🔔 <b>Sinyal kripto berubah</b>\n" + baris.join("\n") + "\n\n" : "";
}

// ---------- Pemindai otomatis: kripto besar yang berpotensi naik ----------
// Batas Cloudflare gratis: maks 50 permintaan per eksekusi.
// Solusinya: daftar 60 koin besar dibagi 3 bagian (20 koin per bagian), hasil disimpan di KV.
// "Potensi naik" = sinyal BELI (skor >= 3) dari indikator yang sama dengan analisis lain. Ini BUKAN ramalan.
// Koin besar & likuid di Yahoo Finance (tanpa stablecoin). Kode ber-nomor memang begitu di Yahoo (mis. TON11419-USD).
const UNIVERSE = [
  "BTC-USD","ETH-USD","BNB-USD","SOL-USD","XRP-USD","DOGE-USD","ADA-USD","TRX-USD","AVAX-USD","SHIB-USD",
  "DOT-USD","LINK-USD","TON11419-USD","BCH-USD","LTC-USD","NEAR-USD","UNI7083-USD","ICP-USD","APT21794-USD","XLM-USD",
  "ETC-USD","FIL-USD","HBAR-USD","ATOM-USD","SUI20947-USD","ARB11841-USD","OP-USD","INJ-USD","RENDER-USD","IMX10603-USD",
  "STX4847-USD","AAVE-USD","GRT6719-USD","ALGO-USD","VET-USD","SAND-USD","MANA-USD","AXS-USD","THETA-USD","EGLD-USD",
  "XTZ-USD","EOS-USD","FLOW-USD","CHZ-USD","CRV-USD","LDO-USD","PEPE24478-USD","SEI-USD","TIA22861-USD","KAS-USD",
  "XMR-USD","TAO22974-USD","ENA-USD","ONDO-USD","JUP29210-USD","WIF-USD","BONK-USD","FET-USD","GALA-USD","POL28321-USD",
];
// Alias: ketik "TON" -> "TON11419-USD"
const ALIAS = {};
for (const u of UNIVERSE) { const k = u.replace(/\d*-USD$/, ""); if (!ALIAS[k]) ALIAS[k] = u; }
const PINDAI_BAGIAN = 3;
const PINDAI_CACHE_MENIT = 30;

function isiBagian(k) {
  const per = Math.ceil(UNIVERSE.length / PINDAI_BAGIAN);
  return [...new Set(UNIVERSE)].slice(k * per, (k + 1) * per);
}

async function pindaiSatu(symbol) {
  const { candles } = await getCandles(symbol);
  const I = buildIndicators(candles);
  const i = candles.length - 1;
  const s = signalAt(I, i);
  const kemarin = signalAt(I, i - 1);
  const price = candles[i].c;
  const lv = levels(s.sinyal, price);
  return {
    koin: symbol,
    tgl: tgl(candles[i].t),
    harga: r2(price),
    perubahan: pct((price / candles[i - 1].c - 1) * 100),
    skor: s.skor,
    sinyal: s.sinyal,
    baru: s.sinyal === "BUY" && kemarin.sinyal !== "BUY",
    rsi: r2(I.rsi[i]),
    rasio_volume: r2(s.volRatio),
    target_profit: lv.target_profit,
    stop_loss: lv.stop_loss,
  };
}

async function pindaiBagian(env, k, paksa = false) {
  if (!env.PAPER) throw new Error("KV namespace PAPER belum dipasang");
  const kunci = "scan:" + k;
  if (!paksa) {
    const lama = await env.PAPER.get(kunci, "json");
    if (lama && Date.now() - Date.parse(lama.waktu) < PINDAI_CACHE_MENIT * 60000) return { ...lama, dari_cache: true };
  }
  const daftar = isiBagian(k);
  const settled = await Promise.allSettled(daftar.map(pindaiSatu));
  const hasil = [];
  let gagal = 0;
  settled.forEach((h) => (h.status === "fulfilled" ? hasil.push(h.value) : gagal++));
  const data = { bagian: k, waktu: new Date().toISOString(), dipindai: hasil.length, gagal, hasil };
  await env.PAPER.put(kunci, JSON.stringify(data));
  return data;
}

async function pindaiBaca(env) {
  if (!env.PAPER) throw new Error("KV namespace PAPER belum dipasang");
  const bagian = await Promise.all(Array.from({ length: PINDAI_BAGIAN }, (_, k) => env.PAPER.get("scan:" + k, "json")));
  const ada = bagian.filter(Boolean);
  return { ada, semua: ada.flatMap((b) => b.hasil) };
}

async function pindaiGabung(env) {
  const { ada, semua } = await pindaiBaca(env);
  const naik = semua
    .filter((x) => x.sinyal === "BUY")
    .sort((a, b) => b.skor - a.skor || b.rasio_volume - a.rasio_volume);
  return {
    jumlah_dipindai: semua.length,
    bagian_terisi: ada.length + " dari " + PINDAI_BAGIAN,
    data_terlama: ada.length ? ada.map((b) => b.waktu).sort()[0] : null,
    jumlah_potensi_naik: naik.length,
    kode: naik.map((x) => x.koin),
    potensi_naik: naik,
    catatan:
      "Potensi naik = sinyal BELI dari indikator teknikal (MA, MACD, RSI, Bollinger, volume), bukan ramalan. " +
      "Sinyal ini disalin dari versi koin dan belum terbukti untuk kripto: cek /api/akurasi dan /api/uji-arah dulu. " +
      "Cakupan: " + [...new Set(UNIVERSE)].length + " koin besar, bukan seluruh pasar. Kripto sangat fluktuatif. Bukan nasihat keuangan.",
  };
}

// ---------- Paper trading khusus pemindai (uang virtual) ----------
// Aturan: sinyal yang BARU jadi BELI -> masuk di HARGA BUKA hari berikutnya (bukan harga penutupan sinyal, supaya realistis).
// Maks 10 posisi, tiap posisi 1/10 modal. Keluar: stop-loss -SL, target +TP, sinyal JUAL, atau MAKS_HARI. Biaya PAPER_BIAYA per transaksi.
// Pembanding: buy and hold bobot sama atas semua koin yang dipindai sejak tanggal mulai.
const PP_SLOT = 10;
const BIAYA_BAWAAN = 0.002; // 0,2% per transaksi (ubah lewat env PAPER_BIAYA sesuai biaya bursa kripto Anda)

function ppBar(pos, bar, skor, penuh) {
  if (bar.l <= pos.sl) return { exit: Math.min(pos.sl, bar.o), alasan: "stop-loss" };
  if (bar.h >= pos.tp) return { exit: Math.max(pos.tp, bar.o), alasan: "target profit" };
  if (penuh) {
    if (skor <= -3) return { exit: bar.c, alasan: "sinyal JUAL" };
    if (pos.hari >= MAKS_HARI) return { exit: bar.c, alasan: "batas " + MAKS_HARI + " hari" };
  }
  return null;
}

function ppTutup(st, sym, pos, exit, alasan, tglKeluar) {
  const terima = pos.unit * exit * (1 - st.biaya);
  st.kas += terima;
  const h = (terima / pos.modal - 1) * 100;
  st.n++;
  if (h > 0) st.menang++;
  st.transaksi.push({ koin: sym, masuk: pos.tgl, keluar: tglKeluar, harga_masuk: r2(pos.e), harga_keluar: r2(exit), hasil_persen: r2(h), alasan });
  if (st.transaksi.length > 100) st.transaksi.shift();
  delete st.pos[sym];
}

function ppProses(st, sym, d, now) {
  const pos = st.pos[sym];
  if (!pos) return;
  for (let i = 0; i < d.candles.length; i++) {
    const bar = d.candles[i], t = tgl(bar.t);
    if (t <= pos.terakhir || !paperBarSelesai(t, now)) continue;
    pos.hari++;
    pos.terakhir = t;
    pos.harga = bar.c;
    const k = ppBar(pos, bar, d.skor[i], true);
    if (k) { ppTutup(st, sym, pos, k.exit, k.alasan, t); return; }
  }
}

function ppNilai(st, hargaSkrg) {
  let nilai = st.kas;
  for (const s of Object.keys(st.pos)) nilai += st.pos[s].unit * st.pos[s].harga;
  let jml = 0, n = 0;
  for (const s of Object.keys(st.bh0)) if (hargaSkrg[s]) { jml += hargaSkrg[s] / st.bh0[s]; n++; }
  return { nilai: r2(nilai), bh: r2(st.modal * (1 - st.biaya) * (n ? jml / n : 1)), n_bh: n };
}

async function pindaiPaperJalankan(env, now = new Date()) {
  if (!env.PAPER) throw new Error("KV namespace PAPER belum dipasang");
  const b = await pindaiBaca(env);
  if (!b.semua.length) throw new Error("Belum ada data pindai. Jalankan pemindaian dulu.");
  const hargaSkrg = {};
  b.semua.forEach((x) => (hargaSkrg[x.koin] = x.harga));
  let st = await env.PAPER.get("pp_state", "json");
  cekMataUang(st);
  const baru = !st;
  if (baru) {
    const modal = Number(env.PAPER_MODAL) > 0 ? Number(env.PAPER_MODAL) : QUOTE === "IDR" ? 10000000 : 10000;
    const bi = env.PAPER_BIAYA != null && env.PAPER_BIAYA !== "" ? Number(env.PAPER_BIAYA) : BIAYA_BAWAAN;
    st = { versi: 1, mata_uang: QUOTE, mulai: now.toISOString().slice(0, 10), modal, biaya: bi >= 0 && bi < 0.05 ? bi : BIAYA_BAWAAN, slot: modal / PP_SLOT,
      kas: modal, pos: {}, tunda: [], sinyalTerakhir: {}, dilewati: 0, n: 0, menang: 0, transaksi: [], bh0: { ...hargaSkrg }, riwayat: [] };
  }
  const perlu = [...new Set([...Object.keys(st.pos), ...st.tunda.map((q) => q.koin)])];
  const settled = await Promise.allSettled(
    perlu.map(async (s) => {
      const { candles } = await getCandles(s);
      return { s, candles, skor: skorSeries(buildIndicators(candles), candles.length) };
    })
  );
  const data = {};
  settled.forEach((h) => { if (h.status === "fulfilled") data[h.value.s] = h.value; });

  // 1) posisi terbuka: proses bar harian yang baru selesai
  for (const s of Object.keys(st.pos)) if (data[s]) ppProses(st, s, data[s], now);

  // 2) antrean masuk: isi di harga buka bar pertama setelah tanggal sinyal
  const sisa = [];
  st.tunda.sort((a, b2) => b2.skor - a.skor || b2.rasio - a.rasio);
  for (const q of st.tunda) {
    const d = data[q.koin];
    if (!d) { if (now - Date.parse(q.tgl) <= 5 * 86400000) sisa.push(q); continue; }
    let j = -1;
    for (let i = 0; i < d.candles.length; i++) {
      const t = tgl(d.candles[i].t);
      if (t > q.tgl && paperBarSelesai(t, now)) { j = i; break; }
    }
    if (j < 0) { sisa.push(q); continue; }
    if (st.pos[q.koin] || Object.keys(st.pos).length >= PP_SLOT || st.kas < st.slot * 0.999) { st.dilewati++; continue; }
    const bar = d.candles[j];
    const pos = { e: bar.o, unit: (st.slot * (1 - st.biaya)) / bar.o, modal: st.slot, tgl: tgl(bar.t), hari: 0, tp: bar.o * (1 + TP), sl: bar.o * (1 - SL), terakhir: tgl(bar.t), harga: bar.c };
    st.kas -= st.slot;
    st.pos[q.koin] = pos;
    const k = ppBar(pos, bar, 0, false);
    if (k) ppTutup(st, q.koin, pos, k.exit, k.alasan, tgl(bar.t));
    else ppProses(st, q.koin, d, now);
  }
  st.tunda = sisa;

  // 3) sinyal baru hari ini -> antrean (masuk besok di harga buka)
  const kandidat = b.semua
    .filter((x) => x.sinyal === "BUY" && x.baru && x.tgl && st.sinyalTerakhir[x.koin] !== x.tgl && !st.pos[x.koin] && !st.tunda.some((q) => q.koin === x.koin))
    .sort((a, b2) => b2.skor - a.skor || b2.rasio_volume - a.rasio_volume)
    .slice(0, PP_SLOT);
  for (const x of kandidat) {
    st.tunda.push({ koin: x.koin, tgl: x.tgl, skor: x.skor, rasio: x.rasio_volume, harga: x.harga });
    st.sinyalTerakhir[x.koin] = x.tgl;
  }

  const v = ppNilai(st, hargaSkrg);
  const titik = { tgl: now.toISOString().slice(0, 10), nilai: v.nilai, bh: v.bh };
  const akhir = st.riwayat[st.riwayat.length - 1];
  if (akhir && akhir.tgl === titik.tgl) st.riwayat[st.riwayat.length - 1] = titik;
  else st.riwayat.push(titik);
  if (st.riwayat.length > 500) st.riwayat.shift();
  st.hargaTerakhir = hargaSkrg;
  await env.PAPER.put("pp_state", JSON.stringify(st));
  return { baru, status: ppStatus(st) };
}

function ppStatus(st) {
  const v = ppNilai(st, st.hargaTerakhir || st.bh0);
  const hari = st.riwayat.length;
  const dd = (k) => r2(maksDrawdown([st.modal, ...st.riwayat.map((x) => x[k])]));
  return {
    mulai: st.mulai,
    modal: st.modal,
    biaya_persen: r2(st.biaya * 100),
    jumlah_hari_data: hari,
    strategi: [
      { nama: "Pemindai potensi naik (maks " + PP_SLOT + " posisi)", nilai: v.nilai, return_persen: r2((v.nilai / st.modal - 1) * 100), drawdown_persen: dd("nilai"), jumlah_transaksi: st.n, win_rate_persen: st.n ? r2((st.menang / st.n) * 100) : null },
      { nama: "Buy and hold " + v.n_bh + " koin (bobot sama)", nilai: v.bh, return_persen: r2((v.bh / st.modal - 1) * 100), drawdown_persen: dd("bh"), jumlah_transaksi: 0, win_rate_persen: null },
    ],
    kas: r2(st.kas),
    posisi: Object.keys(st.pos).map((s) => {
      const p = st.pos[s];
      return { koin: s, masuk: p.tgl, harga_masuk: r2(p.e), harga_kini: r2(p.harga), untung_persen: r2((p.harga / p.e - 1) * 100), hari: p.hari };
    }),
    antrean_masuk_besok: st.tunda.map((q) => ({ koin: q.koin, tanggal_sinyal: q.tgl, skor: q.skor })),
    dilewati_slot_penuh: st.dilewati,
    transaksi_terakhir: [...st.transaksi].reverse().slice(0, 15),
    catatan:
      (hari < 60 ? "Data baru " + hari + " hari: terlalu sedikit untuk menyimpulkan apa pun, tunggu minimal 3 bulan (idealnya 6). " : "") +
      "Masuk di harga buka hari setelah sinyal, uang virtual, biaya " + r2(st.biaya * 100) + "% per transaksi, tanpa slippage dan pajak. Hasil masa lalu tidak menjamin hasil masa depan. " + CATATAN,
  };
}

function ppTeks(s) {
  return (
    "\n\n🧪 <b>Paper pemindai kripto</b> (sejak " + s.mulai + ")\n" +
    s.strategi.map((x) => esc(x.nama) + ": " + x.return_persen + "%").join("\n") +
    "\nPosisi terbuka: " + s.posisi.length + (s.antrean_masuk_besok.length ? " | masuk besok: " + s.antrean_masuk_besok.map((q) => q.koin).join(", ") : "")
  );
}

async function pindaiTelegram(env, tambahan = "") {
  const g = await pindaiGabung(env);
  if (g.bagian_terisi !== PINDAI_BAGIAN + " dari " + PINDAI_BAGIAN) return "bagian pindai belum lengkap";
  const lama = (await env.PAPER.get("pindai_buy_lama", "json")) || [];
  await env.PAPER.put("pindai_buy_lama", JSON.stringify(g.kode));
  if (!g.kode.length) {
    return kirimTelegram(env, "🔎 <b>Pemindai kripto</b>\nHari ini tidak ada koin dengan sinyal BELI dari " + g.jumlah_dipindai + " yang dipindai." + tambahan);
  }
  const baris = g.potensi_naik.slice(0, 15).map((x) => {
    return (lama.includes(x.koin) ? "" : "🆕 ") + "<b>" + kodeKoin(x.koin) + "</b> " + uang(x.harga) + " (" + x.perubahan + "%) skor " + x.skor +
      "\n   JUAL untung " + uang(x.target_profit) + " | JUAL rugi " + uang(x.stop_loss);
  });
  const lebih = g.kode.length > 15 ? "\nLainnya: " + g.kode.slice(15).map(kodeKoin).join(", ") : "";
  return kirimTelegram(
    env,
    "🚀 <b>Kripto potensi naik (" + g.kode.length + " dari " + g.jumlah_dipindai + " koin)</b>\n" +
      baris.join("\n") + lebih +
      "\n\n<i>Sinyal teknikal, bukan ramalan. Bukan nasihat keuangan.</i>" + tambahan
  );
}

// ---------- Dashboard ----------
const HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trading AI Kripto</title>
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
<h1>Trading AI Kripto</h1>
<div class="mut">Analisis indikator otomatis, pasar 24/7, candle harian ditutup 07:00 WIB. Kripto sangat fluktuatif. Bukan nasihat keuangan dan bukan jaminan keuntungan.</div>
<form id="f"><input id="q" placeholder="Kode koin, mis. BTC atau SOL" maxlength="20"><button>Analisis</button></form>
<div id="scan" class="papan"></div>
<div id="papan" class="papan"></div>
<div id="list" class="grid"></div>
<div style="margin:12px 0;display:flex;gap:8px;flex-wrap:wrap"><button id="bt" type="button" class="sec">Backtest semua watchlist</button><button id="ut" type="button" class="sec">Uji pengaturan (latih/uji)</button><button id="pt" type="button" class="sec">Paper trading</button><button id="ua" type="button" class="sec">Uji sinyal terbalik</button><button id="pp" type="button" class="sec">Paper pemindai</button></div>
<div id="detail"></div>
<script>
var $=function(s){return document.querySelector(s)};
var CUR="__CUR__";
function kd(s){return String(s).replace(/[0-9]*-USD$/,"")}
function uang(v){if(v==null)return"-";var a=Math.abs(v);return CUR+(a>=1000?Math.round(v).toLocaleString("id-ID"):a>=1?v.toFixed(2):Number(v.toPrecision(4)))}
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
function api(p){return fetch(p).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Gagal memuat");return j})})}
function cls(s){return s==="BUY"?"buy":s==="SELL"?"sell":"hold"}
function kv(parent,label,val){var d=el("div");d.appendChild(el("small",null,label));d.appendChild(el("span",null,val==null?"-":String(val)));parent.appendChild(d)}
function papan(list){
  var b=$("#papan");b.textContent="";
  b.appendChild(el("h2",null,"Papan sinyal"));
  var g={BUY:[],SELL:[],HOLD:[]};
  list.forEach(function(x){if(!x.error&&g[x.sinyal])g[x.sinyal].push(kd(x.koin))});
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
      c.appendChild(el("div","sym",kd(x.koin)));
      if(x.error){c.appendChild(el("div","err",x.error));box.appendChild(c);return}
      c.appendChild(el("div","px",uang(x.harga)));
      c.appendChild(el("span","b "+cls(x.sinyal),x.aksi));
      c.onclick=function(){show(x.koin)};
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
    s.appendChild(svgel("text",{x:W-R+4,y:y+4,fill:"#8b98a5","font-size":11},uang(v)));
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
      s.appendChild(svgel("text",{x:L+4,y:Y(z[0])-4,fill:z[1],"font-size":11},z[2]+" "+uang(z[0])));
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
  s.appendChild(svgel("text",{x:W-R+4,y:Y(last.c)+4,fill:"#000","font-size":11,"font-weight":700},uang(last.c)));
  return s;
}
function jt(v){return v>=1e9?(v/1e9).toFixed(2)+" miliar":v>=1e6?(v/1e6).toFixed(1)+" jt":v>=1e3?(v/1e3).toFixed(0)+" rb":String(v)}
function batang(vl){
  var W=720,H=170,L=8,R=8,T=10,B=22,pts=vl.titik,n=pts.length,mx=0;
  pts.forEach(function(p){if(p.total>mx)mx=p.total});
  var s=svgel("svg",{viewBox:"0 0 "+W+" "+H,width:"100%","font-family":"system-ui,sans-serif"});
  var bw=(W-L-R)/n,tinggi=H-T-B;
  pts.forEach(function(p,i){
    var x=L+i*bw+bw*0.15,w=bw*0.7,hb=tinggi*p.beli/mx,hj=tinggi*p.jual/mx;
    s.appendChild(svgel("rect",{x:x,y:T+tinggi-hb-hj,width:w,height:hj,fill:"#ef4444"}));
    s.appendChild(svgel("rect",{x:x,y:T+tinggi-hb,width:w,height:hb,fill:"#22c55e"}));
  });
  s.appendChild(svgel("line",{x1:L,x2:W-R,y1:T+tinggi,y2:T+tinggi,stroke:"#263241"}));
  [0,Math.floor((n-1)/2),n-1].forEach(function(i,j){
    s.appendChild(svgel("text",{x:L+i*bw+bw/2,y:H-6,fill:"#8b98a5","font-size":11,"text-anchor":j===0?"start":j===2?"end":"middle"},pts[i].t.slice(5)));
  });
  return s;
}
function persenBar(pb){
  var w=el("div");w.style.cssText="display:flex;height:26px;border-radius:8px;overflow:hidden;margin:8px 0;font-size:12px;font-weight:700;color:#000";
  var a=el("div",null,"Beli "+pb+"%");a.style.cssText="background:#22c55e;width:"+pb+"%;padding:4px 8px;white-space:nowrap;overflow:hidden";
  var b=el("div",null,"Jual "+(Math.round((100-pb)*100)/100)+"%");b.style.cssText="background:#ef4444;flex:1;padding:4px 8px;text-align:right;white-space:nowrap;overflow:hidden";
  w.appendChild(a);w.appendChild(b);return w;
}
function panelVolume(v){
  var p=el("div","panel");p.appendChild(el("h2",null,"Volume beli vs jual (estimasi, 20 hari)"));
  p.appendChild(el("div","aksi "+v.tekanan_20.kelas,v.tekanan_20.label));
  p.appendChild(persenBar(v.hari20.persen_beli));
  var g=el("div","kv");
  kv(g,"Volume beli (20 hari)",jt(v.hari20.beli));kv(g,"Volume jual (20 hari)",jt(v.hari20.jual));
  kv(g,"Rasio beli : jual",v.hari20.rasio_beli_per_jual);
  kv(g,"5 hari terakhir",v.hari5.persen_beli+"% beli ("+v.tekanan_5.label+")");
  kv(g,"Volume hari terakhir",jt(v.volume_terakhir)+" ("+v.rasio_volume_terakhir_vs_rata2+"x rata-rata)");
  kv(g,"Perubahan tekanan",v.arah_perubahan);
  p.appendChild(g);
  p.appendChild(batang(v));
  var l=el("div","mut");
  [["#22c55e","Estimasi volume beli"],["#ef4444","Estimasi volume jual"]].forEach(function(x){var b=el("span",null,"● ");b.style.color=x[0];l.appendChild(b);l.appendChild(el("span",null,x[1]+"  "))});
  p.appendChild(l);
  p.appendChild(el("div","mut","Tinggi batang = total volume harian (30 hari). "+v.catatan));
  return p;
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
  Promise.all([api("/api/analisis?symbol="+s),api("/api/backtest?symbol="+s),api("/api/grafik?symbol="+s).catch(function(){return null}),api("/api/akurasi?symbol="+s).catch(function(){return null}),api("/api/volume?symbol="+s).catch(function(){return null})]).then(function(r){
    var a=r[0],b=r[1],gf=r[2],ak=r[3],vl=r[4];d.textContent="";
    var p=el("div","panel");
    p.appendChild(el("h2",null,a.koin+" - "+a.nama));
    p.appendChild(el("div","aksi "+cls(a.sinyal),"AKSI: "+a.aksi));
    p.appendChild(el("div",null,a.aksi_detail));
    p.appendChild(el("span","b "+cls(a.sinyal),a.sinyal+" (skor "+a.skor+")"));
    var g=el("div","kv");
    kv(g,"Harga",uang(a.harga));kv(g,"Perubahan 24 jam (harian)",a.perubahan_hari_persen+"%");
    kv(g,"MA20",a.MA20);kv(g,"MA50",a.MA50);kv(g,"RSI14",a.RSI14);kv(g,"MACD histogram",a.macd.histogram);
    kv(g,"Target profit",uang(a.target_profit));kv(g,"Stop loss",uang(a.stop_loss));
    p.appendChild(g);
    p.appendChild(el("div","mut","Posisi: "+a.arah+" | data s.d. "+a.tanggal_data));
    var ul=el("ul");a.alasan.forEach(function(t){ul.appendChild(el("li",null,t))});p.appendChild(ul);
    d.appendChild(p);
    if(gf&&gf.titik&&gf.titik.length>5){
      var cp=el("div","panel");cp.appendChild(el("h2",null,"Grafik "+gf.koin+" ("+gf.hari+" hari terakhir)"));
      cp.appendChild(chart(gf));cp.appendChild(legenda());
      cp.appendChild(el("div","mut","Label BELI/JUAL muncul di hari sinyal berubah. Garis putus-putus hijau/merah = target profit dan stop loss saat sinyal BELI. "+gf.penanda.length+" perubahan sinyal dalam periode ini. Bukan nasihat keuangan."));
      d.appendChild(cp);
    }
    if(vl&&vl.titik&&vl.titik.length>5)d.appendChild(panelVolume(vl));
    if(ak){
      var ap=el("div","panel");ap.appendChild(el("h2",null,"Akurasi sinyal 1 bulan ("+ak.horizon_hari+" hari)"));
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
  var d=$("#detail");d.textContent="Menjalankan backtest semua koin...";
  api("/api/backtest-banyak").then(function(r){
    d.textContent="";
    var p=el("div","panel");p.appendChild(el("h2",null,"Backtest watchlist (2 tahun)"));
    var rows=r.hasil.map(function(x){return x.error?[x.koin,x.error]:[x.koin,x.jumlah_transaksi,x.win_rate_persen+"%",x.total_return_persen+"%",x.buy_and_hold_persen+"%",x.max_drawdown_persen+"%"]});
    p.appendChild(tabel(["Koin","Trx","Win rate","Return","Buy and hold","Drawdown"],rows));
    var s=r.ringkasan;
    p.appendChild(el("div","mut","Rata-rata return strategi "+s.rata2_return+"% vs buy and hold "+s.rata2_buy_and_hold+"%. Mengalahkan buy and hold: "+s.mengalahkan_buy_and_hold+" dari "+s.jumlah_koin+" koin."));
    p.appendChild(el("div","mut",r.catatan));
    d.appendChild(p);
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
function uji(){
  var d=$("#detail");d.textContent="Menguji kombinasi pengaturan...";
  api("/api/optimasi").then(function(r){
    d.textContent="";
    var p=el("div","panel");p.appendChild(el("h2",null,"Uji pengaturan (latih 60% / uji 40%)"));
    p.appendChild(el("div","mut","Latih: "+r.periode.latih+" | Uji: "+r.periode.uji+" | "+r.periode.jumlah_koin+" koin"));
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
    p.appendChild(el("div","mut","Mulai "+r.mulai+" | data s.d. "+r.data_sampai+" ("+r.jumlah_hari_data+" hari) | modal "+uang(r.modal)+" | biaya "+r.biaya_persen+"% per transaksi | "+r.koin.map(kd).join(", ")));
    p.appendChild(tabel(["Strategi","Nilai","Return","Drawdown","Trx","Win rate"],r.strategi.map(function(x){return [x.nama,uang(x.nilai),x.return_persen+"%",x.drawdown_persen+"%",x.jumlah_transaksi,x.win_rate_persen==null?"-":x.win_rate_persen+"%"]})));
    if(r.posisi.length){p.appendChild(el("h2",null,"Posisi terbuka"));p.appendChild(tabel(["Strategi","Koin","Masuk","Harga masuk","Harga kini","Untung","Hari"],r.posisi.map(function(x){return [x.strategi,x.koin,x.masuk,x.harga_masuk,x.harga_kini,x.untung_persen+"%",x.hari]})))}
    if(r.transaksi_terakhir.length){p.appendChild(el("h2",null,"Transaksi terakhir"));p.appendChild(tabel(["Strategi","Koin","Masuk","Keluar","Hasil","Alasan"],r.transaksi_terakhir.map(function(x){return [x.strategi,x.koin,x.masuk,x.keluar,x.hasil_persen+"%",x.alasan]})))}
    p.appendChild(el("div","mut",r.catatan));
    d.appendChild(p);
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
function ujiArah(){
  var d=$("#detail");d.textContent="Menguji arah sinyal (ikut vs terbalik)...";
  api("/api/uji-arah").then(function(r){
    d.textContent="";
    var p=el("div","panel");p.appendChild(el("h2",null,"Uji sinyal: ikut vs terbalik ("+r.horizon_hari+" hari)"));
    var pc=function(v){return v==null?"-":v+"%"};
    var rows=r.hasil.map(function(x){return x.error?[x.koin,x.error]:[x.koin,x.latih.jumlah_sinyal,pc(x.latih.akurasi_ikut_persen),pc(x.latih.selisih_persen),x.uji.jumlah_sinyal,pc(x.uji.akurasi_ikut_persen),pc(x.uji.selisih_persen)]});
    rows.push(["SEMUA",r.gabungan.latih.jumlah_sinyal,pc(r.gabungan.latih.akurasi_ikut_persen),pc(r.gabungan.latih.selisih_persen),r.gabungan.uji.jumlah_sinyal,pc(r.gabungan.uji.akurasi_ikut_persen),pc(r.gabungan.uji.selisih_persen)]);
    p.appendChild(tabel(["Koin","Sinyal latih","Akurasi ikut (latih)","Selisih latih","Sinyal uji","Akurasi ikut (uji)","Selisih uji"],rows));
    p.appendChild(el("div",null,r.kesimpulan));
    p.appendChild(el("div","mut",r.cara_membaca));
    p.appendChild(el("div","mut",r.catatan));
    d.appendChild(p);
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
function scanTampil(r,status){
  var b=$("#scan");b.textContent="";
  b.appendChild(el("h2",null,"Pemindai potensi naik"));
  if(!r.jumlah_dipindai){b.appendChild(el("div","mut","Belum ada data pindai. Ketuk Pindai sekarang (sekitar 1 menit)."))}
  else{
    var h=el("div","pr");h.appendChild(el("span","b buy","NAIK"));
    if(!r.kode.length)h.appendChild(el("span",null,"Tidak ada sinyal BELI dari "+r.jumlah_dipindai+" koin"));
    r.kode.forEach(function(k){var s=el("span","b buy",kd(k));s.style.cssText="margin:2px 4px 2px 0;cursor:pointer;display:inline-block";s.onclick=function(){show(k)};h.appendChild(s)});
    b.appendChild(h);
    if(r.potensi_naik.length){
      var sc=el("div","sc");
      sc.appendChild(tabel(["Kode","Harga","Hari ini","Skor","RSI","Volume","Baru"],r.potensi_naik.slice(0,20).map(function(x){return [kd(x.koin),uang(x.harga),x.perubahan+"%",x.skor,x.rsi,x.rasio_volume+"x",x.baru?"ya":"-"]})));
      b.appendChild(sc);
    }
    b.appendChild(el("div","mut","Dipindai "+r.jumlah_dipindai+" koin, bagian terisi "+r.bagian_terisi+", data terlama "+(r.data_terlama||"-").slice(0,16).replace("T"," ")+" UTC. Ketuk kode untuk melihat grafik."));
  }
  var bt=el("button","sec","Pindai sekarang");bt.type="button";bt.style.marginTop="8px";bt.onclick=scanJalan;b.appendChild(bt);
  if(status)b.appendChild(el("div","mut",status));
  b.appendChild(el("div","mut",r.catatan||"Potensi naik = sinyal BELI dari indikator, bukan ramalan. Bukan nasihat keuangan."));
}
function scanMuat(status){api("/api/pindai").then(function(r){scanTampil(r,status)}).catch(function(e){var b=$("#scan");b.textContent="";b.appendChild(el("div","err",e.message))})}
function scanJalan(){
  var k=0,n=3;
  function lanjut(){
    if(k>=n){scanMuat("Selesai memindai.");return}
    var b=$("#scan");var t=b.querySelector(".scanst");if(!t){t=el("div","mut scanst");b.appendChild(t)}
    t.textContent="Memindai bagian "+(k+1)+" dari "+n+"...";
    api("/api/pindai?bagian="+k).then(function(){k++;lanjut()}).catch(function(e){t.textContent="Gagal: "+e.message})
  }
  lanjut();
}
function paperPindai(){
  var d=$("#detail");d.textContent="Memuat paper pemindai...";
  api("/api/pindai/paper").then(function(r){
    d.textContent="";
    var p=el("div","panel");p.appendChild(el("h2",null,"Paper pemindai (uang virtual)"));
    if(r.belum_mulai){p.appendChild(el("div",null,r.petunjuk));d.appendChild(p);return}
    p.appendChild(el("div","mut","Mulai "+r.mulai+" | "+r.jumlah_hari_data+" hari data | modal "+uang(r.modal)+" | biaya "+r.biaya_persen+"% per transaksi | kas "+uang(r.kas)));
    p.appendChild(tabel(["Strategi","Nilai","Return","Drawdown","Trx","Win rate"],r.strategi.map(function(x){return [x.nama,uang(x.nilai),x.return_persen+"%",x.drawdown_persen+"%",x.jumlah_transaksi,x.win_rate_persen==null?"-":x.win_rate_persen+"%"]})));
    if(r.antrean_masuk_besok.length){p.appendChild(el("div",null,"Masuk besok di harga buka: "+r.antrean_masuk_besok.map(function(q){return q.koin}).join(", ")))}
    if(r.posisi.length){p.appendChild(el("h2",null,"Posisi terbuka"));p.appendChild(tabel(["Koin","Masuk","Harga masuk","Harga kini","Untung","Hari"],r.posisi.map(function(x){return [x.koin,x.masuk,x.harga_masuk,x.harga_kini,x.untung_persen+"%",x.hari]})))}
    if(r.transaksi_terakhir.length){p.appendChild(el("h2",null,"Transaksi terakhir"));p.appendChild(tabel(["Koin","Masuk","Keluar","Hasil","Alasan"],r.transaksi_terakhir.map(function(x){return [x.koin,x.masuk,x.keluar,x.hasil_persen+"%",x.alasan]})))}
    p.appendChild(el("div","mut",r.catatan));
    d.appendChild(p);
  }).catch(function(e){d.textContent="";d.appendChild(el("div","err",e.message))});
}
$("#bt").onclick=backtestAll;$("#ut").onclick=uji;$("#pt").onclick=paper;$("#ua").onclick=ujiArah;$("#pp").onclick=paperPindai;
$("#f").onsubmit=function(e){e.preventDefault();var s=$("#q").value.trim().toUpperCase();if(s)show(s)};
loadList();setInterval(loadList,300000);scanMuat();
</script></body></html>`;

// ---------- Router ----------
export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    aturMataUang(env);
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/") {
        const wantsHtml =
          (req.headers.get("accept") || "").includes("text/html") && url.searchParams.get("format") !== "json";
        if (wantsHtml) return new Response(HTML.replace("__CUR__", CUR()), { headers: { "content-type": "text/html; charset=utf-8" } });
        const sym = validSymbol(url.searchParams.get("symbol")) || "BTC-USD";
        return json(await analyze(sym));
      }

      if (path === "/api/analisis") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=BTC atau ?symbol=ETH-USD" }, 400);
        return json(await analyze(sym));
      }

      if (path === "/api/grafik") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=BTC atau ?symbol=ETH-USD" }, 400);
        return json(await grafik(sym));
      }

      if (path === "/api/volume") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=BTC atau ?symbol=ETH-USD" }, 400);
        return json(await tekananVolume(sym));
      }

      if (path === "/api/pindai/paper") {
        if (!env.PAPER) return json({ error: "KV namespace PAPER belum dipasang." }, 503);
        const st = await env.PAPER.get("pp_state", "json");
        if (!st) return json({ belum_mulai: true, petunjuk: "Paper pemindai mulai otomatis pada cron berikutnya (sekitar 07:50 WIB), atau buka /api/pindai/paper/jalankan?key=ADMIN_KEY setelah pemindaian selesai." });
        return json(ppStatus(st));
      }

      if (path === "/api/pindai/paper/jalankan" || path === "/api/pindai/paper/reset") {
        if (!env.ADMIN_KEY || url.searchParams.get("key") !== env.ADMIN_KEY) return json({ error: "Tidak diizinkan" }, 401);
        if (!env.PAPER) return json({ error: "KV namespace PAPER belum dipasang" }, 503);
        if (path.endsWith("/reset")) {
          await env.PAPER.delete("pp_state");
          return json({ reset: true });
        }
        return json((await pindaiPaperJalankan(env)).status);
      }

      if (path === "/api/pindai") {
        if (!env.PAPER) return json({ error: "KV namespace PAPER belum dipasang. Lihat petunjuk di README." }, 503);
        const b = url.searchParams.get("bagian");
        if (b != null) {
          const k = Number(b);
          if (!Number.isInteger(k) || k < 0 || k >= PINDAI_BAGIAN) return json({ error: "Parameter bagian harus 0 sampai " + (PINDAI_BAGIAN - 1) }, 400);
          const d = await pindaiBagian(env, k);
          return json({ bagian: k, dipindai: d.dipindai, gagal: d.gagal, dari_cache: !!d.dari_cache, waktu: d.waktu });
        }
        return json(await pindaiGabung(env));
      }

      if (path === "/api/uji-arah") {
        return json(await ujiArah(getSymbols(env, url)));
      }

      if (path === "/api/akurasi") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=BTC atau ?symbol=ETH-USD" }, 400);
        return json(await akurasi(sym));
      }

      if (path === "/api/backtest") {
        const sym = validSymbol(url.searchParams.get("symbol"));
        if (!sym) return json({ error: "Parameter symbol tidak valid. Contoh: ?symbol=BTC atau ?symbol=ETH-USD" }, 400);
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
          h.status === "fulfilled" ? h.value : { koin: symbols[i], error: h.reason.message }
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
    aturMataUang(env);
    // Cron pemindai: menit 35, 40, 45 = bagian 0, 1, 2. Menit 50: paper trading pemindai + kirim daftar potensi naik ke Telegram.
    const menit = String(event.cron || "").split(" ")[0];
    const bagianCron = { "35": 0, "40": 1, "45": 2 }[menit];
    if (bagianCron !== undefined) {
      ctx.waitUntil(pindaiBagian(env, bagianCron, true).catch(() => null));
      return;
    }
    if (menit === "50") {
      ctx.waitUntil(
        (async () => {
          let tambahan = "";
          try {
            tambahan = ppTeks((await pindaiPaperJalankan(env)).status);
          } catch (e) {
            tambahan = "\n\n🧪 Paper pemindai gagal: " + esc(e.message);
          }
          try {
            await pindaiTelegram(env, tambahan);
          } catch (e) {
            await kirimTelegram(env, "🔎 Pemindai gagal: " + esc(e.message));
          }
        })()
      );
      return;
    }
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

export { pindaiPaperJalankan, ppStatus, ppTeks, pindaiBaca, pindaiSatu, pindaiBagian, pindaiGabung, pindaiTelegram, UNIVERSE, isiBagian, tekananVolume, hitungTekanan, ujiArah, akurasi, hitungAkurasi, grafik, aksiInfo, sinyalBerubah, sma, ema, rsi, bollinger, buildIndicators, signalAt, levels, backtest, validSymbol, skorSeries, fastBacktest, BASE, trendBacktest, buyHoldStat, paperLangkah, paperJalankan, paperStatus, paperNilai };
