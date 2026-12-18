#!/usr/bin/env sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PROJECT_ROOT=$(dirname "$SCRIPT_DIR")
cd "$PROJECT_ROOT"
if [ ! -x ".venv/bin/python" ]; then
  echo "Project environment is missing (.venv/bin/python). Follow the README setup instructions first." >&2
  exit 1
fi
exec .venv/bin/python -m camera_system.app --port 8780 --warm-worker --strict-uploads "$@"
