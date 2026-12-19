import os
import tempfile

os.environ["MOLRUN_DATA_DIR"] = tempfile.mkdtemp(prefix="molrunner-tests-")

import pytest
from fastapi.testclient import TestClient

from app import db, worker
from app.main import app


@pytest.fixture()
def client():
    db.init_db()
    with db.connect() as conn:
        conn.execute("DELETE FROM jobs")
        conn.execute("DELETE FROM workers")
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture()
def process_job():
    return lambda: worker.process_next_job("pytest-worker")
