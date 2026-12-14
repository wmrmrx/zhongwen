#!/usr/bin/env python3
"""Build an installable XPI (ZIP) for Zhongwen TTS.

Usage:
    python3 tools/package.py

The resulting archive is written to dist/zhongwen-tts-<version>.xpi and can be
loaded temporarily from about:debugging or submitted for signing.
"""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXCLUDED_DIRS = {".git", ".github", "dist", "node_modules", "tools", "helper", "__pycache__"}
EXCLUDED_FILES = {
    ".eslintrc.json",
    ".gitattributes",
    ".gitignore",
    "package-lock.json",
    "package.json",
}
EXCLUDED_SUFFIXES = {".pyc", ".pyo", ".map"}


def should_include(path: Path) -> bool:
    relative = path.relative_to(ROOT)
    if any(part in EXCLUDED_DIRS for part in relative.parts[:-1]):
        return False
    if relative.name in EXCLUDED_FILES:
        return False
    if path.suffix in EXCLUDED_SUFFIXES:
        return False
    return path.is_file()


def main() -> int:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    out_dir = ROOT / "dist"
    out_dir.mkdir(exist_ok=True)
    out_path = out_dir / f"zhongwen-tts-{manifest['version']}.xpi"

    files = sorted(path for path in ROOT.rglob("*") if should_include(path))
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in files:
            archive.write(path, path.relative_to(ROOT).as_posix())

    size_mb = out_path.stat().st_size / (1024 * 1024)
    print(f"Built {out_path} ({size_mb:.2f} MB, {len(files)} files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
