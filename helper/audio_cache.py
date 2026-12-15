"""Persistent LRU disk cache for generated TTS clips."""

from __future__ import annotations

import hashlib
import os
import threading
from collections import OrderedDict
from pathlib import Path

DEFAULT_MAX_CACHE_GB = 10.0
CACHE_NAMESPACE = "qwen3-1.7b"


def cache_path(cache_dir: Path, voice: str, text: str) -> Path:
    key = f"{CACHE_NAMESPACE}\0{voice}\0{text}".encode("utf-8")
    digest = hashlib.sha256(key).hexdigest()
    return cache_dir / CACHE_NAMESPACE / voice / f"{digest}.wav"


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
        path = cache_path(self.cache_dir, voice, text)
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
            return data

    def put(self, voice: str, text: str, data: bytes) -> None:
        path = cache_path(self.cache_dir, voice, text)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp_file = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp_file.write_bytes(data)
            os.replace(tmp_file, path)
        except OSError:
            return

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

    def remove_text(self, text: str, voices) -> int:
        """Remove cached clips for this word across every voice."""
        removed = 0
        with self._lock:
            for voice in voices:
                path = cache_path(self.cache_dir, voice, text)
                if path in self._entries:
                    self.total_bytes -= self._entries.pop(path)
                try:
                    if path.exists():
                        path.unlink()
                        removed += 1
                except OSError:
                    pass
        return removed
