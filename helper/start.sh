#!/usr/bin/env bash
# Start the local Qwen3-TTS offline helper for Zhongwen TTS.
# Extra arguments are passed to server.py, e.g.:
#   helper/start.sh --port 8766 --no-cache
set -euo pipefail

SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
    DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
    TARGET="$(readlink "$SOURCE")"
    if [[ "$TARGET" != /* ]]; then
        SOURCE="$DIR/$TARGET"
    else
        SOURCE="$TARGET"
    fi
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
DATA_DIR="${ZHONGWEN_TTS_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/zhongwen-tts}"
VENV_DIR="${ZHONGWEN_TTS_VENV:-$DATA_DIR/venv}"

if [ ! -x "$VENV_DIR/bin/python" ]; then
    echo "Qwen3-TTS helper is not installed yet." >&2
    echo "Run: $SCRIPT_DIR/install.sh" >&2
    exit 1
fi

exec "$VENV_DIR/bin/python" "$SCRIPT_DIR/server.py" "$@"
