"""Qwen3-TTS 1.7B CustomVoice engine wrapper for the local helper."""

from __future__ import annotations

import contextlib
import io
import logging
import os
import threading
import time
import wave
from pathlib import Path

import numpy as np

ENGINE_NAME = "qwen3-tts-1.7b-customvoice"
MAX_TEXT_LENGTH = 200

# Qwen3-TTS 1.7B CustomVoice speakers.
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
QWEN3_DEFAULT_VOICE = "dylan"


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
        data_dir / "qwen3" / "Qwen3-TTS-12Hz-1.7B-CustomVoice",
        data_dir / "qwen3",
        local / "qwen3" / "Qwen3-TTS-12Hz-1.7B-CustomVoice",
    ]
    for candidate in candidates:
        if _has_qwen3_model(candidate):
            return candidate
    raise FileNotFoundError(
        "Qwen3-TTS model not found. Run helper/install.sh first "
        f"(expected it under {data_dir / 'qwen3'})."
    )


def wav_duration(wav_bytes: bytes) -> float:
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


def _encode_wav(samples: np.ndarray, sample_rate: int) -> bytes:
    pcm = np.clip(samples * 32767.0, -32768.0, 32767.0).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(int(sample_rate))
        wav.writeframes(pcm.tobytes())
    return buffer.getvalue()


class Qwen3Engine:
    """Thread-safe wrapper around Qwen3-TTS 1.7B CustomVoice on CUDA."""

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

        Qwen3-TTS sampling occasionally produces a near-silent clip, a drawn-out
        clip, or a runaway-long clip for short words. Validate after trimming
        silence and retry; invalid clips must never be cached or played.
        """
        voice_info = QWEN3_VOICES.get(voice) or QWEN3_VOICES[QWEN3_DEFAULT_VOICE]
        started = time.perf_counter()
        max_attempts = 4
        max_duration = max(2.0, len(text) * 1.0 + 1.0)
        # Talker produces one codec frame per token at 12.5 Hz; cap tokens so a
        # runaway generation can't stall the GPU for tens of seconds.
        max_tokens = min(512, max(40, 24 + len(text) * 20))
        last_problem = "no audio produced"

        for attempt in range(1, max_attempts + 1):
            with self.lock:
                # Skip requests that waited behind the in-flight generation if
                # the user has already moved on to a newer word.
                if request_id is not None and request_id != self._latest_request_id:
                    return None
                wavs, sample_rate = self.model.generate_custom_voice(
                    text=text,
                    language="Chinese",
                    speaker=voice_info["speaker"],
                    max_new_tokens=max_tokens,
                )
                try:
                    self.torch.cuda.synchronize()
                except Exception:
                    pass

            if not wavs:
                last_problem = "empty audio"
            else:
                sample_rate = int(sample_rate or self.sample_rate)
                samples = np.asarray(wavs[0], dtype=np.float32).reshape(-1)
                samples = _trim_silence(samples, sample_rate)
                duration = samples.size / float(sample_rate)
                peak = float(np.max(np.abs(samples))) if samples.size else 0.0
                rms = float(np.sqrt(np.mean(samples * samples))) if samples.size else 0.0
                if (
                    duration >= 0.12
                    and duration <= max_duration
                    and peak >= 0.05
                    and rms >= 0.012
                ):
                    wav_bytes = _encode_wav(samples, sample_rate)
                    elapsed_ms = (time.perf_counter() - started) * 1000.0
                    return wav_bytes, duration, elapsed_ms
                last_problem = (
                    f"invalid audio (duration {duration:.2f}s, peak {peak:.3f}, rms {rms:.4f})"
                )

            if attempt < max_attempts:
                print(
                    f"[qwen3] {last_problem}; retrying ({attempt}/{max_attempts})",
                    flush=True,
                )

        if request_id is not None and request_id != self._latest_request_id:
            return None
        raise RuntimeError(f"Qwen3-TTS failed to produce valid audio: {last_problem}")
