// reader/state.js
// 单一数据源 (Single Source of Truth) 状态层：
// 1. GlobalPrefsStore — 全局阅读与 TTS 偏好统一 Schema 存取与自动全量同步（零手工白名单）
// 2. BookStateManager — 单书阅读位置 (position) 与单书偏好 (prefs) 解耦保管、独立时间戳仲裁 + WAL 崩溃恢复快照

export const BOOK_PREF_KEYS = [
  'theme',
  'fontFamily',
  'fontSize',
  'lineHeight',
  'marginWidth',
  'marginWidthScroll',
  'marginWidthPaginated',
  'marginTop',
  'marginBottom',
  'pagePadding',
  'pagesDisplayed',
  'paperTexture',
  'transitionEffect',
  'layoutMode',
  'ttsRate',
  'ttsVoice'
];

export const BOOK_POSITION_KEYS = [
  'percent',
  'chapterIndex',
  'elementIndex',
  'currentPageIndex',
  'scrollTop',
  'activeSentenceIndex',
  'ttsActiveSentenceIndex',
  'ttsChapterIndex',
  'pdfPage',
  'comicImageIndex'
];

const BOOK_PREF_KEY_SET = new Set(BOOK_PREF_KEYS);
const BOOK_POSITION_KEY_SET = new Set(BOOK_POSITION_KEYS);

const GLOBAL_PREFS_STORAGE_KEY = 'edgereader_global_prefs_v2';
const PENDING_WAL_PREFIX = 'edgereader_pending_state_';
const LEGACY_PROGRESS_PREFIX = 'edgereader_progress_';

function _safeLSGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch (_) {
    return null;
  }
}

function _safeLSSet(key, val) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
  } catch (_) {}
}

function _safeLSRemove(key) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  } catch (_) {}
}

function _parseJsonOrRaw(raw, fallback = undefined) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return raw;
  }
}

function _isValidNumber(v, min = -Infinity, max = Infinity) {
  if (v === null || v === undefined || v === '') return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max;
}

// 全局偏好统一 Schema 注册表：未来新增任何全局开关/偏好，只需在此注册一项，即可自动落盘与跨端同步
export const GLOBAL_PREFS_SCHEMA = {
  theme: {
    default: 'ocean',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  fontFamily: {
    default: 'font-lxgw',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  fontSize: {
    default: 19,
    sanitize: (v) => (_isValidNumber(v, 10, 60) ? Number(v) : undefined)
  },
  lineHeight: {
    default: 1.5,
    sanitize: (v) => (_isValidNumber(v, 1.0, 3.5) ? Number(v) : undefined)
  },
  marginWidth: {
    default: 5,
    sanitize: (v) => (_isValidNumber(v, 0, 40) ? Number(v) : undefined)
  },
  marginWidthScroll: {
    default: null,
    sanitize: (v) => (v === null ? null : (_isValidNumber(v, 0, 40) ? Number(v) : undefined))
  },
  marginWidthPaginated: {
    default: 5,
    sanitize: (v) => (_isValidNumber(v, 0, 40) ? Number(v) : undefined)
  },
  marginTop: {
    default: 50,
    sanitize: (v) => (_isValidNumber(v, 0, 200) ? Math.round(Number(v)) : undefined)
  },
  marginBottom: {
    default: 50,
    sanitize: (v) => (_isValidNumber(v, 0, 200) ? Math.round(Number(v)) : undefined)
  },
  pagePadding: {
    default: 40,
    sanitize: (v) => (_isValidNumber(v, 0, 200) ? Math.round(Number(v)) : undefined)
  },
  layoutMode: {
    default: 'paginated',
    sanitize: (v) => (v === 'paginated' || v === 'scroll' ? v : undefined)
  },
  pagesDisplayed: {
    default: 'auto',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  paperTexture: {
    default: 'texture-aged',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  transitionEffect: {
    default: 'slide',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  coverWidth: {
    default: '180',
    sanitize: (v) => (_isValidNumber(v, 80, 400) ? String(Math.round(Number(v))) : undefined)
  },
  ttsProvider: {
    default: 'edge',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  ttsRate: {
    default: 1.0,
    sanitize: (v) => (_isValidNumber(v, 0.5, 3.0) ? Number(v) : undefined)
  },
  ttsVoicePrefs: {
    default: {},
    sanitize: (v) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (typeof k === 'string' && typeof val === 'string' && val.trim()) {
          out[k] = val.trim();
        }
      }
      return out;
    }
  },
  ttsLastVoice: {
    default: '',
    sanitize: (v) => (typeof v === 'string' ? v.trim() : undefined)
  },
  ttsDefaultVoice: {
    default: '',
    sanitize: (v) => (typeof v === 'string' ? v.trim() : undefined)
  },
  ttsLanguage: {
    default: 'auto',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  ttsHighlightStyle: {
    default: 'highlight-style-theme',
    sanitize: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  },
  ttsOnlyEdge: {
    default: false,
    sanitize: (v) => (typeof v === 'boolean' ? v : undefined)
  },
  ttsSyncOffset: {
    default: 0,
    sanitize: (v) => (_isValidNumber(v, -2000, 2000) ? Number(v) : undefined)
  },
  customFolders: {
    default: [],
    sanitize: (v) => (Array.isArray(v) ? Array.from(new Set(v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))) : undefined)
  },
  deletedFolders: {
    default: [],
    sanitize: (v) => (Array.isArray(v) ? Array.from(new Set(v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))) : undefined)
  },
  aiPromptsTemplates: {
    default: null,
    sanitize: (v) => (v === null || Array.isArray(v) ? v : undefined)
  }
};

export const GLOBAL_PREF_KEYS = Object.keys(GLOBAL_PREFS_SCHEMA);

function _cloneDefault(val) {
  if (Array.isArray(val)) return [...val];
  if (val && typeof val === 'object') return { ...val };
  return val;
}

export function createDefaultGlobalPrefs() {
  const out = {};
  for (const key of GLOBAL_PREF_KEYS) {
    out[key] = _cloneDefault(GLOBAL_PREFS_SCHEMA[key].default);
  }
  return out;
}

// =====================================================================
// 1. GlobalPrefsStore — 全局偏好的单一数据源
// =====================================================================
export class GlobalPrefsStore {
  constructor() {
    this.values = createDefaultGlobalPrefs();
    this.updatedAt = 0;
    this.listeners = new Set();
    this._loaded = false;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _notify(changedKeys) {
    if (!changedKeys || changedKeys.length === 0) return;
    for (const fn of this.listeners) {
      try {
        fn({ values: this.values, updatedAt: this.updatedAt, changedKeys });
      } catch (_) {}
    }
  }

  // 同步初始化（立即可用，兼容 Web / iOS / Android / Node 测试）
  loadSync() {
    const next = createDefaultGlobalPrefs();
    let updatedAt = 0;

    // 1. 先尝试读取旧版散落键值作为基线（保证老版本无缝迁移，且兼容外部直接写入 legacy 键的测试/旧代码）
    const legacyTs = parseInt(_safeLSGet('edgereader_settings_updated_at') || '0', 10) || 0;
    for (const key of GLOBAL_PREF_KEYS) {
      if (key === 'customFolders') {
        const raw = _safeLSGet('edgereader_custom_folders') || _safeLSGet('custom_folders');
        const parsed = _parseJsonOrRaw(raw, undefined);
        const clean = GLOBAL_PREFS_SCHEMA.customFolders.sanitize(parsed);
        if (clean !== undefined) next.customFolders = clean;
        continue;
      }
      if (key === 'deletedFolders') {
        const raw = _safeLSGet('edgereader_deleted_folders');
        const parsed = _parseJsonOrRaw(raw, undefined);
        const clean = GLOBAL_PREFS_SCHEMA.deletedFolders.sanitize(parsed);
        if (clean !== undefined) next.deletedFolders = clean;
        continue;
      }
      const raw = _safeLSGet(key);
      if (raw !== null && raw !== undefined && raw !== '') {
        const parsed = _parseJsonOrRaw(raw, undefined);
        const clean = GLOBAL_PREFS_SCHEMA[key].sanitize(parsed);
        if (clean !== undefined) next[key] = clean;
      }
    }
    updatedAt = legacyTs;

    // 2. 再叠加统一 v2 信封（若 v2 存在且不晚于 legacyTs，或作为主源）
    const rawV2 = _safeLSGet(GLOBAL_PREFS_STORAGE_KEY);
    if (rawV2) {
      const parsedV2 = _parseJsonOrRaw(rawV2, null);
      if (parsedV2 && typeof parsedV2 === 'object' && parsedV2.values && typeof parsedV2.values === 'object') {
        const v2Ts = Number(parsedV2.updatedAt) || 0;
        // 仅当 v2 时间戳 >= legacyTs 时，v2 字段优先（保证旧测试或外部脚本直接改 localStorage + legacyTs 时仍能生效）
        if (v2Ts >= legacyTs) {
          for (const key of GLOBAL_PREF_KEYS) {
            if (parsedV2.values[key] !== undefined) {
              const clean = GLOBAL_PREFS_SCHEMA[key].sanitize(parsedV2.values[key]);
              if (clean !== undefined) next[key] = clean;
            }
          }
          updatedAt = v2Ts;
        }
      }
    }

    this.values = next;
    this.updatedAt = updatedAt;
    this._loaded = true;
    return this.values;
  }

  // 异步校准（在 Chrome Extension 环境下同时合并 chrome.storage.local）
  async load() {
    this.loadSync();
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === 'function') {
      const isNativeExtension = Boolean(chrome.runtime && chrome.runtime.id);
      if (isNativeExtension) {
        const keysToRead = [GLOBAL_PREFS_STORAGE_KEY, ...GLOBAL_PREF_KEYS];
        const res = await new Promise((resolve) => {
          try {
            chrome.storage.local.get(keysToRead, (r) => resolve(r || {}));
          } catch (_) {
            resolve({});
          }
        });
        const v2 = res[GLOBAL_PREFS_STORAGE_KEY];
        if (v2 && typeof v2 === 'object' && v2.values && (Number(v2.updatedAt) || 0) >= this.updatedAt) {
          for (const key of GLOBAL_PREF_KEYS) {
            if (v2.values[key] !== undefined) {
              const clean = GLOBAL_PREFS_SCHEMA[key].sanitize(v2.values[key]);
              if (clean !== undefined) this.values[key] = clean;
            }
          }
          this.updatedAt = Number(v2.updatedAt) || this.updatedAt;
        } else {
          for (const key of GLOBAL_PREF_KEYS) {
            if (res[key] !== undefined) {
              const clean = GLOBAL_PREFS_SCHEMA[key].sanitize(res[key]);
              if (clean !== undefined) this.values[key] = clean;
            }
          }
        }
      }
    }
    return this.values;
  }

  get(key, fallback = undefined) {
    if (!this._loaded) this.loadSync();
    const val = this.values[key];
    if (val !== undefined && val !== null) return val;
    if (fallback !== undefined) return fallback;
    return GLOBAL_PREFS_SCHEMA[key] ? _cloneDefault(GLOBAL_PREFS_SCHEMA[key].default) : undefined;
  }

  getAll() {
    if (!this._loaded) this.loadSync();
    return { ...this.values };
  }

  set(key, value, options = {}) {
    return this.setMany({ [key]: value }, options);
  }

  setMany(patch, options = {}) {
    if (!this._loaded) this.loadSync();
    if (!patch || typeof patch !== 'object') return false;

    const changedKeys = [];
    for (const [key, rawVal] of Object.entries(patch)) {
      const def = GLOBAL_PREFS_SCHEMA[key];
      if (!def) continue;
      const clean = def.sanitize(rawVal);
      if (clean === undefined) continue;
      const prev = this.values[key];
      const isSame = (typeof clean === 'object' && clean !== null)
        ? JSON.stringify(prev) === JSON.stringify(clean)
        : prev === clean;
      if (!isSame || options.force) {
        this.values[key] = clean;
        changedKeys.push(key);
      }
    }

    if (changedKeys.length === 0 && !options.touchTimestamp) return false;

    if (options.updatedAt !== undefined) {
      this.updatedAt = Number(options.updatedAt) || this.updatedAt;
    } else if (options.touchTimestamp !== false) {
      this.updatedAt = Math.max(Date.now(), this.updatedAt + 1);
    }

    this._persist(changedKeys);
    this._notify(changedKeys);
    return true;
  }

  _persist(changedKeys = GLOBAL_PREF_KEYS) {
    const envelope = {
      schemaVersion: 2,
      updatedAt: this.updatedAt,
      values: this.values
    };
    _safeLSSet(GLOBAL_PREFS_STORAGE_KEY, JSON.stringify(envelope));
    _safeLSSet('edgereader_settings_updated_at', String(this.updatedAt));

    // 镜像兼容键（确保 theme-init.js 零闪屏脚本、library.js 文件夹墓碑工具及旧代码无缝可读）
    const extPayload = { [GLOBAL_PREFS_STORAGE_KEY]: envelope };
    const keysToMirror = changedKeys && changedKeys.length > 0 ? changedKeys : GLOBAL_PREF_KEYS;
    for (const key of keysToMirror) {
      const val = this.values[key];
      if (val === undefined) continue;
      if (key === 'customFolders') {
        const s = JSON.stringify(val);
        _safeLSSet('edgereader_custom_folders', s);
        _safeLSSet('custom_folders', s);
      } else if (key === 'deletedFolders') {
        _safeLSSet('edgereader_deleted_folders', JSON.stringify(val));
      } else if (key === 'coverWidth') {
        _safeLSSet('coverWidth', String(val));
      } else if (val !== null) {
        _safeLSSet(key, JSON.stringify(val));
      }
      extPayload[key] = val;
    }

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
      const isNativeExtension = Boolean(chrome.runtime && chrome.runtime.id);
      if (isNativeExtension) {
        try {
          chrome.storage.local.set(extPayload);
        } catch (_) {}
      }
    }
  }

  // 导出为 config/settings.json（同时携带 v2 values 与顶层兼容字段，兼容旧版本客户端）
  exportForSync() {
    this.loadSync();
    const cleanDeleted = Array.isArray(this.values.deletedFolders) ? this.values.deletedFolders : [];
    const cleanFolders = Array.isArray(this.values.customFolders)
      ? this.values.customFolders.filter(f => !cleanDeleted.includes(f))
      : [];
    const values = {
      ...this.values,
      customFolders: cleanFolders,
      deletedFolders: cleanDeleted
    };
    return {
      version: '2.0',
      schemaVersion: 2,
      updatedAt: this.updatedAt || Date.now(),
      values,
      // 顶层扁平兼容字段（兼容旧版 Edge-Reader 读取 config/settings.json）
      ...values
    };
  }

  // 与远端 config/settings.json 双向智能合并（零白名单，自动覆盖 GLOBAL_PREFS_SCHEMA 中所有字段）
  mergeFromSync(remoteSettings, options = {}) {
    this.loadSync();
    if (!remoteSettings || typeof remoteSettings !== 'object') {
      const payload = this.exportForSync();
      if (!this.updatedAt) {
        this.updatedAt = payload.updatedAt;
        this._persist([]);
      }
      return {
        changedLocal: false,
        needsRemotePush: true,
        payloadToPush: payload
      };
    }

    const remoteUpdatedAt = Number(remoteSettings.updatedAt) || 0;
    const localUpdatedAt = Number(this.updatedAt) || 0;

    // 兼容读取远端 v2 (remoteSettings.values) 或 v1 顶层扁平字段
    const remoteSource = (remoteSettings.values && typeof remoteSettings.values === 'object')
      ? { ...remoteSettings, ...remoteSettings.values }
      : remoteSettings;

    // 文件夹墓碑永远做并集（彻底杜绝已删空文件夹复活）
    const localDeleted = Array.isArray(this.values.deletedFolders) ? this.values.deletedFolders : [];
    const remoteDeleted = Array.isArray(remoteSource.deletedFolders) ? remoteSource.deletedFolders : [];
    const mergedDeleted = Array.from(new Set([...localDeleted, ...remoteDeleted]));
    const deletedChangedRemote = mergedDeleted.length !== remoteDeleted.length;
    const deletedChangedLocal = mergedDeleted.length !== localDeleted.length;

    if (remoteUpdatedAt > localUpdatedAt) {
      const incomingPatch = { deletedFolders: mergedDeleted };
      for (const key of GLOBAL_PREF_KEYS) {
        if (key === 'deletedFolders') continue;
        if (remoteSource[key] !== undefined && remoteSource[key] !== null) {
          const clean = GLOBAL_PREFS_SCHEMA[key].sanitize(remoteSource[key]);
          if (clean !== undefined) incomingPatch[key] = clean;
        }
      }
      if (Array.isArray(incomingPatch.customFolders)) {
        incomingPatch.customFolders = incomingPatch.customFolders.filter(f => !mergedDeleted.includes(f));
      }

      this.setMany(incomingPatch, { updatedAt: remoteUpdatedAt, force: true });

      const needsRemotePush = Boolean(deletedChangedRemote || options.forceReencrypt);
      return {
        changedLocal: true,
        needsRemotePush,
        payloadToPush: needsRemotePush ? this.exportForSync() : null
      };
    }

    if (deletedChangedLocal) {
      const cleanLocalFolders = (Array.isArray(this.values.customFolders) ? this.values.customFolders : [])
        .filter(f => !mergedDeleted.includes(f));
      this.setMany(
        { deletedFolders: mergedDeleted, customFolders: cleanLocalFolders },
        { updatedAt: localUpdatedAt || Date.now(), force: true }
      );
    }

    const needsRemotePush = Boolean(
      localUpdatedAt > remoteUpdatedAt ||
      deletedChangedRemote ||
      options.forceReencrypt ||
      Number(remoteSettings.schemaVersion || 0) < 2
    );
    return {
      changedLocal: deletedChangedLocal,
      needsRemotePush,
      payloadToPush: needsRemotePush ? this.exportForSync() : null
    };
  }
}

// =====================================================================
// 2. 单书状态模型：阅读位置 (position) 与单书偏好 (prefs) 彻底解耦
// =====================================================================

function _sanitizeBookPref(key, value) {
  if (value === undefined || value === null) return undefined;
  if (GLOBAL_PREFS_SCHEMA[key]) {
    return GLOBAL_PREFS_SCHEMA[key].sanitize(value);
  }
  if (key === 'ttsVoice') {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }
  return value;
}

export function splitProgressPatch(patch) {
  const position = {};
  const prefs = {};
  if (!patch || typeof patch !== 'object') return { position, prefs };

  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    if (key === 'lastUpdated' || key === 'updatedAt') continue;
    if (BOOK_PREF_KEY_SET.has(key)) {
      const clean = _sanitizeBookPref(key, val);
      if (clean !== undefined) prefs[key] = clean;
    } else if (BOOK_POSITION_KEY_SET.has(key) || !BOOK_PREF_KEY_SET.has(key)) {
      position[key] = val;
    }
  }
  return { position, prefs };
}

export function normalizeBookReadingState(book) {
  const fallbackTs = Number(book?.lastReadAt) || 0;
  const rs = (book && book.readingState && typeof book.readingState === 'object') ? book.readingState : null;
  const legacyProg = (book && book.progress && typeof book.progress === 'object') ? book.progress : {};

  const fromLegacy = splitProgressPatch(legacyProg);
  const legacyProgTs = Number(legacyProg.lastUpdated || legacyProg.updatedAt) || 0;
  const effectiveLegacyTs = Math.max(fallbackTs, legacyProgTs);

  let position = { ...fromLegacy.position };
  let prefs = { ...fromLegacy.prefs };
  let positionUpdatedAt = Object.keys(position).length > 0 ? effectiveLegacyTs : 0;
  let prefsUpdatedAt = Object.keys(prefs).length > 0 ? effectiveLegacyTs : 0;

  if (rs) {
    const rsPosTs = Number(rs.positionUpdatedAt) || 0;
    const rsPrefsTs = Number(rs.prefsUpdatedAt) || 0;

    if (rs.position && typeof rs.position === 'object') {
      // SSOT 路徑會同步寫入 readingState 與 progress（二者恆等）；若舊代碼直接修改了 book.progress，允許其自然生效不被舊 readingState 遮蔽
      position = { ...rs.position, ...fromLegacy.position };
      positionUpdatedAt = (effectiveLegacyTs > rsPosTs && Object.keys(fromLegacy.position).length > 0)
        ? effectiveLegacyTs
        : (rsPosTs || (Object.keys(position).length > 0 ? effectiveLegacyTs : 0));
    }

    if (rs.prefs && typeof rs.prefs === 'object') {
      const cleanRsPrefs = {};
      for (const [k, v] of Object.entries(rs.prefs)) {
        const clean = _sanitizeBookPref(k, v);
        if (clean !== undefined) cleanRsPrefs[k] = clean;
      }
      prefs = { ...cleanRsPrefs, ...fromLegacy.prefs };
      prefsUpdatedAt = (effectiveLegacyTs > rsPrefsTs && Object.keys(fromLegacy.prefs).length > 0)
        ? effectiveLegacyTs
        : (rsPrefsTs || (Object.keys(prefs).length > 0 ? effectiveLegacyTs : 0));
    }
  }

  return {
    position,
    positionUpdatedAt,
    prefs,
    prefsUpdatedAt
  };
}

export function flattenReadingStateToProgress(readingState) {
  if (!readingState || typeof readingState !== 'object') return {};
  return {
    ...(readingState.position || {}),
    ...(readingState.prefs || {})
  };
}

// 单书阅读状态双向合并（position 与 prefs 各自按独立时间戳仲裁，互不干扰！）
export function mergeBookReadingStates(localBook, remoteBook) {
  const localState = normalizeBookReadingState(localBook);
  const remoteState = normalizeBookReadingState(remoteBook);

  const localPct = Number(localState.position.percent) || 0;
  const remotePct = Number(remoteState.position.percent) || 0;

  // A. 阅读位置合并：严格防零覆写（0% 绝不覆盖 >0%），其余按 positionUpdatedAt 胜出
  let mergedPosition;
  let mergedPosTs;
  if (localPct === 0 && remotePct > 0) {
    mergedPosition = { ...localState.position, ...remoteState.position };
    mergedPosTs = Math.max(localState.positionUpdatedAt, remoteState.positionUpdatedAt);
  } else if (localPct > 0 && remotePct === 0) {
    mergedPosition = { ...remoteState.position, ...localState.position };
    mergedPosTs = localState.positionUpdatedAt;
  } else if (remoteState.positionUpdatedAt > localState.positionUpdatedAt) {
    mergedPosition = { ...localState.position, ...remoteState.position };
    mergedPosTs = remoteState.positionUpdatedAt;
  } else if (localState.positionUpdatedAt > remoteState.positionUpdatedAt) {
    mergedPosition = { ...remoteState.position, ...localState.position };
    mergedPosTs = localState.positionUpdatedAt;
  } else {
    mergedPosition = (remotePct > localPct)
      ? { ...localState.position, ...remoteState.position }
      : { ...remoteState.position, ...localState.position };
    mergedPosTs = Math.max(localState.positionUpdatedAt, remoteState.positionUpdatedAt);
  }

  // B. 单书排版/语音偏好合并：完全不受 percent===0 影响，严格按 prefsUpdatedAt 仲裁，并自动补齐缺失键
  let mergedPrefs;
  let mergedPrefsTs;
  if (remoteState.prefsUpdatedAt > localState.prefsUpdatedAt) {
    mergedPrefs = { ...localState.prefs, ...remoteState.prefs };
    mergedPrefsTs = remoteState.prefsUpdatedAt;
  } else if (localState.prefsUpdatedAt > remoteState.prefsUpdatedAt) {
    mergedPrefs = { ...remoteState.prefs, ...localState.prefs };
    mergedPrefsTs = localState.prefsUpdatedAt;
  } else {
    // 时间戳相等时：远端非空偏好补齐本地，已有键保留
    mergedPrefs = { ...remoteState.prefs, ...localState.prefs };
    mergedPrefsTs = Math.max(localState.prefsUpdatedAt, remoteState.prefsUpdatedAt);
  }

  const readingState = {
    position: mergedPosition,
    positionUpdatedAt: mergedPosTs,
    prefs: mergedPrefs,
    prefsUpdatedAt: mergedPrefsTs
  };

  return {
    readingState,
    progress: flattenReadingStateToProgress(readingState),
    lastReadAt: Math.max(
      Number(localBook?.lastReadAt) || 0,
      Number(remoteBook?.lastReadAt) || 0,
      mergedPosTs,
      mergedPrefsTs
    )
  };
}

export function computeBookPrefsSignature(book) {
  const state = normalizeBookReadingState(book);
  return BOOK_PREF_KEYS.map(k => (state.prefs[k] !== undefined && state.prefs[k] !== null ? String(state.prefs[k]) : '')).join('~');
}

export function computeBookPositionSignature(book) {
  const state = normalizeBookReadingState(book);
  const p = state.position || {};
  return [
    Number(p.percent) || 0,
    Number(p.chapterIndex) || 0,
    Number(p.elementIndex) || 0,
    Number(p.currentPageIndex) || 0,
    Number(p.activeSentenceIndex) || 0,
    Number(p.ttsChapterIndex) || 0,
    Number(p.ttsActiveSentenceIndex) || 0
  ].join('~');
}

// =====================================================================
// 3. BookStateManager — 单书读写统一入口（内存缓冲 + 临时 WAL + 落盘即清）
// =====================================================================
export class BookStateManager {
  constructor(library, options = {}) {
    this.library = library;
    this.onFlushedBook = options.onFlushedBook || null;
    this.debounceMs = options.debounceMs ?? 1000;
    this.idbFlushDelayMs = options.idbFlushDelayMs ?? 3500;

    // 按 bookId 分别缓冲待合并的 position/prefs，彻底消除多书/多操作互相覆盖
    this._debouncedBuffers = new Map(); // bookId -> { position, prefs, positionFn, positionUpdatedAt, prefsUpdatedAt, timer }
    this._pendingIdbQueue = new Map();  // bookId -> { position, prefs, positionUpdatedAt, prefsUpdatedAt }
    this._idbFlushTimer = null;
    this._flushPromise = null;
  }

  _walKey(bookId) {
    return `${PENDING_WAL_PREFIX}${bookId}`;
  }

  _legacyWalKey(bookId) {
    return `${LEGACY_PROGRESS_PREFIX}${bookId}`;
  }

  // 读取尚未落盘的临时 WAL 快照（兼容迁移旧版 edgereader_progress_*）
  readPendingWAL(bookId) {
    if (!bookId) return null;
    const rawNew = _safeLSGet(this._walKey(bookId));
    if (rawNew) {
      const parsed = _parseJsonOrRaw(rawNew, null);
      if (parsed && typeof parsed === 'object') return parsed;
    }
    const rawLegacy = _safeLSGet(this._legacyWalKey(bookId));
    if (rawLegacy) {
      const parsed = _parseJsonOrRaw(rawLegacy, null);
      if (parsed && typeof parsed === 'object') {
        const ts = Number(parsed.lastUpdated || parsed.updatedAt) || 0;
        const { position, prefs } = splitProgressPatch(parsed);
        return {
          position,
          positionUpdatedAt: Object.keys(position).length > 0 ? ts : 0,
          prefs,
          prefsUpdatedAt: Object.keys(prefs).length > 0 ? ts : 0,
          isLegacy: true
        };
      }
    }
    return null;
  }

  _writeWAL(bookId, entry) {
    if (!bookId || !entry) return;
    const existing = this.readPendingWAL(bookId);
    const merged = {
      position: { ...(existing?.position || {}), ...(entry.position || {}) },
      positionUpdatedAt: Math.max(Number(existing?.positionUpdatedAt) || 0, Number(entry.positionUpdatedAt) || 0),
      prefs: { ...(existing?.prefs || {}), ...(entry.prefs || {}) },
      prefsUpdatedAt: Math.max(Number(existing?.prefsUpdatedAt) || 0, Number(entry.prefsUpdatedAt) || 0)
    };
    _safeLSSet(this._walKey(bookId), JSON.stringify(merged));
    // 清理旧键，避免两本账并存
    _safeLSRemove(this._legacyWalKey(bookId));
  }

  // 落盘成功后立即删除 WAL（确保 IndexedDB 永远是唯一的持久副本！）
  clearWAL(bookId, onlyIfOlderThanTs = null) {
    if (!bookId) return;
    if (onlyIfOlderThanTs !== null && onlyIfOlderThanTs !== undefined) {
      const wal = this.readPendingWAL(bookId);
      if (!wal) return;
      const walTs = Math.max(Number(wal.positionUpdatedAt) || 0, Number(wal.prefsUpdatedAt) || 0);
      if (walTs > Number(onlyIfOlderThanTs)) return;
    }
    _safeLSRemove(this._walKey(bookId));
    _safeLSRemove(this._legacyWalKey(bookId));
  }

  // 将某本书与可能存在的未落盘崩溃快照（WAL）无损合并；若检测到未落盘快照比 IndexedDB 更新，返回合并结果并自动排入补写
  hydrateBook(book, options = {}) {
    if (!book || !book.id) return book;
    const baseState = normalizeBookReadingState(book);
    const wal = this.readPendingWAL(book.id);

    let finalState = baseState;
    let recoveredFromWAL = false;

    if (wal) {
      const walMaxTs = Math.max(Number(wal.positionUpdatedAt) || 0, Number(wal.prefsUpdatedAt) || 0);
      const baseMaxTs = Math.max(baseState.positionUpdatedAt, baseState.prefsUpdatedAt, Number(book.lastReadAt) || 0);
      const hasBaseState = Object.keys(baseState.position).length > 0 || Object.keys(baseState.prefs).length > 0;

      if (walMaxTs > baseMaxTs || !hasBaseState) {
        const walPseudoBook = {
          lastReadAt: walMaxTs,
          readingState: wal,
          progress: flattenReadingStateToProgress(wal)
        };
        const merged = mergeBookReadingStates(book, walPseudoBook);
        finalState = merged.readingState;
        book.lastReadAt = merged.lastReadAt;
        recoveredFromWAL = true;
      } else {
        // WAL 早於或等於主庫 IndexedDB，屬於已落盤或過期快照，直接清理避免殘留
        this.clearWAL(book.id);
      }
    }

    book.readingState = finalState;
    book.progress = flattenReadingStateToProgress(finalState);

    if (recoveredFromWAL && options.autoFlushRecovered !== false && this.library) {
      this._enqueueIdbWrite(book.id, finalState);
    }
    return book;
  }

  // 统一更新入口：自动按 key 分类为 position 或 prefs，累积合并永不互相覆盖
  update(book, patchOrFn, options = {}) {
    const bookId = typeof book === 'object' ? book?.id : book;
    if (!bookId) return;

    const now = Date.now();
    let buf = this._debouncedBuffers.get(bookId);
    if (!buf) {
      buf = {
        bookRef: typeof book === 'object' ? book : null,
        position: {},
        prefs: {},
        positionFn: null,
        positionUpdatedAt: 0,
        prefsUpdatedAt: 0,
        timer: null
      };
      this._debouncedBuffers.set(bookId, buf);
    } else if (typeof book === 'object' && book) {
      buf.bookRef = book;
    }

    if (typeof patchOrFn === 'function') {
      buf.positionFn = patchOrFn;
      buf.positionUpdatedAt = Math.max(buf.positionUpdatedAt, now);
    } else if (patchOrFn && typeof patchOrFn === 'object') {
      const { position, prefs } = splitProgressPatch(patchOrFn);
      if (Object.keys(position).length > 0) {
        Object.assign(buf.position, position);
        buf.positionUpdatedAt = Math.max(buf.positionUpdatedAt, now);
      }
      if (Object.keys(prefs).length > 0) {
        Object.assign(buf.prefs, prefs);
        buf.prefsUpdatedAt = Math.max(buf.prefsUpdatedAt, now);
      }
      // 同步反映到内存中的 currentBook，保证任意同步读取立即可见最新值
      if (buf.bookRef) {
        const curState = normalizeBookReadingState(buf.bookRef);
        if (Object.keys(position).length > 0) {
          curState.position = { ...curState.position, ...position };
          curState.positionUpdatedAt = buf.positionUpdatedAt;
        }
        if (Object.keys(prefs).length > 0) {
          curState.prefs = { ...curState.prefs, ...prefs };
          curState.prefsUpdatedAt = buf.prefsUpdatedAt;
        }
        buf.bookRef.readingState = curState;
        buf.bookRef.progress = flattenReadingStateToProgress(curState);
      }
    }

    if (options.immediate) {
      this._commitBuffer(bookId);
      return;
    }

    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = setTimeout(() => {
      this._commitBuffer(bookId);
    }, this.debounceMs);
  }

  _commitBuffer(bookId) {
    const buf = this._debouncedBuffers.get(bookId);
    if (!buf) return;
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }
    this._debouncedBuffers.delete(bookId);

    const position = { ...buf.position };
    let positionUpdatedAt = buf.positionUpdatedAt;
    const prefs = { ...buf.prefs };
    let prefsUpdatedAt = buf.prefsUpdatedAt;

    if (typeof buf.positionFn === 'function') {
      try {
        const fnPatch = buf.positionFn();
        if (fnPatch && typeof fnPatch === 'object') {
          const split = splitProgressPatch(fnPatch);
          if (Object.keys(split.position).length > 0) {
            Object.assign(position, split.position);
            positionUpdatedAt = Math.max(positionUpdatedAt, Date.now());
          }
          if (Object.keys(split.prefs).length > 0) {
            Object.assign(prefs, split.prefs);
            prefsUpdatedAt = Math.max(prefsUpdatedAt, Date.now());
          }
        }
      } catch (e) {
        console.warn('[BookStateManager] positionFn failed:', e);
      }
    }

    const hasPos = Object.keys(position).length > 0;
    const hasPrefs = Object.keys(prefs).length > 0;
    if (!hasPos && !hasPrefs) return;

    const entry = {
      position,
      positionUpdatedAt: hasPos ? positionUpdatedAt : 0,
      prefs,
      prefsUpdatedAt: hasPrefs ? prefsUpdatedAt : 0
    };

    if (buf.bookRef) {
      const curState = normalizeBookReadingState(buf.bookRef);
      if (hasPos) {
        curState.position = { ...curState.position, ...position };
        curState.positionUpdatedAt = Math.max(curState.positionUpdatedAt, entry.positionUpdatedAt);
      }
      if (hasPrefs) {
        curState.prefs = { ...curState.prefs, ...prefs };
        curState.prefsUpdatedAt = Math.max(curState.prefsUpdatedAt, entry.prefsUpdatedAt);
      }
      buf.bookRef.readingState = curState;
      buf.bookRef.progress = flattenReadingStateToProgress(curState);
    }

    // 写入临时 WAL 保护崩溃不丢，然后排入 IndexedDB 批量落盘
    this._writeWAL(bookId, entry);
    this._enqueueIdbWrite(bookId, entry);
  }

  _enqueueIdbWrite(bookId, entry) {
    const existing = this._pendingIdbQueue.get(bookId) || {
      position: {},
      positionUpdatedAt: 0,
      prefs: {},
      prefsUpdatedAt: 0
    };
    this._pendingIdbQueue.set(bookId, {
      position: { ...existing.position, ...(entry.position || {}) },
      positionUpdatedAt: Math.max(existing.positionUpdatedAt, Number(entry.positionUpdatedAt) || 0),
      prefs: { ...existing.prefs, ...(entry.prefs || {}) },
      prefsUpdatedAt: Math.max(existing.prefsUpdatedAt, Number(entry.prefsUpdatedAt) || 0)
    });

    if (this._idbFlushTimer) return;
    this._idbFlushTimer = setTimeout(() => {
      this._idbFlushTimer = null;
      this.flush().catch((e) => console.warn('[BookStateManager] Auto flush failed:', e));
    }, this.idbFlushDelayMs);
  }

  // 强制将所有缓冲变更立刻落盘到 IndexedDB，并清理 WAL 快照
  async flush(onlyBookId = null) {
    if (onlyBookId) {
      this._commitBuffer(onlyBookId);
    } else {
      for (const id of Array.from(this._debouncedBuffers.keys())) {
        this._commitBuffer(id);
      }
    }

    if (this._idbFlushTimer) {
      clearTimeout(this._idbFlushTimer);
      this._idbFlushTimer = null;
    }

    const idsToFlush = onlyBookId
      ? (this._pendingIdbQueue.has(onlyBookId) ? [onlyBookId] : [])
      : Array.from(this._pendingIdbQueue.keys());

    if (idsToFlush.length === 0) return;

    const batch = [];
    for (const id of idsToFlush) {
      const entry = this._pendingIdbQueue.get(id);
      if (entry) {
        batch.push([id, entry]);
        this._pendingIdbQueue.delete(id);
      }
    }

    for (const [bookId, entry] of batch) {
      try {
        if (this.library && typeof this.library.updateReadingState === 'function') {
          await this.library.updateReadingState(bookId, entry);
        } else if (this.library && typeof this.library.updateProgress === 'function') {
          await this.library.updateProgress(bookId, flattenReadingStateToProgress(entry));
        }
        // IndexedDB 事务已真正提交：仅当 WAL 未被更新写入时立即清理，彻底消灭两本账！
        const committedTs = Math.max(entry.positionUpdatedAt, entry.prefsUpdatedAt);
        this.clearWAL(bookId, committedTs);
        if (typeof this.onFlushedBook === 'function') {
          this.onFlushedBook(bookId);
        }
      } catch (err) {
        console.warn('[BookStateManager] Failed to flush book state for', bookId, err);
      }
    }
  }

  // 清理某本书的未提交缓冲与 WAL（例如删书时）
  discardBook(bookId) {
    if (!bookId) return;
    const buf = this._debouncedBuffers.get(bookId);
    if (buf && buf.timer) clearTimeout(buf.timer);
    this._debouncedBuffers.delete(bookId);
    this._pendingIdbQueue.delete(bookId);
    this.clearWAL(bookId);
  }
}

export const globalPrefs = new GlobalPrefsStore();
