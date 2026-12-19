# MolRunner

Web runner untuk kalkulasi molekul. Unggah SMILES atau SDF, validasi struktur dengan RDKit,
jalankan pencarian konformer di worker terpisah, lalu lihat energi medan gaya, properti
molekul, dan struktur 3D di browser.

## Alur

```
Browser (SMILES / SDF)
   │  POST /api/jobs
   ▼
FastAPI ── validasi RDKit (parse, sanitasi, fragmen terbesar) ──► SQLite (job queued)
                                                                     │
                                                         worker process (poll)
                                                                     │
                                             ETKDGv3 → minimasi MMFF94/UFF → properti
                                                                     │
Browser ◄── polling status + hasil (JSON, molblock 3D) ◄─────────────┘
```

Validasi berjalan di dalam request API supaya kesalahan struktur langsung terlihat.
Pembangkitan konformer dan minimasi berjalan di proses worker agar request HTTP tidak
tertahan. Komunikasi API ↔ worker hanya lewat tabel `jobs` di SQLite (mode WAL), sehingga
keduanya bisa dijalankan sebagai proses terpisah.

## Menjalankan

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
./run.sh                 # API + worker, default port 12000
```

Buka `http://localhost:12000`.

Menjalankan terpisah:

```bash
python -m uvicorn app.main:app --host 0.0.0.0 --port 12000
python -m app.worker
```

Worker juga bisa dipakai untuk memproses antrean sekali lalu keluar:

```bash
python -m app.worker --once
```

## Demo statis (GitHub Pages)

**https://antonocik.github.io/molrunner/**

GitHub Pages hanya menyajikan berkas statis, jadi demo ini tidak menjalankan FastAPI,
SQLite, atau worker Python. Lima contoh bawaan memakai hasil RDKit + MMFF94 yang sudah
dihitung dan disimpan di `docs/demo-data.js`. SMILES lain dicari di PubChem dan hanya
menampilkan satu struktur 3D, tanpa energi MMFF. Untuk kalkulasi penuh, jalankan backend
lokal seperti di bagian **Menjalankan**.

Demo memakai frontend yang sama (`frontend/`); `docs/demo-api.js` meniru kontrak endpoint
`/api` di browser. Halaman statis ada di `docs/` dan disajikan oleh GitHub Pages dari
branch `main` folder `/docs`.

## Pemakaian

1. Pilih tab **SMILES** atau **Berkas**.
   - SMILES: satu molekul per baris, format `SMILES nama opsional`. Baris baru tanpa nama
     akan memakai rumus molekul sebagai nama.
   - Berkas: `.sdf`, `.mol`, `.smi`, `.smiles`, atau `.txt`. Setiap record SDF menjadi job
     terpisah.
2. Atur opsi: jumlah konformer, medan gaya, iterasi minimasi, seed, ambang prune RMS,
   optimasi geometri, dan pemilihan fragmen terbesar.
3. Klik **Validasi & jalankan job**. Entri yang gagal validasi ditampilkan beserta alasannya,
   entri valid masuk antrean.
4. Pilih job di antrean untuk melihat progres, energi tiap konformer, properti, dan struktur
   3D. Konformer bisa diganti dengan mengklik daftar energi.
5. Hasil bisa diunduh sebagai SDF multi-konformer (menyertakan `ENERGY_KCAL_MOL`,
   `RELATIVE_ENERGY_KCAL_MOL`, `FORCE_FIELD`).

## Kalkulasi

- **Validasi**: `Chem.MolFromSmiles` / `MolFromMolBlock`, sanitasi penuh, deteksi valensi
  berlebih, pemisahan fragmen (default hanya fragmen terbesar), peringatan muatan/radikal.
- **Konformer**: RDKit ETKDGv3 (`useSmallRingTorsions`, `useMacrocycleTorsions`,
  `enforceChirality`), seed dan prune RMS dapat diatur. Jika embedding gagal, dicoba ulang
  dengan koordinat acak.
- **Energi**: minimasi per konformer dengan MMFF94, MMFF94s, atau UFF; mode `auto` memakai
  MMFF94 bila semua parameter tersedia dan jatuh ke UFF bila tidak. Energi dalam kcal/mol,
  diurutkan dari yang terendah. Konformer yang tidak konvergen ditandai.
- **Properti**: rumus, massa molekul dan massa eksak, logP Crippen, TPSA, donor/akseptor H,
  ikatan rotasi, cincin (total/aromatik), muatan formal, fraksi Csp³, stereocenter, SMILES
  kanonik, InChI, dan InChIKey.

Catatan: energi di sini adalah energi medan gaya (mekanika molekuler), bukan energi
elektronik/DFT.

## API

| Metode | Path | Keterangan |
| --- | --- | --- |
| `GET` | `/api/health` | Status server, versi RDKit, jumlah antrean, heartbeat worker |
| `GET` | `/api/examples` | Contoh molekul untuk UI |
| `POST` | `/api/jobs` | Buat job dari SMILES (string multi-baris atau array) |
| `POST` | `/api/jobs/upload` | Buat job dari unggahan SDF/MOL/SMILES (multipart) |
| `GET` | `/api/jobs` | Daftar job (`limit`, `offset`, `status`) |
| `GET` | `/api/jobs/{id}` | Detail job + hasil lengkap |
| `POST` | `/api/jobs/{id}/cancel` | Batalkan job queued/running |
| `POST` | `/api/jobs/{id}/retry` | Kembalikan job selesai/gagal ke antrean |
| `DELETE` | `/api/jobs/{id}` | Hapus job yang tidak sedang berjalan |
| `GET` | `/api/jobs/{id}/sdf` | Unduh semua konformer sebagai SDF |

Contoh:

```bash
curl -s http://localhost:12000/api/jobs \
  -H 'Content-Type: application/json' \
  -d '{"smiles":"CC(=O)Oc1ccccc1C(=O)O","name":"Aspirin","options":{"num_conformers":10}}'

curl -s http://localhost:12000/api/jobs/upload \
  -F 'file=@molekul.sdf' \
  -F 'options={"num_conformers":10,"force_field":"auto"}'
```

Respons pembuatan job berisi `created` dan `rejected`. Jika tidak ada entri valid, API
mengembalikan `422` dengan `detail.rejected` berisi pesan per entri.

### Opsi job

| Opsi | Default | Rentang | Arti |
| --- | --- | --- | --- |
| `num_conformers` | `10` | 1–50 | Jumlah konformer yang dibangkitkan |
| `force_field` | `auto` | `auto`, `mmff94`, `mmff94s`, `uff` | Medan gaya minimasi |
| `max_iters` | `500` | 10–5000 | Iterasi minimasi per konformer |
| `seed` | `42` | 0–2147483647 | Seed ETKDG |
| `prune_rms` | `0.1` | 0–2.0 | Ambang RMS (Å) untuk membuang konformer mirip; `0` = tanpa prune |
| `optimize` | `true` | bool | Minimasi geometri; jika `false`, energi dihitung single-point |
| `keep_largest_fragment` | `true` | bool | Buang garam/pelarut, hitung fragmen terbesar |

## Batas & konfigurasi

Semua lewat environment variable:

| Variabel | Default |
| --- | --- |
| `MOLRUN_DATA_DIR` | `./data` |
| `MOLRUN_DB_PATH` | `./data/molrunner.db` |
| `MOLRUN_MAX_BATCH` | `50` molekul per unggahan |
| `MOLRUN_MAX_HEAVY_ATOMS` | `200` atom berat per molekul |
| `MOLRUN_MAX_INPUT_BYTES` | `524288` (512 KB) |
| `MOLRUN_POLL_INTERVAL` | `0.75` detik |
| `MOLRUN_WORKER_STALE_SECONDS` | `30` detik |
| `MOLRUN_MAX_ATTEMPTS` | `3` |

Job yang ditinggal worker mati akan dikembalikan ke antrean saat worker baru mulai
(maksimal `MOLRUN_MAX_ATTEMPTS`). Job yang dibatalkan saat berjalan akan berhenti pada
titik pemeriksaan berikutnya (antar konformer).

## Struktur proyek

```
app/
  main.py       # FastAPI: validasi, endpoint job, unduh SDF, serve frontend
  chemistry.py  # pipeline RDKit: validasi, konformer, energi, properti
  worker.py     # proses worker: klaim job, progres, pembatalan, heartbeat
  db.py         # SQLite job store (WAL), antrean, heartbeat worker
  schemas.py    # model opsi dan request
  config.py     # konfigurasi via environment
frontend/
  index.html, styles.css, app.js
  vendor/3Dmol-min.js
docs/           # snapshot statis untuk GitHub Pages (demo-api.js + demo-data.js)
tests/          # pytest: pipeline kimia dan API end-to-end
```

## Tes

```bash
pip install -r requirements-dev.txt
python -m pytest -q
```

Tes memakai database sementara dan menjalankan worker secara inline, termasuk validasi,
batch SDF, pembatalan, retry, dan unduh SDF.
