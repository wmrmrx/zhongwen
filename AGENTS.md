# AGENTS.md — Zhongwen TTS fork

## Layout and environment

- This repo is a Firefox fork of Zhongwen with local-speech additions. The speech path is entirely
  `qwen3` through the helper in this repo; there is no online TTS or browser-voice fallback.
- Inside the OpenCode container the repo is `/home/opencode/Public/zhongwen`; on the host the same
  folder is `~/Public/zhongwen` (`~/Public` is the only shared host folder).
- `~/Public/bin` is on the host PATH. Keep it clean: only the user-facing commands below belong
  there. Do **not** add a `helper.sh` to `Public/bin`.
- Python code targets Python 3.10+ (`X | None` annotations). The helper's runtime deps (`torch`,
  `qwen-tts`, `numpy`) live only in the helper venv; the CLI must remain stdlib-only.

## Helper server

- `helper/server.py` — stdlib HTTP server bound to `127.0.0.1:8766` (override with `--port`,
  `ZHONGWEN_TTS_PORT`).
  - `GET /health` — engine/device/default voice/voice labels.
  - `GET /tts?engine=qwen3&text=...&voice=...&no_cache=1` — returns `audio/wav`; headers include
    `X-TTS-Voice`, `X-TTS-Duration`, `X-TTS-Generation-Ms`, and `X-TTS-Cached: 1` on disk hits.
  - `POST /cache/clear?text=...` — removes cached clips for that text across all voices.
- `helper/qwen_engine.py` — Qwen3-TTS 1.7B CustomVoice wrapper (`QWEN3_VOICES`,
  `QWEN3_DEFAULT_VOICE = "dylan"`, `MAX_TEXT_LENGTH = 200`). Validates/retries clips before they
  can be cached. Voice defaults live here; the standalone CLI duplicates the voice list so keep
  them in sync.
- `helper/audio_cache.py` — persistent LRU cache, default cap 10 GB (`--max-cache-gb`, `0` =
  unlimited). Cache key:
  `sha256(f"qwen3-1.7b\0{voice}\0{text}")` under
  `~/.local/share/zhongwen-tts/cache/qwen3-1.7b/<voice>/<digest>.wav`.
  Last access refreshes file mtime for LRU. Relevant env vars:
  `ZHONGWEN_TTS_DATA_DIR`, `ZHONGWEN_TTS_CACHE_DIR`, `ZHONGWEN_TTS_PORT`,
  `ZHONGWEN_TTS_MAX_CACHE_GB`.
- `helper/start.sh` — starts `server.py` using the venv at
  `~/.local/share/zhongwen-tts/venv`. It resolves symlinks, so it can be launched through the
  `Public/bin/zhongwen-tts` symlink. Extra args pass through to `server.py`.
- `helper/install.sh` — creates the venv and downloads the Qwen3 model (requires NVIDIA GPU).

## CLI (`zhongwen-tts-cli`)

- Source: `helper/zhongwen-tts-cli` (executable, single self-contained stdlib-only Python file;
  do not add sibling imports).
- Installed host copy: `~/Public/bin/zhongwen-tts-cli`. If you change the CLI, copy it there too:
  `cp helper/zhongwen-tts-cli ~/Public/bin/zhongwen-tts-cli` and keep it executable.
- `Public/bin/zhongwen-tts` is a relative symlink to `../zhongwen/helper/start.sh` (starts the
  helper server). It is intentionally the only helper entry in `bin/`.
- Behavior: cache-first by reading the WAV straight from disk (works while the helper is stopped),
  otherwise requests synthesis from the helper over HTTP. Cached hits call `os.utime` to preserve
  LRU. `--no-cache` sends `no_cache=1` and bypasses both reads and writes.
- Commands:
  - `zhongwen-tts-cli TEXT...` (implicit `say`) — speak; reads stdin if piped or text is `-`.
  - `say` options: `-v/--voice`, `-o/--output FILE` (`-` = raw WAV stdout), `--no-cache`,
    `--player CMD` (`{file}` placeholder supported), `--timeout`, `-q`.
  - `cache stats [--json] [-v]`, `cache list [--json] [--paths] [-v]`,
    `cache clear TEXT... [-v]`, `cache clear --all [-v]`, `cache path`.
  - `voices`, `status [--json]`.
  - Shared options: `--cache-dir`, `--helper-url`.
- Env vars: `ZHONGWEN_TTS_VOICE` (default `dylan`), `ZHONGWEN_TTS_URL` (default
  `http://127.0.0.1:8766`), `ZHONGWEN_TTS_CACHE_DIR`.
- Playback auto-detects `ffplay`, `pw-play`, `paplay`, `mpv`, `play`, `aplay`, `afplay`; with no
  player available use `-o` or `--player`.
- Cache commands modify the on-disk cache directly rather than calling the server, so they work
  when it is offline. A running helper cleans up stale in-memory entries on next lookup.
- Text longer than 200 characters is rejected with an error; chunking is not implemented in the
  CLI (the extension has its own selection chunking in `background.js`).

## Testing caveats

- The host helper may already be running on `127.0.0.1:8766` (container uses host networking).
  For offline/cache tests pass a dead `--helper-url` (e.g. `http://127.0.0.1:1`) and a temporary
  `ZHONGWEN_TTS_DATA_DIR` / `--cache-dir` so tests do not touch the real cache or GPU.
- The container may not have `python3` preinstalled; `apk add --no-cache python3` is ephemeral and
  sufficient for CLI tests. Use `python3 -m py_compile` for syntax checks.
- The CLI copy in `Public/bin` and `helper/zhongwen-tts-cli` should stay byte-identical.
