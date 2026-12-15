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
    ttsEngine: localStorage['ttsEngine'] === 'kokoro'
        ? 'auto'
        : (localStorage['ttsEngine'] || 'auto'),
    ttsAutoPlay: localStorage['ttsAutoPlay'] || 'no',
    qwen3Voice: localStorage['qwen3Voice'] || 'vivian',
    helperUrl: localStorage['helperUrl'] || localStorage['kokoroUrl'] || 'http://127.0.0.1:8766'
};

const TTS_TIMEOUT_MS = 6000;
const LOCAL_TTS_TIMEOUT_MS = 30000;
const TTS_CACHE_LIMIT = 80;
const ttsCache = new Map();
let ttsRequestSeq = 0;
let activeLocalAbort = null;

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

function ttsUrl(engine, text) {
    const encoded = encodeURIComponent(text);
    if (engine === 'youdao') {
        return `https://dict.youdao.com/dictvoice?audio=${encoded}&le=zh`;
    }
    if (engine === 'google') {
        return `https://translate.google.com/translate_tts?ie=UTF-8&q=${encoded}&tl=zh-CN&client=tw-ob`;
    }
    return null;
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

async function fetchOnlineTts(engine, text) {
    const url = ttsUrl(engine, text);
    if (!url) {
        return null;
    }
    const cacheKey = `${engine}:${text}`;
    const cached = ttsCacheGet(cacheKey);
    if (cached) {
        return cached;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TTS_TIMEOUT_MS);
    try {
        const response = await fetch(url, { signal: controller.signal, credentials: 'omit' });
        if (!response.ok) {
            return null;
        }
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength < 500 || buffer.byteLength > 2000000) {
            return null;
        }
        const audio = `data:audio/mpeg;base64,${arrayBufferToBase64(buffer)}`;
        ttsCacheSet(cacheKey, audio);
        return audio;
    } catch (e) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchQwen3Tts(text, voice, externalSignal) {
    const baseUrl = (zhongwenOptions.helperUrl || 'http://127.0.0.1:8766').replace(/\/+$/, '');
    const voiceName = voice || zhongwenOptions.qwen3Voice || 'vivian';
    const cacheKey = `qwen3:${voiceName}:${text}`;
    const cached = ttsCacheGet(cacheKey);
    if (cached) {
        return cached;
    }
    const url = `${baseUrl}/tts?engine=qwen3&text=${encodeURIComponent(text)}`
        + `&voice=${encodeURIComponent(voiceName)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOCAL_TTS_TIMEOUT_MS);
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
        ttsCacheSet(cacheKey, audio);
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
 * Synthesize speech with the local Qwen3-TTS helper or an online voice.
 *
 * Returns { ok: true, audio: dataUrl, engine } on success, or
 * { ok: false, fallback: true } when the caller should use the browser voice.
 */
async function synthesizeSpeech(text, engine, voice) {
    const clean = (text || '').trim();
    if (!clean) {
        return { ok: false, fallback: true };
    }

    // Latest request wins: cancel any in-flight local fetch and make older
    // callers stop before falling through to another engine.
    const seq = ++ttsRequestSeq;
    if (activeLocalAbort) {
        activeLocalAbort.abort();
        activeLocalAbort = null;
    }

    if (engine === 'browser') {
        return { ok: false, fallback: true };
    }
    let order;
    if (engine === 'qwen3') {
        order = ['qwen3'];
    } else if (engine === 'youdao') {
        order = ['youdao'];
    } else if (engine === 'google') {
        order = ['google'];
    } else {
        // Auto: prefer the local GPU helper when it is running.
        order = ['qwen3', 'youdao', 'google'];
    }
    for (const candidate of order) {
        if (seq !== ttsRequestSeq) {
            return { ok: false, fallback: true };
        }
        let audio;
        if (candidate === 'qwen3') {
            const controller = new AbortController();
            activeLocalAbort = controller;
            audio = await fetchQwen3Tts(clean, voice, controller.signal);
            if (activeLocalAbort === controller) {
                activeLocalAbort = null;
            }
        } else {
            audio = await fetchOnlineTts(candidate, clean);
        }
        if (seq !== ttsRequestSeq) {
            // A newer pronunciation request superseded this one.
            return { ok: false, fallback: true };
        }
        if (audio) {
            return { ok: true, audio, engine: candidate };
        }
    }
    return { ok: false, fallback: true };
}

function clearCachedAudio(text) {
    const clean = (text || '').trim();
    if (!clean) {
        return Promise.resolve({ ok: false, error: 'empty text' });
    }

    // Drop every in-memory entry for this word (Qwen3 per voice, Youdao, Google).
    let memoryRemoved = 0;
    const suffix = `:${clean}`;
    for (const key of Array.from(ttsCache.keys())) {
        if (key.endsWith(suffix)) {
            ttsCache.delete(key);
            memoryRemoved++;
        }
    }

    const baseUrl = (zhongwenOptions.helperUrl || 'http://127.0.0.1:8766').replace(/\/+$/, '');
    const url = `${baseUrl}/cache/clear?text=${encodeURIComponent(clean)}`;
    return fetch(url, { method: 'POST', credentials: 'omit' })
        .then(response => (response.ok ? response.json() : null))
        .then(result => ({
            ok: true,
            text: clean,
            memoryRemoved: memoryRemoved,
            helperRemoved: result && typeof result.removed === 'number' ? result.removed : null
        }))
        .catch(() => ({
            ok: true,
            text: clean,
            memoryRemoved: memoryRemoved,
            helperRemoved: null
        }));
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

// Exposed for options.html, which runs in a separate extension page.
window.zhongwenSynthesizeSpeech = synthesizeSpeech;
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
            synthesizeSpeech(request.text, request.engine).then(result => {
                if (typeof callback === 'function') {
                    callback(result);
                }
            });
            return true;
        }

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
