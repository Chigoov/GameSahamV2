# Hasil perbaikan keseimbangan Game Saham

Kandidat 1.01 · plan 5 Desember 2026 · save QA terpisah. Git root `C:/Users/HYPE AMD/Downloads/VIBE CODING/GAME SAHAM`. Pengujian memakai game Standar, Rp50 juta dan waktu 48×. Perubahan lokal yang sudah ada dipertahankan.

| Masalah | Sebelum | Sesudah | Bukti |
|---|---|---|---|
| Denda pinjaman pribadi Rp7 juta | Pencairan bersih Rp6.965.000, bunga Rp12.372, denda Rp7.500 setelah 3,5 jam nyata. | Pencairan dan bunga sama. Denda Rp0 pada 3,5 jam. Setelah seluruh pokok memenuhi satu periode, denda total Rp350.000. Setelah sisa pokok Rp5 juta, periode berikutnya menambah Rp250.000. | `BalanceLoanPenaltyRegressionTest`, log baseline dan terintegrasi. |
| Risiko usaha jasa | Biaya terlihat setelah pendirian. Dalam audit, kas usaha hari ke-7 Rp2.974.000. Hari ke-30, kas pribadi Rp130.820.000 dan kekayaan bersih Rp18.794.000 dengan tunggakan Rp112.026.000. | Sebelum pendirian, perhitungan Java menampilkan gaji Rp5 juta + biaya operasi Rp1 juta per hari game, omzet contoh, dan perkiraan kekurangan kas. Rincian usaha dan laporan offline memisahkan kas serta tunggakan. Angka audit berhasil direproduksi. | `BalancePlayerJourneyTest`, `balance-evidence.json`, alur browser produksi. |
| Keluar dari kerugian usaha | Pemasukan kas pribadi bisa menyamarkan memburuknya usaha. | Setor Rp10 juta lebih awal mempertahankan operasi sementara. Pada hari ke-30 tunggakan mencapai Rp96.766.000. Setor Rp10 juta saat sudah menunggak menyisakan Rp102.026.000 pada hari ke-30. Pengajuan pailit yang lolos syarat pada hari ke-12 menghentikan operasi. Tunggakan tetap Rp22.026.000 sampai hari ke-30 setelah reload. | Tiga aksi melalui domain produksi, ledger kas dan save/reload di `BalancePlayerJourneyTest`. |
| Karier dan sponsor | Syarat promosi bercampur dengan misi. Teks sponsor menyebut hari game untuk reset klaim. | Gaji pemula Rp0, syarat berikutnya, misi siap klaim, dan catatan pembayaran gaji pertama dapat dilihat. Contoh karier mencatat gaji pertama Rp500.000 pada laporan 20 Oktober waktu game. Klaim sponsor reset pukul 00.00 WIB nyata. Rentetan tetap memakai hari game. | Skenario tanpa aktivitas, satu order, karier dengan/tanpa sponsor, kasual rugi, dua sisi tengah malam, dua klaim pada tanggal berbeda, retry/reload dan cek ledger. |

## Denda dan kompatibilitas

Periodisasi mengikuti setiap cicilan yang pokoknya tertunggak, sehingga cicilan yang baru telat menunggu 24 jamnya sendiri dan pembayaran sebagian mengurangi pokok dasar periode berikutnya. Jam yang mundur tidak memundurkan penanda periode yang sudah diproses. Save lama memakai waktu masuk kebijakan baru sebagai batas awal. Denda historis Rp7.500 dan receipt pembayaran dalam fixture legacy tetap dapat dibaca dan diputar ulang tanpa debit baru. Struktur riwayat lama tidak selalu cukup untuk menghitung selisih denda ganda per kontrak. Kompensasi retrospektif perlu keputusan dan dasar pembukuan terpisah.

## Skenario Standar

Angka di bawah dalam rupiah. Sesi pertama, hari ketujuh, dan hari ke-30 diuji melalui waktu foreground dan offline. Aksi trading uji menggunakan harga fixture dan rekonsiliasi ledger. Data lengkap memuat kas tertahan, pokok utang, saham, serta laba kotor terealisasi dan laba belum terealisasi.

| Jalur | Kas awal setelah aksi | Kas hari ke-7 | Kas hari ke-30 | Pembacaan |
|---|---:|---:|---:|---|
| Kontrol | 50.000.000 | 50.000.000 | 50.000.000 | Gaji Rp0. |
| Karier + sponsor + misi | 85.000.000 | 88.000.000 | 99.500.000 | Senior Analyst, reputasi 45. |
| Karier tanpa sponsor dan tanpa transaksi | 50.000.000 | 50.000.000 | 50.000.000 | Reputasi tetap 20, promosi buntu pada jalur ini. |
| Satu transaksi beli, misi belum diklaim | 40.986.500 | 40.986.500 | 40.986.500 | Misi Langkah Pertama di Bursa siap diklaim. |
| Aktif dan usaha | 62.464.000 | 73.464.000 | 130.820.000 | Kekayaan bersih hari ke-30 Rp18.794.000. |
| Kasual rugi lalu absen | 49.066.250 | 49.066.250 | 49.066.250 | Sesudah klaim sponsor menjadi Rp74.066.250. |

Pada kelima sektor, tiga skenario pengali permintaan 0,7/1,0/1,3 di modal minimum menghasilkan kekurangan kas pada hari ke-2 hingga ke-25. Usaha JASA mengalami kekurangan pada hari ke-6/8/10 menurut kondisi. Angka ini merupakan sensitivitas domain, bukan peramalan atau perubahan ekonomi produksi.

## Alternatif ekonomi karier untuk keputusan terpisah

Model pembanding memakai sponsor sekarang Rp25 juta. Model alternatif memakai sponsor Rp10 juta dan +10 reputasi satu kali dari aktivitas belajar yang harus diverifikasi pada rancangan lanjutan. Ini simulasi saja. Aktivitas belajar belum memberi reputasi di produksi. Misi kekayaan Rp75 juta tetap diuji di dua model.

| Kas awal | Kas hari ke-30 sekarang | Kas hari ke-30 alternatif | Dampak |
|---|---:|---:|---|
| 10.000.000 | 35.000.000 | 34.500.000 | Dari Novice Trader menjadi Senior Analyst. |
| 50.000.000 | 99.500.000 | 74.500.000 | Sama-sama Senior Analyst, misi Rp75 juta baru terpicu pada aturan sekarang di sesi pertama. |
| 250.000.000 | 299.500.000 | 338.500.000 | Tambahan reputasi bisa membuka Portfolio Manager lebih cepat dan menaikkan total gaji. |
| 49.066.250 setelah rugi | 74.066.250 | 73.566.250 | Jalur belajar membuka Senior Analyst, tetapi pemulihan kas langsung lebih kecil. |

Angka alternatif masih perlu playtest. Perubahan reputasi dapat memajukan pencapaian besar jauh lebih cepat daripada sasaran 1–3 hari nyata. Nominal ekonomi produksi tetap mengikuti keputusan yang sudah berlaku.

## Source dan pemeriksaan

- Domain pinjaman `LoanContract.java`, `InstallmentLoanManager.java`, `TradingFacade.java`. Domain usaha dan data presentasi `OperatingCompany.java`, `CompanyManager.java`, `TradingFacade.java`, `TradingWebBridge.java`. UI yang disetujui `app.js`, `index.html`, serta entri kandidat di Version.
- `Work/run-codex-jvm-check.ps1 -Tests … -OutputDirectory Artifacts/Perbaikan-Keseimbangan-2026-12-05/integrated` mengompilasi source dan menjalankan 76 pemeriksaan domain. Termasuk AON dan pelepasan reservasi, refund/penjatahan IPO, guard pembaruan paket USD, batas 24 jam, dua reload, rollback jam, partial payment, save lama dan seed 10×100.
- `python -X utf8 Work/Perbaikan-Keseimbangan-Pemain-2026-12-05/check-game.py` membuka source game dengan Java bridge baru serta save browser baru. Memeriksa form pendirian, status sponsor pada kartu dan modal, ringkasan usaha, riwayat offline, karier serta layar Version dan navigasi kembali.
- Browser produksi lulus pada tujuh ukuran layar dengan teks 100% dan 200% untuk lima layar yang disetujui. Bukti gambar ada di `Artifacts/Perbaikan-Keseimbangan-2026-12-05/browser-dut0ud60/`.
- Gradle `--offline --no-daemon --max-workers=1 :app:assembleRelease` lulus. APK kandidat memakai `com.tradingglobal3d.mobile`, versi `1.01`, kode `13`. Aset HTML, JS, dan CSS di paket identik dengan source. SHA-256 `127f4fc1cc50964ae1592de3b2723417f01027ef635b2104df0516e80eb2a7e6`. Hash file save pemain diperiksa sebelum dan setelah pekerjaan, hasilnya sama.
- Semua layar yang ditunjukkan pada preview telah disetujui dan terhubung ke alur normal. Playtest manusia tanpa petunjuk, runtime WebView perangkat, penandatanganan kanal distribusi, instalasi, dan publikasi masih menunggu tahap penerimaan tersendiri.
