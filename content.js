/*
 Zhongwen - A Chinese-English Pop-Up Dictionary
 Copyright (C) 2010-2023 Christian Schiller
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

/* global globalThis */

'use strict';

let config;

let savedTarget;

let savedRangeNode;

let savedRangeOffset;

let selText;

let clientX;

let clientY;

let selStartDelta;

let selStartIncrement;

let popX = 0;

let popY = 0;

let timer;

let altView = 0;

let savedSearchResults = [];

let savedSelStartOffset = 0;

let savedSelEndList = [];

// Text-to-speech state
let currentSpeechText = null;
let currentAudio = null;
let speechRequestId = 0;
let lastAutoSpoken = null;
let autoSpeechActive = false;
let previousWordScanId = 0;
let selectionId = null;
let selectionQueue = [];
let selectionPlaying = false;
let selectionUseBackgroundFallback = false;
let selectionDone = false;

// regular expression for zero-width non-joiner U+200C &zwnj;
let zwnj = /\u200c/g;

function enableTab() {
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('keydown', onKeyDown);
}

function disableTab() {
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('keydown', onKeyDown);

    stopSpeaking();
    hideSelectionToast();
    lastAutoSpoken = null;
    currentSpeechText = null;

    let popup = document.getElementById('zhongwen-window');
    if (popup) {
        popup.parentNode.removeChild(popup);
    }

    clearHighlight();
}

function onKeyDown(keyDown) {

    if (keyDown.ctrlKey || keyDown.metaKey) {
        return;
    }

    if (keyDown.keyCode === 27) {
        // esc key pressed
        hidePopup();
        stopSpeaking();
        return;
    }

    if (keyDown.altKey && keyDown.keyCode === 87) {
        // Alt + w
        chrome.runtime.sendMessage({
            type: 'open',
            tabType: 'wordlist',
            url: '/wordlist.html'
        });
        return;
    }

    if (!isVisible()) {
        return;
    }

    switch (keyDown.keyCode) {

        case 65: // 'a'
            altView = (altView + 1) % 3;
            triggerSearch();
            break;

        case 67: // 'c'
            if (keyDown.shiftKey) {
                clearCurrentWordCache();
            } else {
                copyToClipboard(getTextForClipboard());
            }
            break;

        case 72: // 'h' (vim: previous character)
        case 66: // 'b' (previous character)
            if (keyDown.altKey) {
                break;
            }
            {
                let offset = selStartDelta;
                for (let i = 0; i < 10; i++) {
                    selStartDelta = --offset;
                    let ret = triggerSearch();
                    if (ret === 0) {
                        break;
                    } else if (ret === 2) {
                        savedRangeNode = findPreviousTextNode(savedRangeNode.parentNode, savedRangeNode);
                        savedRangeOffset = 0;
                        offset = savedRangeNode.data.length;
                    }
                }
            }
            break;

        case 75: // 'k' (vim: previous word)
            if (!keyDown.altKey) {
                goToPreviousWord();
            }
            break;

        case 71: // 'g'
            if (config.grammar !== 'no' && savedSearchResults.grammar) {
                let sel = encodeURIComponent(window.getSelection().toString());

                // https://resources.allsetlearning.com/chinese/grammar/%E4%B8%AA
                let allset = 'https://resources.allsetlearning.com/chinese/grammar/' + sel;

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'grammar',
                    url: allset
                });
            }
            break;

        case 76: // 'l' (vim: next character)
        case 77: // 'm' (next character)
            if (keyDown.altKey) {
                break;
            }
            selStartIncrement = 1;
        // falls through
        case 74: // 'j' (vim: next word)
        case 78: // 'n' (next word)
            if (keyDown.altKey) {
                break;
            }
            for (let i = 0; i < 10; i++) {
                selStartDelta += selStartIncrement;
                let ret = triggerSearch();
                if (ret === 0) {
                    break;
                } else if (ret === 2) {
                    savedRangeNode = findNextTextNode(savedRangeNode.parentNode, savedRangeNode);
                    savedRangeOffset = 0;
                    selStartDelta = 0;
                    selStartIncrement = 0;
                }
            }
            break;

        case 80: // 'p'
            if (!keyDown.altKey && !keyDown.repeat) {
                keyDown.preventDefault();
                speakCurrent(keyDown.shiftKey, false);
            }
            break;

        case 82: // 'r'
        {
            let entries = [];
            for (let j = 0; j < savedSearchResults.length; j++) {
                let entry = {
                    simplified: savedSearchResults[j][0],
                    traditional: savedSearchResults[j][1],
                    pinyin: savedSearchResults[j][2],
                    definition: savedSearchResults[j][3]
                };
                entries.push(entry);
            }

            chrome.runtime.sendMessage({
                'type': 'add',
                'entries': entries
            });

            showPopup('Added to word list.<p>Press Alt+W to open word list.', null, -1, -1);
        }
            break;

        case 83: // 's'
            {

                // https://www.skritter.com/vocab/api/add?from=Chrome&lang=zh&word=浏览&trad=瀏 覽&rdng=liú lǎn&defn=to skim over; to browse

                let skritter = 'https://skritter.com';
                if (config.skritterTLD === 'cn') {
                    skritter = 'https://skritter.cn';
                }

                skritter +=
                    '/vocab/api/add?from=zhongwen&ref=zhongwen&lang=zh&word=' +
                    encodeURIComponent(savedSearchResults[0][0]) +
                    '&trad=' + encodeURIComponent(savedSearchResults[0][1]) +
                    '&rdng=' + encodeURIComponent(savedSearchResults[0][4]) +
                    '&defn=' + encodeURIComponent(savedSearchResults[0][3]);

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'skritter',
                    url: skritter
                });
            }
            break;

        case 84: // 't'
            {
                let sel = encodeURIComponent(
                    window.getSelection().toString());

                // https://tatoeba.org/eng/sentences/search?from=cmn&to=eng&query=%E8%BF%9B%E8%A1%8C
                let tatoeba = 'https://tatoeba.org/eng/sentences/search?from=cmn&to=eng&query=' + sel;

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'tatoeba',
                    url: tatoeba
                });
            }
            break;

        case 86: // 'v'
            if (config.vocab !== 'no' && savedSearchResults.vocab) {
                let sel = encodeURIComponent(window.getSelection().toString());

                // https://resources.allsetlearning.com/chinese/vocabulary/%E4%B8%AA
                let allset = 'https://resources.allsetlearning.com/chinese/vocabulary/' + sel;

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'vocab',
                    url: allset
                });
            }
            break;

        case 88: // 'x'
            altView = 0;
            popY -= 20;
            triggerSearch();
            break;

        case 89: // 'y'
            altView = 0;
            popY += 20;
            triggerSearch();
            break;

        case 49: // '1'
            if (keyDown.altKey) {

                // use the simplified character for linedict lookup
                let simp = savedSearchResults[0][0];

                // https://english.dict.naver.com/english-chinese-dictionary/#/search?query=%E8%AF%8D%E5%85%B8
                let linedict = 'https://english.dict.naver.com/english-chinese-dictionary/#/search?query=' +
                    encodeURIComponent(simp);

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'linedict',
                    url: linedict
                });
            }
            break;

        case 50: // '2'
            if (keyDown.altKey) {
                let sel = encodeURIComponent(
                    window.getSelection().toString());

                // https://forvo.com/search/%E4%B8%AD%E6%96%87/zh/
                var forvo = 'https://forvo.com/search/' + sel + '/zh/';

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'forvo',
                    url: forvo
                });
            }
            break;

        case 51: // '3'
            if (keyDown.altKey) {
                let sel = encodeURIComponent(
                    window.getSelection().toString());

                // https://dict.cn/%E7%BF%BB%E8%AF%91
                let dictcn = 'https://dict.cn/' + sel;

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'dictcn',
                    url: dictcn
                });
            }
            break;

        case 52: // '4'
            if (keyDown.altKey) {
                let sel = encodeURIComponent(
                    window.getSelection().toString());

                // https://www.iciba.com/%E4%B8%AD%E9%A4%90
                let iciba = 'https://www.iciba.com/' + sel;

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'iciba',
                    url: iciba
                });
            }
            break;

        case 53: // '5'
            if (keyDown.altKey) {
                let sel = encodeURIComponent(
                    window.getSelection().toString());

                // https://www.mdbg.net/chinese/dictionary?page=worddict&wdrst=0&wdqb=%E4%B8%AD%E6%96%87
                let mdbg = 'https://www.mdbg.net/chinese/dictionary?page=worddict&wdrst=0&wdqb=' + sel;

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'mdbg',
                    url: mdbg
                });
            }
            break;

        case 54: // '6'
            if (keyDown.altKey) {
                let sel = encodeURIComponent(
                    window.getSelection().toString());

                let reverso = 'https://context.reverso.net/translation/chinese-english/' + sel;

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'reverso',
                    url: reverso
                });
            }
            break;

        case 55: // '7'
            if (keyDown.altKey) {

                // use the traditional character for moedict lookup
                let trad = savedSearchResults[0][1];

                // https://www.moedict.tw/~%E4%B8%AD%E6%96%87
                let moedict = 'https://www.moedict.tw/~' + encodeURIComponent(trad);

                chrome.runtime.sendMessage({
                    type: 'open',
                    tabType: 'moedict',
                    url: moedict
                });
            }
            break;

        default:
            return;
    }
}

function onMouseMove(mouseMove) {
    if (mouseMove.target.nodeName === 'TEXTAREA' || mouseMove.target.nodeName === 'INPUT'
        || mouseMove.target.nodeName === 'DIV') {

        let div = document.getElementById('zhongwenDiv');

        if (mouseMove.altKey) {

            if (!div && (mouseMove.target.nodeName === 'TEXTAREA' || mouseMove.target.nodeName === 'INPUT')) {

                div = makeDiv(mouseMove.target);
                document.body.appendChild(div);
                div.scrollTop = mouseMove.target.scrollTop;
                div.scrollLeft = mouseMove.target.scrollLeft;
            }
        } else {
            if (div) {
                document.body.removeChild(div);
            }
        }
    }

    if (clientX && clientY) {
        if (mouseMove.clientX === clientX && mouseMove.clientY === clientY) {
            return;
        }
    }
    clientX = mouseMove.clientX;
    clientY = mouseMove.clientY;

    let range;
    let rangeNode;
    let rangeOffset;

    // Handle Chrome and Firefox
    if (document.caretRangeFromPoint) {
        range = document.caretRangeFromPoint(mouseMove.clientX, mouseMove.clientY);
        if (range === null) {
            return;
        }
        rangeNode = range.startContainer;
        rangeOffset = range.startOffset;
    } else if (document.caretPositionFromPoint) {
        range = document.caretPositionFromPoint(mouseMove.clientX, mouseMove.clientY);
        if (range === null) {
            return;
        }
        rangeNode = range.offsetNode;
        rangeOffset = range.offset;
    }

    if (mouseMove.target === savedTarget) {
        if (rangeNode === savedRangeNode && rangeOffset === savedRangeOffset) {
            return;
        }
    }

    if (timer) {
        clearTimeout(timer);
        timer = null;
    }

    if (rangeNode.data && rangeOffset === rangeNode.data.length) {
        rangeNode = findNextTextNode(rangeNode.parentNode, rangeNode);
        rangeOffset = 0;
    }

    if (!rangeNode || rangeNode.parentNode !== mouseMove.target) {
        rangeNode = null;
        rangeOffset = -1;
    }

    savedTarget = mouseMove.target;
    savedRangeNode = rangeNode;
    savedRangeOffset = rangeOffset;

    selStartDelta = 0;
    selStartIncrement = 1;

    if (rangeNode && rangeNode.data && rangeOffset < rangeNode.data.length) {
        popX = mouseMove.clientX;
        popY = mouseMove.clientY;
        timer = setTimeout(() => triggerSearch(), 50);
        return;
    }

    // Don't close just because we moved from a valid pop-up slightly over to a place with nothing.
    let dx = popX - mouseMove.clientX;
    let dy = popY - mouseMove.clientY;
    let distance = Math.sqrt(dx * dx + dy * dy);
    if (distance > 4) {
        clearHighlight();
        hidePopup();
    }
}

function isChineseCode(u) {
    return !isNaN(u) && (
        u === 0x25CB ||
        (0x3400 <= u && u <= 0x9FFF) ||
        (0xF900 <= u && u <= 0xFAFF) ||
        (0xFF21 <= u && u <= 0xFF3A) ||
        (0xFF41 <= u && u <= 0xFF5A) ||
        (0xD800 <= u && u <= 0xDFFF)
    );
}

// Returns Chinese characters immediately before (node, offset), nearest first.
// Spaces/punctuation directly before the current word are skipped so that k
// still finds the previous word across a separator.
function collectPrecedingChineseChars(node, offset, maxChars) {
    const chars = [];
    let curNode = node;
    let curOffset = offset - 1;
    let scanned = 0;

    while (chars.length < maxChars && scanned < 60 && curNode) {
        if (curOffset < 0) {
            const prevNode = findPreviousTextNode(curNode.parentNode, curNode);
            if (!prevNode) {
                break;
            }
            curNode = prevNode;
            curOffset = curNode.data.length - 1;
            continue;
        }

        const code = curNode.data.charCodeAt(curOffset);
        scanned++;
        if (code === 0x200c) {
            // Ignore zero-width non-joiner characters.
            curOffset--;
            continue;
        }
        if (isChineseCode(code)) {
            chars.push({ node: curNode, offset: curOffset });
            curOffset--;
        } else if (chars.length === 0) {
            curOffset--;
        } else {
            break;
        }
    }
    return chars;
}

function lookupAtPosition(node, offset) {
    return new Promise(resolve => {
        const endList = [];
        const originalText = getText(node, offset, endList, 30);
        const text = originalText.replace(zwnj, '');
        if (!text) {
            resolve(null);
            return;
        }
        try {
            chrome.runtime.sendMessage({
                type: 'search',
                text: text,
                originalText: originalText
            }, response => {
                if (chrome.runtime.lastError) {
                    resolve(null);
                } else {
                    resolve(response || null);
                }
            });
        } catch (e) {
            resolve(null);
        }
    });
}

// Vim-style k: jump to the start of the word before the current one.
async function goToPreviousWord() {
    if (!savedRangeNode || savedRangeNode.nodeType !== Node.TEXT_NODE) {
        return;
    }
    const startNode = savedRangeNode;
    const startOffset = savedSelStartOffset;
    const scanId = ++previousWordScanId;
    const chars = collectPrecedingChineseChars(startNode, startOffset, 12);
    if (chars.length === 0) {
        return;
    }

    let best = null;
    let bestLen = 0;
    await Promise.all(chars.map((item, index) => lookupAtPosition(item.node, item.offset).then(result => {
        if (result && result.matchLen === index + 1 && result.matchLen > bestLen) {
            bestLen = result.matchLen;
            best = item;
        }
    })));

    // Abort if anything moved on while the lookups were in flight.
    if (scanId !== previousWordScanId || !isVisible()) {
        return;
    }
    if (savedRangeNode !== startNode || savedSelStartOffset !== startOffset) {
        return;
    }

    const target = best || chars[0];
    savedRangeNode = target.node;
    savedRangeOffset = target.offset;
    selStartDelta = 0;
    selStartIncrement = 0;
    triggerSearch();
}

function triggerSearch() {

    let rangeNode = savedRangeNode;
    let selStartOffset = savedRangeOffset + selStartDelta;

    selStartIncrement = 1;

    if (!rangeNode) {
        clearHighlight();
        hidePopup();
        return 1;
    }

    if (selStartOffset < 0 || rangeNode.data.length <= selStartOffset) {
        clearHighlight();
        hidePopup();
        return 2;
    }

    const u = rangeNode.data.charCodeAt(selStartOffset);

    if (!isChineseCode(u)) {
        clearHighlight();
        hidePopup();
        return 3;
    }

    let selEndList = [];
    let originalText = getText(rangeNode, selStartOffset, selEndList, 30 /*maxlength*/);

    // Workaround for Google Docs: remove zero-width non-joiner &zwnj;
    let text = originalText.replace(zwnj, '');

    savedSelStartOffset = selStartOffset;
    savedSelEndList = selEndList;

    chrome.runtime.sendMessage({
            'type': 'search',
            'text': text,
            'originalText': originalText
        },
        processSearchResult
    );

    return 0;
}

function processSearchResult(result) {

    let selStartOffset = savedSelStartOffset;
    let selEndList = savedSelEndList;

    if (!result) {
        hidePopup();
        clearHighlight();
        return;
    }

    let highlightLength;
    let index = 0;
    for (let i = 0; i < result.matchLen; i++) {
        // Google Docs workaround: determine the correct highlight length
        while (result.originalText[index] === '\u200c') {
            index++;
        }
        index++;
    }
    highlightLength = index;

    selStartIncrement = result.matchLen;
    selStartDelta = (selStartOffset - savedRangeOffset);

    let rangeNode = savedRangeNode;
    // don't try to highlight form elements
    if (!('form' in savedTarget)) {
        let doc = rangeNode.ownerDocument;
        if (!doc) {
            clearHighlight();
            hidePopup();
            return;
        }
        highlightMatch(doc, rangeNode, selStartOffset, highlightLength, selEndList);
    }

    const previousSpeechText = currentSpeechText;
    const popupHtml = makeHtml(result, config.tonecolors !== 'no');

    if (currentSpeechText !== previousSpeechText) {
        // The pointer moved to a different word: stop stale Auto Pronounce audio.
        if (autoSpeechActive) {
            stopSpeaking();
        }
        lastAutoSpoken = null;
    }

    showPopup(popupHtml, savedTarget, popX, popY, false);
    scheduleAutoSpeak();
}

// modifies selEndList as a side-effect
function getText(startNode, offset, selEndList, maxLength) {
    let text = '';
    let endIndex;

    if (startNode.nodeType !== Node.TEXT_NODE) {
        return '';
    }

    endIndex = Math.min(startNode.data.length, offset + maxLength);
    text += startNode.data.substring(offset, endIndex);
    selEndList.push({
        node: startNode,
        offset: endIndex
    });

    let nextNode = startNode;
    while ((text.length < maxLength) && ((nextNode = findNextTextNode(nextNode.parentNode, nextNode)) !== null)) {
        text += getTextFromSingleNode(nextNode, selEndList, maxLength - text.length);
    }

    return text;
}

// modifies selEndList as a side-effect
function getTextFromSingleNode(node, selEndList, maxLength) {
    let endIndex;

    if (node.nodeName === '#text') {
        endIndex = Math.min(maxLength, node.data.length);
        selEndList.push({
            node: node,
            offset: endIndex
        });
        return node.data.substring(0, endIndex);
    } else {
        return '';
    }
}

function showPopup(html, elem, x, y, looseWidth) {

    if (!x || !y) {
        x = y = 0;
    }

    let popup = document.getElementById('zhongwen-window');

    if (!popup) {
        popup = document.createElement('div');
        popup.setAttribute('id', 'zhongwen-window');
        popup.addEventListener('click', event => {
            if (!event.target || !event.target.closest) {
                return;
            }
            const clearTarget = event.target.closest('[data-zhongwen-clear-cache]');
            if (clearTarget) {
                event.preventDefault();
                event.stopPropagation();
                clearCurrentWordCache();
                return;
            }
            const target = event.target.closest('[data-zhongwen-tts]');
            if (!target) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            speakCurrent(target.getAttribute('data-zhongwen-tts') === 'slow', false);
        });
        document.documentElement.appendChild(popup);
    }

    popup.style.width = 'auto';
    popup.style.height = 'auto';
    popup.style.maxWidth = (looseWidth ? '' : '600px');
    popup.className = `background-${config.css} tonecolor-${config.toneColorScheme}`;

    $(popup).html(html);

    if (elem) {
        popup.style.top = '-1000px';
        popup.style.left = '0px';
        popup.style.display = '';

        let pW = popup.offsetWidth;
        let pH = popup.offsetHeight;

        if (pW <= 0) {
            pW = 200;
        }
        if (pH <= 0) {
            pH = 0;
            let j = 0;
            while ((j = html.indexOf('<br/>', j)) !== -1) {
                j += 5;
                pH += 22;
            }
            pH += 25;
        }

        if (altView === 1) {
            x = window.scrollX;
            y = window.scrollY;
        } else if (altView === 2) {
            x = (window.innerWidth - (pW + 20)) + window.scrollX;
            y = (window.innerHeight - (pH + 20)) + window.scrollY;
        } else if (elem instanceof window.HTMLOptionElement) {

            x = 0;
            y = 0;

            let p = elem;
            while (p) {
                x += p.offsetLeft;
                y += p.offsetTop;
                p = p.offsetParent;
            }

            if (elem.offsetTop > elem.parentNode.clientHeight) {
                y -= elem.offsetTop;
            }

            if (x + popup.offsetWidth > window.innerWidth) {
                // too much to the right, go left
                x -= popup.offsetWidth + 5;
                if (x < 0) {
                    x = 0;
                }
            } else {
                // use SELECT's width
                x += elem.parentNode.offsetWidth + 5;
            }
        } else {
            // go left if necessary
            if (x + pW > window.innerWidth - 20) {
                x = (window.innerWidth - pW) - 20;
                if (x < 0) {
                    x = 0;
                }
            }

            // below the mouse
            let v = 25;

            // go up if necessary
            if (y + v + pH > window.innerHeight) {
                let t = y - pH - 30;
                if (t >= 0) {
                    y = t;
                }
            } else  {
                y += v;
            }

            x += window.scrollX;
            y += window.scrollY;
        }
    } else {
        x += window.scrollX;
        y += window.scrollY;
    }

    // (-1, -1) indicates: leave position unchanged
    if (x !== -1 && y !== -1) {
        popup.style.left = x + 'px';
        popup.style.top = y + 'px';
        popup.style.display = '';
    }
}

function hidePopup() {
    if (autoSpeechActive) {
        // Auto Pronounce should stop as soon as the pointer leaves the word.
        stopSpeaking();
    }
    lastAutoSpoken = null;
    let popup = document.getElementById('zhongwen-window');
    if (popup) {
        popup.style.display = 'none';
        popup.textContent = '';
    }
}

function highlightMatch(doc, rangeStartNode, rangeStartOffset, matchLen, selEndList) {
    if (!selEndList || selEndList.length === 0) return;

    let selEnd;
    let offset = rangeStartOffset + matchLen;

    for (let i = 0, len = selEndList.length; i < len; i++) {
        selEnd = selEndList[i];
        if (offset <= selEnd.offset) {
            break;
        }
        offset -= selEnd.offset;
    }

    let range = doc.createRange();
    range.setStart(rangeStartNode, rangeStartOffset);
    range.setEnd(selEnd.node, offset);

    let sel = window.getSelection();
    if (!sel.isCollapsed && selText !== sel.toString())
        return;
    sel.empty();
    sel.addRange(range);
    selText = sel.toString();
}

function clearHighlight() {

    if (selText === null) {
        return;
    }

    let selection = window.getSelection();
    if (selection.isCollapsed || selText === selection.toString()) {
        selection.empty();
    }
    selText = null;
}

function isVisible() {
    let popup = document.getElementById('zhongwen-window');
    return popup && popup.style.display !== 'none';
}

function getTextForClipboard() {
    let result = '';
    for (let i = 0; i < savedSearchResults.length; i++) {
        result += savedSearchResults[i].slice(0, -1).join('\t');
        result += '\n';
    }
    return result;
}

function makeDiv(input) {
    let div = document.createElement('div');

    div.id = 'zhongwenDiv';

    let text;
    if (input.value) {
        text = input.value;
    } else {
        text = '';
    }
    div.innerText = text;

    div.style.cssText = window.getComputedStyle(input, '').cssText;
    div.scrollTop = input.scrollTop;
    div.scrollLeft = input.scrollLeft;
    div.style.position = 'absolute';
    div.style.zIndex = 7000;
    $(div).offset({
        top: $(input).offset().top,
        left: $(input).offset().left
    });

    return div;
}

function findNextTextNode(root, previous) {
    if (root === null) {
        return null;
    }
    let nodeIterator = document.createNodeIterator(root, NodeFilter.SHOW_TEXT, null);
    let node = nodeIterator.nextNode();
    while (node !== previous) {
        node = nodeIterator.nextNode();
        if (node === null) {
            return findNextTextNode(root.parentNode, previous);
        }
    }
    let result = nodeIterator.nextNode();
    if (result !== null) {
        return result;
    } else {
        return findNextTextNode(root.parentNode, previous);
    }
}

function findPreviousTextNode(root, previous) {
    if (root === null) {
        return null;
    }
    let nodeIterator = document.createNodeIterator(root, NodeFilter.SHOW_TEXT, null);
    let node = nodeIterator.nextNode();
    while (node !== previous) {
        node = nodeIterator.nextNode();
        if (node === null) {
            return findPreviousTextNode(root.parentNode, previous);
        }
    }
    nodeIterator.previousNode();
    let result = nodeIterator.previousNode();
    if (result !== null) {
        return result;
    } else {
        return findPreviousTextNode(root.parentNode, previous);
    }
}

function copyToClipboard(data) {
    chrome.runtime.sendMessage({
        'type': 'copy',
        'data': data
    });

    showPopup('Copied to clipboard', null, -1, -1);
}

function makeHtml(result, showToneColors) {

    let entry;
    let html = '';
    let texts = [];
    let hanziClass;

    if (result === null) return '';

    for (let i = 0; i < result.data.length; ++i) {
        entry = result.data[i][0].match(/^([^\s]+?)\s+([^\s]+?)\s+\[(.*?)\]?\s*\/(.+)\//);
        if (!entry) continue;

        // Hanzi

        if (config.simpTrad === 'auto') {

            let word = result.data[i][1];

            hanziClass = 'w-hanzi';
            if (config.fontSize === 'small') {
                hanziClass += '-small';
            }
            html += '<span class="' + hanziClass + '">' + word + '</span>&nbsp;';

        } else {

            hanziClass = 'w-hanzi';
            if (config.fontSize === 'small') {
                hanziClass += '-small';
            }
            html += '<span class="' + hanziClass + '">' + entry[2] + '</span>&nbsp;';
            if (entry[1] !== entry[2]) {
                html += '<span class="' + hanziClass + '">' + entry[1] + '</span>&nbsp;';
            }

        }

        // Pinyin

        let pinyinClass = 'w-pinyin';
        if (config.fontSize === 'small') {
            pinyinClass += '-small';
        }
        let p = pinyinAndZhuyin(entry[3], showToneColors, pinyinClass);
        html += p[0];

        // Zhuyin

        if (config.zhuyin === 'yes') {
            html += '<br>' + p[2];
        }

        // Definition

        let defClass = 'w-def';
        if (config.fontSize === 'small') {
            defClass += '-small';
        }
        let translation = entry[4].replace(/\//g, ' ◆ ');
        html += '<br><span class="' + defClass + '">' + translation + '</span><br>';

        let addFinalBr = false;

        // Grammar
        if (config.grammar !== 'no' && result.grammar && result.grammar.index === i) {
            html += '<br><span class="grammar">Press "g" for grammar and usage notes.</span><br>';
            addFinalBr = true;
        }

        // Vocab
        if (config.vocab !== 'no' && result.vocab && result.vocab.index === i) {
            html += '<br><span class="vocab">Press "v" for vocabulary notes.</span><br>';
            addFinalBr = true;
        }

        if (addFinalBr) {
            html += '<br>';
        }

        texts[i] = [entry[2], entry[1], p[1], translation, entry[3]];
    }
    if (result.more) {
        html += '&hellip;<br/>';
    }

    savedSearchResults = texts;
    savedSearchResults.grammar = result.grammar;
    savedSearchResults.vocab = result.vocab;

    currentSpeechText = texts.length > 0 ? texts[0][0] : null;
    if (currentSpeechText) {
        html += makeTtsBar();
    }

    return html;
}

function makeTtsBar() {
    return '<div class="tts-bar">'
        + '<button type="button" class="tts-btn" data-zhongwen-tts="normal" title="Pronounce (P)">'
        + '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4zm11.5 3a3.5 3.5 0 0 0-2-3.15v6.3a3.5 3.5 0 0 0 2-3.15z"/></svg>'
        + '<span>Pronounce</span><kbd>P</kbd></button>'
        + '<button type="button" class="tts-btn" data-zhongwen-tts="slow" title="Pronounce slowly (Shift+P)">'
        + '<span>Slow</span><kbd>&#8679;P</kbd></button>'
        + '<button type="button" class="tts-btn" data-zhongwen-clear-cache="1" title="Clear cached audio for this word (Shift+C)">'
        + '<span>Clear cache</span><kbd>&#8679;C</kbd></button>'
        + '<span class="tts-status" aria-live="polite"></span>'
        + '</div>';
}

function setTtsStatus(text, isError) {
    const popup = document.getElementById('zhongwen-window');
    const status = popup ? popup.querySelector('.tts-status') : null;
    if (!status) {
        return;
    }
    status.textContent = text;
    status.classList.toggle('tts-error', Boolean(isError));
}

let selectionToastTimer = null;

function hideSelectionToast() {
    if (selectionToastTimer) {
        clearTimeout(selectionToastTimer);
        selectionToastTimer = null;
    }
    const toast = document.getElementById('zhongwen-selection-toast');
    if (toast) {
        toast.style.display = 'none';
        toast.textContent = '';
    }
}

function showSelectionToast(message) {
    let toast = document.getElementById('zhongwen-selection-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'zhongwen-selection-toast';
        toast.setAttribute('role', 'status');
        document.documentElement.appendChild(toast);
    }
    toast.textContent = message;
    toast.style.display = 'block';
    if (selectionToastTimer) {
        clearTimeout(selectionToastTimer);
    }
    selectionToastTimer = setTimeout(() => {
        toast.style.display = 'none';
        selectionToastTimer = null;
    }, 3000);
}

function scheduleAutoSpeak() {
    if (!config || config.ttsAutoPlay !== 'yes' || !currentSpeechText || !isVisible()) {
        return;
    }
    if (selectionId !== null) {
        // Right-click selection TTS has priority over hover pronunciation.
        lastAutoSpoken = currentSpeechText;
        return;
    }
    if (currentSpeechText === lastAutoSpoken) {
        return;
    }
    lastAutoSpoken = currentSpeechText;
    speakCurrent(false, true);
}

function clearCurrentWordCache() {
    const text = currentSpeechText;
    if (!text) {
        return;
    }
    stopSpeaking();
    // Keep Auto Pronounce from immediately replaying while the pointer stays here.
    lastAutoSpoken = text;
    setTtsStatus('Clearing cache\u2026');
    chrome.runtime.sendMessage({
        type: 'clearCache',
        text: text
    }, response => {
        if (chrome.runtime.lastError || !response || !response.ok) {
            setTtsStatus('Could not clear cache', true);
            return;
        }
        if (response.helperRemoved === null) {
            setTtsStatus(`Cleared memory cache for ${text} (helper offline)`, true);
            return;
        }
        setTtsStatus(`Cleared cache for ${text}`);
        // Regenerate and play a fresh clip immediately for the same word.
        if (currentSpeechText === text && isVisible()) {
            speakCurrent(false, false);
        }
    });
}

function stopSpeaking() {
    autoSpeechActive = false;
    speechRequestId++;
    const stoppedSelectionId = selectionId;
    selectionId = null;
    selectionQueue = [];
    selectionPlaying = false;
    selectionUseBackgroundFallback = false;
    selectionDone = false;
    if (currentAudio) {
        try {
            currentAudio.pause();
        } catch (e) {
            // ignore
        }
        currentAudio.src = '';
        currentAudio = null;
    }
    if (stoppedSelectionId !== null) {
        chrome.runtime.sendMessage({
            type: 'ttsSelectionStop',
            selectionId: stoppedSelectionId
        }, () => {
            void chrome.runtime.lastError;
        });
    }
    setTtsStatus('');
}

function speakCurrent(slow, isAuto) {
    if (!currentSpeechText) {
        return;
    }
    if (selectionId !== null) {
        // Do not let popup/hover P override an active right-click selection TTS.
        return;
    }
    const text = currentSpeechText;

    stopSpeaking();
    autoSpeechActive = Boolean(isAuto);
    const requestId = ++speechRequestId;

    setTtsStatus('Loading audio\u2026');
    chrome.runtime.sendMessage({
        type: 'tts',
        text: text
    }, response => {
        if (requestId !== speechRequestId) {
            return;
        }
        if (response && response.busy) {
            return;
        }
        if (chrome.runtime.lastError || !response || !response.ok || !response.audio) {
            setTtsStatus('Qwen3 helper unavailable', true);
            return;
        }
        playAudio(response.audio, slow, requestId);
    });
}

function playAudio(audioUrl, slow, requestId) {
    try {
        const audio = new Audio(audioUrl);
        audio.playbackRate = slow ? 0.65 : 1;
        try {
            audio.preservesPitch = true;
            audio.mozPreservesPitch = true;
        } catch (e) {
            // ignore
        }
        currentAudio = audio;
        audio.addEventListener('ended', () => {
            if (requestId === speechRequestId) {
                currentAudio = null;
                autoSpeechActive = false;
                setTtsStatus('');
            }
        });
        audio.addEventListener('error', () => {
            if (requestId === speechRequestId) {
                currentAudio = null;
                setTtsStatus('Audio playback failed', true);
            }
        });
        setTtsStatus(slow ? 'Playing slowly\u2026' : 'Playing\u2026');
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(error => {
                if (requestId !== speechRequestId) {
                    return;
                }
                currentAudio = null;
                if (error && error.name === 'NotAllowedError') {
                    setTtsStatus('Press P to listen', true);
                } else {
                    setTtsStatus('Audio playback failed', true);
                }
            });
        }
    } catch (e) {
        setTtsStatus('Audio playback failed', true);
    }
}

function failSelection(message) {
    stopSpeaking();
    showSelectionToast(message || 'Qwen3 helper unavailable');
}

function startSelection(request) {
    // A right-click pronunciation interrupts any popup auto-speech.
    stopSpeaking();
    hideSelectionToast();
    selectionId = request.selectionId;
    selectionQueue = [];
    selectionPlaying = false;
    selectionUseBackgroundFallback = false;
    selectionDone = false;
}

function playSelectionInBackground(audioUrl) {
    const clips = [audioUrl].concat(selectionQueue);
    selectionQueue = [];
    selectionPlaying = false;
    selectionUseBackgroundFallback = true;
    if (selectionId === null) {
        return;
    }
    chrome.runtime.sendMessage({
        type: 'ttsSelectionFallback',
        selectionId: selectionId,
        clips: clips
    }, () => {
        void chrome.runtime.lastError;
    });
}

function finishSelectionPlayback() {
    const finishedId = selectionId;
    selectionId = null;
    selectionQueue = [];
    selectionPlaying = false;
    selectionUseBackgroundFallback = false;
    selectionDone = false;
    if (finishedId !== null) {
        chrome.runtime.sendMessage({
            type: 'ttsSelectionEnded',
            selectionId: finishedId
        }, () => {
            void chrome.runtime.lastError;
        });
    }
}

function playNextSelectionChunk() {
    if (selectionId === null || selectionQueue.length === 0) {
        selectionPlaying = false;
        if (selectionId !== null && selectionDone && !selectionUseBackgroundFallback) {
            finishSelectionPlayback();
        }
        return;
    }
    selectionPlaying = true;
    const audioUrl = selectionQueue.shift();
    const requestId = ++speechRequestId;
    let ignoreAudioEvents = false;
    try {
        const audio = new Audio(audioUrl);
        currentAudio = audio;
        audio.addEventListener('ended', () => {
            if (ignoreAudioEvents || requestId !== speechRequestId) {
                return;
            }
            currentAudio = null;
            playNextSelectionChunk();
        });
        audio.addEventListener('error', () => {
            if (ignoreAudioEvents || requestId !== speechRequestId) {
                return;
            }
            currentAudio = null;
            failSelection('Audio playback failed');
        });
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(error => {
                if (requestId !== speechRequestId) {
                    return;
                }
                currentAudio = null;
                if (error && error.name === 'NotAllowedError') {
                    // Tab autoplay policy blocked the page's Audio element.
                    // Fall back to the extension background page, which is
                    // allowed to play audio without a page gesture.
                    ignoreAudioEvents = true;
                    audio.src = '';
                    playSelectionInBackground(audioUrl);
                } else {
                    failSelection('Audio playback failed');
                }
            });
        }
    } catch (e) {
        currentAudio = null;
        failSelection('Audio playback failed');
    }
}

function handleSelectionChunk(request) {
    if (request.selectionId !== selectionId) {
        return;
    }
    if (!request.audio) {
        failSelection('Audio playback failed');
        return;
    }
    if (selectionUseBackgroundFallback) {
        playSelectionInBackground(request.audio);
        return;
    }
    selectionQueue.push(request.audio);
    if (!selectionPlaying) {
        playNextSelectionChunk();
    }
}

function handleSelectionError(request) {
    if (request.selectionId !== null && request.selectionId !== undefined &&
        request.selectionId !== selectionId) {
        return;
    }
    failSelection(request.error || 'Qwen3 helper unavailable');
}

let tones = {
    1: '&#772;',
    2: '&#769;',
    3: '&#780;',
    4: '&#768;',
    5: ''
};

let utones = {
    1: '\u0304',
    2: '\u0301',
    3: '\u030C',
    4: '\u0300',
    5: ''
};

function parse(s) {
    return s.match(/([^AEIOU:aeiou]*)([AEIOUaeiou:]+)([^aeiou:]*)([1-5])/);
}

function tonify(vowels, tone) {
    let html = '';
    let text = '';

    if (vowels === 'ou') {
        html = 'o' + tones[tone] + 'u';
        text = 'o' + utones[tone] + 'u';
    } else {
        let tonified = false;
        for (let i = 0; i < vowels.length; i++) {
            let c = vowels.charAt(i);
            html += c;
            text += c;
            if (c === 'a' || c === 'e') {
                html += tones[tone];
                text += utones[tone];
                tonified = true;
            } else if (i === vowels.length - 1 && !tonified) {
                html += tones[tone];
                text += utones[tone];
                tonified = true;
            }
        }
        html = html.replace(/u:/, '&uuml;');
        text = text.replace(/u:/, '\u00FC');
    }

    return [html, text];
}

function pinyinAndZhuyin(syllables, showToneColors, pinyinClass) {
    let text = '';
    let html = '';
    let zhuyin = '';
    let a = syllables.split(/[\s·]+/);
    for (let i = 0; i < a.length; i++) {
        let syllable = a[i];

        // ',' in pinyin
        if (syllable === ',') {
            html += ' ,';
            text += ' ,';
            continue;
        }

        if (i > 0) {
            html += '&nbsp;';
            text += ' ';
            zhuyin += '&nbsp;';
        }
        if (syllable === 'r5') {
            if (showToneColors) {
                html += '<span class="' + pinyinClass + ' tone5">r</span>';
            } else {
                html += '<span class="' + pinyinClass + '">r</span>';
            }
            text += 'r';
            continue;
        }
        if (syllable === 'xx5') {
            if (showToneColors) {
                html += '<span class="' + pinyinClass + ' tone5">??</span>';
            } else {
                html += '<span class="' + pinyinClass + '">??</span>';
            }
            text += '??';
            continue;
        }
        let m = parse(syllable);
        if (showToneColors) {
            html += '<span class="' + pinyinClass + ' tone' + m[4] + '">';
        } else {
            html += '<span class="' + pinyinClass + '">';
        }
        let t = tonify(m[2], m[4]);
        html += m[1] + t[0] + m[3];
        html += '</span>';
        text += m[1] + t[1] + m[3];

        let zhuyinClass = 'w-zhuyin';
        if (config.fontSize === 'small') {
            zhuyinClass += '-small';
        }

        zhuyin += '<span class="tone' + m[4] + ' ' + zhuyinClass + '">'
            + globalThis.numericPinyin2Zhuyin(syllable) + '</span>';
    }
    return [html, text, zhuyin];
}

let miniHelp = `
    <span style="font-weight: bold;">Zhongwen Chinese-English Dictionary</span><br><br>
    <p>Keyboard shortcuts:<p>
    <table style="margin: 10px;" cellspacing=5 cellpadding=5>
    <tr><td><b>j / n&nbsp;:</b></td><td>&nbsp;Next word</td></tr>
    <tr><td><b>k&nbsp;:</b></td><td>&nbsp;Previous word</td></tr>
    <tr><td><b>l / m&nbsp;:</b></td><td>&nbsp;Next character</td></tr>
    <tr><td><b>h / b&nbsp;:</b></td><td>&nbsp;Previous character</td></tr>
    <tr><td><b>p&nbsp;:</b></td><td>&nbsp;Pronounce word (text-to-speech)</td></tr>
    <tr><td><b>Shift p&nbsp;:</b></td><td>&nbsp;Pronounce word slowly</td></tr>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    <tr><td><b>a&nbsp;:</b></td><td>&nbsp;Alternate pop-up location</td></tr>
    <tr><td><b>y&nbsp;:</b></td><td>&nbsp;Move pop-up location down</td></tr>
    <tr><td><b>x&nbsp;:</b></td><td>&nbsp;Move pop-up location up</td></tr>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    <tr><td><b>c&nbsp;:</b></td><td>&nbsp;Copy translation to clipboard</td></tr>
    <tr><td><b>Shift c&nbsp;:</b></td><td>&nbsp;Clear cached audio for the current word</td></tr>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    <tr><td><b>r&nbsp;:</b></td><td>&nbsp;Remember word by adding it to the built-in word list</td></tr>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    <tr><td><b>Alt w&nbsp;:</b></td><td>&nbsp;Show the built-in word list in a new tab</td></tr>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    <tr><td><b>s&nbsp;:</b></td><td>&nbsp;Add word to Skritter queue</td></tr>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    </table>
    Look up selected text in online resources:
    <table style="margin: 10px;" cellspacing=5 cellpadding=5>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    <tr><td><b>Alt + 1 :</b></td><td>&nbsp;LINE Dict</td></tr>
    <tr><td><b>Alt + 2 :</b></td><td>&nbsp;Forvo</td></tr>
    <tr><td><b>Alt + 3 :</b></td><td>&nbsp;Dict.cn</td></tr>
    <tr><td><b>Alt + 4&nbsp;:</b></td><td>&nbsp;iCIBA</td></tr>
    <tr><td><b>Alt + 5&nbsp;:</b></td><td>&nbsp;MDBG</td></tr>
    <tr><td><b>Alt + 6&nbsp;:</b></td><td>&nbsp;Reverso</td></tr>
    <tr><td><b>Alt + 7&nbsp;:</b></td><td>&nbsp;MoE Dict</td></tr>
    <tr><td><b>&nbsp;</b></td><td>&nbsp;</td></tr>
    <tr><td><b>t&nbsp;:</b></td><td>&nbsp;Tatoeba</td></tr>
    </table>`;

// event listener
chrome.runtime.onMessage.addListener(
    function (request) {
        switch (request.type) {
            case 'enable':
                enableTab();
                config = request.config;
                break;
            case 'config':
                config = Object.assign({}, config, request.config);
                break;
            case 'disable':
                disableTab();
                break;
            case 'showPopup':
                if (!request.isHelp || window === window.top) {
                    showPopup(request.text);
                }
                break;
            case 'showHelp':
                showPopup(miniHelp);
                break;
            case 'ttsSelectionStart':
                startSelection(request);
                break;
            case 'ttsSelectionChunk':
                handleSelectionChunk(request);
                break;
            case 'ttsSelectionDone':
                if (request.selectionId === selectionId) {
                    selectionDone = true;
                    if (!selectionUseBackgroundFallback && !selectionPlaying &&
                        selectionQueue.length === 0) {
                        finishSelectionPlayback();
                    }
                }
                break;
            case 'ttsSelectionPlaybackDone':
                if (request.selectionId === selectionId) {
                    // Background fallback finished playing; background already
                    // cleared its own selection state.
                    selectionId = null;
                    selectionQueue = [];
                    selectionPlaying = false;
                    selectionUseBackgroundFallback = false;
                    selectionDone = false;
                }
                break;
            case 'ttsSelectionError':
                handleSelectionError(request);
                break;
            default:
        }
    }
);
