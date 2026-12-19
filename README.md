# 中文 Zhongwen TTS (Firefox fork)

> **This is a fork of [cschiller/zhongwen](https://github.com/cschiller/zhongwen) based on its
> `firefox` branch.** It keeps Zhongwen's dictionary, word list, and keyboard-first reading flow,
> and adds Mandarin text-to-speech pronunciation. Licensed under GPL-2.0, like upstream.

## TTS fork additions

- **Speak the current word:** press <kbd>P</kbd> while a pop-up is open. Press <kbd>Shift</kbd> + <kbd>P</kbd>
  for slow playback.
- **Clickable controls:** every word pop-up now has **Pronounce** and **Slow** buttons, so mouse users
  get TTS too.
- **Qwen3-TTS voice only:** all speech comes from **Qwen3-TTS 1.7B CustomVoice** through the local
  GPU helper (no online TTS, no browser voice fallback). Options has a five-voice selector (default:
  **Dylan**) and **Test pronunciation** buttons. If the helper is not running, the pop-up reports
  `Qwen3 helper unavailable` instead of playing anything.
- **Auto-play (on by default):** speak each hovered word immediately when its pop-up opens (can be
  turned off in Options). Moving to another word or moving away stops the current auto-speech; stale
  requests are aborted and the helper drops superseded requests, so hovered words don't pile up in a
  queue.
- **Pronounce selected text:** select text on any page and right-click, then choose
  **Pronounce selection with Qwen3**. Long selections (up to 1000 characters) are split at sentence and
  clause punctuation or newlines into chunks of about 60 characters, synthesized one after another,
  and played in sequence. This path always synthesizes fresh audio: it bypasses both the extension's
  memory cache and the helper's disk cache. Longer selections are rejected with a brief notice.
  Selection pronunciation has priority over hover/Auto Pronounce: hover pop-ups still work, but
  they won't interrupt selection playback (press <kbd>Esc</kbd> to cancel it early).
- **Per-word cache clearing:** if a generated clip sounds wrong, press <kbd>Shift</kbd> + <kbd>C</kbd>
  (or click **Clear cache** in the pop-up) to delete cached audio for the selected word from both the
  extension's memory cache and the helper's disk cache. It then immediately regenerates and plays a
  fresh clip for that word.
- **Live option updates:** changing TTS or pop-up options applies to open tabs immediately.
- **Lazy dictionary loading:** lookups still work if a word is hovered before the dictionary has
  finished loading.

No words are sent over the network: speech is synthesized locally by Qwen3-TTS on your GPU.

### Offline voice: Qwen3-TTS 1.7B (NVIDIA GPU)

The local helper serves Qwen3-TTS 12Hz 1.7B CustomVoice (Apache-2.0), a 2026 open-weight model
with natural, more stable Mandarin, on `127.0.0.1:8766`. It runs in BF16 on an NVIDIA GPU using
about **3.9 GB VRAM** (tested on an RTX 4060 Laptop 8 GB). The model download is about 4.3 GB.

Install once (requires an NVIDIA GPU):

```bash
cd ~/Projects/zhongwen
helper/install.sh
```

Start the helper while you want offline neural speech (keep this terminal open, or run it as a
service). If you added the recommended bash alias, simply run `zhongwen-tts`:

```bash
zhongwen-tts
# or: helper/start.sh
```

Then open **Options → Text-to-Speech** and choose the Qwen3-TTS voice (Dylan by default).
Everything is installed under `~/.local/share/zhongwen-tts/`; no system packages or root access are
needed. The helper binds only to `127.0.0.1` and never sends text over the network.

**Audio caching:** the first playback of a new word is synthesized on demand (about 1–2 s), then
saved to `~/.local/share/zhongwen-tts/cache/qwen3-1.7b/<voice>/`. Leading and trailing silence is trimmed
from each clip before playback/caching, so short words don't sit in silence before speaking.
Generated clips are validated before caching: near-silent, sluggish/runaway-long outputs are retried
and never written to the cache. If all retries fail, the helper returns an error and the pop-up
reports it. Every later playback of that word and
voice is served from disk in milliseconds, even after restarting the helper or Firefox. The cache is
capped at **10 GB by default** with LRU eviction: when the cap is exceeded, the least recently used
clips (by last play time, persisted across restarts) are deleted first. Change the cap with
`--max-cache-gb N` (for example `helper/start.sh --max-cache-gb 25`; `0` means unlimited), disable
the cache with `--no-cache`, or move it with `--cache-dir PATH` (or the `ZHONGWEN_TTS_MAX_CACHE_GB`,
`ZHONGWEN_TTS_CACHE_DIR` environment variables). If several pronunciation requests arrive while the
GPU is busy, only the newest one is allowed to run next; older waiting requests return immediately
as superseded.

### Command-line client

`helper/zhongwen-tts-cli` is a small stdlib-only Python CLI for the same helper and disk cache.
It does not need the helper's virtualenv. Cached clips are read straight from disk (so they still
play when the helper is stopped); uncached text is sent to the running helper. The default voice is
Dylan, or `$ZHONGWEN_TTS_VOICE`; the helper URL and cache directory can be set with
`$ZHONGWEN_TTS_URL` and `$ZHONGWEN_TTS_CACHE_DIR` or `--helper-url` / `--cache-dir`.

```bash
# Optional: put it on PATH or add an alias
ln -s ~/Projects/zhongwen/helper/zhongwen-tts-cli ~/.local/bin/zhongwen-tts-cli
# alias zhtts=~/Projects/zhongwen/helper/zhongwen-tts-cli

zhongwen-tts-cli 你好                         # speak (cache first, then helper)
zhongwen-tts-cli say -v vivian "你好"         # choose a voice
zhongwen-tts-cli say -o hello.wav "你好"      # save WAV instead of playing
zhongwen-tts-cli say -o - "你好" > hello.wav  # WAV to stdout
echo "你好" | zhongwen-tts-cli                # read text from stdin
zhongwen-tts-cli say --no-cache "你好"        # bypass cache, synthesize fresh

zhongwen-tts-cli voices                       # list available voices
zhongwen-tts-cli status                       # helper health + cache summary
zhongwen-tts-cli cache path                   # print the cache directory
zhongwen-tts-cli cache stats                  # clip counts and size per voice
zhongwen-tts-cli cache list                   # list clips, newest first
zhongwen-tts-cli cache clear "你好"           # delete cached clip(s) for text
zhongwen-tts-cli cache clear --all            # delete the whole cache
```

Playback uses the first available of `ffplay`, `pw-play`, `paplay`, `mpv`, `play`, `aplay`, or
`afplay`; override it with `--player` (for example `--player "mpv --no-video {file}"`). Text is
limited to the helper's 200-character per-request limit.

### Install this fork in Firefox

No build step is required:

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on…**.
3. Select `manifest.json` in this folder (or a packaged `.xpi` from `dist/`).

Temporary add-ons are removed when Firefox closes. For a permanent unsigned install, use a Firefox
build that allows unsigned extensions (`xpinstall.signatures.required = false` in Developer Edition
or Nightly) with the packaged XPI, or sign the XPI through Mozilla Add-ons. To build the XPI:

```bash
python3 tools/package.py
```

### Quick usage

1. Click the Zhongwen toolbar icon to turn it on.
2. Hover a Chinese word and navigate vim-style: <kbd>J</kbd>/<kbd>K</kbd> for next/previous word,
   <kbd>L</kbd>/<kbd>H</kbd> for next/previous character. The original <kbd>N</kbd>/<kbd>M</kbd>/<kbd>B</kbd>
   keys still work too.
3. Press <kbd>P</kbd> to pronounce the highlighted word, or <kbd>Shift</kbd> + <kbd>P</kbd> to hear it
   slowly. Press <kbd>Esc</kbd> to dismiss the pop-up and stop playback.
4. If a clip sounds wrong, press <kbd>Shift</kbd> + <kbd>C</kbd> (or click **Clear cache**) to remove
   the cached audio for that word; the next playback regenerates it.

---

The rest of this README is the upstream Zhongwen documentation.

# 中文 Zhongwen

[![Chrome Web Store Version](https://img.shields.io/chrome-web-store/v/kkmlkkjojmombglmlpbpapmhcaljjkde)](https://chrome.google.com/webstore/detail/zhongwen-chinese-english/kkmlkkjojmombglmlpbpapmhcaljjkde)
[![Chrome Users](https://img.shields.io/chrome-web-store/users/kkmlkkjojmombglmlpbpapmhcaljjkde?label=chrome%20users)](https://chrome.google.com/webstore/detail/zhongwen-chinese-english/kkmlkkjojmombglmlpbpapmhcaljjkde)
[![Mozilla Add-on Version](https://img.shields.io/amo/v/zhongwen)](https://addons.mozilla.org/en-US/firefox/addon/zhongwen/)
[![Firefox Users](https://img.shields.io/amo/users/zhongwen?label=firefox%20users)](https://addons.mozilla.org/en-US/firefox/addon/zhongwen/)

## A Chinese Pop-Up Dictionary and Learning Tool

This browser extension allows you to translate Chinese characters and words
by simply hovering over them with the mouse.  
It also contains useful features for learners of the Chinese language.

[![Chrome](https://developer.chrome.com/static/docs/webstore/branding/image/UV4C4ybeBTsZt43U4xis.png)](https://chrome.google.com/extensions/detail/kkmlkkjojmombglmlpbpapmhcaljjkde)
[![Firefox](https://blog.mozilla.org/addons/files/2015/11/get-the-addon.png)](https://addons.mozilla.org/en-US/firefox/addon/zhongwen)


## Highlights
- Supports both traditional and simplified characters.
- Includes a recent version of the widely used 
  [CEDICT](https://cc-cedict.org/wiki) Chinese English dictionary.
- Displays Hanyu Pinyin along both the simplified and traditional characters,
  however only showing either simplified or traditional characters
  can be configured as an option.
- As a learning aid it uses different colors for displaying the Pinyin
  syllables, depending on the tone of the Chinese character.
- Can be turned on and off with a single mouse-click.
- Highlights the characters whose translation is displayed in the pop-up
  window.
- Also supports keyboard navigation for translating the next character, the
  next word, or the previous character.
- **TTS fork addition:** speaks the highlighted word in Mandarin with
  <kbd>P</kbd> (normal) or <kbd>Shift</kbd> + <kbd>P</kbd> (slow), using a
  local Qwen3-TTS offline voice (NVIDIA GPU helper).
- Allows you to add words to a built-in word list. Words from this list can be
  exported to a text file for further processing, such as importing the words
  into [Anki](https://apps.ankiweb.net).
- Includes links to grammar and usage notes on the 
  [Chinese Grammar Wiki](https://resources.allsetlearning.com/chinese/grammar).
- Supports exporting words to the [Skritter](https://skritter.com) vocabulary 
  queue.


## Installation

### Chrome
The Zhongwen Chrome extension is available via the Chrome Web Store:  
https://chrome.google.com/extensions/detail/kkmlkkjojmombglmlpbpapmhcaljjkde

Simply click on the "Add to Chrome" button to start the installation.


### Firefox
The Zhongwen Firefox extension is available via the Firefox Add-Ons site:  
https://addons.mozilla.org/en-US/firefox/addon/zhongwen

Simply click on the "Add to Firefox" button to start the installation.


## How Does It Work?
Once Zhongwen is installed on your computer you'll see a little icon showing
the Zhongwen logo near the upper right-hand corner of your browser. By
clicking on this icon you can turn the extension on and off. Click on it and
wait until you see the word "On" displayed in red and white on top of the icon.
This tells you that the dictionary is active. If you want to turn it off again,
just click on the icon again and the red "On" label disappears. So with a
single mouse-click you can activate or deactivate the dictionary.

Once Zhongwen has been turned on, showing the red "On" label on the icon, you
can go to a web page in Chinese and point your mouse at some Chinese characters.
A pop-up window opens up automatically showing you the translation of the word
you were pointing at.

Zhongwen can translate both simplified characters as well as traditional
characters.


## What Information Does It Show?
By default, the pop-up window shows the following pieces of information:

- The Chinese characters forming the word you're pointing at with your mouse. If
  the simplified and the traditional forms differ, then both forms are shown.
- The corresponding Pinyin. The individual Pinyin syllables are shown in 
  different colors (see below).
- The English translation. Sometimes, Zhongwen finds more than one matching 
  entry in its dictionary. In this case it shows you all of the matching 
  entries.


## Zhuyin
If you want to see Zhuyin, a.k.a. 
[Bopomofo](https://en.wikipedia.org/wiki/Bopomofo), you can enable it via the 
[options page](#more-options).


## Chinese Grammar Wiki
Zhongwen also allows you to learn more about Chinese grammar and usage. If
Zhongwen knows that there's an entry at the Chinese Grammar Wiki for the entry
you're just looking at, it will show you the following text at the bottom
of the pop-up window: 'Press "g" for grammar and usage notes.' If you then
press <kbd>G</kbd> on your keyboard, a new tab will open in your browser and it 
will take you directly to the corresponding page in the Chinese Grammar Wiki.


## Why Is Pinyin Shown in Different Colors?
If you're learning Chinese, Zhongwen helps you remember the tone of each
character by displaying it in a different color. By default it uses the 
following color scheme for showing Pinyin syllables:

- First tone syllables are shown in red.
- Second tone syllables are shown in orange.
- Third tone syllables are shown in green.
- Forth tone syllables are shown in blue.


## Keyboard Navigation
Some users don't use Zhongwen to look up individual words, they want to read
an entire paragraph or article. In this case, rather than having to trace all
the words with the mouse, you can use Zhongwen's built-in keyboard navigation
support: You can move from character to character or from word to word by
pressing keys on your keyboard:

- Pressing <kbd>J</kbd> (or <kbd>N</kbd>) takes you to the next word.
- Pressing <kbd>K</kbd> jumps back to the previous word (TTS fork addition;
  crosses spaces and punctuation to find the preceding word).
- Pressing <kbd>L</kbd> (or <kbd>M</kbd>) moves to the next character. (This is
  different from pressing <kbd>J</kbd> if you're currently over a word that
  consists of two or more characters.)
- Pressing <kbd>H</kbd> (or <kbd>B</kbd>) takes you back one character.
- Pressing <kbd>P</kbd> pronounces the current word using text-to-speech.
  Press <kbd>Shift</kbd> + <kbd>P</kbd> to hear it slowly. (TTS fork addition.)
- Sometimes the pop-up window is hiding the text you're looking at. You can move
  it out of the way using <kbd>X</kbd> and <kbd>Y</kbd> on the keyboard (this 
  moves the pop-up window up or down), or hit <kbd>A</kbd> once or twice to move
  it to an altogether different location.


## Built-in Word List
So now that you can look up all those words when reading Chinese web sites, wouldn't
it be nice to add the new words you want to remember to some list that you can use for
studying? Zhongwen let's you do that, too! It has a built- in word list feature. You just
need to press <kbd>R</kbd> (short for "remember") on your keyboard and the entries you're looking
at in the currently opened pop-up window will be added to the built-in word list. How
do you get to see this list? It's easy, you need to use press the <kbd>Alt</kbd> and the <kbd>W</kbd> key
on your keyboard (<kbd>Alt</kbd> + <kbd>W</kbd>). The word list will then open in a new tab.


## Can I export the dictionary entries into a spreadsheet or import them into Anki?
Yes, if you want to copy the current dictionary entry, including the Chinese characters,
Pinyin, and the English translation, to the clipboard, just hit <kbd>C</kbd> on the keyboard to
copy to the clipboard. (Note: This is different from using <kbd>Ctrl</kbd> + <kbd>C</kbd> on a PC or
<kbd>⌘ Command</kbd> + <kbd>C</kbd> on a Mac, which only copies the Chinese characters without the translation.)
When you paste the clipboard into Excel or an OpenOffice spreadsheet, the individual
components of the entry are nicely put in different columns and rows. From there you can
also import them into Anki. (See the Anki manual for further details.)


## Skritter Support
If you're studying Chinese characters using Skritter you can easily add Chinese words
to your vocabulary queue: just hit <kbd>S</kbd> on the keyboard. This opens up a new tab that
takes you to the Skritter web site. If you're not logged into Skritter you'll see the
login page. After you're logged in, the word is automatically added to your study queue.


## Context Menu Items
When Zhongwen is enabled, you can right-click on a page to open the browser's
context menu. There will be a menu item for Zhongwen which you can use to access
a new tab showing a helpful summary of all the keyboard shortcuts. Another
menu item can be used for opening the word list as an alternative to the
<kbd>Alt</kbd> + <kbd>W</kbd> keyboard shortcut. When text is selected, the menu
also offers **Pronounce selection with Qwen3**, which splits long passages into
short chunks and synthesizes each one fresh without using either the extension's
memory cache or the helper's disk cache.


## What Built-In Dictionary Does It Use?
Zhongwen comes with a recent release of the CC-CEDICT dictionary. This dictionary is
constantly updated, and each Zhongwen release will include an updated version of the
dictionary.


## Support for Online Dictionaries
Sometimes, in addition to looking at the translation in the pop-up window, you might
want to look up a word in one of the freely available online dictionaries. Zhongwen
lets you quickly do that by some simple keyboard shortcuts.

* <kbd>Alt</kbd> + <kbd>1</kbd> looks up the selected word using [LINE Dict](https://dict.naver.com/linedict/zhendict).
* <kbd>Alt</kbd> + <kbd>2</kbd> lets you look up the pronunciation on [Forvo](https://forvo.com).
* <kbd>Alt</kbd> + <kbd>3</kbd> takes you to [Dict.cn](https://dict.cn).
* <kbd>Alt</kbd> + <kbd>4</kbd> uses [iCIBA](https://www.iciba.com).
* <kbd>Alt</kbd> + <kbd>5</kbd> looks up the word in the [MDBG dictionary](https://mdbg.net).
* <kbd>Alt</kbd> + <kbd>6</kbd> takes you to [Reverso](https://reverso.net).
* <kbd>Alt</kbd> + <kbd>7</kbd> takes you to [MoeDict](https://moedict.tw).
* <kbd>T</kbd> is for looking up example sentences at [Tatoeba](https://tatoeba.org).

Your browser will open a new tab and the word that was shown in the pop-up window
will be looked up in the corresponding online dictionary listed above.


## More Options
Zhongwen also has an options page which allows you to configure certain aspects
of its behavior. In order to get there just right-click on the Zhongwen logo
in the upper right-hand corner of the browser and choose "Options". A new tab
will open showing you all the available options with a brief explanation of
each one.


## Legal
This program is free software; you can redistribute it and/or
modify it under the terms of the GNU General Public License
as published by the Free Software Foundation; either version 2
of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program; if not, write to the Free Software
Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA.

---

*Copyright (C) 2026 Christian Schiller*
