/*
 Zhongwen - A Chinese-English Pop-Up Dictionary
 Copyright (C) 2010-2019 Christian Schiller
 https://chrome.google.com/extensions/detail/kkmlkkjojmombglmlpbpapmhcaljjkde
 */

'use strict';

function loadVals() {

    const popupColor = localStorage['popupcolor'] || 'yellow';
    document.querySelector(`input[name="popupColor"][value="${popupColor}"]`).checked = true;

    const toneColors = localStorage['tonecolors'] || 'yes';
    if (toneColors === 'no') {
        document.querySelector('#toneColorsNone').checked = true;
    } else {
        const toneColorScheme = localStorage['toneColorScheme'] || 'standard';
        document.querySelector(`input[name="toneColors"][value="${toneColorScheme}"]`).checked = true;
    }

    const fontSize = localStorage['fontSize'] || 'small';
    document.querySelector(`input[name="fontSize"][value="${fontSize}"]`).checked = true;

    const simpTrad = localStorage['simpTrad'] || 'classic';
    document.querySelector(`input[name="simpTrad"][value="${simpTrad}"]`).checked = true;

    const zhuyin = localStorage['zhuyin'] || 'no';
    document.querySelector('#zhuyin').checked = zhuyin === 'yes';

    const grammar = localStorage['grammar'] || 'yes';
    document.querySelector('#grammar').checked = grammar !== 'no';

    const vocab = localStorage['vocab'] || 'yes';
    document.querySelector('#vocab').checked = vocab !== 'no';

    const saveToWordList = localStorage['saveToWordList'] || 'allEntries';
    document.querySelector(`input[name="saveToWordList"][value="${saveToWordList}"]`).checked = true;

    const skritterTLD = localStorage['skritterTLD'] || 'com';
    document.querySelector(`input[name="skritterTLD"][value="${skritterTLD}"]`).checked = true;

    const ttsAutoPlay = localStorage['ttsAutoPlay'] || 'yes';
    document.querySelector('#ttsAutoPlay').checked = ttsAutoPlay === 'yes';

    const qwen3Voice = localStorage['qwen3Voice'] || 'dylan';
    document.querySelector('#qwen3Voice').value = qwen3Voice;
}

function notifyConfigChanged() {
    const bg = chrome.extension.getBackgroundPage();
    if (bg && bg.zhongwenBroadcastOptions) {
        bg.zhongwenBroadcastOptions();
    }
}

function setPopupColor(popupColor) {
    localStorage['popupcolor'] = popupColor;
    chrome.extension.getBackgroundPage().zhongwenOptions.css = popupColor;
    notifyConfigChanged();
}

function setToneColorScheme(toneColorScheme) {
    if (toneColorScheme === 'none') {
        setOption('tonecolors', 'no');
    } else {
        setOption('tonecolors', 'yes');
        setOption('toneColorScheme', toneColorScheme);
    }
}

function setOption(option, value) {
    localStorage[option] = value;
    chrome.extension.getBackgroundPage().zhongwenOptions[option] = value;
    notifyConfigChanged();
}

function setBooleanOption(option, value) {
    let yesNo = value ? 'yes' : 'no';
    setOption(option, yesNo);
}

window.addEventListener('load', () => {

    document.querySelectorAll('input[name="popupColor"]').forEach((input) => {
        input.addEventListener('change',
            () => setPopupColor(input.getAttribute('value')));
    });

    document.querySelectorAll('input[name="toneColors"]').forEach((input) => {
        input.addEventListener('change',
            () => setToneColorScheme(input.getAttribute('value')));
    });

    document.querySelectorAll('input[name="fontSize"]').forEach((input) => {
        input.addEventListener('change',
            () => setOption('fontSize', input.getAttribute('value')));
    });

    document.querySelectorAll('input[name="simpTrad"]').forEach((input) => {
        input.addEventListener('change',
            () => setOption('simpTrad', input.getAttribute('value')));
    });

    document.querySelector('#zhuyin').addEventListener('change',
        (event) => setBooleanOption('zhuyin', event.target.checked));

    document.querySelector('#grammar').addEventListener('change',
        (event) => setBooleanOption('grammar', event.target.checked));

    document.querySelector('#vocab').addEventListener('change',
        (event) => setBooleanOption('vocab', event.target.checked));

    document.querySelectorAll('input[name="saveToWordList"]').forEach((input) => {
        input.addEventListener('change',
            () => setOption('saveToWordList', input.getAttribute('value')));
    });

    document.querySelectorAll('input[name="skritterTLD"]').forEach((input) => {
        input.addEventListener('change',
            () => setOption('skritterTLD', input.getAttribute('value')));
    });

    document.querySelector('#ttsAutoPlay').addEventListener('change',
        (event) => setBooleanOption('ttsAutoPlay', event.target.checked));

    document.querySelector('#qwen3Voice').addEventListener('change',
        (event) => setOption('qwen3Voice', event.target.value));

    document.querySelector('#ttsTestNormal').addEventListener('click',
        () => previewSpeech(false));

    document.querySelector('#ttsTestSlow').addEventListener('click',
        () => previewSpeech(true));
});

async function previewSpeech(slow) {
    const status = document.querySelector('#ttsTestStatus');
    const text = '你好';
    status.textContent = 'Loading\u2026';

    let result = null;
    const bg = chrome.extension.getBackgroundPage();
    if (bg && bg.zhongwenSynthesizeSpeech) {
        try {
            result = await bg.zhongwenSynthesizeSpeech(text);
        } catch (e) {
            result = null;
        }
    }

    if (!result || !result.ok || !result.audio) {
        status.textContent = 'Qwen3 helper unavailable. Start it with: zhongwen-tts';
        return;
    }

    try {
        const audio = new Audio(result.audio);
        audio.playbackRate = slow ? 0.65 : 1;
        await audio.play();
        status.textContent = `Playing with Qwen3-TTS 0.6B offline (local GPU helper)${slow ? ' (slow)' : ''}.`;
    } catch (e) {
        status.textContent = 'Could not play audio: ' + (e && e.message ? e.message : 'playback failed');
    }
}

loadVals();

