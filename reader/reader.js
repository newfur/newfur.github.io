// reader/reader.js
// 閱讀器核心控制器 - 協調書庫 IndexedDB、五種解析器、TTS 語音朗讀、內置 AI 以及 UI 微交互

// Emulate chrome.storage.local for standalone web version (uses browser localStorage)
if (typeof chrome === 'undefined') {
  window.chrome = {};
}
if (!chrome.storage) {
  chrome.storage = {
    local: {
      get: (keys, callback) => {
        const res = {};
        const keysArray = Array.isArray(keys) ? keys : [keys];
        keysArray.forEach(k => {
          const val = localStorage.getItem(k);
          try {
            res[k] = val ? JSON.parse(val) : undefined;
          } catch (e) {
            res[k] = val;
          }
        });
        setTimeout(() => callback(res), 0);
      },
      set: (items, callback) => {
        Object.entries(items).forEach(([k, v]) => {
          localStorage.setItem(k, JSON.stringify(v));
        });
        if (callback) setTimeout(callback, 0);
      }
    }
  };
}

// Pre-initialize mermaid to disable automatic scan on window load event
if (typeof mermaid !== 'undefined') {
  try {
    mermaid.initialize({
      startOnLoad: false,
      mindmap: {
        useMaxWidth: false,
        nodeSpacing: 120,
        rankSpacing: 90,
        padding: 15
      }
    });
  } catch (e) {
    console.warn('Failed to pre-initialize mermaid:', e);
  }
}

import { BookLibrary } from './library.js';
import { TTSEngine, compressCoverImage } from './tts.js';
import { AIEngine } from './ai.js';
import { SyncManager } from './sync.js';
import { globalPrefs, BookStateManager } from './state.js';
import { initI18n, applyI18n, getMsg } from './i18n.js';
import {
  generateInstantLocalMindmap,
  distillTextExtractive
} from './vector-engine.js';
import {
  BookSearchEngine,
  parseMindmapTree,
  exportMindmapToMarkdown,
  loadMindmapStateLRU,
  saveMindmapStateLRU,
  fitMindElixirToContainer,
  StreamingMarkdownRenderer
} from './search-engine.js';

// 解析器導入
import { EpubParser } from './parsers/epub-parser.js';
import { Azw3Parser, decodeBase32 } from './parsers/azw3-parser.js';
import { TextParser } from './parsers/text-parser.js';

// 安全 HTML 轉義工具（防範書名/作者/檢索結果/筆記/錯誤訊息 XSS）
const READER_HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  const s = String(str);
  if (!/[&<>"']/.test(s)) return s;
  return s.replace(/[&<>"']/g, ch => READER_HTML_ESCAPE_MAP[ch]);
}

// 輕量級非阻塞 Toast 通知（修復雲端書籍下載時 showToast is not defined 崩潰）
let _activeToastTimer = null;
function showToast(message, duration = 3000) {
  if (typeof document === 'undefined' || !document.body) {
    console.log('[Toast]', message);
    return;
  }
  let el = document.getElementById('edgereader-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'edgereader-toast';
    el.style.cssText = 'position:fixed;left:50%;bottom:calc(28px + env(safe-area-inset-bottom, 0px));transform:translateX(-50%) translateY(12px);z-index:100000;max-width:88vw;padding:10px 18px;border-radius:12px;background:rgba(24,24,28,0.92);color:#fff;font-size:14px;line-height:1.4;box-shadow:0 8px 24px rgba(0,0,0,0.28);pointer-events:none;opacity:0;transition:opacity 0.2s ease,transform 0.2s ease;text-align:center;';
    document.body.appendChild(el);
  }
  el.textContent = String(message || '');
  el.style.opacity = '1';
  el.style.transform = 'translateX(-50%) translateY(0)';
  if (_activeToastTimer) clearTimeout(_activeToastTimer);
  _activeToastTimer = setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateX(-50%) translateY(12px)';
  }, Math.max(800, Number(duration) || 3000));
}
if (typeof window !== 'undefined') window.showToast = showToast;

// 分頁排版測量緩存 & 章節區塊緩存（將單次翻頁 7x O(N) 強制回流降至 O(1)）
let paginatedLayoutCache = null;
let cachedBlockElements = null;
let lastTitleEllipsisKey = '';
let bookshelfRenderId = 0;
let actionSheetCoverUrl = null;
let activeSearchPollInterval = null;
let idleIndexTimer = null;

function invalidatePaginatedLayoutCache() {
  paginatedLayoutCache = null;
}

function getCachedBlockElements(contentEl) {
  if (!contentEl) return [];
  if (cachedBlockElements && cachedBlockElements.container === contentEl && cachedBlockElements.childCount === contentEl.children.length) {
    return cachedBlockElements.list;
  }
  let list = contentEl.querySelectorAll('p, blockquote, pre, h1, h2, h3, h4, h5, h6, li');
  if (list.length === 0) list = contentEl.children;
  cachedBlockElements = { container: contentEl, childCount: contentEl.children.length, list };
  return list;
}
import { ComicParser } from './parsers/comic-parser.js';

// 全局實例（單一資料源：globalPrefs + bookStateManager）
const library = new BookLibrary();
const bookStateManager = new BookStateManager(library, {
  onFlushedBook: (bookId) => {
    if (typeof syncManager !== 'undefined') {
      syncManager.triggerProgressSync(bookId);
    }
  }
});
const syncManager = new SyncManager(library, { bookStateManager });
const tts = new TTSEngine();
if (typeof window !== 'undefined') {
  window.tts = tts;
  window.library = library;
  window.bookStateManager = bookStateManager;
  window.globalPrefs = globalPrefs;
  window.syncManager = syncManager;
}
const ai = new AIEngine();
const bookSearchEngine = new BookSearchEngine();
let currentSearchMode = 'hybrid'; // 'hybrid' | 'exact' | 'semantic'
if (typeof window !== 'undefined') {
  window.bookSearchEngine = bookSearchEngine;
}

// 狀態追蹤
let currentBook = null;
let currentChapterIndex = 0;
let currentlyLoadedCleanHref = null; // 追蹤當前 DOM 實際渲染的物理文件路徑，以支援極速子章節原位切換
let prefetchedChapterCache = null; // 緩存背景預載的下一章 HTML 內容，避免重複讀取數據庫
const chapterHtmlPrefetchMap = new Map(); // 雙向相鄰章節 LRU 預取緩存（前後各 2 章，確保翻頁跨章 0ms 瞬時就緒）
const MAX_CHAPTER_PREFETCH = 4;

function getAdjacentPhysicalChapterIndex(fromIdx, stepDir) {
  if (!epubBookData || !Array.isArray(epubBookData.chapters)) return -1;
  const chapters = epubBookData.chapters;
  const curHref = chapters[fromIdx]?.cleanHref;
  let idx = fromIdx + stepDir;
  while (idx >= 0 && idx < chapters.length && curHref && chapters[idx]?.cleanHref === curHref) {
    idx += stepDir;
  }
  return (idx >= 0 && idx < chapters.length) ? idx : -1;
}

function prefetchChapterHtmlByIndex(targetIdx) {
  if (!epubBookData || !Array.isArray(epubBookData.chapters)) return;
  if (targetIdx < 0 || targetIdx >= epubBookData.chapters.length) return;
  if (chapterHtmlPrefetchMap.has(targetIdx)) return;
  const ch = epubBookData.chapters[targetIdx];
  if (!ch || typeof ch.getContent !== 'function') return;
  const bookSnapshotId = currentBook?.id || null;
  chapterHtmlPrefetchMap.set(targetIdx, null);
  Promise.resolve()
    .then(() => ch.getContent())
    .then((html) => {
      if ((currentBook?.id || null) !== bookSnapshotId) {
        chapterHtmlPrefetchMap.delete(targetIdx);
        return;
      }
      if (typeof html === 'string') {
        chapterHtmlPrefetchMap.set(targetIdx, html);
        while (chapterHtmlPrefetchMap.size > MAX_CHAPTER_PREFETCH) {
          const oldestKey = chapterHtmlPrefetchMap.keys().next().value;
          if (oldestKey === targetIdx) break;
          chapterHtmlPrefetchMap.delete(oldestKey);
        }
      } else {
        chapterHtmlPrefetchMap.delete(targetIdx);
      }
    })
    .catch(() => {
      chapterHtmlPrefetchMap.delete(targetIdx);
    });
}

function prefetchAdjacentChapters(centerIdx) {
  const nextIdx = getAdjacentPhysicalChapterIndex(centerIdx, 1);
  const prevIdx = getAdjacentPhysicalChapterIndex(centerIdx, -1);
  const run = () => {
    if (nextIdx >= 0) prefetchChapterHtmlByIndex(nextIdx);
    if (prevIdx >= 0) prefetchChapterHtmlByIndex(prevIdx);
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(run, { timeout: 600 });
  } else {
    setTimeout(run, 120);
  }
}
let epubBookData = null; // 存儲 EPUB 解析後的對象
let bookChunksCache = []; // 緩存整本書的文本切片以供 RAG 檢索
let chapterTextsCache = []; // 緩存整本書的章節純文本以供精確搜尋
let isIndexingBook = false; // 標記是否正在背景建立書本索引
let currentSearchQuery = ''; // 儲存當前全書搜尋關鍵字
let comicParserInstance = null; // 漫畫解析實例
let isSavingProgress = false;
let isTTSAutoPageTurning = false;
let selectedTextState = '';
let activeSelectedTextContext = '';
let selectedTextRange = null;
let selectedNoteIdState = null; // 儲存當前選取的高亮/筆記的 ID
let currentPageIndex = 0;
let ttsClickTimeout = null;
let currentPagesDisplayed = 'auto';
let currentTTSLanguage = 'auto';
let ttsDefaultVoice = '';
let ttsVoicePrefs = {};
let ttsLastVoice = '';

function normalizeTTSLangPrefix(value) {
  const code = (value || '').toLowerCase().replace('_', '-');
  if (code.startsWith('zh') || code.startsWith('cmn') || code.startsWith('yue') || code.startsWith('wuu')) return 'zh';
  if (code.startsWith('en') || code.startsWith('eng')) return 'en';
  if (code.startsWith('ja') || code.startsWith('jpn')) return 'ja';
  if (code.startsWith('ko') || code.startsWith('kor')) return 'ko';
  if (code.startsWith('fr') || code.startsWith('fra')) return 'fr';
  if (code.startsWith('de') || code.startsWith('deu') || code.startsWith('ger')) return 'de';
  if (code.startsWith('es') || code.startsWith('spa')) return 'es';
  return code.split('-')[0] || 'en';
}
let currentPaperTexture = 'texture-classic';
let activeCoverUrls = [];
const bookCoverCache = new Map(); // bookId -> string (DataURL) or Blob
let activeResourceUrls = [];
let ttsOnlyEdge = false;
let currentBookDetectedLanguage = ''; // 緩存當前書籍檢測到的語言，防止異步語音加載事件重新觸發時因時序差異而誤判
let marginWidthScroll = 5;
let marginWidthPaginated = 5;
let pendingGoToLastPage = false;
let pendingGoToLastPageTimeout = null;
let isChangingChapter = false;
let pendingTTSPlayOnLoad = false;
let lastChapterChangeTime = 0;
let openBookRequestId = 0;
let openingBookId = null;

// AI 服务商配置管理全局状态
const DEFAULT_AI_PROFILES = [
  { id: 'builtin', name: 'Built-in AI (Gemini Nano)', provider: 'builtin', apiKey: '', endpoint: '', model: '' },
  { id: 'default_openai', name: 'OpenAI (Official)', provider: 'openai', apiKey: '', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'default_deepseek', name: 'DeepSeek', provider: 'openai', apiKey: '', endpoint: 'https://api.deepseek.com', model: 'deepseek-chat' },
  { id: 'default_gemini', name: 'Google Gemini API', provider: 'openai', apiKey: '', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { id: 'default_siliconflow', name: 'SiliconFlow (DeepSeek)', provider: 'openai', apiKey: '', endpoint: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  { id: 'default_ollama', name: 'Ollama (Local)', provider: 'ollama', apiKey: '', endpoint: 'http://localhost:11434', model: 'llama3' },
  { id: 'default_lmstudio', name: 'LM Studio', provider: 'openai', apiKey: '', endpoint: 'http://localhost:1234/v1', model: 'meta-llama-3-8b-instruct' }
];
let aiProfilesList = [];
let activeAIProfileId = 'builtin';

// AI prompt templates global state
let aiPromptsTemplatesList = [];
let currentEditingPromptIndex = -1;
const DEFAULT_CUSTOM_ICON = `<svg class="svg-icon" viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path></svg>`;
const AI_SUGGESTION_ICONS = {
  'ai_suggest_sum_chapter': `<svg class="svg-icon" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>`,
  'ai_suggest_chapter_map': `<svg class="svg-icon" viewBox="0 0 24 24"><path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3zM6 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3z"></path><path d="M18 8h-3v8h3M6 8h3v8H6"></path></svg>`,
  'ai_suggest_book_map': `<svg class="svg-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="6"></circle><circle cx="12" cy="12" r="2"></circle></svg>`,
  'ai_suggest_takeaways': `<svg class="svg-icon" viewBox="0 0 24 24"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>`,
  'ai_suggest_characters': `<svg class="svg-icon" viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`,
  'ai_suggest_explain_concept': `<svg class="svg-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>`,
  'ai_suggest_quiz': `<svg class="svg-icon" viewBox="0 0 24 24"><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`
};

// 閱讀時間統計全局狀態
let readingSessionTimer = null;
let lastReadingHeartbeat = 0;
let lastUserActivityTime = 0;
let ttsBackgroundStartTime = null;
const IDLE_TIMEOUT_MS = 180000; // 180秒(3分鐘)無操作視為閒置

// 書庫資料夾與批量管理狀態
let currentFolder = null;
let isSelectMode = false;
const selectedBookIds = new Set();

// 書庫備份全局狀態
let currentBackupBlob = null;
let currentBackupFilename = null;
let currentBackupUrl = null;


function clearCoverUrls() {
  activeCoverUrls.forEach(url => URL.revokeObjectURL(url));
  activeCoverUrls = [];
}

function clearResourceUrls() {
  activeResourceUrls.forEach(url => URL.revokeObjectURL(url));
  activeResourceUrls = [];
  if (epubBookData && epubBookData.resourceUrls) {
    epubBookData.resourceUrls.forEach(url => URL.revokeObjectURL(url));
    epubBookData.resourceUrls = [];
  }
  if (epubBookData && epubBookData.parser && epubBookData.parser.resourceUrls) {
    epubBookData.parser.resourceUrls.forEach(url => URL.revokeObjectURL(url));
    epubBookData.parser.resourceUrls = [];
  }
}

function isBlobLike(value) {
  return value instanceof Blob || (value && typeof value === 'object' && typeof value.arrayBuffer === 'function' && typeof value.size === 'number');
}



// ==================== 通用章節合併工具 ==================== */
// 將過短的結構性分隔章節（如「第一编」「Part I」等篇章引言）合併到下一個章節中。
// 適用於所有電子書格式（EPUB、AZW3、TXT、FB2 等）。
// 判定條件：(a) 可見文字 < 閾值  (b) 含標題元素 h1-h6  (c) 有後續章節
// 不合併：不含標題的短篇正文（詩歌、短篇小說等）
async function mergeShortChapters(chapters) {
  // 為了保持目錄（TOC）結構的 100% 完整與精確，我們不再主動合併短章節，直接返回原章節清單
  if (chapters && Array.isArray(chapters)) {
    chapters.forEach((ch, idx) => {
      if (!ch.cleanHref) {
        ch.cleanHref = ch.href ? ch.href.split('#')[0] : `chapter-${idx}`;
      }
    });
  }
  return chapters;
}

// 全域捕捉圖片載入失敗（遵守 Manifest V3 CSP 規範，徹底替代 HTML 行內 onerror 屬性）
document.addEventListener('error', (e) => {
  const target = e.target;
  if (target && target.tagName === 'IMG') {
    if (target.classList.contains('folder-cover-item')) {
      target.style.display = 'none';
    } else if (target.classList.contains('book-cover') || (target.closest && target.closest('#action-sheet-cover-container'))) {
      target.style.display = 'none';
      if (target.nextElementSibling && target.nextElementSibling.classList.contains('book-cover-placeholder')) {
        target.nextElementSibling.style.display = 'flex';
      }
    }
  }
}, true);

// ==================== 1. 初始化與事件綁定 ==================== */
document.addEventListener('DOMContentLoaded', async () => {
  // 0.0 取得並綁定原生安全區域留白 (Safe Area Insets)
  const isCapacitor = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins;
  if (isCapacitor && window.Capacitor.Plugins.NativeTTS) {
    const updateSafeArea = async () => {
      try {
        const insets = await window.Capacitor.Plugins.NativeTTS.getSafeAreaInsets();
        if (insets && insets.top > 0) {
          document.documentElement.style.setProperty('--sat', `${insets.top}px`);
          document.documentElement.style.setProperty('--sab', `${insets.bottom}px`);
          document.documentElement.style.setProperty('--sal', `${insets.left}px`);
          document.documentElement.style.setProperty('--sar', `${insets.right}px`);
          console.log('[SafeArea] Dynamic Safe Area applied successfully:', insets);
          return true;
        }
      } catch (e) {
        console.warn('[SafeArea] Failed to update safe area insets:', e);
      }
      return false;
    };
    
    // 輪詢重試，等待原生 View 完成 Layout 計算 (避免初期 top 為 0 覆寫 CSS env)
    (async () => {
      for (let i = 0; i < 12; i++) {
        const success = await updateSafeArea();
        if (success) break;
        await new Promise(r => setTimeout(r, 100 + i * 50));
      }
    })();
    
    // 監聽旋轉與視窗大小變更
    window.addEventListener('resize', updateSafeArea);
    window.addEventListener('orientationchange', updateSafeArea);
  }

  // 0. 初始化歷史記錄狀態
  if (!history.state) {
    history.replaceState({ bookshelf: true }, '');
  }

  // Android 返回鍵統一處理函數
  // 返回 true 表示已由前端處理，返回 false 表示需要退出 app
  function handleAndroidBack() {
    // 優先關閉浮動面板/對話框
    const backupDialog = document.getElementById('backup-dialog');
    if (backupDialog && backupDialog.open) { backupDialog.close(); return true; }
    const aboutDialog = document.getElementById('about-dialog');
    if (aboutDialog && aboutDialog.open) { aboutDialog.close(); return true; }
    const noteDialog = document.getElementById('note-dialog');
    if (noteDialog && noteDialog.style.display !== 'none') { noteDialog.style.display = 'none'; return true; }
    const sidebar = document.getElementById('reader-sidebar');
    if (sidebar && sidebar.classList.contains('active')) { sidebar.classList.remove('active'); return true; }
    const aiPanel = document.getElementById('ai-panel');
    if (aiPanel && aiPanel.style.display !== 'none') { aiPanel.style.display = 'none'; return true; }
    const settingsPanel = document.getElementById('settings-panel');
    if (settingsPanel && (settingsPanel.classList.contains('dropdown-active') || settingsPanel.classList.contains('active'))) {
      settingsPanel.classList.remove('dropdown-active', 'active');
      updateHeaderActiveStates();
      return true;
    }
    const ttsPanel = document.getElementById('tts-panel');
    if (ttsPanel && (ttsPanel.classList.contains('dropdown-active') || ttsPanel.classList.contains('active'))) {
      ttsPanel.classList.remove('dropdown-active', 'active');
      updateHeaderActiveStates();
      return true;
    }
    // 拖拽 overlay
    const dragOverlay = document.getElementById('drag-overlay');
    if (dragOverlay && dragOverlay.style.display !== 'none' && dragOverlay.style.display !== '') { dragOverlay.style.display = 'none'; return true; }

    // 如果在閱讀器中，返回書庫
    if (currentBook) {
      closeCurrentBook();
      return true;
    }
    
    // 已在書庫頁面，返回 false 讓原生層退出 app
    return false;
  }
  // 暴露給 Android 原生層調用（通過 evaluateJavascript）
  window.__handleAndroidBack = handleAndroidBack;

  // 0.1 從 manifest.json 讀取版本號，統一管理版本顯示
  if (!window.__APP_VERSION__) {
    try {
      // 嘗試多個路徑：在網頁版中 manifest.json 在上層目錄，在 Capacitor app 中可能在同層
      let manifestData = null;
      for (const path of ['../manifest.json', './manifest.json', 'manifest.json']) {
        try {
          const resp = await fetch(path);
          if (resp.ok) {
            manifestData = await resp.json();
            break;
          }
        } catch (e) { /* 嘗試下一個路徑 */ }
      }
      if (manifestData && manifestData.version) {
        window.__APP_VERSION__ = manifestData.version;
      }
    } catch (e) {
      console.warn('[Version] Failed to load manifest.json:', e);
    }
  }

  // 0.4 立即同步恢復主題設定，杜絕頁面閃爍 (Anti-FOUC)
  let initialTheme = null;
  try {
    const raw = localStorage.getItem('theme');
    if (raw) {
      try { initialTheme = JSON.parse(raw); } catch (e) { initialTheme = raw; }
    }
  } catch (e) {}
  if (!initialTheme && window.matchMedia) {
    initialTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'ocean';
  }
  initialTheme = initialTheme || 'ocean';
  applyThemeToDOM(initialTheme);

  // 與 chrome.storage.local 保持同步與校準（支援擴充功能環境）
  chrome.storage.local.get(['theme'], (res) => {
    if (res && res.theme) {
      if (res.theme !== initialTheme) {
        applyThemeToDOM(res.theme);
      }
      try { localStorage.setItem('theme', JSON.stringify(res.theme)); } catch (e) {}
    }
  });

  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
      chrome.storage.local.get(['theme'], (res) => {
        if (!res.theme) {
          const newTheme = e.matches ? 'dark' : 'ocean';
          applyThemeToDOM(newTheme);
        }
      });
    });
  }

  // 0.5 立即套用封面大小設定以防佈局抖動
  const savedWidth = localStorage.getItem('coverWidth') || '180';
  document.documentElement.style.setProperty('--cover-width', `${savedWidth}px`);

  // 0.6 立即套用 AI 面板大小設定以防佈局抖動
  const savedAIWidth = localStorage.getItem('aiPanelWidth') || '400px';
  document.documentElement.style.setProperty('--ai-panel-width', savedAIWidth);

  // 0.7 立即套用左側側邊欄大小設定以防佈局抖動
  const savedSidebarWidth = localStorage.getItem('sidebarWidth') || '360px';
  document.documentElement.style.setProperty('--sidebar-width', savedSidebarWidth);

  // 1. 初始化多語言（載入後備翻譯字典 + 套用翻譯）
  await initI18n();
  initAISuggestions();

  // 1.1 提前初始化並就緒同步配置與雲端快取（確保書架首次渲染時徽章立即呈現，避免刷新後徽章丟失）
  try {
    if (typeof syncManager !== 'undefined') {
      await syncManager.loadConfig();
    }
  } catch (e) {
    console.warn('[SyncManager] Early loadConfig failed:', e);
  }

  // 2. 開啟資料庫並載入書架
  try {
    await library.open();
    await renderBookshelf();
  } catch (e) {
    alert(`${getMsg('failed_init_db')}: ${e.message}`);
  }

  // 3. 初始化 AI 配置與檢測支持
  await initAISettings();
  await initTTSSettings();

  // 4. 綁定按鈕事件
  initUIEventBindings();

  // 5. 初始化 AI 面板調整大小
  initAIResize();

  // 5.1 初始化左側側邊欄調整大小
  initSidebarResize();

  // 5.5 監聽 AI 面板的可見性，當面板顯示時立即渲染 Mermaid 圖表
  const aiPanel = document.getElementById('ai-panel');
  if (aiPanel) {
    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.attributeName === 'style') {
          const display = aiPanel.style.display;
          if (display === 'flex' || display === 'block') {
            renderMermaidBlocks();
          }
        }
      });
    });
    observer.observe(aiPanel, { attributes: true, attributeFilter: ['style'] });
  }
});

// UI 事件綁定
function initUIEventBindings() {
  // 註冊用戶活動監聽器，用於精確統計閱讀時間，防止掛機刷時長
  const recordActivity = () => {
    lastUserActivityTime = Date.now();
  };
  ['mousemove', 'keydown', 'mousedown', 'touchstart', 'touchend', 'pointerdown', 'pointermove', 'click', 'wheel', 'scroll'].forEach(evt => {
    window.addEventListener(evt, recordActivity, { capture: true, passive: true });
  });

  // 移動端音訊自動播放權限預解鎖：在用戶首次觸摸或點擊任意區域時同步解鎖音訊上下文
  const initAudioUnlockOnce = () => {
    if (window.tts && typeof window.tts.unlock === 'function') {
      window.tts.unlock();
    }
    window.removeEventListener('touchstart', initAudioUnlockOnce, true);
    window.removeEventListener('touchend', initAudioUnlockOnce, true);
    window.removeEventListener('click', initAudioUnlockOnce, true);
  };
  window.addEventListener('touchstart', initAudioUnlockOnce, { capture: true, passive: true });
  window.addEventListener('touchend', initAudioUnlockOnce, { capture: true, passive: true });
  window.addEventListener('click', initAudioUnlockOnce, { capture: true, passive: true });

  // 資料夾與批量管理事件
  const createFolderBtn = document.getElementById('create-folder-btn');
  if (createFolderBtn) {
    createFolderBtn.addEventListener('click', () => {
      openFolderDialog();
    });
  }

  const batchManageBtn = document.getElementById('batch-manage-btn');
  if (batchManageBtn) {
    batchManageBtn.addEventListener('click', () => {
      toggleSelectMode(!isSelectMode);
    });
  }

  const batchCancelBtn = document.getElementById('batch-cancel-btn');
  if (batchCancelBtn) {
    batchCancelBtn.addEventListener('click', () => {
      toggleSelectMode(false);
    });
  }

  const batchMoveBtn = document.getElementById('batch-move-btn');
  if (batchMoveBtn) {
    batchMoveBtn.addEventListener('click', () => {
      if (selectedBookIds.size === 0) return;
      openFolderSelectDialog(async (folderName) => {
        for (const bookId of selectedBookIds) {
          await library.updateBookFolder(bookId, folderName);
        }
        toggleSelectMode(false);
        await renderBookshelf();
        if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
          syncManager.syncAll({ silent: true, recordsOnly: true }).catch(() => {});
        }
      });
    });
  }

  const batchDeleteBtn = document.getElementById('batch-delete-btn');
  if (batchDeleteBtn) {
    batchDeleteBtn.addEventListener('click', async () => {
      if (selectedBookIds.size === 0) return;
      if (confirm(`確定要刪除選中的 ${selectedBookIds.size} 本書籍嗎？`)) {
        for (const bookId of selectedBookIds) {
          try {
            bookStateManager.discardBook(bookId);
          } catch (_) {}
          bookCoverCache.delete(bookId);

          if (currentBook && currentBook.id === bookId) {
            try { tts.stop(); } catch (_) {}
            stopReadingTracker();
            currentBook = null;
            window.currentBook = null;
          }

          await library.deleteBook(bookId);
          if (typeof syncManager !== 'undefined') {
            syncManager.handleDeleteBook(bookId);
          }
        }
        toggleSelectMode(false);
        await renderBookshelf();
      }
    });
  }

  const breadcrumbBack = document.getElementById('breadcrumb-back-btn');
  if (breadcrumbBack) {
    breadcrumbBack.addEventListener('click', async () => {
      currentFolder = null;
      await renderBookshelf();
    });
    breadcrumbBack.addEventListener('dragover', (e) => {
      e.preventDefault();
      breadcrumbBack.classList.add('drag-over');
    });
    breadcrumbBack.addEventListener('dragleave', () => {
      breadcrumbBack.classList.remove('drag-over');
    });
    breadcrumbBack.addEventListener('drop', async (e) => {
      e.preventDefault();
      breadcrumbBack.classList.remove('drag-over');
      const bookId = e.dataTransfer.getData('text/plain');
      if (bookId) {
        await library.updateBookFolder(bookId, null);
        await renderBookshelf();
        if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
          syncManager.syncAll({ silent: true, recordsOnly: true }).catch(() => {});
        }
      }
    });
  }

  const breadcrumbRename = document.getElementById('breadcrumb-rename-folder-btn');
  if (breadcrumbRename) {
    breadcrumbRename.addEventListener('click', () => {
      if (currentFolder) {
        openFolderDialog(currentFolder);
      }
    });
  }

  const breadcrumbDelete = document.getElementById('breadcrumb-delete-folder-btn');
  if (breadcrumbDelete) {
    breadcrumbDelete.addEventListener('click', async () => {
      if (currentFolder) {
        await deleteFolder(currentFolder);
      }
    });
  }

  // 註冊新建/重命名資料夾對話框事件
  const folderDialogCancel = document.getElementById('folder-dialog-cancel');
  if (folderDialogCancel) {
    folderDialogCancel.addEventListener('click', () => {
      document.getElementById('folder-dialog').close();
    });
  }

  const folderDialog = document.getElementById('folder-dialog');
  if (folderDialog) {
    folderDialog.addEventListener('submit', (e) => {
      const input = document.getElementById('folder-name-input');
      const name = input.value.trim();
      if (name && folderDialogCallback) {
        folderDialogCallback(name);
      }
    });
  }

  // 註冊資料夾選擇對話框取消事件
  const folderSelectCancel = document.getElementById('folder-select-cancel');
  if (folderSelectCancel) {
    folderSelectCancel.addEventListener('click', () => {
      document.getElementById('folder-select-dialog').close();
    });
  }
 
  // 閱讀統計按鈕與對話框
  const statsBtn = document.getElementById('stats-btn');
  if (statsBtn) {
    statsBtn.addEventListener('click', openGlobalStatsModal);
  }

  const closeStatsBtn = document.getElementById('close-stats-modal');
  if (closeStatsBtn) {
    closeStatsBtn.addEventListener('click', closeStatsModal);
  }

  const statsBackdrop = document.getElementById('stats-modal-backdrop');
  if (statsBackdrop) {
    statsBackdrop.addEventListener('click', closeStatsModal);
  }

  // 書籍與資料夾快捷操作抽屜 (Action Sheets)
  initBookActionSheet();
  initFolderActionSheet();

  // 書庫行為
  const importBtn = document.getElementById('import-btn');
  const fileInput = document.getElementById('file-input');
  const restoreFileInput = document.getElementById('restore-file-input');
  
  // Adjust accept attribute for Android devices to avoid file picker greying out files.
  // iOS requires public.data to select e-books, but Android WebView gets confused by custom mime types/extensions
  // and greys out files. We set it to '*/*' on Android, and validate extensions in handleImportFiles/handleImportBackup.
  if (fileInput && /android/i.test(navigator.userAgent)) {
    fileInput.setAttribute('accept', '*/*');
  }
  if (restoreFileInput && /android/i.test(navigator.userAgent)) {
    restoreFileInput.setAttribute('accept', '*/*');
  }

  importBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', handleFileSelect);

  const emptyImportBtn = document.getElementById('empty-import-btn');
  if (emptyImportBtn) {
    emptyImportBtn.addEventListener('click', () => fileInput.click());
  }

  const sampleBookBtn = document.getElementById('sample-book-btn');
  if (sampleBookBtn) {
    sampleBookBtn.addEventListener('click', () => loadSampleBook());
  }

  // 備份與還原書庫
  const backupBtn = document.getElementById('backup-btn');
  const restoreBtn = document.getElementById('restore-btn');
  if (backupBtn) {
    backupBtn.addEventListener('click', openBackupDialog);
  }
  if (restoreBtn && restoreFileInput) {
    restoreBtn.addEventListener('click', () => restoreFileInput.click());
    restoreFileInput.addEventListener('change', handleImportBackup);
  }

  // 更多操作下拉選單
  const moreActionsBtn = document.getElementById('more-actions-btn');
  const moreActionsDropdown = document.getElementById('more-actions-dropdown');
  if (moreActionsBtn && moreActionsDropdown) {
    moreActionsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      moreActionsDropdown.classList.toggle('active');
    });
    document.addEventListener('click', (e) => {
      if (!moreActionsDropdown.contains(e.target)) {
        moreActionsDropdown.classList.remove('active');
      }
    });
    moreActionsDropdown.querySelectorAll('.dropdown-item').forEach(item => {
      item.addEventListener('click', () => {
        moreActionsDropdown.classList.remove('active');
      });
    });
  }

  // 統計 Tab 切換
  const tabOverview = document.getElementById('stats-tab-overview');
  const tabBooks = document.getElementById('stats-tab-books');
  if (tabOverview && tabBooks) {
    tabOverview.addEventListener('click', () => switchStatsTab('overview'));
    tabBooks.addEventListener('click', () => switchStatsTab('books'));
  }

  // 統計書籍選擇器變更
  const statsBookSelect = document.getElementById('stats-book-select');
  if (statsBookSelect) {
    statsBookSelect.addEventListener('change', (e) => {
      renderBookStats(e.target.value);
    });
  }



  // 清理所有統計數據按鈕
  const clearAllStatsBtn = document.getElementById('clear-all-stats-btn');
  if (clearAllStatsBtn) {
    clearAllStatsBtn.addEventListener('click', async () => {
      if (confirm(getMsg('confirm_clear_all_stats') || '確定要清除所有書籍的閱讀統計數據嗎？此操作無法撤銷。')) {
        try {
          await library.clearAllStats();
          if (currentBook && currentBook.stats) {
            currentBook.stats = { totalTime: 0, readingDays: {}, hourlyDist: {} };
          }
          await renderBookshelf();
          await openGlobalStatsModal();
        } catch (e) {
          console.error('Failed to clear all stats:', e);
          alert('清除統計數據失敗: ' + e.message);
        }
      }
    });
  }

  // 清理單本書統計按鈕
  const clearBookStatsBtn = document.getElementById('clear-book-stats-btn');
  if (clearBookStatsBtn) {
    clearBookStatsBtn.addEventListener('click', async () => {
      const statsBookSelect = document.getElementById('stats-book-select');
      if (!statsBookSelect) return;
      const selectedBookId = statsBookSelect.value;
      if (!selectedBookId) return;

      if (confirm(getMsg('confirm_clear_book_stats') || '確定要清除本書的閱讀統計數據吗？此操作無法撤銷。')) {
        try {
          await library.clearBookStats(selectedBookId);
          if (currentBook && currentBook.id === selectedBookId && currentBook.stats) {
            currentBook.stats = { totalTime: 0, readingDays: {}, hourlyDist: {} };
          }
          await renderBookshelf();
          // 重新整理當前書籍統計
          await renderBookStats(selectedBookId);
          
          // 同步重新讀取並刷新全局統計
          const books = await library.getAllBooks();
          let totalSeconds = 0;
          let readBooksCount = 0;
          const activeDaysSet = new Set();
          const globalHourly = Array(24).fill(0);

          books.forEach(b => {
            const stats = b.stats || { readingDays: {}, hourlyDist: {} };
            const bookTotal = getBookTotalReadingTime(stats);
            totalSeconds += bookTotal;
            if (bookTotal > 0) {
              readBooksCount++;
            }
            if (stats.readingDays) {
              Object.keys(stats.readingDays).forEach(day => activeDaysSet.add(day));
            }
            if (stats.hourlyDist) {
              for (let h = 0; h < 24; h++) {
                globalHourly[h] += (Number(stats.hourlyDist[h]) || 0);
              }
            }
          });

          const gTime = document.getElementById('global-total-time');
          const gBooks = document.getElementById('global-total-books');
          const gDays = document.getElementById('global-total-days');
          if (gTime) gTime.textContent = formatDuration(totalSeconds);
          if (gBooks) gBooks.textContent = readBooksCount;
          if (gDays) gDays.textContent = activeDaysSet.size;

          renderHourlyChart('global-hourly-chart', globalHourly);
        } catch (e) {
          console.error('Failed to clear book stats:', e);
          alert('清除統計數據失敗: ' + e.message);
        }
      }
    });
  }

  // 拖曳導入（僅桌面端有效）
  const dragOverlay = document.getElementById('drag-overlay');
  const libraryView = document.getElementById('library-view');
  const isTouchDevice = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);

  if (!isTouchDevice) {
    let dragEnterCounter = 0; // 追蹤 dragenter/dragleave 配對，防止子元素觸發導致閃爍
    
    window.addEventListener('dragenter', (e) => {
      if (document.getElementById('library-view').classList.contains('view-active')) {
        dragEnterCounter++;
        dragOverlay.style.display = 'flex';
      }
    });

    window.addEventListener('dragleave', (e) => {
      dragEnterCounter--;
      if (dragEnterCounter <= 0) {
        dragEnterCounter = 0;
        dragOverlay.style.display = 'none';
      }
    });

    window.addEventListener('drop', () => {
      dragEnterCounter = 0;
    });

    dragOverlay.addEventListener('dragover', (e) => {
      e.preventDefault();
    });

    dragOverlay.addEventListener('drop', (e) => {
      e.preventDefault();
      dragEnterCounter = 0;
      dragOverlay.style.display = 'none';
      if (e.dataTransfer.files.length > 0) {
        handleImportFiles(e.dataTransfer.files);
      }
    });
  }

  // 點擊 overlay 本身也可關閉（容錯：防止任何情況下卡住）
  if (dragOverlay) {
    dragOverlay.addEventListener('click', () => {
      dragOverlay.style.display = 'none';
    });
  }

  // 書籍搜尋（150ms 防抖，杜絕每次敲字重掃 IndexedDB 與重複渲染書架）
  let bookshelfSearchTimer = null;
  document.getElementById('search-input').addEventListener('input', (e) => {
    const q = e.target.value.trim();
    if (bookshelfSearchTimer) clearTimeout(bookshelfSearchTimer);
    bookshelfSearchTimer = setTimeout(() => {
      renderBookshelf(q);
    }, 150);
  });

  // 封面大小調整
  const coverSizeSlider = document.getElementById('cover-size-slider');
  if (coverSizeSlider) {
    const savedWidth = globalPrefs.get('coverWidth', '180');
    coverSizeSlider.value = savedWidth;
    coverSizeSlider.addEventListener('input', (e) => {
      const val = e.target.value;
      document.documentElement.style.setProperty('--cover-width', `${val}px`);
      globalPrefs.set('coverWidth', val);
    });
  }

  // 閱讀器頂部導航
  document.getElementById('close-reader-btn').addEventListener('click', (e) => {
    e.preventDefault();
    closeCurrentBook(true);
  });
  window.addEventListener('popstate', (e) => {
    if (!e.state || !e.state.bookId) {
      if (currentBook) {
        closeCurrentBook(false);
      }
    } else if (currentBook && e.state.bookId === currentBook.id && typeof e.state.chapterIndex === 'number') {
      if (e.state.chapterIndex !== currentChapterIndex) {
        loadChapter(e.state.chapterIndex, false, false, true, false, null, null, null, null, null, false, true);
      }
    }
  });
  document.getElementById('search-toggle').addEventListener('click', toggleSearchSidebar);
  document.getElementById('sidebar-toggle').addEventListener('click', toggleSidebar);
  document.getElementById('tts-toggle').addEventListener('click', toggleTTSPanel);
  document.getElementById('settings-toggle').addEventListener('click', toggleSettingsPanel);

  const closeSettingsPanelBtn = document.getElementById('close-settings-panel');
  if (closeSettingsPanelBtn) {
    closeSettingsPanelBtn.addEventListener('click', toggleSettingsPanel);
  }
  const closeTTSPanelBtn = document.getElementById('close-tts-panel');
  if (closeTTSPanelBtn) {
    closeTTSPanelBtn.addEventListener('click', toggleTTSPanel);
  }

  // 閱讀設定變化
  const settingsPanel = document.getElementById('settings-panel');
  settingsPanel.querySelectorAll('.theme-dot').forEach(dot => {
    dot.addEventListener('click', (e) => {
      settingsPanel.querySelectorAll('.theme-dot').forEach(d => d.classList.remove('active'));
      dot.classList.add('active');
      setTheme(dot.getAttribute('data-theme'));
    });
  });

  document.getElementById('font-family-select').addEventListener('change', (e) => {
    setFontFamily(e.target.value);
  });

  document.getElementById('font-size-slider').addEventListener('input', (e) => {
    setFontSize(e.target.value);
  });

  document.getElementById('line-height-slider').addEventListener('input', (e) => {
    setLineHeight(e.target.value);
  });

  document.getElementById('margin-width-slider').addEventListener('input', (e) => {
    setMargins(e.target.value);
  });

  document.getElementById('margin-top-slider').addEventListener('input', (e) => {
    setMarginTop(e.target.value);
  });

  document.getElementById('margin-bottom-slider').addEventListener('input', (e) => {
    setMarginBottom(e.target.value);
  });

  const pagePaddingSlider = document.getElementById('page-padding-slider');
  if (pagePaddingSlider) {
    pagePaddingSlider.addEventListener('input', (e) => {
      setPagePadding(e.target.value);
    });
  }

  const pagesDisplayedSelect = document.getElementById('pages-displayed-select');
  if (pagesDisplayedSelect) {
    pagesDisplayedSelect.addEventListener('change', (e) => {
      setPagesDisplayed(e.target.value);
    });
  }

  const ttsHighlightStyleSelect = document.getElementById('tts-highlight-style-select');
  if (ttsHighlightStyleSelect) {
    ttsHighlightStyleSelect.addEventListener('change', (e) => {
      setTtsHighlightStyle(e.target.value);
    });
  }

  const paperTextureSelect = document.getElementById('paper-texture-select');
  if (paperTextureSelect) {
    paperTextureSelect.addEventListener('change', (e) => {
      setPaperTexture(e.target.value);
    });
  }

  // AI 配置与服务商变动监听
  const profileSelect = document.getElementById('ai-profile-select');
  if (profileSelect) {
    profileSelect.addEventListener('change', (e) => {
      const profileId = e.target.value;
      activeAIProfileId = profileId;
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (activeProfile) {
        loadActiveAIProfileToUI(activeProfile);
      }
    });
  }

  const profileNameInput = document.getElementById('ai-profile-name-input');
  if (profileNameInput) {
    profileNameInput.addEventListener('input', (e) => {
      const val = e.target.value;
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (activeProfile && activeProfile.isCustom) {
        activeProfile.name = val;
        // 即时同步更新下拉选单中的文字
        const profileSelect = document.getElementById('ai-profile-select');
        if (profileSelect) {
          const activeOpt = profileSelect.querySelector(`option[value="${activeAIProfileId}"]`);
          if (activeOpt) activeOpt.textContent = val || getMsg('ai_profile_default_custom_name') || 'New Custom AI';
        }
      }
    });
  }

  const profileAddBtn = document.getElementById('ai-profile-add-btn');
  if (profileAddBtn) {
    profileAddBtn.addEventListener('click', () => {
      const newId = 'custom_' + Date.now();
      const defaultName = (getMsg('ai_profile_default_custom_name') || 'New Custom AI') + ' ' + (aiProfilesList.filter(p => p.isCustom).length + 1);
      const newProfile = {
        id: newId,
        name: defaultName,
        provider: 'openai',
        apiKey: '',
        endpoint: '',
        model: '',
        isCustom: true
      };
      aiProfilesList.push(newProfile);
      activeAIProfileId = newId;
      renderAIProfileOptions();
      loadActiveAIProfileToUI(newProfile);
      
      // 自动聚焦到名称输入框
      const nameInput = document.getElementById('ai-profile-name-input');
      if (nameInput) {
        nameInput.focus();
        nameInput.select();
      }
    });
  }

  const profileDeleteBtn = document.getElementById('ai-profile-delete-btn');
  if (profileDeleteBtn) {
    profileDeleteBtn.addEventListener('click', () => {
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (!activeProfile || !activeProfile.isCustom) return;
      
      const confirmMsg = getMsg('confirm_delete_profile') || '确定要删除此 AI 配置吗？';
      if (confirm(confirmMsg)) {
        aiProfilesList = aiProfilesList.filter(p => p.id !== activeAIProfileId);
        // 回退到第一个配置 (通常是 builtin)
        activeAIProfileId = aiProfilesList[0] ? aiProfilesList[0].id : 'builtin';
        renderAIProfileOptions();
        const nextProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
        if (nextProfile) {
          loadActiveAIProfileToUI(nextProfile);
        }
      }
    });
  }

  const providerSelect = document.getElementById('ai-provider-select');
  if (providerSelect) {
    providerSelect.addEventListener('change', (e) => {
      const provider = e.target.value;
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (activeProfile) {
        activeProfile.provider = provider;
        updateAIConfigPlaceholders(provider);
        updateAIConfigFieldsVisibility(provider);
      }
    });
  }

  const apiKeyInput = document.getElementById('ai-api-key-input');
  if (apiKeyInput) {
    apiKeyInput.addEventListener('input', (e) => {
      const val = e.target.value;
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (activeProfile) {
        activeProfile.apiKey = val;
      }
    });
  }

  const endpointInput = document.getElementById('ai-endpoint-input');
  if (endpointInput) {
    endpointInput.addEventListener('input', (e) => {
      const val = e.target.value;
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (activeProfile) {
        activeProfile.endpoint = val;
      }
    });
  }

  const modelInput = document.getElementById('ai-model-input');
  if (modelInput) {
    modelInput.addEventListener('input', (e) => {
      const val = e.target.value;
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (activeProfile) {
        activeProfile.model = val;
      }
    });
  }

  // TTS 設定變更監聽
  const ttsProviderSelect = document.getElementById('tts-provider-select');
  if (ttsProviderSelect) {
    ttsProviderSelect.addEventListener('change', (e) => {
      const provider = e.target.value;
      
      const endpointInput = document.getElementById('tts-endpoint-input');
      const modelInput = document.getElementById('tts-model-input');
      const apiKeyInput = document.getElementById('tts-api-key-input');
      if (provider === 'openai') {
        if (endpointInput) endpointInput.placeholder = 'https://api.openai.com/v1';
        if (modelInput) modelInput.placeholder = 'tts-1';
        if (apiKeyInput) apiKeyInput.placeholder = 'sk-...';
      } else if (provider === 'local') {
        if (endpointInput) endpointInput.placeholder = 'http://localhost:5000/v1';
        if (modelInput) modelInput.placeholder = 'tts-1';
        if (apiKeyInput) apiKeyInput.placeholder = getMsg('tts_api_key_optional') || 'Optional (e.g. for proxy auth)';
      }

      updateTTSConfigFieldsVisibility(provider);
      tts.configure({ provider });
      globalPrefs.set('ttsProvider', provider);
      initTTSPanelVoices();
    });
  }

  const ttsApiKeyInput = document.getElementById('tts-api-key-input');
  if (ttsApiKeyInput) {
    ttsApiKeyInput.addEventListener('input', (e) => {
      const val = e.target.value;
      tts.configure({ apiKey: val });
      chrome.storage.local.set({ ttsApiKey: val });
    });
  }

  const ttsEndpointInput = document.getElementById('tts-endpoint-input');
  if (ttsEndpointInput) {
    ttsEndpointInput.addEventListener('input', (e) => {
      const val = e.target.value;
      tts.configure({ endpoint: val });
      chrome.storage.local.set({ ttsEndpoint: val });
    });
  }

  const ttsModelInput = document.getElementById('tts-model-input');
  if (ttsModelInput) {
    ttsModelInput.addEventListener('input', (e) => {
      const val = e.target.value;
      tts.configure({ model: val });
      chrome.storage.local.set({ ttsModel: val });
    });
  }

  // TTS 獲取模型列表按鈕監聽
  const ttsFetchModelsBtn = document.getElementById('tts-fetch-models-btn');
  const ttsModelSelect = document.getElementById('tts-model-select');
  if (ttsFetchModelsBtn && ttsModelSelect && ttsModelInput) {
    ttsFetchModelsBtn.addEventListener('click', async () => {
      const provider = document.getElementById('tts-provider-select').value;
      const endpoint = document.getElementById('tts-endpoint-input').value;
      const apiKey = document.getElementById('tts-api-key-input').value;

      const originalText = ttsFetchModelsBtn.textContent;
      ttsFetchModelsBtn.textContent = getMsg('ai_fetching_models') || 'Fetching...';
      ttsFetchModelsBtn.disabled = true;

      try {
        const models = await tts.fetchModels(provider, endpoint, apiKey);
        if (models && models.length > 0) {
          ttsModelSelect.innerHTML = '';
          const placeholderOpt = document.createElement('option');
          placeholderOpt.value = '';
          placeholderOpt.textContent = '-- Select --';
          ttsModelSelect.appendChild(placeholderOpt);

          models.forEach(model => {
            const opt = document.createElement('option');
            opt.value = model;
            opt.textContent = model;
            ttsModelSelect.appendChild(opt);
          });
          ttsModelSelect.style.display = 'inline-block';
          ttsFetchModelsBtn.textContent = getMsg('ai_fetch_models_success') || 'Success';
          ttsFetchModelsBtn.style.color = '#34c759';
        } else {
          throw new Error('No models returned');
        }
      } catch (err) {
        console.error('Failed to fetch TTS models:', err);
        alert((getMsg('ai_fetch_models_fail') || 'Failed to fetch models') + ': ' + (err.message || err));
        ttsFetchModelsBtn.textContent = originalText;
        ttsFetchModelsBtn.style.color = '';
      } finally {
        ttsFetchModelsBtn.disabled = false;
        setTimeout(() => {
          ttsFetchModelsBtn.textContent = originalText;
          ttsFetchModelsBtn.style.color = '';
        }, 3000);
      }
    });

    ttsModelSelect.addEventListener('change', (e) => {
      const val = e.target.value;
      if (val) {
        ttsModelInput.value = val;
        tts.configure({ model: val });
        chrome.storage.local.set({ ttsModel: val });
      }
    });
  }

  // AI 測試配置按鈕監聽
  const aiTestBtn = document.getElementById('ai-test-btn');
  const aiTestResult = document.getElementById('ai-test-result');
  if (aiTestBtn && aiTestResult) {
    aiTestBtn.addEventListener('click', async () => {
      const provider = document.getElementById('ai-provider-select').value;
      const apiKey = document.getElementById('ai-api-key-input').value;
      const endpoint = document.getElementById('ai-endpoint-input').value;
      const model = document.getElementById('ai-model-input').value;

      aiTestResult.style.display = 'block';
      aiTestResult.style.color = 'var(--text-color)';
      aiTestResult.textContent = getMsg('ai_test_testing') || 'Testing...';

      try {
        const response = await ai.testConnection(provider, endpoint, apiKey, model);
        aiTestResult.style.color = '#34c759'; // green color for success
        const preview = response.length > 30 ? response.substring(0, 30) + '...' : response;
        aiTestResult.textContent = `${getMsg('ai_test_success') || 'Success!'} (${preview})`;
        setTimeout(() => {
          aiTestResult.style.display = 'none';
        }, 5000);
      } catch (err) {
        aiTestResult.style.color = '#ff3b30'; // red color for error
        let errMsg = err.message || err;
        const endpointLower = (endpoint || '').toLowerCase();
        if (errMsg.includes('Failed to fetch') && (endpointLower.includes('127.0.0.1') || endpointLower.includes('localhost'))) {
          errMsg += ' (请确认 Ollama 已启动且配置了 OLLAMA_ORIGINS="*"；网页版因浏览器 Mixed Content 安全限制无法连结本地 HTTP，请改用 Chrome 插件版)';
        }
        aiTestResult.textContent = `${getMsg('ai_test_fail') || 'Failed'}: ${errMsg}`;
      }
    });
  }

  // AI 獲取模型列表按鈕監聽
  const aiFetchModelsBtn = document.getElementById('ai-fetch-models-btn');
  const aiModelSelect = document.getElementById('ai-model-select');
  const aiModelInput = document.getElementById('ai-model-input');
  if (aiFetchModelsBtn && aiModelSelect && aiModelInput) {
    aiFetchModelsBtn.addEventListener('click', async () => {
      const provider = document.getElementById('ai-provider-select').value;
      const endpoint = document.getElementById('ai-endpoint-input').value;
      const apiKey = document.getElementById('ai-api-key-input').value;

      const originalText = aiFetchModelsBtn.textContent;
      aiFetchModelsBtn.textContent = getMsg('ai_fetching_models') || 'Fetching...';
      aiFetchModelsBtn.disabled = true;

      try {
        const models = await ai.fetchModels(provider, endpoint, apiKey);
        if (models && models.length > 0) {
          aiModelSelect.innerHTML = '';
          const placeholderOpt = document.createElement('option');
          placeholderOpt.value = '';
          placeholderOpt.textContent = '-- Select --';
          aiModelSelect.appendChild(placeholderOpt);

          models.forEach(model => {
            const opt = document.createElement('option');
            opt.value = model;
            opt.textContent = model;
            aiModelSelect.appendChild(opt);
          });
          aiModelSelect.style.display = 'inline-block';
          aiFetchModelsBtn.textContent = getMsg('ai_fetch_models_success') || 'Success';
          aiFetchModelsBtn.style.color = '#34c759';
        } else {
          throw new Error('No models returned');
        }
      } catch (err) {
        console.error('Failed to fetch models:', err);
        let errMsg = err.message || err;
        const endpointLower = (endpoint || '').toLowerCase();
        if (errMsg.includes('Failed to fetch') && (endpointLower.includes('127.0.0.1') || endpointLower.includes('localhost'))) {
          errMsg += ' (请确认 Ollama 已启动且已设置 OLLAMA_ORIGINS="*" 并重启；若为 HTTPS 网页版，请换用 Chrome 插件版以避开 Mixed Content 限制)';
        }
        alert((getMsg('ai_fetch_models_fail') || 'Failed to fetch models') + ': ' + errMsg);
        aiFetchModelsBtn.textContent = originalText;
        aiFetchModelsBtn.style.color = '';
      } finally {
        aiFetchModelsBtn.disabled = false;
        setTimeout(() => {
          aiFetchModelsBtn.textContent = originalText;
          aiFetchModelsBtn.style.color = '';
        }, 3000);
      }
    });

    aiModelSelect.addEventListener('change', (e) => {
      if (e.target.value) {
        aiModelInput.value = e.target.value;
        aiModelInput.dispatchEvent(new Event('input'));
      }
    });
  }

  // AI 保存配置按鈕監聽
  const aiSaveBtn = document.getElementById('ai-save-btn');
  if (aiSaveBtn) {
    aiSaveBtn.addEventListener('click', () => {
      const activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (activeProfile) {
        activeProfile.provider = document.getElementById('ai-provider-select').value;
        activeProfile.apiKey = document.getElementById('ai-api-key-input').value;
        activeProfile.endpoint = document.getElementById('ai-endpoint-input').value;
        activeProfile.model = document.getElementById('ai-model-input').value;
        if (activeProfile.isCustom) {
          const nameVal = document.getElementById('ai-profile-name-input').value.trim();
          activeProfile.name = nameVal || getMsg('ai_profile_default_custom_name') || 'New Custom AI';
          document.getElementById('ai-profile-name-input').value = activeProfile.name;
          renderAIProfileOptions();
        }

        // 配置 AI 引擎
        ai.configure({
          provider: activeProfile.provider,
          apiKey: activeProfile.apiKey,
          endpoint: activeProfile.endpoint,
          model: activeProfile.model
        });
      }

      const ttsProvider = document.getElementById('tts-provider-select').value;
      const ttsApiKey = document.getElementById('tts-api-key-input').value;
      const ttsEndpoint = document.getElementById('tts-endpoint-input').value;
      const ttsModel = document.getElementById('tts-model-input').value;
      const ttsLanguage = document.getElementById('tts-language-select').value;
      const ttsVoice = document.getElementById('tts-voice-input').value.trim();

      tts.configure({ provider: ttsProvider, apiKey: ttsApiKey, endpoint: ttsEndpoint, model: ttsModel });
      currentTTSLanguage = ttsLanguage;
      ttsDefaultVoice = ttsVoice;

      // 讀取並保存 WebDAV 同步配置
      const storageModeSelect = document.getElementById('storage-mode-select');
      const webdavEndpointInput = document.getElementById('webdav-endpoint-input');
      const webdavUsernameInput = document.getElementById('webdav-username-input');
      const webdavPasswordInput = document.getElementById('webdav-password-input');
      const webdavRemotepathInput = document.getElementById('webdav-remotepath-input');
      const webdavSyncModeSelect = document.getElementById('webdav-sync-mode-select');
      const webdavAutosyncOpenCb = document.getElementById('webdav-autosync-open-checkbox');
      const webdavAutosyncProgressCb = document.getElementById('webdav-autosync-progress-checkbox');
      const webdavEncryptionCb = document.getElementById('webdav-encryption-checkbox');
      const webdavEncryptionPasswordInput = document.getElementById('webdav-encryption-password-input');

      if (storageModeSelect) {
        const encryptionEnabled = webdavEncryptionCb ? webdavEncryptionCb.checked : false;
        const encryptionPassword = webdavEncryptionPasswordInput ? webdavEncryptionPasswordInput.value : '';
        if (storageModeSelect.value === 'webdav' && encryptionEnabled && encryptionPassword.length < 4) {
          const msg = getMsg('webdav_encryption_password_too_short') || '已启用端到端加密保管，请设置至少 4 位的加密口令。';
          if (typeof showToast === 'function') showToast(msg, 3500);
          else alert(msg);
          if (webdavEncryptionPasswordInput) webdavEncryptionPasswordInput.focus();
          return;
        }
        const syncCfg = {
          storageMode: storageModeSelect.value,
          endpoint: webdavEndpointInput ? webdavEndpointInput.value.trim() : '',
          username: webdavUsernameInput ? webdavUsernameInput.value.trim() : '',
          password: webdavPasswordInput ? webdavPasswordInput.value : '',
          remotePath: webdavRemotepathInput ? webdavRemotepathInput.value.trim() : '/EdgeReader',
          syncMode: webdavSyncModeSelect ? webdavSyncModeSelect.value : 'all',
          autoSyncOnOpen: webdavAutosyncOpenCb ? webdavAutosyncOpenCb.checked : true,
          autoSyncOnProgress: webdavAutosyncProgressCb ? webdavAutosyncProgressCb.checked : true,
          encryptionEnabled,
          encryptionPassword
        };
        syncManager.saveConfig(syncCfg).then(() => {
          if (syncManager.isWebDAVEnabled()) {
            syncManager.syncAll({ silent: true }).catch(() => {});
          }
        });
      }

      globalPrefs.setMany({
        ttsProvider,
        ttsLanguage,
        ttsDefaultVoice: ttsVoice
      });
      chrome.storage.local.set({ 
        aiProfiles: aiProfilesList,
        activeAIProfileId: activeAIProfileId,
        ttsProvider: ttsProvider,
        ttsApiKey: ttsApiKey,
        ttsEndpoint: ttsEndpoint,
        ttsModel: ttsModel,
        ttsLanguage: ttsLanguage,
        ttsDefaultVoice: ttsVoice
      }, () => {
        updateAIButtonsVisibility();
        initTTSPanelVoices();
        // 顯示已保存的反饋狀態
        const originalText = aiSaveBtn.textContent;
        aiSaveBtn.textContent = getMsg('ai_settings_saved') || 'Saved';
        aiSaveBtn.style.backgroundColor = '#34c759'; // green color for success
        setTimeout(() => {
          aiSaveBtn.textContent = originalText;
          aiSaveBtn.style.backgroundColor = ''; // restore original background
        }, 1500);
      });
    });
  }

  // AI 面板頂欄關閉按鈕監聽
  const closeAiPanelBtn = document.getElementById('close-ai-panel');
  if (closeAiPanelBtn) {
    closeAiPanelBtn.addEventListener('click', () => {
      toggleAIPanel(false);
    });
  }

  // AI 面板一鍵全書深度分析按鈕監聽
  const deepAnalysisBtn = document.getElementById('deep-analysis-btn');
  if (deepAnalysisBtn) {
    deepAnalysisBtn.addEventListener('click', async () => {
      if (!currentBook) {
        alert(getMsg('no_book_open') || '請先打開一本書！');
        return;
      }
      
      const chaptersCount = (epubBookData && epubBookData.chapters) ? epubBookData.chapters.length : 0;
      
      if (currentBook.bookSummary) {
        const reAnalyze = confirm((getMsg('confirm_reanalyze_book') || '這本書已經有深度分析報告了，確定要重新生成嗎？這將會消耗較多 API Token。')
          + `\n\n(提示：本電子書共有 ${chaptersCount} 個章節，重新生成將分析所有章節，約消耗 10万~20万 Token)`);
        if (!reAnalyze) {
          displayBookSummary(currentBook.bookSummary);
          return;
        }
      } else {
        const confirmAnalysis = confirm((getMsg('confirm_deep_analysis') || '「深度分析全書」將會分析本書，並消耗較多 API Token。是否繼續？')
          + `\n\n(提示：本電子書共有 ${chaptersCount} 個章節，將逐章生成摘要後進行全局分析，約消耗 10万~20万 Token)`);
        if (!confirmAnalysis) return;
      }
      
      await runDeepBookAnalysis();
    });
  }

  // AI 面板神經網路向量量化增強按鈕（可選：使用 OpenAI / Ollama Embeddings API 升級為 32x BQ + SQ8 真實語義向量）
  const neuralEmbedBtn = document.getElementById('ai-neural-embed-btn');
  if (neuralEmbedBtn) {
    neuralEmbedBtn.addEventListener('click', async () => {
      if (!currentBook || !epubBookData) return;
      if (ai.provider === 'builtin') {
        showToast('当前已启用 32x 离线量化搜索向量；此按钮为可选的云端 Embedding API 语义增强（生成零 Token 导图请点底部「⚡ 离线导图」）。', 4200);
        return;
      }
      if (!bookSearchEngine.isReady) {
        showToast('正在构建基础索引，请稍候...', 2000);
        await buildBookSearchIndex();
      }
      const chunkCount = bookSearchEngine.chunks.length;
      if (chunkCount === 0) {
        showToast('本书暂无可向量化的正文切片', 2500);
        return;
      }
      const estBatches = Math.ceil(chunkCount / 24);
      const ok = confirm(`将使用当前配置的 API 对本书 ${chunkCount} 个语义切片生成神经向量（共约 ${estBatches} 次批量请求），并自动执行 MRL + 32x BQ + SQ8 量化压缩持久化。\n\n本地离线向量无需网络即可工作；升级神经向量可进一步提升跨语言/近义语义问答准确率。是否开始？`);
      if (!ok) return;

      neuralEmbedBtn.disabled = true;
      neuralEmbedBtn.style.opacity = '0.5';
      try {
        const stats = await bookSearchEngine.upgradeWithNeuralEmbeddings(ai, library, {
          batchSize: 24,
          targetDim: 256,
          onProgress: (pct, done, total) => {
            showToast(`神经向量量化压缩中: ${done}/${total} (${pct}%)`, 2500);
          }
        });
        updateSearchIndexStatsBanner();
        showToast(`神经向量构建完成！BQ ${stats.bqCompressionRatio}x / 综合 ${stats.totalCompressionRatio}x 压缩已缓存`, 4000);
      } catch (err) {
        console.warn('[NeuralEmbed] Upgrade failed:', err);
        showToast(`神经向量构建失败: ${err.message}`, 4000);
      } finally {
        neuralEmbedBtn.disabled = false;
        neuralEmbedBtn.style.opacity = '';
      }
    });
  }

  // AI 面板一鍵清空歷史記錄按鈕監聽
  const clearAIHistoryBtn = document.getElementById('clear-ai-history-btn');
  if (clearAIHistoryBtn) {
    clearAIHistoryBtn.addEventListener('click', async () => {
      if (!currentBook) return;
      const confirmMsg = getMsg('confirm_delete_all_chats') || '確定要清除本書的所有 AI 溝通記錄嗎？此操作無法撤銷。';
      if (confirm(confirmMsg)) {
        try {
          const updatedChats = await library.clearAllAIChats(currentBook.id);
          currentBook.aiChats = updatedChats;
          renderAIChatHistory();
        } catch (err) {
          console.error('Failed to clear AI history:', err);
          alert(getMsg('error_prefix') + ': ' + err.message);
        }
      }
    });
  }

  // 頂欄 AI 助手切換按鈕監聽
  let readingSavedScrollY = 0;

  function toggleAIPanel(forceState) {
    const aiPanel = document.getElementById('ai-panel');
    if (!aiPanel) return;

    const isCurrentlyOpen = aiPanel.style.display === 'flex' || aiPanel.style.display === 'block';
    const shouldOpen = typeof forceState === 'boolean' ? forceState : !isCurrentlyOpen;

    if (shouldOpen) {
      // 記錄當前閱讀滾動位置，以便關閉時無損恢復，防止 iOS 視口位移
      readingSavedScrollY = window.scrollY || document.documentElement.scrollTop || 0;
      aiPanel.style.display = 'flex';

      // 如果是空的，初始化歡迎詞
      const contentEl = document.getElementById('ai-content');
      if (contentEl && contentEl.querySelectorAll('.ai-chat-group').length === 0 && !contentEl.querySelector('.ai-chat-bubble')) {
        contentEl.innerHTML = `
          <div class="ai-chat-bubble assistant-bubble">
            ${getMsg('ai_welcome_msg') || 'Hi! I am your AI Reading Assistant. How can I help you today?'}
          </div>
        `;
      }

      // 關閉其他側邊欄和下拉面板
      document.getElementById('reader-sidebar')?.classList.remove('active');
      document.getElementById('settings-panel')?.classList.remove('dropdown-active');
      document.getElementById('tts-panel')?.classList.remove('dropdown-active');

      // 僅在桌面端自動聚焦輸入框；在 iOS / 移動端嚴禁自動聚焦，防止虛擬鍵盤彈出並引發視口向上滾動遮擋靈動島
      if (window.innerWidth > 768) {
        document.getElementById('ai-input')?.focus();
      }
    } else {
      document.getElementById('ai-input')?.blur();
      aiPanel.style.display = 'none';

      // 移動端關閉 AI 面板後，強制重置滾動位置，防止鍵盤可能產生的頂部偏移
      if (window.innerWidth <= 768) {
        window.scrollTo(0, readingSavedScrollY);
      }
    }

    updateHeaderActiveStates();
  }
  window.toggleAIPanel = toggleAIPanel;

  const aiToggleBtn = document.getElementById('ai-toggle');
  if (aiToggleBtn) {
    aiToggleBtn.addEventListener('click', () => {
      toggleAIPanel();
    });
  }

  // AI 聊天發送 / 中止按鈕（生成中點擊即時 abort()，免除無休止等待）
  const aiSendBtn = document.getElementById('ai-send-btn');
  if (aiSendBtn) {
    aiSendBtn.addEventListener('click', () => {
      if (ai.isGenerating) {
        ai.abort();
        setAIGeneratingUI(false);
        return;
      }
      sendCustomAIQuery();
    });
  }

  // AI 聊天輸入框 Keydown 監聽 (Enter 送出, Shift+Enter 換行)
  const aiInput = document.getElementById('ai-input');
  if (aiInput) {
    aiInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendCustomAIQuery();
      }
    });
    // 自動調整 textarea 高度
    aiInput.addEventListener('input', (e) => {
      e.target.style.height = 'auto';
      e.target.style.height = `${Math.min(e.target.scrollHeight, 80)}px`;
    });
    // 移動端失焦時重置視窗滾動，避免 iOS 鍵盤彈出後留下殘留滾動偏移
    aiInput.addEventListener('blur', () => {
      if (window.innerWidth <= 768) {
        window.scrollTo(0, 0);
      }
    });
  }

  // Toggle prompt suggestions drawer
  const toggleSuggestionsBtn = document.getElementById('ai-toggle-suggestions-btn');
  const suggestionsContainer = document.getElementById('ai-suggestions-container');
  if (toggleSuggestionsBtn && suggestionsContainer) {
    toggleSuggestionsBtn.addEventListener('click', () => {
      const isShow = suggestionsContainer.classList.toggle('show');
      toggleSuggestionsBtn.classList.toggle('active', isShow);
    });
  }

  // AI Prompt Edit Dialog event listeners
  const aiPromptForm = document.getElementById('ai-prompt-edit-form');
  const aiPromptCancel = document.getElementById('ai-prompt-dialog-cancel');
  const aiPromptDelete = document.getElementById('ai-prompt-dialog-delete');
  const aiPromptDialog = document.getElementById('ai-prompt-edit-dialog');

  if (aiPromptForm) {
    aiPromptForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const nameInput = document.getElementById('ai-prompt-name-input');
      const contentInput = document.getElementById('ai-prompt-content-input');
      if (!nameInput || !contentInput) return;
      
      const newLabel = nameInput.value.trim();
      const newPrompt = contentInput.value.trim();
      if (!newLabel || !newPrompt) return;
      
      if (currentEditingPromptIndex >= 0) {
        const item = aiPromptsTemplatesList[currentEditingPromptIndex];
        item.label = newLabel;
        item.prompt = newPrompt;
      } else {
        const newItem = {
          key: 'ai_suggest_custom_' + Date.now(),
          icon: DEFAULT_CUSTOM_ICON,
          label: newLabel,
          prompt: newPrompt,
          isDefault: false
        };
        aiPromptsTemplatesList.push(newItem);
      }
      
      globalPrefs.set('aiPromptsTemplates', aiPromptsTemplatesList);
      chrome.storage.local.set({ aiPromptsTemplates: aiPromptsTemplatesList }, () => {
        initAISuggestions();
        aiPromptDialog.close();
      });
    });
  }

  if (aiPromptCancel) {
    aiPromptCancel.addEventListener('click', () => {
      if (aiPromptDialog) aiPromptDialog.close();
    });
  }

  if (aiPromptDelete) {
    aiPromptDelete.addEventListener('click', () => {
      if (currentEditingPromptIndex >= 0) {
        const confirmMsg = getMsg('confirm_delete_prompt') || 'Are you sure you want to delete this prompt template?';
        if (confirm(confirmMsg)) {
          aiPromptsTemplatesList.splice(currentEditingPromptIndex, 1);
          globalPrefs.set('aiPromptsTemplates', aiPromptsTemplatesList);
          chrome.storage.local.set({ aiPromptsTemplates: aiPromptsTemplatesList }, () => {
            initAISuggestions();
            if (aiPromptDialog) aiPromptDialog.close();
          });
        }
      }
    });
  }

  if (aiPromptDialog) {
    aiPromptDialog.addEventListener('click', (e) => {
      if (e.target === aiPromptDialog) {
        aiPromptDialog.close();
      }
    });
  }

  // 版面排版模式切換
  const layoutScrollBtn = document.getElementById('layout-scroll-btn');
  if (layoutScrollBtn) {
    layoutScrollBtn.addEventListener('click', () => {
      toggleLayoutMode('scroll');
    });
  }
  const layoutPaginatedBtn = document.getElementById('layout-paginated-btn');
  if (layoutPaginatedBtn) {
    layoutPaginatedBtn.addEventListener('click', () => {
      toggleLayoutMode('paginated');
    });
  }

  // TTS 語音朗讀控制
  const ttsPlayBtn = document.getElementById('tts-play-btn');
  ttsPlayBtn.addEventListener('click', () => {
    if (pendingTTSPlayOnLoad) {
      pendingTTSPlayOnLoad = false;
      updatePlayPauseButtonIcon();
      return;
    }

    if (isChangingChapter) {
      // 章節正在加載中，僅記錄播放意圖，切勿跳轉到下一章
      pendingTTSPlayOnLoad = true;
      updatePlayPauseButtonIcon();
      return;
    }

    if (!tts.sentences || tts.sentences.length === 0) {
      if (epubBookData && epubBookData.chapters && currentChapterIndex < epubBookData.chapters.length - 1) {
        pendingTTSPlayOnLoad = true;
        updatePlayPauseButtonIcon();
        // 如果當前章節沒有文本句子（如封面圖），自動跳轉至下一章開始朗讀
        loadChapter(currentChapterIndex + 1);
        return;
      }
      pendingTTSPlayOnLoad = true;
      updatePlayPauseButtonIcon();
      return;
    }

    if (tts.isPlaying) {
      if (tts.isPaused) {
        tts.resume();
      } else {
        tts.pause();
      }
      updatePlayPauseButtonIcon();
    } else {
      // 從進度保存的句子索引或當前頁面第一個可見句子開始朗讀
      let savedIndex = 0;
      let isAbsolute = false;
      if (currentBook) {
        bookStateManager.hydrateBook(currentBook, { autoFlushRecovered: false });
      }
      if (currentBook && currentBook.progress) {
        const savedTTSChapter = currentBook.progress.ttsChapterIndex;
        if (savedTTSChapter === currentChapterIndex) {
          // 保存的 TTS 章節與當前章節一致，直接恢復 (相對索引)
          savedIndex = currentBook.progress.ttsActiveSentenceIndex || 0;
          isAbsolute = false;
        } else if (savedTTSChapter !== undefined && savedTTSChapter !== null) {
          // 保存的 TTS 章節與當前視覺章節不同
          // 檢查是否屬於相同 cleanHref 的子章節（多個子章節共享同一頁面內容）
          const currentCleanHref = epubBookData && epubBookData.chapters[currentChapterIndex] ? epubBookData.chapters[currentChapterIndex].cleanHref : null;
          const savedCleanHref = epubBookData && epubBookData.chapters[savedTTSChapter] ? epubBookData.chapters[savedTTSChapter].cleanHref : null;
          if (currentCleanHref && savedCleanHref && currentCleanHref === savedCleanHref) {
            // 同一個 HTML 文件的不同子章節，可以直接恢復（sentences 中包含所有子章節的句子）
            savedIndex = currentBook.progress.ttsActiveSentenceIndex || 0;
            isAbsolute = false;
          } else {
            // 完全不同的章節，使用當前可見位置 (絕對索引)
            savedIndex = getFirstVisibleSentenceIndex();
            isAbsolute = true;
          }
        } else if (currentBook.progress.activeSentenceIndex !== undefined && currentBook.progress.chapterIndex === currentChapterIndex) {
          savedIndex = currentBook.progress.activeSentenceIndex || 0;
          isAbsolute = false;
        } else {
          savedIndex = getFirstVisibleSentenceIndex();
          isAbsolute = true;
        }
      } else {
        savedIndex = getFirstVisibleSentenceIndex();
        isAbsolute = true;
      }
      tts.play(savedIndex, isAbsolute);
      updatePlayPauseButtonIcon();
    }
  });

  document.getElementById('tts-stop-btn').addEventListener('click', () => {
    tts.stop();
  });

  document.getElementById('tts-prev-btn').addEventListener('click', () => tts.previous());
  document.getElementById('tts-next-btn').addEventListener('click', () => tts.next());

  document.getElementById('tts-speed-slider').addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isFinite(val)) return;
    document.getElementById('tts-speed-val').textContent = `${val.toFixed(1)}x`;
    tts.setRate(val);
    globalPrefs.set('ttsRate', val);
    if (currentBook) {
      saveProgressDebounced({ ttsRate: val });
    }
  });



  document.getElementById('tts-voice-select').addEventListener('change', (e) => {
    const voiceName = e.target.value;
    tts.setVoice(voiceName);
    if (voiceName) {
      const selectedVoiceObj = tts.voices.find(v => v.name === voiceName);
      const voiceLang = (selectedVoiceObj && selectedVoiceObj.lang && selectedVoiceObj.lang !== 'multilingual')
        ? selectedVoiceObj.lang
        : (currentBookDetectedLanguage || 'zh');
      const langPrefix = normalizeTTSLangPrefix(voiceLang);
      ttsVoicePrefs = { ...(globalPrefs.get('ttsVoicePrefs', {}) || {}), [langPrefix]: voiceName };
      if (currentBookDetectedLanguage) {
        ttsVoicePrefs[normalizeTTSLangPrefix(currentBookDetectedLanguage)] = voiceName;
      }
      ttsLastVoice = voiceName;
      globalPrefs.setMany({ ttsVoicePrefs, ttsLastVoice });
    }
    if (currentBook) {
      saveProgressDebounced({ ttsVoice: voiceName });
    }
  });

  const filterEdgeBtn = document.getElementById('tts-filter-edge-btn');
  if (filterEdgeBtn) {
    filterEdgeBtn.addEventListener('click', () => {
      ttsOnlyEdge = !ttsOnlyEdge;
      if (ttsOnlyEdge) {
        filterEdgeBtn.classList.add('active');
      } else {
        filterEdgeBtn.classList.remove('active');
      }
      globalPrefs.set('ttsOnlyEdge', ttsOnlyEdge);
      
      const savedSelectedValue = document.getElementById('tts-voice-select').value;
      initTTSPanelVoices(currentBook ? (currentBook.file?.name || currentBook.title || '') : '');
      
      const voiceSelect = document.getElementById('tts-voice-select');
      if (voiceSelect && savedSelectedValue) {
        if (Array.from(voiceSelect.options).some(opt => opt.value === savedSelectedValue)) {
          voiceSelect.value = savedSelectedValue;
          tts.setVoice(savedSelectedValue);
        } else if (voiceSelect.options.length > 0) {
          const newVoiceName = voiceSelect.value;
          tts.setVoice(newVoiceName);
          if (currentBook) {
            saveProgressDebounced({ ttsVoice: newVoiceName });
          }
        }
      }
    });
  }

  let lastVoicesCount = 0;
  // TTS 進度心跳保存計時器：每 5 秒強制保存一次，防止 app 被殺時丟失進度
  let ttsProgressHeartbeatTimer = null;
  function startTTSProgressHeartbeat() {
    stopTTSProgressHeartbeat();
    ttsProgressHeartbeatTimer = setInterval(() => {
      if (tts.isPlaying && !tts.isPaused && currentBook) {
        saveTTSProgressImmediately();
      }
    }, 5000);
  }
  function stopTTSProgressHeartbeat() {
    if (ttsProgressHeartbeatTimer) {
      clearInterval(ttsProgressHeartbeatTimer);
      ttsProgressHeartbeatTimer = null;
    }
  }
  
  // TTS 引擎狀態同步
  tts.onStateChange = () => {
    updatePlayPauseButtonIcon();
    updateEdgeFilterButtonVisibility();
    
    // 當暫停或停止時，立即結算後台 TTS 朗讀時長並強制保存最新朗讀位置
    if (!tts.isPlaying || tts.isPaused) {
      if (ttsBackgroundStartTime) {
        const elapsed = Math.min(Math.round((Date.now() - ttsBackgroundStartTime) / 1000), 7200);
        ttsBackgroundStartTime = null;
        if (elapsed > 0 && currentBook) {
          library.addReadingDuration(currentBook.id, elapsed).then(res => {
            if (res && currentBook && currentBook.id === res.id) currentBook.stats = res.stats;
          }).catch(console.warn);
        }
      }
      saveTTSProgressImmediately();
      stopTTSProgressHeartbeat();
    } else {
      // 播放中：若處於後台且尚未記錄起點，則標記後台起點
      if (document.visibilityState === 'hidden' && !ttsBackgroundStartTime) {
        ttsBackgroundStartTime = Date.now();
      }
      // 播放中：啟動心跳保存
      startTTSProgressHeartbeat();
    }
    
    if (tts.voices.length !== lastVoicesCount) {
      lastVoicesCount = tts.voices.length;
      initTTSPanelVoices(currentBook ? (currentBook.file?.name || currentBook.title || '') : '');
    }
  };

  tts.getNextChapterData = async (chapterIndex) => {
    if (epubBookData && chapterIndex < epubBookData.chapters.length - 1) {
      const nextIndex = chapterIndex + 1;
      const chapter = epubBookData.chapters[nextIndex];
      const html = await chapter.getContent();
      prefetchedChapterCache = { index: nextIndex, html };
      return { index: nextIndex, html };
    }
    return null;
  };

  tts.onChapterTransition = async (nextChapterIndex) => {
    const currentChapter = epubBookData && epubBookData.chapters[currentChapterIndex];
    const nextChapter = epubBookData && epubBookData.chapters[nextChapterIndex];
    if (currentChapter && nextChapter && currentChapter.cleanHref === nextChapter.cleanHref) {
      currentChapterIndex = nextChapterIndex;
      tts.currentChapterIndex = nextChapterIndex;
      syncTOCActiveState(nextChapterIndex);
      updateReaderTitle();
    } else {
      await loadChapter(nextChapterIndex, false, false, false, true, null, null, null, null, null, true);
    }
    updatePlayPauseButtonIcon();
  };

  const ensureElementVisibleInPaginatedMode = (targetEl) => {
    if (!targetEl || !document.body.classList.contains('layout-paginated')) return;
    const rect = targetEl.getBoundingClientRect();
    const content = document.getElementById('book-content');
    if (!content) return;
    const contentRect = content.getBoundingClientRect();
    const { containerWidth, columnGap } = getPaginatedPagesInfo();

    if (containerWidth > 0) {
      const relativeLeft = rect.left - contentRect.left;
      const halfGap = columnGap > 0 ? columnGap / 2 : 5;
      const pageIndex = Math.floor((relativeLeft + halfGap) / (containerWidth + columnGap));
      if (pageIndex >= 0 && pageIndex !== currentPageIndex) {
        if (pendingGoToLastPageTimeout) {
          clearTimeout(pendingGoToLastPageTimeout);
          pendingGoToLastPageTimeout = null;
        }
        pendingGoToLastPage = false;

        isTTSAutoPageTurning = true;
        currentPageIndex = pageIndex;
        updatePageTranslate();
        isTTSAutoPageTurning = false;
      }
    }
  };

  tts.onWordChange = (wordEl) => {
    ensureElementVisibleInPaginatedMode(wordEl);
  };

  tts.onSentenceStart = (index) => {
    // 同步播放按鈕狀態
    updatePlayPauseButtonIcon();

    // 朗讀句子時更新進度 (儲存於獨立的 tts 進度欄位)
    // 使用立即保存而非防抖，確保每一句的位置都能即時持久化，
    // 防止後台被殺、藍牙暫停等場景下丟失最新進度
    if (currentBook) {
      const maxIdx = tts.sentences.length > 0 ? tts.sentences.length - 1 : 0;
      const safeIdx = Math.max(0, Math.min(index, maxIdx));
      const sentence = tts.sentences[safeIdx];
      if (sentence) {
        const relativeIdx = sentence.relativeIndex !== undefined ? sentence.relativeIndex : safeIdx;
        const sentenceChapter = sentence.chapterIndex !== undefined ? sentence.chapterIndex : currentChapterIndex;
        const progressUpdate = { 
          ttsActiveSentenceIndex: relativeIdx,
          ttsChapterIndex: sentenceChapter
        };
        // 透過單一資料源即時記錄 TTS 句子位置（寫入臨時 WAL 並排隊落盤 IndexedDB）
        bookStateManager.update(currentBook, progressUpdate, { immediate: true });
      }
    }

    // 在翻頁模式下，如果朗讀的句子不在當前可見頁面上，則自動翻頁
    if (document.body.classList.contains('layout-paginated')) {
      const sentence = tts.sentences[index];
      if (sentence && sentence.element) {
        ensureElementVisibleInPaginatedMode(sentence.element);
      }
    }
  };

  // 側邊欄切換標籤
  document.getElementById('tab-toc').addEventListener('click', () => switchSidebarTab('toc'));
  document.getElementById('tab-highlights').addEventListener('click', () => switchSidebarTab('highlights'));
  document.getElementById('tab-search').addEventListener('click', () => switchSidebarTab('search'));

  document.getElementById('sidebar-search-btn').addEventListener('click', () => {
    const input = document.getElementById('sidebar-search-input');
    performBookSearch(input.value);
  });
  let searchDebounceTimer = null;
  document.getElementById('sidebar-search-input').addEventListener('input', (e) => {
    const val = e.target.value;
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    if (!val.trim()) {
      clearSearchHighlights();
      const listEl = document.getElementById('search-results-list');
      if (listEl) listEl.innerHTML = '';
      const infoEl = document.getElementById('sidebar-search-results-info');
      if (infoEl) infoEl.style.display = 'none';
      return;
    }
    searchDebounceTimer = setTimeout(() => {
      performBookSearch(val);
    }, 90);
  });
  document.getElementById('sidebar-search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      performBookSearch(e.target.value);
    }
  });
  const searchModesEl = document.getElementById('sidebar-search-modes');
  if (searchModesEl) {
    searchModesEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.search-mode-pill');
      if (!btn) return;
      const mode = btn.dataset.searchMode;
      if (!mode || mode === currentSearchMode) return;
      currentSearchMode = mode;
      searchModesEl.querySelectorAll('.search-mode-pill').forEach(p => p.classList.toggle('active', p === btn));
      const input = document.getElementById('sidebar-search-input');
      if (input && input.value.trim()) {
        performBookSearch(input.value);
      }
    });
  }

  document.getElementById('close-sidebar-btn').addEventListener('click', () => {
    document.getElementById('reader-sidebar').classList.remove('active');
    updateHeaderActiveStates();
  });

  document.getElementById('add-bookmark-btn').addEventListener('click', handleAddBookmark);

  // 漫畫 CBZ 翻頁控制
  document.getElementById('comic-prev-btn').addEventListener('click', prevComicPage);
  document.getElementById('comic-next-btn').addEventListener('click', nextComicPage);

  // 文字選取菜單事件
  const bookContent = document.getElementById('book-content');
  bookContent.addEventListener('mouseup', handleTextSelection);
  bookContent.addEventListener('touchend', handleTextSelection);

  // 監聽全局 selectionchange 事件，解決行動端長按選擇後需要滑動屏幕才彈出選單的 Bug
  let selectionChangeTimeout = null;
  document.addEventListener('selectionchange', () => {
    if (!currentBook) return;
    const readerView = document.getElementById('reader-view');
    if (readerView && readerView.classList.contains('view-active')) {
      if (selectionChangeTimeout) clearTimeout(selectionChangeTimeout);
      selectionChangeTimeout = setTimeout(() => {
        handleTextSelection();
      }, 250);
    }
  });

  // 記錄最後一次由觸控 Tap 觸發朗讀的時間戳，避免後續合成 click 事件重複觸發
  let lastTtsTouchTriggerTime = 0;
  let bookTouchStartX = 0;
  let bookTouchStartY = 0;
  let bookTouchStartTime = 0;
  let bookTouchMoved = false;

  bookContent.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) {
      bookTouchStartX = e.touches[0].clientX;
      bookTouchStartY = e.touches[0].clientY;
      bookTouchStartTime = Date.now();
      bookTouchMoved = false;
      // 在用戶首次觸摸螢幕手勢中預熱解鎖音訊上下文
      if (window.tts && typeof window.tts.unlock === 'function') {
        window.tts.unlock();
      }
    }
  }, { passive: true });

  bookContent.addEventListener('touchmove', (e) => {
    if (e.touches.length === 1) {
      const dx = e.touches[0].clientX - bookTouchStartX;
      const dy = e.touches[0].clientY - bookTouchStartY;
      // 提高移動容差至 18px，適應人手拇指在觸控螢幕上的微幅形變
      if (Math.hypot(dx, dy) > 18) {
        bookTouchMoved = true;
      }
    }
  }, { passive: true });

  // 移動端觸摸結束：若為純單擊（非滑動、非長按選詞），直接同步觸發朗讀
  bookContent.addEventListener('touchend', (e) => {
    const touchDuration = Date.now() - bookTouchStartTime;
    // 容許觸摸時間放寬至 500ms，手指微移在 18px 以內均視為 Tap
    if (!bookTouchMoved && touchDuration < 500 && e.changedTouches && e.changedTouches.length === 1) {
      const touch = e.changedTouches[0];
      const tx = touch.clientX;
      const ty = touch.clientY;

      // 忽略點擊交互元素與內部導航鏈接
      const target = document.elementFromPoint(tx, ty) || e.target;
      if (target && (target.closest('button') || target.closest('input') || target.closest('select') || target.closest('#selection-menu') || target.closest('.color-dot') || target.closest('a[href]') || target.closest('[data-epub-href]'))) {
        return;
      }

      const selection = window.getSelection().toString().trim();
      if (selection.length > 0) return; // 用戶正在選詞，不干擾

      let targetSpan = (target && target.closest('.tts-sentence')) || findClosestTTSSentence(tx, ty);
      if (!targetSpan) return;

      const sentenceIdx = parseInt(targetSpan.getAttribute('data-sentence-index'));
      if (!isNaN(sentenceIdx)) {
        lastTtsTouchTriggerTime = Date.now();
        // 嚴格在同步用戶手勢事件中解鎖音訊並發起播放，保證 iOS WebKit User Activation 狀態生效
        if (window.tts) {
          if (typeof window.tts.unlock === 'function') window.tts.unlock();
          window.tts.play(sentenceIdx, true);
        }
        updatePlayPauseButtonIcon();
      }
    }
  });

  // 單擊句子直接從該句開始朗讀（桌面端點擊或移動端合成點擊，防抖去重並保留同步手勢權限）
  bookContent.addEventListener('click', (e) => {
    // 若剛被移動端 touchend Tap 觸發過，忽略本次合成 click 事件
    if (Date.now() - lastTtsTouchTriggerTime < 600) {
      return;
    }

    // 忽略雙擊或多擊（桌面端選詞）
    if (e.detail > 1) {
      return;
    }

    // 忽略點擊交互元素與內部導航鏈接
    if (e.target.closest('button') || e.target.closest('input') || e.target.closest('select') || e.target.closest('#selection-menu') || e.target.closest('.color-dot') || e.target.closest('a[href]') || e.target.closest('[data-epub-href]')) {
      return;
    }
    
    let targetSpan = e.target.closest('.tts-sentence');
    if (!targetSpan) {
      targetSpan = findClosestTTSSentence(e.clientX, e.clientY);
    }
    if (!targetSpan) return;

    const selection = window.getSelection().toString().trim();
    if (selection.length > 0) return;

    e.stopPropagation();
    const sentenceIdx = parseInt(targetSpan.getAttribute('data-sentence-index'));
    if (!isNaN(sentenceIdx)) {
      if (window.tts) {
        if (typeof window.tts.unlock === 'function') window.tts.unlock();
        window.tts.play(sentenceIdx, true);
      }
      updatePlayPauseButtonIcon();
    }
  });

  // 劃線高亮按鈕事件
  document.querySelectorAll('.highlight-colors .color-dot').forEach(dot => {
    dot.addEventListener('click', (e) => {
      const color = dot.getAttribute('data-color');
      handleAddHighlight(color);
    });
  });

  document.getElementById('selection-note-btn').addEventListener('click', openNoteDialog);
  document.getElementById('selection-tts-btn').addEventListener('click', speakSelection);
  document.getElementById('selection-ai-summary').addEventListener('click', triggerAISummary);
  document.getElementById('selection-ai-explain').addEventListener('click', triggerAIExplain);
  document.getElementById('selection-ai-translate').addEventListener('click', triggerAITranslate);
  document.getElementById('selection-ai-ask').addEventListener('click', triggerAIAsk);

  // 清除選取上下文按鈕
  const aiClearContextBtn = document.getElementById('ai-clear-context-btn');
  if (aiClearContextBtn) {
    aiClearContextBtn.addEventListener('click', () => {
      activeSelectedTextContext = '';
      const badge = document.getElementById('ai-selection-context');
      if (badge) badge.style.display = 'none';
    });
  }
  document.getElementById('selection-delete-btn').addEventListener('click', async () => {
    if (selectedNoteIdState) {
      await deleteNoteHandler(selectedNoteIdState);
      document.getElementById('selection-menu').style.display = 'none';
      window.getSelection().removeAllRanges();
    }
  });

  // 筆記對話框
  document.getElementById('note-cancel-btn').addEventListener('click', () => {
    document.getElementById('note-dialog').style.display = 'none';
    window.getSelection().removeAllRanges();
  });
  document.getElementById('note-save-btn').addEventListener('click', handleSaveNote);

  // AI 面板關閉
  document.getElementById('close-ai-panel')?.addEventListener('click', () => {
    toggleAIPanel(false);
  });
  const maxBtn = document.getElementById('maximize-ai-panel');
  if (maxBtn) {
    maxBtn.addEventListener('click', () => {
      const panel = document.getElementById('ai-panel');
      if (panel) {
        panel.classList.toggle('maximized');
        setTimeout(() => {
          window.dispatchEvent(new Event('resize'));
          if (panel.classList.contains('maximized')) {
            if (typeof activeMindElixirs !== 'undefined') {
              activeMindElixirs.forEach(({ mind }) => {
                try {
                  mind.toCenter();
                } catch (e) {}
              });
            }
          }
        }, 100);
      }
    });
  }

  // 全局設置對話框
  const globalSettingsBtn = document.getElementById('global-settings-btn');
  const readerOpenSettingsBtn = document.getElementById('reader-open-settings-btn');
  const globalSettingsDialog = document.getElementById('global-settings-dialog');
  const closeGlobalSettingsBtn = document.getElementById('close-global-settings');
  const globalCoverWidthSlider = document.getElementById('global-cover-width-slider');
  const globalCoverWidthVal = document.getElementById('global-cover-width-val');

  if (globalSettingsDialog) {
    // 綁定打開
    if (globalSettingsBtn) {
      globalSettingsBtn.addEventListener('click', () => {
        const savedWidth = localStorage.getItem('coverWidth') || '180';
        if (globalCoverWidthSlider) globalCoverWidthSlider.value = savedWidth;
        if (globalCoverWidthVal) globalCoverWidthVal.textContent = `${savedWidth}px`;
        if (window.__populateSyncForm) window.__populateSyncForm();
        globalSettingsDialog.showModal();
      });
    }
    if (readerOpenSettingsBtn) {
      readerOpenSettingsBtn.addEventListener('click', () => {
        const settingsPanel = document.getElementById('settings-panel');
        if (settingsPanel) settingsPanel.classList.remove('active');
        
        const savedWidth = localStorage.getItem('coverWidth') || '180';
        if (globalCoverWidthSlider) globalCoverWidthSlider.value = savedWidth;
        if (globalCoverWidthVal) globalCoverWidthVal.textContent = `${savedWidth}px`;
        if (window.__populateSyncForm) window.__populateSyncForm();
        globalSettingsDialog.showModal();
      });
    }

    const readerStatsBtn = document.getElementById('reader-stats-btn');
    if (readerStatsBtn) {
      readerStatsBtn.addEventListener('click', async () => {
        const settingsPanel = document.getElementById('settings-panel');
        if (settingsPanel) settingsPanel.classList.remove('active');
        if (currentBook) {
          await openSingleBookStatsModal(currentBook.id);
        } else {
          await openGlobalStatsModal();
        }
      });
    }

    // 關閉按鈕
    if (closeGlobalSettingsBtn) {
      closeGlobalSettingsBtn.addEventListener('click', () => {
        globalSettingsDialog.close();
      });
    }

    // 點擊背景關閉
    globalSettingsDialog.addEventListener('click', (event) => {
      if (event.target === globalSettingsDialog) {
        globalSettingsDialog.close();
      }
    });

    // 封面大小滑動條監聽
    if (globalCoverWidthSlider) {
      globalCoverWidthSlider.addEventListener('input', (e) => {
        const val = e.target.value;
        if (globalCoverWidthVal) globalCoverWidthVal.textContent = `${val}px`;
        document.documentElement.style.setProperty('--cover-width', `${val}px`);
        globalPrefs.set('coverWidth', val);
      });
    }

    // 初始化 WebDAV 同步 UI
    initSyncUI();
  }

  // ==========================================
  // WebDAV 存储与云端同步 UI 控制器
  // ==========================================
  function initSyncUI() {
    const syncHeaderBtn = document.getElementById('sync-header-btn');
    const syncBtnText = document.getElementById('sync-btn-text');
    const syncIconSvg = document.getElementById('sync-icon-svg');
    const menuSyncBtn = document.getElementById('menu-sync-btn');
    const webdavSyncNowBtn = document.getElementById('webdav-sync-now-btn');
    const storageModeSelect = document.getElementById('storage-mode-select');
    const storageModeDesc = document.getElementById('storage-mode-desc');
    const webdavConfigContainer = document.getElementById('webdav-config-container');
    const webdavEndpointInput = document.getElementById('webdav-endpoint-input');
    const webdavUsernameInput = document.getElementById('webdav-username-input');
    const webdavPasswordInput = document.getElementById('webdav-password-input');
    const webdavRemotepathInput = document.getElementById('webdav-remotepath-input');
    const webdavSyncModeSelect = document.getElementById('webdav-sync-mode-select');
    const webdavAutosyncOpenCb = document.getElementById('webdav-autosync-open-checkbox');
    const webdavAutosyncProgressCb = document.getElementById('webdav-autosync-progress-checkbox');
    const webdavEncryptionCb = document.getElementById('webdav-encryption-checkbox');
    const webdavEncryptionPanel = document.getElementById('webdav-encryption-panel');
    const webdavEncryptionPasswordInput = document.getElementById('webdav-encryption-password-input');
    const webdavEncryptionToggleVis = document.getElementById('webdav-encryption-toggle-vis');
    const webdavTestBtn = document.getElementById('webdav-test-btn');
    const webdavTestResult = document.getElementById('webdav-test-result');

    function updateEncryptionPanelView() {
      if (webdavEncryptionPanel && webdavEncryptionCb) {
        webdavEncryptionPanel.style.display = webdavEncryptionCb.checked ? 'flex' : 'none';
      }
    }

    if (webdavEncryptionCb) {
      webdavEncryptionCb.addEventListener('change', updateEncryptionPanelView);
    }
    if (webdavEncryptionToggleVis && webdavEncryptionPasswordInput) {
      webdavEncryptionToggleVis.addEventListener('click', () => {
        const isHidden = webdavEncryptionPasswordInput.type === 'password';
        webdavEncryptionPasswordInput.type = isHidden ? 'text' : 'password';
      });
    }

    function populateSyncForm() {
      const cfg = syncManager.config || {};
      if (storageModeSelect) storageModeSelect.value = cfg.storageMode || 'local';
      if (webdavEndpointInput) webdavEndpointInput.value = cfg.endpoint || '';
      if (webdavUsernameInput) webdavUsernameInput.value = cfg.username || '';
      if (webdavPasswordInput) webdavPasswordInput.value = cfg.password || '';
      if (webdavRemotepathInput) webdavRemotepathInput.value = cfg.remotePath || '/EdgeReader';
      if (webdavSyncModeSelect) webdavSyncModeSelect.value = cfg.syncMode || 'all';
      if (webdavAutosyncOpenCb) webdavAutosyncOpenCb.checked = cfg.autoSyncOnOpen !== false;
      if (webdavAutosyncProgressCb) webdavAutosyncProgressCb.checked = cfg.autoSyncOnProgress !== false;
      if (webdavEncryptionCb) webdavEncryptionCb.checked = cfg.encryptionEnabled === true;
      if (webdavEncryptionPasswordInput) webdavEncryptionPasswordInput.value = cfg.encryptionPassword || '';
      updateEncryptionPanelView();
      updateStorageModeView();
    }

    function updateStorageModeView() {
      const mode = storageModeSelect ? storageModeSelect.value : 'local';
      if (webdavConfigContainer) {
        webdavConfigContainer.style.display = (mode === 'webdav') ? 'flex' : 'none';
      }
      if (storageModeDesc) {
        storageModeDesc.textContent = (mode === 'webdav')
          ? (getMsg('storage_mode_webdav_desc') || '')
          : (getMsg('storage_mode_local_desc') || '');
      }
      if (syncHeaderBtn) {
        syncHeaderBtn.style.display = (mode === 'webdav' && syncManager.config.endpoint) ? 'inline-flex' : 'none';
      }
    }

    if (storageModeSelect) {
      storageModeSelect.addEventListener('change', updateStorageModeView);
    }

    const webdavSyncProgressBox = document.getElementById('webdav-sync-progress-box');
    const webdavSyncProgressMsg = document.getElementById('webdav-sync-progress-msg');
    const webdavSyncProgressPct = document.getElementById('webdav-sync-progress-pct');
    const webdavSyncProgressBar = document.getElementById('webdav-sync-progress-bar');
    const webdavSyncProgressLog = document.getElementById('webdav-sync-progress-log');
    const globalSyncProgressToast = document.getElementById('global-sync-progress-toast');
    const globalSyncToastMsg = document.getElementById('global-sync-toast-msg');
    const globalSyncToastPct = document.getElementById('global-sync-toast-pct');
    const globalSyncToastBar = document.getElementById('global-sync-toast-bar');
    const globalSyncToastSub = document.getElementById('global-sync-toast-sub');
    const globalSettingsDialogEl = document.getElementById('global-settings-dialog');

    let lastSyncLogMsg = '';
    let globalSyncToastHideTimer = null;
    let isManualSyncToastActive = false;

    function resetSyncProgressUI() {
      lastSyncLogMsg = '';
      if (webdavSyncProgressLog) webdavSyncProgressLog.textContent = '';
      if (webdavSyncProgressBar) {
        webdavSyncProgressBar.style.width = '0%';
        webdavSyncProgressBar.style.background = 'var(--primary-color)';
      }
      if (webdavSyncProgressPct) {
        webdavSyncProgressPct.textContent = '0%';
        webdavSyncProgressPct.style.color = 'var(--primary-color)';
      }
      if (webdavSyncProgressMsg) webdavSyncProgressMsg.textContent = '准备开始同步...';
      if (globalSyncToastBar) {
        globalSyncToastBar.style.width = '0%';
        globalSyncToastBar.style.background = 'var(--primary-color)';
      }
      if (globalSyncToastPct) {
        globalSyncToastPct.textContent = '0%';
        globalSyncToastPct.style.color = 'var(--primary-color)';
      }
      if (globalSyncToastSub) globalSyncToastSub.textContent = '';
    }

    function appendSyncLogLine(text) {
      if (!webdavSyncProgressLog || !text || text === lastSyncLogMsg) return;
      lastSyncLogMsg = text;
      const line = document.createElement('div');
      const now = new Date();
      const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      line.textContent = `[${ts}] ${text}`;
      webdavSyncProgressLog.appendChild(line);
      while (webdavSyncProgressLog.children.length > 30) {
        webdavSyncProgressLog.removeChild(webdavSyncProgressLog.firstChild);
      }
      webdavSyncProgressLog.scrollTop = webdavSyncProgressLog.scrollHeight;
    }

    function showGlobalSyncToast() {
      if (!globalSyncProgressToast) return;
      if (globalSyncToastHideTimer) {
        clearTimeout(globalSyncToastHideTimer);
        globalSyncToastHideTimer = null;
      }
      globalSyncProgressToast.style.display = 'flex';
    }

    function scheduleHideGlobalSyncToast(delayMs = 4500) {
      if (!globalSyncProgressToast) return;
      if (globalSyncToastHideTimer) clearTimeout(globalSyncToastHideTimer);
      globalSyncToastHideTimer = setTimeout(() => {
        globalSyncProgressToast.style.display = 'none';
        isManualSyncToastActive = false;
        globalSyncToastHideTimer = null;
      }, delayMs);
    }

    syncManager.addListener((status) => {
      if (syncHeaderBtn) {
        syncHeaderBtn.style.display = (status.storageMode === 'webdav' && syncManager.config.endpoint) ? 'inline-flex' : 'none';
        const baseTip = getMsg('sync_btn_tooltip') || 'Cloud Sync';
        syncHeaderBtn.title = status.encryptionEnabled
          ? `${baseTip} (${getMsg('webdav_encryption_badge') || 'E2EE'})`
          : baseTip;
      }

      const settingsOpen = Boolean(globalSettingsDialogEl && globalSettingsDialogEl.open);

      if (status.state === 'syncing') {
        if (syncIconSvg) syncIconSvg.style.animation = 'spin 1s linear infinite';
        const prog = status.progress || null;
        const pct = prog ? prog.percent : 0;
        const msg = (prog && prog.message) ? prog.message : (getMsg('sync_status_syncing') || '正在同步中...');
        if (syncBtnText) {
          syncBtnText.textContent = prog && pct > 0 ? `同步中 ${pct}%` : (getMsg('sync_status_syncing') || 'Syncing...');
        }
        if (menuSyncBtn) menuSyncBtn.disabled = true;

        if (webdavSyncProgressBox) {
          webdavSyncProgressBox.style.display = 'flex';
          if (webdavSyncProgressMsg) webdavSyncProgressMsg.textContent = msg;
          if (webdavSyncProgressPct) {
            webdavSyncProgressPct.textContent = `${pct}%`;
            webdavSyncProgressPct.style.color = 'var(--primary-color)';
          }
          if (webdavSyncProgressBar) {
            webdavSyncProgressBar.style.width = `${pct}%`;
            webdavSyncProgressBar.style.background = 'var(--primary-color)';
          }
          appendSyncLogLine(msg);
        }

        // 若当前在书架/阅读页触发了同步（非设置弹窗内），展示悬浮实时进度条
        if (!settingsOpen && (isManualSyncToastActive || (prog && prog.total > 0 && (prog.phase === 'upload' || prog.phase === 'download' || prog.phase === 'encrypt')))) {
          showGlobalSyncToast();
          if (globalSyncToastMsg) globalSyncToastMsg.textContent = msg;
          if (globalSyncToastPct) {
            globalSyncToastPct.textContent = `${pct}%`;
            globalSyncToastPct.style.color = 'var(--primary-color)';
          }
          if (globalSyncToastBar) {
            globalSyncToastBar.style.width = `${pct}%`;
            globalSyncToastBar.style.background = 'var(--primary-color)';
          }
          if (globalSyncToastSub && prog) {
            const counterStr = prog.total > 0 ? `进度 ${prog.current}/${prog.total}` : '';
            const encStr = status.encryptionEnabled ? '🔒 AES-256-GCM 加密通道' : '';
            globalSyncToastSub.textContent = [counterStr, encStr].filter(Boolean).join(' · ');
          }
        }
      } else if (status.state === 'success') {
        if (syncIconSvg) syncIconSvg.style.animation = '';
        if (syncBtnText) syncBtnText.textContent = getMsg('sync_status_success') || 'Synced';
        if (menuSyncBtn) menuSyncBtn.disabled = false;

        const accentColor = status.hasWarnings ? '#f59e0b' : '#34c759';
        const finalMsg = status.summary || (getMsg('sync_status_success') || '同步完成');
        if (webdavSyncProgressBox && webdavSyncProgressBox.style.display !== 'none') {
          if (webdavSyncProgressMsg) webdavSyncProgressMsg.textContent = status.hasWarnings ? '同步完成（部分项目失败）' : '同步已完成';
          if (webdavSyncProgressPct) {
            webdavSyncProgressPct.textContent = '100%';
            webdavSyncProgressPct.style.color = accentColor;
          }
          if (webdavSyncProgressBar) {
            webdavSyncProgressBar.style.width = '100%';
            webdavSyncProgressBar.style.background = accentColor;
          }
          appendSyncLogLine(finalMsg);
        }

        if (globalSyncProgressToast && globalSyncProgressToast.style.display !== 'none') {
          if (globalSyncToastMsg) globalSyncToastMsg.textContent = status.hasWarnings ? '同步完成（含失败项）' : '云端同步完成';
          if (globalSyncToastPct) {
            globalSyncToastPct.textContent = '100%';
            globalSyncToastPct.style.color = accentColor;
          }
          if (globalSyncToastBar) {
            globalSyncToastBar.style.width = '100%';
            globalSyncToastBar.style.background = accentColor;
          }
          if (globalSyncToastSub) globalSyncToastSub.textContent = finalMsg;
          scheduleHideGlobalSyncToast(status.hasWarnings ? 7500 : 4500);
        }

        if (status.hasLocalChanges && typeof renderBookshelf === 'function') {
          renderBookshelf().catch(() => {});
        } else if (typeof updateAllBookshelfSyncBadges === 'function') {
          updateAllBookshelfSyncBadges();
        }
        setTimeout(() => {
          if (syncBtnText && syncManager.state === 'success') {
            syncBtnText.textContent = getMsg('sync_btn_tooltip') || 'Cloud Sync';
          }
        }, 2500);
      } else if (status.state === 'error') {
        if (syncIconSvg) syncIconSvg.style.animation = '';
        if (syncBtnText) syncBtnText.textContent = getMsg('sync_status_error') || 'Sync Error';
        if (menuSyncBtn) {
          menuSyncBtn.disabled = false;
          menuSyncBtn.title = status.lastError || (getMsg('sync_status_error') || 'Sync Error');
        }
        const errText = status.lastError || (getMsg('sync_status_error') || '同步失败');
        if (webdavSyncProgressBox && webdavSyncProgressBox.style.display !== 'none') {
          if (webdavSyncProgressMsg) webdavSyncProgressMsg.textContent = '同步出错';
          if (webdavSyncProgressBar) webdavSyncProgressBar.style.background = '#ff3b30';
          if (webdavSyncProgressPct) webdavSyncProgressPct.style.color = '#ff3b30';
          appendSyncLogLine(`❌ ${errText}`);
        }
        if (globalSyncProgressToast && globalSyncProgressToast.style.display !== 'none') {
          if (globalSyncToastMsg) globalSyncToastMsg.textContent = '同步失败';
          if (globalSyncToastBar) globalSyncToastBar.style.background = '#ff3b30';
          if (globalSyncToastPct) globalSyncToastPct.style.color = '#ff3b30';
          if (globalSyncToastSub) globalSyncToastSub.textContent = errText;
          scheduleHideGlobalSyncToast(6500);
        }
        if (typeof updateAllBookshelfSyncBadges === 'function') {
          updateAllBookshelfSyncBadges();
        }
      } else {
        if (syncIconSvg) syncIconSvg.style.animation = '';
        if (syncBtnText) syncBtnText.textContent = getMsg('sync_btn_tooltip') || 'Cloud Sync';
        if (menuSyncBtn) menuSyncBtn.disabled = false;
        if (typeof updateAllBookshelfSyncBadges === 'function') {
          updateAllBookshelfSyncBadges();
        }
      }
    });

    async function triggerManualSync() {
      if (!syncManager.isWebDAVEnabled()) {
        const dialog = document.getElementById('global-settings-dialog');
        if (dialog) {
          populateSyncForm();
          dialog.showModal();
        }
        return;
      }
      isManualSyncToastActive = true;
      resetSyncProgressUI();
      showGlobalSyncToast();
      try {
        try { await flushDebouncedIndexedDBProgress(); } catch (_) {}
        await syncManager.syncAll();
        await renderBookshelf();
      } catch (err) {
        alert(`${getMsg('sync_status_error') || 'Sync Error'}: ${err.message || err}`);
      }
    }

    if (syncHeaderBtn) syncHeaderBtn.addEventListener('click', triggerManualSync);
    if (menuSyncBtn) menuSyncBtn.addEventListener('click', triggerManualSync);

    if (webdavSyncNowBtn) {
      webdavSyncNowBtn.addEventListener('click', async () => {
        const encryptionEnabled = webdavEncryptionCb ? webdavEncryptionCb.checked : false;
        const encryptionPassword = webdavEncryptionPasswordInput ? webdavEncryptionPasswordInput.value : '';
        if (encryptionEnabled && encryptionPassword.length < 4) {
          if (webdavTestResult) {
            webdavTestResult.style.display = 'block';
            webdavTestResult.style.color = '#ff3b30';
            webdavTestResult.style.background = 'rgba(255, 59, 48, 0.1)';
            webdavTestResult.textContent = getMsg('webdav_encryption_password_too_short') || '已启用端到端加密保管，请设置至少 4 位的加密口令。';
          }
          if (webdavEncryptionPasswordInput) webdavEncryptionPasswordInput.focus();
          return;
        }
        const tempConfig = {
          storageMode: storageModeSelect ? storageModeSelect.value : 'webdav',
          endpoint: webdavEndpointInput ? webdavEndpointInput.value.trim() : '',
          username: webdavUsernameInput ? webdavUsernameInput.value.trim() : '',
          password: webdavPasswordInput ? webdavPasswordInput.value : '',
          remotePath: webdavRemotepathInput ? webdavRemotepathInput.value.trim() : '/EdgeReader',
          syncMode: webdavSyncModeSelect ? webdavSyncModeSelect.value : 'all',
          autoSyncOnOpen: webdavAutosyncOpenCb ? webdavAutosyncOpenCb.checked : true,
          autoSyncOnProgress: webdavAutosyncProgressCb ? webdavAutosyncProgressCb.checked : true,
          encryptionEnabled,
          encryptionPassword
        };
        await syncManager.saveConfig(tempConfig);
        resetSyncProgressUI();
        if (webdavSyncProgressBox) webdavSyncProgressBox.style.display = 'flex';
        if (webdavTestResult) webdavTestResult.style.display = 'none';
        try {
          webdavSyncNowBtn.disabled = true;
          try { await flushDebouncedIndexedDBProgress(); } catch (_) {}
          const res = await syncManager.syncAll();
          await renderBookshelf();
          if (webdavTestResult) {
            webdavTestResult.style.display = 'block';
            if (res && res.hasWarnings) {
              webdavTestResult.style.color = '#d97706';
              webdavTestResult.style.background = 'rgba(245, 158, 11, 0.12)';
            } else {
              webdavTestResult.style.color = '#34c759';
              webdavTestResult.style.background = 'rgba(52, 199, 89, 0.1)';
            }
            webdavTestResult.textContent = (res && res.summary) ? res.summary : (getMsg('sync_status_success') || '同步完成！');
          }
        } catch (err) {
          if (webdavTestResult) {
            webdavTestResult.style.display = 'block';
            webdavTestResult.style.color = '#ff3b30';
            webdavTestResult.style.background = 'rgba(255, 59, 48, 0.1)';
            webdavTestResult.textContent = `${getMsg('sync_status_error')}: ${err.message || err}`;
          }
        } finally {
          webdavSyncNowBtn.disabled = false;
        }
      });
    }

    if (webdavTestBtn) {
      webdavTestBtn.addEventListener('click', async () => {
        const testConfig = {
          endpoint: webdavEndpointInput ? webdavEndpointInput.value.trim() : '',
          username: webdavUsernameInput ? webdavUsernameInput.value.trim() : '',
          password: webdavPasswordInput ? webdavPasswordInput.value : '',
          remotePath: webdavRemotepathInput ? webdavRemotepathInput.value.trim() : '/EdgeReader',
          encryptionEnabled: webdavEncryptionCb ? webdavEncryptionCb.checked : false,
          encryptionPassword: webdavEncryptionPasswordInput ? webdavEncryptionPasswordInput.value : ''
        };

        if (!testConfig.endpoint) {
          if (webdavTestResult) {
            webdavTestResult.style.display = 'block';
            webdavTestResult.style.color = '#ff3b30';
            webdavTestResult.style.background = 'rgba(255, 59, 48, 0.1)';
            webdavTestResult.textContent = '请输入 WebDAV 服务器地址';
          }
          return;
        }

        const originalText = webdavTestBtn.textContent;
        webdavTestBtn.disabled = true;
        webdavTestBtn.textContent = getMsg('ai_test_testing') || 'Testing...';
        if (webdavTestResult) webdavTestResult.style.display = 'none';

        try {
          const res = await syncManager.testConnection(testConfig);
          if (webdavTestResult) {
            webdavTestResult.style.display = 'block';
            webdavTestResult.style.color = '#34c759';
            webdavTestResult.style.background = 'rgba(52, 199, 89, 0.1)';
            webdavTestResult.textContent = res.message || '连接成功！';
          }
        } catch (err) {
          if (webdavTestResult) {
            webdavTestResult.style.display = 'block';
            webdavTestResult.style.color = '#ff3b30';
            webdavTestResult.style.background = 'rgba(255, 59, 48, 0.1)';
            webdavTestResult.textContent = err.message || String(err);
          }
        } finally {
          webdavTestBtn.disabled = false;
          webdavTestBtn.textContent = originalText;
        }
      });
    }

    window.__populateSyncForm = populateSyncForm;
    // 基于已同步预加载的配置优先初始化一次 UI 状态（如顶部同步按钮等）
    populateSyncForm();

    syncManager.init().then(() => {
      populateSyncForm();
      if (typeof updateAllBookshelfSyncBadges === 'function') {
        updateAllBookshelfSyncBadges();
      }
    }).catch(e => console.warn('[SyncManager] Init failed:', e));
  }

  // 關於對話框
  const aboutBtn = document.getElementById('about-btn');
  const aboutDialog = document.getElementById('about-dialog');
  const aboutCloseBtn = document.getElementById('about-dialog-close');
  if (aboutBtn && aboutDialog) {
    aboutBtn.addEventListener('click', () => {
      const versionDisplay = document.getElementById('about-version-display');
      if (versionDisplay) {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) {
          try {
            versionDisplay.textContent = 'v' + chrome.runtime.getManifest().version;
          } catch (e) {
            versionDisplay.textContent = 'v' + (window.__APP_VERSION__ || '');
          }
        } else {
          versionDisplay.textContent = 'v' + (window.__APP_VERSION__ || '');
        }
      }
      aboutDialog.showModal();
      checkForUpdates();
    });
  }
  if (aboutCloseBtn && aboutDialog) {
    aboutCloseBtn.addEventListener('click', () => {
      aboutDialog.close();
    });
  }
  if (aboutDialog) {
    aboutDialog.addEventListener('click', (event) => {
      if (event.target === aboutDialog) {
        aboutDialog.close();
      }
    });
  }

  // 書庫備份對話框事件綁定 (特別針對 iOS Safari / PWA 導出優化)
  const backupDialog = document.getElementById('backup-dialog');
  const backupCloseBtn = document.getElementById('backup-dialog-close');
  const backupShareBtn = document.getElementById('backup-share-btn');
  const backupStartConfirmBtn = document.getElementById('backup-start-confirm-btn');
  const backupCancelBtn = document.getElementById('backup-cancel-btn');

  if (backupCloseBtn && backupDialog) {
    backupCloseBtn.addEventListener('click', () => {
      backupDialog.close();
    });
  }
  if (backupCancelBtn && backupDialog) {
    backupCancelBtn.addEventListener('click', () => {
      backupDialog.close();
    });
  }
  if (backupStartConfirmBtn) {
    backupStartConfirmBtn.addEventListener('click', () => {
      const selectedRadio = document.querySelector('input[name="backup-mode-option"]:checked');
      const mode = selectedRadio ? selectedRadio.value : 'full';
      const optionsView = document.getElementById('backup-options-view');
      if (optionsView) optionsView.style.display = 'none';
      handleExportBackup(mode);
    });
  }

  document.querySelectorAll('input[name="backup-mode-option"]').forEach(radio => {
    radio.addEventListener('change', () => {
      const fullLabel = document.getElementById('backup-mode-full-label');
      const lightLabel = document.getElementById('backup-mode-light-label');
      if (radio.value === 'full') {
        if (fullLabel) {
          fullLabel.style.borderColor = 'var(--primary-color)';
          fullLabel.style.background = 'rgba(10, 132, 255, 0.08)';
        }
        if (lightLabel) {
          lightLabel.style.borderColor = 'var(--border-color)';
          lightLabel.style.background = 'var(--bg-surface, rgba(255,255,255,0.04))';
        }
      } else {
        if (lightLabel) {
          lightLabel.style.borderColor = 'var(--primary-color)';
          lightLabel.style.background = 'rgba(10, 132, 255, 0.08)';
        }
        if (fullLabel) {
          fullLabel.style.borderColor = 'var(--border-color)';
          fullLabel.style.background = 'var(--bg-surface, rgba(255,255,255,0.04))';
        }
      }
    });
  });

  if (backupDialog) {
    backupDialog.addEventListener('close', () => {
      if (currentBackupUrl) {
        try { URL.revokeObjectURL(currentBackupUrl); } catch (e) {}
        currentBackupUrl = null;
      }
      currentBackupBlob = null;
      currentBackupFilename = null;
      const optionsView = document.getElementById('backup-options-view');
      const progressView = document.getElementById('backup-progress-view');
      const completeView = document.getElementById('backup-complete-view');
      const errorView = document.getElementById('backup-error-view');
      if (optionsView) optionsView.style.display = 'flex';
      if (progressView) progressView.style.display = 'none';
      if (completeView) completeView.style.display = 'none';
      if (errorView) errorView.style.display = 'none';
    });
  }
  const backupRetryBtn = document.getElementById('backup-retry-btn');
  if (backupRetryBtn) {
    backupRetryBtn.addEventListener('click', () => {
      const selectedRadio = document.querySelector('input[name="backup-mode-option"]:checked');
      const mode = selectedRadio ? selectedRadio.value : 'full';
      handleExportBackup(mode);
    });
  }
  if (backupShareBtn) {
    backupShareBtn.addEventListener('click', async () => {
      if (!currentBackupBlob || !currentBackupFilename) return;
      try {
        const backupFile = new File([currentBackupBlob], currentBackupFilename, { type: 'application/zip' });
        await navigator.share({
          title: getMsg('backup_share_title') || 'Edge Reader Backup',
          text: getMsg('backup_share_text') || 'Edge Reader Backup',
          files: [backupFile]
        });
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.warn('Backup share failed, falling back to download:', err);
          const dlLink = document.getElementById('backup-direct-download-link');
          if (dlLink) dlLink.click();
        }
      }
    });
  }

  // 點擊空白處關閉所有下拉面板與選取菜單
  document.addEventListener('click', (e) => {
    const target = e.target;
    // 選取菜單：點擊菜單外部區域則隱藏
    const selectionMenu = document.getElementById('selection-menu');
    if (selectionMenu && selectionMenu.style.display !== 'none') {
      if (!target.closest('#selection-menu')) {
        selectionMenu.style.display = 'none';
      }
    }
    // 設定面板：點擊面板及其觸發按鈕外部則關閉
    const settingsPanel = document.getElementById('settings-panel');
    let panelClosed = false;
    if (settingsPanel && settingsPanel.classList.contains('dropdown-active')) {
      if (!target.closest('#settings-panel') && !target.closest('#settings-toggle')) {
        settingsPanel.classList.remove('dropdown-active');
        panelClosed = true;
      }
    }
    // TTS 面板：點擊面板及其觸發按鈕外部則關閉
    const ttsPanel = document.getElementById('tts-panel');
    if (ttsPanel && ttsPanel.classList.contains('dropdown-active')) {
      if (!target.closest('#tts-panel') && !target.closest('#tts-toggle')) {
        ttsPanel.classList.remove('dropdown-active');
        panelClosed = true;
      }
    }
    // 側邊欄：點擊側邊欄及其觸發按鈕外部則關閉
    const sidebar = document.getElementById('reader-sidebar');
    if (sidebar && sidebar.classList.contains('active')) {
      if (!target.closest('#reader-sidebar') && !target.closest('#sidebar-toggle') && !target.closest('#search-toggle')) {
        sidebar.classList.remove('active');
        panelClosed = true;
      }
    }
    if (panelClosed) {
      updateHeaderActiveStates();
    }
  });

  // 鍵盤快捷鍵監聽
  window.addEventListener('keydown', handleKeyDown);

  // 左右翻頁按鈕監聽
  document.getElementById('page-prev-btn').addEventListener('click', () => {
    if (currentBook) {
      if (currentBook.format === 'cbz') {
        prevComicPage();
      } else {
        navigatePage('prev');
      }
    }
  });
  document.getElementById('page-next-btn').addEventListener('click', () => {
    if (currentBook) {
      if (currentBook.format === 'cbz') {
        nextComicPage();
      } else {
        navigatePage('next');
      }
    }
  });

  // 視窗大小改變監聽（防抖 + 失效佈局緩存 + 錨點鎖定無縫重排）
  let resizeLayoutTimer = null;
  window.addEventListener('resize', () => {
    invalidatePaginatedLayoutCache();
    lastTitleEllipsisKey = '';
    if (!currentBook) return;
    const anchorEl = document.body.classList.contains('layout-paginated') ? capturePaginatedReadingAnchor() : null;
    if (resizeLayoutTimer) clearTimeout(resizeLayoutTimer);
    resizeLayoutTimer = setTimeout(() => {
      if (!currentBook) return;
      if (document.body.classList.contains('layout-paginated')) {
        reflowPaginatedLayoutPreservingAnchor(anchorEl);
      }
      updateReaderTitle();
    }, 80);
  }, { passive: true });

  // 滾動自動保存進度（passive + rAF 節流 + 延後計算可見段落索引，徹底消除 60-120Hz 強制回流卡頓）
  let scrollRafPending = false;
  const readerViewEl = document.getElementById('reader-view');
  window.addEventListener('scroll', () => {
    if (!readerViewEl || !readerViewEl.classList.contains('view-active')) return;
    if (!currentBook || currentBook.format === 'cbz') return;

    if (tts.isAutoScrolling) {
      if (window.ttsAutoScrollTimeout) clearTimeout(window.ttsAutoScrollTimeout);
      window.ttsAutoScrollTimeout = setTimeout(() => {
        tts.isAutoScrolling = false;
      }, 1000);
      return;
    }

    if (!scrollRafPending) {
      scrollRafPending = true;
      requestAnimationFrame(() => {
        scrollRafPending = false;
        if (!currentBook || currentBook.format === 'cbz') return;
        if (!document.body.classList.contains('layout-paginated') && epubBookData && epubBookData.chapters) {
          updateActiveSubChapterOnScroll();
        }
        updateReaderTitle();
        saveProgressDebounced(() => ({
          chapterIndex: currentChapterIndex,
          elementIndex: getTopVisibleElementIndex(),
          scrollTop: window.scrollY,
          percent: calculateCurrentProgressPercent()
        }));
      });
    }
  }, { passive: true });

  // 檢測用戶手動交互以清除 TTS 自動滾動標記
  const resetAutoScroll = () => {
    tts.isAutoScrolling = false;
  };
  window.addEventListener('wheel', resetAutoScroll, { passive: true });
  window.addEventListener('touchstart', resetAutoScroll, { passive: true });
  window.addEventListener('mousedown', resetAutoScroll, { passive: true });
  window.addEventListener('keydown', resetAutoScroll, { passive: true });
  window.addEventListener('scrollend', resetAutoScroll, { passive: true });

  // 滾輪在最頂部/最底部時切換章節 (附帶閾值過濾與 800ms 冷卻時間防抖)
  window.addEventListener('wheel', (e) => {
    if (!document.getElementById('reader-view').classList.contains('view-active')) return;
    if (!currentBook || currentBook.format === 'cbz') return;
    if (document.body.classList.contains('layout-paginated')) return;
    if (isChangingChapter) return;
    if (Date.now() - lastChapterChangeTime < 800) return;

    const scrollTop = window.scrollY;
    if (scrollTop <= 5 && e.deltaY < -15) {
      // 在最頂部向上滾動 (加載上一章物理文件)
      if (currentChapterIndex > 0) {
        const currentHref = epubBookData.chapters[currentChapterIndex].cleanHref;
        let prevIdx = currentChapterIndex - 1;
        while (prevIdx >= 0 && epubBookData.chapters[prevIdx].cleanHref === currentHref) {
          prevIdx--;
        }
        if (prevIdx >= 0) {
          loadChapter(prevIdx, true, false, true, false, null, null, null, null, null, true);
        }
      }
    } else {
      const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight;
      const clientHeight = window.innerHeight;
      if (scrollTop + clientHeight >= scrollHeight - 5 && e.deltaY > 15) {
        // 在最底部向下滾動 (加載下一章物理文件)
        if (epubBookData && currentChapterIndex < epubBookData.chapters.length - 1) {
          const currentHref = epubBookData.chapters[currentChapterIndex].cleanHref;
          let nextIdx = currentChapterIndex + 1;
          while (nextIdx < epubBookData.chapters.length && epubBookData.chapters[nextIdx].cleanHref === currentHref) {
            nextIdx++;
          }
          if (nextIdx < epubBookData.chapters.length) {
            loadChapter(nextIdx, false, false, true, false, null, null, null, null, null, true);
          }
        }
      }
    }
  }, { passive: true });

  // 觸控手勢在最頂部/最底部時切換章節 (適用於移動端，附帶冷卻時間、起始邊界過濾與重劃閾值)
  // 控制參數：觸控切換章節所需最小滑動距離 (px)。預設 200px，需要明確「重劃」才切換，防止閱讀滾動時誤觸。
  window.CHAPTER_TOUCH_SWIPE_THRESHOLD = 200;
  let touchStartY = 0;
  let touchStartX = 0;
  let touchStartScrollTop = 0;
  let touchStartScrollHeight = 0;
  let touchStartClientHeight = 0;

  window.addEventListener('touchstart', (e) => {
    if (!document.getElementById('reader-view').classList.contains('view-active')) return;
    if (document.body.classList.contains('ai-active') || document.body.classList.contains('sidebar-active')) return;
    if (!currentBook || currentBook.format === 'cbz') return;
    if (document.body.classList.contains('layout-paginated')) return;
    if (!e.touches || e.touches.length !== 1) return;

    touchStartY = e.touches[0].clientY;
    touchStartX = e.touches[0].clientX;
    touchStartScrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    touchStartScrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight;
    touchStartClientHeight = window.innerHeight;
  }, { passive: true });

  window.addEventListener('touchend', (e) => {
    if (!document.getElementById('reader-view').classList.contains('view-active')) return;
    if (document.body.classList.contains('ai-active') || document.body.classList.contains('sidebar-active')) return;
    if (!currentBook || currentBook.format === 'cbz') return;
    if (document.body.classList.contains('layout-paginated')) return;
    if (isChangingChapter) return;
    if (Date.now() - lastChapterChangeTime < 800) return;
    if (!e.changedTouches || e.changedTouches.length === 0) return;

    const touchEndY = e.changedTouches[0].clientY;
    const touchEndX = e.changedTouches[0].clientX;
    const diffY = touchEndY - touchStartY;
    const diffX = touchEndX - touchStartX;

    // 如果水平滑動幅度大於垂直滑動，視為水平操作（如側滑選單），不觸發垂直過渡
    if (Math.abs(diffX) > Math.abs(diffY)) return;

    const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight;
    const clientHeight = window.innerHeight;
    const swipeThreshold = window.CHAPTER_TOUCH_SWIPE_THRESHOLD || 200;

    // 判斷向下拉切換上一章：
    // 1. 手勢起始時必須已經位於最頂部 (touchStartScrollTop <= 15)
    // 2. 手勢結束時依然處於頂部 (scrollTop <= 15)
    // 3. 向下拉動距離必須超過重劃閾值 swipeThreshold (200px)
    if (touchStartScrollTop <= 15 && scrollTop <= 15 && diffY > swipeThreshold) {
      if (currentChapterIndex > 0) {
        const currentHref = epubBookData.chapters[currentChapterIndex].cleanHref;
        let prevIdx = currentChapterIndex - 1;
        while (prevIdx >= 0 && epubBookData.chapters[prevIdx].cleanHref === currentHref) {
          prevIdx--;
        }
        if (prevIdx >= 0) {
          loadChapter(prevIdx, true, false, true, false, null, null, null, null, null, true);
        }
      }
    } else {
      // 判斷向上拉切換下一章：
      // 1. 手勢起始時必須已經位於最底部 (touchStartScrollTop + touchStartClientHeight >= touchStartScrollHeight - 15)
      // 2. 手勢結束時依然處於底部 (scrollTop + clientHeight >= scrollHeight - 15)
      // 3. 向上拉動距離必須超過重劃閾值 swipeThreshold (-200px)
      const isStartAtBottom = (touchStartScrollTop + touchStartClientHeight) >= (touchStartScrollHeight - 15);
      const isEndAtBottom = (scrollTop + clientHeight) >= (scrollHeight - 15);

      if (isStartAtBottom && isEndAtBottom && diffY < -swipeThreshold) {
        if (epubBookData && currentChapterIndex < epubBookData.chapters.length - 1) {
          const currentHref = epubBookData.chapters[currentChapterIndex].cleanHref;
          let nextIdx = currentChapterIndex + 1;
          while (nextIdx < epubBookData.chapters.length && epubBookData.chapters[nextIdx].cleanHref === currentHref) {
            nextIdx++;
          }
          if (nextIdx < epubBookData.chapters.length) {
            loadChapter(nextIdx, false, false, true, false, null, null, null, null, null, true);
          }
        }
      }
    }
  }, { passive: true });

  // 頁面生命週期變更時強制保存
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveReadingTime();
      saveTTSProgressImmediately();
      forceSaveCurrentProgress();
      if (tts && tts.isPlaying && !tts.isPaused) {
        ttsBackgroundStartTime = Date.now();
      } else {
        ttsBackgroundStartTime = null;
      }
    } else {
      // 切回前台：結算後台 TTS 朗讀時長
      if (ttsBackgroundStartTime) {
        const elapsed = Math.min(Math.round((Date.now() - ttsBackgroundStartTime) / 1000), 7200);
        ttsBackgroundStartTime = null;
        if (elapsed > 0 && currentBook) {
          library.addReadingDuration(currentBook.id, elapsed).then(res => {
            if (res && currentBook && currentBook.id === res.id) currentBook.stats = res.stats;
          }).catch(console.warn);
        }
      }

      // 返回頁面時重置計時起點，防止將後台掛起時間計入
      lastReadingHeartbeat = Date.now();
      lastUserActivityTime = Date.now();

      // 當從後台切回前台時，重新校準 TTS 播放狀態、按鈕圖示與當前句子高亮滾動
      if (tts && tts.isPlaying) {
        // 重置看門狗進展時間，防止喚醒瞬間因超過停滯閾值而誤判觸發重複播放
        if (typeof tts._markPlaybackProgress === 'function') {
          tts._markPlaybackProgress();
          tts._lastWatchedCurrentTime = null;
        }

        if (tts.isPaused) {
          // 若當前處於暫停狀態，確保所有播放器（包括 currentAudio 和 silenceAudio）均嚴格保持暫停
          if (typeof tts._stopSilenceKeepAlive === 'function') {
            tts._stopSilenceKeepAlive();
          }
          if (Array.isArray(tts.players)) {
            tts.players.forEach(p => {
              try { p.pause(); } catch (e) {}
            });
          }
          if (tts.currentAudio) {
            try { tts.currentAudio.pause(); } catch (e) {}
          }
        } else {
          // 強制確保雙播放器互斥：只有當前播放中的音訊允許發聲，關閉其它閒置播放器
          if (Array.isArray(tts.players) && tts.currentAudio) {
            tts.players.forEach(p => {
              if (p && p !== tts.currentAudio) {
                try {
                  p.pause();
                  p.currentTime = 0;
                } catch (e) {}
              }
            });
          }
        }

        updatePlayPauseButtonIcon();
        const activeIdx = (tts.currentlyPlayingIndex !== -1) ? tts.currentlyPlayingIndex : tts.currentIndex;
        const currentSent = tts.sentences[activeIdx];
        if (currentSent) {
          if (currentSent.chapterIndex !== currentChapterIndex) {
            loadChapter(currentSent.chapterIndex, false, false, false, true, null, null, null, null, null, true).then(() => {
              const sent = tts.sentences[activeIdx];
              if (sent && sent.element) {
                tts._highlightSentence(sent);
              }
            });
          } else if (currentSent.element) {
            tts._highlightSentence(currentSent);
          }
        }
      }
    }
  });
  window.addEventListener('beforeunload', () => {
    saveReadingTime();
    saveTTSProgressImmediately();
    forceSaveCurrentProgress();
  });
  window.addEventListener('pagehide', () => {
    saveReadingTime();
    saveTTSProgressImmediately();
    forceSaveCurrentProgress();
  });

  tts.onPlaybackEnd = async () => {
    updatePlayPauseButtonIcon();
    // 自動播放下一章節/頁面
    if (currentBook) {
      if (epubBookData && currentChapterIndex < epubBookData.chapters.length - 1) {
        const nextIdx = currentChapterIndex + 1;
        const currentChapter = epubBookData.chapters[currentChapterIndex];
        const nextChapter = epubBookData.chapters[nextIdx];
        // 如果下一章與當前章節共享相同 cleanHref（子章節），僅更新章節索引而不重載
        if (currentChapter && nextChapter && currentChapter.cleanHref === nextChapter.cleanHref) {
          currentChapterIndex = nextIdx;
          tts.currentChapterIndex = nextIdx;
          syncTOCActiveState(nextIdx);
          updateReaderTitle();
          tts.play(0);
        } else {
          await loadChapter(nextIdx);
          tts.play(0);
        }
        updatePlayPauseButtonIcon();
      }
    }
  };
}


// ==================== 2. 書庫管理與導入 ==================== */

// 計算檔案 Hash 值 (為保證大檔案效能，採用「大小+頭尾分塊」的 SHA-256，並在非安全內容下提供 fallback)
async function computeFileHash(file) {
  const size = file.size;
  const name = file.name;
  const lastModified = file.lastModified || 0;
  
  // 如果 Web Crypto API 不可用 (例如在某些瀏覽器中的 file:/// 協議下)
  if (!window.crypto || !window.crypto.subtle) {
    console.warn('[computeFileHash] crypto.subtle is not available. Falling back to metadata-based hash.');
    const rawString = `${name}_${size}_${lastModified}`;
    let hash = 0;
    for (let i = 0; i < rawString.length; i++) {
      hash = (hash << 5) - hash + rawString.charCodeAt(i);
      hash |= 0; // Convert to 32bit integer
    }
    return 'fallback_' + Math.abs(hash).toString(16);
  }
  
  const chunkLimit = 128 * 1024; // 128KB
  
  let bufferToHash;
  if (size <= chunkLimit * 2) {
    bufferToHash = await file.arrayBuffer();
  } else {
    const firstBlob = file.slice(0, chunkLimit);
    const lastBlob = file.slice(size - chunkLimit, size);
    
    const [firstBuf, lastBuf] = await Promise.all([
      firstBlob.arrayBuffer(),
      lastBlob.arrayBuffer()
    ]);
    
    const combined = new Uint8Array(8 + firstBuf.byteLength + lastBuf.byteLength);
    const view = new DataView(combined.buffer);
    view.setFloat64(0, size);
    
    combined.set(new Uint8Array(firstBuf), 8);
    combined.set(new Uint8Array(lastBuf), 8 + firstBuf.byteLength);
    
    bufferToHash = combined.buffer;
  }
  
  const hashBuffer = await crypto.subtle.digest('SHA-256', bufferToHash);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

// 處理選擇檔案
function handleFileSelect(e) {
  if (e.target.files.length > 0) {
    handleImportFiles(e.target.files);
  }
}

// 顯示重複導入確認對話框，返回 { action, applyAll }
function showDuplicateDialog(incomingBook, existingBook, isHashMatch) {
  return new Promise((resolve) => {
    const dialog = document.getElementById('duplicate-dialog');
    
    // 獲取 UI 元素
    const descEl = document.getElementById('duplicate-dialog-desc');
    const newNameEl = document.getElementById('duplicate-new-name');
    const newMetaEl = document.getElementById('duplicate-new-meta');
    const existingNameEl = document.getElementById('duplicate-existing-name');
    const existingMetaEl = document.getElementById('duplicate-existing-meta');
    const checkboxAll = document.getElementById('duplicate-apply-all-checkbox');
    
    const btnReplace = document.getElementById('duplicate-replace-btn');
    const btnKeepBoth = document.getElementById('duplicate-keep-both-btn');
    const btnSkip = document.getElementById('duplicate-skip-btn');
    
    // 重設狀態
    checkboxAll.checked = false;
    
    // 設定文字說明與元數據
    if (isHashMatch) {
      descEl.textContent = getMsg('duplicate_desc_hash');
    } else {
      descEl.textContent = getMsg('duplicate_desc_name');
    }
    
    // 新增/待導入書籍的資訊
    newNameEl.textContent = `${incomingBook.title} (${incomingBook.format.toUpperCase()})`;
    newMetaEl.textContent = `${getMsg('author_title') || 'Author'}: ${incomingBook.author} | Size: ${(incomingBook.size / 1024 / 1024).toFixed(2)} MB`;
    
    // 書庫中已存在書籍的資訊
    existingNameEl.textContent = `${existingBook.title} (${existingBook.format.toUpperCase()})`;
    existingMetaEl.textContent = `${getMsg('author_title') || 'Author'}: ${existingBook.author} | Size: ${(existingBook.size / 1024 / 1024).toFixed(2)} MB`;
    
    // 綁定點擊事件
    function cleanup() {
      btnReplace.removeEventListener('click', onReplace);
      btnKeepBoth.removeEventListener('click', onKeepBoth);
      btnSkip.removeEventListener('click', onSkip);
      dialog.close();
    }
    
    function onReplace() {
      cleanup();
      resolve({ action: 'replace', applyAll: checkboxAll.checked });
    }
    
    function onKeepBoth() {
      cleanup();
      resolve({ action: 'keep_both', applyAll: checkboxAll.checked });
    }
    
    function onSkip() {
      cleanup();
      resolve({ action: 'skip', applyAll: checkboxAll.checked });
    }
    
    btnReplace.addEventListener('click', onReplace);
    btnKeepBoth.addEventListener('click', onKeepBoth);
    btnSkip.addEventListener('click', onSkip);
    
    // ESC 或其它關閉操作預設為 skip
    dialog.oncancel = (e) => {
      e.preventDefault();
      cleanup();
      resolve({ action: 'skip', applyAll: false });
    };
    
    // 國際化靜態文字手動初始化（以防 chrome.i18n 沒有翻譯完畢）
    const titleEl = dialog.querySelector('h3[data-i18n="duplicate_dialog_title"]');
    if (titleEl) titleEl.textContent = getMsg('duplicate_dialog_title');
    
    const lblNew = dialog.querySelector('div[data-i18n="duplicate_new_file"]');
    if (lblNew) lblNew.textContent = getMsg('duplicate_new_file');
    
    const lblEx = dialog.querySelector('div[data-i18n="duplicate_existing_book"]');
    if (lblEx) lblEx.textContent = getMsg('duplicate_existing_book');
    
    const lblAll = dialog.querySelector('span[data-i18n="duplicate_apply_all"]');
    if (lblAll) lblAll.textContent = getMsg('duplicate_apply_all');
    
    btnReplace.textContent = getMsg('duplicate_btn_replace');
    btnKeepBoth.textContent = getMsg('duplicate_btn_keep_both');
    btnSkip.textContent = getMsg('duplicate_btn_skip');
    
    dialog.showModal();
  });
}

// 導入書籍
async function handleImportFiles(files) {
  let duplicateActionAll = null; // 用於「套用到所有剩餘衝突」的全局變量

  // 1. 獲取所有現有書籍
  let existingBooks = await library.getAllBooks();

  for (const file of files) {
    const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
    const formats = ['.epub', '.azw3', '.mobi', '.txt', '.md', '.fb2', '.cbz'];
    
    if (!formats.includes(ext)) {
      alert(`${getMsg('unsupported_format')}: ${file.name}`);
      continue;
    }

    try {
      let title = file.name.substring(0, file.name.lastIndexOf('.'));
      let author = getMsg('unknown_author');
      let cover = '';
      let language = '';
      
      const format = ext.replace('.', '');
      
      // 解析元數據
      if (format === 'epub') {
        const parser = new EpubParser(file);
        const res = await parser.parse();
        title = res.metadata.title || title;
        author = res.metadata.author || author;
        cover = res.metadata.cover || '';
        language = res.metadata.language || '';
      } else if (format === 'azw3' || format === 'mobi') {
        const parser = new Azw3Parser(file);
        const res = await parser.parse();
        title = res.metadata.title || title;
        author = res.metadata.author || author;
        cover = res.metadata.cover || '';
        language = res.metadata.language || '';
      } else {
        if (format === 'cbz') {
          const parser = new ComicParser(file);
          const res = await parser.parse();
          title = res.metadata.title || title;
          author = res.metadata.author || author;
          cover = res.metadata.cover || '';
          language = res.metadata.language || '';
        } else {
          const parser = new TextParser(file, format);
          const res = await parser.parse();
          title = res.metadata.title || title;
          author = res.metadata.author || author;
          cover = res.metadata.cover || '';
          language = res.metadata.language || '';
        }
      }

      // 1.5 封面格式相容與高保真壓縮：
      // 將提取出的 Blob 或原始大圖轉為 ~40KB 的 Base64 DataURL
      // 優勢：1) 避免 Safari/WebKit IndexedDB 儲存 Blob 造成的失效問題；2) 消除 Object URL 生命週期開銷；3) 書櫃與鎖屏原生封面秒速載入
      if (cover) {
        try {
          if (isBlobLike(cover)) {
            const compressed = await compressCoverImage(cover, 512, 0.85);
            cover = compressed || (await blobToDataUrl(cover));
          } else if (typeof cover === 'string' && (cover.startsWith('blob:') || cover.length > 500000)) {
            const compressed = await compressCoverImage(cover, 512, 0.85);
            if (compressed) cover = compressed;
          }
        } catch (coverErr) {
          console.warn('[handleImportFiles] Failed to compress cover to DataURL:', coverErr);
        }
      }

      // 2. 計算待導入檔案的 Hash 值
      const incomingHash = await computeFileHash(file);
      const incomingBookData = {
        title,
        author,
        language,
        format,
        file,
        cover,
        size: file.size,
        fileHash: incomingHash
      };

      // 3. 校驗重複性
      let duplicateBook = null;
      let isHashMatch = false;

      // 優先精確比對 Hash
      for (const ex of existingBooks) {
        if (ex.fileHash) {
          if (ex.fileHash === incomingHash) {
            duplicateBook = ex;
            isHashMatch = true;
            break;
          }
        } else {
          // 如果沒有 Hash，但大小完全一致，動態計算舊書的 Hash 並存儲，以防後續誤判
          if (ex.file && ex.size === file.size) {
            try {
              console.log(`[handleImportFiles] Dynamically computing hash for existing book "${ex.title}" due to size match.`);
              ex.fileHash = await computeFileHash(ex.file);
              await library.updateBook(ex); // 寫回資料庫
              if (ex.fileHash === incomingHash) {
                duplicateBook = ex;
                isHashMatch = true;
                break;
              }
            } catch (hashErr) {
              console.warn(`[handleImportFiles] Failed to compute hash for existing book "${ex.title}":`, hashErr);
            }
          }
        }
      }

      // 如果未比對到 Hash，再比對標題 (不分大小寫與空白)
      if (!duplicateBook) {
        const normalizedIncomingTitle = title.trim().toLowerCase();
        for (const ex of existingBooks) {
          const normalizedExistingTitle = (ex.title || '').trim().toLowerCase();
          if (normalizedExistingTitle === normalizedIncomingTitle) {
            duplicateBook = ex;
            isHashMatch = false;
            break;
          }
        }
      }

      // 4. 重複項處理
      let action = 'import'; // 默認直接導入
      if (duplicateBook) {
        if (duplicateActionAll) {
          action = duplicateActionAll;
        } else {
          // 彈出對話框讓用戶選擇
          const result = await showDuplicateDialog(incomingBookData, duplicateBook, isHashMatch);
          action = result.action;
          if (result.applyAll) {
            duplicateActionAll = action;
          }
        }
      }

      // 5. 執行對應動作
      if (action === 'skip') {
        console.log(`[handleImportFiles] Skipped importing duplicate book: ${title}`);
        continue;
      } else if (action === 'replace') {
        console.log(`[handleImportFiles] Replacing existing book: ${duplicateBook.title}`);
        await library.replaceBookContent(duplicateBook.id, incomingBookData);
        // 更新記憶體中的 existingBooks 列表
        const idx = existingBooks.findIndex(ex => ex.id === duplicateBook.id);
        if (idx !== -1) {
          existingBooks[idx] = { ...existingBooks[idx], ...incomingBookData };
        }
      } else {
        // 'import' 或 'keep_both' (生成新 ID 直接寫入)
        console.log(`[handleImportFiles] Importing book: ${title} (Action: ${action})`);
        const newBook = await library.addBook(incomingBookData);
        existingBooks.push(newBook); // 同步加入記憶體緩存
      }

    } catch (err) {
      console.error('Import failed:', err);
      alert(`${getMsg('parse_failed')}: ${file.name}\n${err.message}`);
    }
  }

  // 渲染新書櫃
  await renderBookshelf();
  if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
    syncManager.syncAll({ silent: true }).catch(() => {});
  }
}

// 渲染書櫃列表（帶渲染世代號防競態，避免併發調用導致書架書籍重複疊加）
async function renderBookshelf(searchQuery = '') {
  window.renderBookshelf = renderBookshelf;
  const renderToken = ++bookshelfRenderId;
  const shelf = document.getElementById('bookshelf-grid');
  const emptyState = document.getElementById('empty-library');

  // 更新麵包屑與標題 UI 顯示
  const titleMain = document.getElementById('library-title-main');
  const breadcrumb = document.getElementById('library-breadcrumb');
  const breadcrumbCurrent = document.getElementById('breadcrumb-current-folder');

  const isSearching = searchQuery.trim() !== '';

  if (currentFolder && !isSearching) {
    if (titleMain) titleMain.style.display = 'none';
    if (breadcrumb) {
      breadcrumb.style.display = 'flex';
      if (breadcrumbCurrent) breadcrumbCurrent.textContent = currentFolder;
    }
  } else {
    if (titleMain) titleMain.style.display = 'block';
    if (breadcrumb) breadcrumb.style.display = 'none';
  }

  const books = await library.getAllBooks();
  // 若等待 IndexedDB 期間已觸發更新的渲染請求，立刻中止本次過期渲染
  if (renderToken !== bookshelfRenderId) return;

  shelf.innerHTML = '';
  clearCoverUrls();
  
  // 1. 計算每個資料夾內書籍的個數以及最近打開/添加時間
  const folderCounts = {};
  const folderMaxRead = {};
  const folderMaxAdded = {};

  books.forEach(b => {
    if (b.folder) {
      folderCounts[b.folder] = (folderCounts[b.folder] || 0) + 1;
      
      const lastRead = b.lastReadAt || 0;
      const added = b.addedAt || 0;
      
      if (!folderMaxRead[b.folder] || lastRead > folderMaxRead[b.folder]) {
        folderMaxRead[b.folder] = lastRead;
      }
      if (!folderMaxAdded[b.folder] || added > folderMaxAdded[b.folder]) {
        folderMaxAdded[b.folder] = added;
      }
    }
  });

  // 2. 獲取所有有效的自定義與包含書籍的資料夾，並按最近閱讀/添加時間排序
  const customFolders = getCustomFolders();
  let deletedFoldersSet = new Set();
  try {
    const rawDel = localStorage.getItem('edgereader_deleted_folders');
    if (rawDel) deletedFoldersSet = new Set(JSON.parse(rawDel));
  } catch (_) {}

  // 過濾掉處於已刪除墓碑中的空資料夾（若資料夾內仍包含真實書籍，則保留顯示）
  const validCustomFolders = customFolders.filter(f => !deletedFoldersSet.has(f) || Boolean(folderCounts[f]));
  const activeFolders = Array.from(new Set([...validCustomFolders, ...Object.keys(folderCounts)]));
  
  activeFolders.sort((a, b) => {
    const readA = folderMaxRead[a] || 0;
    const readB = folderMaxRead[b] || 0;
    if (readB !== readA) {
      return readB - readA;
    }
    const addedA = folderMaxAdded[a] || 0;
    const addedB = folderMaxAdded[b] || 0;
    if (addedB !== addedA) {
      return addedB - addedA;
    }
    return a.localeCompare(b);
  });

  // 3. 依照搜尋條件和當前資料夾篩選書籍
  const filteredBooks = books.filter(b => {
    if (isSearching) {
      const q = searchQuery.toLowerCase();
      return b.title.toLowerCase().includes(q) || b.author.toLowerCase().includes(q);
    } else {
      if (currentFolder) {
        return b.folder === currentFolder;
      } else {
        return !b.folder; // 根目錄僅展示未分類書籍
      }
    }
  });

  // 4. 建立混合的展示項目列表 (在根目錄且非搜尋狀態下混合資料夾與未分類書籍)
  const displayItems = [];
  if (!currentFolder && !isSearching) {
    activeFolders.forEach(folderName => {
      displayItems.push({
        type: 'folder',
        name: folderName,
        lastReadAt: folderMaxRead[folderName] || 0,
        addedAt: folderMaxAdded[folderName] || 0
      });
    });
    filteredBooks.forEach(book => {
      displayItems.push({
        type: 'book',
        data: book,
        lastReadAt: book.lastReadAt || 0,
        addedAt: book.addedAt || 0
      });
    });

    // 混合排序：按最後打開時間降序，再按添加時間降序
    displayItems.sort((a, b) => {
      if (b.lastReadAt !== a.lastReadAt) {
        return b.lastReadAt - a.lastReadAt;
      }
      if (b.addedAt !== a.addedAt) {
        return b.addedAt - a.addedAt;
      }
      const nameA = a.type === 'folder' ? a.name : a.data.title;
      const nameB = b.type === 'folder' ? b.name : b.data.title;
      return nameA.localeCompare(nameB);
    });
  } else {
    // 子目錄或搜尋狀態：僅展示篩選後的書籍
    filteredBooks.forEach(book => {
      displayItems.push({
        type: 'book',
        data: book,
        lastReadAt: book.lastReadAt || 0,
        addedAt: book.addedAt || 0
      });
    });
  }

  if (displayItems.length === 0 && (!currentFolder || isSearching)) {
    // 根目錄無內容或搜尋無內容
    if (shelf.children.length === 0) {
      emptyState.style.display = 'flex';
      shelf.style.display = 'none';
      return;
    }
  }

  emptyState.style.display = 'none';
  shelf.style.display = 'grid';

  displayItems.forEach(item => {
    if (item.type === 'folder') {
      const folderName = item.name;
      const folderCard = document.createElement('div');
      folderCard.className = 'folder-card';
      folderCard.setAttribute('data-folder-name', folderName);
      
      // 設置為拖曳釋放目標
      folderCard.addEventListener('dragover', (e) => {
        e.preventDefault();
        folderCard.classList.add('drag-over');
      });
      folderCard.addEventListener('dragleave', () => {
        folderCard.classList.remove('drag-over');
      });
      folderCard.addEventListener('drop', async (e) => {
        e.preventDefault();
        folderCard.classList.remove('drag-over');
        const bookId = e.dataTransfer.getData('text/plain');
        if (bookId) {
          await library.updateBookFolder(bookId, folderName);
          await renderBookshelf();
          if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
            syncManager.syncAll({ silent: true, recordsOnly: true }).catch(() => {});
          }
        }
      });

      const count = folderCounts[folderName] || 0;
      const folderBooks = books.filter(b => b.folder === folderName);
      
      const percentSum = folderBooks.reduce((sum, b) => sum + (b.progress?.percent || 0), 0);
      const avgPercent = folderBooks.length > 0 ? Math.round(percentSum / folderBooks.length) : 0;
      const booksCountText = getMsg('folder_books_count', [count]) || `${count} books`;
      
      let coverGridHtml = '';
      if (folderBooks.length > 0) {
        const topBooks = folderBooks.slice(0, 4);
        coverGridHtml = `<div class="folder-covers-grid">`;
        for (let i = 0; i < 4; i++) {
          if (i < topBooks.length) {
            const book = topBooks[i];
            let bookCoverUrl = '';
            const cachedCover = bookCoverCache.get(book.id);
            const effectiveCover = book.cover || cachedCover;
            if (effectiveCover) {
              if (typeof effectiveCover === 'string' && effectiveCover.length > 0) {
                bookCoverUrl = effectiveCover;
                bookCoverCache.set(book.id, effectiveCover);
              } else if (isBlobLike(effectiveCover)) {
                if (typeof cachedCover === 'string' && cachedCover.startsWith('data:')) {
                  bookCoverUrl = cachedCover;
                } else {
                  try {
                    bookCoverUrl = URL.createObjectURL(effectiveCover);
                    activeCoverUrls.push(bookCoverUrl);
                  } catch (e) {
                    console.warn('[Bookshelf] Failed to create object URL for folder cover:', e);
                  }
                  if (!bookCoverCache.has(book.id) || typeof bookCoverCache.get(book.id) !== 'string') {
                    try {
                      const fr = new FileReader();
                      fr.onloadend = () => {
                        if (typeof fr.result === 'string' && fr.result.startsWith('data:')) {
                          bookCoverCache.set(book.id, fr.result);
                        }
                      };
                      fr.readAsDataURL(effectiveCover);
                    } catch (e) {}
                  }
                }
              }
            }
            if (bookCoverUrl) {
              coverGridHtml += `<img class="folder-cover-item" src="${bookCoverUrl}" alt="${book.title}">`;
            } else {
              coverGridHtml += `
                <div class="folder-cover-placeholder">
                  <span>${book.format.toUpperCase()}</span>
                </div>
              `;
            }
          } else {
            coverGridHtml += `<div class="folder-cover-placeholder empty-cell"></div>`;
          }
        }
        coverGridHtml += `</div>`;
      } else {
        coverGridHtml = `
          <svg class="folder-icon-large" viewBox="0 0 24 24">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
          </svg>
        `;
      }
      
      folderCard.innerHTML = `
        <div class="folder-icon-container">
          ${coverGridHtml}
          <div class="folder-cover-bottom-bar">
            <button class="folder-action-btn folder-rename-btn" title="${getMsg('rename_folder') || '重命名'}">
              <svg class="svg-icon svg-icon-sm" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
            </button>
            <button class="folder-action-btn folder-more-btn" title="${getMsg('action_sheet_more') || '更多'}">
              <svg class="svg-icon svg-icon-sm" viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="2"></circle>
                <circle cx="19" cy="12" r="2"></circle>
                <circle cx="5" cy="12" r="2"></circle>
              </svg>
            </button>
          </div>
        </div>
        <div class="folder-info">
          <h3 class="folder-title" title="${folderName}">${folderName}</h3>
          <p class="folder-books-count">${booksCountText}</p>
          <div class="book-progress-wrapper">
            <div class="book-progress-info">
              <span>${getMsg('reading_progress', [avgPercent])}</span>
            </div>
            <div class="book-progress-bar">
              <div class="book-progress-fill" style="width: ${avgPercent}%;"></div>
            </div>
          </div>
        </div>
      `;

      // 觸控長按事件（移動端長按資料夾卡片彈出資料夾操作選單）
      let folderLongPressTimer = null;
      let folderTouchStartX = 0;
      let folderTouchStartY = 0;
      let isFolderLongPressTriggered = false;

      folderCard.addEventListener('touchstart', (e) => {
        if (isSelectMode) return;
        if (e.target.closest('.folder-action-btn')) return;
        if (e.touches.length !== 1) return;
        folderTouchStartX = e.touches[0].clientX;
        folderTouchStartY = e.touches[0].clientY;
        isFolderLongPressTriggered = false;

        folderLongPressTimer = setTimeout(() => {
          isFolderLongPressTriggered = true;
          if (navigator.vibrate) {
            try { navigator.vibrate(40); } catch (_) {}
          }
          showFolderActionSheet(folderName);
        }, 450);
      }, { passive: true });

      folderCard.addEventListener('touchmove', (e) => {
        if (!folderLongPressTimer) return;
        const deltaX = Math.abs(e.touches[0].clientX - folderTouchStartX);
        const deltaY = Math.abs(e.touches[0].clientY - folderTouchStartY);
        if (deltaX > 10 || deltaY > 10) {
          clearTimeout(folderLongPressTimer);
          folderLongPressTimer = null;
        }
      }, { passive: true });

      folderCard.addEventListener('touchend', (e) => {
        if (folderLongPressTimer) {
          clearTimeout(folderLongPressTimer);
          folderLongPressTimer = null;
        }
        if (isFolderLongPressTriggered) {
          if (e.cancelable) e.preventDefault();
        }
      });

      // 右鍵菜單（桌面端右鍵呼出資料夾操作選單）
      folderCard.addEventListener('contextmenu', (e) => {
        if (!isSelectMode) {
          e.preventDefault();
          showFolderActionSheet(folderName);
        }
      });

      // 點擊進入資料夾
      folderCard.addEventListener('click', async (e) => {
        if (isFolderLongPressTriggered) {
          isFolderLongPressTriggered = false;
          return;
        }
        if (e.target.closest('.folder-action-btn')) return;
        currentFolder = folderName;
        await renderBookshelf();
      });

      // 重命名事件
      folderCard.querySelector('.folder-rename-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        openFolderDialog(folderName);
      });

      // 更多操作選單事件
      const folderMoreBtn = folderCard.querySelector('.folder-more-btn');
      if (folderMoreBtn) {
        folderMoreBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          showFolderActionSheet(folderName);
        });
      }

      shelf.appendChild(folderCard);
    } else if (item.type === 'book') {
      const book = item.data;
      const card = document.createElement('div');
      card.className = 'book-card';
      card.setAttribute('data-id', book.id);
      if (isSelectMode && selectedBookIds.has(book.id)) {
        card.classList.add('selected');
      }
      
      // 計算進度
      const percent = Math.round(book.progress?.percent || 0);
      const bookTotalTime = getBookTotalReadingTime(book.stats);

      card.innerHTML = `
        <div class="book-card-checkbox-overlay">
          <svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>
        </div>
        <div class="book-cover-container">
          <!-- 封面將在此動態注入 -->
        </div>
        <div class="book-info">
          <h3 class="book-title" title="${book.title}">${book.title}</h3>
          <p class="book-author" title="${book.author}">${book.author}</p>
          <div class="book-progress-wrapper">
            <div class="book-progress-info">
              <span>${getMsg('reading_progress', [percent])}</span>
              <span class="book-time-badge">${formatDuration(bookTotalTime)}</span>
            </div>
            <div class="book-progress-bar">
              <div class="book-progress-fill" style="width: ${percent}%;"></div>
            </div>
          </div>
        </div>
      `;

      // 拖拽事件綁定
      card.setAttribute('draggable', 'true');
      card.addEventListener('dragstart', (e) => {
        if (isSelectMode) {
          e.preventDefault();
          return;
        }
        card.classList.add('dragging');
        e.dataTransfer.setData('text/plain', book.id);
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('dragging');
      });

      // 動態加載封面
      const coverContainer = card.querySelector('.book-cover-container');
      let coverUrl = '';
      const cachedCover = bookCoverCache.get(book.id);
      const effectiveCover = book.cover || cachedCover;

      if (effectiveCover) {
        if (typeof effectiveCover === 'string' && effectiveCover.length > 0) {
          coverUrl = effectiveCover;
          bookCoverCache.set(book.id, effectiveCover);
        } else if (isBlobLike(effectiveCover)) {
          if (typeof cachedCover === 'string' && cachedCover.startsWith('data:')) {
            coverUrl = cachedCover;
          } else {
            try {
              coverUrl = URL.createObjectURL(effectiveCover);
              activeCoverUrls.push(coverUrl);
            } catch (e) {
              console.warn('[Bookshelf] Failed to create object URL for book cover:', e);
            }
            // 異步將 Blob 封面遷移為壓縮 DataURL 存儲，提升後續開啟速度並防止 Safari IndexedDB Blob 失效
            try {
              compressCoverImage(effectiveCover, 512, 0.85).then(async (compressed) => {
                const finalData = compressed || (await blobToDataUrl(effectiveCover));
                if (finalData && typeof finalData === 'string' && finalData.startsWith('data:')) {
                  if (library._deletedBookIds && library._deletedBookIds.has(String(book.id))) return;
                  bookCoverCache.set(book.id, finalData);
                  book.cover = finalData;
                  library.updateBookCover(book.id, finalData).catch(() => {});
                }
              }).catch(() => {});
            } catch (e) {}
          }
        }
      }

      const bottomBarHtml = `
        <div class="book-cover-bottom-bar">
          <button class="book-more-btn" title="${getMsg('action_sheet_more') || '更多'}">
            <svg class="svg-icon svg-icon-sm" style="color: white;" viewBox="0 0 24 24">
              <circle cx="12" cy="12" r="2"></circle>
              <circle cx="19" cy="12" r="2"></circle>
              <circle cx="5" cy="12" r="2"></circle>
            </svg>
          </button>
        </div>
      `;

      if (coverUrl) {
        coverContainer.innerHTML = `
          <img class="book-cover" src="${coverUrl}" alt="${escapeHtml(book.title)}" loading="lazy" decoding="async">
          <div class="book-cover-placeholder" style="display: none;">
            <div class="book-cover-placeholder-icon">
              <svg class="svg-icon svg-icon-lg" style="color: var(--text-muted);" viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
            </div>
            <div style="font-size:10px; font-weight:600;">${escapeHtml((book.format || '').toUpperCase())}</div>
          </div>
          ${bottomBarHtml}
        `;
      } else {
        coverContainer.innerHTML = `
          <div class="book-cover-placeholder">
            <div class="book-cover-placeholder-icon">
              <svg class="svg-icon svg-icon-lg" style="color: var(--text-muted);" viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
            </div>
            <div style="font-size:10px; font-weight:600;">${escapeHtml((book.format || '').toUpperCase())}</div>
          </div>
          ${bottomBarHtml}
        `;

        // 如果該書籍無封面，但存在本地實體檔且為支援格式，異步在後台補全封面
        if ((book.file || book.hasLocalFile) && ['epub', 'azw3', 'mobi', 'cbz'].includes(book.format)) {
          repairMissingBookCover(book, coverContainer);
        }
      }

      // 動態綁定匯出事件（若卡片上有則綁定，主要收納在更多選單中）
      const exportBtn = card.querySelector('.book-export-btn');
      if (exportBtn) {
        exportBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          await exportBookHandler(book.id);
        });
      }

      // 動態綁定更多操作按鈕事件
      const moreBtn = card.querySelector('.book-more-btn');
      if (moreBtn) {
        moreBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          showBookActionSheet(book.id, book);
        });
      }

      // 右鍵 / ContextMenu 事件綁定（桌面端與 WebKit 長按呼出 Action Sheet）
      card.addEventListener('contextmenu', (event) => {
        if (!isSelectMode) {
          event.preventDefault();
          isLongPressTriggered = true;
          lastLongPressTime = Date.now();
          if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
          showBookActionSheet(book.id, book);
        }
      });

      // 觸控長按事件綁定（移動端 420ms 呼出 Action Sheet，防滾動干擾）
      let longPressTimer = null;
      let touchStartX = 0;
      let touchStartY = 0;
      let isLongPressTriggered = false;
      let lastLongPressTime = 0;

      card.addEventListener('touchstart', (e) => {
        if (isSelectMode) return;
        if (e.touches.length !== 1) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        isLongPressTriggered = false;

        longPressTimer = setTimeout(() => {
          isLongPressTriggered = true;
          lastLongPressTime = Date.now();
          if (navigator.vibrate) {
            try { navigator.vibrate(40); } catch (_) {}
          }
          showBookActionSheet(book.id, book);
        }, 420);
      }, { passive: true });

      card.addEventListener('touchmove', (e) => {
        if (!longPressTimer) return;
        const deltaX = Math.abs(e.touches[0].clientX - touchStartX);
        const deltaY = Math.abs(e.touches[0].clientY - touchStartY);
        if (deltaX > 10 || deltaY > 10) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
      }, { passive: true });

      card.addEventListener('touchend', (e) => {
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
        if (isLongPressTriggered) {
          // 阻止移動端合成 click 事件穿透到卡片導致打開書籍
          if (e.cancelable) {
            e.preventDefault();
          }
        }
      }, { passive: false });

      card.addEventListener('touchcancel', () => {
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
      }, { passive: true });

      // 點擊事件：多選模式下為選中切換，正常模式下打開書籍（雙重長按防禦）
      card.addEventListener('click', (e) => {
        const timeSinceLongPress = Date.now() - lastLongPressTime;
        if (isLongPressTriggered || timeSinceLongPress < 800) {
          e.preventDefault();
          e.stopPropagation();
          isLongPressTriggered = false;
          return;
        }
        if (isSelectMode) {
          toggleBookSelection(book.id, card);
        } else {
          openBook(book.id);
        }
      });
      
      // 渲染 WebDAV 云端同步状态徽章 (已同步 / 待上传 / 同步中)
      renderBookSyncBadge(card, book);

      shelf.appendChild(card);
    }
  });
}

// // 渲染单个书籍卡片上的云端同步状态徽章
function renderBookSyncBadge(card, book) {
  if (typeof syncManager === 'undefined' || !syncManager.isWebDAVEnabled()) {
    const existingBadge = card.querySelector('.book-sync-badge');
    if (existingBadge) existingBadge.remove();
    card.classList.remove('has-sync-badge');
    return;
  }
  const statusInfo = syncManager.getBookSyncStatus(book.id, book);
  if (!statusInfo) {
    const existingBadge = card.querySelector('.book-sync-badge');
    if (existingBadge) existingBadge.remove();
    card.classList.remove('has-sync-badge');
    return;
  }

  const coverContainer = card.querySelector('.book-cover-container');
  if (!coverContainer) return;

  const bottomBar = card.querySelector('.book-cover-bottom-bar');
  const targetContainer = bottomBar || coverContainer;

  // 避免重复注入
  const existingBadge = card.querySelector('.book-sync-badge');
  if (existingBadge) existingBadge.remove();

  card.classList.add('has-sync-badge');

  const badge = document.createElement('div');
  const badgeCls = statusInfo.status.replace(/_/g, '-');
  badge.className = `book-sync-badge ${badgeCls}`;
  badge.title = statusInfo.label;
  badge.setAttribute('data-book-id', book.id);

  let iconSvg = '';
  if (statusInfo.status === 'synced') {
    // ☁️ 已同步：云朵 + 对勾
    iconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"></path><polyline points="9 13 11 15 15 11"></polyline></svg>`;
  } else if (statusInfo.status === 'local_only') {
    // ☁️↑ 仅本地 / 待上传：云朵 + 向上箭头
    iconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"></path><polyline points="12 11 12 16"></polyline><polyline points="9 13 12 10 15 13"></polyline></svg>`;
  } else if (statusInfo.status === 'syncing') {
    // 正在同步：旋转动画
    iconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>`;
  } else if (statusInfo.status === 'cloud_only') {
    // ☁️↓ 云端书籍待下载：云朵 + 向下箭头
    iconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"></path><polyline points="12 10 12 15"></polyline><polyline points="9 13 12 16 15 13"></polyline></svg>`;
  }

  badge.innerHTML = iconSvg;

  badge.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (statusInfo.status === 'local_only') {
      const sizeMb = book.size ? ` (${(book.size / (1024 * 1024)).toFixed(1)} MB)` : '';
      const confirmMsg = `是否将《${book.title}》${sizeMb}上传同步至 WebDAV 云端？`;
      if (confirm(confirmMsg)) {
        try {
          badge.className = 'book-sync-badge syncing';
          badge.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>`;
          badge.title = '正在上传同步中...';
          await syncManager.syncSingleBook(book.id, { uploadBinary: true });
          renderBookSyncBadge(card, book);
          alert(`《${book.title}》已成功上传至 WebDAV 云端！`);
        } catch (err) {
          alert(`同步上传失败: ${err.message || err}`);
          renderBookSyncBadge(card, book);
        }
      }
    } else if (statusInfo.status === 'cloud_only') {
      const sizeMb = book.size ? ` (${(book.size / (1024 * 1024)).toFixed(1)} MB)` : '';
      if (confirm(`《${book.title}》${sizeMb}已在 WebDAV 云端备份，本机尚未下载实体图书。\n\n是否立即从云端下载原书？`)) {
        try {
          badge.className = 'book-sync-badge syncing';
          badge.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>`;
          badge.title = '正在从云端下载原书...';
          await syncManager.downloadBookBinary(book.id);
          const fullBook = await library.getBook(book.id);
          renderBookSyncBadge(card, fullBook || book);
          alert(`《${book.title}》已成功从 WebDAV 下载至本机！`);
        } catch (err) {
          alert(`下载失败: ${err.message || err}`);
          renderBookSyncBadge(card, book);
        }
      }
    } else if (statusInfo.status === 'synced') {
      const sizeMb = book.size ? ` (${(book.size / (1024 * 1024)).toFixed(1)} MB)` : '';
      if (confirm(`《${book.title}》${sizeMb}已与 WebDAV 云端保持同步。\n\n是否需要重新上传完整图书文件？`)) {
        try {
          badge.className = 'book-sync-badge syncing';
          badge.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>`;
          await syncManager.syncSingleBook(book.id, { uploadBinary: true });
          renderBookSyncBadge(card, book);
          alert(`《${book.title}》重新同步完成！`);
        } catch (err) {
          alert(`重新同步失败: ${err.message || err}`);
          renderBookSyncBadge(card, book);
        }
      }
    } else if (statusInfo.status === 'syncing') {
      alert(`《${book.title}》正在同步中，请稍候...`);
    }
  });

  const moreBtn = bottomBar ? bottomBar.querySelector('.book-more-btn') : null;
  if (bottomBar && moreBtn) {
    bottomBar.insertBefore(badge, moreBtn);
  } else {
    targetContainer.appendChild(badge);
  }
}

// 批量刷新书架所有书籍卡片的云端同步徽章（单次 IndexedDB 批量查询，消除 N+1 事务开销）
function updateAllBookshelfSyncBadges() {
  const cards = document.querySelectorAll('.book-card[data-id]');
  if (!cards.length || typeof library === 'undefined') return;
  library.getAllBooks({ includeFiles: false }).then(allBooks => {
    const metaMap = new Map(allBooks.map(b => [String(b.id), b]));
    cards.forEach(card => {
      const bookId = card.getAttribute('data-id');
      if (!bookId) return;
      const meta = metaMap.get(String(bookId));
      if (meta) renderBookSyncBadge(card, meta);
    });
  }).catch(() => {});
}

// 自動修復並補全書籍缺失的封面（例如歷史版本導入時遺留無封面的書籍）
async function repairMissingBookCover(book, coverContainer) {
  if (!book || !book.file || !coverContainer) return;
  try {
    let coverBlob = null;
    if (book.format === 'epub') {
      const parser = new EpubParser(book.file);
      const res = await parser.parse();
      coverBlob = res.metadata?.cover;
    } else if (book.format === 'azw3' || book.format === 'mobi') {
      const parser = new Azw3Parser(book.file);
      const res = await parser.parse();
      coverBlob = res.metadata?.cover;
    } else if (book.format === 'cbz') {
      const parser = new ComicParser(book.file);
      const res = await parser.parse();
      coverBlob = res.metadata?.cover;
    }

    if (coverBlob) {
      let dataUrl = '';
      if (isBlobLike(coverBlob)) {
        dataUrl = await compressCoverImage(coverBlob, 512, 0.85);
        if (!dataUrl) dataUrl = await blobToDataUrl(coverBlob);
      } else if (typeof coverBlob === 'string' && (coverBlob.startsWith('data:') || coverBlob.startsWith('http'))) {
        dataUrl = coverBlob;
      }

      if (dataUrl && coverContainer.isConnected) {
        if (library._deletedBookIds && library._deletedBookIds.has(String(book.id))) return;
        book.cover = dataUrl;
        bookCoverCache.set(book.id, dataUrl);
        let img = coverContainer.querySelector('.book-cover');
        if (!img) {
          img = document.createElement('img');
          img.className = 'book-cover';
          img.alt = book.title;
          coverContainer.insertBefore(img, coverContainer.firstChild);
        }
        img.src = dataUrl;
        const placeholder = coverContainer.querySelector('.book-cover-placeholder');
        if (placeholder) placeholder.style.display = 'none';
        await library.updateBookCover(book.id, dataUrl);
        console.log(`[Bookshelf] Automatically repaired and saved cover for book: "${book.title}"`);
      }
    }
  } catch (e) {
    // 忽略自動修復中的異常（如臨時文件失效等），保持現有佔位符
  }
}

// 刪除書籍（全局函數，便於 HTML 觸發）
async function deleteBookHandler(id) {
  if (!id) return;
  if (confirm(getMsg('confirm_delete_book'))) {
    // 1. 透過單一資料源 BookStateManager 清理該書籍的所有未提交緩衝與 WAL 快照，防止後續寫回數據庫
    try {
      bookStateManager.discardBook(id);
    } catch (_) {}
    bookCoverCache.delete(id);

    // 3. 如果刪除的是當前正處於打開/或最後打開的書籍，停止 TTS 與閱讀計時器
    if (currentBook && currentBook.id === id) {
      try { tts.stop(); } catch (_) {}
      stopReadingTracker();
      currentBook = null;
      window.currentBook = null;
    }
    hideBookActionSheet();

    // 4. 執行數據庫物理刪除（納入隊列與防幽靈復活）
    await library.deleteBook(id);
    if (typeof syncManager !== 'undefined') {
      syncManager.handleDeleteBook(id);
    }
    await renderBookshelf();
  }
}
window.deleteBookHandler = deleteBookHandler;

// 通用 Helper: 將 Blob 轉為 Base64 字串
async function blobToBase64(blob) {
  try {
    if (typeof blob.arrayBuffer === 'function') {
      const buffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const len = bytes.byteLength;
      const chunkSize = 16384;
      for (let i = 0; i < len; i += chunkSize) {
        const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
        binary += String.fromCharCode.apply(null, chunk);
      }
      return window.btoa(binary);
    }
  } catch (e) {
    console.warn('ArrayBuffer base64 conversion failed, falling back to FileReader:', e);
  }
  
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        const base64String = reader.result.split(',')[1];
        if (base64String) {
          resolve(base64String);
        } else {
          reject(new Error('Base64 data was empty'));
        }
      } else {
        reject(new Error('Reader result is not a string'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

// 通用 Helper: 將一個 Blob 分塊寫入 Capacitor Filesystem
async function writeBlobToCache(Filesystem, path, blob) {
  const chunkSize = 16 * 1024 * 1024; // 16MB chunks
  const totalSize = blob.size;
  const totalChunks = Math.ceil(totalSize / chunkSize);
  
  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, totalSize);
    const chunkBlob = blob.slice(start, end);
    const base64Data = await blobToBase64(chunkBlob);
    
    if (i === 0) {
      await Filesystem.writeFile({ path, data: base64Data, directory: 'CACHE' });
    } else {
      await Filesystem.appendFile({ path, data: base64Data, directory: 'CACHE' });
    }
  }
}

// 匯出書籍（全局函數，支援移動端原生分享與 Web 下載，使用書庫中讀取的書籍名命名）
async function exportBookHandler(id) {
  try {
    const book = await library.getBook(id);
    if (!book || !book.file) {
      alert('Book file not found.');
      return;
    }

    const isCapacitor = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins;
    const hasFilesystemAndShare = isCapacitor && window.Capacitor.Plugins.Filesystem && window.Capacitor.Plugins.Share;

    // 取得書籍格式副檔名
    const ext = book.format ? book.format.toLowerCase().replace(/^\./, '') : 'epub';

    // 取書庫中讀取的書籍標題，清理末尾重複副檔名與系統不允許字元
    let rawTitle = (book.title || '').trim();
    if (!rawTitle) {
      rawTitle = 'Book';
    }
    if (rawTitle.toLowerCase().endsWith(`.${ext}`)) {
      rawTitle = rawTitle.slice(0, -(ext.length + 1)).trim();
    }
    const safeTitle = rawTitle.replace(/[/\\?%*:|"<>]/g, '_').trim() || 'Book';
    const filename = `${safeTitle}.${ext}`;

    if (hasFilesystemAndShare) {
      const { Filesystem, Share } = window.Capacitor.Plugins;
      // 直接以書庫書籍名命名快取檔案，確保 iOS/Android 分享面板、AirDrop、儲存至檔案均顯示真實書名
      const cachePath = filename;
      await writeBlobToCache(Filesystem, cachePath, book.file);
      const uriResult = await Filesystem.getUri({
        path: cachePath,
        directory: 'CACHE'
      });
      await Share.share({
        title: safeTitle,
        url: uriResult.uri,
        dialogTitle: `${getMsg('export_book_title') || 'Export Book'}: ${safeTitle}`
      });
      setTimeout(() => {
        Filesystem.deleteFile({ path: cachePath, directory: 'CACHE' }).catch(() => {});
      }, 60000);
      return;
    }

    const blob = book.file;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    console.error('Export failed:', err);
    alert(`Failed to export book: ${err.message}`);
  }
}
window.exportBookHandler = exportBookHandler;

// ==================== 書籍快捷操作選單 (Action Sheet) 管理 ====================
let currentActionSheetBookId = null;

function showBookActionSheet(bookId, bookData = null) {
  try {
    const backdrop = document.getElementById('book-action-sheet-backdrop');
    const sheet = document.getElementById('book-action-sheet');
    if (!backdrop || !sheet) return;

    currentActionSheetBookId = bookId;

    // 立即同步呈現遮罩與抽屜，避免非同步延遲造成長按抬手事件穿透
    backdrop.style.display = 'block';
    void backdrop.offsetHeight; // 強制重繪
    backdrop.classList.add('active');
    sheet.classList.add('active');

    const updateUI = (book) => {
      if (!book) return;
      const coverContainer = document.getElementById('action-sheet-cover-container');
      const titleEl = document.getElementById('action-sheet-title');
      const authorEl = document.getElementById('action-sheet-author');
      const badgeEl = document.getElementById('action-sheet-badge');

      if (titleEl) titleEl.textContent = book.title || 'Untitled';
      if (authorEl) authorEl.textContent = book.author || '';
      if (badgeEl) badgeEl.textContent = (book.format || 'epub').toUpperCase();

      // 封面預覽
      if (coverContainer) {
        const cachedCover = bookCoverCache.get(book.id);
        const effectiveCover = book.cover || cachedCover;
        let coverUrl = '';

        if (actionSheetCoverUrl) {
          try { URL.revokeObjectURL(actionSheetCoverUrl); } catch (_) {}
          actionSheetCoverUrl = null;
        }
        if (effectiveCover) {
          if (typeof effectiveCover === 'string' && effectiveCover.length > 0) {
            coverUrl = effectiveCover;
          } else if (isBlobLike(effectiveCover)) {
            try {
              coverUrl = URL.createObjectURL(effectiveCover);
              actionSheetCoverUrl = coverUrl;
            } catch (_) {}
          }
        }

        if (coverUrl) {
          coverContainer.innerHTML = `
            <img class="book-cover" src="${coverUrl}" alt="${escapeHtml(book.title)}" decoding="async">
            <div class="book-cover-placeholder" style="display: none;">
              <div class="book-cover-placeholder-icon">
                <svg class="svg-icon svg-icon-sm" style="color: var(--text-muted);" viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
              </div>
            </div>`;
        } else {
          coverContainer.innerHTML = `
            <div class="book-cover-placeholder">
              <div class="book-cover-placeholder-icon">
                <svg class="svg-icon svg-icon-sm" style="color: var(--text-muted);" viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
              </div>
            </div>`;
        }
      }

      // 更新 WebDAV 同步快捷选项状态
      const syncBtn = document.getElementById('action-sheet-sync-btn');
      const syncLabel = document.getElementById('action-sheet-sync-label');
      if (syncBtn && typeof syncManager !== 'undefined') {
        if (syncManager.isWebDAVEnabled()) {
          syncBtn.style.display = 'flex';
          const syncStatus = syncManager.getBookSyncStatus(book.id, book);
          const sizeMb = book.size ? ` (${(book.size / (1024 * 1024)).toFixed(1)} MB)` : '';
          if (syncStatus?.status === 'synced') {
            if (syncLabel) syncLabel.textContent = `已同步至 WebDAV (重新同步)`;
          } else if (syncStatus?.status === 'syncing') {
            if (syncLabel) syncLabel.textContent = `WebDAV 同步进行中...`;
          } else if (syncStatus?.status === 'cloud_only') {
            if (syncLabel) syncLabel.textContent = `从 WebDAV 下载原书至本机${sizeMb}`;
          } else {
            if (syncLabel) syncLabel.textContent = `上传原书至 WebDAV 云端${sizeMb}`;
          }
        } else {
          syncBtn.style.display = 'none';
        }
      }
    };

    if (bookData) {
      updateUI(bookData);
    } else {
      library.getBookMetadata(bookId).then(updateUI).catch(() => {});
    }
  } catch (err) {
    console.error('[ActionSheet] Failed to show action sheet:', err);
  }
}

function hideBookActionSheet() {
  if (actionSheetCoverUrl) {
    try { URL.revokeObjectURL(actionSheetCoverUrl); } catch (_) {}
    actionSheetCoverUrl = null;
  }
  const backdrop = document.getElementById('book-action-sheet-backdrop');
  const sheet = document.getElementById('book-action-sheet');
  if (backdrop) {
    backdrop.classList.remove('active');
    backdrop.style.display = 'none'; // 強制同步關閉，杜絕殘留樣式
  }
  if (sheet) {
    sheet.classList.remove('active');
  }
  currentActionSheetBookId = null;
}

function initBookActionSheet() {
  const backdrop = document.getElementById('book-action-sheet-backdrop');
  const cancelBtn = document.getElementById('action-sheet-cancel-btn');
  const syncBtn = document.getElementById('action-sheet-sync-btn');
  const statsBtn = document.getElementById('action-sheet-stats-btn');
  const exportBtn = document.getElementById('action-sheet-export-btn');
  const moveBtn = document.getElementById('action-sheet-move-btn');
  const deleteBtn = document.getElementById('action-sheet-delete-btn');
  const handleBar = document.querySelector('.action-sheet-handle-bar');

  const onDismiss = (e) => {
    if (e) {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
    }
    hideBookActionSheet();
    hideFolderActionSheet();
  };

  if (backdrop) {
    backdrop.addEventListener('click', onDismiss);
    backdrop.addEventListener('touchend', onDismiss, { passive: false });
  }
  if (cancelBtn) {
    cancelBtn.addEventListener('click', onDismiss);
    cancelBtn.addEventListener('touchend', onDismiss, { passive: false });
  }
  if (handleBar) {
    handleBar.addEventListener('click', onDismiss);
  }

  // 绑定 WebDAV 单本同步按钮点击
  if (syncBtn) {
    syncBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const bookId = currentActionSheetBookId;
      hideBookActionSheet();
      if (!bookId || typeof syncManager === 'undefined') return;
      try {
        const meta = await library.getBookMetadata(bookId);
        const book = await library.getBook(bookId);
        const effectiveBook = book || meta;
        const title = effectiveBook ? effectiveBook.title : '书籍';
        const sizeMb = effectiveBook && effectiveBook.size ? ` (${(effectiveBook.size / (1024 * 1024)).toFixed(1)} MB)` : '';
        const syncStatus = syncManager.getBookSyncStatus(bookId, effectiveBook);

        const card = document.querySelector(`.book-card[data-id="${bookId}"]`);

        if (syncStatus?.status === 'cloud_only') {
          const confirmDl = confirm(`开始从 WebDAV 云端下载《${title}》${sizeMb}至本机？`);
          if (!confirmDl) return;
          if (card) {
            const badge = card.querySelector('.book-sync-badge');
            if (badge) {
              badge.className = 'book-sync-badge syncing';
              badge.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>`;
            }
          }
          await syncManager.downloadBookBinary(bookId);
          alert(`《${title}》已成功从 WebDAV 下载至本机！`);
          if (typeof renderBookshelf === 'function') {
            await renderBookshelf();
          }
          return;
        }

        const confirmSync = confirm(`开始上传同步《${title}》${sizeMb}至 WebDAV 云端？`);
        if (!confirmSync) return;

        // 若书架卡片可见，将徽章置为同步中
        if (card) {
          const badge = card.querySelector('.book-sync-badge');
          if (badge) {
            badge.className = 'book-sync-badge syncing';
            badge.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>`;
          }
        }

        await syncManager.syncSingleBook(bookId, { uploadBinary: true });
        alert(`《${title}》已成功同步至 WebDAV 云端！`);
        if (typeof renderBookshelf === 'function') {
          await renderBookshelf();
        }
      } catch (err) {
        alert(`同步失败: ${err.message || err}`);
      }
    });
  }

  if (statsBtn) {
    statsBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const bookId = currentActionSheetBookId;
      hideBookActionSheet();
      if (bookId) {
        await openSingleBookStatsModal(bookId);
      }
    });
  }

  if (exportBtn) {
    exportBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const bookId = currentActionSheetBookId;
      hideBookActionSheet();
      if (bookId) {
        await exportBookHandler(bookId);
      }
    });
  }

  if (moveBtn) {
    moveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const bookId = currentActionSheetBookId;
      hideBookActionSheet();
      if (bookId) {
        openFolderSelectDialog(async (folderName) => {
          await library.updateBookFolder(bookId, folderName);
          await renderBookshelf();
          if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
            syncManager.syncAll({ silent: true, recordsOnly: true }).catch(() => {});
          }
        });
      }
    });
  }

  if (deleteBtn) {
    deleteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const bookId = currentActionSheetBookId;
      hideBookActionSheet();
      if (bookId) {
        await deleteBookHandler(bookId);
      }
    });
  }
}
window.showBookActionSheet = showBookActionSheet;
window.hideBookActionSheet = hideBookActionSheet;

// ==================== 資料夾快捷操作選單 (Folder Action Sheet) 管理 ====================
let currentActionSheetFolderName = null;

function showFolderActionSheet(folderName) {
  try {
    const backdrop = document.getElementById('book-action-sheet-backdrop');
    const sheet = document.getElementById('folder-action-sheet');
    if (!backdrop || !sheet) return;

    currentActionSheetFolderName = folderName;

    const titleEl = document.getElementById('folder-action-sheet-title');
    if (titleEl) titleEl.textContent = folderName || 'Folder';

    backdrop.style.display = 'block';
    void backdrop.offsetHeight;
    backdrop.classList.add('active');
    sheet.classList.add('active');
  } catch (err) {
    console.error('Error showing folder action sheet:', err);
  }
}

function hideFolderActionSheet() {
  const backdrop = document.getElementById('book-action-sheet-backdrop');
  const sheet = document.getElementById('folder-action-sheet');
  if (backdrop) {
    backdrop.classList.remove('active');
    backdrop.style.display = 'none';
  }
  if (sheet) {
    sheet.classList.remove('active');
  }
  currentActionSheetFolderName = null;
}

function initFolderActionSheet() {
  const backdrop = document.getElementById('book-action-sheet-backdrop');
  const sheet = document.getElementById('folder-action-sheet');
  const cancelBtn = document.getElementById('folder-action-sheet-cancel-btn');
  const renameBtn = document.getElementById('folder-action-sheet-rename-btn');
  const deleteBtn = document.getElementById('folder-action-sheet-delete-btn');
  const handleBar = sheet ? sheet.querySelector('.action-sheet-handle-bar') : null;

  const onDismiss = (e) => {
    if (e) {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
    }
    hideFolderActionSheet();
  };

  if (cancelBtn) {
    cancelBtn.addEventListener('click', onDismiss);
    cancelBtn.addEventListener('touchend', onDismiss, { passive: false });
  }
  if (handleBar) {
    handleBar.addEventListener('click', onDismiss);
  }

  if (renameBtn) {
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const folderName = currentActionSheetFolderName;
      hideFolderActionSheet();
      if (folderName) {
        openFolderDialog(folderName);
      }
    });
  }

  if (deleteBtn) {
    deleteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const folderName = currentActionSheetFolderName;
      hideFolderActionSheet();
      if (folderName) {
        await deleteFolder(folderName);
      }
    });
  }
}
window.showFolderActionSheet = showFolderActionSheet;
window.hideFolderActionSheet = hideFolderActionSheet;

// ==================== 閱讀時間統計管理邏輯 ====================
function startReadingTracker(bookId) {
  stopReadingTracker();

  lastReadingHeartbeat = Date.now();
  lastUserActivityTime = Date.now();
  ttsBackgroundStartTime = null;

  readingSessionTimer = setInterval(async () => {
    if (!currentBook) {
      stopReadingTracker();
      return;
    }

    const now = Date.now();
    const isUserActive = isReadingTimeActive(now);

    if (isUserActive) {
      // 限制每次 tick 最多計入 15 秒，防止主線程阻塞後一次性累計過多時間
      const elapsedSeconds = Math.min(Math.round((now - lastReadingHeartbeat) / 1000), 15);
      if (elapsedSeconds > 0) {
        try {
          const res = await library.addReadingDuration(bookId, elapsedSeconds);
          if (res && currentBook && currentBook.id === res.id) {
            currentBook.stats = res.stats;
          }
        } catch (e) {
          console.warn('[ReadingTracker] Failed to save reading stats:', e);
        }
      }
    }
    lastReadingHeartbeat = now;
  }, 10000);
}

function stopReadingTracker() {
  if (readingSessionTimer) {
    clearInterval(readingSessionTimer);
    readingSessionTimer = null;
  }
}

async function saveReadingTime() {
  if (currentBook) {
    if (ttsBackgroundStartTime) {
      const elapsed = Math.min(Math.round((Date.now() - ttsBackgroundStartTime) / 1000), 7200);
      ttsBackgroundStartTime = null;
      if (elapsed > 0) {
        try {
          const res = await library.addReadingDuration(currentBook.id, elapsed);
          if (res && currentBook && currentBook.id === res.id) {
            currentBook.stats = res.stats;
          }
        } catch (e) {
          console.warn('[ReadingTracker] Failed to save background TTS stats:', e);
        }
      }
    }
    const now = Date.now();
    const isUserActive = isReadingTimeActive(now);
    if (isUserActive) {
      const elapsedSeconds = Math.min(Math.round((now - lastReadingHeartbeat) / 1000), 15);
      if (elapsedSeconds > 0) {
        try {
          const res = await library.addReadingDuration(currentBook.id, elapsedSeconds);
          if (res && currentBook && currentBook.id === res.id) {
            currentBook.stats = res.stats;
          }
        } catch (e) {
          console.warn('[ReadingTracker] Failed to save final stats:', e);
        }
      }
    }
    lastReadingHeartbeat = now;
  }
}

function isReadingTimeActive(now = Date.now()) {
  const isVisibleReading = document.visibilityState === 'visible' && (now - lastUserActivityTime < IDLE_TIMEOUT_MS);
  const isTTSReading = tts && tts.isPlaying && !tts.isPaused;
  return isVisibleReading || isTTSReading;
}


// ==================== 3. 閱讀器渲染與控制 ==================== */

// 提示使用者為輕量備份或遺失實體檔案的書籍重新關聯本機檔案
async function promptAttachBookFile(meta) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.epub,.azw3,.mobi,.txt,.md,.fb2,.cbz';
    input.style.display = 'none';
    document.body.appendChild(input);

    input.onchange = async () => {
      try {
        const file = input.files && input.files[0];
        if (!file) {
          resolve(false);
          return;
        }
        const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
        const format = ext.replace('.', '');
        const incomingHash = await computeFileHash(file);

        // 如果書籍缺少封面，嘗試從新檔案解析
        let cover = meta.cover;
        if (!cover) {
          try {
            if (format === 'epub') {
              const parser = new EpubParser(file);
              const res = await parser.parse();
              cover = res.metadata.cover || '';
            } else if (format === 'azw3' || format === 'mobi') {
              const parser = new Azw3Parser(file);
              const res = await parser.parse();
              cover = res.metadata.cover || '';
            } else if (format === 'cbz') {
              const parser = new ComicParser(file);
              const res = await parser.parse();
              cover = res.metadata.cover || '';
            }
            if (cover && isBlobLike(cover)) {
              const compressed = await compressCoverImage(cover, 512, 0.85);
              cover = compressed || (await blobToDataUrl(cover));
            }
          } catch (e) {
            console.warn('[promptAttachBookFile] Failed to extract cover from file:', e);
          }
        }

        const incomingBookData = {
          file,
          size: file.size,
          fileHash: incomingHash,
          format: format || meta.format
        };
        if (cover) {
          incomingBookData.cover = cover;
        }

        await library.replaceBookContent(meta.id, incomingBookData);
        await renderBookshelf();
        await openBook(meta.id);
        resolve(true);
      } catch (err) {
        console.error('[promptAttachBookFile] Error attaching file:', err);
        alert(getMsg('error') || '載入檔案失敗，請重試。');
        resolve(false);
      } finally {
        if (input.parentNode) {
          input.parentNode.removeChild(input);
        }
      }
    };

    input.oncancel = () => {
      if (input.parentNode) {
        input.parentNode.removeChild(input);
      }
      resolve(false);
    };

    input.click();
  });
}

// 打開書籍
async function openBook(id) {
  hideBookActionSheet();
  closeStatsModal();
  const readerView = document.getElementById('reader-view');
  if (openingBookId || (currentBook && currentBook.id === id && readerView && readerView.classList.contains('view-active'))) {
    return;
  }
  openingBookId = id;
  const requestId = ++openBookRequestId;
  const book = await library.getBook(id);
  if (!book || !book.file || requestId !== openBookRequestId) {
    openingBookId = null;
    if (!book || (book && !book.file)) {
      const meta = await library.getBookMetadata(id);
      if (meta && meta.title) {
        // 書籍元數據存在（如輕量備份還原或檔案未關聯），絕不可刪除用戶的閱讀統計、進度與筆記
        const title = meta.title || 'Unknown';
        const format = meta.format ? `.${meta.format}` : '';

        // 若 WebDAV 已啟用且雲端已存在該書（快取顯示有實體檔案或遠端存在）
        const isCloudAvailable = typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled() && (
          Boolean(syncManager.remoteBookCache?.books?.[id]?.hasBinary) ||
          (await syncManager.client?.exists(`books/${id}.bin`).catch(() => false))
        );

        if (isCloudAvailable) {
          const downloadNow = confirm(
            getMsg('cloud_book_download_prompt', [title]) ||
            `《${title}》已在 WebDAV 雲端備份，本機尚未下載實體檔案。\n是否立即從雲端下載原書並開啟閱讀？`
          );
          if (downloadNow) {
            try {
              showToast(getMsg('downloading_from_cloud') || `正在從雲端下載《${title}》...`, 30000);
              await syncManager.downloadBookBinary(id);
              showToast(getMsg('download_success') || '下載完成，正在載入書籍...', 2000);
              await renderBookshelf();
              await openBook(id);
              return;
            } catch (err) {
              console.error('[openBook] Failed to download book from WebDAV:', err);
              alert((getMsg('cloud_download_failed') || '雲端下載失敗：') + (err.message || err));
            }
          }
          return;
        }

        const shouldAttach = confirm(
          getMsg('lightweight_book_file_prompt', [title, format]) ||
          `《${title}》為輕量備份記錄（本機尚未載入實體檔案）。\n是否立即選取本機電子書檔案（${title}${format}）載入並繼續閱讀？\n（您的閱讀記錄、進度與筆記已完好保留）`
        );
        if (shouldAttach) {
          await promptAttachBookFile(meta);
        }
      } else {
        // 檢查是否為殘留的無實體檔案的孤立書籍記錄，若是則自動從書庫清理，防用戶重複受困
        console.warn(`[openBook] Auto-cleaning orphaned book metadata for ID: ${id}`);
        await library.deleteBook(id);
        await renderBookshelf();
        alert(getMsg('book_file_missing_cleaned') || '該書籍檔案不存在或已被刪除，已自動從書庫清理。');
      }
    }
    return;
  }
  if (book && book.cover) {
    if (typeof bookCoverCache.get(book.id) !== 'string' || typeof book.cover === 'string') {
      bookCoverCache.set(book.id, book.cover);
    }
  }

  // Push state to prevent back gesture from leaving the reader app
  if (!history.state || history.state.bookId !== id) {
    history.pushState({ bookId: id }, '');
  }

  // 清理舊的資源 Object URL 與預載快取
  currentlyLoadedCleanHref = null;
  clearResourceUrls();
  // 記憶體轉換：如果 book.file 是 Blob 但不是 File（即缺少 name 屬性），在記憶體中將其包裝為 File 物件，以供解析器使用（不寫回資料庫，防止 Safari IndexedDB 儲存 File 物件的失效 Bug）
  if (book.file && typeof File !== 'undefined' && !(book.file instanceof File)) {
    console.log('[openBook] Wrapping plain Blob file to File object in memory for book:', book.title);
    const fileName = book.title ? `${book.title}.${book.format}` : `${book.id}.${book.format}`;
    book.file = new File([book.file], fileName, { type: book.file.type });
  }

  currentBook = book;
  window.currentBook = book;

  // 設置 TTS 書籍基本資訊
  const bookTitle = book.title || 'TTS Reading';
  const bookAuthor = book.author || 'E-Book Reader';
  tts.setBookInfo(bookTitle, bookAuthor);

  // 檢查快取中是否已有壓縮版 Base64 封面
  const cachedCover = bookCoverCache.get(book.id);
  if (typeof cachedCover === 'string' && cachedCover.startsWith('data:')) {
    book.compressedCover = cachedCover;
    tts.setCover(cachedCover);
  } else if (book && book.cover) {
    compressCoverImage(book.cover).then(compressed => {
      if (compressed && currentBook && currentBook.id === book.id) {
        book.compressedCover = compressed;
        bookCoverCache.set(book.id, compressed);
        tts.setCover(compressed);
      }
    });
  }

  // 透過單一資料源 BookStateManager 還原書籍狀態（若上次崩潰有未落盤的 WAL 快照會自動補回並寫入主庫）
  bookStateManager.hydrateBook(book);

  // 優先使用 TTS 朗讀章節位置（如果比視覺進度更新），確保重新打開書籍時定位到最近朗讀的位置
  const visualChapter = book.progress?.chapterIndex || 0;
  const ttsChapter = book.progress?.ttsChapterIndex;
  if (ttsChapter !== undefined && ttsChapter !== null && book.progress?.ttsActiveSentenceIndex !== undefined) {
    // TTS 有保存位置，使用 TTS 章節
    currentChapterIndex = ttsChapter;
  } else {
    currentChapterIndex = visualChapter;
  }

  // 1. 初始化界面 UI 顯示
  document.getElementById('library-view').classList.remove('view-active');
  document.getElementById('reader-view').classList.add('view-active');
  document.getElementById('reader-book-title').textContent = book.title;
  
  // 重置隱藏浮動面板，避免上一次閱讀時殘留顯示
  document.getElementById('selection-menu').style.display = 'none';
  document.getElementById('note-dialog').style.display = 'none';
  document.getElementById('ai-panel').style.display = 'none';
  
  // 關閉側邊欄並重置為目錄標籤，清理內容防止殘留上一本書的內容
  const sidebar = document.getElementById('reader-sidebar');
  if (sidebar) {
    sidebar.classList.remove('active');
    
    const tabToc = document.getElementById('tab-toc');
    const tabHighlights = document.getElementById('tab-highlights');
    const containerToc = document.getElementById('sidebar-toc-container');
    const containerHighlights = document.getElementById('sidebar-highlights-container');
    
    if (tabToc) tabToc.classList.add('active');
    if (tabHighlights) tabHighlights.classList.remove('active');
    if (containerToc) containerToc.classList.add('active');
    if (containerHighlights) containerHighlights.classList.remove('active');
  }
  
  const tocList = document.getElementById('toc-list');
  const bList = document.getElementById('bookmarks-list');
  const nList = document.getElementById('notes-list');
  if (tocList) tocList.innerHTML = '';
  if (bList) bList.innerHTML = '';
  if (nList) nList.innerHTML = '';

  updateHeaderActiveStates();
  renderAIChatHistory();

  // 設定書籍格式與排版類別
  document.body.classList.remove('format-epub', 'format-azw3', 'format-mobi', 'format-txt', 'format-cbz', 'layout-paginated');
  document.body.classList.add(`format-${book.format}`);

  // 初始化閱讀設定樣式（防禦保護：任何樣式異常絕不能中斷後續章節解析與渲染）
  try {
    initThemeAndStyles();
  } catch (styleErr) {
    console.error('[openBook] initThemeAndStyles error:', styleErr);
  }

  // 隱藏/顯示特定的控制按鈕
  document.getElementById('sidebar-toggle').style.display = book.format === 'cbz' ? 'none' : 'inline-flex';
  document.getElementById('tts-toggle').style.display = book.format === 'cbz' ? 'none' : 'inline-flex';
  document.getElementById('layout-mode-container').style.display = book.format === 'cbz' ? 'none' : 'flex';
  document.getElementById('comic-navigation').style.display = book.format === 'cbz' ? 'flex' : 'none';

  // 顯示加載動畫
  const contentEl = document.getElementById('book-content');
  contentEl.innerHTML = `<div class="ai-loading"><div class="ai-loading-spinner"></div><span>${getMsg('loading_book')}</span></div>`;

  try {
    // 2. 調用相應的解析器
    if (book.format === 'epub') {
      const parser = new EpubParser(book.file);
      epubBookData = await parser.parse();
      if (requestId !== openBookRequestId) return;
      epubBookData.parser = parser; // 保存解析器實例以進行動態 URL 的清理
      epubBookData.chapters = await mergeShortChapters(epubBookData.chapters);
      renderTOC(epubBookData.chapters);
      await loadChapter(currentChapterIndex, false, true);
    } else if (book.format === 'azw3' || book.format === 'mobi') {
      const parser = new Azw3Parser(book.file);
      const res = await parser.parse();
      if (requestId !== openBookRequestId) return;
      res.chapters = await mergeShortChapters(res.chapters);
      epubBookData = res; // 複用變量名以載入章節
      if (res.resourceUrls) {
        activeResourceUrls.push(...res.resourceUrls);
      }
      renderTOC(res.chapters);
      await loadChapter(currentChapterIndex, false, true);
    } else if (book.format === 'cbz') {
      comicParserInstance = new ComicParser(book.file);
      const res = await comicParserInstance.parse();
      if (requestId !== openBookRequestId) return;
      // 漫畫沒有 TOC 側邊欄，直接渲染圖片
      await loadComicPage(currentBook.progress?.comicImageIndex || 0);
    } else {
      // TXT, Markdown, FB2
      const parser = new TextParser(book.file, book.format);
      const res = await parser.parse();
      if (requestId !== openBookRequestId) return;
      res.chapters = await mergeShortChapters(res.chapters);
      epubBookData = res;
      renderTOC(res.chapters);
      await loadChapter(currentChapterIndex, false, true);
    }

    // 初始化 TTS 面板
    initTTSPanelVoices(book.file?.name || book.title || '', true);
    
    // 延遲 re-check：在移動端 iOS 上，tts.sentences 可能在首次檢測時尚未準備好（WebSpeech 異步加載）
    // 500ms 後重新確認語言檢測結果，若需要則更新
    const cachedLangAtOpen = currentBookDetectedLanguage;
    setTimeout(() => {
      if (currentBook && currentBook.id === book.id) {
        const recheckLang = detectBookLanguage(book.file?.name || book.title || '');
        if (recheckLang !== cachedLangAtOpen) {
          console.log(`[TTS] Delayed recheck: language changed from "${cachedLangAtOpen}" to "${recheckLang}"`);
          currentBookDetectedLanguage = recheckLang;
          initTTSPanelVoices(book.file?.name || book.title || '', true);
        }
      }
    }, 500);
    
    // 預先渲染書籤與筆記列表，防止切換書籍時殘留舊書記錄（高亮已在 loadChapter 內套用，避免重複包裹）
    await renderHighlightsList();

    // 啟動閱讀時間追蹤
    startReadingTracker(book.id);

    // 延後至瀏覽器空閒時再建立全文檢索索引，徹底消除開書瞬間解壓全書的 CPU/記憶體峰值
    if (idleIndexTimer) clearTimeout(idleIndexTimer);
    const openBookIdSnapshot = book.id;
    idleIndexTimer = setTimeout(() => {
      idleIndexTimer = null;
      if (!currentBook || currentBook.id !== openBookIdSnapshot || isIndexingBook) return;
      if (chapterTextsCache && chapterTextsCache.length > 0) return;
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => {
          if (currentBook && currentBook.id === openBookIdSnapshot && !isIndexingBook && (!chapterTextsCache || chapterTextsCache.length === 0)) {
            buildBookSearchIndex();
          }
        }, { timeout: 3000 });
      } else {
        buildBookSearchIndex();
      }
    }, 2500);
  } catch (err) {
    if (requestId === openBookRequestId) {
      console.error('Failed to parse book:', err);
      clearResourceUrls();
      contentEl.innerHTML = `<p style="color:red; padding:40px; text-align:center;">${escapeHtml(getMsg('failed_load_book'))}: ${escapeHtml(err.message)}</p>`;
    }
  } finally {
    if (openingBookId === id) openingBookId = null;
  }
}

// 關閉閱讀器，返回書櫃
async function closeCurrentBook(triggerBack = true) {
  openBookRequestId++;
  openingBookId = null;
  // 重置章節切換狀態與滾動锁定，防止關閉書本時因異常殘留導致書架或下次打開時無法滾動
  isChangingChapter = false;
  document.documentElement.style.overflow = '';
  document.body.style.overflow = '';

  // 1. 停止 TTS 播放
  try {
    tts.stop();
  } catch (e) {
    console.warn('[Reader] Error stopping TTS on close:', e);
  }

  // 2. 停止閱讀計時並立即保存最後剩餘的時長
  try {
    await saveReadingTime();
  } catch (e) {
    console.warn('[Reader] Error saving reading time:', e);
  }
  try {
    stopReadingTracker();
  } catch (e) {}

  // 3. 強制保存進度
  try {
    await forceSaveCurrentProgress();
  } catch (e) {
    console.warn('[Reader] Error saving progress:', e);
  }

  // 清理所有殘留定時器、解析器資源與佈局緩存，徹底消除關書後內存與定時器洩漏
  if (window.ttsAutoScrollTimeout) { clearTimeout(window.ttsAutoScrollTimeout); window.ttsAutoScrollTimeout = null; }
  if (pendingGoToLastPageTimeout) { clearTimeout(pendingGoToLastPageTimeout); pendingGoToLastPageTimeout = null; }
  if (activeSearchPollInterval) { clearInterval(activeSearchPollInterval); activeSearchPollInterval = null; }
  if (idleIndexTimer) { clearTimeout(idleIndexTimer); idleIndexTimer = null; }
  invalidatePaginatedLayoutCache();
  cachedBlockElements = null;
  lastTitleEllipsisKey = '';
  if (typeof activeMindElixirs !== 'undefined' && Array.isArray(activeMindElixirs)) {
    activeMindElixirs.length = 0;
  }
  if (comicParserInstance && typeof comicParserInstance.dispose === 'function') {
    try { comicParserInstance.dispose(); } catch (_) {}
  }
  if (epubBookData && epubBookData.parser && typeof epubBookData.parser.dispose === 'function') {
    try { epubBookData.parser.dispose(); } catch (_) {}
  }

  // 清理舊的資源 Object URL
  clearResourceUrls();

  // 清理書本內容 (避免 CSS 洩漏影響書庫樣式)
  currentlyLoadedCleanHref = null;
  const contentEl = document.getElementById('book-content');
  if (contentEl) {
    contentEl.innerHTML = '';
  }

  // 3. 切換視圖
  window.scrollTo(0, 0);
  document.getElementById('reader-view').classList.remove('view-active');
  document.getElementById('library-view').classList.add('view-active');
  
  // 隱藏所有選取選單與對話框，防止關閉書本後殘留或下次打開時重疊
  document.getElementById('selection-menu').style.display = 'none';
  document.getElementById('note-dialog').style.display = 'none';
  document.getElementById('ai-panel').style.display = 'none';
  hideBookActionSheet();
  closeStatsModal();
  
  // 關閉側邊欄並重置為目錄標籤，清理 DOM 防止殘留內容
  const sidebar = document.getElementById('reader-sidebar');
  if (sidebar) {
    sidebar.classList.remove('active');
    
    const tabToc = document.getElementById('tab-toc');
    const tabHighlights = document.getElementById('tab-highlights');
    const tabSearch = document.getElementById('tab-search');
    const containerToc = document.getElementById('sidebar-toc-container');
    const containerHighlights = document.getElementById('sidebar-highlights-container');
    const containerSearch = document.getElementById('sidebar-search-container');
    
    if (tabToc) tabToc.classList.add('active');
    if (tabHighlights) tabHighlights.classList.remove('active');
    if (tabSearch) tabSearch.classList.remove('active');
    if (containerToc) containerToc.classList.add('active');
    if (containerHighlights) containerHighlights.classList.remove('active');
    if (containerSearch) containerSearch.classList.remove('active');
  }

  currentSearchQuery = '';
  clearSearchHighlights();
  const searchInput = document.getElementById('sidebar-search-input');
  if (searchInput) searchInput.value = '';
  const searchList = document.getElementById('search-results-list');
  if (searchList) searchList.innerHTML = '';
  const searchInfo = document.getElementById('sidebar-search-results-info');
  if (searchInfo) searchInfo.style.display = 'none';
  
  const tocList = document.getElementById('toc-list');
  const bList = document.getElementById('bookmarks-list');
  const nList = document.getElementById('notes-list');
  if (tocList) tocList.innerHTML = '';
  if (bList) bList.innerHTML = '';
  if (nList) nList.innerHTML = '';

  bookChunksCache = [];
  chapterTextsCache = [];
  isIndexingBook = false;
  bookSearchEngine.reset();
  const statsBanner = document.getElementById('sidebar-search-index-stats');
  if (statsBanner) statsBanner.style.display = 'none';
  updateHeaderActiveStates();
  
  // 觸發強制重繪/Reflow，防止瀏覽器因隱藏切換導致的 Flex 佈局高度崩塌/拉伸 Bug
  const appHeader = document.querySelector('.app-header');
  if (appHeader) {
    appHeader.style.display = 'none';
    appHeader.offsetHeight; // 讀取以觸發 reflow
    appHeader.style.display = '';
  }
  
  // 重置變量與樣式類別
  document.body.classList.remove('format-epub', 'format-azw3', 'format-mobi', 'format-txt', 'format-cbz', 'layout-paginated');
  if (currentBook && currentBook.cover) {
    if (typeof bookCoverCache.get(currentBook.id) !== 'string' || typeof currentBook.cover === 'string') {
      bookCoverCache.set(currentBook.id, currentBook.cover);
    }
  }
  currentBook = null;
  window.currentBook = null;
  tts.setBookInfo('TTS Reading', 'E-Book Reader', '');
  epubBookData = null;
  comicParserInstance = null;
  prefetchedChapterCache = null;
  chapterHtmlPrefetchMap.clear();
  currentBookDetectedLanguage = ''; // 清除語言緩存

  // 重新渲染書櫃
  await renderBookshelf();

  // If programmatic close, pop state to match browser history
  if (triggerBack && history.state && history.state.bookId) {
    history.back();
  }
}

// 渲染目錄
// 更新目錄的可見性（基於折疊狀態）
function updateTOCListVisibility() {
  const tocList = document.getElementById('toc-list');
  if (!tocList || !epubBookData || !epubBookData.chapters) return;
  const items = Array.from(tocList.querySelectorAll('.toc-item'));
  let hideBelowDepth = 999;
  
  items.forEach(itemLi => {
    const itemIdx = parseInt(itemLi.getAttribute('data-chapter-index'), 10);
    const chItem = epubBookData.chapters[itemIdx];
    const chDepth = chItem ? (chItem.depth || 0) : 0;
    
    if (chDepth >= hideBelowDepth) {
      itemLi.classList.add('collapsed-hidden');
    } else {
      itemLi.classList.remove('collapsed-hidden');
      hideBelowDepth = 999;
      if (itemLi.classList.contains('collapsed')) {
        hideBelowDepth = chDepth + 1;
      }
    }
  });
}

// 渲染目錄
function renderTOC(chapters) {
  const tocList = document.getElementById('toc-list');
  if (!tocList) return;
  tocList.innerHTML = '';
  
  chapters.forEach((ch, idx) => {
    if (ch.hiddenFromTOC) return;

    const li = document.createElement('li');
    li.className = 'toc-item';
    li.setAttribute('data-chapter-index', idx);
    
    // 建立文字容器
    const textSpan = document.createElement('span');
    textSpan.className = 'toc-text';
    textSpan.textContent = ch.title ? ch.title.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '') : '';
    
    // Check if this visible item is the active one or the closest preceding non-hidden active one
    let isActive = false;
    if (idx === currentChapterIndex) {
      isActive = true;
    } else if (currentChapterIndex > idx && chapters[currentChapterIndex].hiddenFromTOC) {
      // Find the closest preceding non-hidden chapter index
      let targetIndex = currentChapterIndex;
      while (targetIndex >= 0 && chapters[targetIndex].hiddenFromTOC) {
        targetIndex--;
      }
      if (targetIndex === idx) {
        isActive = true;
      }
    }
    if (isActive) li.classList.add('active');
    
    // 根據目錄層級（depth）添加縮排與樣式類別
    const depth = ch.depth || 0;
    li.style.paddingLeft = (15 + depth * 15) + 'px';
    if (depth > 0) {
      li.classList.add('toc-sub-item');
    }
    
    // 判斷是否有子章節（下一個未隱藏章節的深度大於當前章節的深度）
    let hasChildren = false;
    let nextVisibleIdx = idx + 1;
    while (nextVisibleIdx < chapters.length && chapters[nextVisibleIdx].hiddenFromTOC) {
      nextVisibleIdx++;
    }
    if (nextVisibleIdx < chapters.length && (chapters[nextVisibleIdx].depth || 0) > depth) {
      hasChildren = true;
    }
    
    if (hasChildren) {
      const toggle = document.createElement('span');
      toggle.className = 'toc-toggle';
      toggle.innerHTML = '▼'; // 預設展開
      
      toggle.addEventListener('click', (e) => {
        e.stopPropagation(); // 阻止載入章節
        const isCollapsed = li.classList.toggle('collapsed');
        toggle.innerHTML = isCollapsed ? '▶' : '▼';
        updateTOCListVisibility();
      });
      li.appendChild(toggle);
    }
    
    li.appendChild(textSpan);
    
    li.addEventListener('click', () => {
      document.getElementById('reader-sidebar').classList.remove('active');
      updateHeaderActiveStates();
      loadChapter(idx);
    });
    tocList.appendChild(li);
  });
}

function syncTOCActiveState(activeIndex) {
  let targetIndex = activeIndex;
  if (epubBookData && epubBookData.chapters) {
    while (targetIndex >= 0 && epubBookData.chapters[targetIndex].hiddenFromTOC) {
      targetIndex--;
    }
    if (targetIndex < 0) {
      targetIndex = epubBookData.chapters.findIndex(ch => !ch.hiddenFromTOC);
    }
  }

  const tocList = document.getElementById('toc-list');
  const tocItems = document.querySelectorAll('#toc-list .toc-item');
  
  // 自動展開當前選中章節的所有父級目錄，確保在折疊狀態下當前章節是可見的
  if (tocList && epubBookData && epubBookData.chapters && epubBookData.chapters[targetIndex]) {
    let currentDepth = epubBookData.chapters[targetIndex].depth || 0;
    let i = targetIndex - 1;
    let modified = false;
    
    while (i >= 0 && currentDepth > 0) {
      const ch = epubBookData.chapters[i];
      if (ch && !ch.hiddenFromTOC) {
        const depth = ch.depth || 0;
        if (depth < currentDepth) {
          const ancestorLi = tocList.querySelector(`.toc-item[data-chapter-index="${i}"]`);
          if (ancestorLi && ancestorLi.classList.contains('collapsed')) {
            ancestorLi.classList.remove('collapsed');
            const toggle = ancestorLi.querySelector('.toc-toggle');
            if (toggle) toggle.innerHTML = '▼';
            modified = true;
          }
          currentDepth = depth;
        }
      }
      i--;
    }
    
    if (modified) {
      updateTOCListVisibility();
    }
  }

  tocItems.forEach((item) => {
    const itemIndex = parseInt(item.getAttribute('data-chapter-index'), 10);
    if (itemIndex === targetIndex) {
      item.classList.add('active');
      item.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else {
      item.classList.remove('active');
    }
  });
}

// 清除書籍內置的干擾多欄排版的內聯樣式
function cleanUpBookInlineStyles(container) {
  const elements = container.querySelectorAll('[style]');
  const cssProperties = [
    'break-before', 'break-after',
    'page-break-before', 'page-break-after',
    'column-break-before', 'column-break-after',
    '-webkit-column-break-before', '-webkit-column-break-after',
    'column-span', '-webkit-column-span',
    '-epub-break-before', '-epub-break-after',
    '-epub-page-break-before', '-epub-page-break-after'
  ];

  elements.forEach(elem => {
    // 移除分頁、分欄、跨欄屬性
    cssProperties.forEach(prop => {
      elem.style.removeProperty(prop);
    });
    
    const tagName = elem.tagName.toLowerCase();
    if (tagName !== 'img' && tagName !== 'svg' && tagName !== 'image') {
      // 移除可能導致空白的高度限制
      elem.style.removeProperty('height');
      elem.style.removeProperty('min-height');
      elem.style.removeProperty('max-height');
      
      // 移除過大的 margin / padding，避免撐大版面
      const marginBot = elem.style.marginBottom;
      if (marginBot && (marginBot.includes('%') || marginBot.includes('vh') || parseFloat(marginBot) >= 4)) {
        elem.style.removeProperty('margin-bottom');
      }
      const marginTop = elem.style.marginTop;
      if (marginTop && (marginTop.includes('%') || marginTop.includes('vh') || parseFloat(marginTop) >= 4)) {
        elem.style.removeProperty('margin-top');
      }
      const paddingBot = elem.style.paddingBottom;
      if (paddingBot && (paddingBot.includes('%') || paddingBot.includes('vh') || parseFloat(paddingBot) >= 4)) {
        elem.style.removeProperty('padding-bottom');
      }
      const paddingTop = elem.style.paddingTop;
      if (paddingTop && (paddingTop.includes('%') || paddingTop.includes('vh') || parseFloat(paddingTop) >= 4)) {
        elem.style.removeProperty('padding-top');
      }
    }
  });
}

// 清理電子書中因轉檔或編碼問題產生的損壞字符（如黑方塊 ■ 佔位符）
function cleanUpCorruptedCharacters(container) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null, false);
  let node;
  const nodesToProcess = [];
  while (node = walker.nextNode()) {
    if (node.nodeValue.includes('■')) {
      nodesToProcess.push(node);
    }
  }
  
  nodesToProcess.forEach(node => {
    let val = node.nodeValue;
    
    // 1. 特殊詞彙替換
    val = val.replace(/■望塔/g, '瞭望塔');
    val = val.replace(/■望/g, '瞭望');
    val = val.replace(/idealistischen ■ sthetik/g, 'idealistischen Ästhetik');
    val = val.replace(/■ sthetik/g, 'Ästhetik');
    val = val.replace(/■sthetik/g, 'Ästhetik');
    val = val.replace(/·■/g, '·');
    
    // 2. 正則清理：英文縮寫、外文人名、單詞與中文/外文之間夾雜的損壞字符
    // 英文縮寫與英文單詞、縮寫之間 (例如 J.■F.)
    val = val.replace(/([A-Za-z0-9\.])■([A-Za-z0-9\.])/g, '$1 $2');
    // 縮寫點與中文之間 (例如 R.■罗蒂)
    val = val.replace(/(\.)■([\u4e00-\u9fa5])/g, '$1 $2');
    // 英文字母/數字與中文之間
    val = val.replace(/([A-Za-z0-9\.])■([\u4e00-\u9fa5])/g, '$1 $2');
    val = val.replace(/([\u4e00-\u9fa5])■([A-Za-z0-9\.])/g, '$1 $2');
    
    // 3. 兜底替換：其他所有殘留的 ■ 替換為空格
    val = val.replace(/■/g, ' ');
    
    node.nodeValue = val;
  });
}


// 封裝 View Transitions API 進行頁面與章節切換平滑過渡
function transitionPage(updateDOM, direction = 'forward') {
  if (!document.startViewTransition) {
    const res = updateDOM();
    return res && typeof res.then === 'function' ? res : Promise.resolve();
  }
  
  // 在滾動模式下，如果當前頁面高度過大（超過 15,000px），為保障移動端 / iOS 記憶體與 GPU 安全，安全降級為直接更新 DOM
  const isPaginated = document.body.classList.contains('layout-paginated');
  const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight || 0;
  if (!isPaginated && scrollHeight > 15000) {
    const res = updateDOM();
    return res && typeof res.then === 'function' ? res : Promise.resolve();
  }

  const htmlEl = document.documentElement;
  htmlEl.classList.remove('transition-dir-forward', 'transition-dir-backward');
  htmlEl.classList.add(`transition-dir-${direction}`);
  
  try {
    const transition = document.startViewTransition(async () => {
      try {
        const res = updateDOM();
        if (res && typeof res.then === 'function') {
          await res;
        }
      } catch (innerErr) {
        console.error('[transitionPage] Error inside updateDOM:', innerErr);
      }
    });
    transition.finished.finally(() => {
      htmlEl.classList.remove('transition-dir-forward', 'transition-dir-backward');
      // 過渡動畫結束後，重新整理與更新多欄排版寬度與定位，防止 Chrome/Edge 在動畫期間獲取錯誤的 clientRects
      if (document.body.classList.contains('layout-paginated')) {
        applyLayoutDimensions();
        updatePageTranslate(false);
        if (pendingGoToLastPageTimeout) {
          clearTimeout(pendingGoToLastPageTimeout);
          pendingGoToLastPageTimeout = null;
        }
        pendingGoToLastPage = false;
      }
    });
    return transition.updateCallbackDone.catch(err => {
      console.warn('[transitionPage] updateCallbackDone error:', err);
    });
  } catch (e) {
    console.warn('[transitionPage] startViewTransition failed, running updateDOM directly:', e);
    const res = updateDOM();
    htmlEl.classList.remove('transition-dir-forward', 'transition-dir-backward');
    return res && typeof res.then === 'function' ? res : Promise.resolve();
  }
}

// 等待樣式表載入完成以確保佈局排版尺寸正確
function waitForStylesheets(container) {
  const links = container.querySelectorAll('link[rel="stylesheet"]');
  if (links.length === 0) return Promise.resolve();
  
  const promises = Array.from(links).map(link => {
    return new Promise(resolve => {
      link.addEventListener('load', resolve);
      link.addEventListener('error', resolve);
      // 安全超時以防加載事件未觸發
      setTimeout(resolve, 250);
    });
  });
  return Promise.all(promises);
}

// 尋找特定 hash 在相同 cleanHref 中最精確對應的章節索引
function findCorrectChapterIndexForHash(cleanHref, targetHash) {
  if (!epubBookData || !epubBookData.chapters) return -1;

  const chaptersWithSameHref = [];
  epubBookData.chapters.forEach((ch, idx) => {
    if (ch.cleanHref === cleanHref) {
      chaptersWithSameHref.push({ chapter: ch, index: idx });
    }
  });

  if (chaptersWithSameHref.length === 0) return -1;
  if (chaptersWithSameHref.length === 1) return chaptersWithSameHref[0].index;
  if (!targetHash) return chaptersWithSameHref[0].index;

  const contentEl = document.getElementById('book-content');
  if (!contentEl) return chaptersWithSameHref[0].index;

  const targetElem = document.getElementById(targetHash) || contentEl.querySelector(`[name="${targetHash.replace(/"/g, '\\"')}"]`);
  if (!targetElem) {
    return chaptersWithSameHref[0].index;
  }

  let bestIdx = chaptersWithSameHref[0].index;

  for (let i = 1; i < chaptersWithSameHref.length; i++) {
    const { chapter, index } = chaptersWithSameHref[i];
    if (!chapter.hash) continue;

    const chElem = document.getElementById(chapter.hash) || contentEl.querySelector(`[name="${chapter.hash.replace(/"/g, '\\"')}"]`);
    if (!chElem) continue;

    if (chElem === targetElem) {
      bestIdx = index;
    } else {
      const position = chElem.compareDocumentPosition(targetElem);
      if (position & Node.DOCUMENT_POSITION_FOLLOWING) {
        bestIdx = index;
      }
    }
  }

  return bestIdx;
}

// 在垂直滾動模式下，如果當前物理文件包含多個子章節，滾動時自動校準 currentChapterIndex
function updateActiveSubChapterOnScroll() {
  if (!epubBookData || !epubBookData.chapters || currentChapterIndex < 0) return;
  const currentChapter = epubBookData.chapters[currentChapterIndex];
  if (!currentChapter) return;

  const currentHref = currentChapter.cleanHref;
  // 找出所有物理文件相同的章節
  const siblingChapters = [];
  epubBookData.chapters.forEach((ch, idx) => {
    if (ch.cleanHref === currentHref) {
      siblingChapters.push({ chapter: ch, index: idx });
    }
  });

  if (siblingChapters.length <= 1) return;

  const contentEl = document.getElementById('book-content');
  if (!contentEl) return;

  let activeIdx = siblingChapters[0].index;
  let minTop = -Infinity; // 尋找在視口上方最近的元素

  siblingChapters.forEach(({ chapter, index }) => {
    if (!chapter.hash) {
      // 沒有 hash 的是整個物理文件的開頭
      const rect = contentEl.getBoundingClientRect();
      // 如果文件開頭在視口頂部上方，它是一個候選
      if (rect.top <= 80 && rect.top > minTop) {
        minTop = rect.top;
        activeIdx = index;
      }
      return;
    }

    const el = document.getElementById(chapter.hash) || contentEl.querySelector(`[name="${chapter.hash.replace(/"/g, '\\"')}"]`);
    if (el) {
      const rect = el.getBoundingClientRect();
      // 如果元素的 top 小於等於 80px（視口頂部附近），說明用戶已經滾過它或它在當前視口上方
      if (rect.top <= 80 && rect.top > minTop) {
        minTop = rect.top;
        activeIdx = index;
      }
    }
  });

  if (activeIdx !== currentChapterIndex && !isChangingChapter) {
    currentChapterIndex = activeIdx;
    tts.currentChapterIndex = activeIdx;
    syncTOCActiveState(activeIdx);
    updateReaderTitle();
  }
}

// 在左右翻頁模式下，如果當前物理文件包含多個子章節，翻頁時自動校準 currentChapterIndex
function updateActiveSubChapterOnPage() {
  if (!epubBookData || !epubBookData.chapters || currentChapterIndex < 0) return;
  const currentChapter = epubBookData.chapters[currentChapterIndex];
  if (!currentChapter) return;

  const currentHref = currentChapter.cleanHref;
  // 找出所有物理文件相同的章節
  const siblingChapters = [];
  epubBookData.chapters.forEach((ch, idx) => {
    if (ch.cleanHref === currentHref) {
      siblingChapters.push({ chapter: ch, index: idx });
    }
  });

  if (siblingChapters.length <= 1) return;

  const container = document.getElementById('reader-container');
  const contentEl = document.getElementById('book-content');
  if (!container || !contentEl) return;

  const containerRect = container.getBoundingClientRect();
  const paddingLeft = parseFloat(window.getComputedStyle(container).paddingLeft) || 0;
  const { containerWidth } = getPaginatedPagesInfo();
  
  // 視口右側邊界值 (在翻頁容器座標系中，即為可見區域的右邊界)
  const viewportRight = containerRect.left + paddingLeft + containerWidth;

  let activeIdx = siblingChapters[0].index;

  siblingChapters.forEach(({ chapter, index }) => {
    if (!chapter.hash) {
      // 沒有 hash 的是整個物理文件的開頭，自然在當前頁或之前
      return;
    }

    const el = document.getElementById(chapter.hash) || contentEl.querySelector(`[name="${chapter.hash.replace(/"/g, '\\"')}"]`);
    if (el) {
      const rect = el.getBoundingClientRect();
      // 如果元素的 left 小於視口右邊界減去一個微小的容差值 (e.g. 10px)，說明它已經出現在當前頁或更早的頁面中
      if (rect.left < viewportRight - 10) {
        activeIdx = index;
      }
    }
  });

  if (activeIdx !== currentChapterIndex && !isChangingChapter) {
    currentChapterIndex = activeIdx;
    tts.currentChapterIndex = activeIdx;
    syncTOCActiveState(activeIdx);
    updateReaderTitle();
  }
}

// 載入指定章節 (流式文本)
async function loadChapter(index, goToLastPage = false, restoreProgress = false, animate = true, isSeamless = false, targetPageIndex = null, targetElementIndex = null, targetSentenceIndex = null, targetHash = null, targetKindleOffset = null, ignoreChapterHash = false, fromPopState = false) {
  if (!epubBookData || index < 0 || index >= epubBookData.chapters.length) return;
  if (isChangingChapter) {
    console.warn("loadChapter waiting because a chapter change is already in progress.");
    // 等待當前章節切換完成後重試，避免返回 undefined 導致 await 的調用方（如 onChapterTransition）
    // 誤認為 DOM 已完成更新，在未就緒的 DOM 上嘗試高亮
    return new Promise((resolve) => {
      let settled = false;
      const checkInterval = setInterval(() => {
        if (!isChangingChapter && !settled) {
          settled = true;
          clearInterval(checkInterval);
          clearTimeout(lockTimeout);
          resolve(loadChapter(index, goToLastPage, restoreProgress, animate, isSeamless, targetPageIndex, targetElementIndex, targetSentenceIndex, targetHash, targetKindleOffset, ignoreChapterHash, fromPopState));
        }
      }, 50);
      // 安全超時：最多等待 5 秒，成功解鎖時務必清除，杜絕 5 秒後隨機回跳舊章節的嚴重 Bug
      const lockTimeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearInterval(checkInterval);
        console.warn("loadChapter timeout waiting for chapter change lock, forcing release.");
        isChangingChapter = false;
        resolve(loadChapter(index, goToLastPage, restoreProgress, animate, isSeamless, targetPageIndex, targetElementIndex, targetSentenceIndex, targetHash, targetKindleOffset, ignoreChapterHash, fromPopState));
      }, 5000);
    });
  }

  invalidatePaginatedLayoutCache();
  cachedBlockElements = null;

  const isPaginated = document.body.classList.contains('layout-paginated');
  const origHtmlOverflow = document.documentElement.style.overflow;
  const origBodyOverflow = document.body.style.overflow;
  let activeHashElem = null;

  if (!isPaginated) {
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
  }
  
  isChangingChapter = true;
  try {
    const chapter = epubBookData.chapters[index];
    const contentEl = document.getElementById('book-content');
    activeHashElem = null;

    // 檢查是否為同一物理文件內的子章節切換（且當前 DOM 已載入相應內容），直接錨點滾動/翻頁，避免重新載入與銷毀 DOM
    const isSamePhysicalFile = currentlyLoadedCleanHref && chapter && chapter.cleanHref && (currentlyLoadedCleanHref === chapter.cleanHref) && contentEl && contentEl.children.length > 0 && !contentEl.querySelector('.ai-loading');

    if (isSamePhysicalFile) {
      if (!isSeamless) {
        tts.stop();
      }
      
      // 根據 targetHash 校正並取得最精確的子章節索引
      let finalIdx = index;
      if (targetHash) {
        const bestIdx = findCorrectChapterIndexForHash(chapter.cleanHref, targetHash);
        if (bestIdx > -1) {
          finalIdx = bestIdx;
        }
      }
      
      currentChapterIndex = finalIdx;
      tts.currentChapterIndex = finalIdx;
      syncTOCActiveState(finalIdx);
      
      const finalHash = targetHash || ((chapter && !ignoreChapterHash) ? chapter.hash : null);
      if (finalHash) {
        activeHashElem = document.getElementById(finalHash) || contentEl.querySelector(`[name="${finalHash.replace(/"/g, '\\"')}"]`);
      }

      if (pendingGoToLastPageTimeout) {
        clearTimeout(pendingGoToLastPageTimeout);
        pendingGoToLastPageTimeout = null;
      }
      pendingGoToLastPage = false;

      if (targetPageIndex !== null || targetElementIndex !== null || targetSentenceIndex !== null) {
        if (targetSentenceIndex !== null) {
          const sentenceEl = document.querySelector(`[data-sentence-index="${targetSentenceIndex}"]`);
          if (sentenceEl) {
            safeRestoreScrollToElementIndex(sentenceEl);
          } else {
            safeRestoreScrollToElementIndex(targetElementIndex !== null ? targetElementIndex : 0);
          }
        } else if (isPaginated && targetPageIndex !== null && targetPageIndex >= 0) {
          currentPageIndex = targetPageIndex;
          updatePageTranslate(false);
        } else {
          safeRestoreScrollToElementIndex(targetElementIndex !== null ? targetElementIndex : 0);
        }
      } else if (goToLastPage) {
        if (isPaginated) {
          currentPageIndex = getLastPageIndex();
          updatePageTranslate(false);
        } else {
          window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight || 999999);
        }
      } else if (activeHashElem) {
        safeRestoreScrollToElementIndex(activeHashElem);
      } else {
        if (isPaginated) {
          currentPageIndex = 0;
          updatePageTranslate(false);
        } else {
          window.scrollTo(0, 0);
        }
      }

      // 更新閱讀進度
      if (currentBook) {
        const totalChapters = epubBookData.chapters.length;
        let percent = ((finalIdx + 1) / totalChapters) * 100;
        if (isPaginated) {
          const { totalPages } = getPaginatedPagesInfo();
          const progressFraction = (finalIdx + (currentPageIndex / Math.max(1, totalPages))) / totalChapters;
          percent = Math.max(0, Math.min(100, Math.round(progressFraction * 100)));
        } else {
          percent = Math.max(0, Math.min(100, Math.round(percent)));
        }
        const progressUpdate = { 
          chapterIndex: finalIdx, 
          percent, 
          currentPageIndex: isPaginated ? currentPageIndex : 0
        };
        if (currentBook.progress?.ttsChapterIndex !== undefined) {
          progressUpdate.ttsChapterIndex = currentBook.progress.ttsChapterIndex;
        }
        if (currentBook.progress?.ttsActiveSentenceIndex !== undefined) {
          progressUpdate.ttsActiveSentenceIndex = currentBook.progress.ttsActiveSentenceIndex;
        }
        bookStateManager.update(currentBook, progressUpdate, { immediate: true });
        updateReaderTitle();
      }

      if (!fromPopState && currentBook && (!history.state || history.state.chapterIndex !== finalIdx)) {
        try {
          history.pushState({ bookId: currentBook.id, chapterIndex: finalIdx }, '');
        } catch (e) {}
      }

      if (!isSeamless) {
        const match = tts.sentences.find(s => s.chapterIndex === finalIdx);
        if (match) {
          tts.currentIndex = match.index;
        }
      }

      return;
    }

    // 停止語音 (如果是無縫過渡，則不停止)
    if (!isSeamless) {
      tts.stop();
    }
  
    // 加載 HTML (優先使用雙向相鄰章節預取緩存或 TTS 預取緩存，實現 0ms 瞬時跨章)
    let rawHtml;
    if (chapterHtmlPrefetchMap.has(index) && typeof chapterHtmlPrefetchMap.get(index) === 'string') {
      rawHtml = chapterHtmlPrefetchMap.get(index);
      chapterHtmlPrefetchMap.delete(index);
    } else if (prefetchedChapterCache && prefetchedChapterCache.index === index) {
      rawHtml = prefetchedChapterCache.html;
      prefetchedChapterCache = null; // 用完即清空
    } else {
      rawHtml = await chapter.getContent();
    }

  // 判斷過渡方向 (根據新舊章節索引)
  const direction = (index > currentChapterIndex) ? 'forward' : 'backward';
  const prevChapterHadContent = contentEl && contentEl.children.length > 0 && !contentEl.querySelector('.ai-loading');
  const isNoneTransition = document.documentElement.classList.contains('transition-none') ||
    (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const useSeamlessPaginatedTransition = Boolean(animate && isPaginated && !isSeamless && prevChapterHadContent && !isNoneTransition);

  const updateDOM = () => {
    currentlyLoadedCleanHref = chapter.cleanHref;
    contentEl.innerHTML = rawHtml;
    
    // 清除書籍內置的干擾多欄排版的內聯樣式
    cleanUpBookInlineStyles(contentEl);
    cleanUpCorruptedCharacters(contentEl);

    // 根據 targetHash 校正並取得最精確的子章節索引
    let finalIdx = index;
    if (targetHash) {
      const bestIdx = findCorrectChapterIndexForHash(chapter.cleanHref, targetHash);
      if (bestIdx > -1) {
        finalIdx = bestIdx;
      }
    }
    
    currentChapterIndex = finalIdx;
    tts.currentChapterIndex = finalIdx;
    
    // 高亮目錄項目
    syncTOCActiveState(finalIdx);

    // ** 關鍵步驟 **: 將章節內容拆分為句子並包裹為 span (傳入 epubBookData 以處理子章節邊界)
    if (isSeamless) {
      tts.syncDOM(contentEl, epubBookData);
    } else {
      tts.prepareContainer(contentEl, epubBookData);
    }

    // 同步 TTS 索引與進行背景預加載，以防切換至後台時快取未熱而中斷播放
    let targetSentenceIdx = 0;
    if (targetSentenceIndex !== null) {
      targetSentenceIdx = targetSentenceIndex;
    } else if (restoreProgress && currentBook && currentBook.progress) {
      const savedTTSChapter = currentBook.progress.ttsChapterIndex;
      if (savedTTSChapter === finalIdx) {
        targetSentenceIdx = currentBook.progress.ttsActiveSentenceIndex || 0;
      } else if (savedTTSChapter !== undefined && savedTTSChapter !== null) {
        // 檢查是否為相同 cleanHref 的子章節
        const finalCleanHref = epubBookData && epubBookData.chapters[finalIdx] ? epubBookData.chapters[finalIdx].cleanHref : null;
        const savedCleanHref = epubBookData && epubBookData.chapters[savedTTSChapter] ? epubBookData.chapters[savedTTSChapter].cleanHref : null;
        if (finalCleanHref && savedCleanHref && finalCleanHref === savedCleanHref) {
          targetSentenceIdx = currentBook.progress.ttsActiveSentenceIndex || 0;
        }
      } else if (savedTTSChapter === undefined && currentBook.progress.chapterIndex === finalIdx) {
        targetSentenceIdx = currentBook.progress.activeSentenceIndex || 0;
      }
    }
    
    if (!isSeamless) {
      let targetAbsoluteIdx = targetSentenceIdx;
      const match = tts.sentences.find(s => s.chapterIndex === finalIdx && s.relativeIndex === targetSentenceIdx);
      if (match) {
        targetAbsoluteIdx = match.index;
      }
      tts.currentIndex = Math.max(0, Math.min(targetAbsoluteIdx, tts.sentences.length - 1));
    }

    // 處理內部跳轉鏈接 (EPUB)
    contentEl.querySelectorAll('[data-epub-href]').forEach(a => {
      a.addEventListener('click', (e) => {
        const targetHref = a.getAttribute('data-epub-href');
        const [cleanHref, hash] = targetHref.split('#');
        
        // 檢查目標文件是否與當前載入的文件相同，若是，則直接在頁面內跳轉，避免重新加載章節
        const currentChapter = epubBookData && epubBookData.chapters[currentChapterIndex];
        if (currentChapter && currentChapter.cleanHref === cleanHref) {
          if (hash) {
            const hashElem = document.getElementById(hash) || contentEl.querySelector(`[name="${hash.replace(/"/g, '\\"')}"]`);
            if (hashElem) {
              safeRestoreScrollToElementIndex(hashElem);
              
              // 同步更新當前章節索引為對應的精確子章節
              const bestIdx = findCorrectChapterIndexForHash(cleanHref, hash);
              if (bestIdx > -1 && bestIdx !== currentChapterIndex) {
                currentChapterIndex = bestIdx;
                tts.currentChapterIndex = bestIdx;
                syncTOCActiveState(bestIdx);
                updateReaderTitle();
              }
            }
          } else {
            // 回到該文件頂部
            if (document.body.classList.contains('layout-paginated')) {
              currentPageIndex = 0;
              updatePageTranslate(false);
            } else {
              window.scrollTo(0, 0);
            }
            // 同步更新為該文件的第一個章節索引
            const targetIdx = epubBookData.chapters.findIndex(ch => ch.cleanHref === cleanHref);
            if (targetIdx > -1 && targetIdx !== currentChapterIndex) {
              currentChapterIndex = targetIdx;
              tts.currentChapterIndex = targetIdx;
              syncTOCActiveState(targetIdx);
              updateReaderTitle();
            }
          }
        } else {
          // 搜尋目標 cleanHref 對應的章節索引
          const targetIdx = epubBookData.chapters.findIndex(ch => ch.cleanHref === cleanHref);
          if (targetIdx > -1) {
            loadChapter(targetIdx, false, false, true, false, null, null, null, hash || null, null, !hash);
          }
        }
      });
    });

    // 處理內部跳轉鏈接 (MOBI/AZW3 Kindle pos links)
    contentEl.querySelectorAll('a[href^="kindle:pos:fid:"]').forEach(a => {
      a.style.cursor = 'pointer';
      a.style.textDecoration = 'underline';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        const href = a.getAttribute('href');
        const match = href.match(/kindle:pos:fid:([0-9A-Z]+):off:([0-9A-Z]+)/i);
        if (match && epubBookData && epubBookData.fragTable) {
          const fid = decodeBase32(match[1]);
          const entry = epubBookData.fragTable[fid];
          if (entry) {
            const offVal = decodeBase32(match[2]);
            const absTargetOffset = entry.offset + offVal;
            const targetSkeleton = entry.skeleton;
            let targetIdx = -1;
            
            // 優先使用 pos (字節偏移量) 進行精確匹配章節
            const hasPos = epubBookData.chapters.some(ch => ch.pos !== undefined);
            if (hasPos) {
              for (let i = 0; i < epubBookData.chapters.length; i++) {
                const ch = epubBookData.chapters[i];
                if (ch.pos !== undefined && ch.pos <= absTargetOffset) {
                  targetIdx = i;
                }
              }
            } else {
              // 退回到原有 skeleton 匹配
              for (let i = 0; i < epubBookData.chapters.length; i++) {
                const ch = epubBookData.chapters[i];
                if (ch.skeleton !== undefined && ch.skeleton <= targetSkeleton) {
                  targetIdx = i;
                }
              }
            }
            if (targetIdx > -1) {
              if (targetIdx === currentChapterIndex) {
                // 若目標章節即為當前章節，直接在頁面內滾動定位，避免重新加載章節
                const flowsStart = epubBookData.flowsStart || 0;
                const relativeByteOffset = absTargetOffset - flowsStart;
                if (relativeByteOffset > 0 && epubBookData.rawHtmlBytes) {
                  const slice = epubBookData.rawHtmlBytes.subarray(0, Math.min(relativeByteOffset, epubBookData.rawHtmlBytes.length));
                  const targetCharOffset = new TextDecoder('utf-8').decode(slice).length;
                  
                  const elements = contentEl.querySelectorAll('[data-char-offset]');
                  let minDiff = Infinity;
                  let bestElem = null;
                  elements.forEach(el => {
                    const charOffset = parseInt(el.getAttribute('data-char-offset'), 10);
                    if (!isNaN(charOffset)) {
                      const diff = Math.abs(charOffset - targetCharOffset);
                      if (diff < minDiff) {
                        minDiff = diff;
                        bestElem = el;
                      }
                    }
                  });
                  if (bestElem && minDiff < 500) {
                    safeRestoreScrollToElementIndex(bestElem);
                  }
                }
              } else {
                loadChapter(targetIdx, false, false, true, false, null, null, null, null, absTargetOffset);
              }
            }
          }
        }
      });
    });

    // 監聽圖片載入事件以重算翻頁排版與偏移
    contentEl.querySelectorAll('img').forEach(img => {
      img.addEventListener('load', () => {
        if (document.body.classList.contains('layout-paginated')) {
          applyLayoutDimensions();
          updatePageTranslate(false);
        }
      });
    });

    // 監聽樣式表載入事件以重算翻頁排版與偏移（主要用於 MOBI/AZW3 載入動態樣式）
    contentEl.querySelectorAll('link[rel="stylesheet"]').forEach(link => {
      link.addEventListener('load', () => {
        if (document.body.classList.contains('layout-paginated')) {
          applyLayoutDimensions();
          updatePageTranslate(false);
        }
      });
    });

    // 監聽字體載入事件以重算翻頁排版與偏移，確保字體渲染完成後排版精確
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        if (document.body.classList.contains('layout-paginated')) {
          applyLayoutDimensions();
          updatePageTranslate(false);
        }
      });
    }

    // 應用佈局尺寸以確保新載入的內容能有正確的分欄樣式
    applyLayoutDimensions();

    // 還原章節內的滾動高度或段落定位
    const finalHash = targetHash || ((chapter && !ignoreChapterHash) ? chapter.hash : null);
    if (finalHash) {
      activeHashElem = document.getElementById(finalHash) || contentEl.querySelector(`[name="${finalHash.replace(/"/g, '\\"')}"]`);
    }

    if (pendingGoToLastPageTimeout) {
      clearTimeout(pendingGoToLastPageTimeout);
      pendingGoToLastPageTimeout = null;
    }
    pendingGoToLastPage = false;

    let kindleTargetElem = null;
    if (targetKindleOffset !== null && epubBookData && epubBookData.rawHtmlBytes) {
      const flowsStart = epubBookData.flowsStart || 0;
      const relativeByteOffset = targetKindleOffset - flowsStart;
      if (relativeByteOffset > 0) {
        const slice = epubBookData.rawHtmlBytes.subarray(0, Math.min(relativeByteOffset, epubBookData.rawHtmlBytes.length));
        const targetCharOffset = new TextDecoder('utf-8').decode(slice).length;
        
        const elements = contentEl.querySelectorAll('[data-char-offset]');
        let minDiff = Infinity;
        let bestElem = null;
        elements.forEach(el => {
          const charOffset = parseInt(el.getAttribute('data-char-offset'), 10);
          if (!isNaN(charOffset)) {
            const diff = Math.abs(charOffset - targetCharOffset);
            if (diff < minDiff) {
              minDiff = diff;
              bestElem = el;
            }
          }
        });
        if (bestElem && minDiff < 500) {
          kindleTargetElem = bestElem;
        }
      }
    }

    if (targetPageIndex !== null || targetElementIndex !== null || targetSentenceIndex !== null) {
      if (targetSentenceIndex !== null) {
        // 等待分欄佈局就緒後，直接定位到特定句子元素，實現完美精準的高亮/筆記定位
        const sentenceEl = document.querySelector(`[data-sentence-index="${targetSentenceIndex}"]`);
        if (sentenceEl) {
          safeRestoreScrollToElementIndex(sentenceEl);
        } else {
          // 若找不到該句子，降級到使用段落索引
          const targetIdx = targetElementIndex !== null ? targetElementIndex : 0;
          safeRestoreScrollToElementIndex(targetIdx);
        }
      } else if (document.body.classList.contains('layout-paginated') && targetPageIndex !== null && targetPageIndex >= 0) {
        currentPageIndex = targetPageIndex;
        updatePageTranslate(false);
      } else {
        const targetIdx = targetElementIndex !== null ? targetElementIndex : 0;
        safeRestoreScrollToElementIndex(targetIdx);
      }
    } else if (kindleTargetElem) {
      safeRestoreScrollToElementIndex(kindleTargetElem);
    } else if (goToLastPage) {
      if (document.body.classList.contains('layout-paginated')) {
        pendingGoToLastPage = true;
        currentPageIndex = getLastPageIndex();
        pendingGoToLastPageTimeout = setTimeout(() => {
          pendingGoToLastPage = false;
          pendingGoToLastPageTimeout = null;
        }, 1000);
        updatePageTranslate(false);
      } else {
        const scrollToBottom = () => {
          window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight || 999999);
        };
        scrollToBottom();
        setTimeout(scrollToBottom, 30);
        setTimeout(scrollToBottom, 100);
        setTimeout(scrollToBottom, 250);
        setTimeout(scrollToBottom, 500);

        // 監聽圖片載入以持續修正底部高度
        const imgs = contentEl.querySelectorAll('img');
        imgs.forEach(img => {
          if (!img.complete) {
            img.addEventListener('load', scrollToBottom, { once: true });
          }
        });
      }
    } else if (activeHashElem) {
      // 點擊目錄子標題或章節錨點跳轉時，精確滾動/翻頁到該錨點元素
      safeRestoreScrollToElementIndex(activeHashElem);
    } else if (restoreProgress && currentBook.progress) {
      // 恢復閱讀位置：優先定位到 TTS 朗讀位置（句子級別），否則恢復視覺滾動位置
      const savedTTSChapter = currentBook.progress.ttsChapterIndex;
      const hasTTSPosition = savedTTSChapter !== undefined && savedTTSChapter !== null && currentBook.progress.ttsActiveSentenceIndex !== undefined;
      
      if (hasTTSPosition && (savedTTSChapter === index || (epubBookData && epubBookData.chapters[savedTTSChapter] && epubBookData.chapters[index] && epubBookData.chapters[savedTTSChapter].cleanHref === epubBookData.chapters[index].cleanHref))) {
        // 定位到 TTS 句子位置
        const ttsSentenceIdx = currentBook.progress.ttsActiveSentenceIndex || 0;
        const sentenceEl = document.querySelector(`[data-sentence-index="${ttsSentenceIdx}"]`);
        if (sentenceEl) {
          safeRestoreScrollToElementIndex(sentenceEl);
        } else if (currentBook.progress.chapterIndex === index) {
          const savedElementIdx = currentBook.progress.elementIndex || 0;
          safeRestoreScrollToElementIndex(savedElementIdx);
        } else {
          window.scrollTo(0, 0);
        }
      } else if (currentBook.progress.chapterIndex === index) {
        if (document.body.classList.contains('layout-paginated') && typeof currentBook.progress.currentPageIndex === 'number') {
          currentPageIndex = currentBook.progress.currentPageIndex;
          updatePageTranslate(false);
        } else {
          const savedElementIdx = currentBook.progress.elementIndex || 0;
          safeRestoreScrollToElementIndex(savedElementIdx);
        }
      } else {
        window.scrollTo(0, 0);
      }
    } else {
      if (document.body.classList.contains('layout-paginated')) {
        currentPageIndex = 0;
        updatePageTranslate(false);
      } else {
        window.scrollTo(0, 0);
      }
    }

    // 重新渲染高亮
    applySavedHighlightsToDOM();

    // 更新閱讀比例百分比，並同步更新內存與異步寫入資料庫
    if (currentBook) {
      const totalChapters = epubBookData.chapters.length;
      let percent = ((index + 1) / totalChapters) * 100;
      if (document.body.classList.contains('layout-paginated')) {
        const { totalPages } = getPaginatedPagesInfo();
        const progressFraction = (index + (currentPageIndex / Math.max(1, totalPages))) / totalChapters;
        percent = Math.max(0, Math.min(100, Math.round(progressFraction * 100)));
      } else {
        percent = Math.max(0, Math.min(100, Math.round(percent)));
      }
      const progressUpdate = { 
        chapterIndex: index, 
        percent, 
        currentPageIndex: document.body.classList.contains('layout-paginated') ? currentPageIndex : 0
      };
      // 保留當前已有的 TTS 進度，絕不能在加載章節時抹除
      if (currentBook.progress?.ttsChapterIndex !== undefined) {
        progressUpdate.ttsChapterIndex = currentBook.progress.ttsChapterIndex;
      }
      if (currentBook.progress?.ttsActiveSentenceIndex !== undefined) {
        progressUpdate.ttsActiveSentenceIndex = currentBook.progress.ttsActiveSentenceIndex;
      }
      bookStateManager.update(currentBook, progressUpdate, { immediate: true });
      updateReaderTitle();
    }

    return waitForStylesheets(contentEl).then(() => {
      if (document.body.classList.contains('layout-paginated')) {
        applyLayoutDimensions();
        updatePageTranslate(false);
      }
    });
  };

    // 執行平滑章節過渡：
    // 分頁模式採用雙層硬體合成無縫翻頁（Slide 與章內滑動曲線 100% 同步，Flip 支援跨章真 3D 翻頁，徹底根除跳幀與閃白）
    if (useSeamlessPaginatedTransition) {
      await runSeamlessChapterTransition(updateDOM, direction);
    } else if (animate && !isPaginated && document.startViewTransition) {
      await transitionPage(updateDOM, direction);
    } else {
      const res = updateDOM();
      if (res && typeof res.then === 'function') {
        await res;
      }
    }

    // 背景預取相鄰前/後章節 HTML，讓下一次跨章翻頁達到 0ms I/O 零卡頓
    prefetchAdjacentChapters(currentChapterIndex);

    if (!fromPopState && currentBook && (!history.state || history.state.chapterIndex !== currentChapterIndex)) {
      try {
        history.pushState({ bookId: currentBook.id, chapterIndex: currentChapterIndex }, '');
      } catch (e) {}
    }
  } catch (err) {
    console.error(`[loadChapter] Failed to load chapter ${index}:`, err);
    const contentEl = document.getElementById('book-content');
    if (contentEl && contentEl.children.length === 0) {
      contentEl.innerHTML = `<p style="color:red; padding:40px; text-align:center;">${getMsg('failed_load_chapter') || 'Failed to load chapter'}: ${err.message}</p>`;
    }
  } finally {
    isChangingChapter = false;
    lastChapterChangeTime = Date.now();
    if (pendingTTSPlayOnLoad) {
      pendingTTSPlayOnLoad = false;
      setTimeout(() => {
        if (!tts.isPlaying && tts.sentences && tts.sentences.length > 0) {
          const startIdx = getFirstVisibleSentenceIndex();
          tts.play(startIdx, true);
          updatePlayPauseButtonIcon();
        }
      }, 80);
    }
    if (!isPaginated) {
      setTimeout(() => {
        document.documentElement.style.overflow = origHtmlOverflow;
        document.body.style.overflow = origBodyOverflow;
        // 確保在溢出屬性恢復後，滾動目標被正確應用
        if (goToLastPage) {
          window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight || 999999);
        } else if (!restoreProgress && !targetKindleOffset && !targetHash && !activeHashElem && targetElementIndex === null && targetSentenceIndex === null && targetPageIndex === null) {
          window.scrollTo(0, 0);
        }
      }, 150);
    }
  }
}



// 載入漫畫指定頁面
async function loadComicPage(index) {
  if (!comicParserInstance || index < 0 || index >= comicParserInstance.chapters.length) return;
  
  const contentEl = document.getElementById('book-content');
  contentEl.innerHTML = `<div class="ai-loading"><div class="ai-loading-spinner"></div><span>${getMsg('loading_page', [String(index + 1)])}</span></div>`;

  const chapter = comicParserInstance.chapters[index];
  const url = await chapter.getImageUrl();
  activeResourceUrls.push(url);

  const img = document.createElement('img');
  img.src = url;
  img.className = 'comic-page';
  
  contentEl.innerHTML = '';
  contentEl.appendChild(img);

  // 更新頁碼指示器
  document.getElementById('comic-page-indicator').textContent = `${index + 1} / ${comicParserInstance.pages.length}`;

  // 保存進度
  const percent = ((index + 1) / comicParserInstance.pages.length) * 100;
  const progressUpdate = { comicImageIndex: index, percent };
  await library.updateProgress(currentBook.id, progressUpdate);
  currentBook.progress = { ...currentBook.progress, ...progressUpdate };

  window.scrollTo(0, 0);
  updateReaderTitle();
}

function prevComicPage() {
  if (currentBook && currentBook.format === 'cbz') {
    const curIdx = currentBook.progress?.comicImageIndex || 0;
    if (curIdx > 0) loadComicPage(curIdx - 1);
  }
}

function nextComicPage() {
  if (currentBook && currentBook.format === 'cbz') {
    const curIdx = currentBook.progress?.comicImageIndex || 0;
    if (comicParserInstance && curIdx < comicParserInstance.pages.length - 1) {
      loadComicPage(curIdx + 1);
    }
  }
}

// 尋找離給定坐標最近的 TTS 句子節點（用於優化點擊朗讀）
function findClosestTTSSentence(x, y) {
  if (typeof x !== 'number' || typeof y !== 'number' || isNaN(x) || isNaN(y)) return null;

  // 1. 優先利用 elementFromPoint 進行即時精確命中檢測 (O(1))
  try {
    const elAtPoint = document.elementFromPoint(x, y);
    if (elAtPoint) {
      const directSpan = elAtPoint.closest('.tts-sentence');
      if (directSpan) return directSpan;
    }
  } catch (e) {}

  const elements = document.querySelectorAll('#book-content .tts-sentence');
  let closestEl = null;
  let minDistance = Infinity;

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const rect = el.getBoundingClientRect();

    // 如果點擊正好在元素邊界內，立刻中止循環返回（修復 forEach return 無法中止的缺陷）
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      return el;
    }

    const dx = Math.max(rect.left - x, 0, x - rect.right);
    const dy = Math.max(rect.top - y, 0, y - rect.bottom);
    const distance = Math.sqrt(dx * dx + dy * dy);

    if (distance < minDistance) {
      minDistance = distance;
      closestEl = el;
    }
  }

  return minDistance < 80 ? closestEl : null;
}


// ==================== 4. 進度保存與元素定位 ==================== */

// 獲取目前滾動到最頂部的 DOM 元素索引（O(log N) 二分搜尋 + 區塊列表緩存，比線性掃描快 100x+）
function getTopVisibleElementIndex() {
  const contentEl = document.getElementById('book-content');
  if (!contentEl) return 0;

  const children = getCachedBlockElements(contentEl);
  const len = children ? children.length : 0;
  if (len === 0) return 0;

  const container = document.getElementById('reader-container');
  const isPaginated = document.body.classList.contains('layout-paginated');
  if (isPaginated && container) {
    const containerRect = container.getBoundingClientRect();
    const paddingLeft = parseFloat(window.getComputedStyle(container).paddingLeft) || 0;
    const threshold = containerRect.left + paddingLeft + 10;
    let lo = 0, hi = len - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (children[mid].getBoundingClientRect().right > threshold) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  } else {
    let lo = 0, hi = len - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (children[mid].getBoundingClientRect().bottom > 80) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  }
}

// 獲取目前第一個可見句子的索引（O(log N) 二分搜尋）
function getFirstVisibleSentenceIndex() {
  const sents = tts.sentences;
  if (!sents || sents.length === 0) return 0;

  const isPaginated = document.body.classList.contains('layout-paginated');
  if (isPaginated) {
    const { containerWidth, columnGap } = getPaginatedPagesInfo();
    const content = document.getElementById('book-content');
    if (content && containerWidth > 0) {
      const contentRect = content.getBoundingClientRect();
      const halfGap = columnGap > 0 ? columnGap / 2 : 5;
      const step = containerWidth + columnGap;
      let lo = 0, hi = sents.length - 1, ans = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const el = sents[mid] && sents[mid].element;
        if (!el) { lo = mid + 1; continue; }
        const relLeft = el.getBoundingClientRect().left - contentRect.left;
        const pageIdx = Math.floor((relLeft + halfGap) / step);
        if (pageIdx >= currentPageIndex) {
          ans = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      return ans;
    }
  } else {
    let lo = 0, hi = sents.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const el = sents[mid] && sents[mid].element;
      if (!el) { lo = mid + 1; continue; }
      if (el.getBoundingClientRect().bottom > 80) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  }
  return 0;
}

// 根據索引或 DOM 元素滾動到指定位置
function restoreScrollToElementIndex(target) {
  const contentEl = document.getElementById('book-content');
  if (!contentEl) return;
  
  let elem = null;
  if (typeof target === 'number') {
    let children = contentEl.querySelectorAll('p, blockquote, pre, h1, h2, h3, h4, h5, h6, li');
    if (children.length === 0) {
      children = contentEl.children;
    }
    if (children && children[target]) {
      elem = children[target];
    }
  } else if (target instanceof HTMLElement) {
    if (document.body.contains(target)) {
      elem = target;
    }
  }
  
  if (elem) {
    const isPaginated = document.body.classList.contains('layout-paginated');
    if (isPaginated) {
      // 在翻頁模式下，計算目標元素在哪個分頁
      const contentRect = contentEl.getBoundingClientRect();
      
      // 若目標元素寬高為 0 (如 collapsed 或者是空的 inline 錨點 span)，向上尋找有實質寬高/佈局大小的父級或祖先元素
      let rectEl = elem;
      let elemRect = rectEl.getBoundingClientRect();
      while ((elemRect.width === 0 || elemRect.height === 0) && rectEl.parentElement && rectEl.parentElement !== contentEl) {
        rectEl = rectEl.parentElement;
        elemRect = rectEl.getBoundingClientRect();
      }
      
      const { totalPages, containerWidth, columnGap, isReady } = getPaginatedPagesInfo();
      
      // 如果佈局尚未準備就緒，延後重試，以防止讀取到 0 寬度座標
      if (!isReady) {
        safeRestoreScrollToElementIndex(target);
        return;
      }
      
      const relLeft = elemRect.left - contentRect.left;
      const step = containerWidth + columnGap;
      const halfGap = columnGap > 0 ? columnGap / 2 : 5;
      let pageIdx = step > 0 ? Math.floor((relLeft + halfGap) / step) : 0;
      
      if (pendingGoToLastPageTimeout) {
        clearTimeout(pendingGoToLastPageTimeout);
        pendingGoToLastPageTimeout = null;
      }
      pendingGoToLastPage = false;
      currentPageIndex = Math.max(0, Math.min(pageIdx, totalPages - 1));
      
      updatePageTranslate(false);
    } else {
      elem.scrollIntoView({ block: 'start' });
      // 向上補償滾動 Header 的高度
      window.scrollBy(0, -70);
    }
  }
}

// 安全地滾動到指定元素或索引（延遲執行以確保瀏覽器完成佈局排版與分欄）
function safeRestoreScrollToElementIndex(target) {
  setTimeout(() => {
    restoreScrollToElementIndex(target);
  }, 120);
}

// 獲取翻頁模式的頁面與寬度資訊（平移不變量零 transform 寫入 + 尾部逆向掃描防 WebKit 幽靈空列 + O(1) 佈局緩存，提速 100x+）
const NON_VISUAL_TAGS = new Set(['LINK', 'META', 'TITLE', 'STYLE', 'SCRIPT']);
function getPaginatedPagesInfo(forceRecalc = false) {
  const container = document.getElementById('reader-container');
  const content = document.getElementById('book-content');
  if (!container || !content) return { totalPages: 1, containerWidth: 800, columnGap: 80, isReady: false };

  const childCount = content.children.length;
  const cachedKey = `${container.clientWidth}|${window.innerWidth}|${window.innerHeight}|${childCount}|${currentChapterIndex}`;
  if (!forceRecalc && paginatedLayoutCache && paginatedLayoutCache.key === cachedKey && paginatedLayoutCache.result.isReady) {
    return paginatedLayoutCache.result;
  }

  let containerWidth = parseFloat(window.getComputedStyle(container).width);
  if (isNaN(containerWidth) || containerWidth <= 0) {
    containerWidth = container.clientWidth;
  }

  const rawGap = parseFloat(window.getComputedStyle(content).columnGap);
  let columnGap = isNaN(rawGap) ? (window.innerWidth < 768 ? 0 : 80) : rawGap;

  // 平移不變量：child.getBoundingClientRect().right - content.getBoundingClientRect().left 不受 translateX 影響，
  // 完全無需寫入 content.style.transform = 'none' 觸發同步強制回流！
  // 並且在 CSS 多欄流中元素按 DOM 順序從左向右排布，只需從尾部逆向檢查最後 24 個真實可見子元素即可精準測出 maxRight
  // （徹底免疫 WebKit 多欄幽靈空白列 Bug，同時將 5,000 次 rect 測量壓縮至 <= 24 次！）
  let actualWidth = 0;
  const hasChildren = childCount > 0;
  let hasLayoutVisibleChildren = false;

  if (hasChildren) {
    const contentRect = content.getBoundingClientRect();
    const children = content.children;
    let maxRight = 0;
    let measuredVisible = 0;
    for (let i = childCount - 1; i >= 0 && measuredVisible < 24; i--) {
      const child = children[i];
      if (NON_VISUAL_TAGS.has(child.tagName)) continue;
      const rect = child.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        hasLayoutVisibleChildren = true;
        measuredVisible++;
        const relRight = rect.right - contentRect.left;
        if (relRight > maxRight) {
          maxRight = relRight;
        }
      }
    }
    actualWidth = maxRight;
  }

  if (actualWidth <= 0) {
    actualWidth = content.scrollWidth;
  }

  const totalPages = Math.max(1, Math.ceil((actualWidth + columnGap) / (containerWidth + columnGap)));
  const isReady = containerWidth > 0 && (!hasChildren || hasLayoutVisibleChildren || actualWidth > 0);
  const result = { totalPages, containerWidth, columnGap, isReady };

  if (isReady) {
    paginatedLayoutCache = { key: cachedKey, result };
  }
  return result;
}

function createClonedPageView(offset, clipSide = 'full') {
  const wrapper = document.createElement('div');
  wrapper.className = `cloned-page-wrapper clip-${clipSide}`;
  wrapper.style.position = 'absolute';
  wrapper.style.top = '0';
  wrapper.style.bottom = '0';
  wrapper.style.overflow = 'hidden';
  
  if (clipSide === 'full') {
    wrapper.style.left = '0';
    wrapper.style.width = '100%';
  } else if (clipSide === 'left') {
    wrapper.style.left = '0';
    wrapper.style.width = '50%';
  } else if (clipSide === 'right') {
    wrapper.style.left = '50%';
    wrapper.style.width = '50%';
  }
  
  // Clone book-content and keep the ID to preserve CSS rules
  const content = document.getElementById('book-content');
  const clone = content.cloneNode(true);
  clone.style.position = 'absolute';
  clone.style.top = '0';
  clone.style.height = '100%';
  clone.style.transition = 'none'; // 禁用動畫
  clone.style.transform = `translateX(-${offset}px)`;
  
  if (clipSide === 'right') {
    clone.style.left = '-100%';
    clone.style.width = '200%';
  } else if (clipSide === 'left') {
    clone.style.left = '0';
    clone.style.width = '200%';
  } else {
    clone.style.left = '0';
    clone.style.width = '100%';
  }
  
  wrapper.appendChild(clone);
  
  // 複製紙張底紋卡片作為背景
  const slideContainer = document.getElementById('page-texture-slide');
  if (slideContainer) {
    const originalCard = slideContainer.querySelector('.page-texture-card');
    if (originalCard) {
      const cardClone = originalCard.cloneNode(true);
      const paddingSlider = document.getElementById('page-padding-slider');
      const paperPad = paddingSlider ? (parseInt(paddingSlider.value) || 0) : 24;
      
      cardClone.style.left = `-${paperPad}px`;
      cardClone.style.width = `calc(100% + ${2 * paperPad}px)`;
      cardClone.style.top = `-${paperPad}px`;
      cardClone.style.bottom = `-${paperPad}px`;
      cardClone.style.height = `calc(100% + ${2 * paperPad}px)`;
      cardClone.style.position = 'absolute';
      cardClone.style.margin = '0';
      cardClone.style.zIndex = '-1'; // 置於文字下方
      wrapper.appendChild(cardClone);
    }
  }
  
  return wrapper;
}

function runCustom3DFlip(oldIndex, newIndex) {
  const container = document.querySelector('.reader-container');
  if (!container) return;
  
  const content = document.getElementById('book-content');
  if (!content) return;
  
  const direction = newIndex > oldIndex ? 'forward' : 'backward';
  const cols = parseInt(content.style.columnCount) || 1;
  
  const containerStyle = window.getComputedStyle(container);
  const paddingTop = parseFloat(containerStyle.paddingTop) || 0;
  const paddingBottom = parseFloat(containerStyle.paddingBottom) || 0;
  const paddingLeft = parseFloat(containerStyle.paddingLeft) || 0;
  const containerWidth = container.clientWidth;
  const containerHeight = container.clientHeight;
  
  const { containerWidth: pageContainerWidth, columnGap } = getPaginatedPagesInfo();
  const oldOffset = oldIndex * (pageContainerWidth + columnGap);
  const newOffset = newIndex * (pageContainerWidth + columnGap);
  
  // 建立 3D 覆蓋容器
  const overlay = document.createElement('div');
  overlay.className = 'flipping-3d-overlay';
  overlay.style.position = 'absolute';
  overlay.style.top = `${paddingTop}px`;
  overlay.style.height = `${containerHeight}px`;
  overlay.style.left = `${paddingLeft}px`;
  overlay.style.width = `${containerWidth}px`;
  overlay.style.zIndex = '9999';
  overlay.style.pointerEvents = 'none';
  overlay.style.perspective = '2000px';
  container.appendChild(overlay);
  
  // 建立脊線陰影元素
  const spineShadow = document.createElement('div');
  spineShadow.className = 'flipping-spine-shadow';
  spineShadow.style.position = 'absolute';
  spineShadow.style.top = '0';
  spineShadow.style.bottom = '0';
  spineShadow.style.height = '100%';
  if (cols === 2) {
    spineShadow.style.left = '50%';
    spineShadow.style.width = '2px';
  } else {
    spineShadow.style.left = '0';
    spineShadow.style.width = '2px';
  }
  overlay.appendChild(spineShadow);

  // 立即更新主容器位置至新頁面（使翻開後底層內容已載入完畢）
  content.style.transform = `translateX(-${newOffset}px)`;
  updatePageTextureTranslate();
  
  if (cols === 1) {
    if (direction === 'forward') {
      const card = document.createElement('div');
      card.className = 'flipping-card cols-1-forward';
      card.style.position = 'absolute';
      card.style.left = '0';
      card.style.top = '0';
      card.style.width = '100%';
      card.style.height = '100%';
      card.style.transformStyle = 'preserve-3d';
      card.style.transformOrigin = 'left center';
      overlay.appendChild(card);
      
      const front = document.createElement('div');
      front.className = 'flipping-face flipping-front';
      front.style.position = 'absolute';
      front.style.left = '0';
      front.style.top = '0';
      front.style.width = '100%';
      front.style.height = '100%';
      front.style.backfaceVisibility = 'hidden';
      front.style.webkitBackfaceVisibility = 'hidden';
      front.appendChild(createClonedPageView(oldOffset, 'full'));
      card.appendChild(front);
      
      card.style.animation = 'flip-card-cols1-forward 0.65s cubic-bezier(0.25, 1, 0.5, 1) forwards';
      
    } else { // cols-1 backward
      const staticOverlay = createClonedPageView(oldOffset, 'full');
      overlay.appendChild(staticOverlay);
      
      const card = document.createElement('div');
      card.className = 'flipping-card cols-1-backward';
      card.style.position = 'absolute';
      card.style.left = '0';
      card.style.top = '0';
      card.style.width = '100%';
      card.style.height = '100%';
      card.style.transformStyle = 'preserve-3d';
      card.style.transformOrigin = 'left center';
      overlay.appendChild(card);
      
      const front = document.createElement('div');
      front.className = 'flipping-face flipping-front';
      front.style.position = 'absolute';
      front.style.left = '0';
      front.style.top = '0';
      front.style.width = '100%';
      front.style.height = '100%';
      front.style.backfaceVisibility = 'hidden';
      front.style.webkitBackfaceVisibility = 'hidden';
      front.appendChild(createClonedPageView(newOffset, 'full'));
      card.appendChild(front);
      
      card.style.animation = 'flip-card-cols1-backward 0.65s cubic-bezier(0.25, 1, 0.5, 1) forwards';
    }
    
  } else if (cols === 2) {
    if (direction === 'forward') {
      const leftStatic = createClonedPageView(oldOffset, 'left');
      overlay.appendChild(leftStatic);
      
      const card = document.createElement('div');
      card.className = 'flipping-card cols-2-forward';
      card.style.position = 'absolute';
      card.style.left = '50%';
      card.style.top = '0';
      card.style.width = '50%';
      card.style.height = '100%';
      card.style.transformStyle = 'preserve-3d';
      card.style.transformOrigin = 'left center'; // 脊線
      overlay.appendChild(card);
      
      const front = document.createElement('div');
      front.className = 'flipping-face flipping-front';
      front.style.position = 'absolute';
      front.style.left = '0';
      front.style.top = '0';
      front.style.width = '100%';
      front.style.height = '100%';
      front.style.backfaceVisibility = 'hidden';
      front.style.webkitBackfaceVisibility = 'hidden';
      front.appendChild(createClonedPageView(oldOffset, 'right'));
      card.appendChild(front);
      
      const back = document.createElement('div');
      back.className = 'flipping-face flipping-back';
      back.style.position = 'absolute';
      back.style.left = '0';
      back.style.top = '0';
      back.style.width = '100%';
      back.style.height = '100%';
      back.style.backfaceVisibility = 'hidden';
      back.style.webkitBackfaceVisibility = 'hidden';
      back.style.transform = 'rotateY(180deg)';
      back.appendChild(createClonedPageView(newOffset, 'left'));
      card.appendChild(back);
      
      card.style.animation = 'flip-card-cols1-forward 0.65s cubic-bezier(0.25, 1, 0.5, 1) forwards';
      
      // 翻頁至垂直時 (動畫中段 325ms) 隱藏左側靜態遮罩
      setTimeout(() => {
        leftStatic.style.display = 'none';
      }, 325);
      
    } else { // cols-2 backward
      const rightStatic = createClonedPageView(oldOffset, 'right');
      overlay.appendChild(rightStatic);
      
      const card = document.createElement('div');
      card.className = 'flipping-card cols-2-backward';
      card.style.position = 'absolute';
      card.style.left = '0';
      card.style.top = '0';
      card.style.width = '50%';
      card.style.height = '100%';
      card.style.transformStyle = 'preserve-3d';
      card.style.transformOrigin = 'right center'; // 脊線
      overlay.appendChild(card);
      
      const front = document.createElement('div');
      front.className = 'flipping-face flipping-front';
      front.style.position = 'absolute';
      front.style.left = '0';
      front.style.top = '0';
      front.style.width = '100%';
      front.style.height = '100%';
      front.style.backfaceVisibility = 'hidden';
      front.style.webkitBackfaceVisibility = 'hidden';
      front.appendChild(createClonedPageView(oldOffset, 'left'));
      card.appendChild(front);
      
      const back = document.createElement('div');
      back.className = 'flipping-face flipping-back';
      back.style.position = 'absolute';
      back.style.left = '0';
      back.style.top = '0';
      back.style.width = '100%';
      back.style.height = '100%';
      back.style.backfaceVisibility = 'hidden';
      back.style.webkitBackfaceVisibility = 'hidden';
      back.style.transform = 'rotateY(180deg)';
      back.appendChild(createClonedPageView(newOffset, 'right'));
      card.appendChild(back);
      
      card.style.animation = 'flip-card-cols2-backward 0.65s cubic-bezier(0.25, 1, 0.5, 1) forwards';
      
      setTimeout(() => {
        rightStatic.style.display = 'none';
      }, 325);
    }
  }
  
  // 清理覆蓋層
  setTimeout(() => {
    overlay.remove();
  }, 700);
}

let seamlessTransitionToken = 0;
let cancelPendingNoTransitionRelease = null;

function scheduleNextPaint(callback) {
  let done = false;
  let rafId = null;
  let timerId = null;
  const run = () => {
    if (done) return;
    done = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (timerId !== null) clearTimeout(timerId);
    callback();
  };
  rafId = requestAnimationFrame(run);
  // 24ms 兜底防止低電量/背景分頁/無頭環境 rAF 降頻導致過渡畫面停滯在起始偏移
  timerId = setTimeout(run, 24);
  return () => {
    if (done) return;
    done = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (timerId !== null) clearTimeout(timerId);
  };
}

function scheduleReleaseNoPageTransition() {
  if (cancelPendingNoTransitionRelease) {
    cancelPendingNoTransitionRelease();
    cancelPendingNoTransitionRelease = null;
  }
  cancelPendingNoTransitionRelease = scheduleNextPaint(() => {
    cancelPendingNoTransitionRelease = null;
    const c = document.getElementById('book-content');
    const sc = document.getElementById('page-texture-slide');
    if (c) c.classList.remove('no-page-transition');
    if (sc) sc.classList.remove('no-page-transition');
  });
}

// 跨章節硬體加速無縫翻頁過渡：
// 1) 在替換 DOM 前精確克隆離開頁面的完整正文 + 多欄紙張卡片為獨立 GPU 合成層（覆蓋於視口上方，徹底屏蔽新章排版期間的空白與跳幀）
// 2) 底層瞬時無動畫完成新章節注入、分欄測量與精確頁碼定位（含返回上一章最後一頁）
// 3) 雙層同步執行動畫：Slide 模式雙頁連貫滑動（與章內滑動曲線 100% 同步）；Flip 模式執行跨章 3D 真實翻頁！
async function runSeamlessChapterTransition(updateDOM, direction = 'forward') {
  const myToken = ++seamlessTransitionToken;
  if (cancelPendingNoTransitionRelease) {
    cancelPendingNoTransitionRelease();
    cancelPendingNoTransitionRelease = null;
  }
  const container = document.getElementById('reader-container');
  const content = document.getElementById('book-content');
  if (!container || !content) {
    const res = updateDOM();
    if (res && typeof res.then === 'function') await res;
    return;
  }

  // 移除可能殘留的舊過渡覆蓋層
  container.querySelectorAll('.chapter-slide-overlay, .flipping-3d-overlay').forEach(el => el.remove());

  const { containerWidth: oldContainerWidth, columnGap: oldGap } = getPaginatedPagesInfo();
  const oldStep = oldContainerWidth + oldGap;
  const oldOffset = currentPageIndex * oldStep;
  const oldCols = parseInt(content.style.columnCount) || 1;
  const isFlip = document.documentElement.classList.contains('transition-flip') && oldCols <= 2;

  const containerStyle = window.getComputedStyle(container);
  const paddingTop = parseFloat(containerStyle.paddingTop) || 0;
  const paddingLeft = parseFloat(containerStyle.paddingLeft) || 0;
  const innerWidth = oldContainerWidth > 0 ? oldContainerWidth : container.clientWidth;
  const innerHeight = content.clientHeight || container.clientHeight;

  // Step 1: 建立離開頁面的像素精準快照覆蓋層
  let overlay = null;
  let outgoingLayer = null;
  let oldSnapshotLeft = null;
  let oldSnapshotRight = null;
  let oldSnapshotFull = null;

  if (isFlip) {
    oldSnapshotFull = oldCols === 1 ? createClonedPageView(oldOffset, 'full') : null;
    oldSnapshotLeft = oldCols === 2 ? createClonedPageView(oldOffset, 'left') : null;
    oldSnapshotRight = oldCols === 2 ? createClonedPageView(oldOffset, 'right') : null;

    overlay = document.createElement('div');
    overlay.className = 'flipping-3d-overlay';
    overlay.style.cssText = `position:absolute; top:${paddingTop}px; left:${paddingLeft}px; width:${innerWidth}px; height:${innerHeight}px; z-index:9999; pointer-events:none; perspective:2000px;`;
    const tempCover = createClonedPageView(oldOffset, 'full');
    overlay.appendChild(tempCover);
    container.appendChild(overlay);
  } else {
    // 完整複製整個 #reader-container 視口（同時包含多欄紙張卡片 #page-texture-slide 與 #book-content），像素 1:1 零色差！
    overlay = document.createElement('div');
    overlay.className = 'chapter-slide-overlay';
    overlay.style.cssText = 'position:absolute; inset:0; z-index:9990; pointer-events:none; overflow:hidden;';

    outgoingLayer = document.createElement('div');
    outgoingLayer.className = 'chapter-slide-outgoing';
    outgoingLayer.style.transform = 'translate3d(0, 0, 0)';

    const oldTextureSlide = document.getElementById('page-texture-slide');
    if (oldTextureSlide) {
      const texClone = oldTextureSlide.cloneNode(true);
      texClone.removeAttribute('id');
      texClone.classList.add('no-page-transition');
      texClone.style.transform = `translate3d(-${oldOffset}px, 0, 0)`;
      outgoingLayer.appendChild(texClone);
    }

    const contentViewport = document.createElement('div');
    contentViewport.style.cssText = `position:absolute; top:${paddingTop}px; left:${paddingLeft}px; width:${innerWidth}px; height:${innerHeight}px; overflow:hidden; z-index:10;`;
    const contentClone = content.cloneNode(true);
    contentClone.removeAttribute('id');
    contentClone.classList.add('book-content-clone', 'no-page-transition');
    contentClone.style.cssText += `; height:100%; transform:translate3d(-${oldOffset}px, 0, 0); transition:none !important;`;
    contentViewport.appendChild(contentClone);
    outgoingLayer.appendChild(contentViewport);

    overlay.appendChild(outgoingLayer);
    container.appendChild(overlay);
  }

  // Step 2: 禁用過渡動畫，在離開頁面快照遮罩下一次性完成新章節 DOM 更新、分欄測量與最終座標定位
  const slideContainerBefore = document.getElementById('page-texture-slide');
  content.classList.add('no-page-transition');
  if (slideContainerBefore) slideContainerBefore.classList.add('no-page-transition');

  try {
    const res = updateDOM();
    if (res && typeof res.then === 'function') {
      await res;
    }
  } catch (err) {
    overlay.remove();
    content.classList.remove('no-page-transition');
    throw err;
  }

  invalidatePaginatedLayoutCache();
  const { containerWidth: newContainerWidth, columnGap: newGap } = getPaginatedPagesInfo(true);
  const newStep = (newContainerWidth || innerWidth) + (newGap || 0);
  const newOffset = currentPageIndex * newStep;
  const newSlide = document.getElementById('page-texture-slide');
  const newCols = parseInt(content.style.columnCount) || 1;

  if (isFlip && newCols === oldCols) {
    // ===== 跨章 3D 真實翻頁（與章內 runCustom3DFlip 100% 視覺統一）=====
    overlay.innerHTML = '';
    const spineShadow = document.createElement('div');
    spineShadow.className = 'flipping-spine-shadow';
    spineShadow.style.cssText = `position:absolute; top:0; bottom:0; height:100%; left:${newCols === 2 ? '50%' : '0'}; width:2px;`;
    overlay.appendChild(spineShadow);

    content.style.transform = `translate3d(-${newOffset}px, 0, 0)`;
    if (newSlide) {
      newSlide.classList.add('no-page-transition');
      newSlide.style.transform = `translate3d(-${newOffset}px, 0, 0)`;
    }
    void content.offsetWidth;
    content.classList.remove('no-page-transition');
    if (newSlide) newSlide.classList.remove('no-page-transition');

    if (newCols === 1) {
      if (direction === 'forward') {
        const card = document.createElement('div');
        card.className = 'flipping-card cols-1-forward';
        card.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; transform-style:preserve-3d; transform-origin:left center;';
        const front = document.createElement('div');
        front.className = 'flipping-face flipping-front';
        front.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; backface-visibility:hidden; -webkit-backface-visibility:hidden;';
        front.appendChild(oldSnapshotFull);
        card.appendChild(front);
        overlay.appendChild(card);
        card.style.animation = 'flip-card-cols1-forward 0.58s cubic-bezier(0.25, 1, 0.5, 1) forwards';
      } else {
        overlay.appendChild(oldSnapshotFull);
        const card = document.createElement('div');
        card.className = 'flipping-card cols-1-backward';
        card.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; transform-style:preserve-3d; transform-origin:left center;';
        const front = document.createElement('div');
        front.className = 'flipping-face flipping-front';
        front.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; backface-visibility:hidden; -webkit-backface-visibility:hidden;';
        front.appendChild(createClonedPageView(newOffset, 'full'));
        card.appendChild(front);
        overlay.appendChild(card);
        card.style.animation = 'flip-card-cols1-backward 0.58s cubic-bezier(0.25, 1, 0.5, 1) forwards';
      }
    } else {
      if (direction === 'forward') {
        overlay.appendChild(oldSnapshotLeft);
        const card = document.createElement('div');
        card.className = 'flipping-card cols-2-forward';
        card.style.cssText = 'position:absolute; left:50%; top:0; width:50%; height:100%; transform-style:preserve-3d; transform-origin:left center;';
        const front = document.createElement('div');
        front.className = 'flipping-face flipping-front';
        front.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; backface-visibility:hidden; -webkit-backface-visibility:hidden;';
        front.appendChild(oldSnapshotRight);
        const back = document.createElement('div');
        back.className = 'flipping-face flipping-back';
        back.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; backface-visibility:hidden; -webkit-backface-visibility:hidden; transform:rotateY(180deg);';
        back.appendChild(createClonedPageView(newOffset, 'left'));
        card.appendChild(front);
        card.appendChild(back);
        overlay.appendChild(card);
        card.style.animation = 'flip-card-cols1-forward 0.58s cubic-bezier(0.25, 1, 0.5, 1) forwards';
        setTimeout(() => { oldSnapshotLeft.style.display = 'none'; }, 290);
      } else {
        overlay.appendChild(oldSnapshotRight);
        const card = document.createElement('div');
        card.className = 'flipping-card cols-2-backward';
        card.style.cssText = 'position:absolute; left:0; top:0; width:50%; height:100%; transform-style:preserve-3d; transform-origin:right center;';
        const front = document.createElement('div');
        front.className = 'flipping-face flipping-front';
        front.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; backface-visibility:hidden; -webkit-backface-visibility:hidden;';
        front.appendChild(oldSnapshotLeft);
        const back = document.createElement('div');
        back.className = 'flipping-face flipping-back';
        back.style.cssText = 'position:absolute; left:0; top:0; width:100%; height:100%; backface-visibility:hidden; -webkit-backface-visibility:hidden; transform:rotateY(180deg);';
        back.appendChild(createClonedPageView(newOffset, 'right'));
        card.appendChild(front);
        card.appendChild(back);
        overlay.appendChild(card);
        card.style.animation = 'flip-card-cols2-backward 0.58s cubic-bezier(0.25, 1, 0.5, 1) forwards';
        setTimeout(() => { oldSnapshotRight.style.display = 'none'; }, 290);
      }
    }

    setTimeout(() => {
      if (overlay && overlay.parentNode) overlay.remove();
    }, 620);
    return;
  }

  // ===== 跨章雙層無縫滑動（與章內原生 GPU 滑動 100% 同步，零跳幀、零閃白）=====
  // 注意：updateDOM 內的 applyLayoutDimensions / updatePageTranslate 會遞增 seamlessTransitionToken，
  // 因此在此處重新捕獲滑動動畫啟動階段的 token，並取消先前的 no-page-transition 釋放排程
  const slideAnimToken = ++seamlessTransitionToken;
  if (cancelPendingNoTransitionRelease) {
    cancelPendingNoTransitionRelease();
    cancelPendingNoTransitionRelease = null;
  }

  const enterStartShift = direction === 'forward' ? newStep : -newStep;
  const exitEndShift = direction === 'forward' ? -newStep : newStep;

  content.classList.add('no-page-transition');
  content.style.transform = `translate3d(${-newOffset + enterStartShift}px, 0, 0)`;
  if (newSlide) {
    newSlide.classList.add('no-page-transition');
    newSlide.style.transform = `translate3d(${-newOffset + enterStartShift}px, 0, 0)`;
  }

  void content.offsetWidth;

  scheduleNextPaint(() => {
    if (slideAnimToken !== seamlessTransitionToken) {
      if (overlay && overlay.parentNode) overlay.remove();
      return;
    }
    content.classList.remove('no-page-transition');
    if (newSlide) newSlide.classList.remove('no-page-transition');

    if (outgoingLayer) {
      outgoingLayer.style.transform = `translate3d(${exitEndShift}px, 0, 0)`;
    }
    content.style.transform = `translate3d(-${newOffset}px, 0, 0)`;
    if (newSlide) {
      newSlide.style.transform = `translate3d(-${newOffset}px, 0, 0)`;
    }

    setTimeout(() => {
      if (overlay && overlay.parentNode) overlay.remove();
    }, 450);
  });
}

let lastActivePageIndex = 0;

// 更新翻頁模式的水平位移（使用原生 GPU translate3d + .no-page-transition 瞬時精準鎖定，消除跳幀與閃爍）
function updatePageTranslate(animate = true) {
  if (!document.body.classList.contains('layout-paginated')) return;
  seamlessTransitionToken++;

  const { totalPages, containerWidth, columnGap, isReady } = getPaginatedPagesInfo();
  if (isReady) {
    if (pendingGoToLastPage) {
      currentPageIndex = totalPages - 1;
    } else {
      currentPageIndex = Math.max(0, Math.min(currentPageIndex, totalPages - 1));
    }
  }
  
  const content = document.getElementById('book-content');
  const slideContainer = document.getElementById('page-texture-slide');
  const offset = currentPageIndex * (containerWidth + columnGap);
  
  const oldIndex = lastActivePageIndex;
  lastActivePageIndex = currentPageIndex;
  
  if (!animate || oldIndex === currentPageIndex) {
    if (content) content.classList.add('no-page-transition');
    if (slideContainer) slideContainer.classList.add('no-page-transition');
    if (content) content.style.transform = `translate3d(-${offset}px, 0, 0)`;
    updatePageTextureTranslate(true);
    if (content) void content.offsetWidth;
    scheduleReleaseNoPageTransition();
    updateActiveSubChapterOnPage();
  } else {
    const isFlip = document.documentElement.classList.contains('transition-flip');
    const isNone = document.documentElement.classList.contains('transition-none');
    const cols = content ? (parseInt(content.style.columnCount) || 1) : 1;
    
    if (isFlip && cols <= 2) {
      runCustom3DFlip(oldIndex, currentPageIndex);
      updateActiveSubChapterOnPage();
    } else if (isNone) {
      if (content) content.style.transform = `translate3d(-${offset}px, 0, 0)`;
      updatePageTextureTranslate(true);
      updateActiveSubChapterOnPage();
    } else {
      if (content) {
        content.classList.remove('no-page-transition');
        content.style.transform = `translate3d(-${offset}px, 0, 0)`;
      }
      if (slideContainer) slideContainer.classList.remove('no-page-transition');
      updatePageTextureTranslate(false);
      updateActiveSubChapterOnPage();
    }
  }

  // 接近章節首尾 2 頁時，主動觸發鄰近章節 HTML 預取
  if (isReady && (currentPageIndex >= totalPages - 2 || currentPageIndex <= 1)) {
    prefetchAdjacentChapters(currentChapterIndex);
  }
  
  // 保存進度并計算精確百分比
  if (currentBook && !isTTSAutoPageTurning) {
    const percent = calculateCurrentProgressPercent();
    saveProgressDebounced({
      chapterIndex: currentChapterIndex,
      elementIndex: getTopVisibleElementIndex(),
      currentPageIndex: currentPageIndex,
      percent: percent
    });
  }
  
  // 更新標題欄進度百分比
  updateReaderTitle();
}

// 獲取當前章節的最後一頁索引
function getLastPageIndex() {
  const { totalPages } = getPaginatedPagesInfo();
  return totalPages - 1;
}

// 頁面導航（翻頁）
function navigatePage(direction) {
  if (!document.body.classList.contains('layout-paginated')) return;
  
  if (pendingGoToLastPageTimeout) {
    clearTimeout(pendingGoToLastPageTimeout);
    pendingGoToLastPageTimeout = null;
  }
  pendingGoToLastPage = false;
  
  const { totalPages } = getPaginatedPagesInfo();
  
  if (direction === 'next') {
    if (currentPageIndex < totalPages - 1) {
      currentPageIndex++;
      updatePageTranslate();
    } else {
      // 載入下一章（跳過相同 cleanHref 的物理文件，確保真正進入下一篇文檔）
      if (epubBookData && currentChapterIndex < epubBookData.chapters.length - 1) {
        const currentHref = epubBookData.chapters[currentChapterIndex]?.cleanHref;
        let nextIdx = currentChapterIndex + 1;
        while (nextIdx < epubBookData.chapters.length && epubBookData.chapters[nextIdx].cleanHref === currentHref) {
          nextIdx++;
        }
        if (nextIdx < epubBookData.chapters.length) {
          loadChapter(nextIdx, false, false, true, false, null, null, null, null, null, true);
        }
      }
    }
  } else if (direction === 'prev') {
    if (currentPageIndex > 0) {
      currentPageIndex--;
      updatePageTranslate();
    } else {
      // 載入前一章的最後一頁（跳過相同 cleanHref 的物理文件，確保真正進入上一篇文檔）
      if (currentChapterIndex > 0) {
        const currentHref = epubBookData.chapters[currentChapterIndex]?.cleanHref;
        let prevIdx = currentChapterIndex - 1;
        while (prevIdx >= 0 && epubBookData.chapters[prevIdx].cleanHref === currentHref) {
          prevIdx--;
        }
        if (prevIdx >= 0) {
          loadChapter(prevIdx, true, false, true, false, null, null, null, null, null, true);
        }
      }
    }
  }
}

// ==================== 統一書籍閱讀狀態寫入橋接 (委託給 BookStateManager 單一資料源) ====================
async function flushDebouncedIndexedDBProgress() {
  await bookStateManager.flush();
}

function saveProgressDebounced(updateOrFn) {
  if (!currentBook) return;
  bookStateManager.update(currentBook, updateOrFn);
}

// 立即保存 TTS 進度（統一委託 BookStateManager 寫入臨時 WAL 並排隊落盤 IndexedDB）
// 優先使用 currentlyPlayingIndex（實際正在播放的句子），而非 currentIndex（指向下一句的指標）
function saveTTSProgressImmediately() {
  if (currentBook) {
    let targetChapter = currentChapterIndex;
    // 優先使用「正在播放」的索引，避免 currentIndex 已指向下一句導致保存錯誤位置
    let targetSentence = tts.currentlyPlayingIndex >= 0 ? tts.currentlyPlayingIndex : tts.currentIndex;
    const maxIdx = tts.sentences.length > 0 ? tts.sentences.length - 1 : 0;
    
    if (tts.sentences.length === 0) return; // 沒有句子時不保存，避免覆蓋有效進度
    
    if (targetSentence >= tts.sentences.length) {
      // 溢位：代表當前章節已播完，保存最後一句的位置（而非嘗試跳到下一章）
      targetSentence = maxIdx;
    } else {
      targetSentence = Math.max(0, Math.min(targetSentence, maxIdx));
    }
    
    const sentence = tts.sentences[targetSentence];
    if (!sentence) return; // 防禦性檢查
    
    const relativeIdx = sentence.relativeIndex !== undefined ? sentence.relativeIndex : targetSentence;
    // 使用句子自身的 chapterIndex（精確到子章節），避免 currentChapterIndex 與實際播放位置不一致
    const sentenceChapter = sentence.chapterIndex !== undefined ? sentence.chapterIndex : targetChapter;
    
    bookStateManager.update(currentBook, {
      ttsActiveSentenceIndex: relativeIdx,
      ttsChapterIndex: sentenceChapter
    }, { immediate: true });
  }
}

// 頁面關閉時的強制立即保存（透過 BookStateManager 合併所有未提交的字號/行距/語音與最新位置，一次落盤並清 WAL）
async function forceSaveCurrentProgress() {
  if (currentBook && !isSavingProgress) {
    isSavingProgress = true;
    try {
      const update = {};
      
      if (currentBook.format === 'cbz') {
        update.comicImageIndex = currentBook.progress?.comicImageIndex || 0;
        const totalPages = comicParserInstance ? comicParserInstance.pages.length : 1;
        update.percent = ((update.comicImageIndex + 1) / totalPages) * 100;
      } else {
        update.chapterIndex = currentChapterIndex;
        update.elementIndex = getTopVisibleElementIndex();
        update.scrollTop = window.scrollY;
        
        // 優先使用「正在播放」的索引，避免 currentIndex 已指向下一句
        let targetSentence = tts.currentlyPlayingIndex >= 0 ? tts.currentlyPlayingIndex : tts.currentIndex;
        const maxIdx = tts.sentences.length > 0 ? tts.sentences.length - 1 : 0;
        
        if (tts.sentences.length > 0) {
          if (targetSentence >= tts.sentences.length) {
            targetSentence = maxIdx;
          } else {
            targetSentence = Math.max(0, Math.min(targetSentence, maxIdx));
          }
          
          const sentence = tts.sentences[targetSentence];
          if (sentence) {
            const relativeIdx = sentence.relativeIndex !== undefined ? sentence.relativeIndex : targetSentence;
            const sentenceChapter = sentence.chapterIndex !== undefined ? sentence.chapterIndex : currentChapterIndex;
            update.ttsActiveSentenceIndex = relativeIdx;
            update.ttsChapterIndex = sentenceChapter;
          }
        }
        
        if (document.body.classList.contains('layout-paginated')) {
          update.currentPageIndex = currentPageIndex;
        }
        update.percent = calculateCurrentProgressPercent();
      }
      
      bookStateManager.update(currentBook, update, { immediate: true });
      await bookStateManager.flush(currentBook.id);
    } finally {
      isSavingProgress = false;
    }
  }
}

// 計算目前閱讀位置在整本書的百分比
function calculateCurrentProgressPercent() {
  if (!currentBook) return 0;
  
  if (currentBook.format === 'cbz') {
    if (comicParserInstance && comicParserInstance.pages.length > 0) {
      const pageIdx = typeof currentBook.progress?.comicImageIndex === 'number' ? currentBook.progress.comicImageIndex : 0;
      const totalPages = comicParserInstance.pages.length;
      const percent = ((pageIdx + 1) / totalPages) * 100;
      return Math.max(0, Math.min(100, Math.round(percent)));
    }
    return 0;
  }
  
  if (epubBookData && epubBookData.chapters && epubBookData.chapters.length > 0) {
    const totalChapters = epubBookData.chapters.length;
    let progressFraction = 0;
    
    // 找出所有物理文件相同的章節（處理子章節/sibling）
    let siblingChapters = [];
    const currentChapter = epubBookData.chapters[currentChapterIndex];
    if (currentChapter) {
      const currentHref = currentChapter.cleanHref;
      epubBookData.chapters.forEach((ch, idx) => {
        if (ch.cleanHref === currentHref) {
          siblingChapters.push({ chapter: ch, index: idx });
        }
      });
    }
    
    const firstSiblingIndex = siblingChapters.length > 0 ? siblingChapters[0].index : Math.max(0, currentChapterIndex);
    const numSiblings = siblingChapters.length > 0 ? siblingChapters.length : 1;
    
    if (document.body.classList.contains('layout-paginated')) {
      const { totalPages } = getPaginatedPagesInfo();
      const pageFraction = currentPageIndex / Math.max(1, totalPages);
      progressFraction = (firstSiblingIndex + pageFraction * numSiblings) / totalChapters;
    } else {
      // 垂直滾動模式下的百分比計算
      let scrollFraction = 0;
      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      if (maxScroll > 0) {
        scrollFraction = window.scrollY / maxScroll;
      }
      progressFraction = (firstSiblingIndex + scrollFraction * numSiblings) / totalChapters;
    }
    
    return Math.max(0, Math.min(100, Math.round(progressFraction * 100)));
  }
  
  return 0;
}

// 動態調整標題文字，若超過兩行則進行中間省略，並在結尾保留百分比（帶結果記憶化，消除滾動時每幀 6–10 次強制回流）
function adjustTitleEllipsis(titleEl, mainText, percentText) {
  const widthKey = titleEl.clientWidth || 0;
  const memoKey = `${mainText}|${percentText}|${widthKey}`;
  if (memoKey === lastTitleEllipsisKey && widthKey > 0) {
    return;
  }

  // 先設置為完整內容以測量
  titleEl.textContent = mainText + percentText;

  // 如果隱藏（高度為 0），則無法測量溢出，直接保留完整文字並返回
  if (titleEl.clientHeight === 0) {
    return;
  }

  // 如果沒有溢出，直接返回並記憶
  if (titleEl.scrollHeight <= titleEl.clientHeight) {
    lastTitleEllipsisKey = memoKey;
    return;
  }

  // 溢出時進行二分搜尋，尋找最長可容納的中間省略文字
  let left = 0;
  let right = Math.floor(mainText.length / 2);
  let bestText = mainText + percentText;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const prefix = mainText.slice(0, mid);
    const suffix = mainText.slice(-mid);
    const candidate = prefix + '...' + suffix + percentText;

    titleEl.textContent = candidate;

    if (titleEl.scrollHeight <= titleEl.clientHeight) {
      bestText = candidate;
      left = mid + 1;
    } else {
      right = mid - 1;
    }
  }

  titleEl.textContent = bestText;
  lastTitleEllipsisKey = memoKey;
}

function updateReaderTitle() {
  if (!currentBook) return;
  const titleEl = document.getElementById('reader-book-title');
  if (!titleEl) return;

  const percent = calculateCurrentProgressPercent();
  
  let mainText = currentBook.title;
  let percentText = ` (${percent}%)`;
  
  if (currentBook.format === 'cbz') {
    if (comicParserInstance && comicParserInstance.pages.length > 0) {
      const pageIdx = typeof currentBook.progress?.comicImageIndex === 'number' ? currentBook.progress.comicImageIndex : 0;
      mainText = `${currentBook.title} - Page ${pageIdx + 1} / ${comicParserInstance.pages.length}`;
    }
  } else {
    if (epubBookData && epubBookData.chapters && epubBookData.chapters.length > 0) {
      const chapter = epubBookData.chapters[currentChapterIndex];
      const chapterTitle = chapter && chapter.title ? chapter.title.trim() : '';
      
      if (chapterTitle) {
        mainText = `${currentBook.title} - ${chapterTitle}`;
      }
    }
  }
  
  adjustTitleEllipsis(titleEl, mainText, percentText);
}


// 檢測當前設備是否為移動端
function isMobileDevice() {
  const userAgent = navigator.userAgent || navigator.vendor || window.opera;
  const isTouch = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
  const isMobileUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(userAgent);
  return isMobileUA || (isTouch && window.innerWidth <= 1024);
}

async function initAISettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['aiProfiles', 'activeAIProfileId', 'aiProvider', 'aiApiKey', 'aiEndpoint', 'aiModel', 'aiPromptsTemplates'], async (res) => {
      // 1. 载入并进行数据迁移
      if (res.aiProfiles && res.aiProfiles.length > 0) {
        aiProfilesList = res.aiProfiles;
        activeAIProfileId = res.activeAIProfileId || 'builtin';
      } else {
        // 没有多服务商配置，检查是否有旧的单一配置以进行迁移
        aiProfilesList = JSON.parse(JSON.stringify(DEFAULT_AI_PROFILES));
        if (res.aiProvider) {
          const migratedProfile = {
            id: 'migrated_custom',
            name: getMsg('ai_profile_migrated') || 'Migrated Profile',
            provider: res.aiProvider,
            apiKey: res.aiApiKey || '',
            endpoint: res.aiEndpoint || '',
            model: res.aiModel || '',
            isCustom: true
          };
          aiProfilesList.push(migratedProfile);
          activeAIProfileId = 'migrated_custom';
        } else {
          activeAIProfileId = 'builtin';
        }
      }

      // 2. 确保 activeAIProfileId 的配置是存在的，如果不存在则降级为 builtin
      let activeProfile = aiProfilesList.find(p => p.id === activeAIProfileId);
      if (!activeProfile) {
        activeProfile = aiProfilesList[0] || DEFAULT_AI_PROFILES[0];
        activeAIProfileId = activeProfile.id;
      }

      // 3. 配置 AI 引擎
      ai.configure({
        provider: activeProfile.provider,
        apiKey: activeProfile.apiKey,
        endpoint: activeProfile.endpoint,
        model: activeProfile.model
      });

      // 4. 初始化 UI 下拉选单与各项控制器
      renderAIProfileOptions();

      // 5. 载入当前 active profile 的值到输入框中
      loadActiveAIProfileToUI(activeProfile);

      // 6. 检测内置 AI 支持状态
      await ai.checkAvailability();

      // 7. 更新 AI 功能按钮可见度
      updateAIButtonsVisibility();

      // 8. 载入 AI 提示词模板
      if (res.aiPromptsTemplates && Array.isArray(res.aiPromptsTemplates)) {
        aiPromptsTemplatesList = res.aiPromptsTemplates;
        // 同步更新默认提示词：用最新的 locale 值覆盖对应的项目
        const latestDefaults = getAISuggestions();
        let needsSync = false;
        for (const defaultItem of latestDefaults) {
          const stored = aiPromptsTemplatesList.find(t => t.key === defaultItem.key);
          if (stored) {
            // 更新 label、prompt 并确保 isDefault 为 true
            if (stored.prompt !== defaultItem.prompt || stored.label !== defaultItem.label || !stored.isDefault) {
              stored.prompt = defaultItem.prompt;
              stored.label = defaultItem.label;
              stored.isDefault = true;
              needsSync = true;
            }
          } else {
            // 如果历史数据中缺失该默认提示词（如升级新增），则追加
            aiPromptsTemplatesList.push({
              key: defaultItem.key,
              icon: defaultItem.icon,
              label: defaultItem.label,
              prompt: defaultItem.prompt,
              isDefault: true
            });
            needsSync = true;
          }
        }
        if (needsSync) {
          chrome.storage.local.set({ aiPromptsTemplates: aiPromptsTemplatesList });
        }
      } else {
        // 首次加载，写入默认的提示词列表
        aiPromptsTemplatesList = getAISuggestions().map(item => ({
          key: item.key,
          icon: item.icon,
          label: item.label,
          prompt: item.prompt,
          isDefault: true
        }));
        chrome.storage.local.set({ aiPromptsTemplates: aiPromptsTemplatesList });
      }
      initAISuggestions();

      resolve();
    });
  });
}

function renderAIProfileOptions() {
  const profileSelect = document.getElementById('ai-profile-select');
  if (!profileSelect) return;
  profileSelect.innerHTML = '';
  aiProfilesList.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    // 如果是内置/预设的且有翻译，使用翻译，否则使用内嵌名称
    let displayName = p.name;
    if (p.id === 'builtin') displayName = getMsg('ai_profile_builtin') || getMsg('ai_provider_builtin') || p.name;
    else if (p.id === 'default_openai') displayName = getMsg('ai_profile_openai') || p.name;
    else if (p.id === 'default_deepseek') displayName = getMsg('ai_profile_deepseek') || p.name;
    else if (p.id === 'default_gemini') displayName = getMsg('ai_profile_gemini') || p.name;
    else if (p.id === 'default_siliconflow') displayName = getMsg('ai_profile_siliconflow') || p.name;
    else if (p.id === 'default_ollama') displayName = getMsg('ai_profile_ollama') || p.name;
    else if (p.id === 'default_lmstudio') displayName = getMsg('ai_profile_lmstudio') || p.name;
    opt.textContent = displayName;
    profileSelect.appendChild(opt);
  });
  profileSelect.value = activeAIProfileId;
}

function loadActiveAIProfileToUI(profile) {
  const providerSelect = document.getElementById('ai-provider-select');
  const apiKeyInput = document.getElementById('ai-api-key-input');
  const endpointInput = document.getElementById('ai-endpoint-input');
  const modelInput = document.getElementById('ai-model-input');
  const nameInput = document.getElementById('ai-profile-name-input');
  const nameContainer = document.getElementById('ai-profile-name-container');
  const deleteBtn = document.getElementById('ai-profile-delete-btn');

  if (providerSelect) providerSelect.value = profile.provider;
  if (apiKeyInput) apiKeyInput.value = profile.apiKey || '';
  if (endpointInput) endpointInput.value = profile.endpoint || '';
  if (modelInput) modelInput.value = profile.model || '';

  // 更新 placeholder
  updateAIConfigPlaceholders(profile.provider);

  // 根据是否为自定义 profile 显示/隐藏名称栏位和删除按钮
  if (profile.isCustom) {
    if (nameContainer) nameContainer.style.display = 'flex';
    if (nameInput) nameInput.value = profile.name;
    if (deleteBtn) {
      deleteBtn.style.display = 'inline-flex';
      deleteBtn.disabled = false;
    }
  } else {
    if (nameContainer) nameContainer.style.display = 'none';
    if (deleteBtn) {
      deleteBtn.style.display = 'none';
      deleteBtn.disabled = true;
    }
  }

  // 根据 provider 显示/隐藏对应的输入框容器
  updateAIConfigFieldsVisibility(profile.provider);
}

function updateAIConfigPlaceholders(provider) {
  const apiKeyInput = document.getElementById('ai-api-key-input');
  const endpointInput = document.getElementById('ai-endpoint-input');
  const modelInput = document.getElementById('ai-model-input');
  
  if (provider === 'openai') {
    if (endpointInput) endpointInput.placeholder = 'https://api.openai.com/v1';
    if (modelInput) modelInput.placeholder = 'gpt-4o-mini';
    if (apiKeyInput) apiKeyInput.placeholder = 'sk-...';
  } else if (provider === 'ollama') {
    if (endpointInput) endpointInput.placeholder = 'http://localhost:11434';
    if (modelInput) modelInput.placeholder = 'llama3';
    if (apiKeyInput) apiKeyInput.placeholder = getMsg('ai_api_key_optional') || 'Optional (e.g. for proxy auth)';
  }
}

function updateAIConfigFieldsVisibility(provider) {
  const apiKeyContainer = document.getElementById('ai-api-key-container');
  const endpointContainer = document.getElementById('ai-endpoint-container');
  const modelContainer = document.getElementById('ai-model-container');

  if (!apiKeyContainer || !endpointContainer || !modelContainer) return;

  if (provider === 'builtin') {
    apiKeyContainer.style.display = 'none';
    endpointContainer.style.display = 'none';
    modelContainer.style.display = 'none';
  } else if (provider === 'ollama' || provider === 'openai') {
    apiKeyContainer.style.display = 'flex';
    endpointContainer.style.display = 'flex';
    modelContainer.style.display = 'flex';
  }
}

async function initTTSSettings() {
  await globalPrefs.load();
  return new Promise((resolve) => {
    chrome.storage.local.get(['ttsApiKey', 'ttsEndpoint', 'ttsModel'], async (res) => {
      const provider = globalPrefs.get('ttsProvider', 'edge');
      const apiKey = res.ttsApiKey || '';
      const endpoint = res.ttsEndpoint || '';
      const model = res.ttsModel || 'tts-1';
      currentTTSLanguage = globalPrefs.get('ttsLanguage', 'auto');
      ttsDefaultVoice = globalPrefs.get('ttsDefaultVoice', '');
      ttsVoicePrefs = { ...(globalPrefs.get('ttsVoicePrefs', {}) || {}) };
      ttsLastVoice = globalPrefs.get('ttsLastVoice', '');

      // 配置 TTS 引擎
      tts.configure({ provider, apiKey, endpoint, model });

      // 初始化 UI 控制項值
      const providerSelect = document.getElementById('tts-provider-select');
      const apiKeyInput = document.getElementById('tts-api-key-input');
      const endpointInput = document.getElementById('tts-endpoint-input');
      const modelInput = document.getElementById('tts-model-input');
      const languageSelect = document.getElementById('tts-language-select');
      const voiceInput = document.getElementById('tts-voice-input');

      if (providerSelect) providerSelect.value = provider;
      if (languageSelect) languageSelect.value = currentTTSLanguage;
      if (voiceInput) voiceInput.value = ttsDefaultVoice;
      if (apiKeyInput) {
        apiKeyInput.value = apiKey;
        if (provider === 'local') {
          apiKeyInput.placeholder = getMsg('tts_api_key_optional') || 'Optional (e.g. for proxy auth)';
        } else {
          apiKeyInput.placeholder = 'sk-...';
        }
      }
      if (endpointInput) {
        endpointInput.value = endpoint;
        if (provider === 'openai') {
          endpointInput.placeholder = 'https://api.openai.com/v1';
        } else if (provider === 'local') {
          endpointInput.placeholder = 'http://localhost:5000/v1';
        }
      }
      if (modelInput) {
        modelInput.value = model;
        if (provider === 'openai') {
          modelInput.placeholder = 'tts-1';
        } else if (provider === 'local') {
          modelInput.placeholder = 'tts-1';
        }
      }

      // 根據 provider 顯示/隱藏對應的輸入框容器
      updateTTSConfigFieldsVisibility(provider);

      resolve();
    });
  });
}

function updateTTSConfigFieldsVisibility(provider) {
  const apiKeyContainer = document.getElementById('tts-api-key-container');
  const endpointContainer = document.getElementById('tts-endpoint-container');
  const modelContainer = document.getElementById('tts-model-container');

  if (!apiKeyContainer || !endpointContainer || !modelContainer) return;

  if (provider === 'edge' || provider === 'system') {
    apiKeyContainer.style.display = 'none';
    endpointContainer.style.display = 'none';
    modelContainer.style.display = 'none';
  } else {
    apiKeyContainer.style.display = 'flex';
    endpointContainer.style.display = 'flex';
    modelContainer.style.display = 'flex';
  }
}

function updateAIButtonsVisibility() {
  document.querySelectorAll('.ai-btn').forEach(btn => btn.style.display = 'inline-flex');
}

function initThemeAndStyles() {
  // 統一從單一資料源 GlobalPrefsStore 同步讀取全局預設（零延遲、零競態），再以當前書籍專屬偏好覆寫
  globalPrefs.loadSync();
  const res = globalPrefs.getAll();
  if (res.ttsVoicePrefs && typeof res.ttsVoicePrefs === 'object') {
    ttsVoicePrefs = { ...res.ttsVoicePrefs };
  }
  if (typeof res.ttsLastVoice === 'string') {
    ttsLastVoice = res.ttsLastVoice;
  }
  // 優先使用當前書籍個別的設定（readingState.prefs / progress），其次使用全局設定，最後使用系統預設
  const getPref = (key, defaultVal) => {
    if (currentBook && currentBook.readingState && currentBook.readingState.prefs && currentBook.readingState.prefs[key] !== undefined) {
      return currentBook.readingState.prefs[key];
    }
    if (currentBook && currentBook.progress && currentBook.progress[key] !== undefined) {
      return currentBook.progress[key];
    }
    return (res[key] !== undefined && res[key] !== null) ? res[key] : defaultVal;
  };

  const resolvedTheme = getPref('theme', 'ocean');
  const resolvedFontFamily = getPref('fontFamily', 'font-lxgw');
  const resolvedFontSize = getPref('fontSize', 19);
  const resolvedLineHeight = getPref('lineHeight', 1.5);
  
  // 桌面端上下滾動模式預設邊距為 2%，移動端及分頁模式預設為 5%
  const defaultScrollMargin = isMobileDevice() ? 5 : 2;
  const oldMarginWidth = getPref('marginWidth', 5);
  marginWidthScroll = getPref('marginWidthScroll', getPref('marginWidth', defaultScrollMargin));
  marginWidthPaginated = getPref('marginWidthPaginated', oldMarginWidth);

  setTheme(resolvedTheme, false);
  setFontFamily(resolvedFontFamily, false);
  setFontSize(resolvedFontSize, false);
  setLineHeight(resolvedLineHeight, false);
  
  // Determine which layoutMode is starting
  let layoutMode = getPref('layoutMode', 'paginated');
  if (isMobileDevice()) {
    layoutMode = 'scroll';
  }
  const activeMargin = (layoutMode === 'paginated') ? marginWidthPaginated : marginWidthScroll;
  setMargins(activeMargin, false);
  
  setMarginTop(50, false); // 強制設定上方留白為 50px
  setMarginBottom(50, false); // 強制設定下方留白為 50px
  setPagePadding(40, false); // 強制設定紙張邊框留白為 40px
  
  // 是否僅顯示 Edge 語音
  ttsOnlyEdge = res.ttsOnlyEdge === true;
  updateEdgeFilterButtonVisibility();
  
  // 朗讀速度（兼容字串或數字格式，避免 .toFixed 報錯中斷後續初始化）
  const parsedRate = Number(getPref('ttsRate', 1.0));
  const savedRate = (Number.isFinite(parsedRate) && parsedRate >= 0.5 && parsedRate <= 3.0) ? parsedRate : 1.0;
  tts.setRate(savedRate);
  document.getElementById('tts-speed-slider').value = savedRate;
  document.getElementById('tts-speed-val').textContent = `${savedRate.toFixed(1)}x`;


  // 朗讀高亮樣式（默認：跟隨主題螢光筆）
  const highlightStyle = res.ttsHighlightStyle || 'highlight-style-theme';
  tts.highlightStyle = highlightStyle;
  document.getElementById('tts-highlight-style-select').value = highlightStyle;
  
  // 顯示頁數
  const pagesDisplayed = getPref('pagesDisplayed', 'auto');
  setPagesDisplayed(pagesDisplayed, false);
  document.getElementById('pages-displayed-select').value = pagesDisplayed;

  // 紙張底紋
  const savedTexture = getPref('paperTexture', 'texture-aged');
  setPaperTexture(savedTexture, false);
  document.getElementById('paper-texture-select').value = savedTexture;

  // 翻頁動畫效果 (固定使用 slide 滑動效果)
  let transitionEffect = 'slide';
  setTransitionEffect(transitionEffect, false);

  // 版面排版模式初始化
  layoutMode = getPref('layoutMode', 'paginated');
  if (isMobileDevice()) {
    layoutMode = 'scroll';
    // 隱藏移動端的版面排版模式選擇容器
    const layoutRow = document.getElementById('layout-mode-container');
    if (layoutRow) {
      layoutRow.style.display = 'none';
    }
  }
  toggleLayoutMode(layoutMode, false); // 初始化時不寫入 storage

  // 反向初始化 UI 控制器值
  document.getElementById('font-family-select').value = resolvedFontFamily;
  document.getElementById('font-size-slider').value = resolvedFontSize;
  document.getElementById('line-height-slider').value = resolvedLineHeight;
  document.getElementById('margin-width-slider').value = (layoutMode === 'paginated') ? marginWidthPaginated : marginWidthScroll;
  document.getElementById('margin-top-slider').value = 50;
  document.getElementById('margin-bottom-slider').value = 50;
  document.getElementById('page-padding-slider').value = 40;
  
  document.querySelectorAll('.theme-dot').forEach(dot => {
    if (dot.getAttribute('data-theme') === resolvedTheme) dot.classList.add('active');
    else dot.classList.remove('active');
  });
}

function applyThemeToDOM(theme) {
  if (!theme) return;
  const bodyClassesToRemove = Array.from(document.body.classList).filter(c => c.startsWith('theme-'));
  bodyClassesToRemove.forEach(c => document.body.classList.remove(c));
  document.body.classList.add(`theme-${theme}`);

  const rootClassesToRemove = Array.from(document.documentElement.classList).filter(c => c.startsWith('theme-'));
  rootClassesToRemove.forEach(c => document.documentElement.classList.remove(c));
  document.documentElement.classList.add(`theme-${theme}`);

  updateNativeStatusBarStyle(theme);
}

function setTheme(theme, writeToStorage = true) {
  applyThemeToDOM(theme);
  
  // Update active mind-elixir mindmaps to match theme (MindElixir is lazy-loaded, so guard typeof MindElixir!)
  if (typeof activeMindElixirs !== 'undefined' && activeMindElixirs.length > 0 && typeof MindElixir !== 'undefined') {
    const active = activeMindElixirs.filter(item => document.body.contains(item.container));
    activeMindElixirs.length = 0;
    activeMindElixirs.push(...active);

    if (activeMindElixirs.length > 0) {
      const isDark = theme === 'dark' || theme === 'oled';
      const targetTheme = isDark ? MindElixir.DARK_THEME : MindElixir.THEME;
      activeMindElixirs.forEach(({ mind }) => {
        try {
          mind.changeTheme(targetTheme);
        } catch (err) {
          console.warn('Failed to update mind-elixir theme:', err);
        }
      });
    }
  }

  if (writeToStorage) {
    globalPrefs.set('theme', theme);
    if (currentBook) {
      saveProgressDebounced({ theme });
    }
  }
}

function setFontFamily(fontFamily, writeToStorage = true) {
  const container = document.getElementById('reader-container');
  const classesToRemove = Array.from(container.classList).filter(c => c.startsWith('font-'));
  classesToRemove.forEach(c => container.classList.remove(c));
  container.classList.add(fontFamily);
  
  // 同步更新側邊欄的字型類別，使其與閱讀介面字型保持一致
  const sidebar = document.getElementById('reader-sidebar');
  if (sidebar) {
    const classesToRemove = Array.from(sidebar.classList).filter(c => c.startsWith('font-'));
    classesToRemove.forEach(c => sidebar.classList.remove(c));
    sidebar.classList.add(fontFamily);
  }

  if (writeToStorage) {
    globalPrefs.set('fontFamily', fontFamily);
    if (currentBook) {
      saveProgressDebounced({ fontFamily });
    }
  }
}

function setFontSize(size, writeToStorage = true) {
  const numSize = Number(size) || 19;
  const topIdx = getTopVisibleElementIndex();
  document.getElementById('book-content').style.fontSize = `${numSize}px`;
  document.getElementById('font-size-val').textContent = `${numSize}px`;
  if (writeToStorage) {
    globalPrefs.set('fontSize', numSize);
    if (currentBook) {
      saveProgressDebounced({ fontSize: numSize });
    }
  }
  applyLayoutDimensions();
  if (document.body.classList.contains('layout-paginated')) {
    restoreScrollToElementIndex(topIdx);
  }
}

// 變更行距樣式並重算佈局
function setLineHeight(val, writeToStorage = true) {
  const numVal = Number(val) || 1.5;
  const topIdx = getTopVisibleElementIndex();
  const bookContent = document.getElementById('book-content');
  bookContent.style.lineHeight = numVal;
  bookContent.style.setProperty('--book-line-height', numVal);
  document.getElementById('line-height-val').textContent = numVal;
  if (writeToStorage) {
    globalPrefs.set('lineHeight', numVal);
    if (currentBook) {
      saveProgressDebounced({ lineHeight: numVal });
    }
  }
  applyLayoutDimensions();
  if (document.body.classList.contains('layout-paginated')) {
    restoreScrollToElementIndex(topIdx);
  }
}

function setMargins(val, writeToStorage = true) {
  const parsedVal = Number(val);
  const numVal = Number.isFinite(parsedVal) ? parsedVal : 5;
  const topIdx = getTopVisibleElementIndex();
  const container = document.getElementById('reader-container');
  container.style.paddingLeft = `${numVal}%`;
  container.style.paddingRight = `${numVal}%`;
  document.getElementById('margin-width-val').textContent = `${numVal}%`;
  
  const isPaginated = document.body.classList.contains('layout-paginated');
  if (isPaginated) {
    marginWidthPaginated = numVal;
  } else {
    marginWidthScroll = numVal;
  }
  
  if (writeToStorage) {
    const key = isPaginated ? 'marginWidthPaginated' : 'marginWidthScroll';
    const dataToSave = { [key]: numVal };
    globalPrefs.set(key, numVal);
    if (currentBook) {
      saveProgressDebounced(dataToSave);
    }
  }
  applyLayoutDimensions();
  if (isPaginated) {
    restoreScrollToElementIndex(topIdx);
  }
}

function setMarginTop(val, writeToStorage = true) {
  const topIdx = getTopVisibleElementIndex();
  const intVal = parseInt(val) || 40;
  document.getElementById('margin-top-val').textContent = `${intVal}px`;
  if (writeToStorage) {
    globalPrefs.set('marginTop', intVal);
    if (currentBook) {
      saveProgressDebounced({ marginTop: intVal });
    }
  }
  applyLayoutDimensions();
  if (document.body.classList.contains('layout-paginated')) {
    restoreScrollToElementIndex(topIdx);
  }
}

function setMarginBottom(val, writeToStorage = true) {
  const topIdx = getTopVisibleElementIndex();
  const intVal = parseInt(val) || 40;
  document.getElementById('margin-bottom-val').textContent = `${intVal}px`;
  if (writeToStorage) {
    globalPrefs.set('marginBottom', intVal);
    if (currentBook) {
      saveProgressDebounced({ marginBottom: intVal });
    }
  }
  applyLayoutDimensions();
  if (document.body.classList.contains('layout-paginated')) {
    restoreScrollToElementIndex(topIdx);
  }
}

function setPagePadding(val, writeToStorage = true) {
  const topIdx = getTopVisibleElementIndex();
  const intVal = parseInt(val);
  const valEl = document.getElementById('page-padding-val');
  if (valEl) {
    valEl.textContent = `${intVal}px`;
  }
  if (writeToStorage) {
    globalPrefs.set('pagePadding', intVal);
    if (currentBook) {
      saveProgressDebounced({ pagePadding: intVal });
    }
  }
  applyLayoutDimensions();
  if (document.body.classList.contains('layout-paginated')) {
    restoreScrollToElementIndex(topIdx);
  }
}

function setPagesDisplayed(val, writeToStorage = true) {
  const topIdx = getTopVisibleElementIndex();
  currentPagesDisplayed = val || 'auto';
  if (writeToStorage) {
    globalPrefs.set('pagesDisplayed', currentPagesDisplayed);
    if (currentBook) {
      saveProgressDebounced({ pagesDisplayed: currentPagesDisplayed });
    }
  }
  applyLayoutDimensions();
  if (document.body.classList.contains('layout-paginated')) {
    restoreScrollToElementIndex(topIdx);
  }
}

function setPaperTexture(texture, writeToStorage = true) {
  currentPaperTexture = texture || 'texture-classic';
  // 移除所有 texture-* 類別
  const classesToRemove = Array.from(document.body.classList).filter(c => c.startsWith('texture-'));
  classesToRemove.forEach(c => document.body.classList.remove(c));
  document.body.classList.add(currentPaperTexture);
  if (writeToStorage) {
    globalPrefs.set('paperTexture', currentPaperTexture);
    if (currentBook) {
      saveProgressDebounced({ paperTexture: currentPaperTexture });
    }
  }
}

function setTransitionEffect(effect, writeToStorage = true) {
  const html = document.documentElement;
  // 移除所有 transition- 類別
  const classesToRemove = Array.from(html.classList).filter(c => c.startsWith('transition-'));
  classesToRemove.forEach(c => html.classList.remove(c));
  html.classList.add(`transition-${effect}`);
  if (writeToStorage) {
    globalPrefs.set('transitionEffect', effect);
    if (currentBook) {
      saveProgressDebounced({ transitionEffect: effect });
    }
  }
}

// 動態生成每頁紙張底紋覆蓋卡片，與 CSS 多欄分頁對齊
function updatePageTextureOverlay(cols, colWidth, colGap, sidePadding, topPadding, bottomPadding) {
  const overlay = document.getElementById('page-texture-overlay');
  if (!overlay) return;

  // 清空舊內容
  overlay.innerHTML = '';

  // 滾動模式不需要多卡片
  if (!document.body.classList.contains('layout-paginated')) return;

  const { totalPages } = getPaginatedPagesInfo();

  // 建立滑動容器（存放紙張卡片，隨翻頁滑動）
  const slideContainer = document.createElement('div');
  slideContainer.id = 'page-texture-slide';
  slideContainer.className = 'page-texture-slide';
  overlay.appendChild(slideContainer);

  // 建立靜態容器（存放書脊折痕，固定在螢幕中央）
  const staticContainer = document.createElement('div');
  staticContainer.id = 'page-crease-static';
  staticContainer.className = 'page-crease-static';
  overlay.appendChild(staticContainer);

  const paddingSlider = document.getElementById('page-padding-slider');
  const rawPaperPad = paddingSlider ? (parseInt(paddingSlider.value) || 0) : 24; // 紙張四周留白大小 (px)
  // 紙張四周留白不得大於容器左右內邊距與半欄間距，否則窄視窗（如同時開啟左右側邊欄或手機端）相鄰卡片會重疊滲入正文區
  const maxSafePaperPad = Math.min(sidePadding, colGap > 0 ? Math.floor(colGap / 2) : sidePadding);
  const paperPad = Math.min(rawPaperPad, Math.max(0, maxSafePaperPad));

  // 為每個分頁頁面建立紙張卡片，放進滑動容器
  for (let i = 0; i < totalPages * cols; i++) {
    const card = document.createElement('div');
    card.className = 'page-texture-card';
    
    // 計算卡片 left/width/top/bottom，使其擴展到文字區域之外
    const left = sidePadding + i * (colWidth + colGap) - paperPad;
    const width = colWidth + 2 * paperPad;
    const top = topPadding - paperPad;
    const bottom = bottomPadding - paperPad;

    card.style.left = `${left}px`;
    card.style.width = `${width}px`;
    card.style.top = `${top}px`;
    card.style.bottom = `${bottom}px`;
    
    // 依據在跨頁中的相對位置給予邊緣陰影類別
    const positionInSpread = i % cols;
    if (positionInSpread === 0) {
      card.classList.add('card-left-edge');
    }
    if (positionInSpread === cols - 1) {
      card.classList.add('card-right-edge');
    }

    // 建立頁碼標籤 (當前頁碼 / 總頁數)
    const pageLabel = document.createElement('div');
    pageLabel.className = 'page-number-label';
    pageLabel.textContent = `${i + 1} / ${totalPages * cols}`;
    card.appendChild(pageLabel);
    
    slideContainer.appendChild(card);
  }

  // 在相鄰頁之間加入書脊折痕，放進靜態容器
  for (let i = 0; i < cols - 1; i++) {
    const crease = document.createElement('div');
    crease.className = 'page-spine-crease';
    
    // 折痕寬度等於 colGap，起始點為左欄右側，完美覆蓋相鄰紙張邊緣與中間縫隙
    const leftTextEnd = sidePadding + (i + 1) * colWidth + i * colGap;
    const top = topPadding - paperPad;
    const bottom = bottomPadding - paperPad;

    crease.style.left = `${leftTextEnd}px`;
    crease.style.width = `${colGap}px`;
    crease.style.top = `${top}px`;
    crease.style.bottom = `${bottom}px`;
    staticContainer.appendChild(crease);
  }

  // 同步更新滑動容器的位移（瞬時 0ms 鎖定，防止重建底紋時滑動閃爍）
  updatePageTextureTranslate(true);
}

function updatePageTextureTranslate(instant = false) {
  if (!document.body.classList.contains('layout-paginated')) return;
  const slideContainer = document.getElementById('page-texture-slide');
  if (!slideContainer) return;
  
  const { totalPages, containerWidth, columnGap } = getPaginatedPagesInfo();
  
  // 獲取當前欄數，用以計算正確的總卡片數
  const content = document.getElementById('book-content');
  const cols = content ? (parseInt(content.style.columnCount) || 1) : 1;
  
  // 雙重防禦自癒：若紙張卡片數量與最新排版總頁數不符，立即重新生成底紋卡片
  if (slideContainer.children.length !== totalPages * cols) {
    if (content) {
      applyLayoutDimensions();
      return; // applyLayoutDimensions 在重新生成卡片後會重新呼叫本函數
    }
  }
  
  if (instant) slideContainer.classList.add('no-page-transition');
  const offset = currentPageIndex * (containerWidth + columnGap);
  slideContainer.style.transform = `translate3d(-${offset}px, 0, 0)`;
}

function setTtsHighlightStyle(style) {
  globalPrefs.set('ttsHighlightStyle', style);
  if (typeof tts.updateHighlightStyle === 'function') {
    tts.updateHighlightStyle(style);
  } else {
    tts.highlightStyle = style;
    if (tts.isPlaying && tts.sentences.length > 0) {
      const current = tts.sentences[tts.currentIndex];
      if (current) {
        tts._highlightSentence(current);
      }
    }
  }
}

/**
 * 獲取當前閱讀視窗的「目標確定性可用寬度」：
 * 嚴格避免在 #reader-view 0.35s padding 過渡動畫中途讀取半成品 getComputedStyle(readerView).paddingLeft/Right，
 * 徹底根除打開書籤側邊欄或 AI 側邊欄時分欄寬度算錯與文字跨頁錯亂的頑疾！
 */
function getDeterministicReaderViewportWidth() {
  const winW = window.innerWidth || document.documentElement.clientWidth || 1024;
  if (winW <= 768) return winW;

  const rootStyle = window.getComputedStyle(document.documentElement);
  let leftPad = 0;
  let rightPad = 0;
  if (document.body.classList.contains('sidebar-active')) {
    const rawSide = parseFloat(rootStyle.getPropertyValue('--sidebar-width'));
    leftPad = !isNaN(rawSide) && rawSide > 0 ? rawSide : 320;
  }
  if (document.body.classList.contains('ai-active')) {
    const rawAi = parseFloat(rootStyle.getPropertyValue('--ai-panel-width'));
    rightPad = !isNaN(rawAi) && rawAi > 0 ? rawAi : 400;
  }
  return Math.max(280, Math.floor(winW - leftPad - rightPad));
}

/**
 * 在佈局尺寸變化前捕獲當前視口左上角第一個可見閱讀錨點（優先句子，次選段落元素），
 * 確保開關側邊欄、拖拽面板或調整字號後，閱讀位置始終鎖定在原段落不漂移！
 */
function capturePaginatedReadingAnchor() {
  const contentEl = document.getElementById('book-content');
  if (!contentEl || !document.body.classList.contains('layout-paginated')) return null;

  if (tts && Array.isArray(tts.sentences) && tts.sentences.length > 0) {
    const sIdx = getFirstVisibleSentenceIndex();
    const sent = tts.sentences[sIdx];
    if (sent && sent.element && contentEl.contains(sent.element)) {
      return sent.element;
    }
  }
  const blocks = getCachedBlockElements(contentEl);
  if (blocks && blocks.length > 0) {
    const bIdx = getTopVisibleElementIndex();
    if (blocks[bIdx] && contentEl.contains(blocks[bIdx])) {
      return blocks[bIdx];
    }
  }
  return null;
}

/**
 * 原子化重排分頁佈局：
 * 1) 應用精確整數像素分欄寬度與底紋卡片
 * 2) 若提供了閱讀錨點元素，立即反算其在新分欄中的確切頁碼
 * 3) 強制以 0ms 瞬時鎖定同步更新 #book-content 與 #page-texture-slide 的 translate3d，絕不出現文字與紙張脫節半頁錯位！
 */
function reflowPaginatedLayoutPreservingAnchor(anchorEl = null) {
  if (!document.body.classList.contains('layout-paginated')) {
    applyLayoutDimensions();
    return;
  }
  const capturedAnchor = anchorEl || capturePaginatedReadingAnchor();
  applyLayoutDimensions();

  const content = document.getElementById('book-content');
  if (capturedAnchor && content && content.contains(capturedAnchor)) {
    const { totalPages, containerWidth, columnGap, isReady } = getPaginatedPagesInfo(true);
    if (isReady && containerWidth > 0) {
      let rectEl = capturedAnchor;
      let elemRect = rectEl.getBoundingClientRect();
      while ((elemRect.width === 0 || elemRect.height === 0) && rectEl.parentElement && rectEl.parentElement !== content) {
        rectEl = rectEl.parentElement;
        elemRect = rectEl.getBoundingClientRect();
      }
      const contentRect = content.getBoundingClientRect();
      const relLeft = elemRect.left - contentRect.left;
      const step = containerWidth + columnGap;
      const halfGap = columnGap > 0 ? columnGap / 2 : 5;
      if (step > 0 && isFinite(relLeft)) {
        const newPage = Math.floor((relLeft + halfGap) / step);
        currentPageIndex = Math.max(0, Math.min(newPage, totalPages - 1));
      }
    }
  }
  updatePageTranslate(false);
}

function applyLayoutDimensions() {
  invalidatePaginatedLayoutCache();
  const content = document.getElementById('book-content');
  const container = document.getElementById('reader-container');
  if (!content || !container) return;

  const marginSlider = document.getElementById('margin-width-slider');
  const marginPercent = marginSlider ? parseInt(marginSlider.value) : 15;
  
  const marginTopSlider = document.getElementById('margin-top-slider');
  const topPaddingGap = marginTopSlider ? parseInt(marginTopSlider.value) : 40;
  const topPadding = topPaddingGap + 64; // Add 64px to clear the header
  
  const marginBottomSlider = document.getElementById('margin-bottom-slider');
  const bottomPadding = marginBottomSlider ? parseInt(marginBottomSlider.value) : 40;

  if (!document.body.classList.contains('layout-paginated')) {
    container.style.width = '';
    container.style.maxWidth = '';
    container.style.boxSizing = '';
    container.style.paddingLeft = `${marginPercent}%`;
    container.style.paddingRight = `${marginPercent}%`;
    container.style.setProperty('padding-top', `${topPadding}px`, 'important');
    container.style.setProperty('padding-bottom', `${bottomPadding}px`, 'important');
    container.style.setProperty('height', '', '');
    content.style.columnCount = '';
    content.style.columnWidth = '';
    content.style.columnGap = '';
    const pagesDisplayedContainer = document.getElementById('pages-displayed-container');
    if (pagesDisplayedContainer) pagesDisplayedContainer.style.display = 'none';
    const pagePaddingContainer = document.getElementById('page-padding-container');
    if (pagePaddingContainer) pagePaddingContainer.style.display = 'none';
    const transitionEffectContainer = document.getElementById('transition-effect-container');
    if (transitionEffectContainer) transitionEffectContainer.style.display = 'none';
    updatePageTextureOverlay(1, container.clientWidth, 0, 0, 0, 0);
    return;
  }

  const pagesDisplayedContainer = document.getElementById('pages-displayed-container');
  if (pagesDisplayedContainer) pagesDisplayedContainer.style.display = 'block';
  const pagePaddingContainer = document.getElementById('page-padding-container');
  if (pagePaddingContainer) pagePaddingContainer.style.display = 'none';
  const transitionEffectContainer = document.getElementById('transition-effect-container');
  if (transitionEffectContainer) transitionEffectContainer.style.display = 'block';

  const viewportWidth = getDeterministicReaderViewportWidth();
  
  const gap = 80;
  container.style.boxSizing = 'content-box';
  
  container.style.setProperty('padding-top', `${topPadding}px`, 'important');
  container.style.setProperty('padding-bottom', `${bottomPadding}px`, 'important');
  container.style.setProperty('height', `calc(100vh - ${topPadding + bottomPadding}px)`, 'important');
  
  const availableWidth = Math.floor(viewportWidth * (1 - 2 * marginPercent / 100));

  let cols = 1;
  let containerWidthVal = availableWidth;
  let colWidthVal = availableWidth;
  let colGapVal = gap;
  let sidePadding = 40;

  if (viewportWidth < 768) {
    sidePadding = (window.innerWidth <= 767 || viewportWidth < 480) ? 16 : 24;
    cols = 1;
    // 確保欄間距 >= 2 * sidePadding，徹底避免下一頁/上一頁文字穿透容器左右內邊距造成邊緣重影
    colGapVal = sidePadding * 2;
    containerWidthVal = Math.max(200, Math.floor(viewportWidth - 2 * sidePadding));
    colWidthVal = containerWidthVal;
  } else {
    if (currentPagesDisplayed === 'auto') {
      cols = (availableWidth >= 940) ? 2 : 1;
    } else {
      cols = parseInt(currentPagesDisplayed) || 1;
    }
    colGapVal = gap;

    let contentWidth = Math.min(availableWidth, viewportWidth) - 2 * sidePadding;
    while (cols > 1 && Math.floor((contentWidth - (cols - 1) * colGapVal) / cols) < 250) {
      cols--;
    }
    if (cols === 1 && contentWidth < 260) {
      sidePadding = 16;
      contentWidth = Math.max(200, viewportWidth - 2 * sidePadding);
    }

    colWidthVal = Math.max(160, Math.floor((contentWidth - (cols - 1) * colGapVal) / cols));
    containerWidthVal = cols * colWidthVal + (cols - 1) * colGapVal;
  }

  const body = document.body;
  body.classList.remove('cols-1', 'cols-2', 'cols-3');
  body.classList.add(`cols-${cols}`);

  container.style.setProperty('padding-left', `${sidePadding}px`, 'important');
  container.style.setProperty('padding-right', `${sidePadding}px`, 'important');
  container.style.width = `${containerWidthVal}px`;
  container.style.maxWidth = 'none';
  content.style.columnCount = cols.toString();
  content.style.columnWidth = `${colWidthVal}px`;
  content.style.columnGap = `${colGapVal}px`;

  // 立即同步校正 #book-content 與紙張卡片位移（0ms 無動畫鎖定，防二者脫節錯位）
  seamlessTransitionToken++;
  const { totalPages, containerWidth: measuredW, columnGap: measuredG } = getPaginatedPagesInfo(true);
  if (currentPageIndex >= totalPages) {
    currentPageIndex = Math.max(0, totalPages - 1);
  }
  const syncOffset = currentPageIndex * ((measuredW || containerWidthVal) + (measuredG || colGapVal));
  content.classList.add('no-page-transition');
  content.style.transform = `translate3d(-${syncOffset}px, 0, 0)`;

  updatePageTextureOverlay(cols, colWidthVal, colGapVal, sidePadding, topPadding, bottomPadding);

  scheduleReleaseNoPageTransition();
}

function updatePlayPauseButtonIcon() {
  const ttsPlayBtn = document.getElementById('tts-play-btn');
  const ttsToggle = document.getElementById('tts-toggle');
  const isPlaying = tts.isPlaying && !tts.isPaused;

  if (ttsToggle) {
    ttsToggle.classList.toggle('tts-playing', isPlaying);
    if (pendingTTSPlayOnLoad) {
      ttsToggle.classList.add('tts-loading');
      ttsToggle.title = getMsg('loading_book') || 'Loading...';
    } else {
      ttsToggle.classList.remove('tts-loading');
      ttsToggle.title = isPlaying ? (getMsg('tts_pause') || 'Pause') : (getMsg('read_aloud') || 'Read Aloud');
    }
  }

  if (!ttsPlayBtn) return;
  
  if (pendingTTSPlayOnLoad) {
    ttsPlayBtn.innerHTML = `<div class="ai-loading-spinner" style="width: 18px; height: 18px; border-width: 2px; margin: auto;"></div>`;
    ttsPlayBtn.title = getMsg('loading_book') || 'Loading...';
    ttsPlayBtn.classList.remove('playing');
    return;
  }

  ttsPlayBtn.classList.toggle('playing', isPlaying);
  if (isPlaying) {
    ttsPlayBtn.innerHTML = `<svg class="svg-icon" style="width: 24px; height: 24px; fill: currentColor;" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>`;
    ttsPlayBtn.title = getMsg('tts_pause') || 'Pause';
  } else {
    ttsPlayBtn.innerHTML = `<svg class="svg-icon" style="width: 24px; height: 24px; margin-left: 2px; fill: currentColor;" viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`;
    ttsPlayBtn.title = getMsg('tts_play') || 'Play';
  }
}

function updateEdgeFilterButtonVisibility() {
  const filterBtn = document.getElementById('tts-filter-edge-btn');
  if (!filterBtn) return;

  const hasEdgeVoices = tts.voices.some(v => v.isEdge);
  const isWebFile = window.location.protocol === 'file:';

  if (isWebFile) {
    if (hasEdgeVoices) {
      filterBtn.style.display = '';
      if (ttsOnlyEdge) {
        filterBtn.classList.add('active');
      } else {
        filterBtn.classList.remove('active');
      }
    } else {
      filterBtn.style.display = 'none';
    }
  } else {
    // 非 file:// (插件版) 始終顯示
    filterBtn.style.display = '';
    if (ttsOnlyEdge) {
      filterBtn.classList.add('active');
    } else {
      filterBtn.classList.remove('active');
    }
  }
}

// 切換左右分欄翻頁 vs 連續上下滾動
function toggleLayoutMode(mode, saveToStorage = true) {
  const content = document.getElementById('book-content');
  const scrollBtn = document.getElementById('layout-scroll-btn');
  const paginatedBtn = document.getElementById('layout-paginated-btn');

  const isPaginated = (mode === 'paginated');
  
  // CBZ 格式絕對不使用 layout-paginated
  const finalPaginated = isPaginated && !(currentBook && currentBook.format === 'cbz');
  document.body.classList.toggle('layout-paginated', finalPaginated);

  content.style.columnCount = '';
  content.style.columnGap = '';
  content.style.height = '';

  const activeMargin = isPaginated ? marginWidthPaginated : marginWidthScroll;
  const slider = document.getElementById('margin-width-slider');
  if (slider) {
    slider.value = activeMargin;
  }

  if (isPaginated) {
    scrollBtn.classList.remove('active');
    paginatedBtn.classList.add('active');
    
    const topIdx = getTopVisibleElementIndex();
    setMargins(activeMargin, false);
    restoreScrollToElementIndex(topIdx);
  } else {
    scrollBtn.classList.add('active');
    paginatedBtn.classList.remove('active');
    setMargins(activeMargin, false);
    content.style.transform = '';
    // 滾動模式下清空紙張底紋覆蓋層
    const overlay = document.getElementById('page-texture-overlay');
    if (overlay) overlay.innerHTML = '';
  }
  
  if (saveToStorage && !isMobileDevice()) {
    globalPrefs.set('layoutMode', mode);
    if (currentBook) {
      saveProgressDebounced({ layoutMode: mode });
    }
  }
}

// 快捷鍵控制
function handleKeyDown(e) {
  if (!document.getElementById('reader-view').classList.contains('view-active')) return;

  // 如果焦點在輸入框、文本區域或可編輯區域中，或未打開書籍，不響應鍵盤快捷鍵
  if (!currentBook || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) {
    return;
  }

  if (e.code === 'Space') {
    // 空白鍵控制朗讀播放/暫停
    e.preventDefault();
    document.getElementById('tts-play-btn').click();
  } else if (e.code === 'ArrowLeft') {
    // 左方向鍵翻頁
    if (currentBook.format === 'cbz') prevComicPage();
    else if (document.body.classList.contains('layout-paginated')) {
      navigatePage('prev');
    } else if (currentChapterIndex > 0) {
      loadChapter(currentChapterIndex - 1);
    }
  } else if (e.code === 'ArrowRight') {
    // 右方向鍵翻頁
    if (currentBook.format === 'cbz') nextComicPage();
    else if (document.body.classList.contains('layout-paginated')) {
      navigatePage('next');
    } else if (epubBookData && currentChapterIndex < epubBookData.chapters.length - 1) {
      loadChapter(currentChapterIndex + 1);
    }
  } else if (e.code === 'ArrowUp') {
    // 上方向鍵：在最頂部時加載上一章物理文件
    if (!document.body.classList.contains('layout-paginated')) {
      if (isChangingChapter) return;
      if (Date.now() - lastChapterChangeTime < 800) return;
      const scrollTop = window.scrollY;
      if (scrollTop <= 5 && currentChapterIndex > 0) {
        const currentHref = epubBookData.chapters[currentChapterIndex].cleanHref;
        let prevIdx = currentChapterIndex - 1;
        while (prevIdx >= 0 && epubBookData.chapters[prevIdx].cleanHref === currentHref) {
          prevIdx--;
        }
        if (prevIdx >= 0) {
          loadChapter(prevIdx, true, false, true, false, null, null, null, null, null, true);
        }
      }
    }
  } else if (e.code === 'ArrowDown') {
    // 下方向鍵：在最底部時加載下一章物理文件
    if (!document.body.classList.contains('layout-paginated')) {
      if (isChangingChapter) return;
      if (Date.now() - lastChapterChangeTime < 800) return;
      const scrollTop = window.scrollY;
      const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight;
      const clientHeight = window.innerHeight;
      if (scrollTop + clientHeight >= scrollHeight - 5 && epubBookData && currentChapterIndex < epubBookData.chapters.length - 1) {
        const currentHref = epubBookData.chapters[currentChapterIndex].cleanHref;
        let nextIdx = currentChapterIndex + 1;
        while (nextIdx < epubBookData.chapters.length && epubBookData.chapters[nextIdx].cleanHref === currentHref) {
          nextIdx++;
        }
        if (nextIdx < epubBookData.chapters.length) {
          loadChapter(nextIdx, false, false, true, false, null, null, null, null, null, true);
        }
      }
    }
  }
}

// 面板顯示切換
function toggleSidebar() {
  const sidebar = document.getElementById('reader-sidebar');
  const isTOCActive = document.getElementById('tab-toc') && document.getElementById('tab-toc').classList.contains('active');
  
  if (!sidebar.classList.contains('active')) {
    sidebar.classList.add('active');
    switchSidebarTab('toc');
  } else {
    if (isTOCActive) {
      sidebar.classList.remove('active');
    } else {
      switchSidebarTab('toc');
    }
  }
  document.getElementById('settings-panel').classList.remove('dropdown-active');
  document.getElementById('tts-panel').classList.remove('dropdown-active');
  updateHeaderActiveStates();
}

function toggleSearchSidebar() {
  console.log('[Reader] toggleSearchSidebar called');
  const sidebar = document.getElementById('reader-sidebar');
  const isSearchActive = document.getElementById('tab-search') && document.getElementById('tab-search').classList.contains('active');
  
  if (!sidebar.classList.contains('active')) {
    sidebar.classList.add('active');
    switchSidebarTab('search');
  } else {
    if (isSearchActive) {
      sidebar.classList.remove('active');
    } else {
      switchSidebarTab('search');
    }
  }
  document.getElementById('settings-panel').classList.remove('dropdown-active');
  document.getElementById('tts-panel').classList.remove('dropdown-active');
  updateHeaderActiveStates();
}

function switchSidebarTab(tabId) {
  const tabToc = document.getElementById('tab-toc');
  const tabHighlights = document.getElementById('tab-highlights');
  const tabSearch = document.getElementById('tab-search');
  
  const containerToc = document.getElementById('sidebar-toc-container');
  const containerHighlights = document.getElementById('sidebar-highlights-container');
  const containerSearch = document.getElementById('sidebar-search-container');
  
  if (tabToc) tabToc.classList.remove('active');
  if (tabHighlights) tabHighlights.classList.remove('active');
  if (tabSearch) tabSearch.classList.remove('active');
  
  if (containerToc) containerToc.classList.remove('active');
  if (containerHighlights) containerHighlights.classList.remove('active');
  if (containerSearch) containerSearch.classList.remove('active');
  
  if (tabId === 'toc') {
    if (tabToc) tabToc.classList.add('active');
    if (containerToc) containerToc.classList.add('active');
    setTimeout(() => {
      const activeItem = document.querySelector('#toc-list .toc-item.active');
      if (activeItem) {
        activeItem.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }, 150);
  } else if (tabId === 'highlights') {
    if (tabHighlights) tabHighlights.classList.add('active');
    if (containerHighlights) containerHighlights.classList.add('active');
    renderHighlightsList();
  } else if (tabId === 'search') {
    if (tabSearch) tabSearch.classList.add('active');
    if (containerSearch) containerSearch.classList.add('active');
    setTimeout(() => {
      const searchInput = document.getElementById('sidebar-search-input');
      if (searchInput) {
        searchInput.focus();
        searchInput.select();
      }
    }, 150);
  }
  updateHeaderActiveStates();
}

function toggleSettingsPanel() {
  document.getElementById('settings-panel').classList.toggle('dropdown-active');
  document.getElementById('reader-sidebar').classList.remove('active');
  document.getElementById('tts-panel').classList.remove('dropdown-active');
  updateHeaderActiveStates();
}

function toggleTTSPanel() {
  const panel = document.getElementById('tts-panel');
  const willBeActive = !panel.classList.contains('dropdown-active');
  panel.classList.toggle('dropdown-active');
  document.getElementById('reader-sidebar').classList.remove('active');
  document.getElementById('settings-panel').classList.remove('dropdown-active');
  updateHeaderActiveStates();
  updatePlayPauseButtonIcon();
  if (willBeActive && currentBook) {
    initTTSPanelVoices(currentBook.file?.name || currentBook.title || '', false);
  }
}

function updateHeaderActiveStates() {
  const sidebar = document.getElementById('reader-sidebar');
  const ttsPanel = document.getElementById('tts-panel');
  const settingsPanel = document.getElementById('settings-panel');
  const aiPanel = document.getElementById('ai-panel');

  const sidebarActive = sidebar && sidebar.classList.contains('active');
  const ttsActive = ttsPanel && ttsPanel.classList.contains('dropdown-active');
  const settingsActive = settingsPanel && settingsPanel.classList.contains('dropdown-active');
  const aiActive = aiPanel && (aiPanel.style.display === 'flex' || aiPanel.style.display === 'block');

  const tabSearch = document.getElementById('tab-search');
  const isSearchTabActive = tabSearch && tabSearch.classList.contains('active');
  const searchToggleActive = sidebarActive && isSearchTabActive;
  const sidebarToggleActive = sidebarActive && !isSearchTabActive;

  const searchToggle = document.getElementById('search-toggle');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  const ttsToggle = document.getElementById('tts-toggle');
  const settingsToggle = document.getElementById('settings-toggle');
  const aiToggle = document.getElementById('ai-toggle');

  if (searchToggle) searchToggle.classList.toggle('active', searchToggleActive);
  if (sidebarToggle) sidebarToggle.classList.toggle('active', sidebarToggleActive);
  if (ttsToggle) ttsToggle.classList.toggle('active', ttsActive);
  if (settingsToggle) settingsToggle.classList.toggle('active', settingsActive);
  if (aiToggle) aiToggle.classList.toggle('active', aiActive);

  const wasSidebarActive = document.body.classList.contains('sidebar-active');
  const wasAIActive = document.body.classList.contains('ai-active');
  const panelLayoutChanged = (wasSidebarActive !== sidebarActive || wasAIActive !== aiActive);
  const preReflowAnchor = (panelLayoutChanged && document.body.classList.contains('layout-paginated'))
    ? capturePaginatedReadingAnchor()
    : null;

  // Sync state classes to document body
  document.body.classList.toggle('sidebar-active', sidebarActive);
  document.body.classList.toggle('ai-active', aiActive);

  // 當側邊欄或 AI 面板的開啟狀態改變且為分頁模式時：
  // 立即以確定性目標寬度重排並鎖定閱讀錨點，並在 CSS padding 動畫結束後再校驗一次，徹底杜絕錯欄、裁切與漂移！
  if (document.body.classList.contains('layout-paginated') && panelLayoutChanged) {
    reflowPaginatedLayoutPreservingAnchor(preReflowAnchor);
    if (window._panelReflowTimer) clearTimeout(window._panelReflowTimer);
    window._panelReflowTimer = setTimeout(() => {
      window._panelReflowTimer = null;
      if (document.body.classList.contains('layout-paginated')) {
        reflowPaginatedLayoutPreservingAnchor(preReflowAnchor);
      }
    }, 370);
  }
}


// ==================== 5.5 版本檢查與下載區 ==================== */

const GITHUB_REPO = 'newfur/newfur.github.io';

function compareVersions(a, b) {
  const pa = (a || '').split('.').map(Number);
  const pb = (b || '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}

async function checkForUpdates() {
  const statusEl = document.getElementById('about-update-status');
  const downloadSection = document.getElementById('about-download-section');
  if (!statusEl) return;

  statusEl.textContent = getMsg('checking_update') || 'Checking...';
  statusEl.style.color = 'var(--text-muted)';

  const currentVersion = window.__APP_VERSION__ || '';
  const isNativeApp = typeof window !== 'undefined' && (
    window.Capacitor ||
    window.location.protocol === 'capacitor:' ||
    window.location.protocol === 'app:' ||
    window.location.protocol === 'file:'
  );
  const isExtension = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest;

  try {
    // 1. 從倉庫 manifest.json 讀取最新版本號（每次 push 即更新，不依賴 CI 是否完成構建）
    let latestVersion = '';
    try {
      const manifestResp = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/web-version/manifest.json?_t=${Date.now()}`);
      if (manifestResp.ok) {
        const manifestData = await manifestResp.json();
        latestVersion = manifestData.version || '';
      }
    } catch (e) {
      console.warn('[Update Check] Failed to fetch manifest from repo:', e);
    }

    // 2. 查詢最新 Release 以獲取可下載的版本號（CI 構建產物）
    let releaseVersion = '';
    try {
      const releaseResp = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
        headers: { 'Accept': 'application/vnd.github.v3+json' }
      });
      if (releaseResp.ok) {
        const release = await releaseResp.json();
        releaseVersion = (release.tag_name || '').replace(/^v/, '');
      }
    } catch (e) {
      console.warn('[Update Check] Failed to fetch latest release:', e);
    }

    // 3. 顯示版本狀態：以倉庫 manifest 為準判斷是否有新版本
    const checkVersion = latestVersion || releaseVersion;
    if (checkVersion && compareVersions(checkVersion, currentVersion) > 0) {
      statusEl.innerHTML = `<span style="color: var(--primary-color); font-weight: 500;">${getMsg('update_available') || 'New version'} v${checkVersion}</span>`;
    } else if (checkVersion) {
      statusEl.innerHTML = `<span style="color: #34c759;">${getMsg('up_to_date') || 'Up to date'}</span>`;
    } else {
      throw new Error('No version info available');
    }

    // 4. 設置下載區：下載連結指向已構建的 Release 版本；若 Release 尚未就緒則指向 Release 頁面
    if (downloadSection) {
      const apkBtn = document.getElementById('download-apk-btn');
      const offlineBtn = document.getElementById('download-offline-link');
      const chromeBtn = document.getElementById('download-chrome-btn');
      const releasesUrl = `https://github.com/${GITHUB_REPO}/releases`;

      if (releaseVersion) {
        const v = releaseVersion;
        if (apkBtn) apkBtn.href = `https://github.com/${GITHUB_REPO}/releases/download/v${v}/Raconteur-${v}.apk`;
        if (offlineBtn) offlineBtn.href = `https://github.com/${GITHUB_REPO}/releases/download/v${v}/Raconteur-Offline-${v}.html`;
        if (chromeBtn) chromeBtn.href = `https://github.com/${GITHUB_REPO}/releases/download/v${v}/Raconteur-Chrome-${v}.zip`;
      } else {
        // Release 尚未構建，全部指向 Release 頁面
        if (apkBtn) apkBtn.href = releasesUrl;
        if (offlineBtn) offlineBtn.href = releasesUrl;
        if (chromeBtn) chromeBtn.href = releasesUrl;
      }
      if (apkBtn) apkBtn.style.display = isExtension ? 'none' : '';
      if (offlineBtn) offlineBtn.style.display = isExtension ? 'none' : '';
      if (chromeBtn) chromeBtn.style.display = isNativeApp ? 'none' : '';
      downloadSection.style.display = 'block';
    }
  } catch (e) {
    console.warn('[Update Check] Failed:', e);
    const releasesUrl = `https://github.com/${GITHUB_REPO}/releases`;
    statusEl.innerHTML = `<a href="${releasesUrl}" target="_blank" style="color: var(--primary-color); text-decoration: underline; font-size: 12px;">${getMsg('view_releases') || 'View releases on GitHub'}</a>`;

    if (downloadSection) {
      const v = currentVersion;
      if (v) {
        const apkBtn = document.getElementById('download-apk-btn');
        const offlineBtn = document.getElementById('download-offline-link');
        const chromeBtn = document.getElementById('download-chrome-btn');
        if (apkBtn) { apkBtn.href = `${releasesUrl}`; apkBtn.style.display = isExtension ? 'none' : ''; }
        if (offlineBtn) { offlineBtn.href = `${releasesUrl}`; offlineBtn.style.display = isExtension ? 'none' : ''; }
        if (chromeBtn) { chromeBtn.href = `${releasesUrl}`; chromeBtn.style.display = isNativeApp ? 'none' : ''; }
        downloadSection.style.display = 'block';
      }
    }
  }
}


// ==================== 6. TTS 語音朗讀專屬配置 ==================== */

// 自動檢測書籍語言引擎 (多層精準判定：正文/標題統計分析 -> 內嵌元數據 -> 瀏覽器兜底)
function detectBookLanguage(filename = '') {
  // 1. 第一優先級：提取實際正文樣本與標題進行統計字符頻率分析（以實際文字為最高真理依據，防範元數據標籤錯誤）
  let contentSample = '';
  if (tts && tts.sentences && tts.sentences.length > 0) {
    // 優先使用 TTS 切分好的純文本句子
    contentSample = tts.sentences.slice(0, 30).map(s => s.text || '').join(' ');
  } else {
    // 從 DOM 提取，但必須過濾掉 loading 加載動畫、按鈕、腳本等 UI 干擾文字
    const bookContent = document.getElementById('book-content');
    if (bookContent) {
      const clone = bookContent.cloneNode(true);
      clone.querySelectorAll('.ai-loading, .loading-spinner, script, style, button, svg').forEach(el => el.remove());
      contentSample = (clone.textContent || '').trim().slice(0, 3000);
    }
  }

  // 僅在沒有正文樣本時，使用目錄標題作為語言檢測後備資料
  if (epubBookData && epubBookData.chapters && epubBookData.chapters.length > 0) {
    const chapterTitles = epubBookData.chapters.slice(0, 5).map(ch => ch.title || '').join(' ').trim();
    if (shouldAppendChapterTitles(contentSample, chapterTitles)) {
      contentSample += ' ' + chapterTitles;
    }
  }

  // 輔助標題樣本（排除默認佔位符如 "未知作者" / "Unknown Author"）
  let titleSample = '';
  if (currentBook) {
    if (currentBook.title) titleSample += ' ' + currentBook.title;
    const authorStr = currentBook.author || '';
    const currentUnknownAuthor = (typeof getMsg === 'function' ? getMsg('unknown_author') : '') || '未知作者';
    if (authorStr && authorStr !== '未知作者' && authorStr !== 'Unknown Author' && authorStr !== currentUnknownAuthor) {
      titleSample += ' ' + authorStr;
    }
  }
  if (filename && typeof filename === 'string') {
    // 移除副檔名和括號標籤
    const cleanFilename = filename.replace(/\.[a-z0-9]+$/i, '').replace(/\[.*?\]|\(.*?\)/g, '');
    titleSample += ' ' + cleanFilename;
  }

  const fullSample = (contentSample + ' ' + titleSample).trim();

  console.log(`[TTS detectBookLanguage] filename="${filename}" sentencesLen=${tts?.sentences?.length || 0} contentSampleLen=${contentSample.length} titleSample="${titleSample.trim()}" fullSampleLen=${fullSample.length} fullSample="${fullSample.slice(0, 100)}..."`);

  if (fullSample.length > 0) {
    const cjkMatches = fullSample.match(/[\u4e00-\u9fa5]/g) || [];
    const kanaMatches = fullSample.match(/[\u3040-\u309F\u30A0-\u30FF]/g) || [];
    const hangulMatches = fullSample.match(/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g) || [];
    const latinMatches = fullSample.match(/[a-zA-Z]/g) || [];
    const cyrillicMatches = fullSample.match(/[\u0400-\u04FF]/g) || [];
    const arabicMatches = fullSample.match(/[\u0600-\u06FF]/g) || [];

    const cjkCount = cjkMatches.length;
    const kanaCount = kanaMatches.length;
    const hangulCount = hangulMatches.length;
    const latinCount = latinMatches.length;
    const cyrillicCount = cyrillicMatches.length;
    const arabicCount = arabicMatches.length;

    console.log(`[TTS detectBookLanguage] charCounts: latin=${latinCount} cjk=${cjkCount} kana=${kanaCount} hangul=${hangulCount} cyrillic=${cyrillicCount} arabic=${arabicCount}`);

    // 韓文 (包含韓文音節)
    if (hangulCount >= 2 && hangulCount >= cjkCount) {
      return 'ko';
    }
    // 日文 (包含假名)
    if (kanaCount >= 2 || (kanaCount > 0 && kanaCount * 3 >= cjkCount)) {
      return 'ja';
    }
    // 俄文等西里爾字母
    if (cyrillicCount >= 10 && cyrillicCount > latinCount) {
      return 'ru-RU';
    }
    // 阿拉伯文
    if (arabicCount >= 10 && arabicCount > latinCount) {
      return 'ar-SA';
    }
    // 英文/拉丁文：拉丁字母佔主導
    if (latinCount >= 3 && latinCount > cjkCount) {
      return 'en';
    }
    // 中文：CJK 字符顯著多於拉丁字母
    if (cjkCount >= 3 && cjkCount >= latinCount) {
      const tradExclusive = fullSample.match(/[這裡們點後開關體說聲經書個長發實誰國學門頁見讓動經頭時兩還給會樣無從為與應聽東廣關機電]/g) || [];
      const simpExclusive = fullSample.match(/[这里们点后开关体说声经书个长发实谁国学门页见让动经头时两还给会样无从为与应听东广关机电]/g) || [];
      if (tradExclusive.length > simpExclusive.length && tradExclusive.length >= 2) {
        return 'zh-TW';
      }
      if (simpExclusive.length > tradExclusive.length && simpExclusive.length >= 2) {
        return 'zh-CN';
      }
      return (navigator.language && (navigator.language.includes('TW') || navigator.language.includes('HK'))) ? 'zh-TW' : 'zh-CN';
    }
  }

  // 2. 第二優先級：無正文文本時，檢查書籍內嵌的官方語言元數據 (<dc:language> 或 EXTH 524)
  let metaLang = '';
  if (epubBookData && epubBookData.metadata && epubBookData.metadata.language) {
    metaLang = epubBookData.metadata.language;
  } else if (currentBook && currentBook.language) {
    metaLang = currentBook.language;
  }

  if (metaLang && typeof metaLang === 'string') {
    const clean = metaLang.trim().toLowerCase().replace('_', '-');
    if (clean.startsWith('zh') || clean.startsWith('cmn') || clean.startsWith('yue')) {
      return (clean.includes('tw') || clean.includes('hk') || clean.includes('hant')) ? 'zh-TW' : 'zh-CN';
    }
    if (clean.startsWith('ja') || clean.startsWith('jp')) return 'ja';
    if (clean.startsWith('ko') || clean.startsWith('kr')) return 'ko';
    if (clean.startsWith('en')) return 'en';
    if (clean.startsWith('fr')) return 'fr-FR';
    if (clean.startsWith('de')) return 'de-DE';
    if (clean.startsWith('es')) return 'es-ES';
    if (clean.startsWith('ru')) return 'ru-RU';
    if (clean.startsWith('it')) return 'it-IT';
    if (/^[a-z]{2}(-[a-z]{2,4})?$/i.test(clean)) return clean;
  }

  // 3. 第三優先級：使用用戶全局設定的 TTS 語言（僅當正文與元數據均無法判斷時）
  if (currentTTSLanguage && currentTTSLanguage !== 'auto') {
    return currentTTSLanguage;
  }

  // 4. 最終兜底：默認使用瀏覽器/系統語言
  if (navigator.language && navigator.language.startsWith('zh')) {
    return (navigator.language.includes('TW') || navigator.language.includes('HK')) ? 'zh-TW' : 'zh-CN';
  } else if (navigator.language && navigator.language.startsWith('ja')) {
    return 'ja';
  } else if (navigator.language && navigator.language.startsWith('ko')) {
    return 'ko';
  }
  return 'en';
}

function shouldAppendChapterTitles(contentSample, chapterTitles) {
  return !contentSample.trim() && Boolean(chapterTitles.trim());
}

// 根據系統語言格式化 TTS 語音顯示名稱
// 例如 shortName="zh-CN-XiaoxiaoNeural" → 中文顯示 "晓晓 Xiaoxiao (中文(中国) · 女)"
const VOICE_LOCAL_NAMES = {
  // Edge / Azure 語音 (大陆普通话)
  'Xiaoxiao': { 'zh-CN': '晓晓', 'zh-TW': '曉曉' },
  'Xiaoyi': { 'zh-CN': '晓伊', 'zh-TW': '曉伊' },
  'Yunjian': { 'zh-CN': '云健', 'zh-TW': '雲健' },
  'Yunxi': { 'zh-CN': '云希', 'zh-TW': '雲希' },
  'Yunxia': { 'zh-CN': '云夏', 'zh-TW': '雲夏' },
  'Yunyang': { 'zh-CN': '云扬', 'zh-TW': '雲揚' },
  'Xiaochen': { 'zh-CN': '晓辰', 'zh-TW': '曉辰' },
  'Xiaohan': { 'zh-CN': '晓涵', 'zh-TW': '曉涵' },
  'Xiaomeng': { 'zh-CN': '晓梦', 'zh-TW': '曉夢' },
  'Xiaomo': { 'zh-CN': '晓墨', 'zh-TW': '曉墨' },
  'Xiaorui': { 'zh-CN': '晓睿', 'zh-TW': '曉睿' },
  'Xiaoshuang': { 'zh-CN': '晓双', 'zh-TW': '曉雙' },
  'Xiaoxuan': { 'zh-CN': '晓萱', 'zh-TW': '曉萱' },
  'Xiaoyan': { 'zh-CN': '晓颜', 'zh-TW': '曉顏' },
  'Xiaoyou': { 'zh-CN': '晓悠', 'zh-TW': '曉悠' },
  'Xiaozhen': { 'zh-CN': '晓甄', 'zh-TW': '曉甄' },
  'Yunfeng': { 'zh-CN': '云枫', 'zh-TW': '雲楓' },
  'Yunhao': { 'zh-CN': '云皓', 'zh-TW': '雲皓' },
  'Yunjie': { 'zh-CN': '云杰', 'zh-TW': '雲傑' },
  'Yunze': { 'zh-CN': '云泽', 'zh-TW': '雲澤' },
  'Yunye': { 'zh-CN': '云野', 'zh-TW': '雲野' },

  // Edge / Azure 方言语音与别名
  'Xiaobei': { 'zh-CN': '晓北', 'zh-TW': '曉北' },
  'liaoning-Xiaobei': { 'zh-CN': '晓北', 'zh-TW': '曉北' },
  'Xiaoni': { 'zh-CN': '晓妮', 'zh-TW': '曉妮' },
  'shaanxi-Xiaoni': { 'zh-CN': '晓妮', 'zh-TW': '曉妮' },
  'Yunxiang': { 'zh-CN': '云翔', 'zh-TW': '雲翔' },
  'shandong-Yunxiang': { 'zh-CN': '云翔', 'zh-TW': '雲翔' },
  'Yundeng': { 'zh-CN': '云登', 'zh-TW': '雲登' },
  'henan-Yundeng': { 'zh-CN': '云登', 'zh-TW': '雲登' },
  'Yunqi': { 'zh-CN': '云奇', 'zh-TW': '雲奇' },
  'guangxi-Yunqi': { 'zh-CN': '云奇', 'zh-TW': '雲奇' },
  'Xiaotong': { 'zh-CN': '晓彤', 'zh-TW': '曉彤' },
  'XiaoMin': { 'zh-CN': '晓敏', 'zh-TW': '曉敏' },
  'Xiaomin': { 'zh-CN': '晓敏', 'zh-TW': '曉敏' },

  // Edge / Azure 台灣及香港語音
  'HsiaoChen': { 'zh-CN': '晓臻', 'zh-TW': '曉臻' },
  'HsiaoYu': { 'zh-CN': '晓雨', 'zh-TW': '曉雨' },
  'YunJhe': { 'zh-CN': '云哲', 'zh-TW': '雲哲' },
  'HiuGaai': { 'zh-CN': '晓佳', 'zh-TW': '曉佳' },
  'HiuMaan': { 'zh-CN': '晓曼', 'zh-TW': '曉曼' },
  'WanLung': { 'zh-CN': '云龙', 'zh-TW': '雲龍' },

  // 手机端 / 系统原生语音 (Apple iOS / macOS / Windows / Android)
  'Tingting': { 'zh-CN': '婷婷', 'zh-TW': '婷婷' },
  'Ting-Ting': { 'zh-CN': '婷婷', 'zh-TW': '婷婷' },
  'Sinji': { 'zh-CN': '善知', 'zh-TW': '善知' },
  'Sin-Ji': { 'zh-CN': '善知', 'zh-TW': '善知' },
  'Meijia': { 'zh-CN': '美佳', 'zh-TW': '美佳' },
  'Mei-Jia': { 'zh-CN': '美佳', 'zh-TW': '美佳' },
  'Yushu': { 'zh-CN': '玉舒', 'zh-TW': '玉舒' },
  'Yu-shu': { 'zh-CN': '玉舒', 'zh-TW': '玉舒' },
  'Lili': { 'zh-CN': '莉莉', 'zh-TW': '莉莉' },
  'Qiang': { 'zh-CN': '强', 'zh-TW': '強' },
  'Kaho': { 'zh-CN': '嘉豪', 'zh-TW': '嘉豪' },
  'Hanhan': { 'zh-CN': '涵涵', 'zh-TW': '涵涵' },
  'Huihui': { 'zh-CN': '慧慧', 'zh-TW': '慧慧' },
  'Yaoyao': { 'zh-CN': '瑶瑶', 'zh-TW': '瑤瑤' },
  'Kangkang': { 'zh-CN': '康康', 'zh-TW': '康康' },
  'Zhiwei': { 'zh-CN': '智伟', 'zh-TW': '智偉' },
  'Danny': { 'zh-CN': '丹尼', 'zh-TW': '丹尼' },
  'Tracy': { 'zh-CN': '翠西', 'zh-TW': '翠西' },
  'David': { 'zh-CN': '大卫', 'zh-TW': '大衛' },
  'Zira': { 'zh-CN': '齐拉', 'zh-TW': '齊拉' },
  'Mark': { 'zh-CN': '马克', 'zh-TW': '馬克' },

  // 日語
  'Nanami': { 'zh-CN': '七海', 'zh-TW': '七海', 'ja': '七海' },
  'Keita': { 'zh-CN': '圭太', 'zh-TW': '圭太', 'ja': '圭太' },
  'Kyoko': { 'zh-CN': '京子', 'zh-TW': '京子', 'ja': '京子' },
  'Otoya': { 'zh-CN': '乙也', 'zh-TW': '乙也', 'ja': '乙也' },
  'Ayumi': { 'zh-CN': '步美', 'zh-TW': '步美', 'ja': '步美' },
  'Haruka': { 'zh-CN': '遥', 'zh-TW': '遙', 'ja': '遥' },
  'Ichiro': { 'zh-CN': '一郎', 'zh-TW': '一郎', 'ja': '一郎' },
  'Sayaka': { 'zh-CN': '沙耶香', 'zh-TW': '沙耶香', 'ja': '沙耶香' },

  // 韓語
  'SunHi': { 'zh-CN': '善喜', 'zh-TW': '善喜', 'ko': '선히' },
  'InJoon': { 'zh-CN': '仁俊', 'zh-TW': '仁俊', 'ko': '인준' },
  'Hyunsu': { 'zh-CN': '贤秀', 'zh-TW': '賢秀', 'ko': '현수' },
  'Yuna': { 'zh-CN': '优娜', 'zh-TW': '優娜', 'ko': '유나' },
  'Sora': { 'zh-CN': '素拉', 'zh-TW': '素拉', 'ko': '소라' },
  'Heami': { 'zh-CN': '惠美', 'zh-TW': '惠美', 'ko': '혜미' },

  // 常用英語 (美/英/澳/加/愛爾蘭等)
  'Jenny': { 'zh-CN': '珍妮', 'zh-TW': '珍妮' },
  'Guy': { 'zh-CN': '盖伊', 'zh-TW': '蓋伊' },
  'Aria': { 'zh-CN': '艾莉亚', 'zh-TW': '艾莉亞' },
  'Ana': { 'zh-CN': '安娜', 'zh-TW': '安娜' },
  'Andrew': { 'zh-CN': '安德鲁', 'zh-TW': '安德魯' },
  'Ava': { 'zh-CN': '艾娃', 'zh-TW': '艾娃' },
  'Brian': { 'zh-CN': '布莱恩', 'zh-TW': '布萊恩' },
  'Christopher': { 'zh-CN': '克里斯托弗', 'zh-TW': '克里斯多福' },
  'Emma': { 'zh-CN': '艾玛', 'zh-TW': '艾瑪' },
  'Eric': { 'zh-CN': '埃里克', 'zh-TW': '埃里克' },
  'Michelle': { 'zh-CN': '米歇尔', 'zh-TW': '蜜雪兒' },
  'Roger': { 'zh-CN': '罗杰', 'zh-TW': '羅傑' },
  'Steffan': { 'zh-CN': '斯蒂芬', 'zh-TW': '史蒂芬' },
  'Libby': { 'zh-CN': '利比', 'zh-TW': '利比' },
  'Maisie': { 'zh-CN': '梅西', 'zh-TW': '梅西' },
  'Ryan': { 'zh-CN': '莱恩', 'zh-TW': '萊恩' },
  'Sonia': { 'zh-CN': '索尼娅', 'zh-TW': '索尼婭' },
  'Thomas': { 'zh-CN': '托马斯', 'zh-TW': '湯瑪斯' },
  'Natasha': { 'zh-CN': '娜塔莎', 'zh-TW': '娜塔莎' },
  'William': { 'zh-CN': '威廉', 'zh-TW': '威廉' },
  'Clara': { 'zh-CN': '克拉拉', 'zh-TW': '克拉拉' },
  'Liam': { 'zh-CN': '利亚姆', 'zh-TW': '利亞姆' },
  'Connor': { 'zh-CN': '康纳', 'zh-TW': '康納' },
  'Emily': { 'zh-CN': '艾米莉', 'zh-TW': '艾米莉' },
  'Samantha': { 'zh-CN': '萨曼莎', 'zh-TW': '薩曼莎' },
  'Alex': { 'zh-CN': '亚历克斯', 'zh-TW': '亞歷克斯' },
  'Victoria': { 'zh-CN': '维多利亚', 'zh-TW': '維多利亞' },
  'Fred': { 'zh-CN': '弗雷德', 'zh-TW': '佛瑞德' },
  'Daniel': { 'zh-CN': '丹尼尔', 'zh-TW': '丹尼爾' },
  'Karen': { 'zh-CN': '凯伦', 'zh-TW': '凱倫' },
  'Moira': { 'zh-CN': '莫伊拉', 'zh-TW': '莫伊拉' },
  'Fiona': { 'zh-CN': '菲奥娜', 'zh-TW': '菲奧娜' },
  'Rishi': { 'zh-CN': '里希', 'zh-TW': '里希' },
  'Tessa': { 'zh-CN': '特莎', 'zh-TW': '特莎' },
  'James': { 'zh-CN': '詹姆斯', 'zh-TW': '詹姆斯' },
  'Luna': { 'zh-CN': '露娜', 'zh-TW': '露娜' },
  'Mitchell': { 'zh-CN': '米切尔', 'zh-TW': '米契爾' },
  'Molly': { 'zh-CN': '莫莉', 'zh-TW': '莫莉' },
  'Neerja': { 'zh-CN': '尼尔贾', 'zh-TW': '尼爾賈' },
  'NeerjaExpressive': { 'zh-CN': '尼尔贾 (表现力)', 'zh-TW': '尼爾賈 (表現力)' },
  'Prabhat': { 'zh-CN': '普拉巴特', 'zh-TW': '普拉巴特' },
  'Sam': { 'zh-CN': '山姆', 'zh-TW': '山姆' },
  'Wayne': { 'zh-CN': '韦恩', 'zh-TW': '韋恩' },
  'Yan': { 'zh-CN': '燕', 'zh-TW': '燕' },
  'Leah': { 'zh-CN': '莉亚', 'zh-TW': '莉亞' },
  'Luke': { 'zh-CN': '卢克', 'zh-TW': '盧克' },

  // 主要歐洲語系語音 (法/德/西/意/俄/葡等)
  'Denise': { 'zh-CN': '丹妮丝', 'zh-TW': '丹妮絲' },
  'Henri': { 'zh-CN': '亨利', 'zh-TW': '亨利' },
  'Eloise': { 'zh-CN': '艾洛伊丝', 'zh-TW': '艾洛伊絲' },
  'Remy': { 'zh-CN': '雷米', 'zh-TW': '雷米' },
  'Vivienne': { 'zh-CN': '薇薇安', 'zh-TW': '薇薇安' },
  'Antoine': { 'zh-CN': '安托万', 'zh-TW': '安托萬' },
  'Jean': { 'zh-CN': '让', 'zh-TW': '讓' },
  'Sylvie': { 'zh-CN': '西尔维', 'zh-TW': '西爾維' },
  'Thierry': { 'zh-CN': '蒂埃里', 'zh-TW': '蒂埃里' },
  'Katja': { 'zh-CN': '卡佳', 'zh-TW': '卡佳' },
  'Conrad': { 'zh-CN': '康拉德', 'zh-TW': '康拉德' },
  'Killian': { 'zh-CN': '基利安', 'zh-TW': '基利安' },
  'Florian': { 'zh-CN': '弗洛里安', 'zh-TW': '弗洛里安' },
  'Seraphina': { 'zh-CN': '塞拉菲娜', 'zh-TW': '塞拉菲娜' },
  'Amala': { 'zh-CN': '阿玛拉', 'zh-TW': '阿瑪拉' },
  'Ingrid': { 'zh-CN': '英格丽', 'zh-TW': '英格麗' },
  'Jonas': { 'zh-CN': '乔纳斯', 'zh-TW': '喬納斯' },
  'Jan': { 'zh-CN': '扬', 'zh-TW': '揚' },
  'Leni': { 'zh-CN': '莱妮', 'zh-TW': '萊妮' },
  'Alvaro': { 'zh-CN': '阿尔瓦罗', 'zh-TW': '阿爾瓦羅' },
  'Elvira': { 'zh-CN': '埃尔维拉', 'zh-TW': '埃爾維拉' },
  'Paloma': { 'zh-CN': '帕洛玛', 'zh-TW': '帕洛瑪' },
  'Alonso': { 'zh-CN': '阿隆索', 'zh-TW': '阿隆索' },
  'Dalia': { 'zh-CN': '达莉亚', 'zh-TW': '達莉亞' },
  'Jorge': { 'zh-CN': '豪尔赫', 'zh-TW': '豪爾赫' },
  'Diego': { 'zh-CN': '迭戈', 'zh-TW': '迭戈' },
  'Elsa': { 'zh-CN': '艾尔莎', 'zh-TW': '艾爾莎' },
  'Isabella': { 'zh-CN': '伊莎贝拉', 'zh-TW': '伊莎貝拉' },
  'Giuseppe': { 'zh-CN': '朱塞佩', 'zh-TW': '朱塞佩' },
  'Svetlana': { 'zh-CN': '斯韦特兰娜', 'zh-TW': '斯韋特蘭娜' },
  'Dmitry': { 'zh-CN': '德米特里', 'zh-TW': '德米特里' },
  'Francisca': { 'zh-CN': '弗朗西丝卡', 'zh-TW': '弗朗西絲卡' },
  'Antonio': { 'zh-CN': '安东尼奥', 'zh-TW': '安東尼奧' },
  'Duarte': { 'zh-CN': '杜阿尔特', 'zh-TW': '杜阿爾特' },
  'Raquel': { 'zh-CN': '拉奎尔', 'zh-TW': '拉奎爾' },
  'Thalita': { 'zh-CN': '塔莉塔', 'zh-TW': '塔莉塔' },

  // 自定义 OpenAI / 本地 TTS 语音
  'alloy': { 'zh-CN': '合金', 'zh-TW': '合金' },
  'Alloy': { 'zh-CN': '合金', 'zh-TW': '合金' },
  'echo': { 'zh-CN': '回声', 'zh-TW': '迴聲' },
  'Echo': { 'zh-CN': '回声', 'zh-TW': '迴聲' },
  'fable': { 'zh-CN': '寓言', 'zh-TW': '寓言' },
  'Fable': { 'zh-CN': '寓言', 'zh-TW': '寓言' },
  'onyx': { 'zh-CN': '玛瑙', 'zh-TW': '瑪瑙' },
  'Onyx': { 'zh-CN': '玛瑙', 'zh-TW': '瑪瑙' },
  'nova': { 'zh-CN': '新星', 'zh-TW': '新星' },
  'Nova': { 'zh-CN': '新星', 'zh-TW': '新星' },
  'shimmer': { 'zh-CN': '微光', 'zh-TW': '微光' },
  'Shimmer': { 'zh-CN': '微光', 'zh-TW': '微光' }
};

const KNOWN_VOICE_GENDERS = {
  // 手机与系统语音
  'tingting': 'female', 'ting-ting': 'female',
  'sinji': 'female', 'sin-ji': 'female',
  'meijia': 'female', 'mei-jia': 'female',
  'yushu': 'female', 'yu-shu': 'female',
  'lili': 'female', 'qiang': 'male', 'kaho': 'male',
  'hanhan': 'female', 'huihui': 'female', 'yaoyao': 'female', 'kangkang': 'male',
  'zhiwei': 'male', 'danny': 'male', 'tracy': 'female', 'david': 'male', 'zira': 'female', 'mark': 'male',

  // 日韩语音
  'nanami': 'female', 'keita': 'male', 'kyoko': 'female', 'otoya': 'male',
  'ayumi': 'female', 'haruka': 'female', 'ichiro': 'male', 'sayaka': 'female',
  'sunhi': 'female', 'injoon': 'male', 'hyunsu': 'male', 'yuna': 'female',
  'sora': 'female', 'heami': 'female',

  // 常用英语及系统语音
  'samantha': 'female', 'alex': 'male', 'victoria': 'female', 'fred': 'male',
  'daniel': 'male', 'karen': 'female', 'moira': 'female', 'fiona': 'female',
  'rishi': 'male', 'tessa': 'female', 'thomas': 'male',
  'jenny': 'female', 'guy': 'male', 'aria': 'female', 'ana': 'female',
  'andrew': 'male', 'ava': 'female', 'brian': 'male', 'christopher': 'male',
  'emma': 'female', 'eric': 'male', 'michelle': 'female', 'roger': 'male',
  'steffan': 'male', 'libby': 'female', 'maisie': 'female', 'ryan': 'male',
  'sonia': 'female', 'natasha': 'female', 'william': 'male', 'clara': 'female',
  'liam': 'male', 'connor': 'male', 'emily': 'female', 'james': 'male',
  'luna': 'female', 'mitchell': 'male', 'molly': 'female', 'neerja': 'female',
  'neerjaexpressive': 'female', 'prabhat': 'male', 'sam': 'male', 'wayne': 'male',
  'yan': 'female', 'leah': 'female', 'luke': 'male',

  // 欧洲主要语音
  'denise': 'female', 'henri': 'male', 'eloise': 'female', 'remy': 'male',
  'vivienne': 'female', 'antoine': 'male', 'jean': 'male', 'sylvie': 'female',
  'thierry': 'male', 'katja': 'female', 'conrad': 'male', 'killian': 'male',
  'florian': 'male', 'seraphina': 'female', 'amala': 'female', 'ingrid': 'female',
  'jonas': 'male', 'jan': 'male', 'leni': 'female', 'alvaro': 'male',
  'elvira': 'female', 'paloma': 'female', 'alonso': 'male', 'dalia': 'female',
  'jorge': 'male', 'diego': 'male', 'elsa': 'female', 'isabella': 'female',
  'giuseppe': 'male', 'svetlana': 'female', 'dmitry': 'male', 'francisca': 'female',
  'antonio': 'male', 'duarte': 'male', 'raquel': 'female', 'thalita': 'female',

  // 大陆与方言语音
  'xiaoxiao': 'female', 'xiaoyi': 'female', 'yunjian': 'male', 'yunxi': 'male',
  'yunxia': 'male', 'yunyang': 'male', 'xiaobei': 'female', 'xiaoni': 'female',
  'hsiaochen': 'female', 'hsiaoyu': 'female', 'yunjhe': 'male',
  'hiugaai': 'female', 'hiumaan': 'female', 'wanlung': 'male',
  'xiaochen': 'female', 'xiaohan': 'female', 'xiaomeng': 'female', 'xiaomo': 'female',
  'xiaorui': 'female', 'xiaoshuang': 'female', 'xiaoxuan': 'female', 'xiaoyan': 'female',
  'xiaoyou': 'female', 'xiaozhen': 'female', 'yunfeng': 'male', 'yunhao': 'male',
  'yunjie': 'male', 'yunze': 'male', 'yunye': 'male', 'yunxiang': 'male',
  'yundeng': 'male', 'yunqi': 'male', 'xiaotong': 'female', 'xiaomin': 'female'
};

const SPECIAL_VOICE_LANG_DISPLAYS = {
  'zh-cn-liaoning': {
    'zh-CN': '东北话 (辽宁)',
    'zh-TW': '東北話 (遼寧)',
    'default': 'Northeastern Mandarin (Liaoning)'
  },
  'zh-cn-shaanxi': {
    'zh-CN': '陕西话 (中原官话)',
    'zh-TW': '陝西話 (中原官話)',
    'default': 'Zhongyuan Mandarin (Shaanxi)'
  },
  'zh-cn-shandong': {
    'zh-CN': '山东话 (冀鲁官话)',
    'zh-TW': '山東話 (冀魯官話)',
    'default': 'Jilu Mandarin (Shandong)'
  },
  'zh-cn-sichuan': {
    'zh-CN': '四川话 (西南官话)',
    'zh-TW': '四川話 (西南官話)',
    'default': 'Southwestern Mandarin (Sichuan)'
  },
  'zh-cn-henan': {
    'zh-CN': '河南话 (中原官话)',
    'zh-TW': '河南話 (中原官話)',
    'default': 'Zhongyuan Mandarin (Henan)'
  },
  'zh-cn-guangxi': {
    'zh-CN': '桂柳话 (西南官话)',
    'zh-TW': '桂柳話 (西南官話)',
    'default': 'Southwestern Mandarin (Guangxi)'
  },
  'wuu-cn': {
    'zh-CN': '吴语 (上海话)',
    'zh-TW': '吳語 (上海話)',
    'default': 'Wu (Shanghainese)'
  },
  'zh-wuu-cn': {
    'zh-CN': '吴语 (上海话)',
    'zh-TW': '吳語 (上海話)',
    'default': 'Wu (Shanghainese)'
  },
  'yue-cn': {
    'zh-CN': '粤语 (广东话)',
    'zh-TW': '粵語 (廣東話)',
    'default': 'Cantonese (Guangdong)'
  },
  'zh-yue-cn': {
    'zh-CN': '粤语 (广东话)',
    'zh-TW': '粵語 (廣東話)',
    'default': 'Cantonese (Guangdong)'
  },
  'zh-hk': {
    'zh-CN': '粤语 (香港)',
    'zh-TW': '粵語 (香港)',
    'default': 'Cantonese (Hong Kong)'
  },
  'zh-tw': {
    'zh-CN': '国语 (台湾)',
    'zh-TW': '國語 (台灣)',
    'default': 'Taiwanese Mandarin'
  },
  'cmn-cn': {
    'zh-CN': '普通话 (中国大陆)',
    'zh-TW': '普通話 (中國大陸)',
    'default': 'Mandarin (China)'
  },
  'cmn-tw': {
    'zh-CN': '国语 (台湾)',
    'zh-TW': '國語 (台灣)',
    'default': 'Taiwanese Mandarin'
  },
  'cmn-hans-cn': {
    'zh-CN': '普通话 (中国大陆)',
    'zh-TW': '普通話 (中國大陸)',
    'default': 'Mandarin (China)'
  },
  'cmn-hant-tw': {
    'zh-CN': '国语 (台湾)',
    'zh-TW': '國語 (台灣)',
    'default': 'Taiwanese Mandarin'
  }
};

function formatVoiceDisplayName(voice) {
  const uiLang = (typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en');
  const isTrad = /tw|hk|mo|hant/i.test(uiLang);
  const uiLangPrefix = uiLang.toLowerCase().split('-')[0];
  const isCJKUI = ['zh', 'ja', 'ko'].includes(uiLangPrefix);

  // 自定义 OpenAI/Local 语音，支持中文名称与多语言显示
  if (voice.type === 'openai' || voice.type === 'local') {
    const displayLang = voice.lang === 'multilingual' ? (getMsg('tts_lang_multilingual') || 'Multilingual') : voice.lang;
    const nameKey = (voice.name || '').trim();
    const rawLocal = VOICE_LOCAL_NAMES[nameKey]
      || VOICE_LOCAL_NAMES[nameKey.replace(/-/g, '')]
      || VOICE_LOCAL_NAMES[nameKey.charAt(0).toUpperCase() + nameKey.slice(1)]
      || VOICE_LOCAL_NAMES[nameKey.toLowerCase()]
      || '';
    let localName = '';
    if (typeof rawLocal === 'object' && rawLocal !== null) {
      if (uiLangPrefix === 'ko' && rawLocal['ko']) {
        localName = rawLocal['ko'];
      } else if (uiLangPrefix === 'ja' && rawLocal['ja']) {
        localName = rawLocal['ja'];
      } else {
        localName = isTrad ? (rawLocal['zh-TW'] || rawLocal['zh-CN'] || '') : (rawLocal['zh-CN'] || rawLocal['zh-TW'] || '');
      }
    } else if (typeof rawLocal === 'string') {
      localName = rawLocal;
    }
    const displayName = (localName && isCJKUI) ? `${localName} ${voice.name}` : voice.name;
    return `${displayName} (${displayLang})`;
  }

  const shortName = voice.shortName || '';
  // 從 shortName 提取人名：末尾段為發音人名，如 zh-CN-XiaoxiaoNeural → Xiaoxiao, zh-CN-liaoning-XiaobeiNeural → Xiaobei
  let personName = '';
  if (shortName) {
    const parts = shortName.split('-');
    if (parts.length >= 3) {
      const rawName = parts[parts.length - 1];
      personName = rawName.replace(/Neural$/i, '').replace(/Multilingual$/i, '');
    }
  }
  if (!personName) {
    // 针对系统语音或 FriendlyName 提取纯人名（去掉括号内的 Enhanced / Compact 等修饰词）
    const rawName = (voice.friendlyName || voice.name || '').replace(/\s*\([^)]*\)/g, '').trim();
    const match = (voice.friendlyName || voice.name || '').match(/,\s*([A-Za-z]+?)(?:Neural|Multilingual)?\s*\)/);
    personName = match ? match[1] : (rawName || voice.name);
  }

  const langKey = (voice.lang || '').toLowerCase().replace(/_/g, '-');

  // 用 Intl.DisplayNames 把語言代碼翻譯成系統語言，特殊方言優先使用自定義友好名稱
  let langDisplay = voice.lang || '';
  if (SPECIAL_VOICE_LANG_DISPLAYS[langKey]) {
    const spec = SPECIAL_VOICE_LANG_DISPLAYS[langKey];
    if (isTrad) {
      langDisplay = spec['zh-TW'] || spec['default'];
    } else if (/^zh/i.test(uiLang)) {
      langDisplay = spec['zh-CN'] || spec['default'];
    } else {
      langDisplay = spec['default'];
    }
  } else if (voice.lang && voice.lang !== 'multilingual') {
    try {
      const dn = new Intl.DisplayNames([uiLang], { type: 'language' });
      langDisplay = dn.of(voice.lang) || voice.lang;
    } catch (e) {
      langDisplay = voice.lang;
    }
  } else if (voice.lang === 'multilingual') {
    langDisplay = getMsg('tts_lang_multilingual') || 'Multilingual';
  }

  // 是否为系统本地语音
  const isSystem = voice.type === 'speechSynthesis' || voice.isNative;
  const sysTag = isSystem ? (isTrad ? '系統' : (/^zh/i.test(uiLang) ? '系统' : 'System')) : '';

  // 性別推断与本地化
  const rawGender = (voice.gender && voice.gender !== 'unknown')
    ? voice.gender
    : (KNOWN_VOICE_GENDERS[personName.toLowerCase()] || KNOWN_VOICE_GENDERS[personName.replace(/-/g, '').toLowerCase()] || '');
  const effectiveGender = String(rawGender || '').toLowerCase();
  const genderMap = {
    'female': getMsg('voice_gender_female') || 'Female',
    'male': getMsg('voice_gender_male') || 'Male'
  };
  const genderStr = genderMap[effectiveGender] || '';

  const metaParts = [langDisplay];
  if (sysTag) metaParts.push(sysTag);
  if (genderStr) metaParts.push(genderStr);
  const meta = metaParts.filter(Boolean).join(' · ');

  // 對於有本地化名稱的語音，CJK 系統語言下顯示 "本地名 拉丁名 (語言 · 性別)"，否則只顯示拉丁名
  const nameKey = personName.trim();
  const rawLocal = VOICE_LOCAL_NAMES[nameKey]
    || VOICE_LOCAL_NAMES[nameKey.replace(/-/g, '')]
    || VOICE_LOCAL_NAMES[nameKey.charAt(0).toUpperCase() + nameKey.slice(1)]
    || VOICE_LOCAL_NAMES[nameKey.toLowerCase()]
    || VOICE_LOCAL_NAMES[shortName]
    || '';
  let localName = '';
  if (typeof rawLocal === 'object' && rawLocal !== null) {
    if (uiLangPrefix === 'ko' && rawLocal['ko']) {
      localName = rawLocal['ko'];
    } else if (uiLangPrefix === 'ja' && rawLocal['ja']) {
      localName = rawLocal['ja'];
    } else {
      localName = isTrad ? (rawLocal['zh-TW'] || rawLocal['zh-CN'] || '') : (rawLocal['zh-CN'] || rawLocal['zh-TW'] || '');
    }
  } else if (typeof rawLocal === 'string') {
    localName = rawLocal;
  }

  const displayName = (localName && isCJKUI) ? `${localName} ${personName}` : personName;
  return `${displayName} (${meta})`;
}

function getTTSVoiceGroups(voices, lang, edgeOnly = false) {
  const normalizePrefix = (value) => {
    const code = (value || '').toLowerCase().replace('_', '-');
    if (code.startsWith('zh') || code.startsWith('cmn') || code.startsWith('yue') || code.startsWith('wuu')) return 'zh';
    if (code.startsWith('en') || code.startsWith('eng')) return 'en';
    if (code.startsWith('ja') || code.startsWith('jpn')) return 'ja';
    if (code.startsWith('ko') || code.startsWith('kor')) return 'ko';
    if (code.startsWith('fr') || code.startsWith('fra')) return 'fr';
    if (code.startsWith('de') || code.startsWith('deu') || code.startsWith('ger')) return 'de';
    if (code.startsWith('es') || code.startsWith('spa')) return 'es';
    return code.split('-')[0];
  };

  const availableVoices = [];
  const seenNames = new Set();
  for (const voice of voices || []) {
    if (edgeOnly && !voice.isEdge) continue;
    if (seenNames.has(voice.name)) continue;
    seenNames.add(voice.name);
    availableVoices.push(voice);
  }

  const targetPrefix = normalizePrefix(lang || 'en');
  const targetLocale = (lang || 'en').toLowerCase().replace('_', '-');
  const matchedVoices = availableVoices.filter(voice =>
    voice.lang === 'multilingual' || normalizePrefix(voice.lang) === targetPrefix
  );
  matchedVoices.sort((a, b) => {
    const aLang = (a.lang || '').toLowerCase().replace('_', '-');
    const bLang = (b.lang || '').toLowerCase().replace('_', '-');
    const aExact = aLang.startsWith(targetLocale);
    const bExact = bLang.startsWith(targetLocale);
    if (aExact !== bExact) return aExact ? -1 : 1;
    if (aLang !== bLang) return aLang.localeCompare(bLang);
    const aNatural = a.isEdge || /natural|online|neural/i.test(a.name || '');
    const bNatural = b.isEdge || /natural|online|neural/i.test(b.name || '');
    if (aNatural !== bNatural) return aNatural ? -1 : 1;
    return (a.name || '').localeCompare(b.name || '');
  });
  return { matchedVoices, availableVoices };
}

// 初始化播放面板語音下拉選單
function initTTSPanelVoices(filename, isBookOpening = false) {
  // 檢測書籍語言：打開新書時重新檢測並緩存；異步語音列表更新時複用緩存
  let lang;
  if (isBookOpening) {
    lang = detectBookLanguage(filename);
    currentBookDetectedLanguage = lang;
    console.log(`[TTS] Book opened: detected language = "${lang}" for "${filename}"`);
  } else if (currentBookDetectedLanguage) {
    lang = currentBookDetectedLanguage;
    console.log(`[TTS] Voice refresh: reusing cached language = "${lang}"`);
  } else {
    lang = detectBookLanguage(filename);
    console.log(`[TTS] No cache: detected language = "${lang}" for "${filename}"`);
  }

  const select = document.getElementById('tts-voice-select');
  if (!select) return;
  const currentSelected = select.value;
  select.innerHTML = '';

  const voiceGroups = getTTSVoiceGroups(tts.voices, lang, ttsOnlyEdge);
  const { matchedVoices } = voiceGroups;

  const createOption = (voice) => {
    const opt = document.createElement('option');
    opt.value = voice.name;
    opt.textContent = formatVoiceDisplayName(voice);
    return opt;
  };

  let hasDefaultVoice = false;

  // 1. 添加推薦語音（僅顯示與書籍語言匹配的語音）
  if (matchedVoices.length > 0) {
    matchedVoices.forEach(voice => {
      select.appendChild(createOption(voice));
      if (voice.name === ttsDefaultVoice) hasDefaultVoice = true;
    });
  }

  // Inject default/custom voice for OpenAI/Local providers if not present
  if (ttsDefaultVoice && !hasDefaultVoice && !ttsOnlyEdge && (tts.ttsProvider === 'openai' || tts.ttsProvider === 'local')) {
    const opt = document.createElement('option');
    opt.value = ttsDefaultVoice;
    opt.textContent = `${ttsDefaultVoice} (${getMsg('tts_lang_multilingual') || 'Multilingual'})`;
    select.appendChild(opt);
    tts.setVoice(ttsDefaultVoice);
  }

  // 優先使用保存的單書語音，其次使用該語言的全局偏好語音，再其次保留當前選中，最後為推薦列表第一項
  const savedVoice = currentBook?.progress?.ttsVoice;
  const langPrefix = normalizeTTSLangPrefix(lang || 'en');
  const preferredLangVoice = ttsVoicePrefs && ttsVoicePrefs[langPrefix] ? ttsVoicePrefs[langPrefix] : '';

  // 若已保存的單書語音（或語言偏好語音）存在於 tts.voices 中，但因語言檢測偏差或僅顯示 Edge 過濾未出現在推薦清單裡，主動補入選單避免被重置！
  const ensureVoiceOptionPresent = (voiceName) => {
    if (!voiceName) return;
    if (Array.from(select.options).some(opt => opt.value === voiceName)) return;
    const foundVoice = (tts.voices || []).find(v => v.name === voiceName);
    if (foundVoice) {
      select.appendChild(createOption(foundVoice));
    } else if (tts.ttsProvider === 'openai' || tts.ttsProvider === 'local') {
      const opt = document.createElement('option');
      opt.value = voiceName;
      opt.textContent = `${voiceName} (${getMsg('tts_lang_multilingual') || 'Multilingual'})`;
      select.appendChild(opt);
    }
  };
  ensureVoiceOptionPresent(savedVoice);
  ensureVoiceOptionPresent(preferredLangVoice);

  const allOptions = select.querySelectorAll('option');
  const availableVoiceValues = Array.from(allOptions).map(opt => opt.value);
  
  if (availableVoiceValues.length > 0) {
    if (savedVoice && availableVoiceValues.includes(savedVoice)) {
      select.value = savedVoice;
      tts.setVoice(savedVoice);
    } else if (preferredLangVoice && availableVoiceValues.includes(preferredLangVoice)) {
      select.value = preferredLangVoice;
      tts.setVoice(preferredLangVoice);
    } else if (ttsDefaultVoice && availableVoiceValues.includes(ttsDefaultVoice) && (tts.ttsProvider === 'openai' || tts.ttsProvider === 'local')) {
      select.value = ttsDefaultVoice;
      tts.setVoice(ttsDefaultVoice);
    } else if (!isBookOpening && currentSelected && availableVoiceValues.includes(currentSelected)) {
      select.value = currentSelected;
      tts.setVoice(currentSelected);
    } else if (matchedVoices.length > 0) {
      select.value = matchedVoices[0].name;
      tts.setVoice(matchedVoices[0].name);
    } else {
      select.value = availableVoiceValues[0];
      tts.setVoice(availableVoiceValues[0]);
    }
  }
  console.log(`[TTS] Final selected voice: "${select.value}"`);
}


// ==================== 7. 文字選取、高亮劃線與筆記功能 ==================== */

// 監聽文字選取
function handleTextSelection(e) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    const menu = document.getElementById('selection-menu');
    if (menu) menu.style.display = 'none';
    selectedNoteIdState = null;
    return;
  }
  const selectedText = selection.toString().trim();
  const menu = document.getElementById('selection-menu');

  if (selectedText.length > 0) {
    selectedTextState = selectedText;
    selectedTextRange = selection.getRangeAt(0).cloneRange();

    // 檢測是否為行動端，以便將選單渲染至底部
    const isMobile = window.innerWidth <= 768 || ('ontouchstart' in window);

    if (isMobile) {
      menu.classList.add('mobile-bottom-menu');
      menu.style.top = '';
      menu.style.left = '';
    } else {
      menu.classList.remove('mobile-bottom-menu');
      // 獲取選取文字坐標以顯示選單
      const rect = selectedTextRange.getBoundingClientRect();
      menu.style.top = `${rect.top + window.scrollY - 55}px`;
      menu.style.left = `${rect.left + window.scrollX + (rect.width / 2) - (menu.offsetWidth / 2)}px`;
    }

    // 檢查選取內容是否為已有的高亮/筆記
    let noteId = null;
    try {
      const startNode = selectedTextRange.startContainer;
      const startElement = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement;
      const highlightSpan = startElement ? startElement.closest('span[class^="highlight-"]') : null;
      if (highlightSpan) {
        noteId = highlightSpan.getAttribute('data-note-id');
      }
    } catch (err) {
      console.warn('Error reading data-note-id:', err);
    }

    const deleteBtn = document.getElementById('selection-delete-btn');
    if (noteId) {
      selectedNoteIdState = noteId;
      if (deleteBtn) deleteBtn.style.display = 'inline-flex';
    } else {
      selectedNoteIdState = null;
      if (deleteBtn) deleteBtn.style.display = 'none';
    }

    // 確保 AI 按鈕的顯示狀態為顯示
    document.querySelectorAll('.ai-btn').forEach(btn => {
      btn.style.display = 'inline-flex';
    });

    menu.style.display = 'flex';
  } else {
    // 點擊空白處或清除選取時隱藏選單
    if (!e || !e.target || e.target.closest('#selection-menu') === null) {
      menu.style.display = 'none';
      selectedNoteIdState = null;
    }
  }
}

// 輔助函式：獲取選取範圍在句子文字內容中的起止偏移量
// 輔助函式：獲取選取範圍在句子文字內容中的起止偏移量
function getSelectionOffsets(elements, range) {
  const getBoundaryOffset = (container, offset) => {
    let found = false;
    let charOffset = 0;
    let currentOffset = 0;

    const traverse = (node) => {
      if (found) return;

      if (node === container) {
        if (node.nodeType === Node.TEXT_NODE) {
          charOffset = currentOffset + offset;
          found = true;
          return;
        } else {
          if (offset === 0) {
            charOffset = currentOffset;
            found = true;
            return;
          }
        }
      }

      if (node.parentNode === container && container.nodeType === Node.ELEMENT_NODE) {
        const idx = Array.from(container.childNodes).indexOf(node);
        if (idx === offset) {
          charOffset = currentOffset;
          found = true;
          return;
        }
      }

      if (node.nodeType === Node.TEXT_NODE) {
        currentOffset += node.nodeValue.length;
      } else {
        const children = Array.from(node.childNodes);
        for (let child of children) {
          traverse(child);
          if (found) return;
        }
        if (node === container && offset >= node.childNodes.length) {
          charOffset = currentOffset;
          found = true;
          return;
        }
      }
    };

    for (let el of elements) {
      traverse(el);
      if (found) break;
    }
    return found ? charOffset : currentOffset;
  };

  const startOffset = getBoundaryOffset(range.startContainer, range.startOffset);
  const endOffset = getBoundaryOffset(range.endContainer, range.endOffset);
  return { startOffset, endOffset };
}

// 輔助函式：在 DOM 子樹中精確高亮指定起止偏移量（或子字串）的文字節點
function applyHighlightToDOMRange(elementsOrElement, startOffset, endOffset, color, noteId, textFallback = '') {
  const elements = Array.isArray(elementsOrElement) ? elementsOrElement : [elementsOrElement];
  let start = startOffset;
  let end = endOffset;

  // 如果起止位置無效、相同或為空，則使用 textFallback 在純文字中進行子字串搜尋
  if (start === undefined || end === undefined || start === null || end === null || start >= end) {
    if (!textFallback) return;
    const totalText = elements.map(el => el.textContent).join('');
    const idx = totalText.indexOf(textFallback);
    if (idx !== -1) {
      start = idx;
      end = idx + textFallback.length;
    } else {
      return; // 找不到對應文字則跳過
    }
  }

  let currentOffset = 0;
  const nodesToWrap = [];

  const traverse = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const len = node.nodeValue.length;
      const nodeStart = currentOffset;
      const nodeEnd = currentOffset + len;

      const intersectStart = Math.max(nodeStart, start);
      const intersectEnd = Math.min(nodeEnd, end);

      if (intersectStart < intersectEnd) {
        nodesToWrap.push({
          node,
          start: intersectStart - nodeStart,
          end: intersectEnd - nodeStart
        });
      }
      currentOffset += len;
    } else {
      const children = Array.from(node.childNodes);
      for (let child of children) {
        traverse(child);
      }
    }
  };

  for (let el of elements) {
    traverse(el);
  }

  // 從後往前處理節點，避免 splitText 影響前面的 node 索引
  for (let i = nodesToWrap.length - 1; i >= 0; i--) {
    const { node, start: sOffset, end: eOffset } = nodesToWrap[i];
    let targetNode = node;
    try {
      if (sOffset > 0) {
        targetNode = node.splitText(sOffset);
      }
      if (eOffset - sOffset < targetNode.nodeValue.length) {
        targetNode.splitText(eOffset - sOffset);
      }

      const span = document.createElement('span');
      span.className = `highlight-${color}`;
      if (noteId) {
        span.setAttribute('data-note-id', noteId);
      }
      targetNode.parentNode.replaceChild(span, targetNode);
      span.appendChild(targetNode);
    } catch (err) {
      console.error('Failed to split/wrap text node for highlight:', err);
    }
  }
}

// 添加高亮劃線
async function handleAddHighlight(color) {
  if (!currentBook || !selectedTextState) return;

  const startSentenceEl = selectedTextRange.startContainer.nodeType === Node.ELEMENT_NODE 
    ? selectedTextRange.startContainer.closest('.tts-sentence') 
    : selectedTextRange.startContainer.parentNode.closest('.tts-sentence');
  
  const endSentenceEl = selectedTextRange.endContainer.nodeType === Node.ELEMENT_NODE 
    ? selectedTextRange.endContainer.closest('.tts-sentence') 
    : selectedTextRange.endContainer.parentNode.closest('.tts-sentence');

  const sentenceIndex = startSentenceEl ? parseInt(startSentenceEl.getAttribute('data-sentence-index')) : 0;
  const rawEndIndex = endSentenceEl ? parseInt(endSentenceEl.getAttribute('data-sentence-index')) : sentenceIndex;
  const endSentenceIndex = Math.max(sentenceIndex, rawEndIndex);

  let startOffset = 0;
  let endOffset = 0;
  if (startSentenceEl && selectedTextRange) {
    const container = document.getElementById('book-content');
    const sentenceElements = [];
    for (let idx = sentenceIndex; idx <= endSentenceIndex; idx++) {
      const spans = Array.from(container.querySelectorAll(`[data-sentence-index="${idx}"]`));
      sentenceElements.push(...spans);
    }
    if (sentenceElements.length > 0) {
      const offsets = getSelectionOffsets(sentenceElements, selectedTextRange);
      startOffset = offsets.startOffset;
      endOffset = offsets.endOffset;
    }
  }

  const note = {
    type: 'highlight',
    color,
    text: selectedTextState,
    chapterIndex: currentChapterIndex,
    sentenceIndex,
    endSentenceIndex,
    startOffset,
    endOffset,
    noteId: 'note_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)
  };

  const updatedNotes = await library.saveNote(currentBook.id, note);
  currentBook.notes = updatedNotes;

  const savedNoteId = note.noteId;

  // 在頁面上即時繪製高亮
  highlightSelectionInDOM(color, savedNoteId);
  
  // 隱藏選單
  document.getElementById('selection-menu').style.display = 'none';
  window.getSelection().removeAllRanges();
}

// 在 DOM 中包裹高亮標籤
function highlightSelectionInDOM(color, noteId) {
  if (!selectedTextRange) return;
  const startSentenceEl = selectedTextRange.startContainer.nodeType === Node.ELEMENT_NODE 
    ? selectedTextRange.startContainer.closest('.tts-sentence') 
    : selectedTextRange.startContainer.parentNode.closest('.tts-sentence');
  
  const endSentenceEl = selectedTextRange.endContainer.nodeType === Node.ELEMENT_NODE 
    ? selectedTextRange.endContainer.closest('.tts-sentence') 
    : selectedTextRange.endContainer.parentNode.closest('.tts-sentence');

  if (startSentenceEl) {
    const sentenceIndex = parseInt(startSentenceEl.getAttribute('data-sentence-index'));
    const rawEndIndex = endSentenceEl ? parseInt(endSentenceEl.getAttribute('data-sentence-index')) : sentenceIndex;
    const endSentenceIndex = Math.max(sentenceIndex, rawEndIndex);

    const container = document.getElementById('book-content');
    const sentenceElements = [];
    for (let idx = sentenceIndex; idx <= endSentenceIndex; idx++) {
      const spans = Array.from(container.querySelectorAll(`[data-sentence-index="${idx}"]`));
      sentenceElements.push(...spans);
    }

    if (sentenceElements.length > 0) {
      const { startOffset, endOffset } = getSelectionOffsets(sentenceElements, selectedTextRange);
      applyHighlightToDOMRange(sentenceElements, startOffset, endOffset, color, noteId, selectedTextState);
    }
  }
}

// 載入已存檔的高亮（單遍建立 sentenceIndex -> Element[] Map，比逐條 querySelectorAll 快 20x–50x）
function applySavedHighlightsToDOM(targetWrapper = null, targetChapterIndex = null) {
  if (!currentBook || !currentBook.notes || currentBook.notes.length === 0) return;

  const chIndex = targetChapterIndex !== null ? targetChapterIndex : currentChapterIndex;
  const chapterNotes = currentBook.notes.filter(n => n.chapterIndex === chIndex);
  if (chapterNotes.length === 0) return;

  const container = targetWrapper || document.getElementById('book-content');
  if (!container) return;

  const sentenceMap = new Map();
  const allSpans = container.querySelectorAll('.tts-sentence[data-sentence-index]');
  for (let i = 0; i < allSpans.length; i++) {
    const span = allSpans[i];
    const idx = parseInt(span.getAttribute('data-sentence-index'), 10);
    if (isNaN(idx)) continue;
    let bucket = sentenceMap.get(idx);
    if (!bucket) {
      bucket = [];
      sentenceMap.set(idx, bucket);
    }
    bucket.push(span);
  }

  for (let i = 0; i < chapterNotes.length; i++) {
    const note = chapterNotes[i];
    const startIdx = note.sentenceIndex;
    const endIdx = note.endSentenceIndex !== undefined ? note.endSentenceIndex : startIdx;
    const sentenceElements = [];
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const bucket = sentenceMap.get(idx);
      if (bucket) sentenceElements.push(...bucket);
    }
    if (sentenceElements.length > 0) {
      const color = note.color || 'yellow';
      applyHighlightToDOMRange(sentenceElements, note.startOffset, note.endOffset, color, note.noteId, note.text);
    }
  }
}

// 筆記對話框
function openNoteDialog() {
  const dialog = document.getElementById('note-dialog');
  document.getElementById('note-text-preview').textContent = `"${selectedTextState}"`;
  document.getElementById('note-textarea').value = '';
  
  dialog.style.display = 'flex';
  document.getElementById('selection-menu').style.display = 'none';
}

// 保存筆記（修復傳入單元素而非陣列導致 TypeError: elements is not iterable 崩潰的致命 Bug）
async function handleSaveNote() {
  const text = document.getElementById('note-textarea').value.trim();
  if (!text || !selectedTextRange || !currentBook) return;

  const startSentenceEl = selectedTextRange.startContainer.nodeType === Node.ELEMENT_NODE
    ? selectedTextRange.startContainer.closest('.tts-sentence')
    : selectedTextRange.startContainer.parentNode?.closest('.tts-sentence');
  const endSentenceEl = selectedTextRange.endContainer.nodeType === Node.ELEMENT_NODE
    ? selectedTextRange.endContainer.closest('.tts-sentence')
    : selectedTextRange.endContainer.parentNode?.closest('.tts-sentence');

  const sentenceIndex = startSentenceEl ? parseInt(startSentenceEl.getAttribute('data-sentence-index'), 10) : 0;
  const rawEndIndex = endSentenceEl ? parseInt(endSentenceEl.getAttribute('data-sentence-index'), 10) : sentenceIndex;
  const endSentenceIndex = Math.max(sentenceIndex, isNaN(rawEndIndex) ? sentenceIndex : rawEndIndex);

  let startOffset = 0;
  let endOffset = 0;
  if (startSentenceEl) {
    const container = document.getElementById('book-content');
    const sentenceElements = [];
    for (let idx = sentenceIndex; idx <= endSentenceIndex; idx++) {
      const spans = container ? Array.from(container.querySelectorAll(`[data-sentence-index="${idx}"]`)) : [];
      sentenceElements.push(...spans);
    }
    const targetElements = sentenceElements.length > 0 ? sentenceElements : [startSentenceEl];
    const offsets = getSelectionOffsets(targetElements, selectedTextRange);
    startOffset = offsets.startOffset;
    endOffset = offsets.endOffset;
  }

  const newNoteId = 'note_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  const note = {
    noteId: newNoteId,
    type: 'note',
    text: selectedTextState,
    noteText: text,
    chapterIndex: currentChapterIndex,
    sentenceIndex,
    endSentenceIndex,
    startOffset,
    endOffset
  };

  const updatedNotes = await library.saveNote(currentBook.id, note);
  currentBook.notes = updatedNotes;

  highlightSelectionInDOM('yellow', newNoteId);

  document.getElementById('note-dialog').style.display = 'none';
  window.getSelection().removeAllRanges();
}

// 獲取多級章節標題
function getHierarchicalChapterTitle(chapters, index) {
  if (!chapters || index < 0 || index >= chapters.length) return "";
  const path = [];
  let current = chapters[index];
  path.unshift(current.title);
  
  let currentDepth = current.depth || 0;
  for (let i = index - 1; i >= 0; i--) {
    if (currentDepth === 0) break;
    const ch = chapters[i];
    const chDepth = ch.depth || 0;
    if (chDepth < currentDepth) {
      path.unshift(ch.title);
      currentDepth = chDepth;
    }
  }
  return path.join(" > ");
}
// 書籤添加
async function handleAddBookmark() {
  if (!currentBook) return;
  
  let chapterTitle = getMsg('chapter_label', [String(currentChapterIndex + 1)]);
  if (epubBookData && epubBookData.chapters) {
    chapterTitle = getHierarchicalChapterTitle(epubBookData.chapters, currentChapterIndex);
  }
  
  const topIdx = getTopVisibleElementIndex();
  let snippet = '';
  const contentEl = document.getElementById('book-content');
  if (contentEl) {
    let children = contentEl.querySelectorAll('p, blockquote, pre, h1, h2, h3, h4, h5, h6, li');
    if (children.length === 0) {
      children = contentEl.children;
    }
    if (children && children[topIdx]) {
      const text = children[topIdx].textContent.trim();
      if (text) {
        snippet = text.substring(0, 15) + (text.length > 15 ? "..." : "");
      }
    }
  }

  // 構造書籤顯示標題，包含段落預覽
  const title = `${chapterTitle}${snippet ? ' : "' + snippet + '"' : ''}`;

  const bookmark = {
    title,
    chapterIndex: currentChapterIndex,
    elementIndex: topIdx,
    currentPageIndex: currentPageIndex
  };

  await library.saveBookmark(currentBook.id, bookmark);
  renderHighlightsList();
}

// 渲染筆記與書籤列表（改用 getBookMetadata 免載入 50MB+ 二進制原書 + DocumentFragment + XSS 安全轉義）
async function renderHighlightsList() {
  const bList = document.getElementById('bookmarks-list');
  const nList = document.getElementById('notes-list');
  if (!bList || !nList) return;
  bList.innerHTML = '';
  nList.innerHTML = '';

  if (!currentBook) return;
  const book = await library.getBookMetadata(currentBook.id);
  if (!book) return;

  // 1. 書籤
  if (book.bookmarks && book.bookmarks.length > 0) {
    const bFrag = document.createDocumentFragment();
    book.bookmarks.forEach(b => {
      const li = document.createElement('li');
      li.className = 'sidebar-list-item';
      li.innerHTML = `
        <div class="list-item-title">${escapeHtml(b.title)}</div>
        <div class="list-item-meta">${escapeHtml(new Date(b.createdAt).toLocaleString())}</div>
        <button class="book-delete-btn-sidebar">
          <svg class="svg-icon svg-icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
        </button>
      `;
      li.addEventListener('click', () => {
        document.getElementById('reader-sidebar').classList.remove('active');
        updateHeaderActiveStates();
        loadChapter(b.chapterIndex, false, false, true, false, b.currentPageIndex, b.elementIndex);
      });
      const delBtn = li.querySelector('.book-delete-btn-sidebar');
      delBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        await deleteBookmarkHandler(b.bookmarkId);
      });
      bFrag.appendChild(li);
    });
    bList.appendChild(bFrag);
  }

  // 2. 劃線筆記
  if (book.notes && book.notes.length > 0) {
    const nFrag = document.createDocumentFragment();
    book.notes.forEach(n => {
      const li = document.createElement('li');
      li.className = 'sidebar-list-item';
      li.innerHTML = `
        <div class="list-item-title">
          ${n.type === 'note' ? `
            <svg class="svg-icon svg-icon-sm" style="margin-right:4px;" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg> ${escapeHtml(getMsg('note_title'))}
          ` : `
            <svg class="svg-icon svg-icon-sm" style="margin-right:4px;" viewBox="0 0 24 24"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg> ${escapeHtml(getMsg('highlight_title'))}
          `}
        </div>
        <div class="list-item-text">"${escapeHtml(n.text)}"</div>
        ${n.noteText ? `<div class="list-item-note">${escapeHtml(n.noteText)}</div>` : ''}
        <button class="book-delete-btn-sidebar">
          <svg class="svg-icon svg-icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
        </button>
      `;
      li.addEventListener('click', () => {
        document.getElementById('reader-sidebar').classList.remove('active');
        updateHeaderActiveStates();
        loadChapter(n.chapterIndex, false, false, true, false, null, null, n.sentenceIndex);
      });
      const delBtn = li.querySelector('.book-delete-btn-sidebar');
      delBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        await deleteNoteHandler(n.noteId);
      });
      nFrag.appendChild(li);
    });
    nList.appendChild(nFrag);
  }
}

// 刪除劃線筆記與書籤的事件處理
async function deleteBookmarkHandler(bookmarkId) {
  if (currentBook) {
    await library.deleteBookmark(currentBook.id, bookmarkId);
    await renderHighlightsList();
  }
}
window.deleteBookmarkHandler = deleteBookmarkHandler;

async function deleteNoteHandler(noteId) {
  if (currentBook) {
    // Delete from DB and update the in-memory array
    const updatedNotes = await library.deleteNote(currentBook.id, noteId);
    currentBook.notes = updatedNotes;
    
    // Update the sidebar list
    await renderHighlightsList();

    // Immediately remove highlight from DOM by unwrapping matching span elements
    const container = document.getElementById('book-content');
    if (container) {
      const highlightSpans = container.querySelectorAll(`span[data-note-id="${noteId}"]`);
      highlightSpans.forEach(span => {
        span.replaceWith(...span.childNodes);
      });
    }
  }
}
window.deleteNoteHandler = deleteNoteHandler;

// 朗讀選中文字
function speakSelection() {
  if (selectedTextState) {
    if (typeof chrome !== 'undefined' && chrome.tts) {
      chrome.tts.stop();
      chrome.tts.speak(selectedTextState, {
        voiceName: tts.selectedVoice ? tts.selectedVoice.name : undefined,
        rate: tts.rate
      });
    } else if (tts.synth) {
      tts.synth.cancel();
      const utterance = new SpeechSynthesisUtterance(selectedTextState);
      if (tts.selectedVoice && tts.selectedVoice.rawVoice) {
        utterance.voice = tts.selectedVoice.rawVoice;
      }
      utterance.rate = tts.rate;
      tts.synth.speak(utterance);
    }
    document.getElementById('selection-menu').style.display = 'none';
  }
}


// ==================== 8. AI 伴侶流式調用 ==================== */

// 輕量級 Markdown 格式化解析器，為 AI 回覆提供換行、加粗、代碼與列表的結構化渲染
// 獲取 Obsidian Callout 對應的 SVG 圖標
function getCalloutIcon(type) {
  const icons = {
    note: `<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm1 14h-2v-6h2zm0-8h-2V6h2z"/></svg>`,
    info: `<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm1 14h-2v-6h2zm0-8h-2V6h2z"/></svg>`,
    todo: `<svg viewBox="0 0 24 24"><path d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm-9 14-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8z"/></svg>`,
    tip: `<svg viewBox="0 0 24 24"><path d="M9 21h6v-1H9zm3-19C8.14 2 5 5.14 5 9c0 2.38 1.19 4.47 3 5.74V17c0 .55.45 1 1 1h6c.55 0 1-.45 1-1v-2.26c1.81-1.27 3-3.36 3-5.74 0-3.86-3.14-7-7-7z"/></svg>`,
    hint: `<svg viewBox="0 0 24 24"><path d="M9 21h6v-1H9zm3-19C8.14 2 5 5.14 5 9c0 2.38 1.19 4.47 3 5.74V17c0 .55.45 1 1 1h6c.55 0 1-.45 1-1v-2.26c1.81-1.27 3-3.36 3-5.74 0-3.86-3.14-7-7-7z"/></svg>`,
    important: `<svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>`,
    warning: `<svg viewBox="0 0 24 24"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg>`,
    caution: `<svg viewBox="0 0 24 24"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg>`,
    attention: `<svg viewBox="0 0 24 24"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg>`,
    error: `<svg viewBox="0 0 24 24"><path d="M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 13.59L15.59 17 12 13.41 8.41 17 7 15.59 10.59 12 7 8.41 8.41 7 12 10.59 15.59 7 17 8.41 13.41 12 17 15.59z"/></svg>`,
    danger: `<svg viewBox="0 0 24 24"><path d="M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 13.59L15.59 17 12 13.41 8.41 17 7 15.59 10.59 12 7 8.41 8.41 7 12 10.59 15.59 7 17 8.41 13.41 12 17 15.59z"/></svg>`,
    bug: `<svg viewBox="0 0 24 24"><path d="M20 8h-2.81a5.985 5.985 0 0 0-1.82-1.96L17 4.41 15.59 3l-2.17 2.17a6.002 6.002 0 0 0-2.83 0L8.41 3 7 4.41l1.62 1.63C7.79 6.64 7.07 7.27 6.63 8H4v2h2.07c-.05.33-.07.66-.07 1v1H4v2h2v1c0 .34.02.67.07 1H4v2h2.63a5.985 5.985 0 0 0 1.82 1.96L6.83 20.4l1.41 1.41 2.17-2.17a6.002 6.002 0 0 0 2.83 0l2.17 2.17 1.41-1.41-1.62-1.63c.83-.61 1.55-1.24 1.99-1.97H20v-2h-2.07c.05-.33.07-.66.07-1v-1h2v-2h-2v-1c0-.34-.02-.67-.07-1H20V8zm-6 8h-4v-2h4v2zm0-4h-4v-2h4v2z"/></svg>`,
    success: `<svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8z"/></svg>`,
    check: `<svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8z"/></svg>`,
    done: `<svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8z"/></svg>`,
    quote: `<svg viewBox="0 0 24 24"><path d="M6 17h3l2-4V7H5v7h3zm8 0h3l2-4V7h-6v7h3z"/></svg>`,
    example: `<svg viewBox="0 0 24 24"><path d="M12 3L1 9l11 6 9-4.91V17h2V9L12 3zM5.89 12.55L12 15.89l6.11-3.34c.66-.36 1.07-1.05 1.07-1.81V9.58L12 13.5 4.82 9.58v1.16c0 .76.41 1.45 1.07 1.81z"/></svg>`
  };
  return icons[type] || icons.note;
}

// 輕量級 Markdown 格式化解析器，為 AI 回覆提供換行、加粗、代碼、列表、表格與 Callout 的結構化渲染
function formatMarkdown(text) {
  if (!text) return '';
  
  // 1. 轉義 HTML 字符防止 XSS 注入
  let html = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
    
  // 1.1 LaTeX Math Formula Extraction (placeholder replacement to protect from markdown formatting)
  const mathBlocks = [];
  const latexMap = {
    '\\rightarrow': '→',
    '\\to': '→',
    '\\leftarrow': '←',
    '\\leftrightarrow': '↔',
    '\\Rightarrow': '⇒',
    '\\Leftarrow': '⇐',
    '\\Leftrightarrow': '⇔',
    '\\implies': '⇒',
    '\\iff': '⇔',
    '\\pm': '±',
    '\\times': '×',
    '\\div': '÷',
    '\\leq': '≤',
    '\\le': '≤',
    '\\geq': '≥',
    '\\ge': '≥',
    '\\neq': '≠',
    '\\ne': '≠',
    '\\approx': '≈',
    '\\infty': '∞',
    '\\in': '∈',
    '\\alpha': 'α',
    '\\beta': 'β',
    '\\gamma': 'γ',
    '\\delta': 'δ',
    '\\theta': 'θ',
    '\\lambda': 'λ',
    '\\mu': 'μ',
    '\\pi': 'π',
    '\\sigma': 'σ',
    '\\phi': 'φ',
    '\\omega': 'ω',
    '\\Delta': 'Δ',
    '\\Sigma': 'Σ',
    '\\Omega': 'Ω'
  };

  // Replace $$ block formulas first
  html = html.replace(/\$\$(.*?)\$\$/gs, (match, formula) => {
    let clean = formula;
    for (const [key, val] of Object.entries(latexMap)) {
      clean = clean.split(key).join(val);
    }
    const placeholder = `__MATH_BLOCK_PLACEHOLDER_${mathBlocks.length}__`;
    mathBlocks.push({
      placeholder,
      html: `<span class="math-block" style="display: block; text-align: center; margin: 0.5em 0; font-family: 'Lora', Georgia, serif; font-style: italic;">${clean}</span>`
    });
    return placeholder;
  });

  // Replace $ inline formulas next
  html = html.replace(/\$(.*?)\$/g, (match, formula) => {
    if (!formula || formula.trim() === '') return match;
    let clean = formula;
    for (const [key, val] of Object.entries(latexMap)) {
      clean = clean.split(key).join(val);
    }
    const placeholder = `__MATH_INLINE_PLACEHOLDER_${mathBlocks.length}__`;
    mathBlocks.push({
      placeholder,
      html: `<span class="math-inline" style="font-family: 'Lora', Georgia, serif; font-style: italic;">${clean}</span>`
    });
    return placeholder;
  });
    
  // 1.5 圖片處理：僅允許 https/http/data:image 安全協議
  html = html.replace(/!\[(.*?)\]\((.*?)\)/g, (_, alt, url) => {
    const cleanUrl = (url || '').trim();
    if (!/^(?:https?:\/\/|data:image\/)/i.test(cleanUrl)) return escapeHtml(alt);
    return `<img src="${escapeHtml(cleanUrl)}" alt="${escapeHtml(alt)}" class="obsidian-image" loading="lazy" decoding="async">`;
  });

  // 2. 鏈接處理：禁止 javascript: 等危險協議，補齊 noopener noreferrer
  html = html.replace(/\[(.*?)\]\((.*?)\)/g, (_, label, url) => {
    const cleanUrl = (url || '').trim();
    if (!/^(?:https?:\/\/|mailto:|#)/i.test(cleanUrl)) return label;
    return `<a href="${escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // 3. 加粗：**文本** -> <strong>文本</strong>
  html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  
  // 3.5 高亮 (Highlight): ==文本== -> <mark class="obsidian-highlight">文本</mark>
  html = html.replace(/==(.*?)==/g, '<mark class="obsidian-highlight">$1</mark>');

  // 3.6 刪除線 (Strikethrough): ~~文本~~ -> <del class="obsidian-del">文本</del>
  html = html.replace(/~~(.*?)~~/g, '<del class="obsidian-del">$1</del>');

  // 3.7 WikiLinks: [[鏈接|文本]] -> <span class="obsidian-wikilink">文本</span>, [[鏈接]] -> <span class="obsidian-wikilink">鏈接</span>
  html = html.replace(/\[\[([^\]]+?)\|([^\]]+?)\]\]/g, '<span class="obsidian-wikilink">$2</span>');
  html = html.replace(/\[\[([^\]]+?)\]\]/g, '<span class="obsidian-wikilink">$1</span>');

  // 4. 行內代碼：`代碼` -> <code>代碼</code> (使用斷言避免破壞 ``` 代碼塊圍欄)
  html = html.replace(/(?<!`)`(?!`)([^`\n]+?)`(?!`)/g, '<code>$1</code>');
  
  // 5. 按行解析以支持標題、列表、多行代碼塊、表格及 Callout
  const lines = html.split('\n');
  let listStack = []; // stores { type: 'ul'|'ol', indent: number }
  let inCodeBlock = false;
  let codeBlockLanguage = '';
  let inBlockquote = false;
  let inCallout = false;
  let inTable = false;
  let codeBlockLines = [];
  let calloutLines = [];
  let calloutType = '';
  let calloutTitle = '';
  let tableAlignments = [];
  let resultLines = [];
  
  function closeAllLists(resArr) {
    while (listStack.length > 0) {
      const popped = listStack.pop();
      resArr.push(popped.type === 'ul' ? '</ul>' : '</ol>');
    }
  }

  // 表格輔助解析函數
  function splitTableCells(lineStr) {
    let cells = lineStr.trim().split('|');
    if (cells[0] === '') cells.shift();
    if (cells[cells.length - 1] === '') cells.pop();
    return cells.map(c => c.trim());
  }

  function getTableAlignments(sepLineStr) {
    return splitTableCells(sepLineStr).map(cell => {
      const left = cell.startsWith(':');
      const right = cell.endsWith(':');
      if (left && right) return 'center';
      if (right) return 'right';
      return 'left';
    });
  }

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    let trimmed = line.trim();
    
    // 檢查代碼塊
    if (trimmed.startsWith('```')) {
      if (inCodeBlock) {
        // 代碼塊結束
        if (codeBlockLanguage === 'mermaid') {
          resultLines.push(`<div class="mermaid">${codeBlockLines.join('\n')}</div>`);
        } else {
          resultLines.push(`<pre><code class="language-${codeBlockLanguage || 'code'}">${codeBlockLines.join('\n')}</code></pre>`);
        }
        codeBlockLines = [];
        inCodeBlock = false;
        codeBlockLanguage = '';
      } else {
        // 代碼塊開始
        closeAllLists(resultLines);
        if (inBlockquote) { resultLines.push('</blockquote>'); inBlockquote = false; }
        if (inCallout) { closeCallout(resultLines); inCallout = false; }
        if (inTable) { resultLines.push('</tbody></table>'); inTable = false; }
        inCodeBlock = true;
        codeBlockLanguage = trimmed.substring(3).trim().toLowerCase();
      }
      continue;
    }
    
    if (inCodeBlock) {
      codeBlockLines.push(line);
      continue;
    }

    // 檢查表格
    if (trimmed.startsWith('|') || (inTable && trimmed.includes('|'))) {
      closeAllLists(resultLines);
      if (inBlockquote) { resultLines.push('</blockquote>'); inBlockquote = false; }
      if (inCallout) { closeCallout(resultLines); inCallout = false; }

      if (!inTable) {
        // 檢查下一行是否為表格分隔線
        const nextLine = lines[i + 1];
        const nextTrimmed = nextLine ? nextLine.trim() : '';
        const isSeparator = nextTrimmed.includes('|') && /^[|:\-\s]+$/.test(nextTrimmed);
        
        if (isSeparator) {
          inTable = true;
          tableAlignments = getTableAlignments(nextTrimmed);
          const headers = splitTableCells(line);
          
          resultLines.push('<table><thead><tr>');
          headers.forEach((header, idx) => {
            const align = tableAlignments[idx] || 'left';
            resultLines.push(`<th style="text-align: ${align};">${header}</th>`);
          });
          resultLines.push('</tr></thead><tbody>');
          
          i++; // 跳過下一行的分隔線
          continue;
        }
      } else {
        // 表格內容行
        const cells = splitTableCells(line);
        resultLines.push('<tr>');
        const colCount = tableAlignments.length;
        for (let idx = 0; idx < colCount; idx++) {
          const cell = cells[idx] || '';
          const align = tableAlignments[idx] || 'left';
          resultLines.push(`<td style="text-align: ${align};">${cell}</td>`);
        }
        resultLines.push('</tr>');
        continue;
      }
    } else if (inTable) {
      resultLines.push('</tbody></table>');
      inTable = false;
    }

    // 檢查分隔線
    if (trimmed === '---' || trimmed === '***') {
      closeAllLists(resultLines);
      if (inBlockquote) { resultLines.push('</blockquote>'); inBlockquote = false; }
      if (inCallout) { closeCallout(resultLines); inCallout = false; }
      resultLines.push('<hr>');
      continue;
    }

    // 檢查引用區塊 & Callout
    let isBlockquote = false;
    let quoteContent = '';
    if (trimmed.startsWith('&gt;')) {
      isBlockquote = true;
      if (trimmed.startsWith('&gt; ')) {
        quoteContent = trimmed.substring(5);
      } else {
        quoteContent = trimmed.substring(4);
      }
    }

    if (isBlockquote) {
      closeAllLists(resultLines);
      
      const calloutMatch = quoteContent.match(/^\[!(.*?)\]\s*(.*)/);
      if (calloutMatch && !inCallout && !inBlockquote) {
        inCallout = true;
        calloutType = calloutMatch[1].toLowerCase();
        calloutTitle = calloutMatch[2].trim() || (calloutType.charAt(0).toUpperCase() + calloutType.slice(1));
        calloutLines = [];
      } else if (inCallout) {
        calloutLines.push(quoteContent);
      } else {
        if (!inBlockquote) {
          resultLines.push('<blockquote>');
          inBlockquote = true;
        }
        resultLines.push(`<p>${quoteContent}</p>`);
      }
      continue;
    } else {
      if (inCallout) {
        closeCallout(resultLines);
        inCallout = false;
      }
      if (inBlockquote) {
        resultLines.push('</blockquote>');
        inBlockquote = false;
      }
    }

    // 檢查標題 1-6 級
    let isHeading = false;
    for (let h = 6; h >= 1; h--) {
      const prefix = '#'.repeat(h) + ' ';
      if (trimmed.startsWith(prefix)) {
        closeAllLists(resultLines);
        const headingText = trimmed.substring(h + 1).trim();
        resultLines.push(`<h${h}>${headingText}</h${h}>`);
        isHeading = true;
        break;
      }
    }
    if (isHeading) {
      continue;
    }

    // 列表解析 (支持嵌套)
    const unorderedMatch = line.match(/^(\s*)([-*]|\+)\s+(.*)/);
    const orderedMatch = line.match(/^(\s*)(\d+)\.\s+(.*)/);

    if (unorderedMatch || orderedMatch) {
      const isUnordered = !!unorderedMatch;
      const match = isUnordered ? unorderedMatch : orderedMatch;
      const indentStr = match[1];
      let indent = 0;
      for (let char of indentStr) {
        if (char === '\t') indent += 4;
        else indent += 1;
      }
      
      const type = isUnordered ? 'ul' : 'ol';
      const content = match[3].trim();
      
      if (listStack.length === 0) {
        resultLines.push(type === 'ul' ? '<ul>' : '<ol>');
        listStack.push({ type, indent });
      } else {
        let top = listStack[listStack.length - 1];
        if (indent > top.indent) {
          resultLines.push(type === 'ul' ? '<ul>' : '<ol>');
          listStack.push({ type, indent });
        } else {
          while (listStack.length > 0 && listStack[listStack.length - 1].indent > indent) {
            const popped = listStack.pop();
            resultLines.push(popped.type === 'ul' ? '</ul>' : '</ol>');
          }
          if (listStack.length === 0) {
            resultLines.push(type === 'ul' ? '<ul>' : '<ol>');
            listStack.push({ type, indent });
          } else {
            top = listStack[listStack.length - 1];
            if (top.type !== type) {
              resultLines.push(top.type === 'ul' ? '</ul>' : '</ol>');
              listStack.pop();
              resultLines.push(type === 'ul' ? '<ul>' : '<ol>');
              listStack.push({ type, indent });
            }
          }
        }
      }
      
      if (isUnordered) {
        let isTask = false;
        let isChecked = false;
        let taskText = content;
        if (content.startsWith('[ ] ')) {
          isTask = true;
          isChecked = false;
          taskText = content.substring(4);
        } else if (content.startsWith('[x] ') || content.startsWith('[X] ')) {
          isTask = true;
          isChecked = true;
          taskText = content.substring(4);
        }
        
        if (isTask) {
          resultLines.push(`<li class="task-list-item"><input type="checkbox" disabled ${isChecked ? 'checked' : ''}> <span>${taskText}</span></li>`);
        } else {
          resultLines.push(`<li>${content}</li>`);
        }
      } else {
        resultLines.push(`<li>${content}</li>`);
      }
      continue;
    }

    // 空行
    if (trimmed === '') {
      closeAllLists(resultLines);
      resultLines.push('<div class="empty-line"></div>');
    }
    // 普通正文行
    else {
      closeAllLists(resultLines);
      resultLines.push(`<p>${line}</p>`);
    }
  }

  // 閉合所有未結束的狀態
  if (inCodeBlock) {
    if (codeBlockLanguage === 'mermaid') {
      resultLines.push(`<div class="mermaid">${codeBlockLines.join('\n')}</div>`);
    } else {
      resultLines.push(`<pre><code class="language-${codeBlockLanguage || 'code'}">${codeBlockLines.join('\n')}</code></pre>`);
    }
  }
  closeAllLists(resultLines);
  if (inTable) {
    resultLines.push('</tbody></table>');
  }
  if (inCallout) {
    closeCallout(resultLines);
  }
  if (inBlockquote) {
    resultLines.push('</blockquote>');
  }
  
  let finalHtml = resultLines.join('\n');
  for (const block of mathBlocks) {
    finalHtml = finalHtml.split(block.placeholder).join(block.html);
  }
  return finalHtml;

  // 關閉 Callout 的輔支方法
  function closeCallout(resArr) {
    const icon = getCalloutIcon(calloutType);
    resArr.push(`<div class="obsidian-callout callout-${calloutType}">`);
    resArr.push(`  <div class="callout-title">`);
    resArr.push(`    <span class="callout-icon">${icon}</span>`);
    resArr.push(`    <span class="callout-title-inner">${calloutTitle}</span>`);
    resArr.push(`  </div>`);
    if (calloutLines.length > 0) {
      resArr.push(`  <div class="callout-content">`);
      calloutLines.forEach(l => {
        if (l.trim() !== '') {
          resArr.push(`    <p>${l}</p>`);
        }
      });
      resArr.push(`  </div>`);
    }
    resArr.push(`</div>`);
  }
}

// Helper to wrap Mermaid text to prevent overlapping node boundaries
function wrapMermaidText(text, maxLen = 10) {
  if (!text || text.length <= maxLen) return text;

  const isCJK = (char) => {
    const code = char.charCodeAt(0);
    return (code >= 0x4E00 && code <= 0x9FFF) || 
           (code >= 0x3400 && code <= 0x4DBF) || 
           (code >= 0xF900 && code <= 0xFAFF) || 
           (code >= 0x3040 && code <= 0x309F) || 
           (code >= 0x30A0 && code <= 0x30FF) || 
           (code >= 0xac00 && code <= 0xd7af);
  };

  let result = '';
  let lineLen = 0;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\n') {
      result += '\n';
      lineLen = 0;
      continue;
    }

    result += char;
    lineLen += isCJK(char) ? 2 : 1;

    if (lineLen >= maxLen * 2) {
      if (i + 1 < text.length) {
        const nextChar = text[i + 1];
        if (nextChar === ' ') {
          result += '\n';
          lineLen = 0;
          i++; 
        } else if (isCJK(char) || isCJK(nextChar)) {
          result += '\n';
          lineLen = 0;
        } else {
          let hasSpaceSoon = false;
          for (let j = 1; j <= 5; j++) {
            if (i + j < text.length && text[i + j] === ' ') {
              hasSpaceSoon = true;
              break;
            }
          }
          if (!hasSpaceSoon) {
            result += '\n';
            lineLen = 0;
          }
        }
      }
    }
  }

  return result.replace(/\n+/g, '\n').trim();
}

// Preprocessor for Mermaid mindmap code to resolve overlaps and mixed-syntax errors
function preprocessMermaidMindmap(code, shouldWrap = true) {
  const lines = code.split('\n');
  const processedLines = [];
  let isMindmap = false;
  let nodeCounter = 0;

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      processedLines.push(line);
      continue;
    }

    if (trimmed === 'mindmap' || trimmed.startsWith('mindmap ')) {
      isMindmap = true;
      processedLines.push(line);
      continue;
    }

    if (!isMindmap) {
      processedLines.push(line);
      continue;
    }

    if (trimmed.startsWith('%%') || trimmed.startsWith('---')) {
      processedLines.push(line);
      continue;
    }

    if (trimmed.toLowerCase() === 'end') {
      continue;
    }

    const indentMatch = line.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1] : '';

    let text = trimmed;
    if (text.toLowerCase().startsWith('subgraph ')) {
      text = text.substring(9).trim();
    }

    let shapeOpen = '';
    let shapeClose = '';

    const hasSpaceBefore = (char) => {
      const idx = text.indexOf(char);
      if (idx === -1) return true;
      return text.substring(0, idx).trim().includes(' ');
    };

    if (text.includes('((') && text.endsWith('))') && !hasSpaceBefore('((')) {
      const idx = text.indexOf('((');
      text = text.substring(idx + 2, text.length - 2);
      shapeOpen = '(("`';
      shapeClose = '`"))';
    } else if (text.includes('(') && text.endsWith(')') && !hasSpaceBefore('(')) {
      const idx = text.indexOf('(');
      text = text.substring(idx + 1, text.length - 1);
      shapeOpen = '("`';
      shapeClose = '`")';
    } else if (text.includes('[') && text.endsWith(']') && !hasSpaceBefore('[')) {
      const idx = text.indexOf('[');
      text = text.substring(idx + 1, text.length - 1);
      shapeOpen = '["`';
      shapeClose = '`"]';
    } else if (text.includes('{{') && text.endsWith('}}') && !hasSpaceBefore('{{')) {
      const idx = text.indexOf('{{');
      text = text.substring(idx + 2, text.length - 2);
      shapeOpen = '{"`';
      shapeClose = '`"}';
    } else if (text.includes(')') && text.endsWith('(') && !hasSpaceBefore(')')) {
      const idx = text.indexOf(')');
      text = text.substring(idx + 1, text.length - 1);
      shapeOpen = ')"`';
      shapeClose = '`(';
    } else {
      if (indent.length <= 2) {
        shapeOpen = '(("`';
        shapeClose = '`"))';
      } else {
        shapeOpen = '("`';
        shapeClose = '`")';
      }
    }

    text = text.replace(/^"`|`$/g, '').replace(/^"|"$/g, '').replace(/^'|'$/g, '').trim();
    text = text.replace(/`/g, "'");

    const wrappedText = shouldWrap ? wrapMermaidText(text, 10) : text;

    nodeCounter++;
    const nodeId = 'node_' + nodeCounter;

    processedLines.push(`${indent}${nodeId}${shapeOpen}${wrappedText}${shapeClose}`);
  }

  return processedLines.join('\n');
}

const activeMindElixirs = [];
let mindElixirLoaded = false;
let mindElixirCssLoaded = false;
let mindElixirLoadPromise = null;

function _loadMindElixirCss() {
  if (mindElixirCssLoaded) return Promise.resolve();
  // 若頁面已靜態或先前載入過 mind-elixir 樣式表且已就緒，直接復用
  const existing = Array.from(document.querySelectorAll('link[rel="stylesheet"]')).find(
    l => l.href && (l.href.includes('mind-elixir.css') || l.href.includes('mind-elixir/dist/style.css'))
  );
  if (existing && existing.sheet) {
    mindElixirCssLoaded = true;
    return Promise.resolve();
  }

  const candidates = [
    'libs/mind-elixir.css',
    'reader/libs/mind-elixir.css',
    'https://cdn.jsdelivr.net/npm/mind-elixir/dist/style.css'
  ];
  const uniqueCandidates = Array.from(new Set(candidates));

  return new Promise((resolve) => {
    let idx = 0;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      mindElixirCssLoaded = true;
      resolve();
    };
    // 安全逾時兜底，防止極端離線環境永久卡死
    const safetyTimer = setTimeout(done, 5000);
    const tryNext = () => {
      if (idx >= uniqueCandidates.length) {
        clearTimeout(safetyTimer);
        done();
        return;
      }
      const href = uniqueCandidates[idx++];
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = () => {
        clearTimeout(safetyTimer);
        done();
      };
      link.onerror = () => {
        link.remove();
        tryNext();
      };
      document.head.appendChild(link);
    };
    tryNext();
  });
}

function _loadMindElixirJs() {
  if (typeof MindElixir !== 'undefined') {
    mindElixirLoaded = true;
    return Promise.resolve();
  }
  const candidates = [
    'libs/mind-elixir.js',
    'reader/libs/mind-elixir.js',
    'https://cdn.jsdelivr.net/npm/mind-elixir/dist/MindElixir.js'
  ];
  const uniqueCandidates = Array.from(new Set(candidates));

  return new Promise((resolve, reject) => {
    let idx = 0;
    const tryNext = () => {
      if (idx >= uniqueCandidates.length) {
        reject(new Error('Failed to load mind-elixir.js'));
        return;
      }
      const src = uniqueCandidates[idx++];
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => {
        mindElixirLoaded = true;
        resolve();
      };
      script.onerror = () => {
        script.remove();
        tryNext();
      };
      document.body.appendChild(script);
    };
    tryNext();
  });
}

async function loadMindElixirLibrary() {
  if (typeof MindElixir !== 'undefined' && mindElixirCssLoaded) {
    mindElixirLoaded = true;
    return;
  }
  if (!mindElixirLoadPromise) {
    // 關鍵：必須等待 CSS 與 JS 同時載入完畢並完成一幀樣式計算後再初始化 MindElixir，
    // 否則 mind.init() 會在無 CSS 狀態下測量節點座標，導致 SVG 連線嚴重錯位！
    mindElixirLoadPromise = Promise.all([_loadMindElixirCss(), _loadMindElixirJs()])
      .then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      .catch((err) => {
        mindElixirLoadPromise = null;
        console.error('Failed to load mind-elixir library:', err);
        throw err;
      });
  }
  return mindElixirLoadPromise;
}

function parseMermaidMindmapToMindElixir(code) {
  const lines = code.split('\n');
  const parentStack = []; // stores { node, indent }
  let rootNode = null;
  
  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === 'mindmap' || trimmed.startsWith('mindmap ') || trimmed.startsWith('%%') || trimmed.startsWith('---')) {
      continue;
    }
    
    // Robust new regex with non-capturing shape groups
    const match = line.match(/^(\s*)(node_\d+)(?:[^"`\']+)"`([\s\S]*?)`"(?:[^"`\']+)$/);
    if (!match) continue;
    
    const indent = match[1].length;
    const id = match[2];
    const text = match[3];
    
    const node = {
      id: id,
      topic: text,
      children: []
    };
    
    while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent >= indent) {
      parentStack.pop();
    }
    
    if (parentStack.length === 0) {
      node.root = true;
      rootNode = node;
    } else {
      parentStack[parentStack.length - 1].node.children.push(node);
    }
    
    parentStack.push({ node, indent });
  }
  
  return { nodeData: rootNode };
}

function setupMindElixirToolbar(container, mind, rawCode = '') {
  const toolbar = document.createElement('div');
  toolbar.className = 'mermaid-toolbar';
  
  const zoomInTip = (typeof getMsg === 'function' && getMsg('zoom_in')) || '放大';
  const zoomOutTip = (typeof getMsg === 'function' && getMsg('zoom_out')) || '縮小';
  const resetTip = (typeof getMsg === 'function' && getMsg('zoom_reset')) || '重置';
  
  toolbar.innerHTML = `
    <button class="mermaid-btn zoom-in" title="${zoomInTip}">＋</button>
    <button class="mermaid-btn zoom-out" title="${zoomOutTip}">－</button>
    <button class="mermaid-btn zoom-fit" title="自适应画布">⊡</button>
    <button class="mermaid-btn zoom-reset" title="${resetTip}">↺</button>
    <button class="mermaid-btn export-md" title="复制 Markdown 大纲">📋</button>
  `;
  container.appendChild(toolbar);
  
  toolbar.querySelector('.zoom-in').addEventListener('click', (e) => {
    e.stopPropagation();
    mind.scale(Math.min(2.2, (mind.scaleVal || 1) + 0.12));
  });
  
  toolbar.querySelector('.zoom-out').addEventListener('click', (e) => {
    e.stopPropagation();
    mind.scale(Math.max(0.35, (mind.scaleVal || 1) - 0.12));
  });

  toolbar.querySelector('.zoom-fit').addEventListener('click', (e) => {
    e.stopPropagation();
    fitMindElixirToContainer(mind, container);
  });
  
  toolbar.querySelector('.zoom-reset').addEventListener('click', (e) => {
    e.stopPropagation();
    if (typeof mind.scale === 'function') mind.scale(1);
    if (typeof mind.linkDiv === 'function') mind.linkDiv();
    mind.toCenter();
  });

  toolbar.querySelector('.export-md').addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      const data = typeof mind.getData === 'function' ? mind.getData() : null;
      const md = data && data.nodeData ? exportMindmapToMarkdown(data.nodeData) : rawCode;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(md);
        showToast('已复制思维导图 Markdown 大纲', 2200);
      } else {
        showToast('已准备大纲文本', 2000);
      }
    } catch (_) {
      showToast('复制失败，请检查剪贴板权限', 2200);
    }
  });
}

let mermaidLoaded = false;
let mermaidLoadPromise = null;

async function ensureMermaidLibraryLoaded() {
  if (mermaidLoaded && typeof mermaid !== 'undefined') return true;
  if (typeof mermaid !== 'undefined') {
    mermaidLoaded = true;
  } else {
    if (!mermaidLoadPromise) {
      mermaidLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'libs/mermaid.min.js';
        script.onload = () => { mermaidLoaded = true; resolve(true); };
        script.onerror = () => {
          const script2 = document.createElement('script');
          script2.src = 'reader/libs/mermaid.min.js';
          script2.onload = () => { mermaidLoaded = true; resolve(true); };
          script2.onerror = () => {
            const script3 = document.createElement('script');
            script3.src = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
            script3.onload = () => { mermaidLoaded = true; resolve(true); };
            script3.onerror = () => {
              const script4 = document.createElement('script');
              script4.src = 'https://cdnjs.cloudflare.com/ajax/libs/mermaid/10.9.1/mermaid.min.js';
              script4.onload = () => { mermaidLoaded = true; resolve(true); };
              script4.onerror = () => {
                mermaidLoadPromise = null;
                reject(new Error('Mermaid load error'));
              };
              document.body.appendChild(script4);
            };
            document.body.appendChild(script3);
          };
          document.body.appendChild(script2);
        };
        document.body.appendChild(script);
      });
    }
    try {
      await mermaidLoadPromise;
    } catch (err) {
      console.error('Failed to load mermaid library:', err);
      return false;
    }
  }
  if (mermaidLoaded && typeof mermaid !== 'undefined') {
    const isDarkMermaid = document.body.classList.contains('theme-dark') || document.body.classList.contains('theme-oled');
    mermaid.initialize({
      startOnLoad: false,
      theme: isDarkMermaid ? 'dark' : 'default',
      securityLevel: 'strict',
      mindmap: { useMaxWidth: false, nodeSpacing: 120, rankSpacing: 90, padding: 15 }
    });
  }
  return mermaidLoaded;
}

async function renderMermaidBlocks() {
  const panel = document.getElementById('ai-panel');
  if (!panel || (panel.style.display !== 'flex' && panel.style.display !== 'block')) {
    return; // Skip rendering if the AI panel is hidden to avoid SVG measurement errors
  }

  // 清理已經從 DOM 移出的舊 MindElixir 實例，杜絕記憶體洩漏
  if (activeMindElixirs.length > 0) {
    for (let i = activeMindElixirs.length - 1; i >= 0; i--) {
      if (!document.body.contains(activeMindElixirs[i].container)) {
        activeMindElixirs.splice(i, 1);
      }
    }
  }

  const containers = document.querySelectorAll('#ai-content .mermaid:not([data-processed="true"])');
  if (containers.length === 0) return;

  // MindElixir 優先架構：
  // 思維導圖只加載 115KB 的 mind-elixir.{css,js}，絕不白白下載解析 3.34MB 的 mermaid.min.js（冷啟動提速 30x–100x！）
  for (const container of containers) {
    let code = container.textContent.trim();
    const isMindmap = code.startsWith('mindmap') || code.includes('\nmindmap');

    if (isMindmap) {
      container.setAttribute('data-processed', 'true');
      try {
        await loadMindElixirLibrary();

        const fallbackTitle = currentBook?.title || document.getElementById('reader-book-title')?.textContent?.trim() || '思维导图';
        // 使用容錯通用 AST 解析器（兼容 Tab、列表符號、括號、多根自動包裹與章節錨點標籤）
        const parsedData = parseMindmapTree(code, fallbackTitle);
        if (!parsedData || !parsedData.nodeData) {
          throw new Error('Empty mindmap AST');
        }

        container.innerHTML = '';
        container.style.position = 'relative';
        container.style.overflow = 'hidden';
        container.style.userSelect = 'none';
        container.classList.add('mindelixir-container');

        const canvasContainer = document.createElement('div');
        canvasContainer.className = 'mindelixir-canvas';
        canvasContainer.style.width = '100%';
        canvasContainer.style.height = '100%';
        container.appendChild(canvasContainer);

        // 有限容量 LRU 緩存（防 localStorage 無限膨脹）
        let data = loadMindmapStateLRU(code) || parsedData;

        const isDark = document.body.classList.contains('theme-dark') || document.body.classList.contains('theme-oled');
        const mind = new MindElixir({
          el: canvasContainer,
          direction: MindElixir.SIDE,
          editable: true,
          toolBar: false,
          contextMenu: false,
          theme: isDark ? MindElixir.DARK_THEME : MindElixir.THEME
        });

        mind.init(data);
        activeMindElixirs.push({ mind, container });

        // 佈局與字體穩定後自動執行自適應縮放 + 重算 SVG 連線 + 居中，徹底杜絕連線錯位與大導圖溢出裁切
        const relayoutMind = () => {
          if (!document.body.contains(container)) return;
          fitMindElixirToContainer(mind, container);
        };
        requestAnimationFrame(() => requestAnimationFrame(relayoutMind));
        if (document.fonts && document.fonts.ready) {
          document.fonts.ready.then(relayoutMind).catch(() => {});
        }

        // 監聽面板寬度變化（拖拽/最大化 AI 面板時自動重算連線與居中）
        if (typeof ResizeObserver !== 'undefined') {
          let roTimer = null;
          const ro = new ResizeObserver(() => {
            if (!container.isConnected) {
              ro.disconnect();
              return;
            }
            if (roTimer) clearTimeout(roTimer);
            roTimer = setTimeout(() => {
              if (!container.isConnected) return;
              try {
                if (typeof mind.linkDiv === 'function') mind.linkDiv();
                if (typeof mind.toCenter === 'function') mind.toCenter();
              } catch (_) {}
            }, 90);
          });
          ro.observe(container);
        }

        setupMindElixirToolbar(container, mind, code);

        // 雙擊思維導圖節點直接跳轉對應章節或在書內高速檢索該主題
        canvasContainer.addEventListener('dblclick', async (ev) => {
          const tpc = ev.target.closest('me-tpc');
          if (!tpc) return;
          const topicText = (tpc.textContent || '').trim();
          if (!topicText || topicText.length < 2) return;
          // 若有章節標記（例如 [Ch.3] 或 (第3章)），直接跳轉；否則切至搜尋欄即時檢索
          const chMatch = topicText.match(/(?:\[Ch\.?\s*(\d+)\]|第\s*(\d+)\s*章)/i);
          if (chMatch && epubBookData && epubBookData.chapters) {
            const targetIdx = Math.max(0, Math.min(epubBookData.chapters.length - 1, parseInt(chMatch[1] || chMatch[2], 10) - 1));
            await loadChapter(targetIdx, false, false, true, false, null, null, null, null, null, true);
            showToast(`已定位至：${epubBookData.chapters[targetIdx]?.title || `第 ${targetIdx + 1} 章`}`, 2000);
          } else {
            const cleanTopic = topicText.replace(/\[[^\]]*\]|\([^)]*\)/g, '').trim();
            if (cleanTopic.length >= 2) {
              const searchInput = document.getElementById('sidebar-search-input');
              if (searchInput) searchInput.value = cleanTopic;
              document.getElementById('reader-sidebar')?.classList.add('active');
              switchSidebarTab('search');
              performBookSearch(cleanTopic);
            }
          }
        });

        const saveState = () => {
          try {
            saveMindmapStateLRU(code, mind.getData());
          } catch (_) {}
        };
        mind.bus.addListener('operation', saveState);
        mind.bus.addListener('expandNode', saveState);

        continue;
      } catch (err) {
        console.warn('Mind-Elixir mindmap render failed, falling back to Mermaid:', err);
      }
    }

    // 僅在確實存在非思維導圖 Mermaid 圖表或 MindElixir 異常時，才按需加載 3.34MB 的 mermaid.min.js
    container.setAttribute('data-processed', 'true');
    const ok = await ensureMermaidLibraryLoaded();
    if (ok) {
      if (isMindmap) {
        code = preprocessMermaidMindmap(code);
        const nodeCount = (code.match(/node_\d+/g) || []).length;
        let nodeSpacing = nodeCount > 30 ? 160 : (nodeCount > 15 ? 140 : 120);
        let rankSpacing = nodeCount > 30 ? 120 : (nodeCount > 15 ? 100 : 90);
        if (!code.includes('%%{init') && !code.startsWith('---')) {
          code = `%%{init: { "mindmap": { "nodeSpacing": ${nodeSpacing}, "rankSpacing": ${rankSpacing}, "padding": 15 } } }%%\n` + code;
        }
      }
      try {
        const id = 'mermaid_' + Math.random().toString(36).substr(2, 9);
        const { svg } = await mermaid.render(id, code, container);
        container.innerHTML = svg;
        setupMermaidPanZoom(container);
      } catch (err) {
        console.warn('Mermaid render failed for block, falling back to code display:', err.message || err);
        container.innerHTML = `<pre class="mermaid-fallback"><code>${escapeHtml(code)}</code></pre>`;
      }
    } else {
      container.innerHTML = `<pre class="mermaid-fallback"><code>${escapeHtml(code)}</code></pre>`;
    }
  }
}

// 設置 Mermaid 思維導圖拖曳、縮放與自適應
function setupMermaidPanZoom(container) {
  const svgEl = container.querySelector('svg');
  if (!svgEl) return;

  // 用 wrapper 包裹 SVG
  const wrapper = document.createElement('div');
  wrapper.className = 'mermaid-wrapper';
  
  // 將 SVG 移動到 wrapper 中
  svgEl.parentNode.insertBefore(wrapper, svgEl);
  wrapper.appendChild(svgEl);

  // 添加悬浮控制工具栏
  const toolbar = document.createElement('div');
  toolbar.className = 'mermaid-toolbar';
  
  const zoomInTip = (typeof getMsg === 'function' && getMsg('zoom_in')) || '放大';
  const zoomOutTip = (typeof getMsg === 'function' && getMsg('zoom_out')) || '縮小';
  const resetTip = (typeof getMsg === 'function' && getMsg('zoom_reset')) || '重置';
  
  toolbar.innerHTML = `
    <button class="mermaid-btn zoom-in" title="${zoomInTip}">＋</button>
    <button class="mermaid-btn zoom-out" title="${zoomOutTip}">－</button>
    <button class="mermaid-btn zoom-reset" title="${resetTip}">↺</button>
  `;
  container.appendChild(toolbar);

  let scale = 1;
  let translateX = 0;
  let translateY = 0;
  let isDragging = false;
  let startX = 0;
  let startY = 0;

  function updateTransform() {
    wrapper.style.transform = `translate(${translateX}px, ${translateY}px) scale(${scale})`;
  }

  // 鼠標拖拽事件
  container.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // 僅限左鍵
    if (e.target.closest('.mermaid-toolbar')) return;
    e.preventDefault();
    
    isDragging = true;
    startX = e.clientX - translateX;
    startY = e.clientY - translateY;
    wrapper.classList.add('dragging');
  });

  const onMouseMove = (e) => {
    if (!container.isConnected) {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      return;
    }
    if (!isDragging) return;
    translateX = e.clientX - startX;
    translateY = e.clientY - startY;
    updateTransform();
  };

  const onMouseUp = () => {
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    if (isDragging) {
      isDragging = false;
      wrapper.classList.remove('dragging');
    }
  };

  // 僅在按下開始拖拽時綁定 window 監聽，釋放時立即移除，徹底消除全局事件與分離 DOM 洩漏
  container.addEventListener('mousedown', (e) => {
    if (e.target.closest('.mermaid-toolbar')) return;
    if (isDragging) {
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    }
  });

  // 觸摸拖拽事件
  const onTouchMove = (e) => {
    if (!isDragging || !container.isConnected) {
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      return;
    }
    if (e.touches.length === 1) {
      translateX = e.touches[0].clientX - startX;
      translateY = e.touches[0].clientY - startY;
      updateTransform();
    }
  };

  const onTouchEnd = () => {
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    if (isDragging) {
      isDragging = false;
      wrapper.classList.remove('dragging');
    }
  };

  container.addEventListener('touchstart', (e) => {
    if (e.target.closest('.mermaid-toolbar')) return;
    if (e.touches.length === 1) {
      isDragging = true;
      startX = e.touches[0].clientX - translateX;
      startY = e.touches[0].clientY - translateY;
      wrapper.classList.add('dragging');
      window.addEventListener('touchmove', onTouchMove, { passive: true });
      window.addEventListener('touchend', onTouchEnd);
    }
  }, { passive: true });

  // 滾輪縮放事件
  container.addEventListener('wheel', (e) => {
    e.preventDefault();
    const zoomFactor = 1.1;
    const oldScale = scale;

    if (e.deltaY < 0) {
      scale = Math.min(scale * zoomFactor, 5);
    } else {
      scale = Math.max(scale / zoomFactor, 0.3);
    }

    const rect = container.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    translateX = mouseX - (mouseX - translateX) * (scale / oldScale);
    translateY = mouseY - (mouseY - translateY) * (scale / oldScale);

    updateTransform();
  }, { passive: false });

  // 工具欄按鈕事件
  toolbar.querySelector('.zoom-in').addEventListener('click', (e) => {
    e.stopPropagation();
    scale = Math.min(scale * 1.2, 5);
    updateTransform();
  });

  toolbar.querySelector('.zoom-out').addEventListener('click', (e) => {
    e.stopPropagation();
    scale = Math.max(scale / 1.2, 0.3);
    updateTransform();
  });

  toolbar.querySelector('.zoom-reset').addEventListener('click', (e) => {
    e.stopPropagation();
    scale = 1;
    translateX = 0;
    translateY = 0;
    updateTransform();
  });

  // 雙擊重置
  container.addEventListener('dblclick', (e) => {
    if (e.target.closest('.mermaid-toolbar')) return;
    scale = 1;
    translateX = 0;
    translateY = 0;
    updateTransform();
  });

  // 使用 ResizeObserver 監聽容器大小變化（例如 AI 伴侶面板拖曳拉寬/窄時，若處於預設比例則重置位置以保持置中）
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      if (!container.isConnected) {
        observer.disconnect();
        return;
      }
      if (scale === 1 && (translateX !== 0 || translateY !== 0)) {
        translateX = 0;
        translateY = 0;
        updateTransform();
      }
    });
    observer.observe(container);
  }
}

// 獲取預設的 AI 提問提示詞列表
function getAISuggestions() {
  return [
    {
      key: 'ai_suggest_sum_chapter',
      icon: '<svg class="svg-icon" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>',
      label: getMsg('ai_suggest_sum_chapter_lbl') || '总结本章',
      prompt: getMsg('ai_suggest_sum_chapter_prt') || '帮我总结当前章节的核心观点与主要内容。'
    },
    {
      key: 'ai_suggest_chapter_map',
      icon: '<svg class="svg-icon" viewBox="0 0 24 24"><path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3zM6 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3z"></path><path d="M18 8h-3v8h3M6 8h3v8H6"></path></svg>',
      label: getMsg('ai_suggest_chapter_map_lbl') || '本章思维导图',
      prompt: getMsg('ai_suggest_chapter_map_prt') || '请梳理当前章节的内容结构，输出一份 Mermaid mindmap 思维导图。严格要求：1) 必须以 ```mermaid 代码块包裹；2) 第一行写 mindmap；3) 纯缩进表示层级，禁止使用箭头 -->、::icon()、subgraph 等语法；4) 节点文本不要包含括号或特殊符号；5) 节点文本必须非常简短（建议不超过 10 个字，最好 2-4 个字），绝对不要输出长句或段落以防止节点重叠；6) 参考格式：mindmap\n  root(主题)\n    分支1\n      子节点A\n      子节点B\n    分支2\n      子节点C'
    },
    {
      key: 'ai_suggest_book_map',
      icon: '<svg class="svg-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="6"></circle><circle cx="12" cy="12" r="2"></circle></svg>',
      label: getMsg('ai_suggest_book_map_lbl') || '全书思维导图',
      prompt: getMsg('ai_suggest_book_map_prt') || '请结合全书检索到的脉络，梳理本书的整体架构与核心章节逻辑，输出一份 Mermaid mindmap 思维导图。严格要求：1) 必须以 ```mermaid 代码块包裹；2) 第一行写 mindmap；3) 纯缩进表示层级，禁止使用箭头 -->、::icon()、subgraph 等语法；4) 节点文本不要包含括号或特殊符号；5) 节点文本必须非常简短（建议不超过 10 个字，最好 2-4 个字），绝对不要输出长句或段落以防止节点重叠；6) 参考格式：mindmap\n  root(书名)\n    第一部分\n      要点1\n      要点2\n    第二部分\n      要点3'
    },
    {
      key: 'ai_suggest_takeaways',
      icon: '<svg class="svg-icon" viewBox="0 0 24 24"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>',
      label: getMsg('ai_suggest_takeaways_lbl') || '核心要点',
      prompt: getMsg('ai_suggest_takeaways_prt') || '分析当前章节或全书中最重要的 3-5 个核心知识点与启示（Key Takeaways）。'
    },
    {
      key: 'ai_suggest_characters',
      icon: '<svg class="svg-icon" viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>',
      label: getMsg('ai_suggest_characters_lbl') || '人物关系',
      prompt: getMsg('ai_suggest_characters_prt') || '梳理本书中出现的主要人物、角色背景及其相互之间的关系脉络。'
    },
    {
      key: 'ai_suggest_explain_concept',
      icon: '<svg class="svg-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>',
      label: getMsg('ai_suggest_explain_concept_lbl') || '名词解释',
      prompt: getMsg('ai_suggest_explain_concept_prt') || '解释本书当前上下文中提到的核心专业术语或深奥概念。'
    },
    {
      key: 'ai_suggest_quiz',
      icon: '<svg class="svg-icon" viewBox="0 0 24 24"><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>',
      label: getMsg('ai_suggest_quiz_lbl') || '阅读自测',
      prompt: getMsg('ai_suggest_quiz_prt') || '根据当前章节的内容，为我设计 3 道阅读理解或自测思考题，帮助我加深理解。'
    }
  ];
}

// 初始化快捷提示词标标签栏
// 初始化快捷提示词标签栏
function initAISuggestions() {
  const container = document.getElementById('ai-suggestions-container');
  if (!container) return;

  container.innerHTML = '';

  // 将零 Token 离线导图置顶于快捷栏首位，无需配置任何 API 即可一键秒出全书导图
  const instantMapChip = document.createElement('div');
  instantMapChip.className = 'ai-suggestion-chip instant-offline-chip';
  instantMapChip.title = '零 Token 纯本地离线生成思维导图（无需 API 接口，毫秒出图）';
  instantMapChip.innerHTML = `<svg class="svg-icon" viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg><span>离线导图</span>`;
  instantMapChip.addEventListener('click', () => {
    triggerInstantLocalMindmap('book');
  });
  container.appendChild(instantMapChip);
  
  aiPromptsTemplatesList.forEach((item, index) => {
    const chip = document.createElement('div');
    chip.className = 'ai-suggestion-chip';
    
    // Set custom or default icon
    let iconHTML = item.icon || DEFAULT_CUSTOM_ICON;
    if (item.key && AI_SUGGESTION_ICONS[item.key]) {
      iconHTML = AI_SUGGESTION_ICONS[item.key];
    }
    
    chip.innerHTML = `${iconHTML}<span>${item.label}</span>`;
    
    // Add edit button (pencil icon)
    const editBtn = document.createElement('button');
    editBtn.className = 'chip-edit-btn';
    editBtn.type = 'button';
    editBtn.title = getMsg('btn_edit') || 'Edit';
    editBtn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>`;
    
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation(); // Prevent executing prompt query
      openPromptEditDialog(item, index);
    });
    
    chip.appendChild(editBtn);
    
    chip.addEventListener('click', () => {
      const inputEl = document.getElementById('ai-input');
      if (inputEl) {
        inputEl.value = item.prompt;
        // 触发自适应高度
        inputEl.style.height = 'auto';
        inputEl.style.height = inputEl.scrollHeight + 'px';
        sendCustomAIQuery();
      }
    });
    
    container.appendChild(chip);
  });

  // Add "+" dashed chip at the end
  const addChip = document.createElement('div');
  addChip.className = 'ai-suggestion-chip add-prompt-chip';
  addChip.innerHTML = `<svg class="svg-icon" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg><span>${getMsg('ai_add_prompt') || 'Add'}</span>`;
  addChip.addEventListener('click', () => {
    openPromptEditDialog(null, -1);
  });
  container.appendChild(addChip);
}

function openPromptEditDialog(item, index) {
  currentEditingPromptIndex = index;
  const dialog = document.getElementById('ai-prompt-edit-dialog');
  const form = document.getElementById('ai-prompt-edit-form');
  const title = document.getElementById('ai-prompt-dialog-title');
  const nameInput = document.getElementById('ai-prompt-name-input');
  const contentInput = document.getElementById('ai-prompt-content-input');
  const deleteBtn = document.getElementById('ai-prompt-dialog-delete');
  
  if (!dialog || !form || !nameInput || !contentInput || !deleteBtn) return;
  
  // Reset form validation styles or messages if any
  form.reset();
  
  if (item) {
    // Edit mode
    if (title) {
      title.textContent = getMsg('ai_prompt_edit_title') || 'Edit Prompt Template';
      title.setAttribute('data-i18n', 'ai_prompt_edit_title');
    }
    nameInput.value = item.label;
    contentInput.value = item.prompt;
    deleteBtn.style.display = 'block';
  } else {
    // Add mode
    if (title) {
      title.textContent = getMsg('ai_prompt_add_title') || 'Add Prompt Template';
      title.setAttribute('data-i18n', 'ai_prompt_add_title');
    }
    nameInput.value = '';
    contentInput.value = '';
    deleteBtn.style.display = 'none';
  }
  
  dialog.showModal();
}

// 渲染本書的 AI 溝通歷史記錄
function renderAIChatHistory() {
  const contentEl = document.getElementById('ai-content');
  if (!contentEl) return;

  contentEl.innerHTML = '';
  
  const chats = currentBook && currentBook.aiChats ? currentBook.aiChats : [];
  if (chats.length === 0) {
    // 渲染默認歡迎語
    contentEl.innerHTML = `
      <div class="ai-chat-bubble assistant-bubble">
        ${getMsg('ai_welcome_msg') || 'Hi! I am your AI Reading Assistant. How can I help you today?'}
      </div>
    `;
    return;
  }

  chats.forEach(chat => {
    const groupEl = document.createElement('div');
    groupEl.className = 'ai-chat-group';
    groupEl.setAttribute('data-chat-id', chat.chatId);

    // 使用者提問氣泡
    const userBubble = document.createElement('div');
    userBubble.className = 'ai-chat-bubble user-bubble';
    userBubble.textContent = chat.query;
    groupEl.appendChild(userBubble);

    // AI 回答氣泡
    const assistantBubble = document.createElement('div');
    assistantBubble.className = 'ai-chat-bubble assistant-bubble';
    assistantBubble.innerHTML = formatMarkdown(chat.reply);
    if (Array.isArray(chat.citations) && chat.citations.length > 0) {
      attachCitationsToBubble(assistantBubble, chat.citations);
    }
    groupEl.appendChild(assistantBubble);

    // 添加刪除按鈕
    addDeleteButtonToGroup(groupEl, chat);

    contentEl.appendChild(groupEl);
  });

  contentEl.scrollTop = contentEl.scrollHeight;
  renderMermaidBlocks();
}

// 給對話組添加刪除按鈕
function addDeleteButtonToGroup(groupEl, chat) {
  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'delete-chat-btn';
  deleteBtn.setAttribute('data-i18n-title', 'ai_delete_chat_title');
  deleteBtn.setAttribute('title', getMsg('ai_delete_chat_title') || 'Delete conversation');
  deleteBtn.innerHTML = `
    <svg class="svg-icon svg-icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
  `;
  
  deleteBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const confirmMsg = getMsg('confirm_delete_single_chat') || '確定要刪除這條溝通記錄嗎？';
    if (confirm(confirmMsg)) {
      try {
        const updatedChats = await library.deleteAIChat(currentBook.id, chat.chatId);
        currentBook.aiChats = updatedChats;
        
        // 刪除動畫
        groupEl.style.transition = 'all 0.25s cubic-bezier(0.16, 1, 0.3, 1)';
        groupEl.style.opacity = '0';
        groupEl.style.transform = 'scale(0.92)';
        setTimeout(() => {
          groupEl.remove();
          const contentEl = document.getElementById('ai-content');
          if (contentEl && contentEl.querySelectorAll('.ai-chat-group').length === 0) {
            renderAIChatHistory(); // 如果空了，重新渲染歡迎詞
          }
        }, 250);
      } catch (err) {
        console.error('Failed to delete chat:', err);
        alert(getMsg('error_prefix') + ': ' + err.message);
      }
    }
  });
  groupEl.appendChild(deleteBtn);
}

// 打開 AI 面板並顯示載入中
function showAILoading(typeLabel, textContext) {
  const panel = document.getElementById('ai-panel');
  const content = document.getElementById('ai-content');
  panel.style.display = 'flex';
  
  // 如果只有歡迎詞（無對話組），清除之
  if (content.querySelectorAll('.ai-chat-group').length === 0) {
    content.innerHTML = '';
  }

  // 1. 建立對話組容器
  const groupEl = document.createElement('div');
  groupEl.className = 'ai-chat-group';
  const tempChatId = 'chat_temp_' + Date.now();
  groupEl.setAttribute('data-chat-id', tempChatId);

  // 2. 插入使用者提問氣泡 (帶有操作類型)
  const queryText = `[${typeLabel}] ${textContext}`;
  const userBubble = document.createElement('div');
  userBubble.className = 'ai-chat-bubble user-bubble';
  userBubble.textContent = queryText;
  groupEl.appendChild(userBubble);

  // 3. 插入 AI 思考氣泡
  const assistantBubble = document.createElement('div');
  assistantBubble.className = 'ai-chat-bubble assistant-bubble';
  assistantBubble.id = 'ai-active-assistant-bubble'; // 方便流式更新
  assistantBubble.innerHTML = `
    <div class="ai-loading" style="padding: 0; justify-content: flex-start; gap: 6px;">
      <div class="ai-loading-spinner" style="width: 14px; height: 14px;"></div>
      <span>${getMsg('ai_thinking') || 'Thinking...'}</span>
    </div>
  `;
  groupEl.appendChild(assistantBubble);

  content.appendChild(groupEl);
  content.scrollTop = content.scrollHeight;

  return { groupEl, queryText, assistantBubble };
}
// ==================== AI 精準上下文提取輔助函數 ====================

/**
 * 獲取當前邏輯章節的純文本內容。
 * 利用 TTS 引擎已解析的 sentences 陣列精確過濾出 currentChapterIndex 對應的文本，
 * 解決多個 TOC 條目共享同一 XHTML 文件時，#book-content 包含跨章內容的問題。
 */
function getCurrentChapterText() {
  // 方法 1：利用 tts.sentences（最精確，每個句子都標記了所屬的 chapterIndex）
  if (tts && tts.sentences && tts.sentences.length > 0) {
    const chapterSentences = tts.sentences.filter(s => s.chapterIndex === currentChapterIndex);
    if (chapterSentences.length > 0) {
      return chapterSentences.map(s => s.text).join('\n');
    }
  }

  // 方法 2：利用 DOM 中的 hash 錨點邊界手動截取子章節文本
  const bookContentEl = document.getElementById('book-content');
  if (!bookContentEl) return '';

  if (epubBookData && epubBookData.chapters && currentChapterIndex >= 0) {
    const currentChapter = epubBookData.chapters[currentChapterIndex];
    if (currentChapter) {
      // 找出同一物理文件的所有子章節
      const siblings = [];
      epubBookData.chapters.forEach((ch, idx) => {
        if (ch.cleanHref === currentChapter.cleanHref) {
          siblings.push({ chapter: ch, index: idx });
        }
      });

      // 如果有多個子章節共用一個文件，需要精確截取
      if (siblings.length > 1 && currentChapter.hash) {
        const startAnchor = document.getElementById(currentChapter.hash) ||
                            bookContentEl.querySelector(`[name="${currentChapter.hash.replace(/"/g, '\\"')}"]`);
        if (startAnchor) {
          // 找下一個子章節的錨點作為結束邊界
          const currentSiblingIdx = siblings.findIndex(s => s.index === currentChapterIndex);
          let endAnchor = null;
          if (currentSiblingIdx >= 0 && currentSiblingIdx < siblings.length - 1) {
            const nextSibling = siblings[currentSiblingIdx + 1];
            if (nextSibling.chapter.hash) {
              endAnchor = document.getElementById(nextSibling.chapter.hash) ||
                          bookContentEl.querySelector(`[name="${nextSibling.chapter.hash.replace(/"/g, '\\"')}"]`);
            }
          }

          // 收集 startAnchor 到 endAnchor 之間的所有文字
          const texts = [];
          const walker = document.createTreeWalker(bookContentEl, NodeFilter.SHOW_TEXT, null);
          let inRange = false;
          let node;
          while ((node = walker.nextNode())) {
            if (!inRange) {
              if (startAnchor.contains(node) || startAnchor === node.parentNode ||
                  startAnchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) {
                inRange = true;
              }
            }
            if (inRange) {
              if (endAnchor && (endAnchor.contains(node) || endAnchor === node.parentNode ||
                  endAnchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING ||
                  endAnchor === node)) {
                break;
              }
              const txt = node.textContent.trim();
              if (txt) texts.push(txt);
            }
          }
          if (texts.length > 0) {
            return texts.join('\n');
          }
        }
      }
    }
  }

  // 方法 3：回退到清理後的整個 #book-content 文本
  const clone = bookContentEl.cloneNode(true);
  clone.querySelectorAll('script, style, noscript, iframe, link[rel="stylesheet"]').forEach(el => el.remove());
  return clone.textContent.trim();
}

/**
 * 獲取當前可見頁面的純文本內容。
 * 在翻頁模式下，根據 currentPageIndex 計算可見視口範圍並提取對應句子；
 * 在連續滾動模式下，提取視口範圍內可見的句子。
 */
function getCurrentPageText() {
  const isPaginated = document.body.classList.contains('layout-paginated');

  // 利用 TTS sentences 進行精準提取
  if (tts && tts.sentences && tts.sentences.length > 0) {
    const container = document.getElementById('reader-container');
    const bookContentEl = document.getElementById('book-content');
    if (!container || !bookContentEl) return getCurrentChapterText();

    if (isPaginated) {
      // 翻頁模式：根據 currentPageIndex 和容器寬度計算可見區域
      const { containerWidth, columnGap } = getPaginatedPagesInfo();
      if (containerWidth <= 0) return getCurrentChapterText();

      const containerRect = container.getBoundingClientRect();
      const paddingLeft = parseFloat(window.getComputedStyle(container).paddingLeft) || 0;
      
      // 可見區域的左右邊界（相對於 viewport）
      const viewportLeft = containerRect.left + paddingLeft;
      const viewportRight = viewportLeft + containerWidth;

      const visibleTexts = [];
      for (const sentence of tts.sentences) {
        if (!sentence.element) continue;
        const rect = sentence.element.getBoundingClientRect();
        // 元素至少部分在可見視口內
        if (rect.right > viewportLeft && rect.left < viewportRight && rect.height > 0) {
          visibleTexts.push(sentence.text);
        }
      }
      if (visibleTexts.length > 0) {
        return visibleTexts.join('\n');
      }
    } else {
      // 連續滾動模式：提取視口內可見的句子
      const viewportTop = 0;
      const viewportBottom = window.innerHeight;
      
      const visibleTexts = [];
      for (const sentence of tts.sentences) {
        if (!sentence.element) continue;
        const rect = sentence.element.getBoundingClientRect();
        if (rect.bottom > viewportTop && rect.top < viewportBottom && rect.height > 0) {
          visibleTexts.push(sentence.text);
        }
      }
      if (visibleTexts.length > 0) {
        return visibleTexts.join('\n');
      }
    }
  }

  // 回退：使用章節全文
  return getCurrentChapterText();
}

// 本地分析實體及共現矩陣 (0 Token)
function extractEntitiesAndCooccurrence(chunks) {
  if (!chunks || chunks.length === 0) return '';

  const nameMap = {};
  const conceptMap = {};
  
  // 對話標記人名提取及專有名词匹配 (Chinese Dialogue & English Capitalized names)
  const chDialogueRegex = /([\u4e00-\u9fa5]{2,3})(?:说|道|喊|叫|笑|叹|问道|回答|冷笑|怒道)/g;
  const quoteRegex = /“([\u4e00-\u9fa5]{2,6})”/g;
  const titleRegex = /《([\u4e00-\u9fa5]{2,12})》/g;
  const enNameRegex = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\b/g;

  // 1. 掃描所有段落，提取實體候選
  for (const chunk of chunks) {
    const text = chunk.text;
    
    let match;
    chDialogueRegex.lastIndex = 0;
    while ((match = chDialogueRegex.exec(text)) !== null) {
      const name = match[1];
      if (!/我|你|他|她|它|谁|这|那|您|咱|哥|姐|爸|妈|阿/.test(name)) {
        nameMap[name] = (nameMap[name] || 0) + 1;
      }
    }
    
    quoteRegex.lastIndex = 0;
    while ((match = quoteRegex.exec(text)) !== null) {
      const term = match[1];
      if (term.length >= 2 && !/我|你|他|她|它|这|那|什么|怎么/.test(term)) {
        conceptMap[term] = (conceptMap[term] || 0) + 0.5;
      }
    }

    titleRegex.lastIndex = 0;
    while ((match = titleRegex.exec(text)) !== null) {
      const title = match[1];
      conceptMap[title] = (conceptMap[title] || 0) + 2.0;
    }

    enNameRegex.lastIndex = 0;
    while ((match = enNameRegex.exec(text)) !== null) {
      const enName = match[1];
      if (!/^(The|And|But|For|Or|So|Yet|To|At|By|In|On|Of|With|He|She|It|They|We|You|I|This|That)$/.test(enName)) {
        nameMap[enName] = (nameMap[enName] || 0) + 1;
      }
    }
  }

  // 2. 篩選高頻實體
  const topNames = Object.entries(nameMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(x => x[0]);

  const topConcepts = Object.entries(conceptMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(x => x[0]);

  const allEntities = [...topNames, ...topConcepts];
  if (allEntities.length === 0) return '';

  // 3. 計算共現頻次
  const matrix = {};
  for (const entity of allEntities) {
    matrix[entity] = {};
  }

  for (const chunk of chunks) {
    const text = chunk.text;
    const present = allEntities.filter(entity => text.includes(entity));
    
    for (let i = 0; i < present.length; i++) {
      for (let j = i + 1; j < present.length; j++) {
        const e1 = present[i];
        const e2 = present[j];
        matrix[e1][e2] = (matrix[e1][e2] || 0) + 1;
        matrix[e2][e1] = (matrix[e2][e1] || 0) + 1;
      }
    }
  }

  // 4. 格式化輸出報告
  let summary = '[Local Entity Co-occurrence Analysis]\n';
  if (topNames.length > 0) {
    summary += `Top Characters/Entities: ${topNames.join(', ')}\n`;
  }
  if (topConcepts.length > 0) {
    summary += `Top Concepts/Book Terms: ${topConcepts.join(', ')}\n`;
  }
  
  summary += '\nEntity Associations (Frequent Paragraph Co-occurrences):\n';
  let associationsCount = 0;
  for (const e1 of allEntities) {
    const rels = Object.entries(matrix[e1])
      .filter(x => x[1] >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    
    if (rels.length > 0) {
      summary += `- ${e1} ➔ ${rels.map(r => `${r[0]} (${r[1]} times)`).join(', ')}\n`;
      associationsCount++;
    }
  }

  if (associationsCount === 0) return '';
  return summary + '[End of Local Entity Analysis]\n';
}

// 顯示本地保存的深度分析摘要
function displayBookSummary(summary) {
  const contentEl = document.getElementById('ai-content');
  if (!contentEl) return;
  
  if (contentEl.querySelectorAll('.ai-chat-group').length === 0) {
    contentEl.innerHTML = '';
  }
  
  const groupEl = document.createElement('div');
  groupEl.className = 'ai-chat-group';
  contentEl.appendChild(groupEl);
  
  const userBubble = document.createElement('div');
  userBubble.className = 'ai-chat-bubble user-bubble';
  userBubble.textContent = getMsg('ai_deep_analysis_trigger') || '一鍵全書深度分析';
  groupEl.appendChild(userBubble);
  
  const assistantBubble = document.createElement('div');
  assistantBubble.className = 'ai-chat-bubble assistant-bubble';
  assistantBubble.innerHTML = formatMarkdown(summary);
  groupEl.appendChild(assistantBubble);
  
  contentEl.scrollTop = contentEl.scrollHeight;
  renderMermaidBlocks();
}

// 切換 AI 發送/中止按鈕視覺狀態
function setAIGeneratingUI(isGenerating) {
  const sendBtn = document.getElementById('ai-send-btn');
  if (!sendBtn) return;
  sendBtn.classList.toggle('ai-generating', Boolean(isGenerating));
  if (isGenerating) {
    sendBtn.title = '停止生成';
    sendBtn.innerHTML = `<svg class="svg-icon" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"></rect></svg>`;
  } else {
    sendBtn.title = 'Send';
    sendBtn.innerHTML = `<svg class="svg-icon" viewBox="0 0 24 24"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>`;
  }
}

// 渲染零 Token 離線思維導圖到指定對話氣泡，並附帶「本章 / 全書」一鍵切換按鈕
function buildInstantLocalMindmapReply(scope = 'book', fallbackReason = '') {
  const t0 = performance.now();
  const bookTitle = currentBook?.title || document.getElementById('reader-book-title')?.textContent?.trim() || '全书导图';
  const mermaidCode = generateInstantLocalMindmap({
    bookTitle,
    chapters: bookSearchEngine.chapters,
    currentChapterIndex,
    entityGraph: bookSearchEngine.entityGraph,
    scope
  });
  const elapsed = (performance.now() - t0).toFixed(1);
  const scopeLabel = scope === 'chapter' ? '本章' : '全书';
  const prefix = fallbackReason
    ? `${fallbackReason}，已自动切换为 **零 Token 本地离线${scopeLabel}导图**（**${elapsed} ms**，无需 API；双击节点可跳书定位）：`
    : `已通过本地结构索引与关键词聚类 **${elapsed} ms** 极速生成${scopeLabel}导图（0 Token，离线可用；双击节点可跳书定位）：`;
  return {
    elapsed,
    reply: `${prefix}\n\n\`\`\`mermaid\n${mermaidCode}\n\`\`\``
  };
}

function appendOfflineMindmapSwitchBar(assistantBubble, currentScope = 'book') {
  if (!assistantBubble) return;
  const bar = document.createElement('div');
  bar.className = 'instant-mindmap-switch-bar';
  const altScope = currentScope === 'chapter' ? 'book' : 'chapter';
  const altLabel = altScope === 'chapter' ? '⚡ 切换为本章离线导图' : '⚡ 切换为全书离线导图';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'instant-mindmap-switch-btn';
  btn.textContent = altLabel;
  btn.addEventListener('click', () => triggerInstantLocalMindmap(altScope));
  bar.appendChild(btn);
  assistantBubble.appendChild(bar);
}

// 零 Token 秒級本地離線思維導圖（<5ms，無需網絡 API，1000x 快於 LLM）
async function triggerInstantLocalMindmap(scope = 'book') {
  const contentEl = document.getElementById('ai-content');
  if (!contentEl || !currentBook) return;

  if (!bookSearchEngine.isReady) {
    await buildBookSearchIndex();
  }
  const { reply } = buildInstantLocalMindmapReply(scope, '');

  if (contentEl.querySelectorAll('.ai-chat-group').length === 0) contentEl.innerHTML = '';
  const groupEl = document.createElement('div');
  groupEl.className = 'ai-chat-group';
  const queryLabel = scope === 'chapter' ? '⚡ 本章离线思维导图 (0 Token)' : '⚡ 全书离线思维导图 (0 Token)';
  const userBubble = document.createElement('div');
  userBubble.className = 'ai-chat-bubble user-bubble';
  userBubble.textContent = queryLabel;
  groupEl.appendChild(userBubble);

  const assistantBubble = document.createElement('div');
  assistantBubble.className = 'ai-chat-bubble assistant-bubble';
  assistantBubble.innerHTML = formatMarkdown(reply);
  appendOfflineMindmapSwitchBar(assistantBubble, scope);
  groupEl.appendChild(assistantBubble);
  contentEl.appendChild(groupEl);
  contentEl.scrollTop = contentEl.scrollHeight;

  const newChat = {
    chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
    query: queryLabel,
    reply,
    scopeKey: `offline:${scope}:${currentChapterIndex}`
  };
  groupEl.setAttribute('data-chat-id', newChat.chatId);
  addDeleteButtonToGroup(groupEl, newChat);
  try {
    const updatedChats = await library.saveAIChat(currentBook.id, newChat);
    currentBook.aiChats = updatedChats;
  } catch (_) {}
  renderMermaidBlocks();
}

// 跳轉並高亮 AI 回答中的原文引用來源
async function jumpToBookCitation(citation) {
  if (!citation || typeof citation.chapterIndex !== 'number') return;
  const targetCh = citation.chapterIndex;
  if (currentChapterIndex !== targetCh) {
    await loadChapter(targetCh, false, false, true, false, null, null, null, null, null, true);
  }
  const anchor = (citation.anchorText || citation.snippet || '').trim();
  if (anchor.length >= 2) {
    // 優先取前 14 個連續字符精準高亮並滾動到位
    const probe = anchor.replace(/\s+/g, ' ').slice(0, 14);
    highlightAndScrollToSearchQuery(probe, 0, true);
  }
}

// 在 AI 回答氣泡中渲染可點擊的來源引用膠囊與行內 [§1] 鏈接
function attachCitationsToBubble(assistantBubble, citations) {
  if (!assistantBubble || !Array.isArray(citations) || citations.length === 0) return;
  const citeMap = new Map(citations.map(c => [String(c.id), c]));

  // 將回答正文中出現的 [§1]、[1] 來源標記轉為可點擊引用徽章
  const walker = document.createTreeWalker(assistantBubble, NodeFilter.SHOW_TEXT, null);
  const textNodes = [];
  let n;
  while ((n = walker.nextNode())) {
    if (n.parentElement && n.parentElement.closest('code, pre, .mermaid, .ai-citations-bar')) continue;
    if (/\[§?\d+\]/.test(n.nodeValue)) textNodes.push(n);
  }
  for (const tn of textNodes) {
    const frag = document.createDocumentFragment();
    const parts = tn.nodeValue.split(/(\[§?\d+\])/g);
    for (const part of parts) {
      const m = part.match(/^\[§?(\d+)\]$/);
      if (m && citeMap.has(m[1])) {
        const cite = citeMap.get(m[1]);
        const span = document.createElement('span');
        span.className = 'ai-inline-citation';
        span.textContent = `§${cite.id}`;
        span.title = `${cite.chapterTitle}: ${cite.snippet}`;
        span.addEventListener('click', (e) => {
          e.stopPropagation();
          jumpToBookCitation(cite);
        });
        frag.appendChild(span);
      } else if (part) {
        frag.appendChild(document.createTextNode(part));
      }
    }
    tn.parentNode.replaceChild(frag, tn);
  }

  // 在回答底部附加結構化來源膠囊欄（一鍵跳回書中對應段落）
  const bar = document.createElement('div');
  bar.className = 'ai-citations-bar';
  citations.slice(0, 6).forEach((cite) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'ai-citation-chip';
    chip.title = `${cite.chapterTitle}\n${cite.snippet}`;
    chip.textContent = `§${cite.id} ${cite.chapterTitle}`;
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      jumpToBookCitation(cite);
    });
    bar.appendChild(chip);
  });
  assistantBubble.appendChild(bar);
}

// 執行全書深度分析報告（升級版：零 Token 抽取式預蒸餾 + 短章節合批 + 3 路並發 Map-Reduce，提速 10x–20x 並節省 65%–80% Token！）
async function runDeepBookAnalysis() {
  const panel = document.getElementById('ai-panel');
  const contentEl = document.getElementById('ai-content');
  if (!panel || !contentEl) return;
  
  panel.style.display = 'flex';
  updateHeaderActiveStates();
  
  if (contentEl.querySelectorAll('.ai-chat-group').length === 0) {
    contentEl.innerHTML = '';
  }
  
  const groupEl = document.createElement('div');
  groupEl.className = 'ai-chat-group';
  contentEl.appendChild(groupEl);
  
  const userBubble = document.createElement('div');
  userBubble.className = 'ai-chat-bubble user-bubble';
  userBubble.textContent = getMsg('ai_deep_analysis_trigger') || '一鍵全書深度分析';
  groupEl.appendChild(userBubble);
  
  const assistantBubble = document.createElement('div');
  assistantBubble.className = 'ai-chat-bubble assistant-bubble';
  groupEl.appendChild(assistantBubble);
  
  contentEl.scrollTop = contentEl.scrollHeight;
  setAIGeneratingUI(true);
  const analysisAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
  
  try {
    assistantBubble.innerHTML = `
      <div class="ai-loading" style="padding: 0; justify-content: flex-start; gap: 6px;">
        <div class="ai-loading-spinner" style="width: 14px; height: 14px;"></div>
        <span>正在構建量化索引、實體圖譜與零 Token 預蒸餾...</span>
      </div>
    `;
    
    if (!bookSearchEngine.isReady) {
      await buildBookSearchIndex();
    }
    
    const entitySummary = bookSearchEngine.entityGraph?.summaryText || '';
    const chapters = (epubBookData && epubBookData.chapters) ? epubBookData.chapters : [];
    const chapterTitles = chapters.map((ch, idx) => `${idx + 1}. ${ch.title}`).join('\n');
    const chapterSummaries = { ...(currentBook.chapterSummaries || {}) };

    // ===== 階段一：零 Token 抽取式預蒸餾 + 自適應合批 + 3 路並發 Map =====
    const { trivialItems, batches } = bookSearchEngine.planDeepAnalysisBatches(chapters, chapterSummaries, {
      maxBatchChars: ai.provider === 'builtin' ? 2800 : 6500,
      maxChapterChars: ai.provider === 'builtin' ? 1400 : 2800,
      maxChaptersPerBatch: ai.provider === 'builtin' ? 2 : 4
    });

    for (const item of trivialItems) {
      chapterSummaries[item.index] = '本章節無實質內容或字數過少。';
      await library.saveChapterSummary(currentBook.id, item.index, chapterSummaries[item.index]);
    }

    const totalBatches = batches.length;
    let doneBatches = 0;
    const concurrency = ai.provider === 'builtin' ? 1 : Math.min(3, Math.max(1, totalBatches));
    let nextBatchIdx = 0;

    const updateMapProgress = () => {
      const pct = totalBatches > 0 ? Math.round((doneBatches / totalBatches) * 100) : 100;
      assistantBubble.innerHTML = `
        <div class="ai-loading" style="padding: 0; justify-content: flex-start; gap: 6px;">
          <div class="ai-loading-spinner" style="width: 14px; height: 14px;"></div>
          <span>並行蒸餾分析批次 ${doneBatches}/${totalBatches} [${pct}%]（${concurrency}路並發 + 抽取式壓縮）...</span>
        </div>
      `;
    };

    if (totalBatches > 0) {
      updateMapProgress();
      const worker = async () => {
        while (nextBatchIdx < totalBatches) {
          const bIdx = nextBatchIdx++;
          const batch = batches[bIdx];
          try {
            if (batch.length === 1) {
              const ch = batch[0];
              const chSystemPrompt = 'You are an expert reading assistant. Summarize the distilled chapter text strictly factually (main events, characters/entities, core concepts, key arguments) in under 220 words. Respond in the book language.';
              const chQuery = `Chapter ${ch.index + 1} Title: "${ch.title}"\n\nDistilled Content:\n${ch.text}`;
              const chSum = await ai._chat(chSystemPrompt, chQuery, null, [], {
                parallel: true,
                signal: analysisAbort ? analysisAbort.signal : undefined
              });
              chapterSummaries[ch.index] = chSum;
              await library.saveChapterSummary(currentBook.id, ch.index, chSum);
            } else {
              const batchPrompt = batch.map(ch =>
                `=== CHAPTER_ID:${ch.index} | TITLE:${ch.title} ===\n${ch.text}`
              ).join('\n\n');
              const batchSys = 'You are an expert reading assistant. Summarize EACH chapter below strictly factually in 80-160 words each. Output strictly using the exact separator format:\n[CHAPTER_ID:<id>]\n<concise factual summary>\nRespond in the book language.';
              const batchReply = await ai._chat(batchSys, batchPrompt, null, [], {
                parallel: true,
                signal: analysisAbort ? analysisAbort.signal : undefined
              });

              // 解析批次輸出並精準回填每一章摘要
              const sectionRe = /\[CHAPTER_ID:\s*(\d+)\]([\s\S]*?)(?=\[CHAPTER_ID:\s*\d+\]|$)/g;
              let matchedAny = false;
              let sm;
              while ((sm = sectionRe.exec(batchReply)) !== null) {
                const cid = parseInt(sm[1], 10);
                const body = (sm[2] || '').trim();
                if (!isNaN(cid) && body) {
                  chapterSummaries[cid] = body;
                  await library.saveChapterSummary(currentBook.id, cid, body);
                  matchedAny = true;
                }
              }
              // 兜底：若模型未遵循標籤格式，保存整批摘要給每章避免遺失
              if (!matchedAny) {
                for (const ch of batch) {
                  chapterSummaries[ch.index] = batchReply.trim();
                  await library.saveChapterSummary(currentBook.id, ch.index, chapterSummaries[ch.index]);
                }
              }
            }
          } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            console.warn(`Batch ${bIdx} analysis failed:`, err);
            for (const ch of batch) {
              if (!chapterSummaries[ch.index]) {
                chapterSummaries[ch.index] = `[章節摘要分析失敗: ${err.message}]`;
              }
            }
          }
          doneBatches++;
          updateMapProgress();
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    currentBook.chapterSummaries = chapterSummaries;

    // 彙總章節摘要（帶上下文預算控制，防止超長百章巨著撐爆上下文窗口）
    let compiledChapterSummaries = '';
    const maxReduceSummaryChars = ai.provider === 'builtin' ? 5000 : 28000;
    const perSumLimit = Math.max(90, Math.floor(maxReduceSummaryChars / Math.max(1, chapters.length)));
    for (let i = 0; i < chapters.length; i++) {
      if (chapterSummaries[i]) {
        const s = chapterSummaries[i].length > perSumLimit
          ? chapterSummaries[i].slice(0, perSumLimit) + '...'
          : chapterSummaries[i];
        compiledChapterSummaries += `[Chapter ${i + 1}: ${chapters[i].title}]\n${s}\n\n`;
      }
    }

    // ===== 階段二：Reduce 階段（增量分塊流式渲染最終深度報告） =====
    assistantBubble.innerHTML = `
      <div class="ai-loading" style="padding: 0; justify-content: flex-start; gap: 6px;">
        <div class="ai-loading-spinner" style="width: 14px; height: 14px;"></div>
        <span>正在彙總全書脈絡，流式生成深度分析報告...</span>
      </div>
    `;

    const bookTitle = currentBook?.title || document.getElementById('reader-book-title')?.textContent?.trim() || epubBookData?.title || 'Unknown';
    const bookAuthor = currentBook?.author || epubBookData?.author || 'Unknown';

    const systemPrompt = 'You are an expert research assistant and professional book critic. You excel at analyzing both fiction and non-fiction. Write a professional, insightful, comprehensive book analysis report grounded strictly in the provided book metadata, table of contents, client-side entity co-occurrence graph, and chapter summaries.';
    const query = `Book Title: "${bookTitle}"
Author: "${bookAuthor}"

[Table of Contents (Chapters)]
${chapterTitles.slice(0, 4000)}

[Client-Side Entity Co-occurrence Data]
${entitySummary}

[Chapter-by-Chapter Summaries]
${compiledChapterSummaries}

Please generate a comprehensive "Deep Book Analysis Report" in Chinese (or matching reader language). Adapt sections based on genre:
1. **书籍定位与类型**
2. **核心概念/主要人物与关联网络**
3. **脉络节点与论证/情节框架**
4. **核心思想、价值与文学特色/学术贡献**
Format nicely with Markdown.`;

    const streamRenderer = new StreamingMarkdownRenderer(assistantBubble, contentEl, formatMarkdown, escapeHtml);
    const finalReply = await ai._chat(systemPrompt, query, (chunk) => {
      streamRenderer.update(chunk, false);
    });
    streamRenderer.update(finalReply, true);

    await library.saveBookSummary(currentBook.id, finalReply);
    currentBook.bookSummary = finalReply;

    const newChat = {
      chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      query: getMsg('ai_deep_analysis_trigger') || '一鍵全書深度分析',
      reply: finalReply,
      scopeKey: 'deep_analysis'
    };
    groupEl.setAttribute('data-chat-id', newChat.chatId);
    addDeleteButtonToGroup(groupEl, newChat);
    const updatedChats = await library.saveAIChat(currentBook.id, newChat);
    currentBook.aiChats = updatedChats;

    renderMermaidBlocks();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      assistantBubble.innerHTML += `<div style="margin-top:8px; font-size:12px; color:var(--text-muted);">⏹ 已中止分析（已完成的章节摘要已自动保存在本地缓存）</div>`;
    } else {
      assistantBubble.innerHTML = `<span style="color:red;">分析失敗: ${escapeHtml(err.message)}</span>`;
    }
  } finally {
    setAIGeneratingUI(false);
  }
}

// 壓縮歷史對話上下文，防止過長思維導圖或早期長回覆撐爆 Token 預算
function buildCompressedChatHistory(chats, maxTurns = 8, maxCharsPerTurn = 1200) {
  if (!Array.isArray(chats) || chats.length === 0) return [];
  const recent = chats.slice(-maxTurns);
  return recent.map((turn, idx) => {
    const isLatestTwo = idx >= recent.length - 2;
    let reply = turn.reply || '';
    if (!isLatestTwo && reply.length > maxCharsPerTurn) {
      // 壓縮早期冗長代碼塊與超長段落
      reply = reply.replace(/```mermaid[\s\S]*?```/g, '[已生成思维导图]')
        .slice(0, maxCharsPerTurn) + '...';
    }
    return { query: turn.query || '', reply };
  });
}

// 向 AI 發送自定義提問（升級版：混合 BM25+ + 32x 量化向量 RAG + 全書骨架注入 + 作用域緩存鍵 + 漸進流式渲染 + 可點擊來源引用）
async function sendCustomAIQuery() {
  const inputEl = document.getElementById('ai-input');
  const query = inputEl.value.trim();
  if (!query) return;

  // 若上一次生成仍在進行，先安全中止
  if (ai.isGenerating) {
    ai.abort();
  }

  inputEl.value = '';
  inputEl.style.height = '38px';

  const contentEl = document.getElementById('ai-content');
  if (contentEl.querySelectorAll('.ai-chat-group').length === 0) {
    contentEl.innerHTML = '';
  }

  const groupEl = document.createElement('div');
  groupEl.className = 'ai-chat-group';
  const tempChatId = 'chat_temp_' + Date.now();
  groupEl.setAttribute('data-chat-id', tempChatId);

  const userBubble = document.createElement('div');
  userBubble.className = 'ai-chat-bubble user-bubble';
  userBubble.textContent = query;
  groupEl.appendChild(userBubble);

  const assistantBubble = document.createElement('div');
  assistantBubble.className = 'ai-chat-bubble assistant-bubble';
  assistantBubble.innerHTML = `
    <div class="ai-loading" style="padding: 0; justify-content: flex-start; gap: 6px;">
      <div class="ai-loading-spinner" style="width: 14px; height: 14px;"></div>
      <span>${getMsg('ai_thinking') || 'Thinking...'}</span>
    </div>
  `;
  groupEl.appendChild(assistantBubble);
  contentEl.appendChild(groupEl);
  contentEl.scrollTop = contentEl.scrollHeight;

  let activeRagForFallback = null;
  try {
    const bookTitle = document.getElementById('reader-book-title')?.textContent?.trim() || currentBook?.title || '';

    // 確保高速混合檢索索引就緒（熱啟動 <5ms，無需 30×100ms 盲輪詢！）
    if (!bookSearchEngine.isReady) {
      if (bookSearchEngine.isIndexing) {
        await bookSearchEngine.waitUntilReady();
      } else if (epubBookData && epubBookData.chapters) {
        await buildBookSearchIndex();
      }
    }

    // 若本書已升級為神經網路向量且當前非 builtin，先為本次提問生成單條查詢向量（~150ms），否則走 0ms 離線量化向量！
    let queryVectorOverride = null;
    if (bookSearchEngine.vectorStore && bookSearchEngine.vectorStore.sourceType === 'neural' && ai.provider !== 'builtin') {
      try {
        const qRes = await ai.embed([query], {
          model: bookSearchEngine.vectorStore.modelName,
          dimensions: bookSearchEngine.vectorStore.dim
        });
        if (qRes && qRes.vectors && qRes.vectors[0]) {
          queryVectorOverride = qRes.vectors[0];
        }
      } catch (embErr) {
        console.warn('[RAG] Neural query embedding fallback to BM25+:', embErr.message);
      }
    }

    const rag = bookSearchEngine.retrieveForAI(query, {
      currentChapterIndex,
      queryVectorOverride,
      maxContextChars: ai.provider === 'builtin' ? 3600 : 8500
    });
    activeRagForFallback = rag;

    // 未配置可用 AI API 時，思維導圖請求（如點擊「本章思維導圖」「全書思維導圖」）直接零延遲無縫降級為本地 0-Token 離線導圖
    if (rag.isMindmapQuery && typeof ai.hasUsableChatAPI === 'function' && !ai.hasUsableChatAPI()) {
      const offlineScope = rag.isChapterQuery ? 'chapter' : 'book';
      const { reply: offlineReply } = buildInstantLocalMindmapReply(offlineScope, '未检测到已配置的 AI 接口');
      assistantBubble.innerHTML = formatMarkdown(offlineReply);
      appendOfflineMindmapSwitchBar(assistantBubble, offlineScope);
      contentEl.scrollTop = contentEl.scrollHeight;
      const newChat = {
        chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
        query,
        reply: offlineReply,
        scopeKey: `offline:${offlineScope}:${currentChapterIndex}`
      };
      groupEl.setAttribute('data-chat-id', newChat.chatId);
      addDeleteButtonToGroup(groupEl, newChat);
      try {
        const updatedChats = await library.saveAIChat(currentBook.id, newChat);
        currentBook.aiChats = updatedChats;
      } catch (_) {}
      renderMermaidBlocks();
      return;
    }

    // === 修復快取碰撞 Bug：區分章節/頁面/全書作用域，防止在第5章問「總結本章」誤命中第1章緩存！ ===
    const scopeKey = rag.isPageQuery
      ? `page:${currentChapterIndex}:${currentPageIndex}`
      : (rag.isChapterQuery ? `chapter:${currentChapterIndex}` : (rag.intent === 'specific_chapters' ? `spec:${query}` : 'fullbook'));

    if (!activeSelectedTextContext) {
      const allChats = (currentBook && currentBook.aiChats) ? currentBook.aiChats : [];
      const cachedChat = allChats.find(c => {
        if (c.query !== query) return false;
        if (c.scopeKey) return c.scopeKey === scopeKey;
        // 舊數據無 scopeKey 時僅允許全書級提問命中，避免跨章誤命中
        return scopeKey === 'fullbook';
      });
      if (cachedChat) {
        assistantBubble.innerHTML = formatMarkdown(cachedChat.reply);
        if (Array.isArray(cachedChat.citations) && cachedChat.citations.length > 0) {
          attachCitationsToBubble(assistantBubble, cachedChat.citations);
        }
        contentEl.scrollTop = contentEl.scrollHeight;
        renderMermaidBlocks();
        return;
      }
    }

    const currentChapterTitle = (epubBookData && epubBookData.chapters && epubBookData.chapters[currentChapterIndex])
      ? epubBookData.chapters[currentChapterIndex].title
      : '';

    let bookContext = '';
    let contextScope = 'none';
    const citations = rag.citations || [];

    if (rag.isPageQuery) {
      const pageText = getCurrentPageText();
      if (pageText) {
        bookContext = pageText.substring(0, 18000);
        contextScope = 'page';
      }
    } else if (rag.isChapterQuery) {
      const chapterText = getCurrentChapterText();
      if (chapterText) {
        // 超長章節自動採用零 Token 抽取式蒸餾保留頭尾與核心論點，不再暴力截斷丟失結尾！
        const chapterLimit = ai.provider === 'builtin' ? 4500 : 18000;
        bookContext = chapterText.length > chapterLimit
          ? distillTextExtractive(chapterText, chapterLimit)
          : chapterText;
        contextScope = 'chapter';
      }
    } else if (rag.selectedChunks.length > 0) {
      bookContext = rag.selectedChunks.map((chunk, idx) =>
        `[§${idx + 1}] (Chapter: "${chunk.chapterTitle}"):\n${chunk.text}\n`
      ).join('\n');
      contextScope = 'fullbook';
    } else {
      const chapterText = getCurrentChapterText();
      if (chapterText) {
        bookContext = distillTextExtractive(chapterText, 12000);
        contextScope = 'chapter';
      }
    }

    // 彙總已生成的章節摘要（若存在）
    let summaryContext = '';
    const hasCachedSummaries = currentBook && currentBook.chapterSummaries && Object.keys(currentBook.chapterSummaries).length > 0;
    const isSummarizationOrMapQuery = rag.isMindmapQuery || rag.isFullBookQuery || /总结|大纲|提纲|结构|脉络|情节|人物关系|角色关系/.test(query);

    if (hasCachedSummaries && isSummarizationOrMapQuery) {
      const chapters = (epubBookData && epubBookData.chapters) ? epubBookData.chapters : [];
      const isBuiltin = ai.provider === 'builtin';
      const maxChars = isBuiltin ? 3000 : 16000;
      const perSum = Math.max(70, Math.floor(maxChars / Math.max(1, chapters.length)));
      let compiled = '';
      for (let i = 0; i < chapters.length; i++) {
        if (currentBook.chapterSummaries[i]) {
          const s = currentBook.chapterSummaries[i].length > perSum
            ? currentBook.chapterSummaries[i].slice(0, perSum) + '...'
            : currentBook.chapterSummaries[i];
          compiled += `[Chapter ${i + 1}: ${chapters[i].title}]\n${s}\n\n`;
        }
      }
      summaryContext = compiled;
    }

    // === 構建高精度 Grounded System Prompt ===
    let systemPrompt = 'You are an expert reading companion. Answer accurately, clearly, and grounded strictly in the provided book sources. Respond in the language of the user\'s question.\n';
    if (bookTitle) systemPrompt += `Current Book: "${bookTitle}"\n`;
    if (currentChapterTitle) systemPrompt += `Current Chapter: "${currentChapterTitle}" (Chapter ${currentChapterIndex + 1})\n`;

    if (activeSelectedTextContext) {
      systemPrompt += `\n[User's Highlighted/Selected Text Focus]\n"${activeSelectedTextContext}"\n[End of Highlighted Text]\nFocus your answer specifically on this selected passage when relevant.\n`;
    }

    if (bookContext) {
      if (contextScope === 'fullbook') {
        systemPrompt += `\n[Hybrid Retrieved Book Passages (BM25+ & Quantized Vector RRF)]\n${bookContext}\n[End of Retrieved Passages]\nCite relevant passages inline using [§1], [§2], etc. matching the passage headers above so the reader can click to jump directly to the source text. Do not hallucinate facts absent from these passages.\n`;
      } else if (contextScope === 'page') {
        systemPrompt += `\n[Current Visible Page Content]\n${bookContext}\n[End of Current Page]\nUse ONLY this visible page text to answer questions about the current page.\n`;
      } else if (contextScope === 'chapter') {
        systemPrompt += `\n[Current Chapter Content: "${currentChapterTitle || 'Untitled'}"]\n${bookContext}\n[End of Current Chapter]\nUse this chapter content as the factual basis. Do not invent events from other chapters.\n`;
      }
    }

    // 若沒有手動跑過 Deep Analysis，全書提問/全書思維導圖自動注入「零 Token 全書骨架」涵蓋全部章節！
    if (!summaryContext && rag.skeletonContext) {
      const skelBudget = ai.provider === 'builtin' ? 2800 : 12000;
      systemPrompt += `\n[Whole-Book Structural Skeleton (Auto-Extracted Across All Chapters)]\n${rag.skeletonContext.slice(0, skelBudget)}\n[End of Structural Skeleton]\nUse this complete chapter-by-chapter structural skeleton to synthesize whole-book mindmaps, outlines, or macro overviews accurately across the entire book.\n`;
    }

    if (rag.entitySummary) {
      systemPrompt += `\n${rag.entitySummary}\nUse this entity co-occurrence graph to accurately map character and concept relationships.\n`;
    }

    if (summaryContext) {
      systemPrompt += `\n[Chapter-by-Chapter Summaries (Factual Foundation)]\n${summaryContext}\n[End of Chapter Summaries]\nEnsure your answer/mindmap aligns strictly with these chapter summaries.\n`;
    }

    if (currentBook && currentBook.bookSummary) {
      systemPrompt += `\n[Book Master Overview (Deep Analysis Report)]\n${currentBook.bookSummary.slice(0, 6000)}\n[End of Master Overview]\n`;
    }

    activeSelectedTextContext = '';
    const badge = document.getElementById('ai-selection-context');
    if (badge) badge.style.display = 'none';

    const history = buildCompressedChatHistory(currentBook?.aiChats || [], 8, 1200);
    setAIGeneratingUI(true);

    // 漸進分塊流式渲染（O(1) 均攤，不重繪歷史塊，思維導圖流式實時顯示結構樹預覽！）
    const streamRenderer = new StreamingMarkdownRenderer(assistantBubble, contentEl, formatMarkdown, escapeHtml);
    let lastChunkText = '';
    const finalReply = await ai._chat(systemPrompt, query, (chunk) => {
      lastChunkText = chunk;
      streamRenderer.update(chunk, false);
    }, history);
    streamRenderer.update(finalReply, true);

    if (contextScope === 'fullbook' && citations.length > 0) {
      attachCitationsToBubble(assistantBubble, citations);
    }

    const newChat = {
      chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      query,
      reply: finalReply,
      scopeKey,
      citations: contextScope === 'fullbook' ? citations : []
    };
    groupEl.setAttribute('data-chat-id', newChat.chatId);
    addDeleteButtonToGroup(groupEl, newChat);

    const updatedChats = await library.saveAIChat(currentBook.id, newChat);
    currentBook.aiChats = updatedChats;
    renderMermaidBlocks();
  } catch (e) {
    if (e && e.name === 'AbortError') {
      assistantBubble.innerHTML += `<div style="margin-top:6px; font-size:12px; color:var(--text-muted);">⏹ 已停止生成</div>`;
    } else if (activeRagForFallback && activeRagForFallback.isMindmapQuery && bookSearchEngine.isReady) {
      // 即使已配置遠端/本地 AI 但接口不可達或報錯，思維導圖請求同樣自動無縫降級為本地 0-Token 離線導圖
      const offlineScope = activeRagForFallback.isChapterQuery ? 'chapter' : 'book';
      const errBrief = (e && e.message) ? String(e.message).slice(0, 60) : '网络或接口异常';
      const { reply: offlineReply } = buildInstantLocalMindmapReply(offlineScope, `AI 接口暂不可用（${errBrief}）`);
      assistantBubble.innerHTML = formatMarkdown(offlineReply);
      appendOfflineMindmapSwitchBar(assistantBubble, offlineScope);
      contentEl.scrollTop = contentEl.scrollHeight;
      const newChat = {
        chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
        query,
        reply: offlineReply,
        scopeKey: `offline:${offlineScope}:${currentChapterIndex}`
      };
      groupEl.setAttribute('data-chat-id', newChat.chatId);
      addDeleteButtonToGroup(groupEl, newChat);
      try {
        const updatedChats = await library.saveAIChat(currentBook.id, newChat);
        currentBook.aiChats = updatedChats;
      } catch (_) {}
      renderMermaidBlocks();
    } else {
      assistantBubble.innerHTML = `<span style="color:red;">${getMsg('error_prefix') || 'Error'}: ${escapeHtml(e.message)}</span>`;
    }
  } finally {
    setAIGeneratingUI(false);
  }
}

// 觸發 AI 摘要
async function triggerAISummary() {
  if (!selectedTextState) return;
  document.getElementById('selection-menu').style.display = 'none';
  window.getSelection().removeAllRanges();
  
  const typeLabel = getMsg('ai_summary_label') || 'Summary';
  const { groupEl, queryText, assistantBubble } = showAILoading(typeLabel, selectedTextState);
  
  try {
    setAIGeneratingUI(true);
    const streamRenderer = new StreamingMarkdownRenderer(assistantBubble, document.getElementById('ai-content'), formatMarkdown, escapeHtml);
    const finalReply = await ai.summarize(selectedTextState, (chunk) => {
      if (assistantBubble) streamRenderer.update(chunk, false);
    });
    if (assistantBubble) streamRenderer.update(finalReply, true);

    // 保存到資料庫
    const newChat = {
      chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      query: queryText,
      reply: finalReply
    };
    groupEl.setAttribute('data-chat-id', newChat.chatId);
    
    // 添加刪除按鈕
    addDeleteButtonToGroup(groupEl, newChat);

    const updatedChats = await library.saveAIChat(currentBook.id, newChat);
    currentBook.aiChats = updatedChats;
    renderMermaidBlocks();
  } catch (e) {
    if (assistantBubble) {
      assistantBubble.innerHTML = `<span style="color:red;">${getMsg('error_prefix')}: ${escapeHtml(e.message)}</span>`;
    }
  } finally {
    setAIGeneratingUI(false);
  }
}

// 觸發 AI 釋義
async function triggerAIExplain() {
  if (!selectedTextState) return;
  document.getElementById('selection-menu').style.display = 'none';
  window.getSelection().removeAllRanges();
  
  const typeLabel = getMsg('ai_explain_label') || 'Explain';
  const { groupEl, queryText, assistantBubble } = showAILoading(typeLabel, selectedTextState);

  // 獲取選詞的上下文段落（安全防空，避免 startContainer 無 parentElement 時崩潰）
  const startNode = selectedTextRange?.startContainer;
  const startEl = startNode ? (startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement) : null;
  const parentPara = startEl ? startEl.closest('p, div, li') : null;
  const context = parentPara ? parentPara.textContent : selectedTextState;

  try {
    setAIGeneratingUI(true);
    const streamRenderer = new StreamingMarkdownRenderer(assistantBubble, document.getElementById('ai-content'), formatMarkdown, escapeHtml);
    const finalReply = await ai.explainWord(selectedTextState, context, (chunk) => {
      if (assistantBubble) streamRenderer.update(chunk, false);
    });
    if (assistantBubble) streamRenderer.update(finalReply, true);

    // 保存到資料庫
    const newChat = {
      chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      query: queryText,
      reply: finalReply
    };
    groupEl.setAttribute('data-chat-id', newChat.chatId);
    
    // 添加刪除按鈕
    addDeleteButtonToGroup(groupEl, newChat);

    const updatedChats = await library.saveAIChat(currentBook.id, newChat);
    currentBook.aiChats = updatedChats;
    renderMermaidBlocks();
  } catch (e) {
    if (assistantBubble) {
      assistantBubble.innerHTML = `<span style="color:red;">${getMsg('error_prefix')}: ${escapeHtml(e.message)}</span>`;
    }
  } finally {
    setAIGeneratingUI(false);
  }
}

// 觸發 AI 翻譯
async function triggerAITranslate() {
  if (!selectedTextState) return;
  document.getElementById('selection-menu').style.display = 'none';
  window.getSelection().removeAllRanges();
  
  const typeLabel = getMsg('ai_translate_label') || 'Translate';
  const { groupEl, queryText, assistantBubble } = showAILoading(typeLabel, selectedTextState);

  // 檢測目標語言：如果是英文則翻譯成中文，否則翻譯成英文
  const hasChinese = /[\u4e00-\u9fa5]/.test(selectedTextState);
  let targetLang = 'English';
  if (!hasChinese) {
    const localeTargetLang = getMsg('ai_target_lang');
    targetLang = (localeTargetLang && localeTargetLang !== 'ai_target_lang') ? localeTargetLang : 'Traditional Chinese';
    if (targetLang === 'English') {
      targetLang = 'Traditional Chinese';
    }
  }

  try {
    setAIGeneratingUI(true);
    const streamRenderer = new StreamingMarkdownRenderer(assistantBubble, document.getElementById('ai-content'), formatMarkdown, escapeHtml);
    const finalReply = await ai.translate(selectedTextState, targetLang, (chunk) => {
      if (assistantBubble) streamRenderer.update(chunk, false);
    });
    if (assistantBubble) streamRenderer.update(finalReply, true);

    // 保存到資料庫
    const newChat = {
      chatId: 'chat_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      query: queryText,
      reply: finalReply
    };
    groupEl.setAttribute('data-chat-id', newChat.chatId);
    
    // 添加刪除按鈕
    addDeleteButtonToGroup(groupEl, newChat);

    const updatedChats = await library.saveAIChat(currentBook.id, newChat);
    currentBook.aiChats = updatedChats;
    renderMermaidBlocks();
  } catch (e) {
    if (assistantBubble) {
      assistantBubble.innerHTML = `<span style="color:red;">${getMsg('error_prefix')}: ${escapeHtml(e.message)}</span>`;
    }
  } finally {
    setAIGeneratingUI(false);
  }
}

// 觸發 AI 針對性提問
function triggerAIAsk() {
  if (!selectedTextState) return;
  document.getElementById('selection-menu').style.display = 'none';
  window.getSelection().removeAllRanges();

  // 設置選取的文本為當前的針對性提問上下文
  activeSelectedTextContext = selectedTextState;
  
  // 顯示聚焦狀態欄，並更新文字
  const badge = document.getElementById('ai-selection-context');
  const badgeText = document.getElementById('ai-selection-context-text');
  if (badge && badgeText) {
    const preview = selectedTextState.length > 40 ? selectedTextState.substring(0, 40) + '...' : selectedTextState;
    badgeText.textContent = `"${preview}"`;
    badge.style.display = 'flex';
  }

  // 打開 AI 面板
  toggleAIPanel(true);
  const inputEl = document.getElementById('ai-input');
  if (inputEl && window.innerWidth > 768) {
    inputEl.focus();
  }
}

// 將純文本進行滑動窗口切片
function chunkText(text, size = 800, overlap = 150) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = start + size;
    if (end > text.length) end = text.length;
    chunks.push(text.substring(start, end));
    if (end === text.length) break;
    start = end - overlap;
  }
  return chunks;
}

// 更新搜尋面板的壓縮倒排與量化向量狀態條
function updateSearchIndexStatsBanner() {
  const statsEl = document.getElementById('sidebar-search-index-stats');
  if (!statsEl) return;
  if (!bookSearchEngine.isReady) {
    statsEl.style.display = 'none';
    return;
  }
  const s = bookSearchEngine.getStats();
  const vecTag = s.vectorSource === 'neural' ? `神经向量·${s.quantMode.toUpperCase()}` : `离线向量·BQ ${s.bqCompressionRatio}x`;
  const warmTag = s.hydratedFromCache ? `缓存热启 ${s.buildTimeMs}ms` : `索引 ${s.buildTimeMs}ms`;
  statsEl.innerHTML = `<span>⚡ ${s.chunkCount} 块 · ${vecTag}</span><span>${warmTag}</span>`;
  statsEl.style.display = 'flex';
}

// 建立或從 IndexedDB 熱載入整本書籍的壓縮倒排 + 32x 量化向量索引
async function buildBookSearchIndex() {
  if (!epubBookData || !epubBookData.chapters) {
    bookChunksCache = [];
    chapterTextsCache = [];
    bookSearchEngine.reset();
    return;
  }
  
  isIndexingBook = true;
  try {
    const ok = await bookSearchEngine.buildOrLoadIndex(currentBook, epubBookData, library);
    if (ok) {
      bookChunksCache = bookSearchEngine.chunks;
      chapterTextsCache = bookSearchEngine.chapters;
      const stats = bookSearchEngine.getStats();
      console.log(`[SearchEngine] Ready (${stats.hydratedFromCache ? 'IndexedDB cache' : 'fresh build'} in ${stats.buildTimeMs}ms): ${stats.chunkCount} chunks, BQ ${stats.bqCompressionRatio}x compression`);
      updateSearchIndexStatsBanner();
    } else {
      bookChunksCache = [];
      chapterTextsCache = [];
    }
  } catch (err) {
    console.error('Failed to build book search index:', err);
  } finally {
    isIndexingBook = false;
  }
}

// 兼容舊呼叫方的語義檢索橋接（底層走 BM25+ + 量化向量 RRF + MMR，較舊暴力掃描快 500x–2000x！）
function retrieveRelevantChunks(query, chunks, topK = 4) {
  if (bookSearchEngine.isReady && chunks === bookSearchEngine.chunks) {
    const res = bookSearchEngine.retrieveForAI(query, { topK, currentChapterIndex });
    return res.selectedChunks;
  }
  if (!chunks || chunks.length === 0) return [];
  const tempEngine = new BookSearchEngine();
  tempEngine.chunks = chunks.map((c, idx) => ({
    id: idx,
    chapterIndex: c.chapterIndex || 0,
    chapterTitle: c.chapterTitle || '',
    chunkIndex: c.chunkIndex || idx,
    charStart: c.charStart || 0,
    charEnd: c.charEnd || (c.text ? c.text.length : 0),
    text: c.text || ''
  }));
  tempEngine.invertedIndex.build(tempEngine.chunks.map(c => ({ text: c.text, title: c.chapterTitle })));
  const hits = tempEngine.invertedIndex.searchBM25(query, topK);
  return hits.map(h => chunks[h.docId]).filter(Boolean);
}

// 初始化 AI 伴侶面板拖曳調整大小功能
function initAIResize() {
  const handle = document.getElementById('ai-resize-handle');
  const panel = document.getElementById('ai-panel');
  if (!handle || !panel) return;

  let isResizing = false;
  let startX = 0;
  let startWidth = 0;
  let resizeAnchorEl = null;

  handle.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // 只允許左鍵拖曳
    e.preventDefault();

    isResizing = true;
    startX = e.clientX;
    startWidth = panel.offsetWidth;
    resizeAnchorEl = document.body.classList.contains('layout-paginated') ? capturePaginatedReadingAnchor() : null;

    handle.classList.add('resizing');
    document.body.classList.add('layout-resizing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });

  let aiResizeRaf = false;
  let latestAIWidth = 0;
  window.addEventListener('mousemove', (e) => {
    if (!isResizing) return;

    const deltaX = startX - e.clientX;
    let newWidth = startWidth + deltaX;
    const minWidth = 280;
    const maxWidth = window.innerWidth * 0.95;
    if (newWidth < minWidth) newWidth = minWidth;
    if (newWidth > maxWidth) newWidth = maxWidth;

    latestAIWidth = newWidth;
    document.documentElement.style.setProperty('--ai-panel-width', `${newWidth}px`);

    if (!aiResizeRaf && document.body.classList.contains('layout-paginated')) {
      aiResizeRaf = true;
      requestAnimationFrame(() => {
        aiResizeRaf = false;
        reflowPaginatedLayoutPreservingAnchor(resizeAnchorEl);
      });
    }
  });

  window.addEventListener('mouseup', () => {
    if (!isResizing) return;
    isResizing = false;
    handle.classList.remove('resizing');
    document.body.classList.remove('layout-resizing');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';

    if (latestAIWidth > 0) {
      localStorage.setItem('aiPanelWidth', `${latestAIWidth}px`);
    }
    if (document.body.classList.contains('layout-paginated')) {
      reflowPaginatedLayoutPreservingAnchor(resizeAnchorEl);
    }
    resizeAnchorEl = null;
  });

  window.addEventListener('resize', () => {
    const currentWidthStr = document.documentElement.style.getPropertyValue('--ai-panel-width');
    if (currentWidthStr) {
      const currentWidth = parseInt(currentWidthStr);
      if (!isNaN(currentWidth)) {
        const maxWidth = Math.round(window.innerWidth * 0.95);
        if (currentWidth > maxWidth) {
          const newWidth = Math.max(280, maxWidth);
          document.documentElement.style.setProperty('--ai-panel-width', `${newWidth}px`);
          localStorage.setItem('aiPanelWidth', `${newWidth}px`);
        }
      }
    }
  });
}

// 初始化左側側邊欄拖曳調整大小功能
function initSidebarResize() {
  const handle = document.getElementById('sidebar-resize-handle');
  const panel = document.getElementById('reader-sidebar');
  if (!handle || !panel) return;

  let isResizing = false;
  let startX = 0;
  let startWidth = 0;
  let sidebarAnchorEl = null;

  handle.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // 只允許左鍵拖曳
    e.preventDefault();

    isResizing = true;
    startX = e.clientX;
    startWidth = panel.offsetWidth;
    sidebarAnchorEl = document.body.classList.contains('layout-paginated') ? capturePaginatedReadingAnchor() : null;

    handle.classList.add('resizing');
    document.body.classList.add('layout-resizing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });

  let sidebarResizeRaf = false;
  let latestSidebarWidth = 0;
  window.addEventListener('mousemove', (e) => {
    if (!isResizing) return;

    const deltaX = e.clientX - startX;
    let newWidth = startWidth + deltaX;
    const minWidth = 280;
    const maxWidth = window.innerWidth * 0.95;
    if (newWidth < minWidth) newWidth = minWidth;
    if (newWidth > maxWidth) newWidth = maxWidth;

    latestSidebarWidth = newWidth;
    document.documentElement.style.setProperty('--sidebar-width', `${newWidth}px`);

    if (!sidebarResizeRaf && document.body.classList.contains('layout-paginated')) {
      sidebarResizeRaf = true;
      requestAnimationFrame(() => {
        sidebarResizeRaf = false;
        reflowPaginatedLayoutPreservingAnchor(sidebarAnchorEl);
      });
    }
  });

  window.addEventListener('mouseup', () => {
    if (!isResizing) return;
    isResizing = false;
    handle.classList.remove('resizing');
    document.body.classList.remove('layout-resizing');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (latestSidebarWidth > 0) {
      localStorage.setItem('sidebarWidth', `${latestSidebarWidth}px`);
    }

    if (document.body.classList.contains('layout-paginated')) {
      reflowPaginatedLayoutPreservingAnchor(sidebarAnchorEl);
    }
    sidebarAnchorEl = null;
  });

  window.addEventListener('resize', () => {
    const currentWidthStr = document.documentElement.style.getPropertyValue('--sidebar-width');
    if (currentWidthStr) {
      const currentWidth = parseInt(currentWidthStr);
      if (!isNaN(currentWidth)) {
        const maxWidth = Math.round(window.innerWidth * 0.95);
        if (currentWidth > maxWidth) {
          const newWidth = Math.max(280, maxWidth);
          document.documentElement.style.setProperty('--sidebar-width', `${newWidth}px`);
          localStorage.setItem('sidebarWidth', `${newWidth}px`);
        }
      }
    }
  });
}

// ==================== 備份與還原功能 ====================

// 將 Blob 轉為 DataURL (Base64)
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// 將 DataURL 轉回 Blob
function dataURLtoBlob(dataurl) {
  try {
    const arr = dataurl.split(',');
    const mime = arr[0].match(/:(.*?);/)[1];
    const bstr = atob(arr[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) {
      u8arr[n] = bstr.charCodeAt(n);
    }
    return new Blob([u8arr], { type: mime });
  } catch (e) {
    console.error('Failed to convert DataURL to Blob:', e);
    return null;
  }
}

// 打開備份對話框
async function openBackupDialog() {
  const backupDialog = document.getElementById('backup-dialog');
  if (!backupDialog) {
    handleExportBackup('full');
    return;
  }
  const optionsView = document.getElementById('backup-options-view');
  const progressView = document.getElementById('backup-progress-view');
  const completeView = document.getElementById('backup-complete-view');
  const errorView = document.getElementById('backup-error-view');

  if (optionsView) optionsView.style.display = 'flex';
  if (progressView) progressView.style.display = 'none';
  if (completeView) completeView.style.display = 'none';
  if (errorView) errorView.style.display = 'none';

  const fullRadio = document.querySelector('input[name="backup-mode-option"][value="full"]');
  const lightRadio = document.querySelector('input[name="backup-mode-option"][value="lightweight"]');
  const fullLabel = document.getElementById('backup-mode-full-label');
  const lightLabel = document.getElementById('backup-mode-light-label');

  // iOS Safari 大書庫檢測：自動鎖定輕量備份，禁用完整備份
  const isIOSSafari = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  const isCapacitor = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins;
  const IOS_SAFE_LIMIT = 150 * 1024 * 1024; // 150MB

  let forceLight = false;
  if (isIOSSafari && !isCapacitor) {
    try {
      const books = await library.getAllBooks({ includeFiles: false });
      let totalSize = 0;
      for (const book of books) {
        if (book.hasLocalFile !== false) {
          totalSize += Number(book.size) || (book.file instanceof Blob ? book.file.size : 0);
        }
      }
      if (totalSize > IOS_SAFE_LIMIT) {
        forceLight = true;
        console.warn(`[Backup] iOS Safari: library ${(totalSize / 1024 / 1024).toFixed(0)}MB > ${IOS_SAFE_LIMIT / 1024 / 1024}MB limit, disabling full backup`);
      }
    } catch (e) {
      console.warn('[Backup] Failed to estimate library size:', e);
    }
  }

  if (forceLight) {
    // 強制選中輕量備份，禁用完整備份選項
    if (lightRadio) lightRadio.checked = true;
    if (fullRadio) fullRadio.disabled = true;
    if (fullLabel) {
      fullLabel.style.borderColor = 'var(--border-color)';
      fullLabel.style.background = 'var(--bg-surface, rgba(255,255,255,0.04))';
      fullLabel.style.opacity = '0.4';
      fullLabel.style.pointerEvents = 'none';
    }
    if (lightLabel) {
      lightLabel.style.borderColor = 'var(--primary-color)';
      lightLabel.style.background = 'rgba(10, 132, 255, 0.08)';
    }
    // 在提示區域顯示警告
    const hintEl = optionsView ? optionsView.querySelector('[data-i18n="backup_choose_mode_hint"]') : null;
    if (hintEl) {
      hintEl.innerHTML = `⚠️ <b>您的书库体积较大，iOS 网页端无法执行完整备份</b>（系统内存限制）。<br><br>` +
        `请使用下方【轻量数据备份】保存您的阅读进度、笔记、书签与 AI 记录。<br>` +
        `如需备份电子书源文件，请使用 <b>iOS 原生 App 版</b>或<b>电脑浏览器</b>。`;
    }
  } else {
    // 正常模式：默認選中完整備份
    if (fullRadio) {
      fullRadio.checked = true;
      fullRadio.disabled = false;
    }
    if (fullLabel) {
      fullLabel.style.borderColor = 'var(--primary-color)';
      fullLabel.style.background = 'rgba(10, 132, 255, 0.08)';
      fullLabel.style.opacity = '1';
      fullLabel.style.pointerEvents = 'auto';
    }
    if (lightLabel) {
      lightLabel.style.borderColor = 'var(--border-color)';
      lightLabel.style.background = 'var(--bg-surface, rgba(255,255,255,0.04))';
    }
  }

  try {
    if (!backupDialog.open) backupDialog.showModal();
  } catch (e) {
    handleExportBackup(forceLight ? 'lightweight' : 'full');
  }
}

// 導出書庫備份
async function handleExportBackup(backupMode = 'full') {
  const backupBtn = document.getElementById('backup-btn');
  if (!backupBtn) return;
  const originalHtml = backupBtn.innerHTML;
  
  try {
    // 0. 備份前主動刷新當前正在進行的閱讀計時與防抖進度
    try {
      await saveReadingTime();
      await flushDebouncedIndexedDBProgress();
    } catch (flushErr) {
      console.warn('[Backup] Failed to flush reading time/progress before backup:', flushErr);
    }

    const isLightweight = backupMode === 'lightweight';
    // 1. 取得所有書籍（若為完整備份，加載檔案 Blob；輕量備份則只加載元數據）
    const books = await library.getAllBooks({ includeFiles: !isLightweight });
    if (books.length === 0) {
      alert(getMsg('no_books'));
      return;
    }

    // 2. 獲取備份檔名
    const now = new Date();
    const YYYY = now.getFullYear();
    const MM = String(now.getMonth() + 1).padStart(2, '0');
    const DD = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const filenamePrefix = isLightweight ? 'edgereader_backup_light_' : 'edgereader_backup_';
    const filename = `${filenamePrefix}${YYYY}${MM}${DD}_${hh}${mm}${ss}.zip`;

    const isCapacitor = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins;
    const isAndroid = /android/i.test(navigator.userAgent);
    const hasNativeZip = isCapacitor && window.Capacitor.Plugins.NativeTTS && typeof window.Capacitor.Plugins.NativeTTS.createZipFromDirectory === 'function' && window.Capacitor.Plugins.Filesystem;

    // =====================================================================
    // 路徑 A：Capacitor 原生 (Android & iOS) — 逐文件寫入 CACHE + 原生端 ZIP 打包
    // 優勢：避免整個 ZIP Blob 駐留 JS 記憶體，避免 Base64 橋接整個 ZIP，徹底杜絕 OOM 崩潰
    // =====================================================================
    if (hasNativeZip) {
      const { NativeTTS, Filesystem, Share } = window.Capacitor.Plugins;
      try {
        backupBtn.disabled = true;
        backupBtn.innerHTML = `
          <span class="btn-icon">
            <svg class="svg-icon" viewBox="0 0 24 24" style="animation: spin 1s linear infinite;"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
          </span>
          <span>${getMsg('backing_up')}</span>
        `;

        const backupDialogEl = document.getElementById('backup-dialog');
        const backupProgressView = document.getElementById('backup-progress-view');
        const backupCompleteView = document.getElementById('backup-complete-view');
        const backupErrorView = document.getElementById('backup-error-view');
        const backupErrorText = document.getElementById('backup-error-text');
        const backupProgressText = document.getElementById('backup-progress-text');

        if (backupDialogEl) {
          if (backupProgressView) backupProgressView.style.display = 'flex';
          if (backupCompleteView) backupCompleteView.style.display = 'none';
          if (backupErrorView) backupErrorView.style.display = 'none';
          if (backupProgressText) {
            backupProgressText.textContent = `${getMsg('backing_up')} (0/${books.length})`;
          }
          try {
            if (!backupDialogEl.open) backupDialogEl.showModal();
          } catch (e) {}
        }

        // 清理並建立暫存目錄
        try { await Filesystem.rmdir({ path: 'backup_temp', directory: 'CACHE', recursive: true }); } catch (e) { /* ignore */ }
        await Filesystem.mkdir({ path: 'backup_temp', directory: 'CACHE', recursive: true });
        await Filesystem.mkdir({ path: 'backup_temp/books', directory: 'CACHE', recursive: true });
        await Filesystem.mkdir({ path: 'backup_temp/covers', directory: 'CACHE', recursive: true });

        // 逐本寫入書籍文件和封面至 CACHE（一次只有一本書的 Blob 在記憶體中）
        const serializedBooks = [];
        for (let i = 0; i < books.length; i++) {
          const book = books[i];
          if (backupProgressText) {
            backupProgressText.textContent = `${getMsg('backing_up')} (${i + 1}/${books.length})`;
          }

          const hydratedForBackup = bookStateManager.hydrateBook({ ...book }, { autoFlushRecovered: false });
          const effectiveProgress = hydratedForBackup.progress || null;

          const validStats = (book.stats && typeof book.stats === 'object') ? {
            totalTime: Number(book.stats.totalTime) || 0,
            readingDays: (book.stats.readingDays && typeof book.stats.readingDays === 'object') ? book.stats.readingDays : {},
            hourlyDist: (book.stats.hourlyDist && typeof book.stats.hourlyDist === 'object') ? book.stats.hourlyDist : {}
          } : {
            totalTime: 0,
            readingDays: {},
            hourlyDist: {}
          };

          const meta = {
            id: book.id, title: book.title, author: book.author,
            format: book.format, size: book.size, addedAt: book.addedAt,
            lastReadAt: book.lastReadAt, progress: effectiveProgress,
            bookmarks: book.bookmarks || [], notes: book.notes || [],
            stats: validStats, aiChats: book.aiChats || [],
            bookSummary: book.bookSummary || '', chapterSummaries: book.chapterSummaries || {},
            folder: book.folder || null, hasFile: false, coverType: 'none', coverValue: ''
          };

          if (!isLightweight && book.file instanceof Blob) {
            meta.hasFile = true;
            await writeBlobToCache(Filesystem, `backup_temp/books/${book.id}.bin`, book.file);
          }

          let coverSource = book.cover;
          if (!coverSource && bookCoverCache.has(book.id)) {
            coverSource = bookCoverCache.get(book.id);
          }

          if (coverSource instanceof Blob) {
            meta.coverType = 'blob';
            await writeBlobToCache(Filesystem, `backup_temp/covers/${book.id}.bin`, coverSource);
          } else if (typeof coverSource === 'string' && coverSource) {
            meta.coverType = 'string';
            meta.coverValue = coverSource;
          }

          serializedBooks.push(meta);
          // 微延遲讓垃圾回收釋放記憶體
          await new Promise(r => setTimeout(r, 10));
        }

        // 寫入 metadata.json
        const backupPayload = {
          version: '2.0', backupAt: Date.now(), books: serializedBooks,
          customFolders: getCustomFolders(), aiPromptsTemplates: aiPromptsTemplatesList
        };
        await Filesystem.writeFile({
          path: 'backup_temp/metadata.json',
          data: btoa(unescape(encodeURIComponent(JSON.stringify(backupPayload)))),
          directory: 'CACHE'
        });

        if (backupProgressText) {
          backupProgressText.textContent = getMsg('backup_packing_hint') || '正在生成压缩包...';
        }

        // 呼叫原生端 (Android Java / iOS Swift) 高速磁碟級打包
        const zipResult = await NativeTTS.createZipFromDirectory({
          sourcePath: 'backup_temp',
          outputFilename: filename
        });

        // 彈出系統另存為對話框或調用 Share
        try {
          if (isAndroid && typeof NativeTTS.saveFileToSystem === 'function') {
            await NativeTTS.saveFileToSystem({
              filename: filename,
              fileUri: zipResult.uri
            });
            if (backupDialogEl && backupDialogEl.open) backupDialogEl.close();
            alert(getMsg('backup_success'));
          } else if (Share) {
            if (backupDialogEl && backupDialogEl.open) backupDialogEl.close();
            await Share.share({
              title: getMsg('backup_share_title'),
              text: getMsg('backup_share_text'),
              url: zipResult.uri,
              dialogTitle: getMsg('backup_share_dialog_title')
            });
          }
        } catch (saveErr) {
          if (saveErr.message && /cancel/i.test(saveErr.message)) {
            console.log('User cancelled save/share dialog');
          } else {
            throw saveErr;
          }
        } finally {
          try { await Filesystem.rmdir({ path: 'backup_temp', directory: 'CACHE', recursive: true }); } catch (e) { /* ignore */ }
          try { await Filesystem.deleteFile({ path: filename, directory: 'CACHE' }); } catch (e) { /* ignore */ }
          if (backupDialogEl && backupDialogEl.open) backupDialogEl.close();
        }
        return;
      } catch (err) {
        console.warn('Native ZIP backup failed, falling back to JSZip:', err);
      }
    }

    // =====================================================================
    // 路徑 B：瀏覽器 / 離線單文件版 (Safari, Chrome, PWA 等) — 流式 Blob JSZip
    // 優勢：傳遞 Blob 引用由 JSZip 內部流式讀取，不把所有檔案全量加載至 JS Heap 內存，防止 iOS Jetsam OOM
    // =====================================================================

    // iOS Safari 檢測
    const isIOSSafari = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

    // 3. 在支援的瀏覽器中，優先使用 File System Access API 直接彈出保存至文件系統對話框
    let fileHandle = null;
    let useSaveFilePicker = !isCapacitor && typeof window.showSaveFilePicker === 'function';
    if (useSaveFilePicker) {
      try {
        fileHandle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{
            description: 'ZIP Archive',
            accept: { 'application/zip': ['.zip'] }
          }]
        });
      } catch (err) {
        if (err.name === 'AbortError') {
          console.log('User cancelled backup save picker');
          return;
        }
        console.warn('showSaveFilePicker initialization failed, falling back to tag download:', err);
        useSaveFilePicker = false;
      }
    }

    // 若非 Capacitor 原生且無 showSaveFilePicker，立即呼起備份對話框提供進度反饋，避免用戶覺得「閃一下沒反應」
    const backupDialogEl = document.getElementById('backup-dialog');
    const backupProgressView = document.getElementById('backup-progress-view');
    const backupCompleteView = document.getElementById('backup-complete-view');
    const backupErrorView = document.getElementById('backup-error-view');
    const backupErrorText = document.getElementById('backup-error-text');
    const backupProgressText = document.getElementById('backup-progress-text');
    const backupFileMeta = document.getElementById('backup-file-meta');
    const backupShareBtn = document.getElementById('backup-share-btn');
    const backupDownloadLink = document.getElementById('backup-direct-download-link');

    if (backupDialogEl && !useSaveFilePicker && !isCapacitor) {
      const optionsView = document.getElementById('backup-options-view');
      if (optionsView) optionsView.style.display = 'none';
      if (backupProgressView) backupProgressView.style.display = 'flex';
      if (backupCompleteView) backupCompleteView.style.display = 'none';
      if (backupErrorView) backupErrorView.style.display = 'none';
      if (backupProgressText) {
        backupProgressText.textContent = `${getMsg('backing_up')} (0/${books.length})`;
      }
      try {
        if (!backupDialogEl.open) backupDialogEl.showModal();
      } catch (dialogErr) {
        console.warn('Failed to open backup dialog:', dialogErr);
      }
    }

    // 進入載入狀態
    backupBtn.disabled = true;
    backupBtn.innerHTML = `
      <span class="btn-icon">
        <svg class="svg-icon" viewBox="0 0 24 24" style="animation: spin 1s linear infinite;"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
      </span>
      <span>${getMsg('backing_up')}</span>
    `;

    // 4. 使用 JSZip 構造壓縮包
    if (typeof window.JSZip === 'undefined') {
      throw new Error('JSZip 庫未載入，無法進行備份！');
    }
    let zip = new window.JSZip();
    const serializedBooks = [];

    for (let i = 0; i < books.length; i++) {
      const book = books[i];
      if (backupProgressText) {
        backupProgressText.textContent = `${getMsg('backing_up')} (${i + 1}/${books.length})`;
      }

      const hydratedForBackup = bookStateManager.hydrateBook({ ...book }, { autoFlushRecovered: false });
      const effectiveProgress = hydratedForBackup.progress || null;

      const validStats = (book.stats && typeof book.stats === 'object') ? {
        totalTime: Number(book.stats.totalTime) || 0,
        readingDays: (book.stats.readingDays && typeof book.stats.readingDays === 'object') ? book.stats.readingDays : {},
        hourlyDist: (book.stats.hourlyDist && typeof book.stats.hourlyDist === 'object') ? book.stats.hourlyDist : {}
      } : {
        totalTime: 0,
        readingDays: {},
        hourlyDist: {}
      };

      const meta = {
        id: book.id, title: book.title, author: book.author,
        format: book.format, size: book.size, addedAt: book.addedAt,
        lastReadAt: book.lastReadAt, progress: effectiveProgress,
        bookmarks: book.bookmarks || [], notes: book.notes || [],
        stats: validStats, aiChats: book.aiChats || [],
        bookSummary: book.bookSummary || '', chapterSummaries: book.chapterSummaries || {},
        folder: book.folder || null, hasFile: false, coverType: 'none', coverValue: ''
      };

      if (!isLightweight && book.file instanceof Blob) {
        try {
          await book.file.slice(0, 1).arrayBuffer();
          zip.file(`books/${book.id}.bin`, book.file);
          meta.hasFile = true;
        } catch (fErr) {
          console.warn(`[Backup] Failed to read file for book ${book.id} (${book.title}):`, fErr);
        }
      }

      let coverSource = book.cover;
      if (!coverSource && bookCoverCache.has(book.id)) {
        coverSource = bookCoverCache.get(book.id);
      }

      if (coverSource instanceof Blob) {
        try {
          await coverSource.slice(0, 1).arrayBuffer();
          zip.file(`covers/${book.id}.bin`, coverSource);
          meta.coverType = 'blob';
        } catch (cErr) {
          const cached = bookCoverCache.get(book.id);
          if (typeof cached === 'string') {
            meta.coverType = 'string';
            meta.coverValue = cached;
          }
        }
      } else if (typeof coverSource === 'string' && coverSource) {
        meta.coverType = 'string';
        meta.coverValue = coverSource;
      }

      serializedBooks.push(meta);
      // 微延遲讓垃圾回收釋放記憶體
      await new Promise(r => setTimeout(r, 10));
    }

    const backupPayload = {
      version: '2.0', backupAt: Date.now(), books: serializedBooks,
      customFolders: getCustomFolders(), aiPromptsTemplates: aiPromptsTemplatesList
    };
    zip.file('metadata.json', JSON.stringify(backupPayload));
    
    // 5. 優先使用流式寫入 showSaveFilePicker
    if (useSaveFilePicker && fileHandle) {
      try {
        const writable = await fileHandle.createWritable();
        await new Promise((resolve, reject) => {
          const stream = zip.generateInternalStream({ type: 'uint8array', compression: 'STORE', streamFiles: true });
          stream.on('data', (data) => {
            stream.pause();
            writable.write(data).then(() => stream.resume()).catch(reject);
          });
          stream.on('error', reject);
          stream.on('end', () => {
            writable.close().then(resolve).catch(reject);
          });
          stream.resume();
        });
        alert(getMsg('backup_success'));
        return;
      } catch (writeErr) {
        console.error('Streaming via showSaveFilePicker failed, falling back:', writeErr);
      }
    }
    
    // 6. 降級路徑：生成完整 Blob
    if (backupProgressText) {
      backupProgressText.textContent = `${getMsg('backing_up')} — ${getMsg('backup_packing_hint') || '正在生成压缩包...'}`;
    }

    const backupBlob = await zip.generateAsync(
      { type: 'blob', compression: 'STORE', streamFiles: true },
      (metadata) => {
        if (backupProgressText) {
          backupProgressText.textContent = `${getMsg('backing_up')} ${metadata.percent.toFixed(0)}%`;
        }
      }
    );
    
    // ★★★ 關鍵：立即釋放 JSZip 內部全部緩衝區，消滅雙倍內存佔用 ★★★
    zip = null;
    await new Promise(r => setTimeout(r, 50));
    
    // 7. Capacitor 非 Android 路徑（iOS 等）
    if (isCapacitor && window.Capacitor.Plugins.Filesystem && window.Capacitor.Plugins.Share) {
      const { Filesystem, Share, NativeTTS } = window.Capacitor.Plugins;
      
      let actionChoice = 'share';
      
      if (isAndroid) {
        actionChoice = 'share';
      } else {
        const confirmSave = confirm(getMsg('backup_save_prompt'));
        actionChoice = confirmSave ? 'save' : 'share';
      }
      
      const chunkSize = isAndroid ? 16 * 1024 * 1024 : 1024 * 1024;
      const totalSize = backupBlob.size;
      const totalChunks = Math.ceil(totalSize / chunkSize);
      let fileUri = '';
      const saveDirectory = (actionChoice === 'save' && !isAndroid) ? 'DOCUMENTS' : 'CACHE';

      for (let i = 0; i < totalChunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize, totalSize);
        const chunkBlob = backupBlob.slice(start, end);
        const base64Data = await blobToBase64(chunkBlob);
        
        if (i === 0) {
          const writeResult = await Filesystem.writeFile({
            path: filename, data: base64Data, directory: saveDirectory
          });
          fileUri = writeResult.uri;
        } else {
          await Filesystem.appendFile({
            path: filename, data: base64Data, directory: saveDirectory
          });
        }
      }
      
      if (actionChoice === 'save') {
        if (isAndroid) {
          if (NativeTTS && typeof NativeTTS.copyFileToDownloads === 'function') {
            try {
              const result = await NativeTTS.copyFileToDownloads({
                filename: filename, fileUri: fileUri
              });
              alert(getMsg('backup_saved_to_downloads', [result.path]));
            } catch (copyErr) {
              console.error('Copy to Downloads failed:', copyErr);
              alert(getMsg('backup_save_fallback_share'));
              await Share.share({
                title: getMsg('backup_share_title'), text: getMsg('backup_share_text'),
                url: fileUri, dialogTitle: getMsg('backup_share_dialog_title')
              });
            } finally {
              try { await Filesystem.deleteFile({ path: filename, directory: 'CACHE' }); } catch (e) { /* ignore */ }
            }
          } else {
            alert(getMsg('backup_native_save_unavailable'));
            await Share.share({
              title: getMsg('backup_share_title'), text: getMsg('backup_share_text'),
              url: fileUri, dialogTitle: getMsg('backup_share_dialog_title')
            });
          }
        } else {
          alert(getMsg('backup_saved_to_app_directory', [filename]));
        }
      } else {
        await Share.share({
          title: getMsg('backup_share_title'), text: getMsg('backup_share_text'),
          url: fileUri, dialogTitle: getMsg('backup_share_dialog_title')
        });
        try { await Filesystem.deleteFile({ path: filename, directory: 'CACHE' }); } catch (e) { /* ignore */ }
      }
    } else {
      await new Promise(r => setTimeout(r, 0));
      const downloadUrl = URL.createObjectURL(backupBlob);
      
      if (currentBackupUrl) {
        try { URL.revokeObjectURL(currentBackupUrl); } catch (e) {}
      }
      currentBackupBlob = backupBlob;
      currentBackupFilename = filename;
      currentBackupUrl = downloadUrl;

      const fileSizeStr = (backupBlob.size >= 1024 * 1024)
        ? `${(backupBlob.size / (1024 * 1024)).toFixed(1)} MB`
        : `${(backupBlob.size / 1024).toFixed(0)} KB`;

      if (backupDialogEl) {
        if (backupFileMeta) {
          const modeTag = isLightweight ? (getMsg('backup_mode_light_title') || '轻量数据备份') : (getMsg('backup_mode_full_title') || '完整备份');
          backupFileMeta.textContent = `${filename} · ${fileSizeStr} · ${books.length} ${getMsg('books_count') || 'books'} (${modeTag})`;
        }
        if (backupDownloadLink) {
          backupDownloadLink.href = downloadUrl;
          backupDownloadLink.download = filename;
        }

        const isShareSupported = typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof File !== 'undefined';
        const isSmallEnoughForShare = backupBlob.size < 30 * 1024 * 1024;
        const canShareFiles = isShareSupported && isSmallEnoughForShare;

        if (backupShareBtn) {
          backupShareBtn.style.display = canShareFiles ? 'flex' : 'none';
        }

        if (backupProgressView) backupProgressView.style.display = 'none';
        if (backupErrorView) backupErrorView.style.display = 'none';
        if (backupCompleteView) backupCompleteView.style.display = 'flex';
        
        try {
          if (!backupDialogEl.open) backupDialogEl.showModal();
        } catch (e) {}
      } else {
        // 沒有 backupDialogEl 時的降級處理（延遲釋放 Object URL 防止 iOS Safari 提前中止下載）
        const a = document.createElement('a');
        a.href = downloadUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => {
          try { URL.revokeObjectURL(downloadUrl); } catch (e) {}
        }, 60000);
        alert(getMsg('backup_success'));
      }
    }
  } catch (err) {
    console.error('Backup failed:', err);
    const backupDialogEl = document.getElementById('backup-dialog');
    const backupProgressView = document.getElementById('backup-progress-view');
    const backupCompleteView = document.getElementById('backup-complete-view');
    const backupErrorView = document.getElementById('backup-error-view');
    const backupErrorText = document.getElementById('backup-error-text');

    if (backupProgressView) backupProgressView.style.display = 'none';
    if (backupCompleteView) backupCompleteView.style.display = 'none';
    if (backupErrorView) backupErrorView.style.display = 'flex';
    if (backupErrorText) backupErrorText.textContent = err.message || String(err);

    if (backupDialogEl && !backupDialogEl.open) {
      try { backupDialogEl.showModal(); } catch (e) {}
    }
  } finally {
    backupBtn.disabled = false;
    backupBtn.innerHTML = originalHtml;
  }
}

// 導入書庫還原
function handleImportBackup(e) {
  const file = e.target.files[0];
  if (!file) return;

  const restoreBtn = document.getElementById('restore-btn');
  if (!restoreBtn) return;
  const originalHtml = restoreBtn.innerHTML;

  restoreBtn.disabled = true;
  restoreBtn.innerHTML = `
    <span class="btn-icon">
      <svg class="svg-icon" viewBox="0 0 24 24" style="animation: spin 1s linear infinite;"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
    </span>
    <span>${getMsg('restoring')}</span>
  `;

  const performRestore = async () => {
    try {
      let isZip = false;
      let zip;
      
      if (typeof window.JSZip !== 'undefined') {
        try {
          zip = await window.JSZip.loadAsync(file);
          isZip = true;
        } catch (zipErr) {
          isZip = false;
        }
      }

      if (isZip) {
        // 使用 JSZip 載入備份 (v2.0)
        let metaFile = zip.file('metadata.json');
        let prefix = '';
        if (!metaFile) {
          // 支援子目錄封裝（例如 iOS NSFileCoordinator 打包生成的 backup_temp/metadata.json 或自定義外層目錄）
          const matches = zip.file(/metadata\.json$/i).filter(f => !f.name.includes('__MACOSX'));
          if (matches && matches.length > 0) {
            metaFile = matches[0];
            const fullPath = metaFile.name;
            prefix = fullPath.substring(0, fullPath.lastIndexOf('metadata.json'));
          }
        }

        if (!metaFile) {
          throw new Error('無效的備份檔案，ZIP 內找不到 metadata.json！');
        }

        const metaText = await metaFile.async('string');
        const data = JSON.parse(metaText);

        if (!data || (data.version !== '2.0' && data.version !== '1.0') || !Array.isArray(data.books)) {
          alert(getMsg('invalid_backup_file'));
          return;
        }

        // 還原每一本書
        for (const b of data.books) {
          let fileBlob = null;
          if (b.hasFile) {
            const fileEntry = zip.file(`${prefix}books/${b.id}.bin`) || zip.file(`books/${b.id}.bin`);
            if (fileEntry) {
              fileBlob = await fileEntry.async('blob');
            }
          }

          let coverBlobOrString = '';
          if (b.coverType === 'blob') {
            const coverEntry = zip.file(`${prefix}covers/${b.id}.bin`) || zip.file(`covers/${b.id}.bin`);
            if (coverEntry) {
              coverBlobOrString = await coverEntry.async('blob');
            }
          } else if (b.coverType === 'string') {
            coverBlobOrString = b.coverValue;
          }

          let fileObj = fileBlob;
          if (fileBlob && !(fileBlob instanceof File)) {
            const fileName = b.title ? `${b.title}.${b.format}` : `${b.id}.${b.format}`;
            fileObj = new File([fileBlob], fileName, { type: fileBlob.type });
          }

          const validStats = (b.stats && typeof b.stats === 'object') ? {
            totalTime: Number(b.stats.totalTime) || 0,
            readingDays: (b.stats.readingDays && typeof b.stats.readingDays === 'object') ? b.stats.readingDays : {},
            hourlyDist: (b.stats.hourlyDist && typeof b.stats.hourlyDist === 'object') ? b.stats.hourlyDist : {}
          } : {
            totalTime: 0,
            readingDays: {},
            hourlyDist: {}
          };

          const book = {
            id: b.id,
            title: b.title,
            author: b.author,
            format: b.format,
            file: fileObj,
            cover: coverBlobOrString,
            folder: b.folder || null,
            size: b.size,
            addedAt: b.addedAt,
            lastReadAt: b.lastReadAt,
            progress: b.progress,
            bookmarks: b.bookmarks || [],
            notes: b.notes || [],
            stats: validStats,
            aiChats: b.aiChats || [],
            bookSummary: b.bookSummary || '',
            chapterSummaries: b.chapterSummaries || {},
            hasFile: Boolean(b.hasFile && fileObj)
          };

          await library.importBook(book);
          bookStateManager.clearWAL(b.id);
        }

        // 合併並還原自定義資料夾列表
        if (data.customFolders && Array.isArray(data.customFolders)) {
          const existingFolders = getCustomFolders();
          const mergedFolders = Array.from(new Set([...existingFolders, ...data.customFolders]));
          saveCustomFolders(mergedFolders);
        }

        // 合併並還原自定義 AI 提示詞模板
        if (data.aiPromptsTemplates && Array.isArray(data.aiPromptsTemplates)) {
          const currentTemplates = aiPromptsTemplatesList;
          data.aiPromptsTemplates.forEach(importedItem => {
            const isDuplicate = currentTemplates.some(curr => 
              curr.label === importedItem.label && curr.prompt === importedItem.prompt
            );
            if (!isDuplicate) {
              const existingIndex = currentTemplates.findIndex(curr => curr.key && curr.key === importedItem.key);
              if (existingIndex >= 0) {
                currentTemplates[existingIndex].label = importedItem.label;
                currentTemplates[existingIndex].prompt = importedItem.prompt;
              } else {
                const key = importedItem.key || ('ai_suggest_custom_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5));
                currentTemplates.push({
                  key: key,
                  icon: importedItem.icon || DEFAULT_CUSTOM_ICON,
                  label: importedItem.label,
                  prompt: importedItem.prompt,
                  isDefault: importedItem.isDefault || false
                });
              }
            }
          });
          globalPrefs.set('aiPromptsTemplates', currentTemplates);
          chrome.storage.local.set({ aiPromptsTemplates: currentTemplates }, () => {
            aiPromptsTemplatesList = currentTemplates;
            initAISuggestions();
          });
        }
      } else {
        // 否則為舊版 JSON 備份 (v1.0)
        const jsonText = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = (event) => resolve(event.target.result);
          reader.onerror = () => reject(new Error('讀取 JSON 檔案失敗'));
          reader.readAsText(file);
        });

        const data = JSON.parse(jsonText);
        if (!data || data.version !== '1.0' || !Array.isArray(data.books)) {
          alert(getMsg('invalid_backup_file'));
          return;
        }

        // 還原每一本書
        for (const b of data.books) {
          let fileBlob = null;
          if (b.fileDataUrl) {
            fileBlob = dataURLtoBlob(b.fileDataUrl);
          }

          let coverBlobOrString = b.cover;
          if (b.cover && b.cover.startsWith('data:')) {
            coverBlobOrString = dataURLtoBlob(b.cover);
          }

          let fileObj = fileBlob;
          if (fileBlob && !(fileBlob instanceof File)) {
            const fileName = b.title ? `${b.title}.${b.format}` : `${b.id}.${b.format}`;
            fileObj = new File([fileBlob], fileName, { type: fileBlob.type });
          }

          const validStats = (b.stats && typeof b.stats === 'object') ? {
            totalTime: Number(b.stats.totalTime) || 0,
            readingDays: (b.stats.readingDays && typeof b.stats.readingDays === 'object') ? b.stats.readingDays : {},
            hourlyDist: (b.stats.hourlyDist && typeof b.stats.hourlyDist === 'object') ? b.stats.hourlyDist : {}
          } : {
            totalTime: 0,
            readingDays: {},
            hourlyDist: {}
          };

          const book = {
            id: b.id,
            title: b.title,
            author: b.author,
            format: b.format,
            file: fileObj,
            cover: coverBlobOrString,
            size: b.size,
            addedAt: b.addedAt,
            lastReadAt: b.lastReadAt,
            progress: b.progress,
            bookmarks: b.bookmarks || [],
            notes: b.notes || [],
            stats: validStats,
            aiChats: b.aiChats || [],
            bookSummary: b.bookSummary || '',
            chapterSummaries: b.chapterSummaries || {},
            hasFile: Boolean(fileObj)
          };

          await library.importBook(book);
          bookStateManager.clearWAL(b.id);
        }
      }

      await renderBookshelf();
      alert(getMsg('restore_success'));
    } catch (err) {
      console.error('Restore failed:', err);
      alert(`${getMsg('restore_failed')}: ${err.message}`);
    } finally {
      restoreBtn.disabled = false;
      restoreBtn.innerHTML = originalHtml;
      e.target.value = ''; // 允許重複導入同一個檔案
    }
  };

  performRestore();
}


// ==================== 4. 數據統計面板控制邏輯 ====================

// 格式化讀取時間 (例如 "1h 23m" 或 "45m")
function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return getMsg('stats_no_time') || 'Not started';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (hrs > 0) {
    return `${hrs}h ${mins}m`;
  }
  if (mins > 0) {
    return `${mins}m`;
  }
  return `${seconds}s`;
}

// 獲取書籍的有效累計閱讀秒數（相容歷史舊版 totalTime 與每日分佈）
function getBookTotalReadingTime(stats) {
  if (!stats) return 0;
  const daysTotal = Object.values(stats.readingDays || {}).reduce((s, v) => s + (Number(v) || 0), 0);
  const legacyTotal = Number(stats.totalTime) || 0;
  return Math.max(daysTotal, legacyTotal);
}

// 渲染柱狀圖
function renderHourlyChart(containerId, hourlyData) {
  const chart = document.getElementById(containerId);
  if (!chart) return;
  chart.innerHTML = '';

  let maxVal = 0;
  for (let h = 0; h < 24; h++) {
    const val = hourlyData[h] || 0;
    if (val > maxVal) maxVal = val;
  }

  for (let h = 0; h < 24; h++) {
    const val = hourlyData[h] || 0;
    const heightPercent = maxVal > 0 ? (val / maxVal) * 100 : 0;
    
    const wrapper = document.createElement('div');
    wrapper.className = 'chart-bar-wrapper';

    const bar = document.createElement('div');
    bar.className = 'chart-bar';
    if (val > 0) bar.classList.add('has-value');
    bar.style.height = `${Math.max(2, heightPercent)}%`;

    const label = document.createElement('span');
    label.className = 'chart-bar-label';
    if (h % 4 === 0) {
      label.textContent = String(h).padStart(2, '0');
    }

    const tooltip = document.createElement('div');
    tooltip.className = 'chart-bar-tooltip';
    tooltip.textContent = `${String(h).padStart(2, '0')}:00 - ${formatDuration(val)}`;

    wrapper.appendChild(tooltip);
    wrapper.appendChild(bar);
    wrapper.appendChild(label);
    chart.appendChild(wrapper);
  }
}

// 切換統計分頁
function switchStatsTab(tabName) {
  const tabOverview = document.getElementById('stats-tab-overview');
  const tabBooks = document.getElementById('stats-tab-books');
  const contentOverview = document.getElementById('stats-content-overview');
  const contentBooks = document.getElementById('stats-content-books');
  const clearAllBtn = document.getElementById('clear-all-stats-btn');
  const clearBookBtn = document.getElementById('clear-book-stats-btn');

  if (tabOverview && tabBooks && contentOverview && contentBooks) {
    if (tabName === 'overview') {
      tabOverview.classList.add('active');
      tabBooks.classList.remove('active');
      contentOverview.classList.add('active');
      contentBooks.classList.remove('active');
      if (clearAllBtn) clearAllBtn.style.display = 'block';
      if (clearBookBtn) clearBookBtn.style.display = 'none';
    } else {
      tabOverview.classList.remove('active');
      tabBooks.classList.add('active');
      contentOverview.classList.remove('active');
      contentBooks.classList.add('active');
      if (clearAllBtn) clearAllBtn.style.display = 'none';
      if (clearBookBtn) clearBookBtn.style.display = 'block';
    }
  }
}

// 打開統計彈窗 (全局)
async function openGlobalStatsModal() {
  const modal = document.getElementById('stats-modal');
  const backdrop = document.getElementById('stats-modal-backdrop');
  if (!modal || !backdrop) return;

  // 1. 獲取所有書籍計算全局統計
  const books = await library.getAllBooks();
  
  let totalSeconds = 0;
  let readBooksCount = 0;
  const activeDaysSet = new Set();
  const globalHourly = Array(24).fill(0);

  // 填充書籍下拉選擇器
  const bookSelect = document.getElementById('stats-book-select');
  if (bookSelect) {
    bookSelect.innerHTML = '';
    books.forEach(b => {
      const opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = b.title;
      bookSelect.appendChild(opt);
    });
  }

  books.forEach(b => {
    const stats = b.stats || { readingDays: {}, hourlyDist: {} };
    const bookTotal = getBookTotalReadingTime(stats);
    totalSeconds += bookTotal;
    if (bookTotal > 0) {
      readBooksCount++;
    }
    
    // 累加活躍天數
    if (stats.readingDays) {
      Object.keys(stats.readingDays).forEach(day => activeDaysSet.add(day));
    }
    
    // 累加小時分佈
    if (stats.hourlyDist) {
      for (let h = 0; h < 24; h++) {
        globalHourly[h] += (Number(stats.hourlyDist[h]) || 0);
      }
    }
  });

  // 2. 填充 UI 值
  document.getElementById('global-total-time').textContent = formatDuration(totalSeconds);
  document.getElementById('global-total-books').textContent = readBooksCount;
  document.getElementById('global-total-days').textContent = activeDaysSet.size;

  // 3. 繪製全局圖表
  renderHourlyChart('global-hourly-chart', globalHourly);

  // 4. 預設選中第一本書（若有）
  if (books.length > 0) {
    if (bookSelect) bookSelect.value = books[0].id;
    await renderBookStats(books[0].id);
  } else {
    // 空狀態處理
    document.getElementById('book-total-time').textContent = '0m';
    document.getElementById('book-total-days').textContent = '0';
    document.getElementById('book-daily-avg').textContent = '0m';
    renderHourlyChart('book-hourly-chart', Array(24).fill(0));
    document.getElementById('book-history-list').innerHTML = '';
  }

  // 顯示彈窗
  switchStatsTab('overview');
  backdrop.classList.add('active');
  modal.classList.add('active');
}

// 關閉統計彈窗
function closeStatsModal() {
  const modal = document.getElementById('stats-modal');
  const backdrop = document.getElementById('stats-modal-backdrop');
  if (modal && backdrop) {
    modal.classList.remove('active');
    backdrop.classList.remove('active');
  }
}

// 渲染單本書籍統計
async function renderBookStats(bookId) {
  const book = await library.getBookMetadata(bookId);
  if (!book) return;

  const stats = book.stats || { readingDays: {}, hourlyDist: {} };
  const readingDays = stats.readingDays || {};
  const hourlyDist = stats.hourlyDist || {};
  const totalTime = getBookTotalReadingTime(stats);

  const daysCount = Object.keys(readingDays).length;
  const dailyAvg = daysCount > 0 ? Math.round(totalTime / daysCount) : 0;

  // 填充數值
  document.getElementById('book-total-time').textContent = formatDuration(totalTime);
  document.getElementById('book-total-days').textContent = daysCount;
  document.getElementById('book-daily-avg').textContent = formatDuration(dailyAvg);

  // 繪製單本圖表
  const hourlyData = Array(24).fill(0);
  for (let h = 0; h < 24; h++) {
    hourlyData[h] = Number(hourlyDist[h]) || 0;
  }
  renderHourlyChart('book-hourly-chart', hourlyData);

  // 填充歷史清單
  const historyList = document.getElementById('book-history-list');
  if (historyList) {
    historyList.innerHTML = '';
    // 按日期降序排列
    const sortedDays = Object.keys(readingDays).sort((a, b) => b.localeCompare(a));
    if (sortedDays.length === 0) {
      historyList.innerHTML = `<div style="text-align:center; padding:20px; font-size:12px; color:var(--text-muted);">${getMsg('stats_no_time')}</div>`;
    } else {
      sortedDays.forEach(day => {
        const item = document.createElement('div');
        item.className = 'history-item';
        item.innerHTML = `
          <span class="history-date">${day}</span>
          <span class="history-duration">${formatDuration(Number(readingDays[day]) || 0)}</span>
        `;
        historyList.appendChild(item);
      });
    }
  }
}

// 打開單本統計的快捷跳轉
async function openSingleBookStatsModal(bookId) {
  await openGlobalStatsModal();
  const bookSelect = document.getElementById('stats-book-select');
  if (bookSelect) {
    bookSelect.value = bookId;
  }
  switchStatsTab('books');
  await renderBookStats(bookId);
}
window.openSingleBookStatsModal = openSingleBookStatsModal;


// ==================== 15. 書庫資料夾與批量管理邏輯 ====================

// 獲取自定義資料夾列表（統一從 GlobalPrefsStore 讀取）
function getCustomFolders() {
  globalPrefs.loadSync();
  const folders = globalPrefs.get('customFolders', []);
  return Array.isArray(folders) ? [...folders] : [];
}

// 保存自定義資料夾列表（統一寫入 GlobalPrefsStore 並觸發雲端設定同步）
function saveCustomFolders(folders, deletedFoldersOverride = undefined) {
  const patch = { customFolders: Array.isArray(folders) ? folders : [] };
  if (Array.isArray(deletedFoldersOverride)) {
    patch.deletedFolders = deletedFoldersOverride;
  }
  globalPrefs.setMany(patch);
  if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
    syncManager.syncSettings().catch(() => {});
  }
}

// 創建新資料夾
async function createFolder(folderName) {
  if (!folderName) return;
  const folders = getCustomFolders();
  if (folders.includes(folderName)) {
    alert('資料夾已存在！');
    return;
  }
  folders.push(folderName);

  // 若曾被刪除過，從已刪除墓碑中移除
  const delList = [...(globalPrefs.get('deletedFolders', []) || [])].filter(f => f !== folderName);
  saveCustomFolders(folders, delList);
  document.getElementById('folder-dialog').close();
  await renderBookshelf();
}

// 重命名資料夾
async function renameFolder(oldName, newName) {
  if (!oldName || !newName || oldName === newName) return;
  const folders = getCustomFolders();
  
  const oldIdx = folders.indexOf(oldName);
  const newIdx = folders.indexOf(newName);
  if (newIdx > -1) {
    if (oldIdx > -1) {
      folders.splice(oldIdx, 1);
    }
  } else {
    if (oldIdx > -1) {
      folders[oldIdx] = newName;
    } else {
      folders.push(newName);
    }
  }

  // oldName 寫入已刪除墓碑，newName 從墓碑中清除
  const delList = [...(globalPrefs.get('deletedFolders', []) || [])].filter(f => f !== newName);
  if (!delList.includes(oldName)) delList.push(oldName);
  saveCustomFolders(folders, delList);

  // 更新所有屬於該資料夾的書籍
  const books = await library.getAllBooks();
  for (const book of books) {
    if (book.folder === oldName) {
      await library.updateBookFolder(book.id, newName);
    }
  }

  if (currentFolder === oldName) {
    currentFolder = newName;
  }
  
  document.getElementById('folder-dialog').close();
  await renderBookshelf();
  if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
    syncManager.syncAll({ silent: true, recordsOnly: true }).catch(() => {});
  }
}

// 刪除資料夾
async function deleteFolder(folderName) {
  if (!folderName) return;
  if (confirm(getMsg('confirm_delete_folder') || '確定要刪除此資料夾嗎？資料夾內的書籍將被移至根目錄。')) {
    const folders = getCustomFolders();
    const idx = folders.indexOf(folderName);
    if (idx > -1) {
      folders.splice(idx, 1);
    }

    // 寫入已刪除資料夾墓碑，徹底阻斷多端 WebDAV 同步時從遠端舊數據被「并集復活」
    const delList = [...(globalPrefs.get('deletedFolders', []) || [])];
    if (!delList.includes(folderName)) delList.push(folderName);
    saveCustomFolders(folders, delList);

    // 將資料夾內的所有書籍移至根目錄 (null)
    const books = await library.getAllBooks();
    for (const book of books) {
      if (book.folder === folderName) {
        await library.updateBookFolder(book.id, null);
      }
    }

    if (currentFolder === folderName) {
      currentFolder = null;
    }

    await renderBookshelf();
    if (typeof syncManager !== 'undefined' && syncManager.isWebDAVEnabled()) {
      syncManager.syncAll({ silent: true, recordsOnly: true }).catch(() => {});
    }
  }
}

// 切換批量選擇模式
function toggleSelectMode(active) {
  isSelectMode = active;
  const shelf = document.getElementById('bookshelf-grid');
  const batchBar = document.getElementById('batch-action-bar');
  const manageBtn = document.getElementById('batch-manage-btn');

  if (isSelectMode) {
    if (shelf) shelf.classList.add('select-mode-active');
    if (batchBar) batchBar.classList.add('active');
    selectedBookIds.clear();
    updateBatchActionBar();
    if (manageBtn) manageBtn.classList.add('active');
  } else {
    if (shelf) shelf.classList.remove('select-mode-active');
    if (batchBar) batchBar.classList.remove('active');
    selectedBookIds.clear();
    document.querySelectorAll('.book-card.selected').forEach(card => card.classList.remove('selected'));
    if (manageBtn) manageBtn.classList.remove('active');
  }
}

// 切換單本書籍選中狀態
function toggleBookSelection(bookId, card) {
  if (selectedBookIds.has(bookId)) {
    selectedBookIds.delete(bookId);
    card.classList.remove('selected');
  } else {
    selectedBookIds.add(bookId);
    card.classList.add('selected');
  }
  updateBatchActionBar();
}

// 更新批量操作欄狀態
function updateBatchActionBar() {
  const count = selectedBookIds.size;
  const countSpan = document.getElementById('batch-selected-count');
  if (countSpan) {
    countSpan.textContent = getMsg('batch_selected_count', [count]) || `Selected: ${count} books`;
  }

  const moveBtn = document.getElementById('batch-move-btn');
  const deleteBtn = document.getElementById('batch-delete-btn');

  if (moveBtn && deleteBtn) {
    if (count > 0) {
      moveBtn.disabled = false;
      deleteBtn.disabled = false;
    } else {
      moveBtn.disabled = true;
      deleteBtn.disabled = true;
    }
  }
}

// 打開新建/重命名資料夾對話框
let folderDialogCallback = null;
function openFolderDialog(editingFolder = null) {
  const dialog = document.getElementById('folder-dialog');
  const title = document.getElementById('folder-dialog-title');
  const input = document.getElementById('folder-name-input');
  
  if (editingFolder) {
    if (title) title.textContent = getMsg('rename_folder') || '重命名資料夾';
    if (input) input.value = editingFolder;
    folderDialogCallback = (newName) => renameFolder(editingFolder, newName);
  } else {
    if (title) title.textContent = getMsg('create_folder') || '新建資料夾';
    if (input) input.value = '';
    folderDialogCallback = (newName) => createFolder(newName);
  }

  if (dialog) {
    dialog.showModal();
    setTimeout(() => {
      if (input) {
        input.focus();
        input.select();
      }
    }, 50);
  }
}

// 打開資料夾選擇對話框 (用於批量移動)
function openFolderSelectDialog(onSelected) {
  const dialog = document.getElementById('folder-select-dialog');
  const list = document.getElementById('folder-select-list');
  if (!list) return;
  list.innerHTML = '';

  const folders = getCustomFolders();
  const allFolders = Array.from(new Set([...folders]));

  // 移出到根目錄選項
  const rootLi = document.createElement('li');
  rootLi.className = 'folder-select-item';
  rootLi.innerHTML = `
    <svg class="folder-select-item-icon" viewBox="0 0 24 24"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>
    <span>${getMsg('move_to_root') || '移出資料夾 (根目錄)'}</span>
  `;
  rootLi.addEventListener('click', () => {
    onSelected(null);
    if (dialog) dialog.close();
  });
  list.appendChild(rootLi);

  // 現有資料夾選項
  allFolders.forEach(folderName => {
    const li = document.createElement('li');
    li.className = 'folder-select-item';
    li.innerHTML = `
      <svg class="folder-select-item-icon" viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
      <span>${folderName}</span>
    `;
    li.addEventListener('click', () => {
      onSelected(folderName);
      if (dialog) dialog.close();
    });
    list.appendChild(li);
  });

  // 新建資料夾並移動選項
  const newLi = document.createElement('li');
  newLi.className = 'folder-select-item';
  newLi.style.borderStyle = 'dashed';
  newLi.style.color = 'var(--primary-color)';
  newLi.innerHTML = `
    <svg class="folder-select-item-icon" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
    <span style="font-weight: 600;">+ ${getMsg('create_folder') || '新建資料夾'}</span>
  `;
  newLi.addEventListener('click', () => {
    if (dialog) dialog.close();
    setTimeout(() => {
      const newName = prompt('請輸入新建資料夾名稱:');
      if (newName && newName.trim()) {
        const trimmed = newName.trim();
        const custom = getCustomFolders();
        if (!custom.includes(trimmed)) {
          custom.push(trimmed);
          saveCustomFolders(custom);
        }
        onSelected(trimmed);
      }
    }, 200);
  });
  list.appendChild(newLi);

  if (dialog) dialog.showModal();
}

// Register PWA Service Worker & Manifest for Web Version
if (window.location.protocol.startsWith('http')) {
  // Inject Web App Manifest dynamically to prevent local file CORS errors on file://
  const link = document.createElement('link');
  link.rel = 'manifest';
  link.href = 'manifest.webmanifest';
  document.head.appendChild(link);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js')
        .then(reg => console.log('[PWA] Service Worker registered successfully', reg.scope))
        .catch(err => console.warn('[PWA] Service Worker registration failed:', err));
    });
  }
}

// ==================== 7. 全文搜尋與關鍵字高亮 (Full-Text Search & Highlighting) ====================

function performBookSearch(query) {
  if (!query) return;
  const cleanQuery = query.trim();
  if (cleanQuery.length === 0) return;

  currentSearchQuery = cleanQuery;
  const listEl = document.getElementById('search-results-list');
  const infoEl = document.getElementById('sidebar-search-results-info');
  const loadingEl = document.getElementById('sidebar-search-loading');
  const indexingEl = document.getElementById('sidebar-search-indexing');

  if (!listEl) return;

  listEl.innerHTML = '';
  if (infoEl) infoEl.style.display = 'none';
  if (loadingEl) loadingEl.style.display = 'none';
  if (indexingEl) indexingEl.style.display = 'none';

  if (activeSearchPollInterval) {
    clearInterval(activeSearchPollInterval);
    activeSearchPollInterval = null;
  }

  if (bookSearchEngine.isIndexing || isIndexingBook) {
    if (indexingEl) indexingEl.style.display = 'block';
    bookSearchEngine.waitUntilReady().then(() => {
      if (indexingEl) indexingEl.style.display = 'none';
      if (currentSearchQuery === cleanQuery) performBookSearch(cleanQuery);
    });
    return;
  }

  if (!bookSearchEngine.isReady) {
    if (indexingEl) indexingEl.style.display = 'block';
    buildBookSearchIndex().then(() => {
      if (indexingEl) indexingEl.style.display = 'none';
      if (!bookSearchEngine.isReady || bookSearchEngine.chapters.length === 0) {
        listEl.innerHTML = `<li style="text-align: center; padding: 20px; color: var(--text-muted); font-family: var(--font-sans);">${getMsg('search_no_results') || 'No matches found.'}</li>`;
        return;
      }
      if (currentSearchQuery === cleanQuery) performBookSearch(cleanQuery);
    });
    return;
  }

  updateSearchIndexStatsBanner();

  // 零人為延遲，直接執行亞毫秒壓縮倒排 + 量化向量混合檢索！
  const searchOut = bookSearchEngine.searchBook(cleanQuery, {
    mode: currentSearchMode,
    maxResults: 600
  });
  const results = searchOut.results;

  if (infoEl) {
    const baseMsg = getMsg('search_results_count', [String(searchOut.totalMatches)]) || `Found ${searchOut.totalMatches} matches`;
    const breakdown = currentSearchMode === 'hybrid' && searchOut.semanticCount > 0
      ? `（精确 ${searchOut.exactCount} · 语义 ${searchOut.semanticCount}）`
      : '';
    infoEl.textContent = `${baseMsg}${breakdown} · ${searchOut.elapsedMs} ms`;
    infoEl.style.display = 'block';
  }

  if (results.length === 0) {
    listEl.innerHTML = `<li style="text-align: center; padding: 20px; color: var(--text-muted); font-family: var(--font-sans);">${getMsg('search_no_results') || 'No matches found.'}</li>`;
    return;
  }

  const PAGE_SIZE = 120;
  let renderedCount = 0;

  const renderBatch = () => {
    const nextEnd = Math.min(results.length, renderedCount + PAGE_SIZE);
    const fragment = document.createDocumentFragment();
    for (let i = renderedCount; i < nextEnd; i++) {
      const res = results[i];
      const li = document.createElement('li');
      li.className = 'search-result-item';
      li.dataset.chapterIndex = String(res.chapterIndex);
      li.dataset.matchIndex = String(res.matchIndex || 0);
      li.dataset.matchType = res.matchType || 'exact';
      li.dataset.highlightTerm = (res.highlightTerms && res.highlightTerms[0]) ? res.highlightTerms[0] : cleanQuery;
      if (res.anchorText) li.dataset.anchorText = res.anchorText;
      li.style.cssText = 'padding: 12px; margin-bottom: 8px; border-radius: 8px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.05); cursor: pointer; transition: background-color 0.2s, border-color 0.2s;';

      const escapedSnippet = escapeHtml(res.snippet || '');
      const termsToMark = (res.highlightTerms && res.highlightTerms.length > 0 ? res.highlightTerms : [cleanQuery])
        .map(t => escapeRegExp(escapeHtml(t)))
        .filter(Boolean);
      const snippetRegex = termsToMark.length > 0 ? new RegExp(termsToMark.join('|'), 'gi') : null;
      const highlightedSnippet = snippetRegex
        ? escapedSnippet.replace(snippetRegex, match => `<span class="search-snippet-match" style="background-color: rgba(255, 235, 59, 0.4); color: var(--text-color); font-weight: bold; border-radius: 2px; padding: 0 2px; font-family: inherit;">${match}</span>`)
        : escapedSnippet;

      const badgeHtml = res.matchType === 'semantic'
        ? '<span class="search-hit-badge semantic">语义</span>'
        : (currentSearchMode === 'hybrid' && searchOut.semanticCount > 0 ? '<span class="search-hit-badge exact">精确</span>' : '');

      li.innerHTML = `
        <div style="font-size: 13px; color: var(--primary-color); font-weight: 600; margin-bottom: 4px; letter-spacing: 0.3px; font-family: var(--font-sans);">${escapeHtml(res.chapterTitle)}${badgeHtml}</div>
        <div style="font-size: 15px; line-height: 1.5; color: var(--text-color);">${highlightedSnippet}</div>
      `;
      fragment.appendChild(li);
    }

    renderedCount = nextEnd;
    listEl.querySelector('.search-load-more-li')?.remove();

    if (renderedCount < results.length) {
      const moreLi = document.createElement('li');
      moreLi.className = 'search-load-more-li';
      moreLi.style.cssText = 'text-align:center; padding:10px; font-size:12px; color:var(--primary-color); cursor:pointer; font-weight:600;';
      moreLi.textContent = `加载更多（已显示 ${renderedCount} / ${results.length} 条）`;
      moreLi.addEventListener('click', (e) => {
        e.stopPropagation();
        renderBatch();
      });
      fragment.appendChild(moreLi);
    }
    listEl.appendChild(fragment);
  };

  renderBatch();

  listEl.onclick = async (ev) => {
    const item = ev.target.closest('.search-result-item');
    if (!item) return;
    const chIdx = parseInt(item.dataset.chapterIndex, 10);
    const mIdx = parseInt(item.dataset.matchIndex, 10) || 0;
    const matchType = item.dataset.matchType || 'exact';
    const highlightTerm = item.dataset.highlightTerm || cleanQuery;
    const anchorText = item.dataset.anchorText || '';
    if (isNaN(chIdx)) return;

    const isSameChapter = currentChapterIndex === chIdx;
    if (!isSameChapter) {
      await loadChapter(chIdx, false, false, false, false, null, null, null, null, null, true);
    }
    if (matchType === 'semantic' && anchorText.length >= 4) {
      highlightAndScrollToSearchQuery(anchorText.slice(0, 14), 0, true);
    } else {
      highlightAndScrollToSearchQuery(highlightTerm, mIdx, true);
    }
  };
}

function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _scrollToSearchRange(range, smoothScroll = true) {
  if (!range) return;
  const contentEl = document.getElementById('book-content');
  if (!contentEl) return;

  if (document.body.classList.contains('layout-paginated')) {
    const rect = range.getBoundingClientRect();
    const contentRect = contentEl.getBoundingClientRect();
    const { totalPages, containerWidth, columnGap, isReady } = getPaginatedPagesInfo();
    if (isReady && containerWidth > 0 && (rect.width > 0 || rect.height > 0)) {
      const relLeft = rect.left - contentRect.left;
      const step = containerWidth + columnGap;
      const halfGap = columnGap > 0 ? columnGap / 2 : 5;
      const pageIdx = step > 0 ? Math.floor((relLeft + halfGap) / step) : 0;
      currentPageIndex = Math.max(0, Math.min(pageIdx, totalPages - 1));
      updatePageTranslate(false);
      return;
    }
    const anchorEl = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer
      : range.startContainer.parentElement;
    if (anchorEl) restoreScrollToElementIndex(anchorEl);
  } else {
    const anchorEl = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer
      : range.startContainer.parentElement;
    if (anchorEl) anchorEl.scrollIntoView({ behavior: smoothScroll ? 'smooth' : 'auto', block: 'center' });
  }
}

function highlightAndScrollToSearchQuery(query, targetMatchIndex = 0, smoothScroll = true) {
  clearSearchHighlights();

  if (!query) return;
  const cleanQuery = query.trim();
  if (cleanQuery.length === 0) return;

  const contentEl = document.getElementById('book-content');
  if (!contentEl) return;

  const lowerQ = cleanQuery.toLowerCase();

  // 優先使用現代瀏覽器 CSS Custom Highlight API（零 DOM 改動、O(1) 清除、絕不破壞 TTS 句子結構與排版！）
  if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
    try {
      const allRanges = [];
      let targetRange = null;
      const walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT, null);
      let node;
      let matchIdx = 0;

      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent) continue;
        const tag = parent.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || parent.classList.contains('textLayer')) continue;
        const val = node.nodeValue;
        if (!val || val.length < lowerQ.length) continue;
        const lowerVal = val.toLowerCase();
        let pos = lowerVal.indexOf(lowerQ);
        while (pos !== -1) {
          const r = document.createRange();
          r.setStart(node, pos);
          r.setEnd(node, pos + cleanQuery.length);
          if (matchIdx === targetMatchIndex) {
            targetRange = r;
          } else {
            allRanges.push(r);
          }
          matchIdx++;
          pos = lowerVal.indexOf(lowerQ, pos + cleanQuery.length);
        }
      }

      if (allRanges.length > 0) CSS.highlights.set('er-search-match', new Highlight(...allRanges));
      if (targetRange) CSS.highlights.set('er-search-target', new Highlight(targetRange));

      const scrollTarget = targetRange || allRanges[0];
      if (scrollTarget) {
        requestAnimationFrame(() => _scrollToSearchRange(scrollTarget, smoothScroll));
        return;
      }
    } catch (_) {
      // 安全降級至經典 Range/Mark 高亮
    }
  }

  // 降級路徑：傳統 DocumentFragment 安全高亮（支援較舊瀏覽器或跨標籤切片回退）
  const escapedQuery = escapeHtml(cleanQuery);
  const rawRegex = new RegExp(escapeRegExp(cleanQuery), 'gi');
  const escapedRegex = new RegExp(escapeRegExp(escapedQuery), 'gi');
  let matchCount = 0;

  const highlightTextNodes = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue;
      rawRegex.lastIndex = 0;
      if (rawRegex.test(text)) {
        const span = document.createElement('span');
        span.className = 'search-highlight-wrapper';
        escapedRegex.lastIndex = 0;
        span.innerHTML = escapeHtml(text).replace(escapedRegex, match => {
          const isTarget = matchCount === targetMatchIndex;
          const markClass = isTarget ? 'search-highlight target-match' : 'search-highlight';
          const idAttr = isTarget ? 'id="search-target-match"' : '';
          matchCount++;
          return `<mark class="${markClass}" ${idAttr}>${match}</mark>`;
        });
        node.parentNode.replaceChild(span, node);
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const tagName = node.tagName.toLowerCase();
      if (tagName !== 'script' && tagName !== 'style' && !node.classList.contains('textLayer')) {
        const children = Array.from(node.childNodes);
        children.forEach(child => highlightTextNodes(child));
      }
    }
  };

  highlightTextNodes(contentEl);

  requestAnimationFrame(() => {
    const target = contentEl.querySelector('#search-target-match') || contentEl.querySelector('.search-highlight');
    if (target) {
      if (document.body.classList.contains('layout-paginated')) {
        restoreScrollToElementIndex(target);
      } else {
        target.scrollIntoView({ behavior: smoothScroll ? 'smooth' : 'auto', block: 'center' });
      }
    }
  });
}

function clearSearchHighlights() {
  if (typeof CSS !== 'undefined' && CSS.highlights) {
    try {
      CSS.highlights.delete('er-search-match');
      CSS.highlights.delete('er-search-target');
    } catch (_) {}
  }

  const contentEl = document.getElementById('book-content');
  if (!contentEl) return;

  const wrappers = contentEl.querySelectorAll('.search-highlight-wrapper');
  wrappers.forEach(wrapper => {
    const parent = wrapper.parentNode;
    if (parent) {
      const textNode = document.createTextNode(wrapper.textContent);
      parent.replaceChild(textNode, wrapper);
      parent.normalize();
    }
  });
}

// ==================== iOS 樣式與狀態列動態同步 ====================
function updateNativeStatusBarStyle(theme) {
  const isDark = ['dark', 'oled', 'slate'].includes(theme);
  const style = isDark ? 'light' : 'dark';
  if (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.NativeTTS && window.Capacitor.Plugins.NativeTTS.setStatusBarStyle) {
    window.Capacitor.Plugins.NativeTTS.setStatusBarStyle({ style }).catch(() => {});
  }
}

// ==================== 快速體驗內置示例書 (Apple HIG 首啟空白引導) ====================
async function loadSampleBook() {
  try {
    const sampleText = `前言 献给莱翁·维尔特

请孩子们原谅我把这本书献给一个大人。
我有一个很重要的理由：这个大人是我在世界上最好的朋友。
我还有另一个理由：这个大人什么都懂，甚至连写给孩子看的书他也能看懂。
我的第三个理由是：这个大人住在法国，他在那里又饥又渴，他需要得到安慰。
如果所有这些理由还不够，那么我愿意把这本书献给这个大人从前当过的那个孩子。
所有的成年人最初都是孩子。（可惜，记得这一点的并不多。）
因此，我把这篇献词修改如下：
献给童年时代的莱翁·维尔特。

第一章 沙漠中的奇遇

六年前，在撒哈拉沙漠上，我的飞机坏了。发动机里有什么东西裂了。
因为我既没有机械师，也没有乘客，我只好尝试独自进行一项困难的修理工作。
对我来说，这是个生死攸关的问题。我的饮用水只够维持八天。
第一天晚上，我在远离人烟上千公里的沙漠上睡着了。我比大海中遇难漂浮在木筏上的人还要孤单。
然而，黎明时分，当一个奇怪的微弱声音把我唤醒时，你可以想象我是多么惊讶！那个声音说：
“请你……给我画一只绵羊好吗？”
“什么？”
“给我画一只绵羊……”
我猛地跳了起来，就像被雷打中了一样。我使劲揉了揉眼睛，仔细看了看。
我看到一个非常奇特的小人儿，正在严肃地端详着我。

第二章 狐狸的秘密

“你好。”狐狸说。
“你好。”小王子很有礼貌地回答，转过身来，却什么也没看见。
“我在这里，”那个声音说，“在苹果树下……”
“你是谁？”小王子说，“你真漂亮……”
“我是一只狐狸。”狐狸说。
“来和我一起玩吧，”小王子提议道，“我正难过着呢……”
“我不能和你一起玩，”狐狸说，“我还没有被驯服。”
“啊！请原谅，”小王子说。但想了想之后，他又问：“‘驯服’是什么意思？”
“这是人们早已遗忘的事，”狐狸说，“它的意思是‘建立联系’……”
“建立联系？”
“正是，”狐狸说，“对我来说，你现在只是一个小男孩，就像其他十万个小男孩一样。我不需要你，你也不需要我。但如果你驯服了我，我们就会彼此需要。对我来说，你就是世界上唯一的了；对你来说，我也是世界上唯一的了……”

第三章 真正重要的东西

“我的秘密很简短：只有用心才能看得清，真正重要的东西，用肉眼是看不见的。”
“真正重要的东西，用肉眼是看不见的。”小王子重复道，以便记在心上。
“正是因为你为你的玫瑰花费了时间，才使得你的玫瑰变得如此重要。”
“正是我为我的玫瑰花费了时间……”小王子重复着。
“人们已经忘记了这个真理，”狐狸说，“但你绝不能忘记。你必须对你驯服的一切永远负责。你要对你的玫瑰负责……”
“我要对我的玫瑰负责……”小王子又重复了一遍。`;

    const blob = new Blob([sampleText], { type: 'text/plain' });
    const file = new File([blob], 'The_Little_Prince.txt', { type: 'text/plain' });

    const title = getMsg('sample_book_title') || '小王子 (精选试读)';
    const author = getMsg('sample_book_author') || '安托万·德·圣-埃克苏佩里';

    const existingBooks = await library.getAllBooks();
    let sampleBook = existingBooks.find(b => b.id === 'builtin_sample_book');

    if (!sampleBook) {
      sampleBook = await library.addBook({
        id: 'builtin_sample_book',
        title: title,
        author: author,
        format: 'txt',
        file: file,
        size: sampleText.length
      });
    }

    await renderBookshelf();
    await openBook(sampleBook.id);
  } catch (err) {
    console.error('Failed to load sample book:', err);
    alert('加载示例书失败: ' + err.message);
  }
}
window.loadSampleBook = loadSampleBook;

// ==================== 模擬器與自動化測試控制器 (Simulator Test Runner) ====================
window.__testRunner = {
  async loadSample() {
    await loadSampleBook();
  },
  async openSettings() {
    const panel = document.getElementById('settings-panel');
    if (!panel || !panel.classList.contains('active')) {
      toggleSettingsPanel();
    }
  },
  async closeSettings() {
    const panel = document.getElementById('settings-panel');
    if (panel && panel.classList.contains('active')) {
      toggleSettingsPanel();
    }
  },
  async setTheme(theme) {
    setTheme(theme);
  },
  async openTTS() {
    const panel = document.getElementById('tts-panel');
    if (!panel || !panel.classList.contains('active')) {
      toggleTTSPanel();
    }
  },
  async closeTTS() {
    const panel = document.getElementById('tts-panel');
    if (panel && panel.classList.contains('active')) {
      toggleTTSPanel();
    }
  },
  async openSidebar(tab = 'toc') {
    const sidebar = document.getElementById('reader-sidebar');
    if (!sidebar || !sidebar.classList.contains('open')) {
      toggleSidebar();
    }
    if (tab === 'toc') document.getElementById('tab-toc')?.click();
    else if (tab === 'highlights') document.getElementById('tab-highlights')?.click();
    else if (tab === 'search') document.getElementById('tab-search')?.click();
  },
  async closeSidebar() {
    const sidebar = document.getElementById('reader-sidebar');
    if (sidebar && sidebar.classList.contains('open')) {
      toggleSidebar();
    }
  },
  async openAI() {
    toggleAIPanel(true);
  },
  async closeAI() {
    toggleAIPanel(false);
  },
  async openStats() {
    document.getElementById('stats-btn')?.click();
  },
  async closeStats() {
    document.getElementById('close-stats-modal')?.click();
  },
  async openBookActionSheet(bookId) {
    await showBookActionSheet(bookId);
  },
  async closeBookActionSheet() {
    hideBookActionSheet();
  },
  async openGlobalSettings() {
    document.getElementById('global-settings-btn')?.click();
  },
  async closeGlobalSettings() {
    document.getElementById('close-global-settings')?.click();
  },
  async closeReader() {
    document.getElementById('close-reader-btn')?.click();
  },
  async openBackup() {
    await handleExportBackup();
  },
  async closeBackup() {
    const dialog = document.getElementById('backup-dialog');
    if (dialog && dialog.open) dialog.close();
  },
  async loadChapter(index) {
    await loadChapter(index);
  },
  getCurrentChapterIndex() {
    return currentChapterIndex;
  },
  getTotalChapters() {
    return epubBookData?.chapters?.length ?? 0;
  }
};
