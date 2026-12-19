# AGENTS.md

## Proyek

MolRunner: web runner kalkulasi molekul (SMILES/SDF → validasi RDKit → konformer di worker →
energi, properti, struktur 3D). Backend FastAPI, frontend statis tanpa build step, worker
proses terpisah, SQLite sebagai antrean.

## Perintah

```bash
pip install -r requirements.txt          # runtime
pip install -r requirements-dev.txt      # pytest + httpx
./run.sh                                 # API + worker di port 12000
python -m uvicorn app.main:app --port 12000
python -m app.worker [--once] [--poll-interval 1]
python -m pytest -q
```

Data tersimpan di `./data/` (di-gitignore). Set `MOLRUN_DATA_DIR` untuk lokasi lain.

## Arsitektur & konvensi

- API dan worker **hanya** berkomunikasi lewat tabel `jobs` di `app/db.py` (SQLite WAL).
  Jangan menambahkan state in-process yang diasumsikan dibagi antar proses.
- Validasi struktur harus tetap sinkron di request API (cepat). Embedding konformer dan
  minimasi hanya di `app/worker.py` lewat `app/chemistry.compute`.
- `jobs.result` menyimpan JSON lengkap termasuk molblock per konformer. Kolom ringkas
  (`energy_min`, `force_field`, `conformers`, `formula`) diisi saat job selesai agar daftar
  job tidak perlu mem-parse JSON besar.
- Status job: `queued`, `running`, `succeeded`, `failed`, `canceled`. Jika menambah status,
  perbarui juga `STATUSES` di `app/main.py`, `STATUS_LABEL` di `frontend/app.js`, dan query
  `db.count_jobs`.
- Pembatalan bersifat kooperatif: worker memeriksa `cancel_requested` di callback progres
  (antar konformer), lalu melempar `chemistry.JobCanceled`.
- Worker mengirim heartbeat ke tabel `workers`; job `running` milik worker yang heartbeat-nya
  basi dikembalikan ke antrean saat worker baru start (`db.requeue_stale_jobs`).

## RDKit

- Konformer: ETKDGv3, lalu MMFF94/MMFF94s/UFF per konformer. `auto` memakai MMFF94 jika
  `MMFFHasAllMoleculeParams`, jika tidak fallback UFF dan menambahkan warning.
- Energi satuannya kcal/mol dan merupakan energi medan gaya, bukan energi elektronik.
- Molekul tanpa parameter MMFF/UFF tetap menghasilkan molblock, tetapi `energy` = null.
- `Chem.GetMolFrags(asMols=True)` mengembalikan tuple di RDKit baru; selalu ubah ke `list`
  sebelum `sort`.
- Pesan error sanitasi RDKit diterjemahkan ke bahasa Indonesia di `chemistry._friendly_message`.

## Frontend

- Vanilla JS di `frontend/app.js`, tanpa bundler. 3Dmol.js di-vendor di
  `frontend/vendor/3Dmol-min.js` dan tersedia sebagai global `$3Dmol`.
- FastAPI me-mount `frontend/` di `/` setelah semua route `/api/*`.
- Polling: 1 detik saat ada job aktif, 5 detik saat idle. Jangan render ulang model 3D jika
  `job.id` + indeks konformer belum berubah (`state.renderedKey`).
- Semua teks UI berbahasa Indonesia; angka diformat dengan locale `id-ID`.

## Tes

- `tests/conftest.py` menetapkan `MOLRUN_DATA_DIR` ke direktori sementara **sebelum** import
  `app.*`; jangan import modul app di level atas sebelum baris tersebut.
- Tes API memakai `TestClient` dan memproses job dengan `worker.process_next_job()` inline.
- Fixture `client` mengosongkan tabel `jobs` dan `workers` tiap tes.
