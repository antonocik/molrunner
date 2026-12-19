#!/usr/bin/env bash
# Jalankan API + worker dalam satu terminal. Worker adalah proses terpisah,
# jadi job tetap diproses walau satu request HTTP sedang berjalan.
set -u
cd "$(dirname "$0")"

PORT="${PORT:-12000}"
HOST="${HOST:-0.0.0.0}"

python -m app.worker &
WORKER_PID=$!

cleanup() {
  kill "$WORKER_PID" 2>/dev/null
  wait "$WORKER_PID" 2>/dev/null
}
trap cleanup EXIT INT TERM

python -m uvicorn app.main:app --host "$HOST" --port "$PORT"
