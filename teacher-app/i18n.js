/*
 * LabDesk runtime localization layer.
 *
 * The apps are written in English. This file adds a Turkish locale:
 *   - `locales/tr.js` holds the dictionary (plain strings + innerHTML sentences).
 *   - The chosen language is saved in localStorage under `ld-lang` ("en" by default).
 *   - When `tr` is active, text nodes, a few attributes (placeholder/title/aria-label)
 *     and mixed inline sentences are translated on load, and new DOM content added by
 *     renderer.js is translated automatically through a MutationObserver.
 *   - `window.LABDESK_t(text)` translates a single string (for code that builds text).
 *
 * Switching language reloads the window, so every view starts clean in the new locale.
 */
(function () {
    'use strict';

    var STORAGE_KEY = 'ld-lang';
    var lang = 'en';
    try {
        lang = localStorage.getItem(STORAGE_KEY) === 'tr' ? 'tr' : 'en';
    } catch (e) { /* localStorage can be unavailable in sandboxed frames */ }

    window.LABDESK_LANG = lang;

    var dict = (window.LABDESK_TR && typeof window.LABDESK_TR === 'object') ? window.LABDESK_TR : {};
    var STR = dict.str || {};
    var HTML = dict.html || {};
    var has = Object.prototype.hasOwnProperty;

    var SKIP_TAGS = {
        SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1, PRE: 1, NOSCRIPT: 1, SVG: 1, CANVAS: 1
    };
    var PHRASING_TAGS = {
        A: 1, ABBR: 1, B: 1, BDI: 1, BDO: 1, BR: 1, CITE: 1, CODE: 1, EM: 1, I: 1,
        KBD: 1, MARK: 1, Q: 1, S: 1, SAMP: 1, SMALL: 1, SPAN: 1, STRONG: 1,
        SUB: 1, SUP: 1, TIME: 1, U: 1, VAR: 1, WBR: 1, IMG: 1
    };
    var ATTRS = ['placeholder', 'title', 'aria-label'];

    function normalize(text) {
        return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    }

    function lookup(text) {
        var key = normalize(text);
        if (!key) return null;
        return has.call(STR, key) ? STR[key] : null;
    }

    // Translate one string (for JS code that builds UI text). Falls back to the input.
    window.LABDESK_t = function (text) {
        if (lang !== 'tr') return text;
        var tr = lookup(text);
        return tr === null ? text : tr;
    };

    function translateTextNode(node) {
        var raw = node.nodeValue;
        if (!raw) return;
        var tr = lookup(raw);
        if (tr === null) return;
        var lead = raw.match(/^\s*/)[0];
        var trail = raw.match(/\s*$/)[0];
        node.nodeValue = lead + tr + trail;
    }

    function translateAttr(el, name) {
        var value = el.getAttribute(name);
        if (!value) return;
        var tr = lookup(value);
        if (tr !== null) el.setAttribute(name, tr);
    }

    function hasDirectText(el) {
        for (var i = 0; i < el.childNodes.length; i++) {
            var child = el.childNodes[i];
            if (child.nodeType === 3 && child.nodeValue.trim()) return true;
        }
        return false;
    }

    function isInsideTranslatedHTML(el) {
        return !!(el.closest && el.closest('[data-ld-i18n-html]'));
    }

    function translateElement(el) {
        if (!el) return;
        if (el.nodeType === 3) {
            translateTextNode(el);
            return;
        }
        if (el.nodeType !== 1) return;

        // Attributes (placeholder / title / aria-label) — also on skipped tags like <textarea>.
        for (var a = 0; a < ATTRS.length; a++) translateAttr(el, ATTRS[a]);

        if (SKIP_TAGS[el.tagName] || isInsideTranslatedHTML(el)) return;

        var children = el.children;
        if (children.length > 0 && hasDirectText(el)) {
            // Mixed inline sentence (text + <b>/<i>/<code>/<span>): translate as one
            // unit so the Turkish word order can keep the markup in the right place.
            var onlyPhrasing = true;
            for (var i = 0; i < children.length; i++) {
                if (!PHRASING_TAGS[children[i].tagName]) { onlyPhrasing = false; break; }
            }
            if (onlyPhrasing && !el.querySelector('[id]')) {
                var key = normalize(el.textContent);
                if (key && has.call(HTML, key)) {
                    el.innerHTML = HTML[key];
                    el.setAttribute('data-ld-i18n-html', '1');
                    return;
                }
            }
        }

        for (var c = 0; c < el.childNodes.length; c++) translateElement(el.childNodes[c]);
    }

    function translateDocument() {
        // <title> lives in <head>, translate it explicitly.
        var title = document.querySelector('title');
        if (title) translateTextNode(title.firstChild || title.appendChild(document.createTextNode('')));
        if (document.body) translateElement(document.body);
        if (document.documentElement) document.documentElement.setAttribute('lang', 'tr');
    }

    function startObserver() {
        var root = document.body || document.documentElement;
        if (!root || typeof MutationObserver === 'undefined') return;
        var observer = new MutationObserver(function (mutations) {
            for (var i = 0; i < mutations.length; i++) {
                var m = mutations[i];
                if (m.type === 'childList') {
                    for (var j = 0; j < m.addedNodes.length; j++) translateElement(m.addedNodes[j]);
                } else if (m.type === 'characterData') {
                    translateTextNode(m.target);
                } else if (m.type === 'attributes' && m.attributeName) {
                    translateAttr(m.target, m.attributeName);
                }
            }
        });
        observer.observe(root, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ATTRS
        });
    }

    function setupLanguageButton() {
        var btn = document.getElementById('langToggleBtn');
        if (!btn) return;
        var label = document.getElementById('langLabel');
        if (label) label.textContent = lang === 'tr' ? 'EN' : 'TR';
        btn.title = lang === 'tr' ? 'Switch to English' : "Türkçe'ye geç";
        btn.setAttribute('aria-label', btn.title);
        btn.addEventListener('click', function () {
            try {
                localStorage.setItem(STORAGE_KEY, lang === 'tr' ? 'en' : 'tr');
            } catch (e) { /* ignore */ }
            location.reload();
        });
    }

    // Keep native dialog text in the selected language where a dictionary entry exists.
    var nativeAlert = window.alert;
    var nativeConfirm = window.confirm;
    window.alert = function (message) {
        var tr = lookup(message);
        return nativeAlert.call(window, tr === null ? message : tr);
    };
    window.confirm = function (message) {
        var tr = lookup(message);
        return nativeConfirm.call(window, tr === null ? message : tr);
    };

    if (lang === 'tr') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () {
                translateDocument();
                startObserver();
            });
        } else {
            translateDocument();
            startObserver();
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupLanguageButton);
    } else {
        setupLanguageButton();
    }
})();
