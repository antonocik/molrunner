"""SQLite-backed job store.

The database is the only contract between the API process and the worker
process, so it uses WAL mode and short-lived connections that are safe to
open from both processes.
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from . import config

SUMMARY_FIELDS = (
    "id",
    "created_at",
    "updated_at",
    "started_at",
    "finished_at",
    "status",
    "stage",
    "progress",
    "name",
    "input_type",
    "options",
    "formula",
    "heavy_atoms",
    "energy_min",
    "force_field",
    "conformers",
    "attempts",
    "cancel_requested",
    "error",
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    stage TEXT NOT NULL DEFAULT 'queued',
    progress REAL NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    input_type TEXT NOT NULL,
    input TEXT NOT NULL,
    options TEXT NOT NULL,
    formula TEXT,
    heavy_atoms INTEGER,
    energy_min REAL,
    force_field TEXT,
    conformers INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    worker_id TEXT,
    error TEXT,
    result TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at);
CREATE TABLE IF NOT EXISTS workers (
    worker_id TEXT PRIMARY KEY,
    last_seen TEXT NOT NULL,
    status TEXT NOT NULL,
    current_job TEXT
);
"""


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def connect() -> sqlite3.Connection:
    config.DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(config.DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=10000")
    return conn


def init_db() -> None:
    with connect() as conn:
        conn.executescript(SCHEMA)


def _row_to_job(row: sqlite3.Row, include_input: bool = True, include_result: bool = True) -> dict[str, Any]:
    job = dict(row)
    for key in ("options", "result"):
        if job.get(key):
            try:
                job[key] = json.loads(job[key])
            except json.JSONDecodeError:
                job[key] = None
    if not include_input:
        job.pop("input", None)
    if not include_result:
        job.pop("result", None)
    return job


def create_job(name: str, input_type: str, mol_block: str, options: dict[str, Any], formula: str, heavy_atoms: int) -> dict[str, Any]:
    job_id = uuid.uuid4().hex
    now = utcnow()
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO jobs (id, created_at, updated_at, name, input_type, input, options,
                              formula, heavy_atoms, status, stage, progress)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', 0)
            """,
            (job_id, now, now, name, input_type, mol_block, json.dumps(options), formula, heavy_atoms),
        )
    return get_job(job_id)  # type: ignore[return-value]


def get_job(job_id: str, include_input: bool = True, include_result: bool = True) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    if row is None:
        return None
    return _row_to_job(row, include_input=include_input, include_result=include_result)


def list_jobs(limit: int = 50, offset: int = 0, status: str | None = None) -> list[dict[str, Any]]:
    columns = ", ".join(SUMMARY_FIELDS)
    query = f"SELECT {columns} FROM jobs"
    params: list[Any] = []
    if status:
        query += " WHERE status = ?"
        params.append(status)
    query += " ORDER BY created_at DESC LIMIT ? OFFSET ?"
    params.extend([limit, offset])
    with connect() as conn:
        rows = conn.execute(query, params).fetchall()
    return [_row_to_job(row, include_input=False, include_result=False) for row in rows]


def count_jobs() -> dict[str, int]:
    with connect() as conn:
        rows = conn.execute("SELECT status, COUNT(*) AS total FROM jobs GROUP BY status").fetchall()
    counts = {"queued": 0, "running": 0, "succeeded": 0, "failed": 0, "canceled": 0}
    for row in rows:
        counts[row["status"]] = row["total"]
    counts["total"] = sum(counts.values())
    return counts


def claim_next_job(worker_id: str) -> dict[str, Any] | None:
    now = utcnow()
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT id FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1"
        ).fetchone()
        if row is None:
            conn.rollback()
            return None
        conn.execute(
            """
            UPDATE jobs SET status = 'running', stage = 'starting', progress = 0.02,
                            started_at = ?, updated_at = ?, worker_id = ?,
                            attempts = attempts + 1, cancel_requested = 0
            WHERE id = ?
            """,
            (now, now, worker_id, row["id"]),
        )
        conn.commit()
        job_id = row["id"]
    return get_job(job_id)


def update_progress(job_id: str, stage: str, progress: float) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET stage = ?, progress = ?, updated_at = ? WHERE id = ? AND status = 'running'",
            (stage, round(min(max(progress, 0.0), 1.0), 4), utcnow(), job_id),
        )


def is_cancel_requested(job_id: str) -> bool:
    with connect() as conn:
        row = conn.execute("SELECT cancel_requested FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return bool(row and row["cancel_requested"])


def finish_job(job_id: str, result: dict[str, Any]) -> None:
    now = utcnow()
    energies = result.get("energies") or {}
    with connect() as conn:
        conn.execute(
            """
            UPDATE jobs SET status = 'succeeded', stage = 'selesai', progress = 1,
                            updated_at = ?, finished_at = ?, result = ?, error = NULL,
                            energy_min = ?, force_field = ?, conformers = ?, formula = ?
            WHERE id = ?
            """,
            (
                now,
                now,
                json.dumps(result),
                energies.get("min"),
                result.get("force_field"),
                len(result.get("conformers") or []),
                (result.get("properties") or {}).get("formula"),
                job_id,
            ),
        )


def fail_job(job_id: str, error: str) -> None:
    now = utcnow()
    with connect() as conn:
        conn.execute(
            """
            UPDATE jobs SET status = 'failed', stage = 'gagal', progress = 1,
                            updated_at = ?, finished_at = ?, error = ?
            WHERE id = ?
            """,
            (now, now, error[:2000], job_id),
        )


def mark_canceled(job_id: str) -> None:
    now = utcnow()
    with connect() as conn:
        conn.execute(
            """
            UPDATE jobs SET status = 'canceled', stage = 'dibatalkan', progress = 1,
                            updated_at = ?, finished_at = ?, error = NULL
            WHERE id = ?
            """,
            (now, now, job_id),
        )


def request_cancel(job_id: str) -> str | None:
    """Cancel a queued job outright, flag a running one, ignore finished jobs."""
    now = utcnow()
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT status FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if row is None:
            conn.rollback()
            return None
        status = row["status"]
        if status == "queued":
            conn.execute(
                "UPDATE jobs SET status = 'canceled', stage = 'dibatalkan', progress = 1, updated_at = ?, finished_at = ? WHERE id = ?",
                (now, now, job_id),
            )
            status = "canceled"
        elif status == "running":
            conn.execute("UPDATE jobs SET cancel_requested = 1, updated_at = ? WHERE id = ?", (now, job_id))
        conn.commit()
    return status


def retry_job(job_id: str) -> bool:
    now = utcnow()
    with connect() as conn:
        cursor = conn.execute(
            """
            UPDATE jobs SET status = 'queued', stage = 'queued', progress = 0, started_at = NULL,
                            finished_at = NULL, error = NULL, result = NULL, energy_min = NULL,
                            force_field = NULL, conformers = NULL, attempts = 0,
                            cancel_requested = 0, worker_id = NULL, updated_at = ?
            WHERE id = ? AND status IN ('succeeded', 'failed', 'canceled')
            """,
            (now, job_id),
        )
    return cursor.rowcount > 0


def delete_job(job_id: str) -> bool:
    with connect() as conn:
        cursor = conn.execute("DELETE FROM jobs WHERE id = ? AND status != 'running'", (job_id,))
    return cursor.rowcount > 0


def heartbeat(worker_id: str, status: str, current_job: str | None = None) -> None:
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO workers (worker_id, last_seen, status, current_job) VALUES (?, ?, ?, ?)
            ON CONFLICT(worker_id) DO UPDATE SET last_seen = excluded.last_seen,
                status = excluded.status, current_job = excluded.current_job
            """,
            (worker_id, utcnow(), status, current_job),
        )


def worker_health() -> dict[str, Any]:
    threshold = (datetime.now(timezone.utc) - timedelta(seconds=config.WORKER_STALE_SECONDS)).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")
    with connect() as conn:
        row = conn.execute(
            "SELECT worker_id, last_seen, status, current_job FROM workers "
            "WHERE last_seen >= ? AND status != 'offline' ORDER BY last_seen DESC LIMIT 1",
            (threshold,),
        ).fetchone()
    if row is None:
        return {"alive": False, "last_seen": None, "status": "offline", "current_job": None}
    return {"alive": True, **dict(row)}


def requeue_stale_jobs() -> int:
    """Recover jobs abandoned by a crashed worker.

    A job is abandoned when its worker has not sent a heartbeat recently.
    Jobs that already burned all attempts are failed instead of retried.
    """
    health = worker_health()
    alive_worker = health.get("worker_id") if health["alive"] else None
    now = utcnow()
    recovered = 0
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute("SELECT id, worker_id, attempts FROM jobs WHERE status = 'running'").fetchall()
        for row in rows:
            if alive_worker and row["worker_id"] == alive_worker:
                continue
            if row["attempts"] >= config.MAX_ATTEMPTS:
                conn.execute(
                    "UPDATE jobs SET status = 'failed', stage = 'gagal', progress = 1, updated_at = ?, finished_at = ?, error = ? WHERE id = ?",
                    (now, now, "Worker berhenti sebelum job selesai (batas percobaan tercapai).", row["id"]),
                )
            else:
                conn.execute(
                    """
                    UPDATE jobs SET status = 'queued', stage = 'queued', progress = 0,
                                    started_at = NULL, worker_id = NULL, updated_at = ?
                    WHERE id = ?
                    """,
                    (now, row["id"]),
                )
            recovered += 1
        conn.commit()
    return recovered
