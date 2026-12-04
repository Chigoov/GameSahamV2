# Versi 1.01

- V01. Tambahkan pintasan Version pada baris terakhir Lainnya dan buka catatan versi terbaru terlebih dahulu. Gunakan baris dan layar detail bawaan. Preview browser QA terpisah sampai pemilik menyetujui tampilan.
- V02. Rekonsiliasi daftar kandidat dengan cabang pembanding `codex/release-1.0` (`6671fcc`), manifest APK lokal, dan pohon kerja. Status kandidat tetap terlihat. Jangan catat desain atau fitur preview sebagai perubahan rilis yang sudah diterapkan.
- V03. Perbarui AGENTS.md dengan aturan entri riwayat versi, verifikasi paket, perlindungan save, dan pemisahan bukti.
- Gerbang produksi. Setelah persetujuan preview, pindahkan catatan dan layar Version ke aset aplikasi. Jalankan pemeriksaan navigasi dan regresi IPO yang terkait. Jika akan menyiapkan APK, selaraskan label yang disetujui dengan versionName, pilih versionCode lebih tinggi daripada paket kanal tujuan, lalu periksa identitas paket dan penandatangan.

## Bukti saat ini

- V01. Preview memakai salinan aset pada host QA lokal 21655. Playwright/Edge memeriksa pintasan paling bawah, urutan 1.01 di atas 1.0, catatan terbaru, serta kembali dan fokus pada 390 px dengan teks 100% dan 320 px dengan teks 200%. Screenshot ada di `menu-version.png` dan `catatan-version.png`.
- V01. Pemilik menyetujui preview. Menu Version diterapkan ke `app.js` produksi. `python -X utf8 Work/Versi-1.01/check-version.py` dan regresi `check-ipo-subtab.py` lulus setelah penerapan.
- V02. Sebelum integrasi Version, seluruh 525 aset APK kandidat 1.0 ada di pohon kerja. Lima perbedaan JSON setara setelah diparse, enam berkas hanya berbeda akhir baris, dan `app.js` berisi perubahan Riwayat IPO. Ringkasan posisi dan jumlah lot otomatis masih di preview QA.
- V02. Gradle `:app:assembleRelease` lulus. `aapt` membaca `com.tradingglobal3d.mobile`, nama `1.01`, kode `13`. APK unsigned di `android/app/build/outputs/apk/release/app-release-unsigned.apk` dengan SHA-256 `51bc3ff957c9b1c2e70423fa2ff6ed236a00df107ef6bb38efb89e84c457f524`. Integritas ZIP lulus dan aset `app.js` identik dengan source. Instalasi serta validasi kanal perangkat belum dilakukan.
- V03. Aturan catatan versi ditambahkan ke `AGENTS.md`. Hash save pemain sebelum dan sesudah sama.
