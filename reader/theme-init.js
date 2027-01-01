/**
 * theme-init.js
 * 立即同步恢復使用者主題設定，杜絕首屏白屏與閃爍 (Anti-FOUC)。
 * 符合 Manifest V3 擴充功能 Content Security Policy (CSP: script-src 'self') 規範。
 */
(function() {
  try {
    var ALLOWED_THEMES = { light: 1, dark: 1, sepia: 1, mint: 1, oled: 1, sakura: 1, ocean: 1, slate: 1 };
    var theme = null;
    var raw = localStorage.getItem('theme');
    if (raw) {
      try { theme = JSON.parse(raw); } catch (e) { theme = raw; }
    }
    if (typeof theme !== 'string' || !ALLOWED_THEMES[theme]) {
      theme = null;
    }
    if (!theme && window.matchMedia) {
      theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'ocean';
    }
    theme = theme || 'ocean';
    var themeClass = 'theme-' + theme;

    if (document.documentElement) {
      document.documentElement.classList.add(themeClass);
    }

    if (document.body) {
      document.body.classList.add(themeClass);
    } else {
      var observer = new MutationObserver(function() {
        if (document.body) {
          document.body.classList.add(themeClass);
          observer.disconnect();
        }
      });
      observer.observe(document.documentElement, { childList: true });

      document.addEventListener('DOMContentLoaded', function() {
        observer.disconnect();
        if (document.body && !document.body.classList.contains(themeClass)) {
          document.body.classList.add(themeClass);
        }
      }, { once: true });
    }
  } catch (e) {}
})();
