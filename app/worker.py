"""Job worker: claims queued jobs from SQLite and runs the RDKit pipeline.

Run with ``python -m app.worker``. The worker is a separate process from the
API so long conformer searches never block HTTP requests.
"""

from __future__ import annotations

import argparse
import logging
import os
import signal
import socket
import threading
import traceback
from contextlib import contextmanager
from typing import Any

from . import chemistry, config, db
from .schemas import JobOptions

logger = logging.getLogger("molrunner.worker")


@contextmanager
def _heartbeat(worker_id: str, job_id: str | None):
    """Keep the worker marked alive while a long job is running."""
    stop = threading.Event()

    def loop() -> None:
        while not stop.wait(5):
            try:
                db.heartbeat(worker_id, "busy", job_id)
            except Exception:  # noqa: BLE001 - heartbeat must never kill the job
                logger.debug("Heartbeat gagal", exc_info=True)

    thread = threading.Thread(target=loop, name="heartbeat", daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=2)


def process_job(job: dict[str, Any], worker_id: str) -> str:
    """Run one claimed job and persist the outcome. Returns the final status."""
    job_id = job["id"]
    logger.info("Job %s (%s) dimulai", job_id[:8], job["name"])
    db.heartbeat(worker_id, "busy", job_id)
    try:
        options = JobOptions(**job["options"])

        def on_progress(stage: str, fraction: float) -> bool:
            db.update_progress(job_id, stage, fraction)
            return db.is_cancel_requested(job_id)

        with _heartbeat(worker_id, job_id):
            result = chemistry.compute(job["input"], job["name"], options, on_progress)
        db.finish_job(job_id, result)
        logger.info(
            "Job %s selesai: %s konformer, energi minimum %s kcal/mol (%s)",
            job_id[:8],
            len(result["conformers"]),
            result["energies"]["min"] if result["energies"] else "-",
            result["force_field"] or "tanpa medan gaya",
        )
        return "succeeded"
    except chemistry.JobCanceled:
        db.mark_canceled(job_id)
        logger.info("Job %s dibatalkan", job_id[:8])
        return "canceled"
    except chemistry.ChemistryError as exc:
        db.fail_job(job_id, str(exc))
        logger.warning("Job %s gagal: %s", job_id[:8], exc)
        return "failed"
    except Exception as exc:  # noqa: BLE001 - a bad job must not kill the worker
        logger.error("Job %s gagal tak terduga\n%s", job_id[:8], traceback.format_exc())
        db.fail_job(job_id, f"Kesalahan internal worker: {type(exc).__name__}: {exc}")
        return "failed"


def process_next_job(worker_id: str = "test-worker") -> dict[str, Any] | None:
    """Claim and process a single job. Returns the claimed job or ``None``."""
    job = db.claim_next_job(worker_id)
    if job is None:
        return None
    process_job(job, worker_id)
    return job


def run(once: bool = False, poll_interval: float | None = None) -> None:
    db.init_db()
    worker_id = f"{socket.gethostname()}-{os.getpid()}"
    recovered = db.requeue_stale_jobs()
    if recovered:
        logger.info("%d job dari worker sebelumnya dikembalikan ke antrean", recovered)
    logger.info("Worker %s siap (poll %.2fs)", worker_id, poll_interval or config.WORKER_POLL_INTERVAL)

    stop = threading.Event()

    def handle_signal(signum, _frame) -> None:
        logger.info("Sinyal %s diterima; berhenti setelah job aktif selesai", signum)
        stop.set()

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    while not stop.is_set():
        db.heartbeat(worker_id, "idle")
        job = db.claim_next_job(worker_id)
        if job is None:
            if once:
                break
            stop.wait(poll_interval or config.WORKER_POLL_INTERVAL)
            continue
        process_job(job, worker_id)
        if once:
            break

    db.heartbeat(worker_id, "offline")
    logger.info("Worker %s berhenti", worker_id)


def main() -> None:
    parser = argparse.ArgumentParser(description="MolRunner worker")
    parser.add_argument("--once", action="store_true", help="Proses job yang tersedia lalu keluar")
    parser.add_argument("--poll-interval", type=float, default=None, help="Interval polling antrean (detik)")
    parser.add_argument("--log-level", default="INFO")
    args = parser.parse_args()
    logging.basicConfig(
        level=getattr(logging, args.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)-7s %(message)s",
    )
    run(once=args.once, poll_interval=args.poll_interval)


if __name__ == "__main__":
    main()
