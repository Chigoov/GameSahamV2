# Rencana perbaikan keseimbangan Game Saham

5 Desember 2026 · P1–P3 diterapkan setelah persetujuan preview · Bukti domain, browser, dan build lulus · Playtest dan perangkat `NEEDS_VALIDATION`

[Laporan pelaksanaan dan bukti](LAPORAN.md)

Pemilik Game Saham telah menyetujui solusi, urutan kerja, dan kriteria penerimaan yang tertulis dalam rencana ini. Tujuannya agar pemain dapat memahami konsekuensi sebelum mengambil keputusan, tetap punya jalan pulih setelah rugi, dan memperoleh hasil keuangan yang konsisten ketika kembali bermain. Persetujuan ini mencakup penyiapan dan pengujian solusi. Untuk penerapan perubahan layar, tunjukkan preview nyata tiap perubahan kepada pemilik sesuai [aturan proyek](../../AGENTS.md). Nilai ekonomi baru di luar keputusan yang sudah disahkan masuk review bersama hasil simulasi.

## Patokan sebelum perbaikan

Gunakan mode Standar, Rp50 juta, Basic, tanpa aset atau utang, mulai pukul 08.30 WIB game. Pakai save QA baru untuk tiap jalur. Pada 48×, tujuh hari game berlangsung 3,5 jam nyata dan 30 hari berlangsung 15 jam nyata. Catat waktu aktif terpisah dari waktu yang berlalu. [Log skenario](../../Artifacts/Audit-Keseimbangan-QA-2026-12-05/scenarios.txt) dan [log pinjaman](../../Artifacts/Audit-Keseimbangan-QA-2026-12-05/loan.txt) memuat hasil host sebelum perbaikan.

| Jalur | Hasil yang harus bisa dijelaskan saat membandingkan versi |
|---|---|
| Karier | Sponsor Rp25 juta mengantar pemain ke ambang misi Rp75 juta. Hadiah misi Rp10 juta membawa kas ke Rp85 juta pada sesi pertama. Hari ke-30 kas Rp99,5 juta, reputasi 45. Kontrol tanpa aktivitas tetap Rp50 juta, reputasi 20, gaji Rp0. |
| Aktif dan membuka usaha | Lima jual-beli BBCA pada harga datar menghabiskan Rp180 ribu. Usaha jasa bawaan bermodal Rp25 juta memiliki kas Rp2,974 juta pada hari ke-7. Hari ke-30 kas pribadi Rp130,82 juta, tunggakan gaji usaha Rp112,026 juta, kekayaan bersih Rp18,794 juta. |
| Kasual, rugi lalu absen | Setelah rugi Rp933.750, kas Rp49.066.250 tetap utuh hingga hari ke-30. Sponsor yang belum diklaim memulihkannya menjadi Rp74.066.250. Gunakan ini untuk mendeteksi tagihan baru yang keliru mengenai pemain tanpa kewajiban. |

## 1. Hentikan denda ganda dan lindungi save lama

**Keputusan angka.** Ubah denda 0,05% per hari game menjadi 0%. Berlakukan denda sederhana 5% per 24 jam nyata yang memenuhi syarat atas pokok tertunggak. Pertahankan bunga kontraktual sebagai komponen tersendiri. [Keputusan pemilik tentang denda](../../MASTER-PLAN-OFFLINE-DAN-REALISME-2026-10-28.md#L287)

Telusuri jalur pencairan, pembayaran, pelunasan, settlement tengah malam, dan buka ulang sampai ke [LoanContract](../../android/app/src/main/java/com/tradingglobal3d/core/loans/LoanContract.java). Perbaiki sumber akrual bersama. Audit juga penanda awal periode nyata ketika belum ada tunggakan, saat jam perangkat mundur, dan setelah sebagian pokok dibayar.

**Uji penerimaan.** Ulangi pinjaman QA Rp7 juta tenor tujuh hari. Pencairan bersih Rp6.965.000 sesudah biaya Rp35.000. Pada titik 3,5 jam nyata yang sebelumnya mengenakan denda Rp7.500, hasil baru harus Rp0. Dengan seluruh Rp7 juta sudah tertunggak sepanjang satu periode yang memenuhi syarat, tambahan denda harus tepat Rp350.000. Uji sesaat sebelum, tepat pada, dan sesudah batas waktu. Ulangi setelah pembayaran sebagian, dengan pokok yang memang masih tertunggak. Bandingkan aktif, offline, buka ulang dua kali, jam mundur lalu pulih, serta save dan restore. Rekonsiliasikan pokok, bunga, denda, saldo kas dan jumlah pelunasan. Satu periode hanya boleh tertagih sekali.

Untuk save lama, buat fixture QA dengan denda dan pembayaran yang sudah tercatat. Pastikan saldo historis dan cicilan tetap terbaca, dan hanya aturan baru yang berlaku ke depan. Jika riwayat tidak cukup untuk mengidentifikasi kelebihan denda per kontrak, ajukan opsi kompensasi beserta dampaknya kepada pemilik sebelum koreksi retrospektif.

## 2. Buat usaha pertama bisa dinilai sebelum modal disetor dan bisa dipulihkan

**Penyebab.** CEO langsung direkrut. Pada jasa level satu, payroll Rp5 juta ditambah biaya operasi Rp1 juta jatuh tiap hari game. Payroll dibayar lebih dahulu. Saat menyerap seluruh kas, dana operasi dan pendapatan menjadi nol sementara tunggakan terus bertambah. [Pembayaran usaha](../../android/app/src/main/java/com/tradingglobal3d/core/business/CompanyManager.java) dan [formulir pendirian](../../android/app/src/main/assets/www/app.js) memakai tahap keputusan yang berbeda.

1. Gunakan perhitungan domain perusahaan pada preview sebelum tombol peresmian. Tampilkan modal yang pindah dari kas pribadi, biaya tetap per hari game dan padanannya per 30 menit nyata, estimasi omzet bersih dari biaya atau estimasi rugi, serta perkiraan waktu kas habis. Tandai ketidakpastian permintaan dan kondisi ekonomi. Membuka atau membatalkan preview harus bebas mutasi.
2. Di rincian usaha dan laporan kembali dari offline, tampilkan kapan usaha kekurangan dana operasi, nilai tunggakan, serta pengaruhnya pada kekayaan bersih. Hubungkan ke tindakan pemulihan yang memang tersedia. Hitung kebutuhan dana untuk menutup tunggakan dan membiayai operasi berikutnya. Bedakan kemampuan membuka kembali dari kemampuan menghasilkan laba berkelanjutan.
3. Jalankan kondisi buruk, tengah dan baik untuk sektor yang ditawarkan, dengan modal minimum dan susunan pegawai awal. Pada contoh jasa, uji intervensi sebelum kas habis serta sesudah timbul tunggakan. Bila opsi yang tersedia hanya menunda rugi berulang atau pemain tidak punya cara layak menghentikan kerugian, tandai **belum lulus**. Bandingkan alternatif penyesuaian biaya/pendapatan awal atau penghentian operasi secara tertib. Sajikan angka sekarang, usulan, dampak 7/30 hari dan risiko bisnis menjadi sumber uang terlalu mudah sebelum memilih kebijakan.

**Uji penerimaan.** Pemain dapat melihat biaya Rp6 juta sebelum mengonfirmasi contoh jasa. Setelah pendirian, modal hanya berpindah satu kali. Jumlah kas awal usaha + omzet − payroll dibayar − biaya operasi dibayar harus sama dengan kas akhir. Catat tunggakan terpisah. Buktikan setidaknya satu tindakan yang bisa dilakukan pemain Standar untuk kembali membiayai operasi secara berkelanjutan atau menghentikan pertambahan kewajiban secara sah. Verifikasi kenyataan hasilnya setelah absen dan membuka ulang.

## 3. Beri jalur karier yang terbaca dan jelaskan kalender sponsor

Pada awal permainan dan layar karier, tampilkan gaji pemula Rp0, jabatan berikut, syarat hari/reputasi/kekayaan yang belum tercapai, misi yang sudah dapat diklaim, serta waktu pembayaran gaji pertama. Promosi dan pembayaran terjadi pada urutan berbeda. Pada sponsor, tampilkan jadwal klaim pukul 00.00 WIB **nyata** dan jelaskan bahwa rentetan saat ini dihitung per **hari game**. Gunakan status dan hitung mundur yang sama pada kartu dan layar klaim. [Syarat karier](../../android/app/src/main/java/com/tradingglobal3d/core/career/CareerRank.java) · [Rentetan sponsor](../../android/app/src/main/java/com/tradingglobal3d/core/player/DailyStreakService.java)

**Uji penerimaan.** Klaim sponsor pada dua sisi tengah malam nyata. Ulangi permintaan setelah reload, periksa satu kredit per tanggal. Lewati beberapa tengah malam game dalam satu tanggal nyata, cek kapan rentetan putus dan kapan sponsor kembali tersedia. Ulangi jalur karier dengan dan tanpa sponsor, jalur satu transaksi, serta jalur kasual setelah rugi. Pemain harus bisa menemukan cara mendapat gaji, menjelaskan kapan gaji masuk, dan memilih jalan pulih tanpa membeli Pro atau Whale.

Jika sesudah informasi diperjelas pemain karier tetap buntu tanpa trading atau satu klaim masih meniadakan tantangan utama, bandingkan jalur reputasi non-trading menggunakan aktivitas yang sudah tersedia dan penyesuaian hadiah awal. Ukur efeknya pada mode Rp10 juta, Rp50 juta, dan Rp250 juta, serta pemain yang baru rugi. Usulkan angka bersama hasilnya. Sasaran pencapaian besar pertama **1–3 hari nyata** adalah sasaran pengalaman yang diuji dengan pemain, bukan alasan menahan promosi secara paksa.

## Urutan eksekusi dan syarat penyerahan

1. Catat snapshot source, reproduksi contoh awal, dan sisakan satu pemeriksaan perilaku yang dapat dijalankan untuk setiap logika yang diubah. Kerjakan denda dahulu. Siapkan preview usaha dan karier selagi menguji domain.
2. Setelah preview terkait disetujui, uji alur normal di browser dan WebView. Periksa keterbacaan biaya, hitung mundur, konfirmasi ganda, dan laporan ketika pemain kembali. Gunakan save QA terisolasi. Pengujian perangkat mengikuti izin proyek.
3. Ulangi matriks sesi pertama, 7 hari, dan 30 hari pada ketiga gaya bermain serta kontrol diam. Pertahankan 48× aktif/offline. Catat kas tersedia, dana tertahan, aset, laba terealisasi, laba belum terealisasi, utang dan kekayaan bersih. Untuk trading, pakai harga tetap saat memeriksa pembukuan dan beberapa lintasan pasar saat menilai pengalaman. Periksa pula pembatalan order AON, refund IPO, dan perpanjangan atau penurunan paket riset saat kas USD kurang. Basic harus tetap cukup untuk jalur yang diuji.
4. Pada playtest tanpa petunjuk, catat pilihan pertama, waktu mencapai promosi atau usaha yang berkelanjutan, waktu pulih setelah rugi, serta layar tempat pemain menyerah atau keliru memahami tagihan. Bandingkan hasil pemain karier, aktif dan kasual dengan sasaran desain. Jika satu gaya bermain gagal, jelaskan sebabnya dan ulangi bagian yang diperbaiki.
5. Serahkan tabel sebelum/sesudah, perintah uji beserta hasilnya, preview yang disetujui dan daftar kasus yang masih perlu validasi. Pisahkan bukti domain Java, browser, APK, perangkat dan playtest. Rencana ini selesai pada penyerahan dokumen; status perbaikan game mengikuti bukti pelaksanaannya.
