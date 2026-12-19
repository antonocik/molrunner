"""Runtime configuration, all overridable through environment variables."""

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("MOLRUN_DATA_DIR", BASE_DIR / "data"))
DB_PATH = Path(os.environ.get("MOLRUN_DB_PATH", DATA_DIR / "molrunner.db"))
FRONTEND_DIR = BASE_DIR / "frontend"

MAX_BATCH_MOLECULES = int(os.environ.get("MOLRUN_MAX_BATCH", "50"))
MAX_HEAVY_ATOMS = int(os.environ.get("MOLRUN_MAX_HEAVY_ATOMS", "200"))
MAX_INPUT_BYTES = int(os.environ.get("MOLRUN_MAX_INPUT_BYTES", str(512 * 1024)))
WORKER_POLL_INTERVAL = float(os.environ.get("MOLRUN_POLL_INTERVAL", "0.75"))
WORKER_STALE_SECONDS = float(os.environ.get("MOLRUN_WORKER_STALE_SECONDS", "30"))
MAX_ATTEMPTS = int(os.environ.get("MOLRUN_MAX_ATTEMPTS", "3"))
