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

    const ttsEngine = localStorage['ttsEngine'] || 'auto';
    document.querySelector('#ttsEngine').value = ttsEngine;

    const ttsAutoPlay = localStorage['ttsAutoPlay'] || 'no';
    document.querySelector('#ttsAutoPlay').checked = ttsAutoPlay === 'yes';

    const kokoroVoice = localStorage['kokoroVoice'] || 'zf_001';
    document.querySelector('#kokoroVoice').value = kokoroVoice;

    const qwen3Voice = localStorage['qwen3Voice'] || 'vivian';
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

    document.querySelector('#ttsEngine').addEventListener('change',
        (event) => setOption('ttsEngine', event.target.value));

    document.querySelector('#ttsAutoPlay').addEventListener('change',
        (event) => setBooleanOption('ttsAutoPlay', event.target.checked));

    document.querySelector('#kokoroVoice').addEventListener('change',
        (event) => setOption('kokoroVoice', event.target.value));

    document.querySelector('#qwen3Voice').addEventListener('change',
        (event) => setOption('qwen3Voice', event.target.value));

    document.querySelector('#ttsTestNormal').addEventListener('click',
        () => previewSpeech(false));

    document.querySelector('#ttsTestSlow').addEventListener('click',
        () => previewSpeech(true));
});

function pickChineseVoice(voices) {
    return voices.find(voice => /^zh[-_](cn|sg)/i.test(voice.lang || ''))
        || voices.find(voice => /^cmn/i.test(voice.lang || ''))
        || voices.find(voice => /^zh\b/i.test(voice.lang || ''))
        || voices.find(voice => /chinese|mandarin/i.test(voice.name || ''))
        || null;
}

async function previewSpeech(slow) {
    const status = document.querySelector('#ttsTestStatus');
    const engine = document.querySelector('#ttsEngine').value;
    const text = '你好';
    status.textContent = 'Loading\u2026';

    let result = null;
    const bg = chrome.extension.getBackgroundPage();
    if (engine !== 'browser' && bg && bg.zhongwenSynthesizeSpeech) {
        try {
            result = await bg.zhongwenSynthesizeSpeech(text, engine);
        } catch (e) {
            result = null;
        }
    }

    if (result && result.ok && result.audio) {
        try {
            const audio = new Audio(result.audio);
            audio.playbackRate = slow ? 0.65 : 1;
            await audio.play();
            let voice;
            if (result.engine === 'qwen3') {
                voice = 'Qwen3-TTS 0.6B offline (local GPU helper)';
            } else if (result.engine === 'kokoro') {
                voice = 'Kokoro offline (local helper)';
            } else if (result.engine === 'youdao') {
                voice = 'Youdao online voice';
            } else {
                voice = 'Google Translate online voice';
            }
            status.textContent = `Playing with ${voice}${slow ? ' (slow)' : ''}.`;
            return;
        } catch (e) {
            // Fall back to the browser voice below.
        }
    }

    if (!window.speechSynthesis) {
        status.textContent = 'Audio playback is not available in this browser.';
        return;
    }

    try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'zh-CN';
        utterance.rate = slow ? 0.6 : 0.95;
        const voice = pickChineseVoice(window.speechSynthesis.getVoices());
        if (voice) {
            utterance.voice = voice;
        }
        utterance.onstart = () => {
            const fallback = engine !== 'browser' && (!result || !result.ok)
                ? ' (selected engine unavailable, using browser fallback)' : '';
            status.textContent = `Playing with browser voice${voice ? ' — ' + voice.name : ''}${fallback}.`;
        };
        utterance.onerror = event => {
            if (event.error !== 'canceled' && event.error !== 'interrupted') {
                status.textContent = 'Browser voice unavailable: ' + event.error;
            }
        };
        status.textContent = 'Trying browser voice\u2026';
        window.speechSynthesis.speak(utterance);
    } catch (e) {
        status.textContent = 'Voice unavailable.';
    }
}

loadVals();

