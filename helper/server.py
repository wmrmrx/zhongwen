#!/usr/bin/env python3
"""Local offline Mandarin TTS helper for Zhongwen TTS.

Serves Qwen3-TTS 0.6B CustomVoice on an NVIDIA GPU through a tiny HTTP server
bound only to 127.0.0.1. Generated audio is cached persistently on disk.

Usage:
    helper/start.sh [--port 8766]

Endpoints:
    GET /health
    GET /tts?text=你好&engine=qwen3&voice=vivian
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import io
import json
import logging
import os
import sys
import threading
import time
import traceback
import wave
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import numpy as np

ENGINE_NAME = "qwen3-tts-0.6b-customvoice"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766
DEFAULT_MAX_CACHE_GB = 10.0
MAX_TEXT_LENGTH = 200

# Qwen3-TTS 0.6B CustomVoice speakers.
QWEN3_VOICES = {
    "vivian": {"speaker": "Vivian", "label": "Vivian — bright young female (Chinese)"},
    "serena": {"speaker": "Serena", "label": "Serena — warm, gentle female (Chinese)"},
    "uncle_fu": {"speaker": "Uncle_Fu", "label": "Uncle Fu — seasoned, mellow male (Chinese)"},
    "dylan": {"speaker": "Dylan", "label": "Dylan — youthful Beijing male"},
    "eric": {"speaker": "Eric", "label": "Eric — lively Chengdu male"},
    "ryan": {"speaker": "Ryan", "label": "Ryan — dynamic male (English)"},
    "aiden": {"speaker": "Aiden", "label": "Aiden — sunny male (English)"},
    "ono_anna": {"speaker": "Ono_Anna", "label": "Ono Anna — playful female (Japanese)"},
    "sohee": {"speaker": "Sohee", "label": "Sohee — warm female (Korean)"},
}
QWEN3_DEFAULT_VOICE = "vivian"


def default_data_dir() -> Path:
    override = os.environ.get("ZHONGWEN_TTS_DATA_DIR")
    if override:
        return Path(override).expanduser()
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "zhongwen-tts"


def _has_qwen3_model(path: Path) -> bool:
    return (
        (path / "model.safetensors").is_file()
        and (path / "config.json").is_file()
        and (path / "speech_tokenizer").is_dir()
    )


def find_qwen3_model_dir(explicit: str | None) -> Path:
    if explicit:
        path = Path(explicit).expanduser()
        if _has_qwen3_model(path):
            return path
        raise FileNotFoundError(f"No Qwen3-TTS model found in {path}")

    data_dir = default_data_dir()
    local = Path(__file__).resolve().parent / "models"
    candidates = [
        data_dir / "qwen3" / "Qwen3-TTS-12Hz-0.6B-CustomVoice",
        data_dir / "qwen3",
        local / "qwen3" / "Qwen3-TTS-12Hz-0.6B-CustomVoice",
    ]
    for candidate in candidates:
        if _has_qwen3_model(candidate):
            return candidate
    raise FileNotFoundError(
        "Qwen3-TTS model not found. Run helper/install.sh first "
        f"(expected it under {data_dir / 'qwen3'})."
    )


def _wav_duration(wav_bytes: bytes) -> float:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wav:
        frame_rate = wav.getframerate() or 24000
        return wav.getnframes() / float(frame_rate)


def _trim_silence(samples: np.ndarray, sample_rate: int) -> np.ndarray:
    """Trim leading/trailing silence while keeping a short natural padding."""
    if samples.size == 0:
        return samples
    frame_len = max(1, int(sample_rate * 0.01))
    frame_count = samples.size // frame_len
    if frame_count == 0:
        return samples
    frames = samples[:frame_count * frame_len].reshape(frame_count, frame_len)
    frame_rms = np.sqrt(np.mean(frames * frames, axis=1))
    peak = float(np.max(np.abs(samples)))
    threshold = max(0.002, peak * 0.01)
    active = np.where(frame_rms >= threshold)[0]
    if active.size == 0:
        return samples
    lead_pad = int(sample_rate * 0.05)
    tail_pad = int(sample_rate * 0.08)
    start = max(0, int(active[0]) * frame_len - lead_pad)
    end = min(samples.size, (int(active[-1]) + 1) * frame_len + tail_pad)
    return samples[start:end]


def _encode_wav(samples, sample_rate: int) -> tuple[bytes, float]:
    samples = np.asarray(samples, dtype=np.float32).reshape(-1)
    if samples.size == 0:
        raise RuntimeError("Qwen3-TTS returned empty audio")
    pcm = np.clip(samples * 32767.0, -32768.0, 32767.0).astype("<i2")

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(int(sample_rate))
        wav.writeframes(pcm.tobytes())
    duration = samples.size / float(sample_rate)
    return buffer.getvalue(), duration


def _cache_path(cache_dir: Path, voice: str, text: str) -> Path:
    key = f"qwen3\0{voice}\0{text}".encode("utf-8")
    digest = hashlib.sha256(key).hexdigest()
    return cache_dir / "qwen3" / voice / f"{digest}.wav"


class DiskAudioCache:
    """Persistent LRU cache for generated WAV clips, capped by total bytes."""

    def __init__(self, cache_dir: Path, max_bytes: int):
        self.cache_dir = cache_dir
        self.max_bytes = max_bytes  # 0 means unlimited
        self._lock = threading.Lock()
        self._entries: OrderedDict[Path, int] = OrderedDict()
        self.total_bytes = 0
        self._load()

    def _load(self) -> None:
        try:
            files = [p for p in self.cache_dir.rglob("*.wav") if p.is_file()]
        except OSError:
            files = []
        timed = []
        for path in files:
            try:
                stats = path.stat()
            except OSError:
                continue
            timed.append((stats.st_mtime, path, stats.st_size))
        # Oldest modification time first = least recently used.
        timed.sort(key=lambda item: item[0])
        for _, path, size in timed:
            self._entries[path] = size
            self.total_bytes += size
        evicted = self._evict_locked()
        if evicted[0]:
            print(
                f"[cache] evicted {evicted[0]} old clip(s) ({evicted[1] / 1e6:.1f} MB) at startup",
                flush=True,
            )

    def _evict_locked(self) -> tuple[int, int]:
        count = 0
        freed = 0
        if not self.max_bytes:
            return count, freed
        while self.total_bytes > self.max_bytes and self._entries:
            path, size = self._entries.popitem(last=False)
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            self.total_bytes -= size
            count += 1
            freed += size
        return count, freed

    def get(self, voice: str, text: str) -> bytes | None:
        path = _cache_path(self.cache_dir, voice, text)
        with self._lock:
            if path not in self._entries:
                return None
            try:
                data = path.read_bytes()
            except OSError:
                self.total_bytes -= self._entries.pop(path, 0)
                return None
            # Update recency in memory and on disk so LRU survives restarts.
            try:
                os.utime(path, None)
            except OSError:
                pass
            self._entries.move_to_end(path)
            old_size = self._entries.get(path, len(data))
            if old_size != len(data):
                self.total_bytes += len(data) - old_size
                self._entries[path] = len(data)
            return data

    def put(self, voice: str, text: str, data: bytes) -> None:
        path = _cache_path(self.cache_dir, voice, text)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp_file = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp_file.write_bytes(data)
            os.replace(tmp_file, path)
        except OSError:
            return

        evicted = (0, 0)
        with self._lock:
            if path in self._entries:
                self.total_bytes -= self._entries.pop(path)
            self._entries[path] = len(data)
            self.total_bytes += len(data)
            evicted = self._evict_locked()
        if evicted[0]:
            print(
                f"[cache] evicted {evicted[0]} least-recently-used clip(s) "
                f"({evicted[1] / 1e6:.1f} MB) to stay under the cache cap",
                flush=True,
            )

    def stats(self) -> tuple[int, int]:
        with self._lock:
            return len(self._entries), self.total_bytes

    def remove_text(self, text: str) -> int:
        """Remove cached clips for this word across every voice."""
        removed = 0
        with self._lock:
            for voice in QWEN3_VOICES:
                path = _cache_path(self.cache_dir, voice, text)
                if path in self._entries:
                    self.total_bytes -= self._entries.pop(path)
                try:
                    if path.exists():
                        path.unlink()
                        removed += 1
                except OSError:
                    pass
        return removed


class Qwen3Engine:
    """Thread-safe wrapper around Qwen3-TTS 0.6B CustomVoice on CUDA."""

    def __init__(self, model_dir: Path):
        self.model_dir = model_dir
        # Importing qwen_tts / loading the model is noisy; keep helper logs clean.
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
            os.environ.setdefault("TRITON_DEFAULT_FP_FUSION", "1")
            import torch
            from qwen_tts import Qwen3TTSModel

            if not torch.cuda.is_available():
                raise RuntimeError(
                    "CUDA GPU is not available to PyTorch (torch.cuda.is_available() is False)"
                )
            logging.getLogger("transformers").setLevel(logging.ERROR)
            logging.getLogger("transformers.generation.utils").setLevel(logging.ERROR)
            self.model = Qwen3TTSModel.from_pretrained(
                str(model_dir),
                device_map="cuda:0",
                dtype=torch.bfloat16,
                attn_implementation="sdpa",
            )
        self.torch = torch
        self.lock = threading.Lock()
        self._schedule_lock = threading.Lock()
        self._request_counter = 0
        self._latest_request_id = 0
        self.sample_rate = 24000
        self.device = torch.cuda.get_device_name(0)

    def new_request_id(self) -> int:
        """Register a new request; any older waiting request becomes stale."""
        with self._schedule_lock:
            self._request_counter += 1
            self._latest_request_id = self._request_counter
            return self._request_counter

    def synthesize(self, text: str, voice: str, request_id: int | None = None):
        """Synthesize, or return None if a newer request superseded this one.

        Qwen3-TTS sampling occasionally produces a near-silent clip or a
        runaway-long clip for short words. Those must never be cached or
        played, so validate the waveform and retry before giving up.
        """
        voice_info = QWEN3_VOICES.get(voice) or QWEN3_VOICES[QWEN3_DEFAULT_VOICE]
        started = time.perf_counter()
        max_attempts = 4
        # Validation happens after leading/trailing silence is trimmed, so this
        # caps actual speech length rather than padding around it.
        max_duration = max(2.0, len(text) * 1.0 + 1.0)
        last_problem = "no audio produced"

        for attempt in range(1, max_attempts + 1):
            with self.lock:
                # Requests queue behind the one generation currently running. Once
                # this request gets its turn, skip it if the user has moved on to a
                # newer word, so stale words never pile up on the GPU.
                if request_id is not None and request_id != self._latest_request_id:
                    return None
                wavs, sample_rate = self.model.generate_custom_voice(
                    text=text,
                    language="Chinese",
                    speaker=voice_info["speaker"],
                )
                try:
                    self.torch.cuda.synchronize()
                except Exception:
                    pass

            if wavs:
                sample_rate = int(sample_rate or self.sample_rate)
                samples = np.asarray(wavs[0], dtype=np.float32).reshape(-1)
                samples = _trim_silence(samples, sample_rate)
                duration = samples.size / float(sample_rate)
                if samples.size:
                    peak = float(np.max(np.abs(samples)))
                    rms = float(np.sqrt(np.mean(samples * samples)))
                else:
                    peak = 0.0
                    rms = 0.0
                if (
                    duration >= 0.12
                    and duration <= max_duration
                    and peak >= 0.05
                    and rms >= 0.012
                ):
                    wav_bytes, _ = _encode_wav(samples, sample_rate)
                    elapsed_ms = (time.perf_counter() - started) * 1000.0
                    return wav_bytes, duration, elapsed_ms
                last_problem = (
                    f"invalid audio (duration {duration:.2f}s, peak {peak:.3f}, rms {rms:.4f})"
                )
            else:
                last_problem = "empty audio"

            if attempt < max_attempts:
                print(
                    f"[qwen3] {last_problem}; retrying ({attempt}/{max_attempts})",
                    flush=True,
                )

        if request_id is not None and request_id != self._latest_request_id:
            return None
        raise RuntimeError(f"Qwen3-TTS failed to produce valid audio: {last_problem}")


class TtsHandler(BaseHTTPRequestHandler):
    engine: Qwen3Engine | None = None
    cache: DiskAudioCache | None = None
    verbose = False
    server_version = "ZhongwenTtsHelper/2.1"

    # --- helpers -----------------------------------------------------------
    def _cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Cache-Control", "no-store")

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self._cors_headers()
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            # The extension aborted this request because the user moved on.
            pass

    def log_message(self, fmt: str, *args) -> None:
        if self.verbose:
            super().log_message(fmt, *args)

    # --- audio cache -------------------------------------------------------
    def _send_wav(
        self,
        wav_bytes: bytes,
        voice: str,
        duration: float,
        elapsed_ms: float,
        cached: bool = False,
    ) -> None:
        try:
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(wav_bytes)))
            self.send_header("X-TTS-Engine", ENGINE_NAME)
            self.send_header("X-TTS-Voice", voice)
            self.send_header("X-TTS-Duration", f"{duration:.2f}")
            self.send_header("X-TTS-Generation-Ms", f"{elapsed_ms:.0f}")
            if cached:
                self.send_header("X-TTS-Cached", "1")
            self._cors_headers()
            self.end_headers()
            self.wfile.write(wav_bytes)
        except (BrokenPipeError, ConnectionResetError, OSError):
            # The extension aborted this request because the user moved on.
            pass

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

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/cache/clear":
            self._send_json(404, {"ok": False, "error": "not found"})
            return
        query = parse_qs(parsed.query)
        text = (query.get("text") or [""])[0].strip()
        if not text:
            self._send_json(400, {"ok": False, "error": "missing text"})
            return
        if len(text) > MAX_TEXT_LENGTH:
            self._send_json(400, {"ok": False, "error": f"text too long (max {MAX_TEXT_LENGTH})"})
            return
        removed = self.cache.remove_text(text) if self.cache is not None else 0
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
            self._send_json(
                400,
                {"ok": False, "error": f"unknown engine: {requested_engine}; available: qwen3"},
            )
            return

        text = (query.get("text") or [""])[0].strip()
        if not text:
            self._send_json(400, {"ok": False, "error": "missing text"})
            return
        if len(text) > MAX_TEXT_LENGTH:
            self._send_json(400, {"ok": False, "error": f"text too long (max {MAX_TEXT_LENGTH})"})
            return

        voice = (query.get("voice") or [QWEN3_DEFAULT_VOICE])[0].strip() or QWEN3_DEFAULT_VOICE
        if voice not in QWEN3_VOICES:
            self._send_json(
                400,
                {"ok": False, "error": f"unknown voice; choose one of {', '.join(QWEN3_VOICES)}"},
            )
            return

        # Every valid request supersedes older ones still waiting for the GPU,
        # including cache hits (which return immediately without using the GPU).
        request_id = engine.new_request_id()

        cache = self.cache
        cached_bytes = cache.get(voice, text) if cache is not None else None
        if cached_bytes is not None:
            try:
                duration = _wav_duration(cached_bytes)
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
    parser = argparse.ArgumentParser(description="Local offline Qwen3-TTS helper for Zhongwen TTS")
    parser.add_argument("--host", default=DEFAULT_HOST, help="bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ZHONGWEN_TTS_PORT", DEFAULT_PORT)))
    parser.add_argument("--qwen-model-dir", default=os.environ.get("ZHONGWEN_TTS_QWEN_MODEL_DIR"),
                        help="Qwen3-TTS model directory")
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

    print(f"Loading Qwen3-TTS 0.6B from {model_dir} ...", flush=True)
    started = time.time()
    try:
        engine = Qwen3Engine(model_dir)
    except Exception as exc:
        print(f"Error: could not load Qwen3-TTS engine: {exc}", file=sys.stderr)
        return 1
    print(
        f"Qwen3-TTS ready in {time.time() - started:.1f}s | {engine.device} | CUDA bf16",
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
