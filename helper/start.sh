#!/usr/bin/env bash
# Start the local Kokoro offline TTS helper for Zhongwen TTS.
# Extra arguments are passed to server.py, e.g.:
#   helper/start.sh --port 8766 --threads 4
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${ZHONGWEN_TTS_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/zhongwen-tts}"
VENV_DIR="${ZHONGWEN_TTS_VENV:-$DATA_DIR/venv}"

if [ ! -x "$VENV_DIR/bin/python" ]; then
    echo "Kokoro TTS helper is not installed yet." >&2
    echo "Run: $SCRIPT_DIR/install.sh" >&2
    exit 1
fi

exec "$VENV_DIR/bin/python" "$SCRIPT_DIR/server.py" "$@"
