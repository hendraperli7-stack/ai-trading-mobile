# Aset Kripto (Cloudflare Worker `aset-kripto`)

Versi kripto dari `trading-ai-api` (saham AS). Rute, dashboard, backtest, uji pengaturan, paper trading, pemindai, dan notifikasi Telegram sama persis. Yang berbeda hanya bagian yang memang harus berbeda untuk kripto.

## Apa yang berubah dibanding versi saham

| Bagian | Saham AS | Kripto |
|---|---|---|
| Watchlist bawaan | NVDA, AAPL, MSFT, TSLA, AMZN | BTC, ETH, SOL, BNB, XRP |
| Target / stop-loss | +5% / -3% | +10% / -5% (kripto lebih fluktuatif) |
| Batas lama posisi | 20 hari bursa | 28 hari (pasar buka 7 hari seminggu) |
| Horizon akurasi | 21 hari bursa | 30 hari |
| Stop strategi ikut tren | 12% | 15% |
| Candle harian selesai | 21:00 UTC (tutup bursa) | 00:00 UTC / 07:00 WIB |
| Biaya paper bawaan | 0,1% | 0,2% (ubah lewat `PAPER_BIAYA`) |
| Pemindai | 120 saham besar | 60 koin besar (tanpa stablecoin), 3 bagian x 20 |
| Pembulatan harga | 2 desimal | otomatis, misalnya PEPE 0.00001234 |
| Mata uang | USD | USD atau IDR (`MATA_UANG`) |
| Nama field JSON | `saham` | `koin` |

## Cara menulis kode koin

`BTC`, `btc`, `BTCUSDT`, `BTC-USD`, `BTC/IDR` semuanya dibaca sebagai `BTC-USD`. Koin yang kodenya bernomor di Yahoo cukup ditulis singkat, misalnya `TON` jadi `TON11419-USD` dan `SUI` jadi `SUI20947-USD`.

## Mode Rupiah (`MATA_UANG = "IDR"`)

Data tetap diambil dalam USD, lalu semua harga dikali kurs USD/IDR terbaru (`USDIDR=X`). Sinyal dan persentase tidak berubah. Harga Rupiah ini adalah perkiraan, jadi bisa sedikit berbeda dari harga di Ajaib/Indodax karena selisih kurs dan spread. Kalau `MATA_UANG` diganti setelah paper trading berjalan, worker akan menolak sampai Anda mengembalikannya atau mereset (`/api/paper/reset?key=...` dan `/api/pindai/paper/reset?key=...`).

## Cara memasang (worker terpisah dari versi saham)

1. KV `aset-kripto-PAPER` sudah dibuat dan id-nya sudah ada di `wrangler.toml`.
2. Pasang rahasia: `npx wrangler secret put ADMIN_KEY`, `TELEGRAM_TOKEN`, `TELEGRAM_CHAT_ID`. Bot Telegram yang sama boleh dipakai; pesan kripto diawali 🪙.
3. Deploy: `npx wrangler deploy`. Atau taruh folder ini di repo GitHub sendiri lalu sambungkan ke Cloudflare seperti `trading-ai-api`.
4. Mulai paper trading: buka `/api/paper/jalankan?key=ADMIN_KEY` sekali. Setelah itu cron yang menjalankannya.

## Rute

`/` dashboard, `/api/analisis?symbol=BTC`, `/api/watchlist`, `/api/grafik`, `/api/volume`, `/api/akurasi`, `/api/backtest`, `/api/backtest-banyak`, `/api/optimasi`, `/api/uji-arah`, `/api/paper`, `/api/pindai`, `/api/pindai/paper`, `/api/notify?key=`.

## Catatan penting

Aturan sinyal (MA20/MA50, MACD, RSI, Bollinger, volume) disalin dari versi saham dan **belum terbukti untuk kripto**. Jalankan `/api/akurasi`, `/api/uji-arah`, dan `/api/optimasi` dulu, lalu biarkan paper trading berjalan minimal 3 bulan sebelum memakai uang sungguhan. Bukan nasihat keuangan.
