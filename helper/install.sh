#!/usr/bin/env bash
# Install the local Qwen3-TTS 1.7B GPU helper for Zhongwen TTS.
#
# Requires an NVIDIA GPU with CUDA-capable PyTorch (~3.9 GB VRAM for 1.7B bf16).
# Installs into ${XDG_DATA_HOME:-$HOME/.local/share}/zhongwen-tts/.
#
# Usage:
#   helper/install.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${ZHONGWEN_TTS_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/zhongwen-tts}"
VENV_DIR="${ZHONGWEN_TTS_VENV:-$DATA_DIR/venv}"
QWEN_REPO="Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice"
QWEN_DIR="$DATA_DIR/qwen3"
MODEL_DIR="$QWEN_DIR/Qwen3-TTS-12Hz-1.7B-CustomVoice"

for cmd in python3; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "Error: '$cmd' is required but was not found in PATH." >&2
        exit 1
    fi
done

if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
    nvidia-smi --query-gpu=name,memory.total --format=csv,noheader | sed 's/^/Detected GPU: /'
else
    echo "Error: Qwen3-TTS requires an NVIDIA GPU (nvidia-smi found no GPU)." >&2
    exit 1
fi

mkdir -p "$DATA_DIR"

if [ ! -x "$VENV_DIR/bin/python" ]; then
    echo "Creating Python virtual environment in $VENV_DIR ..."
    python3 -m venv "$VENV_DIR"
fi

echo "Installing qwen-tts + PyTorch CUDA dependencies (large download, please wait) ..."
"$VENV_DIR/bin/python" -m pip install --disable-pip-version-check --quiet --upgrade qwen-tts numpy

if [ ! -f "$MODEL_DIR/model.safetensors" ] || [ ! -d "$MODEL_DIR/speech_tokenizer" ]; then
    echo "Downloading $QWEN_REPO (about 4.3 GB) ..."
    mkdir -p "$QWEN_DIR"
    QWEN_REPO="$QWEN_REPO" MODEL_DIR="$MODEL_DIR" "$VENV_DIR/bin/python" - <<'PY'
import os
from huggingface_hub import snapshot_download

snapshot_download(repo_id=os.environ["QWEN_REPO"], local_dir=os.environ["MODEL_DIR"])
print("Downloaded Qwen3-TTS model to", os.environ["MODEL_DIR"])
PY
else
    echo "Qwen3-TTS model already installed at $MODEL_DIR"
fi

"$VENV_DIR/bin/python" - <<'PY'
import torch

if torch.cuda.is_available():
    print("CUDA available:", torch.cuda.get_device_name(0))
else:
    print("Warning: PyTorch cannot see a CUDA GPU; the helper will not start until one is available.")
PY

echo
echo "Installed Qwen3-TTS 1.7B offline helper."
echo "Start it with:"
echo "  $SCRIPT_DIR/start.sh   (or the 'zhongwen-tts' bash alias)"
