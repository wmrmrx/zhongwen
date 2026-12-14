#!/usr/bin/env python3
"""Local offline Mandarin TTS helper for Zhongwen TTS.

Runs a tiny HTTP server on 127.0.0.1 that synthesizes text with
Kokoro-82M v1.1-zh (via sherpa-onnx). The browser extension calls it when the
"Kokoro offline neural" engine is selected (or first in Auto mode).

Usage:
    helper/start.sh [--port 8766] [--threads 4] [--model-dir PATH]

Endpoints:
    GET /health
    GET /tts?text=你好&voice=zf_001&speed=1.0
"""

from __future__ import annotations

import argparse
import io
import json
import os
import sys
import threading
import time
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import numpy as np
import sherpa_onnx

ENGINE_NAME = "kokoro-82m-v1.1-zh"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766
MAX_TEXT_LENGTH = 200

# Curated voices from Kokoro v1.1-zh. The first four are used by the extension UI.
VOICES = {
    "zf_001": {"sid": 3, "label": "Qinglan 晴岚 — female, clear"},
    "zf_073": {"sid": 40, "label": "Ruoxi 若溪 — female, soft"},
    "zm_009": {"sid": 58, "label": "Yunzhou 云舟 — male, steady"},
    "zm_010": {"sid": 59, "label": "Jingche 景澈 — male, brighter"},
}
DEFAULT_VOICE = "zf_001"


def default_data_dir() -> Path:
    override = os.environ.get("ZHONGWEN_TTS_DATA_DIR")
    if override:
        return Path(override).expanduser()
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "zhongwen-tts"


def find_model_dir(explicit: str | None) -> Path:
    if explicit:
        path = Path(explicit).expanduser()
        if _has_model(path):
            return path
        raise FileNotFoundError(f"No Kokoro model found in {path}")

    data_dir = default_data_dir()
    for name in ("kokoro-multi-lang-v1_1", "kokoro-int8-multi-lang-v1_1"):
        candidate = data_dir / name
        if _has_model(candidate):
            return candidate

    # Development fallback: model placed next to the helper.
    local = Path(__file__).resolve().parent / "models"
    for name in ("kokoro-multi-lang-v1_1", "kokoro-int8-multi-lang-v1_1"):
        candidate = local / name
        if _has_model(candidate):
            return candidate

    raise FileNotFoundError(
        "Kokoro model not found. Run helper/install.sh first "
        f"(expected it under {data_dir})."
    )


def _has_model(path: Path) -> bool:
    return (path / "model.onnx").is_file() or (path / "model.int8.onnx").is_file()


class KokoroEngine:
    """Thread-safe wrapper around a warm sherpa-onnx Kokoro session."""

    def __init__(self, model_dir: Path, threads: int):
        self.model_dir = model_dir
        model_file = model_dir / "model.onnx"
        if not model_file.is_file():
            model_file = model_dir / "model.int8.onnx"
        if not model_file.is_file():
            raise FileNotFoundError(f"model.onnx / model.int8.onnx not found in {model_dir}")

        lexicon = ",".join(
            str(model_dir / name)
            for name in ("lexicon-us-en.txt", "lexicon-zh.txt")
            if (model_dir / name).is_file()
        )
        kokoro = sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=str(model_file),
            voices=str(model_dir / "voices.bin"),
            tokens=str(model_dir / "tokens.txt"),
            lexicon=lexicon,
        )
        config = sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(kokoro=kokoro, num_threads=threads)
        )
        if not config.validate():
            raise RuntimeError("Invalid sherpa-onnx Kokoro configuration")
        self.tts = sherpa_onnx.OfflineTts(config)
        self.sample_rate = int(self.tts.sample_rate)
        self.num_speakers = int(self.tts.num_speakers)
        self.threads = threads
        self.model_file = model_file.name
        self.lock = threading.Lock()

    def synthesize(self, text: str, voice: str, speed: float) -> tuple[bytes, float, int]:
        """Return (wav_bytes, duration_seconds, generation_ms)."""
        voice_info = VOICES.get(voice) or VOICES[DEFAULT_VOICE]
        started = time.perf_counter()
        with self.lock:
            audio = self.tts.generate(text, sid=int(voice_info["sid"]), speed=float(speed))
        elapsed_ms = (time.perf_counter() - started) * 1000.0

        samples = np.asarray(audio.samples, dtype=np.float32)
        if samples.size == 0:
            raise RuntimeError("Kokoro returned empty audio")
        pcm = np.clip(samples * 32767.0, -32768.0, 32767.0).astype("<i2")

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(int(audio.sample_rate or self.sample_rate))
            wav.writeframes(pcm.tobytes())
        duration = samples.size / float(audio.sample_rate or self.sample_rate)
        return buffer.getvalue(), duration, elapsed_ms


class TtsHandler(BaseHTTPRequestHandler):
    engine: KokoroEngine | None = None
    verbose = False
    server_version = "ZhongwenTtsHelper/1.0"

    # --- helpers -----------------------------------------------------------
    def _cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Cache-Control", "no-store")

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args) -> None:
        if self.verbose:
            super().log_message(fmt, *args)

    # --- routes ------------------------------------------------------------
    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._handle_health()
        elif parsed.path == "/tts":
            self._handle_tts(parse_qs(parsed.query))
        else:
            self._send_json(404, {"ok": False, "error": "not found"})

    def _handle_health(self) -> None:
        engine = self.engine
        if engine is None:
            self._send_json(503, {"ok": False, "error": "engine not loaded"})
            return
        self._send_json(
            200,
            {
                "ok": True,
                "engine": ENGINE_NAME,
                "runtime": "sherpa-onnx",
                "sample_rate": engine.sample_rate,
                "num_speakers": engine.num_speakers,
                "threads": engine.threads,
                "model": engine.model_file,
                "default_voice": DEFAULT_VOICE,
                "voices": {key: value["label"] for key, value in VOICES.items()},
            },
        )

    def _handle_tts(self, query: dict[str, list[str]]) -> None:
        engine = self.engine
        if engine is None:
            self._send_json(503, {"ok": False, "error": "engine not loaded"})
            return

        text = (query.get("text") or [""])[0].strip()
        voice = (query.get("voice") or [DEFAULT_VOICE])[0].strip() or DEFAULT_VOICE
        speed_raw = (query.get("speed") or ["1.0"])[0]

        if not text:
            self._send_json(400, {"ok": False, "error": "missing text"})
            return
        if len(text) > MAX_TEXT_LENGTH:
            self._send_json(400, {"ok": False, "error": f"text too long (max {MAX_TEXT_LENGTH})"})
            return
        if voice not in VOICES:
            self._send_json(400, {"ok": False, "error": f"unknown voice; choose one of {', '.join(VOICES)}"})
            return
        try:
            speed = float(speed_raw)
        except ValueError:
            self._send_json(400, {"ok": False, "error": "invalid speed"})
            return
        if not 0.5 <= speed <= 1.5:
            self._send_json(400, {"ok": False, "error": "speed must be between 0.5 and 1.5"})
            return

        try:
            wav_bytes, duration, elapsed_ms = engine.synthesize(text, voice, speed)
        except Exception as exc:  # pragma: no cover - defensive HTTP boundary
            traceback.print_exc()
            self._send_json(500, {"ok": False, "error": str(exc)})
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(wav_bytes)))
        self.send_header("X-TTS-Engine", ENGINE_NAME)
        self.send_header("X-TTS-Voice", voice)
        self.send_header("X-TTS-Duration", f"{duration:.2f}")
        self.send_header("X-TTS-Generation-Ms", f"{elapsed_ms:.0f}")
        self._cors_headers()
        self.end_headers()
        self.wfile.write(wav_bytes)
        print(
            f"[kokoro] {time.strftime('%H:%M:%S')} {voice} {len(text)} chars "
            f"-> {duration:.2f}s audio in {elapsed_ms:.0f}ms",
            flush=True,
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local offline Kokoro TTS helper for Zhongwen TTS")
    parser.add_argument("--host", default=DEFAULT_HOST, help="bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ZHONGWEN_TTS_PORT", DEFAULT_PORT)))
    parser.add_argument("--threads", type=int, default=int(os.environ.get("ZHONGWEN_TTS_THREADS", "4")))
    parser.add_argument("--model-dir", default=os.environ.get("ZHONGWEN_TTS_MODEL_DIR"))
    parser.add_argument("--verbose", action="store_true", help="log every HTTP request")
    args = parser.parse_args(argv)

    try:
        model_dir = find_model_dir(args.model_dir)
    except FileNotFoundError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(f"Loading {ENGINE_NAME} from {model_dir} ...", flush=True)
    started = time.time()
    try:
        engine = KokoroEngine(model_dir, args.threads)
    except Exception as exc:
        print(f"Error: could not load Kokoro model: {exc}", file=sys.stderr)
        return 1
    print(
        f"Ready in {time.time() - started:.1f}s | {engine.model_file} | "
        f"{engine.sample_rate} Hz | {engine.num_speakers} voices",
        flush=True,
    )

    TtsHandler.engine = engine
    TtsHandler.verbose = args.verbose
    server = ThreadingHTTPServer((args.host, args.port), TtsHandler)
    print(f"Listening on http://{args.host}:{args.port} (Ctrl+C to stop)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping.", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
