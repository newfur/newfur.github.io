// reader/sync.js
// 云端同步引擎（高性能并行列举 + ETag/签名增量跳过 + 有界并发池 + 严格数据安全保护）

import { WebDAVClient } from './webdav.js';
import {
  WebDAVVaultCrypto,
  VaultCryptoError,
  isEncryptedJsonEnvelope,
  isEncryptedBinaryBlob
} from './crypto.js';

const DEFAULT_SYNC_CONFIG = {
  storageMode: 'local', // 'local' | 'webdav'
  endpoint: '',
  username: '',
  password: '',
  remotePath: '/EdgeReader',
  syncMode: 'all', // 'all' | 'records_only'
  autoSyncOnOpen: true,
  autoSyncOnProgress: true,
  encryptionEnabled: false,
  encryptionPassword: ''
};

function safeStorageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch (_) {
    return null;
  }
}

function safeStorageSet(key, val) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
  } catch (_) {}
}

async function runWithConcurrency(items, limit, worker) {
  if (!items || items.length === 0) return;
  let index = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = [];
  for (let w = 0; w < workerCount; w++) {
    runners.push((async () => {
      while (index < items.length) {
        const current = items[index++];
        await worker(current);
      }
    })());
  }
  await Promise.all(runners);
}

function formatSyncBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export class SyncManager {
  constructor(library) {
    this.library = library;
    this.config = { ...DEFAULT_SYNC_CONFIG };
    this.client = null;
    this.state = 'idle'; // 'idle' | 'syncing' | 'success' | 'error'
    this.lastSyncTime = 0;
    this.lastError = null;
    this.lastProgress = null;
    this.listeners = new Set();
    this._syncLock = false;
    this._activeSyncPromise = null;
    this._activeSyncRecordsOnly = false;
    this._progressDebounceTimers = new Map();
    this._currentlySyncingBookIds = new Set();
    this.remoteBookCache = { updatedAt: 0, books: {} };
    this._vault = null;
    this._vaultCacheKey = '';
    this._vaultHeader = null;

    this._loadSyncConfigSync();
    this._initClient();
  }

  get _currentlySyncingBookId() {
    if (this._currentlySyncingBookIds.size === 0) return null;
    return this._currentlySyncingBookIds.values().next().value;
  }

  set _currentlySyncingBookId(val) {
    if (val === null || val === undefined) {
      this._currentlySyncingBookIds.clear();
    } else {
      this._currentlySyncingBookIds.add(String(val));
    }
  }

  _loadSyncConfigSync() {
    try {
      const raw = safeStorageGet('edgereader_sync_config');
      if (raw) {
        const parsed = JSON.parse(raw);
        this.config = { ...DEFAULT_SYNC_CONFIG, ...parsed };
      }
      const savedCache = safeStorageGet('edgereader_remote_books_cache');
      if (savedCache) {
        const parsedCache = JSON.parse(savedCache);
        if (parsedCache && typeof parsedCache === 'object') {
          this.remoteBookCache = parsedCache;
          if (!this.remoteBookCache.books) this.remoteBookCache.books = {};
        }
      }
      const savedTime = safeStorageGet('edgereader_last_sync_time');
      if (savedTime) {
        this.lastSyncTime = parseInt(savedTime, 10) || 0;
      }
    } catch (e) {}
  }

  addListener(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  _setState(state, err = null, extra = {}) {
    this.state = state;
    this.lastError = err;
    if (extra && extra.progress) {
      this.lastProgress = extra.progress;
    } else if (state !== 'syncing') {
      this.lastProgress = null;
    }
    const info = {
      state: this.state,
      lastError: this.lastError,
      lastSyncTime: this.lastSyncTime,
      storageMode: this.config.storageMode,
      encryptionEnabled: this.isEncryptionEnabled(),
      ...extra
    };
    for (const cb of this.listeners) {
      try {
        cb(info);
      } catch (e) {
        console.log('[SyncManager] Listener error:', e);
      }
    }
  }

  _emitProgress(progressInfo) {
    const payload = {
      phase: progressInfo.phase || 'syncing',
      message: progressInfo.message || '',
      detail: progressInfo.detail || '',
      current: typeof progressInfo.current === 'number' ? progressInfo.current : 0,
      total: typeof progressInfo.total === 'number' ? progressInfo.total : 0,
      percent: typeof progressInfo.percent === 'number' ? Math.max(0, Math.min(100, Math.round(progressInfo.percent))) : 0,
      bookTitle: progressInfo.bookTitle || '',
      stats: progressInfo.stats ? { ...progressInfo.stats, failedCount: progressInfo.stats.failedItems ? progressInfo.stats.failedItems.length : 0 } : null,
      timestamp: Date.now()
    };
    this._setState('syncing', null, { progress: payload });
  }

  async init() {
    await this.loadConfig();

    const savedTime = safeStorageGet('edgereader_last_sync_time');
    if (savedTime) this.lastSyncTime = parseInt(savedTime, 10) || 0;

    try {
      const savedCache = safeStorageGet('edgereader_remote_books_cache');
      if (savedCache) {
        const parsed = JSON.parse(savedCache);
        if (parsed && typeof parsed === 'object') {
          this.remoteBookCache = parsed;
          if (!this.remoteBookCache.books) this.remoteBookCache.books = {};
        }
      }
    } catch (e) {}

    this._setState(this.state);

    if (this.isWebDAVEnabled() && this.config.autoSyncOnOpen) {
      let lastAttempt = 0;
      try {
        lastAttempt = Number(sessionStorage.getItem('edgereader_sync_attempt_time') || 0);
      } catch (e) {}

      const now = Date.now();
      if (now - lastAttempt < 45000) {
        console.log('[SyncManager] Previous sync attempted less than 45s ago, skipping auto-sync on open to prevent reload loop');
        return;
      }

      setTimeout(() => {
        this.syncAll({ silent: true, recordsOnly: true }).catch(err => {
          console.log('[SyncManager] Auto sync on open note:', err?.message || err);
        });
      }, 1500);
    }
  }

  isWebDAVEnabled() {
    return this.config.storageMode === 'webdav' && Boolean(this.config.endpoint && this.client);
  }

  isEncryptionEnabled() {
    return Boolean(this.config.encryptionEnabled && this.config.encryptionPassword);
  }

  _resetVaultCache() {
    this._vault = null;
    this._vaultCacheKey = '';
    this._vaultHeader = null;
  }

  _getVaultCacheKey(cfg = this.config, client = this.client) {
    const ep = (client && client.endpoint) || cfg.endpoint || '';
    const rp = (client && client.remotePath) || cfg.remotePath || '/EdgeReader';
    return `${ep}|${rp}|${Boolean(cfg.encryptionEnabled)}|${cfg.encryptionPassword || ''}`;
  }

  // 解锁或初始化云端加密保管箱 (vault.json)，口令错误或未加密访问加密库时立即拦截
  async _ensureVaultReady(options = {}) {
    const client = options.client || this.client;
    const cfg = options.config || this.config;
    const isDefault = !options.client && !options.config;
    if (!client) throw new Error('WebDAV client not initialized');

    const cacheKey = this._getVaultCacheKey(cfg, client);
    if (isDefault && !options.forceCheck && this._vaultCacheKey === cacheKey) {
      if (cfg.encryptionEnabled && this._vault) {
        return {
          vault: this._vault,
          justCreated: false,
          needsMigration: Boolean(this._vaultHeader && this._vaultHeader.migrationComplete !== true),
          vaultHeader: this._vaultHeader
        };
      }
      if (!cfg.encryptionEnabled && this._vault === null) {
        return { vault: null, justCreated: false, needsMigration: false, vaultHeader: null };
      }
    }

    const remoteVault = await client.getFile('vault.json', 'json');
    if (remoteVault && typeof remoteVault === 'object' && remoteVault.version === 1) {
      if (!cfg.encryptionEnabled || !cfg.encryptionPassword) {
        throw new VaultCryptoError(
          'VAULT_LOCKED',
          '检测到云端已启用端到端加密保管箱，请先勾选「启用端到端加密保管」并输入正确的加密口令后再同步。'
        );
      }
      const unlocked = await WebDAVVaultCrypto.unlockVault(cfg.encryptionPassword, remoteVault);
      if (isDefault) {
        this._vault = unlocked;
        this._vaultCacheKey = cacheKey;
        this._vaultHeader = remoteVault;
      }
      return {
        vault: unlocked,
        justCreated: false,
        needsMigration: remoteVault.migrationComplete !== true,
        vaultHeader: remoteVault
      };
    }

    // 远端尚无 vault.json
    if (cfg.encryptionEnabled) {
      if (!cfg.encryptionPassword || cfg.encryptionPassword.length < 4) {
        throw new VaultCryptoError('PASSWORD_REQUIRED', '已启用端到端加密保管，请设置至少 4 位的加密口令。');
      }
      if (options.readOnlyCheck) {
        return { vault: null, justCreated: false, needsMigration: false, pendingInit: true, vaultHeader: null };
      }
      const { vault, vaultHeader } = await WebDAVVaultCrypto.createVault(cfg.encryptionPassword);
      // 初始标记 migrationComplete: false，待首次全量加密同步无报错完成后再置为 true，防止中途中断导致历史明文残留
      vaultHeader.migrationComplete = false;
      await client.putFile('vault.json', vaultHeader, 'application/json');
      if (isDefault) {
        this._vault = vault;
        this._vaultCacheKey = cacheKey;
        this._vaultHeader = vaultHeader;
      }
      return { vault, justCreated: true, needsMigration: true, vaultHeader };
    }

    if (isDefault) {
      this._vault = null;
      this._vaultCacheKey = cacheKey;
      this._vaultHeader = null;
    }
    return { vault: null, justCreated: false, needsMigration: false, vaultHeader: null };
  }

  async _putRemoteJson(relativePath, obj) {
    if (this._vault) {
      const envelope = await this._vault.encryptJson(obj, relativePath);
      return this.client.putFile(relativePath, envelope, 'application/json');
    }
    return this.client.putFile(relativePath, obj);
  }

  async _getRemoteJson(relativePath) {
    const raw = await this.client.getFile(relativePath, 'json');
    if (raw === null || raw === undefined) return null;
    if (isEncryptedJsonEnvelope(raw)) {
      if (!this._vault) {
        throw new VaultCryptoError(
          'VAULT_LOCKED',
          `云端文件 ${relativePath} 已加密，请先启用端到端加密保管并输入正确口令。`
        );
      }
      return this._vault.decryptJson(raw, relativePath);
    }
    return raw;
  }

  async _putRemoteBinary(relativePath, blob) {
    if (this._vault) {
      const encBlob = await this._vault.encryptBlob(blob, relativePath);
      return this.client.putFile(relativePath, encBlob, 'application/octet-stream');
    }
    return this.client.putFile(relativePath, blob);
  }

  async _getRemoteBinary(relativePath) {
    const rawBlob = await this.client.getFile(relativePath, 'blob');
    if (!rawBlob) return null;
    if (await isEncryptedBinaryBlob(rawBlob)) {
      if (!this._vault) {
        throw new VaultCryptoError(
          'VAULT_LOCKED',
          `云端文件 ${relativePath} 已加密，请先启用端到端加密保管并输入正确口令。`
        );
      }
      return this._vault.decryptBlob(rawBlob, relativePath);
    }
    return rawBlob;
  }

  _initClient() {
    if (this.config.endpoint) {
      // 若配置未变，复用已有 client（保留 _ensuredDirs 目录缓存）
      if (
        this.client &&
        this.client.endpoint === this.config.endpoint &&
        this.client.username === this.config.username &&
        this.client.password === this.config.password &&
        this.client.remotePath === this.client._normalizeRemotePath(this.config.remotePath || '/EdgeReader')
      ) {
        return;
      }
      this.client = new WebDAVClient({
        endpoint: this.config.endpoint,
        username: this.config.username,
        password: this.config.password,
        remotePath: this.config.remotePath || '/EdgeReader'
      });
      if (this.client.endpoint) this.config.endpoint = this.client.endpoint;
      if (this.client.username) this.config.username = this.client.username;
      if (this.client.password) this.config.password = this.client.password;
    } else {
      this.client = null;
    }
  }

  async loadConfig() {
    return new Promise((resolve) => {
      const fallbackLoad = () => {
        try {
          const raw = safeStorageGet('edgereader_sync_config');
          if (raw) {
            const parsed = JSON.parse(raw);
            this.config = { ...this.config, ...parsed };
          }
        } catch (e) {}
        this._initClient();
        resolve(this.config);
      };

      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(['syncConfig'], (res) => {
          if (res && res.syncConfig) {
            this.config = { ...this.config, ...res.syncConfig };
            this._initClient();
            safeStorageSet('edgereader_sync_config', JSON.stringify(this.config));
            resolve(this.config);
          } else {
            fallbackLoad();
          }
        });
      } else {
        fallbackLoad();
      }
    });
  }

  async saveConfig(newConfig) {
    const cleanConfig = { ...newConfig };
    if (typeof cleanConfig.endpoint === 'string') cleanConfig.endpoint = cleanConfig.endpoint.trim();
    if (typeof cleanConfig.username === 'string') cleanConfig.username = cleanConfig.username.trim();
    if (typeof cleanConfig.password === 'string') cleanConfig.password = cleanConfig.password.trim();
    if (typeof cleanConfig.remotePath === 'string') cleanConfig.remotePath = cleanConfig.remotePath.trim();

    this.config = { ...this.config, ...cleanConfig };
    this._resetVaultCache();
    this._initClient();

    safeStorageSet('edgereader_sync_config', JSON.stringify(this.config));

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await new Promise(res => {
        chrome.storage.local.set({ syncConfig: this.config }, res);
      });
    }

    this._setState(this.state);
    return this.config;
  }

  async testConnection(customConfig = null) {
    const cfg = customConfig ? { ...this.config, ...customConfig } : this.config;
    const testClient = new WebDAVClient({
      endpoint: cfg.endpoint,
      username: cfg.username,
      password: cfg.password,
      remotePath: cfg.remotePath || '/EdgeReader'
    });
    const baseRes = await testClient.testConnection();

    // 同步校验远端加密保管箱状态与口令（只读校验，不提前写入 vault.json）
    const vaultCheck = await this._ensureVaultReady({
      client: testClient,
      config: cfg,
      forceCheck: true,
      readOnlyCheck: true
    });

    if (vaultCheck.vault) {
      return {
        ...baseRes,
        vaultStatus: 'unlocked',
        message: `${baseRes.message} · 加密保管箱口令校验通过`
      };
    }
    if (vaultCheck.pendingInit) {
      return {
        ...baseRes,
        vaultStatus: 'pending_init',
        message: `${baseRes.message} · 首次同步将自动初始化 AES-256-GCM 加密保管箱`
      };
    }
    return baseRes;
  }

  // 并行确保远端标准目录骨架就绪（命中 WebDAVClient._ensuredDirs 后 0 次请求）
  async _ensureRemoteDirectories() {
    if (!this.client) throw new Error('WebDAV client not initialized');
    await this.client.ensureDir('');
    const subDirs = ['config', 'records', 'covers'];
    if (this.config.syncMode === 'all') subDirs.push('books');
    await Promise.all(subDirs.map(d => this.client.ensureDir(d)));
  }

  _getDeletedBookIds() {
    const list = new Set();
    try {
      const raw = safeStorageGet('edgereader_deleted_book_ids');
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) arr.forEach(id => list.add(String(id)));
      }
    } catch (e) {}
    if (this.library && this.library._deletedBookIds) {
      for (const id of this.library._deletedBookIds) {
        list.add(String(id));
      }
    }
    return list;
  }

  _persistDeletedBookIds(setOrArr) {
    safeStorageSet('edgereader_deleted_book_ids', JSON.stringify(Array.from(setOrArr)));
  }

  _recordDeletedBookId(bookId) {
    const idStr = String(bookId);
    const list = this._getDeletedBookIds();
    list.add(idStr);
    this._persistDeletedBookIds(list);
  }

  async handleDeleteBook(bookId) {
    const idStr = String(bookId);
    // 立即取消尚未触发的防抖进度同步，防止删除后 2.5s 把已删书籍的记录重新传回云端
    if (this._progressDebounceTimers.has(bookId)) {
      clearTimeout(this._progressDebounceTimers.get(bookId));
      this._progressDebounceTimers.delete(bookId);
    }
    if (this._progressDebounceTimers.has(idStr)) {
      clearTimeout(this._progressDebounceTimers.get(idStr));
      this._progressDebounceTimers.delete(idStr);
    }

    this._recordDeletedBookId(idStr);
    if (this.remoteBookCache.books?.[idStr]) {
      delete this.remoteBookCache.books[idStr];
      this._saveRemoteBookCache();
    }

    if (!this.isWebDAVEnabled()) return;

    try {
      await this._ensureVaultReady();
      // 并行清理远端文件
      await Promise.allSettled([
        this.client.deleteFile(`records/book_${idStr}.json`),
        this.client.deleteFile(`books/${idStr}.bin`),
        this.client.deleteFile(`covers/${idStr}.bin`)
      ]);

      // 同步更新远端墓碑清单
      const manifest = (await this._getRemoteJson('records/sync_manifest.json')) || {
        version: '1.0', updatedAt: Date.now(), deletedBookIds: []
      };
      if (!Array.isArray(manifest.deletedBookIds)) manifest.deletedBookIds = [];
      if (!manifest.deletedBookIds.includes(idStr)) {
        manifest.deletedBookIds.push(idStr);
        manifest.updatedAt = Date.now();
        await this._putRemoteJson('records/sync_manifest.json', manifest);
      }
    } catch (e) {
      console.log('[SyncManager] Failed to sync deleted book to WebDAV:', e);
    }
  }

  triggerProgressSync(bookId, bookData = null) {
    if (!this.isWebDAVEnabled() || !this.config.autoSyncOnProgress) return;

    if (this._progressDebounceTimers.has(bookId)) {
      clearTimeout(this._progressDebounceTimers.get(bookId));
    }

    const timer = setTimeout(async () => {
      this._progressDebounceTimers.delete(bookId);
      try {
        await this.syncSingleBookRecord(bookId, bookData);
      } catch (err) {
        console.log(`[SyncManager] Background sync for book ${bookId} failed:`, err);
      }
    }, 2500);

    this._progressDebounceTimers.set(bookId, timer);
  }

  _computeBookPrefsSig(book) {
    const p = (book && book.progress) || {};
    return [
      p.theme ?? '',
      p.fontFamily ?? '',
      p.fontSize ?? '',
      p.lineHeight ?? '',
      p.marginWidthScroll ?? '',
      p.marginWidthPaginated ?? '',
      p.layoutMode ?? '',
      p.pagesDisplayed ?? '',
      p.paperTexture ?? '',
      p.ttsRate ?? '',
      p.ttsVoice ?? ''
    ].join('~');
  }

  _clearStaleLocalProgressCache(bookId, remoteUpdatedAt) {
    try {
      if (typeof localStorage === 'undefined') return;
      const key = `edgereader_progress_${bookId}`;
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const localTs = Number(parsed?.lastUpdated || parsed?.updatedAt) || 0;
      if (localTs <= (Number(remoteUpdatedAt) || 0)) {
        localStorage.removeItem(key);
      }
    } catch (_) {}
  }

  _computeLocalBookSig(book) {
    if (!book) return '';
    const p = book.progress || {};
    return [
      Number(book.lastReadAt) || 0,
      Number(p.percent) || 0,
      Number(p.chapterIndex) || 0,
      Number(p.elementIndex) || 0,
      Number(p.currentPageIndex) || 0,
      Number(p.activeSentenceIndex) || 0,
      this._computeBookPrefsSig(book),
      book.folder || '',
      Array.isArray(book.notes) ? book.notes.length : 0,
      Array.isArray(book.bookmarks) ? book.bookmarks.length : 0,
      Array.isArray(book.aiChats) ? book.aiChats.length : 0,
      Number(book.stats?.totalTime) || 0
    ].join('|');
  }

  async syncSingleBookRecord(bookId, bookData = null, options = {}) {
    if (!this.client) return;
    if (!options.skipVaultCheck) {
      await this._ensureVaultReady();
    }
    let book = bookData;
    if (!book) {
      book = await this.library.getBookMetadata(bookId);
    }
    if (!book) return;

    // 讀取最新的 localStorage 即時緩存（修正鍵名 edgereader_progress_ 與時間戳欄位 lastUpdated，並保留 0% 進度下的單書字號/行距設定）
    let progress = book.progress ? { ...book.progress } : null;
    let effectiveLastReadAt = Number(book.lastReadAt) || 0;
    try {
      const rawProg = safeStorageGet('edgereader_progress_' + book.id) || safeStorageGet('progress_' + book.id);
      if (rawProg) {
        const lsProg = JSON.parse(rawProg);
        if (lsProg && typeof lsProg === 'object') {
          const dbPct = Number(progress?.percent) || 0;
          const lsPct = Number(lsProg.percent) || 0;
          const lsTs = Number(lsProg.lastUpdated || lsProg.updatedAt) || 0;
          if (!progress || lsTs > effectiveLastReadAt || (lsPct > 0 && dbPct === 0)) {
            const merged = { ...(progress || {}), ...lsProg };
            // 保護非零進度不被 0% 覆蓋（例如僅在 0% 或未含 percent 時調整字號/行距）
            if (dbPct > 0 && !(lsPct > 0)) {
              merged.percent = dbPct;
              if (progress?.chapterIndex !== undefined) merged.chapterIndex = progress.chapterIndex;
              if (progress?.elementIndex !== undefined) merged.elementIndex = progress.elementIndex;
              if (progress?.currentPageIndex !== undefined) merged.currentPageIndex = progress.currentPageIndex;
            }
            progress = merged;
            if (lsTs > effectiveLastReadAt) effectiveLastReadAt = lsTs;
          }
        }
      }
    } catch (e) {}

    const lastReadAt = effectiveLastReadAt;
    const payload = {
      id: book.id,
      title: book.title || '',
      author: book.author || '',
      format: book.format || '',
      size: book.size || 0,
      addedAt: book.addedAt || Date.now(),
      lastReadAt,
      // 保留真实阅读时间基准，避免未读书籍(lastReadAt=0)被伪装成“刚刚读过”而触发自循环覆盖
      recordUpdatedAt: lastReadAt > 0 ? lastReadAt : (Number(book.addedAt) || 0),
      progress,
      bookmarks: book.bookmarks || [],
      notes: book.notes || [],
      stats: book.stats || { totalTime: 0, readingDays: {}, hourlyDist: {} },
      aiChats: book.aiChats || [],
      bookSummary: book.bookSummary || '',
      chapterSummaries: book.chapterSummaries || {},
      folder: book.folder || null
    };

    await this._putRemoteJson(`records/book_${book.id}.json`, payload);
  }

  _readStoredSetting(key, fallback = undefined) {
    const raw = safeStorageGet(key);
    if (raw === null || raw === undefined || raw === '') return fallback;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return raw;
    }
  }

  _writeStoredSetting(key, value) {
    if (value === undefined || value === null) return;
    safeStorageSet(key, JSON.stringify(value));
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === 'function') {
      try {
        chrome.storage.local.set({ [key]: value });
      } catch (_) {}
    }
  }

  async syncSettings(options = {}) {
    if (!this.client) return;
    if (!options.skipVaultCheck) {
      await this._ensureVaultReady();
    }

    let localUpdatedAt = 0;
    try {
      localUpdatedAt = parseInt(safeStorageGet('edgereader_settings_updated_at') || '0', 10) || 0;
    } catch (_) {}

    const rawRate = this._readStoredSetting('ttsRate', undefined);
    const parsedRate = Number(rawRate);
    const rawFontSize = this._readStoredSetting('fontSize', undefined);
    const parsedFontSize = Number(rawFontSize);
    const rawLineHeight = this._readStoredSetting('lineHeight', undefined);
    const parsedLineHeight = Number(rawLineHeight);

    const localSettings = {
      version: '1.0',
      updatedAt: localUpdatedAt || Date.now(),
      theme: this._readStoredSetting('theme', null),
      fontFamily: this._readStoredSetting('fontFamily', null),
      fontSize: Number.isFinite(parsedFontSize) && parsedFontSize > 0 ? parsedFontSize : null,
      lineHeight: Number.isFinite(parsedLineHeight) && parsedLineHeight > 0 ? parsedLineHeight : null,
      customFolders: null,
      deletedFolders: [],
      aiPromptsTemplates: null,
      coverWidth: safeStorageGet('coverWidth') || '180',
      ttsProvider: this._readStoredSetting('ttsProvider', 'edge') || 'edge',
      ttsRate: (Number.isFinite(parsedRate) && parsedRate >= 0.5 && parsedRate <= 3.0) ? parsedRate : null,
      ttsVoicePrefs: this._readStoredSetting('ttsVoicePrefs', null),
      ttsLastVoice: this._readStoredSetting('ttsLastVoice', null),
      ttsDefaultVoice: this._readStoredSetting('ttsDefaultVoice', null),
      ttsHighlightStyle: this._readStoredSetting('ttsHighlightStyle', null),
      ttsOnlyEdge: this._readStoredSetting('ttsOnlyEdge', null)
    };

    try {
      const rawFolders = safeStorageGet('edgereader_custom_folders') || safeStorageGet('custom_folders');
      if (rawFolders) localSettings.customFolders = JSON.parse(rawFolders);
    } catch (e) {}

    try {
      const rawDeleted = safeStorageGet('edgereader_deleted_folders');
      if (rawDeleted) localSettings.deletedFolders = JSON.parse(rawDeleted);
    } catch (e) {}
    if (!Array.isArray(localSettings.deletedFolders)) localSettings.deletedFolders = [];

    try {
      const rawPrompts = safeStorageGet('aiPromptsTemplates');
      if (rawPrompts) localSettings.aiPromptsTemplates = JSON.parse(rawPrompts);
    } catch (e) {}

    // 404 返回 null；非 404 网络/鉴权错误直接抛出，避免把网络瞬断误当成远端无配置
    const remoteSettings = await this._getRemoteJson('config/settings.json');

    if (remoteSettings && typeof remoteSettings === 'object') {
      const remoteUpdatedAt = Number(remoteSettings.updatedAt) || 0;
      const remoteDeletedFolders = Array.isArray(remoteSettings.deletedFolders) ? remoteSettings.deletedFolders : [];

      const mergedDeletedFolders = Array.from(new Set([...localSettings.deletedFolders, ...remoteDeletedFolders]));
      const deletedChangedRemote = mergedDeletedFolders.length !== remoteDeletedFolders.length;
      safeStorageSet('edgereader_deleted_folders', JSON.stringify(mergedDeletedFolders));
      localSettings.deletedFolders = mergedDeletedFolders;

      if (remoteUpdatedAt > localUpdatedAt) {
        if (remoteSettings.theme !== null && remoteSettings.theme !== undefined) {
          this._writeStoredSetting('theme', remoteSettings.theme);
        }
        if (typeof remoteSettings.fontFamily === 'string' && remoteSettings.fontFamily) {
          this._writeStoredSetting('fontFamily', remoteSettings.fontFamily);
        }
        if (Number.isFinite(Number(remoteSettings.fontSize)) && Number(remoteSettings.fontSize) > 0) {
          this._writeStoredSetting('fontSize', Number(remoteSettings.fontSize));
        }
        if (Number.isFinite(Number(remoteSettings.lineHeight)) && Number(remoteSettings.lineHeight) > 0) {
          this._writeStoredSetting('lineHeight', Number(remoteSettings.lineHeight));
        }
        let cleanRemoteFolders = remoteSettings.customFolders;
        if (Array.isArray(remoteSettings.customFolders)) {
          cleanRemoteFolders = remoteSettings.customFolders.filter(f => !mergedDeletedFolders.includes(f));
          const serialized = JSON.stringify(cleanRemoteFolders);
          safeStorageSet('edgereader_custom_folders', serialized);
          safeStorageSet('custom_folders', serialized);
        }
        if (deletedChangedRemote || options.forceReencrypt) {
          await this._putRemoteJson('config/settings.json', {
            ...remoteSettings,
            customFolders: cleanRemoteFolders,
            deletedFolders: mergedDeletedFolders
          });
        }
        if (remoteSettings.coverWidth) {
          safeStorageSet('coverWidth', String(remoteSettings.coverWidth));
        }
        if (remoteSettings.ttsProvider) {
          this._writeStoredSetting('ttsProvider', remoteSettings.ttsProvider);
        }
        if (Number.isFinite(Number(remoteSettings.ttsRate)) && Number(remoteSettings.ttsRate) >= 0.5 && Number(remoteSettings.ttsRate) <= 3.0) {
          this._writeStoredSetting('ttsRate', Number(remoteSettings.ttsRate));
        }
        if (remoteSettings.ttsVoicePrefs && typeof remoteSettings.ttsVoicePrefs === 'object') {
          this._writeStoredSetting('ttsVoicePrefs', remoteSettings.ttsVoicePrefs);
        }
        if (typeof remoteSettings.ttsLastVoice === 'string' && remoteSettings.ttsLastVoice) {
          this._writeStoredSetting('ttsLastVoice', remoteSettings.ttsLastVoice);
        }
        if (typeof remoteSettings.ttsDefaultVoice === 'string') {
          this._writeStoredSetting('ttsDefaultVoice', remoteSettings.ttsDefaultVoice);
        }
        if (typeof remoteSettings.ttsHighlightStyle === 'string' && remoteSettings.ttsHighlightStyle) {
          this._writeStoredSetting('ttsHighlightStyle', remoteSettings.ttsHighlightStyle);
        }
        if (typeof remoteSettings.ttsOnlyEdge === 'boolean') {
          this._writeStoredSetting('ttsOnlyEdge', remoteSettings.ttsOnlyEdge);
        }
        if (remoteSettings.aiPromptsTemplates) {
          safeStorageSet('aiPromptsTemplates', JSON.stringify(remoteSettings.aiPromptsTemplates));
        }
        safeStorageSet('edgereader_settings_updated_at', String(remoteUpdatedAt));
      } else if (localUpdatedAt > remoteUpdatedAt || deletedChangedRemote || options.forceReencrypt) {
        const localFoldersList = Array.isArray(localSettings.customFolders) ? localSettings.customFolders : [];
        const cleanLocalFolders = localFoldersList.filter(f => !mergedDeletedFolders.includes(f));
        localSettings.customFolders = cleanLocalFolders;
        const serialized = JSON.stringify(cleanLocalFolders);
        safeStorageSet('edgereader_custom_folders', serialized);
        safeStorageSet('custom_folders', serialized);
        await this._putRemoteJson('config/settings.json', localSettings);
      }
      // remoteUpdatedAt === localUpdatedAt 且墓碑无变更时跳过无意义的 PUT！
    } else {
      await this._putRemoteJson('config/settings.json', localSettings);
      safeStorageSet('edgereader_settings_updated_at', String(localSettings.updatedAt));
    }
  }

  _saveRemoteBookCache() {
    this.remoteBookCache.updatedAt = Date.now();
    safeStorageSet('edgereader_remote_books_cache', JSON.stringify(this.remoteBookCache));
  }

  _updateRemoteBookCache(bookId, partialData, deferFlush = false) {
    const id = String(bookId);
    if (!this.remoteBookCache.books) this.remoteBookCache.books = {};
    const existing = this.remoteBookCache.books[id] || { id, hasRecord: false, hasBinary: false, size: 0 };
    this.remoteBookCache.books[id] = { ...existing, ...partialData, updatedAt: Date.now() };
    if (!deferFlush) {
      this._saveRemoteBookCache();
    }
  }

  _coverToBlob(cover) {
    if (!cover) return null;
    if (typeof Blob !== 'undefined' && cover instanceof Blob) return cover;
    if (typeof cover === 'object' && cover && typeof cover.size === 'number' && typeof cover.slice === 'function') {
      return cover;
    }
    if (typeof cover === 'string' && cover.startsWith('data:')) {
      try {
        const parts = cover.split(',');
        const mimeMatch = parts[0].match(/:(.*?);/);
        const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const base64Data = parts[1];
        let binaryStr;
        if (typeof atob === 'function') {
          binaryStr = atob(base64Data);
        } else if (typeof Buffer !== 'undefined') {
          binaryStr = Buffer.from(base64Data, 'base64').toString('binary');
        } else {
          return null;
        }
        const len = binaryStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        return (typeof Blob !== 'undefined') ? new Blob([bytes], { type: mime }) : bytes;
      } catch (e) {
        console.log('[SyncManager] Failed to convert cover DataURL to Blob:', e);
        return null;
      }
    }
    return null;
  }

  getBookSyncStatus(bookId, localBook = undefined) {
    if (!this.isWebDAVEnabled()) return null;
    const id = String(bookId);

    if (this._currentlySyncingBookIds.has(id)) {
      return { status: 'syncing', label: '正在同步...' };
    }

    const remoteInfo = this.remoteBookCache?.books?.[id];
    const isDeleted = Boolean(this.library && this.library._deletedBookIds?.has(id));
    if (isDeleted) return null;

    // 区分未传参 (undefined -> 默认本地存在) 与显式传 null (远端独有、本地不存在)
    const hasLocal = localBook !== null;

    let hasLocalFile = hasLocal;
    if (localBook && typeof localBook === 'object') {
      if (typeof localBook.hasLocalFile === 'boolean') {
        hasLocalFile = localBook.hasLocalFile;
      } else if (localBook.file !== undefined) {
        hasLocalFile = Boolean(localBook.file);
      }
    }

    if (remoteInfo) {
      if (remoteInfo.hasBinary) {
        if (!hasLocal || !hasLocalFile) {
          return { status: 'cloud_only', label: '云端书籍 (待下载)' };
        }
        return { status: 'synced', label: '已同步云端' };
      }
      if (hasLocal) {
        if (!hasLocalFile) {
          return { status: 'cloud_only', label: '云端书籍 (待下载)' };
        }
        return { status: 'local_only', label: '未上传云端 (仅本地)' };
      }
      return { status: 'cloud_only', label: '云端书籍 (待下载)' };
    }

    if (hasLocal) {
      return { status: 'local_only', label: '未上传云端 (仅本地)' };
    }

    return null;
  }

  async downloadBookBinary(bookId) {
    if (!this.isWebDAVEnabled()) {
      throw new Error('WebDAV 未启用');
    }
    const id = String(bookId);
    this._currentlySyncingBookIds.add(id);
    this._setState('syncing', null, { downloadingBookId: id });

    try {
      await this._ensureVaultReady();
      const fileBlob = await this._getRemoteBinary(`books/${id}.bin`);
      if (!fileBlob) {
        throw new Error('云端未找到该书籍的实体文件');
      }

      let bookMeta = await this.library.getBookMetadata(id);
      const existsLocally = Boolean(bookMeta);
      if (!bookMeta) {
        const record = await this._getRemoteJson(`records/book_${id}.json`);
        bookMeta = record || { id, title: 'Downloaded Book', format: 'epub' };
      }

      if (!bookMeta.cover) {
        try {
          const coverBlob = await this._getRemoteBinary(`covers/${id}.bin`);
          if (coverBlob) bookMeta.cover = coverBlob;
        } catch (covErr) {
          if (covErr && covErr.name === 'VaultCryptoError') throw covErr;
        }
      }

      const payload = { ...bookMeta, file: fileBlob, size: fileBlob.size };
      if (existsLocally && typeof this.library.replaceBookContent === 'function') {
        await this.library.replaceBookContent(id, payload);
      } else if (typeof this.library.importBook === 'function') {
        await this.library.importBook(payload);
      } else if (typeof this.library.replaceBookContent === 'function') {
        await this.library.replaceBookContent(id, payload);
      }

      this._updateRemoteBookCache(id, {
        hasRecord: true,
        hasBinary: true,
        size: fileBlob.size
      });

      this._setState('success', null, { downloadedBookId: id });
      return true;
    } catch (err) {
      console.error(`[SyncManager] Download binary for book ${id} failed:`, err);
      this._setState('error', err.message || String(err));
      throw err;
    } finally {
      this._currentlySyncingBookIds.delete(id);
    }
  }

  async syncSingleBook(bookId, options = {}) {
    if (!this.isWebDAVEnabled()) {
      throw new Error('未配置或未启用 WebDAV 远程存储模式');
    }

    const id = String(bookId);
    if (this._syncLock) {
      throw new Error('当前正在进行全局同步，请稍候');
    }

    this._syncLock = true;
    this._currentlySyncingBookIds.add(id);
    this._setState('syncing', null, { syncingBookId: id });

    try {
      await this._ensureRemoteDirectories();
      await this._ensureVaultReady();
      const wantBinary = options.uploadBinary !== false;
      const book = wantBinary ? await this.library.getBook(id) : await this.library.getBookMetadata(id);
      if (!book) throw new Error('本地未找到该书籍');

      // 并行上传阅读记录与封面
      const parallelUploads = [this.syncSingleBookRecord(id, book, { skipVaultCheck: true })];
      if (book.cover) {
        const coverBlob = this._coverToBlob(book.cover);
        if (coverBlob) {
          parallelUploads.push(
            this._putRemoteBinary(`covers/${id}.bin`, coverBlob).catch(cErr => {
              console.log(`[SyncManager] Cover upload for book ${id} warning:`, cErr);
            })
          );
        }
      }
      await Promise.all(parallelUploads);

      let binaryUploaded = false;
      if (wantBinary && book.file) {
        await this._putRemoteBinary(`books/${id}.bin`, book.file);
        binaryUploaded = true;
      }

      // 读取并合并远端 library.json（404 视为空，非 404 错误直接抛出防止覆盖）
      let remoteLibrary = await this._getRemoteJson('library.json');
      if (!remoteLibrary || !Array.isArray(remoteLibrary.books)) {
        remoteLibrary = { version: '1.0', updatedAt: 0, books: [] };
      }

      const existingIdx = remoteLibrary.books.findIndex(b => String(b.id) === id);
      const bookMeta = {
        id: book.id,
        title: book.title,
        author: book.author,
        format: book.format,
        size: book.size || (book.file ? book.file.size : 0),
        addedAt: book.addedAt,
        lastReadAt: book.lastReadAt,
        folder: book.folder || null
      };

      if (existingIdx >= 0) {
        remoteLibrary.books[existingIdx] = { ...remoteLibrary.books[existingIdx], ...bookMeta };
      } else {
        remoteLibrary.books.push(bookMeta);
      }
      remoteLibrary.updatedAt = Date.now();
      await this._putRemoteJson('library.json', remoteLibrary);

      this._updateRemoteBookCache(id, {
        hasRecord: true,
        hasBinary: binaryUploaded || Boolean(this.remoteBookCache.books?.[id]?.hasBinary),
        size: bookMeta.size,
        recordLocalSig: this._computeLocalBookSig(book)
      });

      this._setState('success', null, { syncedBookId: id, hasLocalChanges: false });
      return { success: true };
    } catch (err) {
      console.error(`[SyncManager] Single book ${id} sync failed:`, err);
      this._setState('error', err.message || String(err), { failedBookId: id });
      throw err;
    } finally {
      this._currentlySyncingBookIds.delete(id);
      this._syncLock = false;
    }
  }

  // 执行全量双向增量同步（并行目录列举 + ETag 增量跳过 + 实时逐书进度播报 + 失败显式告警）
  async syncAll(options = {}) {
    if (!this.isWebDAVEnabled()) {
      if (!options.silent) {
        throw new Error('未配置或未启用 WebDAV 远程存储模式');
      }
      return;
    }

    const wantRecordsOnly = options.recordsOnly === true || this.config.syncMode === 'records_only';

    // 若后台正在同步，手动全量同步绝不直接 return 假装秒完成：等待当前同步结束后按需接力执行！
    if (this._syncLock) {
      if (options.silent) {
        console.log('[SyncManager] Sync is already in progress, skipping silent sync...');
        return this._activeSyncPromise || undefined;
      }
      const inFlight = this._activeSyncPromise;
      const wasRecordsOnly = this._activeSyncRecordsOnly;
      if (inFlight) {
        try {
          const prevRes = await inFlight;
          if (!wasRecordsOnly || wantRecordsOnly) {
            return prevRes;
          }
        } catch (_) {}
      }
      if (this._syncLock) {
        throw new Error('当前正在进行同步，请稍候完成');
      }
    }

    const runSync = async () => {
      const startTime = Date.now();
      let recordsOnly = wantRecordsOnly;
      let hasLocalChanges = false;
      const stats = {
        totalBooks: 0,
        uploadedBooks: 0,
        downloadedBooks: 0,
        updatedRecords: 0,
        uploadedCovers: 0,
        reencryptedBooks: 0,
        skippedBooks: 0,
        failedItems: []
      };

      const recordFailure = (bookId, title, step, err) => {
        const msg = err && err.message ? err.message : String(err);
        stats.failedItems.push({ bookId: String(bookId), title: title || String(bookId), step, error: msg });
        console.warn(`[SyncManager] ${step} failed for "${title || bookId}":`, msg);
      };

      try {
        sessionStorage.setItem('edgereader_sync_attempt_time', String(Date.now()));
      } catch (e) {}

      this._syncLock = true;
      this._activeSyncRecordsOnly = recordsOnly;
      this._emitProgress({
        phase: 'dirs',
        percent: 5,
        message: '正在连接 WebDAV 并检查远端目录...',
        stats
      });

      try {
        // 1. 确保远端基础目录存在（已缓存时 0 次网络请求）
        await this._ensureRemoteDirectories();

        // 1.5 校验/解锁或初始化端到端加密保管箱（口令不匹配或未解锁加密库时立即中止，绝不破坏云端数据）
        this._emitProgress({
          phase: 'vault',
          percent: 10,
          message: this.config.encryptionEnabled ? '正在校验并解锁 AES-256-GCM 加密保管箱...' : '正在校验云端存储状态...',
          stats
        });
        const vaultState = await this._ensureVaultReady({ forceCheck: true });
        const needReencryptLegacy = Boolean(this._vault && (vaultState.justCreated || vaultState.needsMigration || options.forceReencrypt));
        if (needReencryptLegacy && this.config.syncMode === 'all') {
          recordsOnly = false; // 首次开启加密或未完成迁移时，一并加密历史遗留原书，避免明文残留
          this._activeSyncRecordsOnly = false;
        }
        const encTag = this._vault ? '加密' : '';
        const ignoreNonVaultErr = (err) => {
          if (err && err.name === 'VaultCryptoError') throw err;
          return null;
        };

        // 2. 并行拉取配置、墓碑清单、书库索引，以及 records/covers/books 目录元数据（全部 1 RTT 并行完成！）
        this._emitProgress({
          phase: 'index',
          percent: 16,
          message: needReencryptLegacy
            ? '正在拉取云端配置与书库索引（准备将历史备份升级为密文）...'
            : '正在拉取云端配置、目录列表与书库索引...',
          stats
        });
        const [settingsOutcome, manifestRaw, remoteLibraryRaw, localBooks, recordList, coverList, bookBinList] = await Promise.all([
          this.syncSettings({ skipVaultCheck: true, forceReencrypt: needReencryptLegacy }).catch(cfgErr => {
            if (cfgErr && cfgErr.name === 'VaultCryptoError') throw cfgErr;
            console.log('[SyncManager] Settings sync failed, continuing:', cfgErr);
            return null;
          }),
          this._getRemoteJson('records/sync_manifest.json'),
          this._getRemoteJson('library.json'),
          this.library.getAllBooks({ includeFiles: false }),
          this.client.listDir('records').catch(() => null),
          this.client.listDir('covers').catch(() => null),
          this.client.listDir('books').catch(() => null)
        ]);
        void settingsOutcome;

        // 3. 合并墓碑清单（绝不吞掉非 404 错误；404 时 manifestRaw === null）
        const manifest = (manifestRaw && typeof manifestRaw === 'object')
          ? manifestRaw
          : { version: '1.0', updatedAt: 0, deletedBookIds: [] };
        if (!Array.isArray(manifest.deletedBookIds)) manifest.deletedBookIds = [];
        const initialRemoteDeletedCount = manifest.deletedBookIds.length;

        const localDeletedIds = this._getDeletedBookIds();
        const initialLocalDeletedCount = localDeletedIds.size;
        for (const id of manifest.deletedBookIds) localDeletedIds.add(String(id));
        for (const id of localDeletedIds) {
          if (!manifest.deletedBookIds.includes(id)) manifest.deletedBookIds.push(id);
        }
        if (localDeletedIds.size !== initialLocalDeletedCount) {
          this._persistDeletedBookIds(localDeletedIds);
        }
        const manifestDirty = !manifestRaw || needReencryptLegacy || manifest.deletedBookIds.length !== initialRemoteDeletedCount;

        // 4. 仅对本地真实存在的被删除书籍执行清理
        const localBookMap = new Map(localBooks.map(b => [String(b.id), b]));
        for (const deletedId of localDeletedIds) {
          if (localBookMap.has(deletedId)) {
            try {
              await this.library.deleteBook(deletedId);
              localBookMap.delete(deletedId);
              hasLocalChanges = true;
            } catch (e) {}
          }
          if (this.remoteBookCache.books?.[deletedId]) {
            delete this.remoteBookCache.books[deletedId];
          }
        }

        // 5. 构建远端索引与目录 O(1) 查找表
        const remoteLibrary = (remoteLibraryRaw && Array.isArray(remoteLibraryRaw.books))
          ? remoteLibraryRaw
          : { version: '1.0', updatedAt: 0, books: [] };
        const remoteBookMap = new Map(remoteLibrary.books.map(b => [String(b.id), b]));

        const remoteRecordMetaMap = new Map();
        if (Array.isArray(recordList)) {
          for (const item of recordList) {
            if (!item.isCollection && item.displayName) {
              remoteRecordMetaMap.set(item.displayName, item);
            }
          }
        }
        const remoteCoversSet = Array.isArray(coverList)
          ? new Set(coverList.filter(i => !i.isCollection).map(i => i.displayName))
          : null;
        const remoteBooksSet = Array.isArray(bookBinList)
          ? new Set(bookBinList.filter(i => !i.isCollection).map(i => i.displayName))
          : null;

        // 初始化远端书籍缓存（通过 books/ 目录列表精确感知真实 hasBinary 状态）
        for (const rb of remoteLibrary.books) {
          const rId = String(rb.id);
          if (localDeletedIds.has(rId)) continue;
          const prev = this.remoteBookCache.books?.[rId] || {};
          const hasBinary = remoteBooksSet ? remoteBooksSet.has(`${rId}.bin`) : Boolean(prev.hasBinary);
          this.remoteBookCache.books[rId] = {
            ...prev,
            id: rId,
            hasRecord: true,
            hasBinary,
            size: rb.size || prev.size || 0,
            updatedAt: Date.now()
          };
        }

        let remoteIndexDirty = !remoteLibraryRaw || needReencryptLegacy;
        const nowMs = Date.now();

        // 计算三类书籍队列与总任务量，以便实时播报精确百分比与当前书名
        const remoteOnlyEntries = [];
        for (const [remoteId, remoteMeta] of remoteBookMap.entries()) {
          if (localDeletedIds.has(remoteId)) {
            remoteIndexDirty = true;
            continue;
          }
          if (!localBookMap.has(remoteId)) {
            remoteOnlyEntries.push([remoteId, remoteMeta]);
          }
        }

        const localOnlyEntries = [];
        for (const [localId, localBook] of localBookMap.entries()) {
          if (localDeletedIds.has(localId)) continue;
          if (!remoteBookMap.has(localId)) {
            localOnlyEntries.push([localId, localBook]);
          }
        }

        const sharedEntries = [];
        for (const [id, localBook] of localBookMap.entries()) {
          if (localDeletedIds.has(id)) continue;
          const remoteMeta = remoteBookMap.get(id);
          if (remoteMeta) sharedEntries.push([id, localBook, remoteMeta]);
        }

        const totalWorkBooks = remoteOnlyEntries.length + localOnlyEntries.length + sharedEntries.length;
        stats.totalBooks = totalWorkBooks;
        let completedBooks = 0;

        const emitBookProgress = (phase, message, bookTitle = '', detail = '') => {
          const ratio = totalWorkBooks > 0 ? (completedBooks / totalWorkBooks) : 1;
          const pct = 22 + Math.round(ratio * 70); // 22% ~ 92%
          this._emitProgress({
            phase,
            percent: pct,
            current: completedBooks,
            total: totalWorkBooks,
            bookTitle,
            message,
            detail,
            stats
          });
        };

        this._emitProgress({
          phase: 'books',
          percent: 22,
          current: 0,
          total: totalWorkBooks,
          message: `书库比对完成：共 ${totalWorkBooks} 本（云端新增 ${remoteOnlyEntries.length} · 本地待上传 ${localOnlyEntries.length} · 双端校验 ${sharedEntries.length}）`,
          stats
        });

        // 6. 远端独有书籍 -> 拉取至本地（有界并发）
        await runWithConcurrency(remoteOnlyEntries, 4, async ([remoteId, remoteMeta]) => {
          const title = remoteMeta.title || remoteId;
          const sizeStr = formatSyncBytes(remoteMeta.size);
          emitBookProgress('download', `正在拉取《${title}》元数据与封面...`, title, sizeStr);

          const [remoteRecord, coverBlob] = await Promise.all([
            this._getRemoteJson(`records/book_${remoteId}.json`).catch(ignoreNonVaultErr),
            (!remoteCoversSet || remoteCoversSet.has(`${remoteId}.bin`))
              ? this._getRemoteBinary(`covers/${remoteId}.bin`).catch(ignoreNonVaultErr)
              : Promise.resolve(null)
          ]);

          const mergedMeta = { ...remoteMeta, ...(remoteRecord || {}) };
          if (coverBlob) mergedMeta.cover = coverBlob;

          let fileBlob = null;
          if (!recordsOnly && this.config.syncMode === 'all' && (!remoteBooksSet || remoteBooksSet.has(`${remoteId}.bin`))) {
            emitBookProgress('download', `正在下载${this._vault ? '并解密' : ''}《${title}》原书${sizeStr ? ` (${sizeStr})` : ''}...`, title, sizeStr);
            try {
              fileBlob = await this._getRemoteBinary(`books/${remoteId}.bin`);
              if (fileBlob) stats.downloadedBooks++;
            } catch (fErr) {
              if (fErr && fErr.name === 'VaultCryptoError') throw fErr;
              recordFailure(remoteId, title, '下载原书', fErr);
            }
            mergedMeta.file = fileBlob;
          }

          await this.library.importBook(mergedMeta);
          this._clearStaleLocalProgressCache(remoteId, Math.max(Number(mergedMeta.recordUpdatedAt) || 0, Number(mergedMeta.lastReadAt) || 0));
          hasLocalChanges = true;
          stats.updatedRecords++;

          // 首次开启加密保管箱时，把拉取到的历史明文记录/封面/原书立即回写为密文，确保公共网盘零明文残留
          if (needReencryptLegacy) {
            emitBookProgress('encrypt', `正在加密升级《${title}》云端备份...`, title);
            await this.syncSingleBookRecord(remoteId, mergedMeta, { skipVaultCheck: true });
            if (coverBlob) {
              try {
                await this._putRemoteBinary(`covers/${remoteId}.bin`, coverBlob);
              } catch (cErr) {
                recordFailure(remoteId, title, '加密封面', cErr);
              }
            }
            if (fileBlob) {
              try {
                await this._putRemoteBinary(`books/${remoteId}.bin`, fileBlob);
                stats.reencryptedBooks++;
              } catch (bErr) {
                recordFailure(remoteId, title, '加密原书', bErr);
              }
            }
          }

          const recMeta = remoteRecordMetaMap.get(`book_${remoteId}.json`);
          const remoteSig = (!needReencryptLegacy && recMeta) ? `${recMeta.etag}|${recMeta.size}|${recMeta.lastModified}` : '';
          this._updateRemoteBookCache(remoteId, {
            hasRecord: true,
            hasBinary: Boolean(fileBlob || (remoteBooksSet && remoteBooksSet.has(`${remoteId}.bin`)) || this.remoteBookCache.books?.[remoteId]?.hasBinary),
            size: remoteMeta.size,
            recordRemoteSig: remoteSig,
            recordLocalSig: this._computeLocalBookSig(mergedMeta)
          }, true);

          completedBooks++;
          emitBookProgress('download', `已拉取《${title}》 (${completedBooks}/${totalWorkBooks})`, title);
        });

        // 7. 本地独有书籍 -> 推送至远端（有界并发）
        if (localOnlyEntries.length > 0) remoteIndexDirty = true;

        await runWithConcurrency(localOnlyEntries, 3, async ([localId, localBook]) => {
          const title = localBook.title || localId;
          const sizeStr = formatSyncBytes(localBook.size);
          emitBookProgress('upload', `正在${encTag}上传《${title}》阅读记录与封面...`, title, sizeStr);

          const tasks = [
            this.syncSingleBookRecord(localId, localBook, { skipVaultCheck: true }).then(() => {
              stats.updatedRecords++;
            })
          ];

          if (localBook.cover && (!remoteCoversSet || !remoteCoversSet.has(`${localId}.bin`) || needReencryptLegacy)) {
            const coverBlob = this._coverToBlob(localBook.cover);
            if (coverBlob) {
              tasks.push((async () => {
                const needUpload = needReencryptLegacy || (remoteCoversSet ? true : !(await this.client.exists(`covers/${localId}.bin`)));
                if (needUpload) {
                  await this._putRemoteBinary(`covers/${localId}.bin`, coverBlob);
                  stats.uploadedCovers++;
                  if (remoteCoversSet) remoteCoversSet.add(`${localId}.bin`);
                }
              })().catch(covErr => {
                recordFailure(localId, title, '上传封面', covErr);
              }));
            }
          }
          await Promise.all(tasks);

          let hasBinary = remoteBooksSet ? remoteBooksSet.has(`${localId}.bin`) : false;
          if (!recordsOnly && this.config.syncMode === 'all' && (!hasBinary || needReencryptLegacy) && localBook.hasLocalFile !== false) {
            try {
              const alreadyExists = needReencryptLegacy ? false : (remoteBooksSet ? false : await this.client.exists(`books/${localId}.bin`));
              if (!alreadyExists) {
                const fullBook = await this.library.getBook(localId);
                if (fullBook && fullBook.file) {
                  const fileSizeStr = formatSyncBytes(fullBook.file.size || localBook.size);
                  emitBookProgress('upload', `正在${encTag}上传《${title}》原书${fileSizeStr ? ` (${fileSizeStr})` : ''}...`, title, fileSizeStr);
                  await this._putRemoteBinary(`books/${localId}.bin`, fullBook.file);
                  hasBinary = true;
                  stats.uploadedBooks++;
                  if (remoteBooksSet) remoteBooksSet.add(`${localId}.bin`);
                }
              } else {
                hasBinary = true;
              }
            } catch (upErr) {
              recordFailure(localId, title, `上传原书`, upErr);
            }
          }

          this._updateRemoteBookCache(localId, {
            hasRecord: true,
            hasBinary,
            size: localBook.size,
            recordLocalSig: this._computeLocalBookSig(localBook),
            recordRemoteSig: '' // 下次同步拉取到新 ETag 后自动稳定缓存
          }, true);

          completedBooks++;
          emitBookProgress('upload', `已上传《${title}》 (${completedBooks}/${totalWorkBooks})`, title);
        });

        // 8. 两端皆有的书籍 -> ETag + 签名零请求跳过 + 增量 Smart Merge + O(1) 封面/原书补齐
        const uploadedRecordIds = [];

        await runWithConcurrency(sharedEntries, 4, async ([id, localBook, remoteMeta]) => {
          const title = localBook.title || remoteMeta.title || id;
          const cached = this.remoteBookCache.books?.[id] || {};
          const localSig = this._computeLocalBookSig(localBook);
          const recMeta = remoteRecordMetaMap.get(`book_${id}.json`);
          const remoteSig = recMeta ? `${recMeta.etag}|${recMeta.size}|${recMeta.lastModified}` : '';

          // 当远端 ETag/size/mtime 与本地签名均未发生变化，且并非同一秒突发写入或首次加密迁移时，直接跳过 GET！
          const isSafeToSkipGet = Boolean(
            !needReencryptLegacy &&
            recMeta &&
            (recMeta.etag || recMeta.size > 0) &&
            cached.recordRemoteSig &&
            cached.recordRemoteSig === remoteSig &&
            cached.recordLocalSig === localSig &&
            (recMeta.etag || (nowMs - (recMeta.lastModified || 0) > 2000))
          );

          let nextLocalSig = localSig;
          let nextRemoteSig = remoteSig;
          let bookMutated = false;

          if (!isSafeToSkipGet) {
            emitBookProgress('merge', `正在同步《${title}》阅读进度与笔记...`, title);
            const remoteRecord = await this._getRemoteJson(`records/book_${id}.json`).catch(ignoreNonVaultErr);
            if (remoteRecord) {
              const localLastRead = Number(localBook.lastReadAt) || 0;
              const remoteLastRead = Number(remoteRecord.lastReadAt) || 0;
              const remoteRecordUpdated = Number(remoteRecord.recordUpdatedAt) || remoteLastRead;

              const isRemoteNewer = remoteRecordUpdated > localLastRead;
              const isLocalNewer = localLastRead > remoteRecordUpdated;
              const localNotesCount = Array.isArray(localBook.notes) ? localBook.notes.length : 0;
              const remoteNotesCount = Array.isArray(remoteRecord.notes) ? remoteRecord.notes.length : 0;
              const localBookmarksCount = Array.isArray(localBook.bookmarks) ? localBook.bookmarks.length : 0;
              const remoteBookmarksCount = Array.isArray(remoteRecord.bookmarks) ? remoteRecord.bookmarks.length : 0;
              const notesOrBookmarksDiffer = localNotesCount !== remoteNotesCount || localBookmarksCount !== remoteBookmarksCount;
              const localPrefsSig = this._computeBookPrefsSig(localBook);
              const remotePrefsSig = this._computeBookPrefsSig(remoteRecord);
              const prefsDiffer = localPrefsSig !== remotePrefsSig;
              const remoteHasPrefsLocalLacks = Boolean(prefsDiffer && !isLocalNewer && remotePrefsSig.replace(/~/g, '').length > 0 && localPrefsSig.replace(/~/g, '').length === 0);

              if (isRemoteNewer || remoteHasPrefsLocalLacks || (remoteRecord.folder && !localBook.folder && !isLocalNewer) || remoteNotesCount > localNotesCount || remoteBookmarksCount > localBookmarksCount) {
                await this.library.importBook({
                  ...localBook,
                  ...remoteRecord,
                  id
                });
                this._clearStaleLocalProgressCache(id, Math.max(remoteRecordUpdated, remoteLastRead));
                hasLocalChanges = true;
                bookMutated = true;
                stats.updatedRecords++;
                const updatedBook = await this.library.getBookMetadata(id);
                if (updatedBook) {
                  nextLocalSig = this._computeLocalBookSig(updatedBook);
                  if (needReencryptLegacy || (notesOrBookmarksDiffer && (localNotesCount > 0 || localBookmarksCount > 0))) {
                    await this.syncSingleBookRecord(id, updatedBook, { skipVaultCheck: true });
                    uploadedRecordIds.push(id);
                    nextRemoteSig = '';
                  }
                }
              } else if (needReencryptLegacy || isLocalNewer || prefsDiffer || (localBook.folder && !remoteRecord.folder) || (remoteRecord.folder || null) !== (localBook.folder || null) || notesOrBookmarksDiffer) {
                await this.syncSingleBookRecord(id, localBook, { skipVaultCheck: true });
                uploadedRecordIds.push(id);
                nextRemoteSig = '';
                remoteIndexDirty = true;
                bookMutated = true;
                stats.updatedRecords++;
              }
            } else {
              // 远端缺少记录文件，主动补传
              await this.syncSingleBookRecord(id, localBook, { skipVaultCheck: true });
              uploadedRecordIds.push(id);
              nextRemoteSig = '';
              bookMutated = true;
              stats.updatedRecords++;
            }
          }

          // O(1) 双向封面检查与补齐（首次加密迁移时自动将历史明文封面重传为密文）
          if (!localBook.cover) {
            if (!remoteCoversSet || remoteCoversSet.has(`${id}.bin`)) {
              try {
                const remoteCoverBlob = await this._getRemoteBinary(`covers/${id}.bin`);
                if (remoteCoverBlob) {
                  if (typeof this.library.updateBookCover === 'function') {
                    await this.library.updateBookCover(id, remoteCoverBlob);
                  }
                  localBook.cover = remoteCoverBlob;
                  hasLocalChanges = true;
                  bookMutated = true;
                  if (needReencryptLegacy) {
                    await this._putRemoteBinary(`covers/${id}.bin`, remoteCoverBlob);
                    stats.uploadedCovers++;
                  }
                }
              } catch (covErr) {
                if (covErr && covErr.name === 'VaultCryptoError') throw covErr;
                recordFailure(id, title, '拉取封面', covErr);
              }
            }
          } else if (needReencryptLegacy || !remoteCoversSet || !remoteCoversSet.has(`${id}.bin`)) {
            try {
              const coverBlob = this._coverToBlob(localBook.cover);
              if (coverBlob) {
                const needUpload = needReencryptLegacy || (remoteCoversSet ? true : !(await this.client.exists(`covers/${id}.bin`)));
                if (needUpload) {
                  await this._putRemoteBinary(`covers/${id}.bin`, coverBlob);
                  stats.uploadedCovers++;
                  bookMutated = true;
                  if (remoteCoversSet) remoteCoversSet.add(`${id}.bin`);
                }
              }
            } catch (covUpErr) {
              recordFailure(id, title, '上传封面', covUpErr);
            }
          }

          // O(1) 远端原书二进制检查与补传（首次加密迁移时自动将历史明文原书升级为 EREV1 密文）
          let hasBinary = remoteBooksSet ? remoteBooksSet.has(`${id}.bin`) : Boolean(cached.hasBinary);
          if (!recordsOnly && this.config.syncMode === 'all' && (!hasBinary || needReencryptLegacy)) {
            try {
              if (localBook.hasLocalFile !== false) {
                const binExists = needReencryptLegacy ? false : (remoteBooksSet ? false : await this.client.exists(`books/${id}.bin`));
                if (!binExists) {
                  const fullBook = await this.library.getBook(id);
                  if (fullBook && fullBook.file) {
                    const fileSizeStr = formatSyncBytes(fullBook.file.size || localBook.size);
                    emitBookProgress(
                      needReencryptLegacy ? 'encrypt' : 'upload',
                      `正在${needReencryptLegacy ? '加密升级' : `${encTag}补传`}《${title}》原书${fileSizeStr ? ` (${fileSizeStr})` : ''}...`,
                      title,
                      fileSizeStr
                    );
                    await this._putRemoteBinary(`books/${id}.bin`, fullBook.file);
                    hasBinary = true;
                    bookMutated = true;
                    if (needReencryptLegacy) stats.reencryptedBooks++;
                    else stats.uploadedBooks++;
                    if (remoteBooksSet) remoteBooksSet.add(`${id}.bin`);
                  }
                } else {
                  hasBinary = true;
                }
              } else if (needReencryptLegacy && hasBinary) {
                // 本地仅元数据、远端有历史明文原书 -> 下载并加密回传
                const rawBin = await this.client.getFile(`books/${id}.bin`, 'blob');
                if (rawBin && !(await isEncryptedBinaryBlob(rawBin))) {
                  emitBookProgress('encrypt', `正在将云端历史明文《${title}》升级为密文...`, title);
                  await this._putRemoteBinary(`books/${id}.bin`, rawBin);
                  stats.reencryptedBooks++;
                  bookMutated = true;
                }
              }
            } catch (binErr) {
              if (binErr && binErr.name === 'VaultCryptoError') throw binErr;
              recordFailure(id, title, needReencryptLegacy ? '加密原书' : '上传原书', binErr);
            }
          }

          if (!bookMutated) {
            stats.skippedBooks++;
          }

          // 检查 library.json 中该书的元数据是否有变化
          if (
            (Number(remoteMeta.lastReadAt) || 0) !== (Number(localBook.lastReadAt) || 0) ||
            (remoteMeta.folder || null) !== (localBook.folder || null) ||
            remoteMeta.title !== localBook.title
          ) {
            remoteIndexDirty = true;
          }

          this._updateRemoteBookCache(id, {
            hasRecord: true,
            hasBinary,
            size: localBook.size || remoteMeta.size || 0,
            recordRemoteSig: nextRemoteSig,
            recordLocalSig: nextLocalSig
          }, true);

          completedBooks++;
          emitBookProgress('merge', `已校验《${title}》 (${completedBooks}/${totalWorkBooks})`, title);
        });

        // 若本次有上传新记录（或首次加密迁移），用 1 次轻量 listDir('records') 刷新刚刚上传文件的 ETag，让下次同步即刻 0 GET 跳过！
        if (localOnlyEntries.length > 0 || uploadedRecordIds.length > 0 || needReencryptLegacy) {
          const refreshedRecList = await this.client.listDir('records').catch(() => null);
          if (Array.isArray(refreshedRecList)) {
            for (const item of refreshedRecList) {
              if (!item.isCollection && item.displayName && item.displayName.startsWith('book_') && item.displayName.endsWith('.json')) {
                const bId = item.displayName.slice(5, -5);
                if (this.remoteBookCache.books?.[bId]) {
                  this.remoteBookCache.books[bId].recordRemoteSig = `${item.etag}|${item.size}|${item.lastModified}`;
                }
              }
            }
          }
        }

        // 9. 仅当远端书单或墓碑有实际变化时才回写 library.json / sync_manifest.json
        this._emitProgress({
          phase: 'finalize',
          percent: 95,
          current: totalWorkBooks,
          total: totalWorkBooks,
          message: `正在写入云端${encTag}书库索引与同步清单...`,
          stats
        });

        const refreshedLocalBooks = hasLocalChanges
          ? await this.library.getAllBooks({ includeFiles: false })
          : localBooks;

        const cleanIndexList = refreshedLocalBooks
          .filter(b => !localDeletedIds.has(String(b.id)))
          .map(b => ({
            id: b.id,
            title: b.title,
            author: b.author,
            format: b.format,
            size: b.size,
            addedAt: b.addedAt,
            lastReadAt: b.lastReadAt,
            folder: b.folder || null
          }));

        const finalWrites = [];
        if (remoteIndexDirty || hasLocalChanges || cleanIndexList.length !== remoteLibrary.books.length) {
          finalWrites.push(this._putRemoteJson('library.json', {
            version: '1.0',
            updatedAt: Date.now(),
            books: cleanIndexList
          }));
        }
        if (manifestDirty) {
          manifest.updatedAt = Date.now();
          finalWrites.push(this._putRemoteJson('records/sync_manifest.json', manifest));
        }
        if (finalWrites.length > 0) {
          await Promise.all(finalWrites);
        }

        // 若本次为加密保管箱迁移且全量无报错完成，将 vault.json 的 migrationComplete 置为 true
        if (needReencryptLegacy && !recordsOnly && stats.failedItems.length === 0 && this._vaultHeader) {
          const completedHeader = {
            ...this._vaultHeader,
            migrationComplete: true,
            migratedAt: Date.now()
          };
          await this.client.putFile('vault.json', completedHeader, 'application/json');
          this._vaultHeader = completedHeader;
        }

        // 10. 一次性持久化缓存与状态
        this.lastSyncTime = Date.now();
        safeStorageSet('edgereader_last_sync_time', String(this.lastSyncTime));
        this._saveRemoteBookCache();

        const durationMs = Date.now() - startTime;
        const durationSec = (durationMs / 1000).toFixed(1);
        const parts = [];
        if (stats.uploadedBooks > 0) parts.push(`上传原书 ${stats.uploadedBooks} 本`);
        if (stats.reencryptedBooks > 0) parts.push(`加密升级 ${stats.reencryptedBooks} 本`);
        if (stats.downloadedBooks > 0) parts.push(`下载原书 ${stats.downloadedBooks} 本`);
        if (stats.updatedRecords > 0) parts.push(`同步记录 ${stats.updatedRecords} 本`);
        if (stats.skippedBooks > 0) parts.push(`无变更跳过 ${stats.skippedBooks} 本`);
        if (parts.length === 0) parts.push('已是最新状态');
        const modeNote = recordsOnly ? ' [仅记录模式]' : (this._vault ? ' [AES-256-GCM 加密]' : '');
        const failNote = stats.failedItems.length > 0
          ? ` ⚠️ ${stats.failedItems.length} 项失败 (${stats.failedItems.slice(0, 2).map(f => `《${f.title}》${f.step}: ${f.error}`).join('；')})`
          : '';
        const summary = `同步完成 (${durationSec}s)${modeNote} · 共 ${cleanIndexList.length} 本书：${parts.join('、')}${failNote}`;

        this._setState('success', null, {
          hasLocalChanges,
          stats,
          durationMs,
          summary,
          hasWarnings: stats.failedItems.length > 0
        });
        return {
          success: true,
          count: cleanIndexList.length,
          hasLocalChanges,
          stats,
          durationMs,
          summary,
          hasWarnings: stats.failedItems.length > 0
        };
      } catch (err) {
        console.error('[SyncManager] Sync failed:', err);
        this._setState('error', err.message || String(err), { stats });
        if (!options.silent) throw err;
      } finally {
        this._syncLock = false;
        this._activeSyncPromise = null;
        this._activeSyncRecordsOnly = false;
        try {
          sessionStorage.removeItem('edgereader_sync_attempt_time');
        } catch (e) {}
      }
    };

    const p = runSync();
    this._activeSyncPromise = p;
    return p;
  }
}
