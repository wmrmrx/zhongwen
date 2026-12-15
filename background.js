/*
 Zhongwen - A Chinese-English Pop-Up Dictionary
 Copyright (C) 2010-2019 Christian Schiller
 https://chrome.google.com/extensions/detail/kkmlkkjojmombglmlpbpapmhcaljjkde

 ---

 Originally based on Rikaikun 0.8
 Copyright (C) 2010 Erek Speed
 http://code.google.com/p/rikaikun/

 ---

 Originally based on Rikaichan 1.07
 by Jonathan Zarate
 http://www.polarcloud.com/

 ---

 Originally based on RikaiXUL 0.4 by Todd Rudick
 http://www.rikai.com/
 http://rikaixul.mozdev.org/

 ---

 This program is free software; you can redistribute it and/or modify
 it under the terms of the GNU General Public License as published by
 the Free Software Foundation; either version 2 of the License, or
 (at your option) any later version.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 GNU General Public License for more details.

 You should have received a copy of the GNU General Public License
 along with this program; if not, write to the Free Software
 Foundation, Inc., 51 Franklin St, Fifth Floor, Boston, MA  02110-1301  USA

 ---

 Please do not change or remove any of the copyrights or links to web pages
 when modifying any of the files.

 */

'use strict';

import { ZhongwenDictionary } from './dict.js';

let isEnabled = localStorage['enabled'] === '1';

let isActivated = false;

let tabIDs = {};

let dict;

const DEFAULT_HELPER_URL = 'http://127.0.0.1:8766';
const HELPER_TIMEOUT_MS = 30000;
const TTS_CACHE_LIMIT = 80;
const MAX_SELECTION_TEXT_LENGTH = 1000;
const SELECTION_MAX_CHUNK_LENGTH = 60;
const SELECTION_CHUNK_TIMEOUT_MS = 90000;

let zhongwenOptions = window.zhongwenOptions = {
    css: localStorage['popupcolor'] || 'yellow',
    tonecolors: localStorage['tonecolors'] || 'yes',
    fontSize: localStorage['fontSize'] || 'small',
    skritterTLD: localStorage['skritterTLD'] || 'com',
    zhuyin: localStorage['zhuyin'] || 'no',
    grammar: localStorage['grammar'] || 'yes',
    vocab: localStorage['vocab'] || 'yes',
    simpTrad: localStorage['simpTrad'] || 'classic',
    toneColorScheme: localStorage['toneColorScheme'] || 'standard',
    ttsAutoPlay: localStorage['ttsAutoPlay'] || 'yes',
    qwen3Voice: localStorage['qwen3Voice'] || 'dylan',
    helperUrl: localStorage['helperUrl'] || DEFAULT_HELPER_URL
};

const ttsCache = new Map();
let ttsRequestSeq = 0;
let selectionSeq = 0;
let activeLocalAbort = null;
let selectionPlaybackId = null;
let selectionPlaybackTabId = null;
let selectionAudioQueue = [];
let selectionAudio = null;
let selectionGenerationComplete = false;
let selectionUsingBackgroundPlayback = false;

function helperUrl(path) {
    const base = (zhongwenOptions.helperUrl || DEFAULT_HELPER_URL).replace(/\/+$/, '');
    return `${base}${path}`;
}

function ttsCacheGet(key) {
    if (!ttsCache.has(key)) {
        return null;
    }
    // Refresh recency so frequently used words stay cached.
    const cached = ttsCache.get(key);
    ttsCache.delete(key);
    ttsCache.set(key, cached);
    return cached;
}

function ttsCacheSet(key, value) {
    ttsCache.set(key, value);
    if (ttsCache.size > TTS_CACHE_LIMIT) {
        ttsCache.delete(ttsCache.keys().next().value);
    }
}

function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

/**
 * Fetch a Qwen3 clip from the local helper, using the in-memory cache when
 * possible. With noCache the in-memory cache is bypassed and the helper is
 * asked to skip its persistent disk cache too. Returns a data URL string, or
 * null on failure.
 */
async function fetchQwen3Audio(text, externalSignal, noCache, timeoutMs) {
    const voice = zhongwenOptions.qwen3Voice || 'dylan';
    const cacheKey = `qwen3-1.7b:${voice}:${text}`;
    if (!noCache) {
        const cached = ttsCacheGet(cacheKey);
        if (cached) {
            return cached;
        }
    }

    let path = `/tts?engine=qwen3&text=${encodeURIComponent(text)}&voice=${encodeURIComponent(voice)}`;
    if (noCache) {
        path += '&no_cache=1';
    }
    const url = helperUrl(path);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || HELPER_TIMEOUT_MS);
    const abortFromExternal = () => controller.abort();
    if (externalSignal) {
        if (externalSignal.aborted) {
            controller.abort();
        } else {
            externalSignal.addEventListener('abort', abortFromExternal, { once: true });
        }
    }

    try {
        const response = await fetch(url, { signal: controller.signal, credentials: 'omit' });
        if (!response.ok) {
            return null;
        }
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (!contentType.includes('audio')) {
            return null;
        }
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength < 1000 || buffer.byteLength > 5000000) {
            return null;
        }
        const mime = contentType.includes('wav') ? 'audio/wav' : 'audio/mpeg';
        const audio = `data:${mime};base64,${arrayBufferToBase64(buffer)}`;
        if (!noCache) {
            ttsCacheSet(cacheKey, audio);
        }
        return audio;
    } catch (e) {
        return null;
    } finally {
        clearTimeout(timer);
        if (externalSignal) {
            externalSignal.removeEventListener('abort', abortFromExternal);
        }
    }
}

/**
 * Synthesize speech with the local Qwen3-TTS helper.
 *
 * Returns { ok: true, audio: dataUrl } on success, or { ok: false } when the
 * helper is unavailable or a newer request superseded this one.
 */
async function synthesizeSpeech(text) {
    const clean = (text || '').trim();
    if (!clean) {
        return { ok: false };
    }

    // Right-click selection TTS has priority: ignore hover/popup pronunciation
    // requests while a selection is being synthesized or played.
    if (selectionPlaybackId !== null) {
        return { ok: false, busy: true };
    }

    // Latest request wins: abort any in-flight fetch and ignore stale results.
    const seq = ++ttsRequestSeq;
    if (activeLocalAbort) {
        activeLocalAbort.abort();
    }
    const controller = new AbortController();
    activeLocalAbort = controller;
    const audio = await fetchQwen3Audio(clean, controller.signal);
    if (activeLocalAbort === controller) {
        activeLocalAbort = null;
    }
    if (seq !== ttsRequestSeq || !audio) {
        return { ok: false };
    }
    return { ok: true, audio, engine: 'qwen3' };
}

/**
 * Split selected text into speakable chunks at punctuation and newlines,
 * packing short clauses up to maxChunkLength characters. Long runs without
 * punctuation are hard-split so every chunk stays well below the helper's
 * 200-character per-request limit.
 */
function splitSelectionText(text, maxChunkLength = SELECTION_MAX_CHUNK_LENGTH) {
    const clean = (text || '').replace(/\r\n?/g, '\n').trim();
    if (!clean) {
        return [];
    }
    const limit = Math.max(1, Math.min(maxChunkLength, 190));
    const delimiter = /[。！？!?；;，,、]/;
    const chunks = [];

    for (const rawLine of clean.split('\n')) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }

        const fragments = [];
        let current = '';
        for (const char of line) {
            current += char;
            if (delimiter.test(char)) {
                if (current.trim()) {
                    fragments.push(current.trim());
                }
                current = '';
            }
        }
        if (current.trim()) {
            fragments.push(current.trim());
        }

        const pieces = [];
        for (const fragment of fragments) {
            let rest = fragment;
            while (rest.length > limit) {
                let cut = limit;
                const space = rest.lastIndexOf(' ', limit);
                if (space >= Math.floor(limit / 2)) {
                    cut = space;
                }
                const part = rest.slice(0, cut).trim();
                if (part) {
                    pieces.push(part);
                }
                rest = rest.slice(cut).trim();
            }
            if (rest) {
                pieces.push(rest);
            }
        }

        let chunk = '';
        for (const piece of pieces) {
            if (!chunk) {
                chunk = piece;
            } else if (chunk.length + piece.length <= limit) {
                chunk += piece;
            } else {
                chunks.push(chunk);
                chunk = piece;
            }
        }
        if (chunk) {
            chunks.push(chunk);
        }
    }
    return chunks;
}

function prepareSelectionChunks(text) {
    const clean = (text || '').trim();
    if (!clean) {
        return { ok: false, error: 'Select some text first.' };
    }
    if (clean.length > MAX_SELECTION_TEXT_LENGTH) {
        return {
            ok: false,
            error: `Selection is too long (max ${MAX_SELECTION_TEXT_LENGTH} characters).`
        };
    }
    const chunks = splitSelectionText(clean);
    if (chunks.length === 0) {
        return { ok: false, error: 'Selection has no speakable text.' };
    }
    return { ok: true, chunks };
}

function sendSelectionMessage(tabId, message) {
    if (typeof tabId !== 'number') {
        return;
    }
    chrome.tabs.sendMessage(tabId, message, () => {
        // Tabs without a content script cannot play the clip.
        void chrome.runtime.lastError;
    });
}

function stopBackgroundSelectionPlayback() {
    selectionPlaybackId = null;
    selectionPlaybackTabId = null;
    selectionGenerationComplete = false;
    selectionUsingBackgroundPlayback = false;
    selectionAudioQueue = [];
    if (selectionAudio) {
        const audio = selectionAudio;
        selectionAudio = null;
        try {
            audio.pause();
        } catch (e) {
            // ignore
        }
        audio.src = '';
    }
}

function failBackgroundSelectionPlayback() {
    const failedId = selectionPlaybackId;
    const tabId = selectionPlaybackTabId;
    stopBackgroundSelectionPlayback();
    if (failedId !== null) {
        sendSelectionMessage(tabId, {
            type: 'ttsSelectionError',
            selectionId: failedId,
            error: 'Audio playback failed'
        });
    }
}

function playNextBackgroundSelectionClip() {
    if (selectionPlaybackId === null) {
        return;
    }
    if (selectionAudioQueue.length === 0) {
        if (selectionGenerationComplete && selectionUsingBackgroundPlayback && !selectionAudio) {
            const finishedId = selectionPlaybackId;
            const tabId = selectionPlaybackTabId;
            stopBackgroundSelectionPlayback();
            sendSelectionMessage(tabId, {
                type: 'ttsSelectionPlaybackDone',
                selectionId: finishedId
            });
        }
        return;
    }
    const audioUrl = selectionAudioQueue.shift();
    try {
        const audio = new Audio(audioUrl);
        selectionAudio = audio;
        audio.addEventListener('ended', () => {
            if (selectionAudio !== audio) {
                return;
            }
            selectionAudio = null;
            playNextBackgroundSelectionClip();
        });
        audio.addEventListener('error', () => {
            if (selectionAudio !== audio) {
                return;
            }
            selectionAudio = null;
            failBackgroundSelectionPlayback();
        });
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(() => {
                if (selectionAudio !== audio) {
                    return;
                }
                selectionAudio = null;
                failBackgroundSelectionPlayback();
            });
        }
    } catch (e) {
        selectionAudio = null;
        failBackgroundSelectionPlayback();
    }
}

function queueBackgroundSelectionClips(clips) {
    if (!Array.isArray(clips)) {
        return;
    }
    for (const clip of clips) {
        if (typeof clip === 'string' && clip.startsWith('data:audio/')) {
            selectionAudioQueue.push(clip);
        }
    }
    if (!selectionAudio) {
        playNextBackgroundSelectionClip();
    }
}

function getSelectionTabId(tab) {
    if (tab && typeof tab.id === 'number') {
        return Promise.resolve(tab.id);
    }
    return new Promise(resolve => {
        chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
            resolve(tabs && tabs[0] ? tabs[0].id : null);
        });
    });
}

/**
 * Freshly synthesize right-click selected text chunk by chunk without touching
 * either the in-memory cache or the helper's disk cache, streaming each clip
 * to the tab's content script for sequential playback.
 */
async function pronounceSelection(text, tab) {
    const tabId = await getSelectionTabId(tab);
    const prepared = prepareSelectionChunks(text);
    if (!prepared.ok) {
        ++ttsRequestSeq;
        if (activeLocalAbort) {
            activeLocalAbort.abort();
        }
        stopBackgroundSelectionPlayback();
        sendSelectionMessage(tabId, {
            type: 'ttsSelectionError',
            selectionId: null,
            error: prepared.error
        });
        return { ok: false, error: prepared.error };
    }
    if (tabId === null) {
        return { ok: false, error: 'No active tab to play audio.' };
    }

    // Latest request wins: abort any in-flight TTS fetch.
    const seq = ++ttsRequestSeq;
    if (activeLocalAbort) {
        activeLocalAbort.abort();
    }
    stopBackgroundSelectionPlayback();
    const selectionId = ++selectionSeq;
    selectionPlaybackId = selectionId;
    selectionPlaybackTabId = tabId;
    selectionGenerationComplete = false;
    selectionUsingBackgroundPlayback = false;

    const total = prepared.chunks.length;
    sendSelectionMessage(tabId, {
        type: 'ttsSelectionStart',
        selectionId,
        totalChunks: total
    });

    for (let i = 0; i < total; i++) {
        if (seq !== ttsRequestSeq) {
            return { ok: false, superseded: true };
        }
        const controller = new AbortController();
        activeLocalAbort = controller;
        const audio = await fetchQwen3Audio(
            prepared.chunks[i],
            controller.signal,
            true,
            SELECTION_CHUNK_TIMEOUT_MS
        );
        if (activeLocalAbort === controller) {
            activeLocalAbort = null;
        }
        if (seq !== ttsRequestSeq) {
            return { ok: false, superseded: true };
        }
        if (!audio) {
            const error = 'Could not synthesize selection (Qwen3 helper unavailable or timed out).';
            stopBackgroundSelectionPlayback();
            sendSelectionMessage(tabId, {
                type: 'ttsSelectionError',
                selectionId,
                error
            });
            return { ok: false, error };
        }
        sendSelectionMessage(tabId, {
            type: 'ttsSelectionChunk',
            selectionId,
            index: i,
            totalChunks: total,
            audio
        });
    }

    sendSelectionMessage(tabId, {
        type: 'ttsSelectionDone',
        selectionId
    });
    selectionGenerationComplete = true;
    return { ok: true, chunks: total, uncached: true };
}

async function clearCachedAudio(text) {
    const clean = (text || '').trim();
    if (!clean) {
        return { ok: false, error: 'empty text' };
    }

    let memoryRemoved = 0;
    const suffix = `:${clean}`;
    for (const key of Array.from(ttsCache.keys())) {
        if (key.endsWith(suffix)) {
            ttsCache.delete(key);
            memoryRemoved++;
        }
    }

    let helperRemoved = null;
    try {
        const response = await fetch(helperUrl(`/cache/clear?text=${encodeURIComponent(clean)}`), {
            method: 'POST',
            credentials: 'omit'
        });
        if (response.ok) {
            const result = await response.json();
            if (result && typeof result.removed === 'number') {
                helperRemoved = result.removed;
            }
        }
    } catch (e) {
        // Helper offline: the in-memory cache was still cleared.
    }
    return { ok: true, text: clean, memoryRemoved, helperRemoved };
}

function broadcastOptions() {
    chrome.windows.getAll({ populate: true }, windows => {
        for (const window of windows) {
            for (const tab of window.tabs) {
                if (tab.id === tabIDs['wordlist'] || tab.id === tabIDs['help']) {
                    continue;
                }
                chrome.tabs.sendMessage(tab.id, {
                    type: 'config',
                    config: zhongwenOptions
                }, () => {
                    // Tabs without a content script (e.g. about: pages) throw; ignore.
                    void chrome.runtime.lastError;
                });
            }
        }
    });
}

// Exposed for options.html and extension pages, which run in separate windows.
window.zhongwenSynthesizeSpeech = synthesizeSpeech;
window.zhongwenSplitSelection = splitSelectionText;
window.zhongwenPrepareSelection = prepareSelectionChunks;
window.zhongwenPronounceSelection = pronounceSelection;
window.zhongwenBroadcastOptions = broadcastOptions;

function activateExtension(tabId, showHelp) {

    isActivated = true;

    isEnabled = true;
    // values in localStorage are always strings
    localStorage['enabled'] = '1';

    if (!dict) {
        loadDictionary().then(r => dict = r);
    }

    chrome.tabs.sendMessage(tabId, {
        'type': 'enable',
        'config': zhongwenOptions
    });

    if (showHelp) {
        chrome.tabs.sendMessage(tabId, {
            'type': 'showHelp'
        });
    }

    chrome.browserAction.setBadgeBackgroundColor({
        'color': [255, 0, 0, 255]
    });

    chrome.browserAction.setBadgeText({
        'text': 'On'
    });

    chrome.contextMenus.create(
        {
            title: 'Pronounce selection with Qwen3',
            contexts: ['selection'],
            onclick: function (info, tab) {
                pronounceSelection(info.selectionText, tab);
            }
        }
    );
    chrome.contextMenus.create(
        {
            title: 'Open Word List',
            onclick: function () {
                let url = '/wordlist.html';
                let tabID = tabIDs['wordlist'];
                if (tabID) {
                    chrome.tabs.get(tabID, function (tab) {
                        if (tab && tab.url && (tab.url.endsWith('wordlist.html'))) {
                            chrome.tabs.update(tabID, {
                                active: true
                            });
                        } else {
                            chrome.tabs.create({
                                url: url
                            }, function (tab) {
                                tabIDs['wordlist'] = tab.id;
                            });
                        }
                    });
                } else {
                    chrome.tabs.create(
                        { url: url },
                        function (tab) {
                            tabIDs['wordlist'] = tab.id;
                        }
                    );
                }
            }
        }
    );
    chrome.contextMenus.create(
        {
            title: 'Show Help in New Tab',
            onclick: function () {
                let url = '/help.html';
                let tabID = tabIDs['help'];
                if (tabID) {
                    chrome.tabs.get(tabID, function (tab) {
                        if (tab && (tab.url.endsWith('help.html'))) {
                            chrome.tabs.update(tabID, {
                                active: true
                            });
                        } else {
                            chrome.tabs.create({
                                url: url
                            }, function (tab) {
                                tabIDs['help'] = tab.id;
                            });
                        }
                    });
                } else {
                    chrome.tabs.create(
                        { url: url },
                        function (tab) {
                            tabIDs['help'] = tab.id;
                        }
                    );
                }
            }
        }
    );
}

async function loadDictData() {
    let wordDict = fetch(chrome.runtime.getURL(
        "data/cedict_ts.u8")).then(r => r.text());
    let wordIndex = fetch(chrome.runtime.getURL(
        "data/cedict.idx")).then(r => r.text());
    let grammarKeywords = fetch(chrome.runtime.getURL(
        "data/grammarKeywordsMin.json")).then(r => r.json());
    let vocabKeywords = fetch(chrome.runtime.getURL(
        "data/vocabularyKeywordsMin.json")).then(r => r.json());

    return Promise.all([wordDict, wordIndex, grammarKeywords, vocabKeywords]);
}


async function loadDictionary() {
    let [wordDict, wordIndex, grammarKeywords, vocabKeywords] = await loadDictData();
    return new ZhongwenDictionary(wordDict, wordIndex, grammarKeywords, vocabKeywords);
}

function deactivateExtension() {

    isActivated = false;

    isEnabled = false;
    // values in localStorage are always strings
    localStorage['enabled'] = '0';

    dict = undefined;

    chrome.browserAction.setBadgeBackgroundColor({
        'color': [0, 0, 0, 0]
    });

    chrome.browserAction.setBadgeText({
        'text': ''
    });

    // Send a disable message to all tabs in all windows.
    chrome.windows.getAll(
        { 'populate': true },
        function (windows) {
            for (let i = 0; i < windows.length; ++i) {
                let tabs = windows[i].tabs;
                for (let j = 0; j < tabs.length; ++j) {
                    chrome.tabs.sendMessage(tabs[j].id, {
                        'type': 'disable'
                    });
                }
            }
        }
    );

    chrome.contextMenus.removeAll();
}

function activateExtensionToggle(currentTab) {
    if (isActivated) {
        deactivateExtension();
    } else {
        activateExtension(currentTab.id, true);
    }
}

function enableTab(tabId) {
    if (isEnabled) {

        if (!isActivated) {
            activateExtension(tabId, false);
        }

        chrome.tabs.sendMessage(tabId, {
            'type': 'enable',
            'config': zhongwenOptions
        });
    }
}

async function search(text) {

    if (!dict) {
        // Load lazily if a lookup arrives before activation finished loading it.
        dict = await loadDictionary();
    }

    let entry = dict.wordSearch(text);

    if (entry) {
        for (let i = 0; i < entry.data.length; i++) {
            let word = entry.data[i][1];
            if (dict.hasGrammarKeyword(word) && (entry.matchLen === word.length)) {
                // the final index should be the last one with the maximum length
                entry.grammar = { keyword: word, index: i };
            }
            if (dict.hasVocabKeyword(word) && (entry.matchLen === word.length)) {
                // the final index should be the last one with the maximum length
                entry.vocab = { keyword: word, index: i };
            }
        }
    }

    return entry;
}

chrome.browserAction.onClicked.addListener(activateExtensionToggle);

chrome.tabs.onActivated.addListener(activeInfo => {
    if (activeInfo.tabId === tabIDs['wordlist']) {
        chrome.tabs.reload(activeInfo.tabId);
    } else if (activeInfo.tabId !== tabIDs['help']) {
        enableTab(activeInfo.tabId);
    }
});
chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
    if (changeInfo.status === 'complete' && tabId !== tabIDs['help'] && tabId !== tabIDs['wordlist']) {
        enableTab(tabId);
    }
});

function createTab(url, tabType) {
    chrome.tabs.create({ url }, tab => {
        tabIDs[tabType] = tab.id;
    });
}

chrome.runtime.onMessage.addListener(function (request, sender, callback) {

    let tabID;

    switch (request.type) {

        case 'search': {
            search(request.text).then(response => {
                if (response) {
                    response.originalText = request.originalText;
                }
                callback(response);
            });
            return true;
        }

        case 'open': {
            tabID = tabIDs[request.tabType];
            if (tabID) {
                chrome.tabs.get(tabID, () => {
                    if (!chrome.runtime.lastError) {
                        // activate existing tab
                        chrome.tabs.update(tabID, { active: true, url: request.url });
                    } else {
                        createTab(request.url, request.tabType);
                    }
                });
            } else {
                createTab(request.url, request.tabType);
            }
        }
            break;

        case 'tts': {
            synthesizeSpeech(request.text).then(result => {
                if (typeof callback === 'function') {
                    callback(result);
                }
            });
            return true;
        }

        case 'ttsSelectionFallback': {
            if (request.selectionId !== null &&
                request.selectionId === selectionPlaybackId &&
                sender && sender.tab && sender.tab.id === selectionPlaybackTabId) {
                selectionUsingBackgroundPlayback = true;
                queueBackgroundSelectionClips(request.clips);
            }
        }
            break;

        case 'ttsSelectionEnded': {
            if (request.selectionId !== null && request.selectionId === selectionPlaybackId) {
                stopBackgroundSelectionPlayback();
            }
        }
            break;

        case 'ttsSelectionStop': {
            if (request.selectionId !== null && request.selectionId === selectionPlaybackId) {
                ++ttsRequestSeq;
                if (activeLocalAbort) {
                    activeLocalAbort.abort();
                }
                stopBackgroundSelectionPlayback();
            }
        }
            break;

        case 'clearCache': {
            clearCachedAudio(request.text).then(result => {
                if (typeof callback === 'function') {
                    callback(result);
                }
            });
            return true;
        }

        case 'copy': {
            let txt = document.createElement('textarea');
            txt.style.position = "absolute";
            txt.style.left = "-100%";
            txt.value = request.data;
            document.body.appendChild(txt);
            txt.select();
            document.execCommand('copy');
            document.body.removeChild(txt);
        }
            break;

        case 'add': {
            let json = localStorage['wordlist'];

            let saveFirstEntryOnly = localStorage['saveToWordList'] === 'firstEntryOnly';

            let wordlist;
            if (json) {
                wordlist = JSON.parse(json);
            } else {
                wordlist = [];
            }

            for (let i in request.entries) {

                let entry = {};
                entry.timestamp = Date.now();
                entry.simplified = request.entries[i].simplified;
                entry.traditional = request.entries[i].traditional;
                entry.pinyin = request.entries[i].pinyin;
                entry.definition = request.entries[i].definition;

                wordlist.push(entry);

                if (saveFirstEntryOnly) {
                    break;
                }
            }
            localStorage['wordlist'] = JSON.stringify(wordlist);

            tabID = tabIDs['wordlist'];
        }
            break;
    }
});
