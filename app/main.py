"""FastAPI application: validation API, job management and static frontend."""

from __future__ import annotations

import json
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable

from fastapi import FastAPI, File, Form, HTTPException, Query, Response, UploadFile
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError
from rdkit import __version__ as RDKIT_VERSION

from . import chemistry, config, db
from .schemas import JobOptions, SmilesJobRequest

STATUSES = {"queued", "running", "succeeded", "failed", "canceled"}

EXAMPLES = [
    {"name": "Aspirin", "smiles": "CC(=O)Oc1ccccc1C(=O)O", "hint": "Analgesik, rigid"},
    {"name": "Ibuprofen", "smiles": "CC(C)Cc1ccc(cc1)C(C)C(=O)O", "hint": "Fleksibel, banyak konformer"},
    {"name": "Kafein", "smiles": "Cn1cnc2c1c(=O)n(C)c(=O)n2C", "hint": "Aromatik, planar"},
    {"name": "Parasetamol", "smiles": "CC(=O)Nc1ccc(O)cc1", "hint": "Dua gugus donor H"},
    {"name": "Glukosa", "smiles": "OC[C@H]1OC(O)[C@H](O)[C@@H](O)[C@@H]1O", "hint": "Stereokimia kompleks"},
]


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init_db()
    yield


app = FastAPI(
    title="MolRunner",
    description="Web runner kalkulasi molekul: validasi SMILES/SDF, konformer RDKit, energi medan gaya.",
    version="1.0.0",
    lifespan=lifespan,
)


def _summary(job: dict[str, Any]) -> dict[str, Any]:
    return {key: job.get(key) for key in db.SUMMARY_FIELDS}


def _slug(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-")[:60] or "molekul"


def _dispatch(
    entries: list[tuple[str, str | None]],
    options: JobOptions,
    response: Response,
    validator: Callable[[tuple[str, str | None]], chemistry.ParsedMolecule],
) -> dict[str, Any]:
    created: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    for index, entry in enumerate(entries):
        try:
            parsed = validator(entry)
            if parsed.heavy_atoms > config.MAX_HEAVY_ATOMS:
                raise chemistry.ChemistryError(
                    f"Molekul memiliki {parsed.heavy_atoms} atom berat; batas {config.MAX_HEAVY_ATOMS}."
                )
            job = db.create_job(
                name=parsed.name,
                input_type=parsed.input_type,
                mol_block=parsed.mol_block,
                options=options.model_dump(),
                formula=parsed.formula,
                heavy_atoms=parsed.heavy_atoms,
            )
            summary = _summary(job)
            summary["warnings"] = parsed.warnings
            created.append(summary)
        except chemistry.ChemistryError as exc:
            rejected.append(
                {
                    "index": index,
                    "name": entry[1] or f"Entri {index + 1}",
                    "error": str(exc),
                }
            )
    if not created:
        raise HTTPException(
            status_code=422,
            detail={
                "created": [],
                "rejected": rejected,
                "message": "Tidak ada molekul valid yang dapat diproses.",
            },
        )
    response.status_code = 201
    return {"created": created, "rejected": rejected}


def _check_batch_size(entries: list[tuple[str, str | None]]) -> None:
    if not entries:
        raise HTTPException(
            status_code=422,
            detail={"message": "Tidak ada molekul yang dikirim.", "rejected": []},
        )
    if len(entries) > config.MAX_BATCH_MOLECULES:
        raise HTTPException(
            status_code=422,
            detail={
                "message": f"Maksimal {config.MAX_BATCH_MOLECULES} molekul per unggahan (diterima {len(entries)}).",
                "rejected": [],
            },
        )


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "rdkit_version": RDKIT_VERSION,
        "time": db.utcnow(),
        "queue": db.count_jobs(),
        "worker": db.worker_health(),
        "limits": {
            "max_batch": config.MAX_BATCH_MOLECULES,
            "max_heavy_atoms": config.MAX_HEAVY_ATOMS,
            "max_input_bytes": config.MAX_INPUT_BYTES,
        },
    }


@app.get("/api/examples")
def examples() -> dict[str, Any]:
    return {"examples": EXAMPLES}


@app.post("/api/jobs")
def create_jobs(payload: SmilesJobRequest, response: Response) -> dict[str, Any]:
    if isinstance(payload.smiles, list):
        entries: list[tuple[str, str | None]] = [
            (str(item).strip(), None) for item in payload.smiles if str(item).strip()
        ]
    else:
        entries = chemistry.split_smiles_entries(payload.smiles)
    if payload.name and len(entries) == 1:
        entries = [(entries[0][0], payload.name)]
    _check_batch_size(entries)
    return _dispatch(
        entries,
        payload.options,
        response,
        lambda entry: chemistry.validate_smiles(
            entry[0], entry[1], keep_largest=payload.options.keep_largest_fragment
        ),
    )


@app.post("/api/jobs/upload")
async def upload_jobs(
    response: Response,
    file: UploadFile = File(...),
    options: str = Form("{}"),
) -> dict[str, Any]:
    try:
        job_options = JobOptions(**json.loads(options or "{}"))
    except (json.JSONDecodeError, TypeError, ValidationError) as exc:
        raise HTTPException(
            status_code=422,
            detail={"message": f"Opsi kalkulasi tidak valid: {exc}", "rejected": []},
        ) from exc

    raw = await file.read(config.MAX_INPUT_BYTES + 1)
    if len(raw) > config.MAX_INPUT_BYTES:
        raise HTTPException(
            status_code=413,
            detail={"message": f"Berkas melebihi batas {config.MAX_INPUT_BYTES // 1024} KB.", "rejected": []},
        )
    text = raw.decode("utf-8-sig", errors="replace").strip()
    if not text:
        raise HTTPException(
            status_code=422,
            detail={"message": "Berkas kosong.", "rejected": []},
        )

    suffix = Path(file.filename or "").suffix.lower()
    keep_largest = job_options.keep_largest_fragment

    if suffix in {".sdf", ".sd"} or "$$$$" in text:
        records = chemistry.split_sdf_records(text)
        entries = [(record, None) for record in records]
        _check_batch_size(entries)
        return _dispatch(
            entries,
            job_options,
            response,
            lambda entry: chemistry.validate_mol_block(
                entry[0], None, keep_largest=keep_largest, input_type="sdf"
            ),
        )

    if suffix == ".mol" or (suffix not in {".smi", ".smiles", ".txt", ".csv"} and "M  END" in text):
        entries = [(text, None)]
        return _dispatch(
            entries,
            job_options,
            response,
            lambda entry: chemistry.validate_mol_block(
                entry[0], None, keep_largest=keep_largest, input_type="mol"
            ),
        )

    entries = chemistry.split_smiles_entries(text)
    _check_batch_size(entries)
    return _dispatch(
        entries,
        job_options,
        response,
        lambda entry: chemistry.validate_smiles(entry[0], entry[1], keep_largest=keep_largest),
    )


@app.get("/api/jobs")
def list_jobs(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    status: str | None = Query(None),
) -> dict[str, Any]:
    if status is not None and status not in STATUSES:
        raise HTTPException(status_code=422, detail=f"Status tidak dikenal: {status}")
    return {"jobs": db.list_jobs(limit=limit, offset=offset, status=status), "counts": db.count_jobs()}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict[str, Any]:
    job = db.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job tidak ditemukan.")
    return job


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str) -> dict[str, Any]:
    job = db.get_job(job_id, include_input=False, include_result=False)
    if job is None:
        raise HTTPException(status_code=404, detail="Job tidak ditemukan.")
    if job["status"] in {"succeeded", "failed", "canceled"}:
        raise HTTPException(status_code=409, detail=f"Job sudah berstatus '{job['status']}'.")
    db.request_cancel(job_id)
    return _summary(db.get_job(job_id, include_input=False, include_result=False))


@app.post("/api/jobs/{job_id}/retry")
def retry_job(job_id: str) -> dict[str, Any]:
    if db.get_job(job_id, include_input=False, include_result=False) is None:
        raise HTTPException(status_code=404, detail="Job tidak ditemukan.")
    if not db.retry_job(job_id):
        raise HTTPException(status_code=409, detail="Job masih menunggu atau sedang berjalan.")
    return _summary(db.get_job(job_id, include_input=False, include_result=False))


@app.delete("/api/jobs/{job_id}")
def delete_job(job_id: str) -> dict[str, str]:
    job = db.get_job(job_id, include_input=False, include_result=False)
    if job is None:
        raise HTTPException(status_code=404, detail="Job tidak ditemukan.")
    if job["status"] == "running":
        raise HTTPException(status_code=409, detail="Batalkan job terlebih dahulu sebelum menghapus.")
    if not db.delete_job(job_id):
        raise HTTPException(status_code=409, detail="Job tidak dapat dihapus.")
    return {"deleted": job_id}


@app.get("/api/jobs/{job_id}/sdf")
def download_sdf(job_id: str) -> Response:
    job = db.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job tidak ditemukan.")
    result = job.get("result") or {}
    conformers = result.get("conformers") or []
    if not conformers:
        raise HTTPException(status_code=409, detail="Hasil belum tersedia untuk diunduh.")

    blocks: list[str] = []
    for conf in conformers:
        block = conf["mol_block"].rstrip("\n")
        props = {
            "CONFORMER_INDEX": conf["index"],
            "ENERGY_KCAL_MOL": "" if conf["energy"] is None else f"{conf['energy']:.6f}",
            "RELATIVE_ENERGY_KCAL_MOL": ""
            if conf.get("relative_energy") is None
            else f"{conf['relative_energy']:.6f}",
            "FORCE_FIELD": result.get("force_field") or "none",
            "OPTIMIZED": str(result.get("optimized", False)).lower(),
        }
        tags = "".join(f">  <{key}>\n{value}\n\n" for key, value in props.items())
        blocks.append(f"{block}\n{tags}$$$$")
    body = "\n".join(blocks) + "\n"
    filename = f"{_slug(job['name'])}-{job_id[:8]}.sdf"
    return Response(
        content=body,
        media_type="chemical/x-mdl-sdfile",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


if config.FRONTEND_DIR.is_dir():
    app.mount("/", StaticFiles(directory=config.FRONTEND_DIR, html=True), name="frontend")
