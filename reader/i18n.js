// reader/i18n.js
// 強化版國際化輔助模組：精確識別 zh-Hant/iOS 繁體、安全佔位符替換、單遍 DOM 翻譯

let _fallbackMessages = null;
let _fallbackReady = false;

function resolveLocaleFolder() {
  let lang = 'en';
  if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getUILanguage === 'function') {
    lang = chrome.i18n.getUILanguage() || 'en';
  } else if (typeof navigator !== 'undefined' && navigator.language) {
    lang = navigator.language;
  }

  const normalized = lang.toLowerCase().replace(/-/g, '_');
  if (
    normalized.startsWith('zh_hant') ||
    normalized.startsWith('zh_tw') ||
    normalized.startsWith('zh_hk') ||
    normalized.startsWith('zh_mo')
  ) {
    return 'zh_TW';
  }
  if (normalized.startsWith('zh')) {
    return 'zh_CN';
  }
  return 'en';
}

async function loadFallbackMessages() {
  try {
    const localePath = resolveLocaleFolder();

    if (typeof _offlineLocales !== 'undefined') {
      _fallbackMessages = _offlineLocales[localePath] || _offlineLocales['en'] || null;
      _fallbackReady = true;
      return;
    }

    const buildUrl = (loc) => (
      typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL
        ? chrome.runtime.getURL(`_locales/${loc}/messages.json`)
        : `../_locales/${loc}/messages.json`
    );

    const res = await fetch(buildUrl(localePath));
    if (res.ok) {
      _fallbackMessages = await res.json();
    } else if (localePath !== 'en') {
      const enRes = await fetch(buildUrl('en'));
      if (enRes.ok) _fallbackMessages = await enRes.json();
    }
  } catch (e) {
    console.warn('[i18n] Failed to load fallback messages:', e);
    _fallbackMessages = null;
  }
  _fallbackReady = true;
}

function getFallbackMsg(key, substitutions = []) {
  if (!_fallbackMessages || !_fallbackMessages[key]) return '';
  let msg = _fallbackMessages[key].message || '';
  const subs = Array.isArray(substitutions)
    ? substitutions
    : (substitutions !== undefined && substitutions !== null ? [substitutions] : []);

  if (subs.length > 0 && _fallbackMessages[key].placeholders) {
    const placeholders = _fallbackMessages[key].placeholders;
    for (const [name, info] of Object.entries(placeholders)) {
      const idx = parseInt(info.content?.replace('$', ''), 10) - 1;
      if (idx >= 0 && idx < subs.length) {
        const regex = new RegExp('\\$' + name + '\\$', 'gi');
        const replacement = String(subs[idx]);
        // 使用回調函數防止 $& / $1 / $$ 破壞書名與金額文字
        msg = msg.replace(regex, () => replacement);
      }
    }
  }
  return msg;
}

export function getMsg(key, substitutions = []) {
  if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
    const result = chrome.i18n.getMessage(key, substitutions);
    if (result) return result;
  }

  const fallback = getFallbackMsg(key, substitutions);
  if (fallback) return fallback;

  return key;
}

// 單遍掃描 DOM 並跳過無變化寫入，大幅縮短啟動翻譯耗時
export function applyI18n() {
  const nodes = document.querySelectorAll('[data-i18n], [data-i18n-placeholder], [data-i18n-title]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];

    const i18nKey = el.getAttribute('data-i18n');
    if (i18nKey) {
      const message = getMsg(i18nKey);
      if (el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'search')) {
        if (el.placeholder !== message) el.placeholder = message;
      } else {
        if (el.textContent !== message) el.textContent = message;
      }
    }

    const phKey = el.getAttribute('data-i18n-placeholder');
    if (phKey) {
      const message = getMsg(phKey);
      if (el.placeholder !== message) el.placeholder = message;
    }

    const titleKey = el.getAttribute('data-i18n-title');
    if (titleKey) {
      const message = getMsg(titleKey);
      if (el.title !== message) el.title = message;
    }
  }
}

export async function initI18n() {
  await loadFallbackMessages();
  applyI18n();
}
