#!/usr/bin/env python3
"""Local offline neural Mandarin TTS helper for Zhongwen TTS.

Supports two local engines, whichever is installed:

  * qwen3  - Qwen3-TTS 0.6B CustomVoice on an NVIDIA GPU (best quality)
  * kokoro - Kokoro-82M v1.1-zh on CPU (fast, CPU-friendly)

The helper binds only to 127.0.0.1 and never sends text over the network.

Usage:
    helper/start.sh [--port 8766] [--engine auto|qwen3|kokoro]

Endpoints:
    GET /health
    GET /tts?text=你好&engine=qwen3&voice=vivian&speed=1.0
    GET /tts?text=你好&engine=kokoro&voice=zf_001&speed=1.0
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import numpy as np

ENGINE_NAMES = {
    "kokoro": "kokoro-82m-v1.1-zh",
    "qwen3": "qwen3-tts-0.6b-customvoice",
}
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766
MAX_TEXT_LENGTH = 200

# Curated Kokoro v1.1-zh voices.
KOKORO_VOICES = {
    "zf_001": {"sid": 3, "label": "Qinglan 晴岚 — female, clear"},
    "zf_073": {"sid": 40, "label": "Ruoxi 若溪 — female, soft"},
    "zm_009": {"sid": 58, "label": "Yunzhou 云舟 — male, steady"},
    "zm_010": {"sid": 59, "label": "Jingche 景澈 — male, brighter"},
}
KOKORO_DEFAULT_VOICE = "zf_001"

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


def _has_kokoro_model(path: Path) -> bool:
    return (path / "model.onnx").is_file() or (path / "model.int8.onnx").is_file()


def find_kokoro_model_dir(explicit: str | None) -> Path:
    if explicit:
        path = Path(explicit).expanduser()
        if _has_kokoro_model(path):
            return path
        raise FileNotFoundError(f"No Kokoro model found in {path}")

    data_dir = default_data_dir()
    candidates = [data_dir / name for name in ("kokoro-multi-lang-v1_1", "kokoro-int8-multi-lang-v1_1")]
    local = Path(__file__).resolve().parent / "models"
    candidates += [local / name for name in ("kokoro-multi-lang-v1_1", "kokoro-int8-multi-lang-v1_1")]
    for candidate in candidates:
        if _has_kokoro_model(candidate):
            return candidate
    raise FileNotFoundError(
        "Kokoro model not found. Run helper/install.sh first "
        f"(expected it under {data_dir})."
    )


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
        "Qwen3-TTS model not found. Run helper/install-qwen3.sh first "
        f"(expected it under {data_dir / 'qwen3'})."
    )


def _wav_duration(wav_bytes: bytes) -> float:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wav:
        frame_rate = wav.getframerate() or 24000
        return wav.getnframes() / float(frame_rate)


def _encode_wav(samples, sample_rate: int) -> tuple[bytes, float]:
    samples = np.asarray(samples, dtype=np.float32).reshape(-1)
    if samples.size == 0:
        raise RuntimeError("TTS engine returned empty audio")
    pcm = np.clip(samples * 32767.0, -32768.0, 32767.0).astype("<i2")

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(int(sample_rate))
        wav.writeframes(pcm.tobytes())
    duration = samples.size / float(sample_rate)
    return buffer.getvalue(), duration


class KokoroEngine:
    """Thread-safe wrapper around a warm sherpa-onnx Kokoro session (CPU)."""

    def __init__(self, model_dir: Path, threads: int):
        import sherpa_onnx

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
        self.device = "cpu"
        self.lock = threading.Lock()

    def synthesize(self, text: str, voice: str, speed: float) -> tuple[bytes, float, int]:
        voice_info = KOKORO_VOICES.get(voice) or KOKORO_VOICES[KOKORO_DEFAULT_VOICE]
        started = time.perf_counter()
        with self.lock:
            audio = self.tts.generate(text, sid=int(voice_info["sid"]), speed=float(speed))
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        sample_rate = int(audio.sample_rate or self.sample_rate)
        wav_bytes, duration = _encode_wav(audio.samples, sample_rate)
        return wav_bytes, duration, elapsed_ms


class Qwen3Engine:
    """Thread-safe wrapper around Qwen3-TTS 0.6B CustomVoice on CUDA."""

    def __init__(self, model_dir: Path):
        self.model_dir = model_dir
        # Importing qwen_tts / loading the model is noisy; keep helper logs clean.
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
            import torch
            from qwen_tts import Qwen3TTSModel

            if not torch.cuda.is_available():
                raise RuntimeError(
                    "CUDA GPU is not available to PyTorch (torch.cuda.is_available() is False)"
                )
            logging.getLogger("transformers").setLevel(logging.ERROR)
            self.model = Qwen3TTSModel.from_pretrained(
                str(model_dir),
                device_map="cuda:0",
                dtype=torch.bfloat16,
                attn_implementation="sdpa",
            )
        self.torch = torch
        self.lock = threading.Lock()
        self.sample_rate = 24000
        self.device = torch.cuda.get_device_name(0)

    def synthesize(self, text: str, voice: str, speed: float) -> tuple[bytes, float, int]:
        del speed  # Slow playback is handled by the extension's playbackRate.
        voice_info = QWEN3_VOICES.get(voice) or QWEN3_VOICES[QWEN3_DEFAULT_VOICE]
        started = time.perf_counter()
        with self.lock:
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                wavs, sample_rate = self.model.generate_custom_voice(
                    text=text,
                    language="Chinese",
                    speaker=voice_info["speaker"],
                )
            try:
                self.torch.cuda.synchronize()
            except Exception:
                pass
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        if not wavs:
            raise RuntimeError("Qwen3-TTS returned empty audio")
        wav_bytes, duration = _encode_wav(wavs[0], int(sample_rate or self.sample_rate))
        return wav_bytes, duration, elapsed_ms


def load_engines(args) -> tuple[dict[str, object], str | None]:
    engines: dict[str, object] = {}

    def wanted(name: str) -> bool:
        if name == "kokoro" and args.disable_kokoro:
            return False
        if name == "qwen3" and args.disable_qwen3:
            return False
        return args.engine in ("auto", name)

    if wanted("qwen3"):
        try:
            model_dir = find_qwen3_model_dir(args.qwen_model_dir)
            print(f"Loading Qwen3-TTS 0.6B from {model_dir} ...", flush=True)
            started = time.time()
            engine = Qwen3Engine(model_dir)
            engines["qwen3"] = engine
            print(
                f"  Qwen3-TTS ready in {time.time() - started:.1f}s | {engine.device} | CUDA bf16",
                flush=True,
            )
        except Exception as exc:
            print(f"Qwen3-TTS not loaded: {exc}", file=sys.stderr, flush=True)

    if wanted("kokoro"):
        try:
            model_dir = find_kokoro_model_dir(args.model_dir)
            print(f"Loading Kokoro-82M v1.1-zh from {model_dir} ...", flush=True)
            started = time.time()
            engine = KokoroEngine(model_dir, args.threads)
            engines["kokoro"] = engine
            print(
                f"  Kokoro ready in {time.time() - started:.1f}s | {engine.model_file} | "
                f"{engine.sample_rate} Hz | {engine.num_speakers} voices",
                flush=True,
            )
        except Exception as exc:
            print(f"Kokoro not loaded: {exc}", file=sys.stderr, flush=True)

    default_engine = next((name for name in ("qwen3", "kokoro") if name in engines), None)
    return engines, default_engine


class TtsHandler(BaseHTTPRequestHandler):
    engines: dict[str, object] = {}
    default_engine: str | None = None
    cache_dir: Path | None = None
    verbose = False
    server_version = "ZhongwenTtsHelper/1.2"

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

    # --- audio cache -------------------------------------------------------
    def _cache_file(self, engine_name: str, voice: str, text: str, speed: float) -> Path | None:
        if self.cache_dir is None:
            return None
        key = f"{engine_name}\0{voice}\0{text}\0{speed:.3f}".encode("utf-8")
        digest = hashlib.sha256(key).hexdigest()
        return self.cache_dir / engine_name / voice / f"{digest}.wav"

    def _send_wav(
        self,
        wav_bytes: bytes,
        engine_name: str,
        voice: str,
        duration: float,
        elapsed_ms: float,
        cached: bool = False,
    ) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(wav_bytes)))
        self.send_header("X-TTS-Engine", ENGINE_NAMES[engine_name])
        self.send_header("X-TTS-Voice", voice)
        self.send_header("X-TTS-Duration", f"{duration:.2f}")
        self.send_header("X-TTS-Generation-Ms", f"{elapsed_ms:.0f}")
        if cached:
            self.send_header("X-TTS-Cached", "1")
        self._cors_headers()
        self.end_headers()
        self.wfile.write(wav_bytes)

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
        if not self.engines:
            self._send_json(503, {"ok": False, "error": "no engines loaded"})
            return
        payload = {}
        for name, engine in self.engines.items():
            voices = KOKORO_VOICES if name == "kokoro" else QWEN3_VOICES
            payload[name] = {
                "engine": ENGINE_NAMES[name],
                "sample_rate": engine.sample_rate,
                "device": engine.device,
                "voices": {key: value["label"] for key, value in voices.items()},
            }
        self._send_json(
            200,
            {
                "ok": True,
                "default_engine": self.default_engine,
                "engines": payload,
            },
        )

    def _handle_tts(self, query: dict[str, list[str]]) -> None:
        if not self.engines:
            self._send_json(503, {"ok": False, "error": "no engines loaded"})
            return

        engine_name = (query.get("engine") or [self.default_engine or ""])[0].strip()
        if engine_name not in self.engines:
            self._send_json(
                503,
                {
                    "ok": False,
                    "error": f"engine not available: {engine_name or '(none)'}",
                    "available": sorted(self.engines),
                },
            )
            return
        engine = self.engines[engine_name]

        text = (query.get("text") or [""])[0].strip()
        if not text:
            self._send_json(400, {"ok": False, "error": "missing text"})
            return
        if len(text) > MAX_TEXT_LENGTH:
            self._send_json(400, {"ok": False, "error": f"text too long (max {MAX_TEXT_LENGTH})"})
            return

        voices = KOKORO_VOICES if engine_name == "kokoro" else QWEN3_VOICES
        default_voice = KOKORO_DEFAULT_VOICE if engine_name == "kokoro" else QWEN3_DEFAULT_VOICE
        voice = (query.get("voice") or [default_voice])[0].strip() or default_voice
        if voice not in voices:
            self._send_json(
                400,
                {"ok": False, "error": f"unknown voice for {engine_name}; choose one of {', '.join(voices)}"},
            )
            return

        speed_raw = (query.get("speed") or ["1.0"])[0]
        try:
            speed = float(speed_raw)
        except ValueError:
            self._send_json(400, {"ok": False, "error": "invalid speed"})
            return
        if not 0.5 <= speed <= 1.5:
            self._send_json(400, {"ok": False, "error": "speed must be between 0.5 and 1.5"})
            return

        cache_file = self._cache_file(engine_name, voice, text, speed)
        if cache_file is not None and cache_file.is_file():
            try:
                wav_bytes = cache_file.read_bytes()
                duration = _wav_duration(wav_bytes)
                self._send_wav(wav_bytes, engine_name, voice, duration, 0.0, cached=True)
                print(
                    f"[{engine_name}] {time.strftime('%H:%M:%S')} {voice} {len(text)} chars "
                    f"-> {duration:.2f}s audio (cached)",
                    flush=True,
                )
                return
            except (OSError, EOFError, wave.Error):
                # Unreadable cache entry: regenerate and overwrite it below.
                pass

        try:
            wav_bytes, duration, elapsed_ms = engine.synthesize(text, voice, speed)
        except Exception as exc:  # pragma: no cover - defensive HTTP boundary
            traceback.print_exc()
            self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if cache_file is not None:
            try:
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                tmp_file = cache_file.with_name(
                    f".{cache_file.name}.{os.getpid()}.{threading.get_ident()}.tmp"
                )
                tmp_file.write_bytes(wav_bytes)
                os.replace(tmp_file, cache_file)
            except OSError:
                pass

        self._send_wav(wav_bytes, engine_name, voice, duration, elapsed_ms)
        print(
            f"[{engine_name}] {time.strftime('%H:%M:%S')} {voice} {len(text)} chars "
            f"-> {duration:.2f}s audio in {elapsed_ms:.0f}ms",
            flush=True,
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local offline neural TTS helper for Zhongwen TTS")
    parser.add_argument("--host", default=DEFAULT_HOST, help="bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ZHONGWEN_TTS_PORT", DEFAULT_PORT)))
    parser.add_argument(
        "--engine",
        choices=("auto", "qwen3", "kokoro"),
        default=os.environ.get("ZHONGWEN_TTS_ENGINE", "auto"),
        help="engine to load (default: auto loads every installed engine; qwen3 is preferred)",
    )
    parser.add_argument("--disable-qwen3", action="store_true", help="do not load the Qwen3 GPU engine")
    parser.add_argument("--disable-kokoro", action="store_true", help="do not load the Kokoro CPU engine")
    parser.add_argument("--threads", type=int, default=int(os.environ.get("ZHONGWEN_TTS_THREADS", "4")),
                        help="CPU threads for Kokoro")
    parser.add_argument("--model-dir", default=os.environ.get("ZHONGWEN_TTS_MODEL_DIR"),
                        help="Kokoro model directory")
    parser.add_argument("--qwen-model-dir", default=os.environ.get("ZHONGWEN_TTS_QWEN_MODEL_DIR"),
                        help="Qwen3-TTS model directory")
    parser.add_argument(
        "--cache-dir",
        default=os.environ.get("ZHONGWEN_TTS_CACHE_DIR"),
        help="persistent audio cache directory (default: <data dir>/cache)",
    )
    parser.add_argument("--no-cache", action="store_true", help="disable the persistent audio cache")
    parser.add_argument("--verbose", action="store_true", help="log every HTTP request")
    args = parser.parse_args(argv)

    engines, default_engine = load_engines(args)
    if not engines:
        print(
            "Error: no TTS engines could be loaded. Run helper/install.sh "
            "(and helper/install-qwen3.sh for GPU support).",
            file=sys.stderr,
        )
        return 1

    if args.no_cache:
        cache_dir = None
        print("Persistent audio cache: disabled", flush=True)
    else:
        cache_dir = (
            Path(args.cache_dir).expanduser()
            if args.cache_dir
            else default_data_dir() / "cache"
        )
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            print(f"Persistent audio cache: {cache_dir}", flush=True)
        except OSError as exc:
            print(f"Warning: could not use cache directory {cache_dir}: {exc}", file=sys.stderr)
            cache_dir = None

    TtsHandler.engines = engines
    TtsHandler.default_engine = default_engine
    TtsHandler.cache_dir = cache_dir
    TtsHandler.verbose = args.verbose
    server = ThreadingHTTPServer((args.host, args.port), TtsHandler)
    available = ", ".join(sorted(engines))
    print(
        f"Listening on http://{args.host}:{args.port} | engines: {available} | default: {default_engine} "
        "(Ctrl+C to stop)",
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
