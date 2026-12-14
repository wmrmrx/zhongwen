#!/usr/bin/env bash
# Install the local Kokoro-82M v1.1-zh offline TTS helper for Zhongwen TTS.
#
# Usage:
#   helper/install.sh
#   ZHONGWEN_TTS_QUANT=int8 helper/install.sh   # smaller 150 MB download
#
# Everything is installed under:
#   ${XDG_DATA_HOME:-$HOME/.local/share}/zhongwen-tts/
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${ZHONGWEN_TTS_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/zhongwen-tts}"
VENV_DIR="${ZHONGWEN_TTS_VENV:-$DATA_DIR/venv}"
QUANT="${ZHONGWEN_TTS_QUANT:-fp32}"

if [ "$QUANT" = "int8" ]; then
    MODEL_NAME="kokoro-int8-multi-lang-v1_1"
    MODEL_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2"
    DOWNLOAD_MB="150"
else
    MODEL_NAME="kokoro-multi-lang-v1_1"
    MODEL_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2"
    DOWNLOAD_MB="365"
fi
MODEL_DIR="$DATA_DIR/$MODEL_NAME"

for cmd in python3 curl tar; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "Error: '$cmd' is required but was not found in PATH." >&2
        exit 1
    fi
done

mkdir -p "$DATA_DIR"

if [ ! -x "$VENV_DIR/bin/python" ]; then
    echo "Creating Python virtual environment in $VENV_DIR ..."
    python3 -m venv "$VENV_DIR"
fi

echo "Installing sherpa-onnx and numpy ..."
"$VENV_DIR/bin/python" -m pip install --disable-pip-version-check --quiet --upgrade sherpa-onnx numpy

if [ ! -f "$MODEL_DIR/model.onnx" ] && [ ! -f "$MODEL_DIR/model.int8.onnx" ]; then
    echo "Downloading Kokoro-82M v1.1-zh ($QUANT, about ${DOWNLOAD_MB} MB) ..."
    TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/zhongwen-tts.XXXXXX")"
    cleanup() { rm -rf "$TMP_DIR"; }
    trap cleanup EXIT

    curl -fL --retry 3 --retry-delay 2 --progress-bar -o "$TMP_DIR/model.tar.bz2" "$MODEL_URL"
    echo "Extracting model ..."
    tar -xjf "$TMP_DIR/model.tar.bz2" -C "$TMP_DIR"
    if [ ! -d "$TMP_DIR/$MODEL_NAME" ]; then
        echo "Error: unexpected archive layout (missing $MODEL_NAME)." >&2
        exit 1
    fi
    rm -rf "$MODEL_DIR"
    mv "$TMP_DIR/$MODEL_NAME" "$MODEL_DIR"
    rm -rf "$TMP_DIR"
    trap - EXIT
else
    echo "Model already installed at $MODEL_DIR"
fi

echo
echo "Installed Kokoro offline TTS helper."
if [ "${ZHONGWEN_TTS_QWEN3:-auto}" != "0" ] \
    && command -v nvidia-smi >/dev/null 2>&1 \
    && nvidia-smi -L >/dev/null 2>&1; then
    echo
    echo "NVIDIA GPU detected — installing optional Qwen3-TTS 0.6B engine ..."
    if "$SCRIPT_DIR/install-qwen3.sh"; then
        echo "Qwen3-TTS (best quality) will be used first by Auto mode."
    else
        echo "Warning: Qwen3-TTS installation failed; Kokoro still works." >&2
    fi
else
    echo "No NVIDIA GPU detected; skipping Qwen3-TTS. Kokoro works on CPU."
fi
echo
echo "Start the helper with:"
echo "  $SCRIPT_DIR/start.sh"
echo
echo "Then select Auto (or Qwen3 / Kokoro) in Zhongwen TTS Options."
