#!/usr/bin/env python3
"""Local offline Mandarin TTS helper for Zhongwen TTS.

Serves Qwen3-TTS 1.7B CustomVoice on an NVIDIA GPU through a small HTTP server
bound only to 127.0.0.1. Generated audio is cached persistently on disk.

Usage:
    helper/start.sh [--port 8766]

Endpoints:
    GET  /health
    GET  /tts?text=你好&engine=qwen3&voice=dylan
    GET  /tts?text=你好&engine=qwen3&voice=dylan&no_cache=1
    POST /cache/clear?text=你好
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from audio_cache import DEFAULT_MAX_CACHE_GB, DiskAudioCache
from qwen_engine import (
    ENGINE_NAME,
    MAX_TEXT_LENGTH,
    QWEN3_DEFAULT_VOICE,
    QWEN3_VOICES,
    Qwen3Engine,
    default_data_dir,
    find_qwen3_model_dir,
    wav_duration,
)

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766


class TtsHandler(BaseHTTPRequestHandler):
    engine: Qwen3Engine | None = None
    cache: DiskAudioCache | None = None
    verbose = False
    server_version = "ZhongwenTtsHelper/2.2"

    # --- response helpers --------------------------------------------------
    def _cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Cache-Control", "no-store")

    def _send(self, status: int, body: bytes, headers: dict[str, str]) -> None:
        try:
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self._cors_headers()
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            # The extension aborted this request because the user moved on.
            pass

    def _send_json(self, status: int, payload: dict) -> None:
        self._send(
            status,
            json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            {"Content-Type": "application/json; charset=utf-8"},
        )

    def _send_wav(
        self,
        wav_bytes: bytes,
        voice: str,
        duration: float,
        elapsed_ms: float,
        cached: bool = False,
    ) -> None:
        headers = {
            "Content-Type": "audio/wav",
            "X-TTS-Engine": ENGINE_NAME,
            "X-TTS-Voice": voice,
            "X-TTS-Duration": f"{duration:.2f}",
            "X-TTS-Generation-Ms": f"{elapsed_ms:.0f}",
        }
        if cached:
            headers["X-TTS-Cached"] = "1"
        self._send(200, wav_bytes, headers)

    def log_message(self, fmt: str, *args) -> None:
        if self.verbose:
            super().log_message(fmt, *args)

    # --- routes ------------------------------------------------------------
    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send(204, b"", {})

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._handle_health()
        elif parsed.path == "/tts":
            self._handle_tts(parse_qs(parsed.query))
        else:
            self._send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/cache/clear":
            self._send_json(404, {"ok": False, "error": "not found"})
            return
        query = parse_qs(parsed.query)
        text = (query.get("text") or [""])[0].strip()
        if not text or len(text) > MAX_TEXT_LENGTH:
            self._send_json(400, {"ok": False, "error": "missing or invalid text"})
            return
        removed = self.cache.remove_text(text, QWEN3_VOICES) if self.cache is not None else 0
        self._send_json(200, {"ok": True, "text": text, "removed": removed})
        print(
            f"[cache] {time.strftime('%H:%M:%S')} cleared {removed} clip(s) for {text}",
            flush=True,
        )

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
                "device": engine.device,
                "sample_rate": engine.sample_rate,
                "default_voice": QWEN3_DEFAULT_VOICE,
                "voices": {key: value["label"] for key, value in QWEN3_VOICES.items()},
            },
        )

    def _handle_tts(self, query: dict[str, list[str]]) -> None:
        engine = self.engine
        if engine is None:
            self._send_json(503, {"ok": False, "error": "engine not loaded"})
            return

        requested_engine = (query.get("engine") or ["qwen3"])[0].strip().lower()
        if requested_engine not in ("", "qwen3"):
            self._send_json(400, {"ok": False, "error": f"unknown engine: {requested_engine}"})
            return

        text = (query.get("text") or [""])[0].strip()
        if not text or len(text) > MAX_TEXT_LENGTH:
            self._send_json(400, {"ok": False, "error": "missing or invalid text"})
            return

        voice = (query.get("voice") or [QWEN3_DEFAULT_VOICE])[0].strip() or QWEN3_DEFAULT_VOICE
        if voice not in QWEN3_VOICES:
            self._send_json(
                400,
                {"ok": False, "error": f"unknown voice; choose one of {', '.join(QWEN3_VOICES)}"},
            )
            return

        no_cache = (query.get("no_cache") or [""])[0].strip().lower() in ("1", "true", "yes")

        # Every valid request supersedes older requests waiting for the GPU.
        request_id = engine.new_request_id()
        # no_cache requests bypass both reads and writes of the persistent cache.
        cache = None if no_cache else self.cache
        cached_bytes = cache.get(voice, text) if cache is not None else None
        if cached_bytes is not None:
            try:
                duration = wav_duration(cached_bytes)
                self._send_wav(cached_bytes, voice, duration, 0.0, cached=True)
                print(
                    f"[qwen3] {time.strftime('%H:%M:%S')} {voice} {len(text)} chars "
                    f"-> {duration:.2f}s audio (cached)",
                    flush=True,
                )
                return
            except (EOFError, wave.Error):
                # Unreadable cache entry: regenerate and overwrite it below.
                pass

        try:
            result = engine.synthesize(text, voice, request_id)
        except Exception as exc:  # pragma: no cover - defensive HTTP boundary
            traceback.print_exc()
            self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if result is None:
            self._send_json(
                409,
                {"ok": False, "error": "superseded by a newer request", "cancelled": True},
            )
            print(
                f"[qwen3] {time.strftime('%H:%M:%S')} {voice} {len(text)} chars "
                "-> skipped (superseded)",
                flush=True,
            )
            return

        wav_bytes, duration, elapsed_ms = result
        if cache is not None:
            cache.put(voice, text, wav_bytes)
        self._send_wav(wav_bytes, voice, duration, elapsed_ms)
        print(
            f"[qwen3] {time.strftime('%H:%M:%S')} {voice} {len(text)} chars "
            f"-> {duration:.2f}s audio in {elapsed_ms:.0f}ms",
            flush=True,
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local offline Qwen3-TTS 1.7B helper for Zhongwen TTS")
    parser.add_argument("--host", default=DEFAULT_HOST, help="bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ZHONGWEN_TTS_PORT", DEFAULT_PORT)))
    parser.add_argument(
        "--qwen-model-dir",
        default=os.environ.get("ZHONGWEN_TTS_QWEN_MODEL_DIR"),
        help="Qwen3-TTS model directory",
    )
    parser.add_argument(
        "--cache-dir",
        default=os.environ.get("ZHONGWEN_TTS_CACHE_DIR"),
        help="persistent audio cache directory (default: <data dir>/cache)",
    )
    parser.add_argument(
        "--max-cache-gb",
        type=float,
        default=float(os.environ.get("ZHONGWEN_TTS_MAX_CACHE_GB", str(DEFAULT_MAX_CACHE_GB))),
        help=f"maximum disk cache size in GB, LRU eviction (default: {DEFAULT_MAX_CACHE_GB:g}; 0 = unlimited)",
    )
    parser.add_argument("--no-cache", action="store_true", help="disable the persistent audio cache")
    parser.add_argument("--verbose", action="store_true", help="log every HTTP request")
    args = parser.parse_args(argv)

    if args.max_cache_gb < 0:
        print("Error: --max-cache-gb must be 0 or greater", file=sys.stderr)
        return 2

    try:
        model_dir = find_qwen3_model_dir(args.qwen_model_dir)
    except FileNotFoundError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(f"Loading Qwen3-TTS 1.7B from {model_dir} ...", flush=True)
    started = time.time()
    try:
        engine = Qwen3Engine(model_dir)
    except Exception as exc:
        print(f"Error: could not load Qwen3-TTS engine: {exc}", file=sys.stderr)
        return 1
    print(
        f"Qwen3-TTS 1.7B ready in {time.time() - started:.1f}s | {engine.device} | CUDA bf16",
        flush=True,
    )

    cache: DiskAudioCache | None = None
    if args.no_cache:
        print("Persistent audio cache: disabled", flush=True)
    else:
        cache_dir = (
            Path(args.cache_dir).expanduser()
            if args.cache_dir
            else default_data_dir() / "cache"
        )
        max_bytes = int(args.max_cache_gb * (1024 ** 3)) if args.max_cache_gb > 0 else 0
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            cache = DiskAudioCache(cache_dir, max_bytes)
            count, used = cache.stats()
            cap_text = "unlimited" if max_bytes == 0 else f"{args.max_cache_gb:g} GB"
            print(
                f"Persistent audio cache: {cache_dir} "
                f"({count} clips, {used / (1024 ** 3):.3f} GB used, cap {cap_text}, LRU)",
                flush=True,
            )
        except OSError as exc:
            print(f"Warning: could not use cache directory {cache_dir}: {exc}", file=sys.stderr)

    TtsHandler.engine = engine
    TtsHandler.cache = cache
    TtsHandler.verbose = args.verbose
    server = ThreadingHTTPServer((args.host, args.port), TtsHandler)
    print(
        f"Listening on http://{args.host}:{args.port} | engine: qwen3 (Ctrl+C to stop)",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping.", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
