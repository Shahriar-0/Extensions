'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const COPY_LINKS_DIR = path.resolve(__dirname, '..', 'Copy Links');
const BACKGROUND_JS = fs.readFileSync(path.join(COPY_LINKS_DIR, 'background.js'), 'utf8');
const POPUP_JS = fs.readFileSync(path.join(COPY_LINKS_DIR, 'popup.js'), 'utf8');

function createElement(id, extra = {}) {
    const listeners = new Map();
    const classSet = new Set(extra.classes || []);
    return {
        id,
        value: extra.value ?? '',
        checked: Boolean(extra.checked),
        style: {},
        attributes: { ...(extra.attributes || {}) },
        classList: {
            add: (cls) => classSet.add(cls),
            remove: (cls) => classSet.delete(cls),
            contains: (cls) => classSet.has(cls),
        },
        getAttribute(name) {
            return this.attributes[name] ?? null;
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) {
                listeners.set(type, []);
            }
            listeners.get(type).push(fn);
        },
        dispatchEvent(type, event = {}) {
            for (const fn of listeners.get(type) || []) {
                fn.call(this, event);
            }
        },
    };
}

function createExtensionHarness({ pageLinks = [], scriptError = null, noActiveTab = false, clipboardImpl = null } = {}) {
    const copiedTexts = [];
    const execCommandCalls = [];
    const messageListeners = [];

    const copyButton = createElement('copy-button');
    const successMessage = createElement('success-message');
    const failureMessage = createElement('failure-message');
    const categorySelect = createElement('category', { value: 'movies' });
    const regexPatternInput = createElement('regex-pattern', { value: '' });
    const regexEnableCheckbox = createElement('regex-enable', { checked: false });
    const inputBox = createElement('input-box');

    const fileTypeCheckboxes = [
        createElement('ft-mkv', { value: 'mkv', checked: true }),
        createElement('ft-mp4', { value: 'mp4', checked: false }),
        createElement('ft-mp3', { value: 'mp3', checked: false }),
        createElement('ft-pdf', { value: 'pdf', checked: false }),
    ];

    const categories = [
        createElement('cat-movies', { classes: ['category', 'active'], attributes: { 'data-category': 'movies' } }),
        createElement('cat-music', { classes: ['category'], attributes: { 'data-category': 'music' } }),
    ];

    const elementsById = {
        'copy-button': copyButton,
        'success-message': successMessage,
        'failure-message': failureMessage,
        'category': categorySelect,
        'regex-pattern': regexPatternInput,
        'regex-enable': regexEnableCheckbox,
        'input-box': inputBox,
    };

    const popupDocument = {
        getElementById: (id) => elementsById[id] || null,
        querySelectorAll: (selector) => {
            if (selector === 'input[name="file-type"]:checked') {
                return fileTypeCheckboxes.filter((cb) => cb.checked);
            }
            if (selector === 'input[name="file-type"]') {
                return fileTypeCheckboxes;
            }
            if (selector === '.category') {
                return categories;
            }
            return [];
        },
        execCommand: (cmd) => {
            execCommandCalls.push(cmd);
            return true;
        },
    };

    const pageDocument = {
        body: {
            appendChild() {},
            removeChild() {},
        },
        createElement: () => ({
            value: '',
            select() {},
        }),
        querySelectorAll: (selector) => {
            if (selector === 'a') {
                return pageLinks.map((href) => ({ href }));
            }
            return [];
        },
        execCommand: (cmd) => {
            execCommandCalls.push(cmd);
            return true;
        },
    };

    const chromeRuntime = {
        lastError: null,
        onMessage: {
            addListener: (fn) => messageListeners.push(fn),
        },
        sendMessage: (message, callback) => {
            let responded = false;
            const sendResponse = (resp) => {
                responded = true;
                if (callback) {
                    callback(resp);
                }
            };
            for (const listener of messageListeners) {
                listener(message, {}, sendResponse);
            }
            return responded;
        },
    };

    const chromeApi = {
        runtime: chromeRuntime,
        tabs: {
            query: (_queryInfo, callback) => {
                callback(noActiveTab ? [] : [{ id: 1 }]);
            },
        },
        scripting: {
            executeScript: (injection, callback) => {
                if (scriptError) {
                    chromeRuntime.lastError = { message: scriptError };
                    callback(undefined);
                    chromeRuntime.lastError = null;
                    return;
                }
                // Simulate page context (insecure HTTP / unfocused tab) where navigator.clipboard is unavailable
                const pageContext = {
                    document: pageDocument,
                    navigator: {},
                    Array,
                    RegExp,
                };
                const fnSource = `(${injection.function.toString()})(...args)`;
                const result = vm.runInNewContext(fnSource, {
                    ...pageContext,
                    args: injection.args || [],
                });
                callback([{ result }]);
            },
        },
    };

    const backgroundContext = vm.createContext({
        chrome: chromeApi,
        console,
    });
    vm.runInContext(BACKGROUND_JS, backgroundContext);

    const clipboardWriteText = clipboardImpl || (async (text) => {
        copiedTexts.push(text);
    });

    const scheduledTimeouts = [];
    const popupContext = vm.createContext({
        chrome: chromeApi,
        document: popupDocument,
        navigator: {
            clipboard: {
                writeText: clipboardWriteText,
            },
        },
        setTimeout: (fn, ms) => {
            scheduledTimeouts.push({ fn, ms });
            return scheduledTimeouts.length;
        },
        console,
    });
    vm.runInContext(POPUP_JS, popupContext);

    return {
        copyButton,
        successMessage,
        failureMessage,
        categorySelect,
        regexPatternInput,
        regexEnableCheckbox,
        fileTypeCheckboxes,
        copiedTexts,
        execCommandCalls,
        chromeApi,
        flushMicrotasks: () => new Promise((resolve) => setImmediate(resolve)),
    };
}

test('Copy Links extension scripts do not use deprecated document.execCommand', () => {
    assert.equal(BACKGROUND_JS.includes('execCommand'), false, 'background.js must not reference execCommand');
    assert.equal(POPUP_JS.includes('execCommand'), false, 'popup.js must not reference execCommand');
});

test('clicking Copy extracts matching links and writes them via navigator.clipboard.writeText', async () => {
    const harness = createExtensionHarness({
        pageLinks: [
            'http://example.com/shows/s01e01.mkv',
            'http://example.com/shows/s01e02.mp4',
            'http://example.com/shows/readme.txt',
            'http://example.com/shows/s01e03.mkv',
        ],
    });

    harness.copyButton.dispatchEvent('click');
    await harness.flushMicrotasks();

    assert.deepEqual(harness.execCommandCalls, []);
    assert.deepEqual(harness.copiedTexts, [
        'http://example.com/shows/s01e01.mkv\nhttp://example.com/shows/s01e03.mkv',
    ]);
    assert.equal(harness.successMessage.style.display, 'inline');
    assert.equal(harness.failureMessage.style.display, 'none');
});

test('selecting multiple file types and regex pattern filters links before copying', async () => {
    const harness = createExtensionHarness({
        pageLinks: [
            'https://cdn.example.com/ep01-1080p.mkv',
            'https://cdn.example.com/ep01-720p.mp4',
            'https://cdn.example.com/trailer-1080p.mp4',
        ],
    });

    harness.fileTypeCheckboxes[1].checked = true; // mp4
    harness.fileTypeCheckboxes[1].dispatchEvent('change');
    harness.regexPatternInput.value = 'ep01';
    harness.regexPatternInput.dispatchEvent('input', { target: { value: 'ep01' } });

    harness.copyButton.dispatchEvent('click');
    await harness.flushMicrotasks();

    assert.deepEqual(harness.copiedTexts, [
        'https://cdn.example.com/ep01-1080p.mkv\nhttps://cdn.example.com/ep01-720p.mp4',
    ]);
    assert.equal(harness.successMessage.style.display, 'inline');
});

test('shows failure message when no links match and does not call clipboard.writeText', async () => {
    const harness = createExtensionHarness({
        pageLinks: ['https://example.com/index.html'],
    });

    harness.copyButton.dispatchEvent('click');
    await harness.flushMicrotasks();

    assert.deepEqual(harness.copiedTexts, []);
    assert.equal(harness.successMessage.style.display, 'none');
    assert.equal(harness.failureMessage.style.display, 'inline');
});

test('shows failure message when navigator.clipboard.writeText rejects', async () => {
    const harness = createExtensionHarness({
        pageLinks: ['https://example.com/movie.mkv'],
        clipboardImpl: async () => {
            throw new Error('Clipboard write denied');
        },
    });

    harness.copyButton.dispatchEvent('click');
    await harness.flushMicrotasks();

    assert.equal(harness.successMessage.style.display, 'none');
    assert.equal(harness.failureMessage.style.display, 'inline');
});

test('handles script execution errors gracefully and shows failure message', async () => {
    const harness = createExtensionHarness({
        scriptError: 'Cannot access a chrome:// URL',
    });

    harness.copyButton.dispatchEvent('click');
    await harness.flushMicrotasks();

    assert.deepEqual(harness.copiedTexts, []);
    assert.equal(harness.successMessage.style.display, 'none');
    assert.equal(harness.failureMessage.style.display, 'inline');
});

test('handles missing active tab gracefully and shows failure message', async () => {
    const harness = createExtensionHarness({
        noActiveTab: true,
    });

    harness.copyButton.dispatchEvent('click');
    await harness.flushMicrotasks();

    assert.deepEqual(harness.copiedTexts, []);
    assert.equal(harness.successMessage.style.display, 'none');
    assert.equal(harness.failureMessage.style.display, 'inline');
});
