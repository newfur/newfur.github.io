// reader/library.js
// 基於 IndexedDB 的書庫管理模組，提供書籍儲存、刪除、歷史記錄與進度更新功能
// V2 架構：將 1KB 的書籍元數據/進度 (books) 與 50MB+ 的檔案本體 (book_files) 徹底分離解耦

import {
  normalizeBookReadingState,
  flattenReadingStateToProgress,
  mergeBookReadingStates,
  splitProgressPatch
} from './state.js';

const DB_NAME = 'EdgeReaderDB_V2';
const DB_VERSION = 2;
const LEGACY_DB_NAME = 'EdgeReaderDB';

function generateUniqueId(prefix) {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function getDeletedFoldersSet() {
  const deleted = new Set();
  if (typeof localStorage === 'undefined') return deleted;
  try {
    const raw = localStorage.getItem('edgereader_deleted_folders');
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) arr.forEach(f => deleted.add(f));
    }
  } catch (_) {}
  return deleted;
}

function registerCustomFolderIfAllowed(folderName) {
  if (!folderName || typeof localStorage === 'undefined') return;
  try {
    const deleted = getDeletedFoldersSet();
    if (deleted.has(folderName)) return;
    const raw = localStorage.getItem('edgereader_custom_folders') || localStorage.getItem('custom_folders');
    const list = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list) && !list.includes(folderName)) {
      list.push(folderName);
      const serialized = JSON.stringify(list);
      localStorage.setItem('edgereader_custom_folders', serialized);
      localStorage.setItem('custom_folders', serialized);
    }
  } catch (_) {}
}

export class BookLibrary {
  constructor() {
    this.db = null;
    this._openPromise = null;
    this._progressQueue = Promise.resolve();
    this._cleanupTriggered = false;
    this._deletedBookIds = new Set();
  }

  // 打開資料庫（帶並發單例去重，防止啟動時打開多個重複 handle）
  async open() {
    if (this.db) return this.db;
    if (this._openPromise) return this._openPromise;

    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().then(persisted => {
        console.log('[BookLibrary] Storage persisted status:', persisted);
      }).catch(err => {
        console.warn('[BookLibrary] Failed to request storage persistence:', err);
      });
    }

    this._openPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains('books')) {
          const bookStore = db.createObjectStore('books', { keyPath: 'id' });
          bookStore.createIndex('addedAt', 'addedAt', { unique: false });
          bookStore.createIndex('lastReadAt', 'lastReadAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('book_files')) {
          db.createObjectStore('book_files', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('book_indexes')) {
          db.createObjectStore('book_indexes', { keyPath: 'id' });
        }
      };

      request.onblocked = () => {
        console.warn('[BookLibrary] IndexedDB open blocked by another tab');
      };

      request.onsuccess = (event) => {
        const db = event.target.result;
        db.onversionchange = () => {
          try { db.close(); } catch (_) {}
          this.db = null;
          this._openPromise = null;
        };
        this.db = db;
        resolve(db);
      };

      request.onerror = (event) => {
        this._openPromise = null;
        console.error('IndexedDB open error:', event.target.error);
        reject(event.target.error);
      };
    });

    const db = await this._openPromise;

    if (!this._cleanupTriggered) {
      this._cleanupTriggered = true;
      this._triggerLegacyCleanup().catch(e => console.warn('[BookLibrary] Legacy cleanup error:', e));
      this.cleanOrphanedBooks().catch(e => console.warn('[BookLibrary] Auto clean orphaned books error:', e));
    }

    return db;
  }

  async _ensureOpen() {
    if (!this.db) {
      await this.open();
    }
  }

  // 檢查並執行舊版資料庫流式瘦身遷移（游標逐本遷移杜絕 OOM，僅在刪除成功後標記完成）
  async _triggerLegacyCleanup() {
    if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return;
    try {
      if (localStorage.getItem('edgereader_v2_migrated') === 'done') {
        return;
      }

      // 若環境支援 indexedDB.databases()，先零開銷確認舊庫是否真的存在
      if (typeof indexedDB.databases === 'function') {
        try {
          const dbs = await indexedDB.databases();
          if (Array.isArray(dbs) && !dbs.some(d => d.name === LEGACY_DB_NAME)) {
            localStorage.setItem('edgereader_v2_migrated', 'done');
            return;
          }
        } catch (_) {}
      }

      console.log('[BookLibrary] Checking for legacy EdgeReaderDB to reclaim space...');
      const checkReq = indexedDB.open(LEGACY_DB_NAME);

      checkReq.onupgradeneeded = (e) => {
        // 舊庫不存在，直接中止事務並刪除
        try { e.target.transaction.abort(); } catch (_) {}
        try { e.target.result.close(); } catch (_) {}
        const del = indexedDB.deleteDatabase(LEGACY_DB_NAME);
        del.onsuccess = () => localStorage.setItem('edgereader_v2_migrated', 'done');
      };

      checkReq.onsuccess = async (e) => {
        const legacyDb = e.target.result;
        if (!legacyDb.objectStoreNames.contains('books')) {
          legacyDb.close();
          const del = indexedDB.deleteDatabase(LEGACY_DB_NAME);
          del.onsuccess = () => localStorage.setItem('edgereader_v2_migrated', 'done');
          return;
        }

        try {
          // 僅讀取 key 列表，逐本流式遷移以避免一次性將全部大書裝進內存導致 OOM
          const keys = await new Promise((res, rej) => {
            const tx = legacyDb.transaction(['books'], 'readonly');
            const req = tx.objectStore('books').getAllKeys();
            req.onsuccess = () => res(req.result || []);
            req.onerror = () => rej(req.error);
            tx.onabort = () => rej(tx.error || new Error('Legacy key scan aborted'));
          });

          if (keys.length > 0) {
            console.log(`[BookLibrary] Migrating ${keys.length} books from legacy EdgeReaderDB to V2...`);
            for (const key of keys) {
              const book = await new Promise((res, rej) => {
                const tx = legacyDb.transaction(['books'], 'readonly');
                const req = tx.objectStore('books').get(key);
                req.onsuccess = () => res(req.result || null);
                req.onerror = () => rej(req.error);
              });
              if (!book) continue;

              const fileBlob = book.file;
              const cleanMeta = this._cleanBookForStorage(book);
              if (cleanMeta && cleanMeta.stats) {
                const sum = Object.values(cleanMeta.stats.readingDays).reduce((s, v) => s + (Number(v) || 0), 0);
                if (cleanMeta.stats.totalTime > 0 && sum === 0) {
                  const now = new Date();
                  const dateStr = now.getFullYear() + '-' +
                                  String(now.getMonth() + 1).padStart(2, '0') + '-' +
                                  String(now.getDate()).padStart(2, '0');
                  cleanMeta.stats.readingDays[dateStr] = cleanMeta.stats.totalTime;
                }
              }

              await new Promise((res, rej) => {
                const tx = this.db.transaction(['books', 'book_files'], 'readwrite');
                const bStore = tx.objectStore('books');
                const check = bStore.getKey(book.id);
                check.onsuccess = () => {
                  if (check.result === undefined) {
                    bStore.put(cleanMeta);
                  }
                  if (fileBlob) {
                    let f = fileBlob;
                    if (typeof File !== 'undefined' && f instanceof File) {
                      f = new Blob([f], { type: f.type });
                    }
                    tx.objectStore('book_files').put({ id: book.id, file: f });
                  }
                };
                tx.oncomplete = () => res();
                tx.onerror = () => rej(tx.error);
                tx.onabort = () => rej(tx.error || new Error('Migration tx aborted'));
              });
            }
            console.log('[BookLibrary] Successfully migrated all books to EdgeReaderDB_V2!');
          }

          legacyDb.close();
          const delReq = indexedDB.deleteDatabase(LEGACY_DB_NAME);
          delReq.onsuccess = () => {
            console.log('[BookLibrary] Legacy EdgeReaderDB DELETED successfully! Reclaimed disk space.');
            localStorage.setItem('edgereader_v2_migrated', 'done');
          };
          delReq.onerror = (err) => {
            console.warn('[BookLibrary] Failed to delete legacy database (will retry next launch):', err);
          };
          delReq.onblocked = () => {
            console.warn('[BookLibrary] Legacy database deletion blocked by another tab');
          };
        } catch (err) {
          console.error('[BookLibrary] Migration error:', err);
          try { legacyDb.close(); } catch (e) {}
        }
      };

      checkReq.onerror = () => {
        // AbortError 來自上面的 onupgradeneeded abort，無需報錯
      };
    } catch (e) {
      console.warn('[BookLibrary] _triggerLegacyCleanup failed:', e);
    }
  }

  // 輔助函數：清理 metadata，確保絕不包含大型 file Blob 與瞬態屬性 hasLocalFile
  _cleanBookForStorage(book) {
    if (!book) return book;
    const clean = { ...book };
    delete clean.file;
    delete clean.hasLocalFile;
    if (clean.cover && typeof File !== 'undefined' && clean.cover instanceof File) {
      clean.cover = new Blob([clean.cover], { type: clean.cover.type || 'image/jpeg' });
    }
    if (!clean.stats || typeof clean.stats !== 'object') {
      clean.stats = { totalTime: 0, readingDays: {}, hourlyDist: {} };
    } else {
      clean.stats = {
        totalTime: Number(clean.stats.totalTime) || 0,
        readingDays: (clean.stats.readingDays && typeof clean.stats.readingDays === 'object') ? { ...clean.stats.readingDays } : {},
        hourlyDist: (clean.stats.hourlyDist && typeof clean.stats.hourlyDist === 'object') ? { ...clean.stats.hourlyDist } : {}
      };
    }
    return clean;
  }

  _enqueue(task) {
    const run = this._progressQueue.then(task, task);
    this._progressQueue = run.catch(() => {});
    return run;
  }

  // 添加書籍
  async addBook({ id, title, author, format, file, cover, size, fileHash }) {
    await this._ensureOpen();
    const bookId = id || generateUniqueId('book');
    this._deletedBookIds.delete(String(bookId));

    const book = {
      id: bookId,
      title: title || 'Unknown Title',
      author: author || 'Unknown Author',
      format: (format || 'epub').toLowerCase(),
      cover,
      size: size || 0,
      fileHash: fileHash || '',
      addedAt: Date.now(),
      lastReadAt: 0,
      progress: {
        percent: 0,
        chapterIndex: 0,
        elementIndex: 0,
        activeSentenceIndex: 0,
        ttsActiveSentenceIndex: 0,
        ttsChapterIndex: 0,
        pdfPage: 1,
        comicImageIndex: 0,
        scrollTop: 0
      },
      bookmarks: [],
      notes: [],
      stats: {
        totalTime: 0,
        readingDays: {},
        hourlyDist: {}
      }
    };

    let cleanFile = file;
    if (cleanFile && typeof File !== 'undefined' && cleanFile instanceof File) {
      cleanFile = new Blob([cleanFile], { type: cleanFile.type });
    }

    return this._enqueue(() => new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['books', 'book_files'], 'readwrite');
      const store = transaction.objectStore('books');
      const fileStore = transaction.objectStore('book_files');

      store.put(this._cleanBookForStorage(book));
      if (cleanFile) {
        fileStore.put({ id: bookId, file: cleanFile });
      }

      transaction.oncomplete = () => resolve({ ...book, file: cleanFile, hasLocalFile: Boolean(cleanFile) });
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('Add book transaction aborted'));
    }));
  }

  // 覆蓋書籍檔案內容與元數據（納入佇列防競態，支援本地無元數據時安全 Upsert）
  async replaceBookContent(id, { title, author, format, file, cover, size, fileHash, progress, bookmarks, notes, stats, folder, addedAt, lastReadAt } = {}) {
    await this._ensureOpen();
    this._deletedBookIds.delete(String(id));

    let cleanFile = file;
    if (cleanFile && typeof File !== 'undefined' && cleanFile instanceof File) {
      cleanFile = new Blob([cleanFile], { type: cleanFile.type });
    }

    return this._enqueue(() => new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['books', 'book_files'], 'readwrite');
      const store = transaction.objectStore('books');
      const fileStore = transaction.objectStore('book_files');

      let finalBook = null;
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        const book = existing ? { ...existing } : {
          id,
          title: title || 'Unknown Title',
          author: author || 'Unknown Author',
          format: (format || 'epub').toLowerCase(),
          addedAt: addedAt || Date.now(),
          lastReadAt: lastReadAt || 0,
          bookmarks: bookmarks || [],
          notes: notes || [],
          stats: stats || { totalTime: 0, readingDays: {}, hourlyDist: {} },
          folder: folder || null
        };

        book.title = title || book.title;
        book.author = author || book.author;
        book.format = format ? format.toLowerCase() : (book.format || 'epub');
        book.cover = cover || book.cover;
        book.size = size || book.size || 0;
        book.fileHash = fileHash || book.fileHash || '';

        // 【修復】：保留現有閱讀進度、閱讀統計與筆記，嚴禁強制歸零！
        if (!book.progress) {
          book.progress = progress || {
            percent: 0,
            chapterIndex: 0,
            elementIndex: 0,
            activeSentenceIndex: 0,
            ttsActiveSentenceIndex: 0,
            ttsChapterIndex: 0,
            pdfPage: 1,
            comicImageIndex: 0,
            scrollTop: 0
          };
        }

        finalBook = book;
        store.put(this._cleanBookForStorage(book));
        if (cleanFile) {
          fileStore.put({ id, file: cleanFile });
        }
      };
      getReq.onerror = () => reject(getReq.error);

      transaction.oncomplete = () => resolve({ ...finalBook, file: cleanFile, hasLocalFile: Boolean(cleanFile) });
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('replaceBookContent aborted'));
    }));
  }

  // 更新書籍記錄（元數據更新，帶排隊保護，不觸碰檔案亦不污染 lastReadAt）
  async updateBook(book) {
    if (!book || !book.id) return null;
    return this._mutateBook(book.id, (existing) => {
      const clean = this._cleanBookForStorage(book);
      for (const [key, val] of Object.entries(clean)) {
        if (val !== undefined) {
          if (key === 'stats' && existing.stats && existing.stats.totalTime > 0 && val.totalTime === 0) {
            continue;
          }
          existing[key] = val;
        }
      }
      return existing;
    }, { touchLastRead: false });
  }

  // 導入/還原書籍（O(1) 主鍵查詢優先，修復 0% 進度覆蓋與 undefined ID 去重 Bug）
  async importBook(backupBook) {
    await this._ensureOpen();
    if (!backupBook || !backupBook.id) return false;
    this._deletedBookIds.delete(String(backupBook.id));

    // 1. O(1) 主鍵查詢，僅當 ID 未命中時才掃描書名+作者+格式（性能提升 20x–100x）
    let existingBook = await this.getBookMetadata(backupBook.id);
    if (!existingBook && backupBook.title && backupBook.author && backupBook.format) {
      const existingBooks = await this.getAllBooks({ includeFiles: false });
      const bTitle = backupBook.title.trim();
      const bAuthor = backupBook.author.trim();
      const bFormat = backupBook.format.toLowerCase();
      existingBook = existingBooks.find(ex =>
        ex.title && ex.title.trim() === bTitle &&
        ex.author && ex.author.trim() === bAuthor &&
        ex.format && ex.format.toLowerCase() === bFormat
      ) || null;
    }

    let mergedBook;
    if (existingBook) {
      const existingLastRead = Number(existingBook.lastReadAt) || 0;
      const backupLastRead = Number(backupBook.lastReadAt) || 0;

      // 統一透過單一資料源 state.js 合併：閱讀位置 (position) 防零覆寫 + 單書偏好 (prefs) 獨立時間戳仲裁
      const stateMerge = mergeBookReadingStates(existingBook, backupBook);
      const mergedReadingState = stateMerge.readingState;
      const mergedProgress = stateMerge.progress;

      const mergedBookmarks = [...(existingBook.bookmarks || [])];
      if (Array.isArray(backupBook.bookmarks)) {
        for (const b of backupBook.bookmarks) {
          const isDuplicate = mergedBookmarks.some(ex =>
            (ex.bookmarkId && b.bookmarkId && ex.bookmarkId === b.bookmarkId) ||
            (ex.chapterIndex === b.chapterIndex &&
             ex.elementIndex === b.elementIndex &&
             (ex.pdfPage || 1) === (b.pdfPage || 1) &&
             (ex.currentPageIndex || 0) === (b.currentPageIndex || 0))
          );
          if (!isDuplicate) mergedBookmarks.push(b);
        }
      }

      const mergedNotes = [...(existingBook.notes || [])];
      if (Array.isArray(backupBook.notes)) {
        for (const n of backupBook.notes) {
          const existingIdx = mergedNotes.findIndex(ex =>
            (ex.noteId && n.noteId && ex.noteId === n.noteId) ||
            (ex.chapterIndex === n.chapterIndex &&
             ex.sentenceIndex === n.sentenceIndex &&
             ex.text === n.text &&
             ex.type === n.type &&
             ex.pdfPage === n.pdfPage &&
             ex.comicImageIndex === n.comicImageIndex)
          );
          if (existingIdx === -1) {
            mergedNotes.push(n);
          } else if (n.noteText && !mergedNotes[existingIdx].noteText) {
            mergedNotes[existingIdx] = { ...mergedNotes[existingIdx], ...n };
          }
        }
      }

      const mergedAIChats = [...(existingBook.aiChats || [])];
      if (Array.isArray(backupBook.aiChats)) {
        for (const c of backupBook.aiChats) {
          const isDuplicate = mergedAIChats.some(ex =>
            (ex.chatId && c.chatId && ex.chatId === c.chatId) ||
            (ex.query === c.query && ex.createdAt === c.createdAt)
          );
          if (!isDuplicate) mergedAIChats.push(c);
        }
      }

      let mergedStats = null;
      if (existingBook.stats || backupBook.stats) {
        const eStats = (existingBook.stats && typeof existingBook.stats === 'object') ? existingBook.stats : { totalTime: 0, readingDays: {}, hourlyDist: {} };
        const bStats = (backupBook.stats && typeof backupBook.stats === 'object') ? backupBook.stats : { totalTime: 0, readingDays: {}, hourlyDist: {} };
        const allDays = new Set([...Object.keys(eStats.readingDays || {}), ...Object.keys(bStats.readingDays || {})]);
        const mergedReadingDays = {};
        for (const day of allDays) {
          mergedReadingDays[day] = Math.max(Number(eStats.readingDays?.[day]) || 0, Number(bStats.readingDays?.[day]) || 0);
        }

        const mergedHourlyDist = {};
        for (let h = 0; h < 24; h++) {
          mergedHourlyDist[h] = Math.max(Number(eStats.hourlyDist?.[h]) || 0, Number(bStats.hourlyDist?.[h]) || 0);
        }

        const daysSum = Object.values(mergedReadingDays).reduce((s, v) => s + (Number(v) || 0), 0);
        const legacyMax = Math.max(Number(eStats.totalTime) || 0, Number(bStats.totalTime) || 0);

        mergedStats = {
          totalTime: Math.max(daysSum, legacyMax),
          readingDays: mergedReadingDays,
          hourlyDist: mergedHourlyDist
        };
      }

      // 智慧合併資料夾歸屬（支援清除資料夾為 null，並尊重已刪除資料夾墓碑）
      const deletedFolders = getDeletedFoldersSet();
      let mergedFolder = existingBook.folder || null;
      if (backupBook.folder !== undefined) {
        if (backupLastRead >= existingLastRead) {
          mergedFolder = backupBook.folder;
        } else if (!existingBook.folder && backupBook.folder && !deletedFolders.has(backupBook.folder)) {
          mergedFolder = backupBook.folder;
        }
      }
      if (mergedFolder && deletedFolders.has(mergedFolder)) {
        mergedFolder = null;
      }

      registerCustomFolderIfAllowed(mergedFolder);

      mergedBook = {
        ...existingBook,
        file: backupBook.file || existingBook.file,
        cover: backupBook.cover || existingBook.cover,
        size: backupBook.size || existingBook.size,
        folder: mergedFolder,
        readingState: mergedReadingState,
        progress: mergedProgress,
        bookmarks: mergedBookmarks,
        notes: mergedNotes,
        aiChats: mergedAIChats,
        lastReadAt: Math.max(existingLastRead, backupLastRead, stateMerge.lastReadAt),
        stats: mergedStats,
        bookSummary: existingBook.bookSummary || backupBook.bookSummary || '',
        chapterSummaries: { ...(existingBook.chapterSummaries || {}), ...(backupBook.chapterSummaries || {}) }
      };
    } else {
      const deletedFolders = getDeletedFoldersSet();
      const normalizedState = normalizeBookReadingState(backupBook);
      mergedBook = {
        ...backupBook,
        readingState: normalizedState,
        progress: flattenReadingStateToProgress(normalizedState)
      };
      if (mergedBook.folder && deletedFolders.has(mergedBook.folder)) {
        mergedBook.folder = null;
      }
      registerCustomFolderIfAllowed(mergedBook.folder);
    }

    let cleanFile = mergedBook.file;
    if (cleanFile && typeof File !== 'undefined' && cleanFile instanceof File) {
      cleanFile = new Blob([cleanFile], { type: cleanFile.type });
    }

    return this._enqueue(() => new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['books', 'book_files'], 'readwrite');
      const store = transaction.objectStore('books');
      const fileStore = transaction.objectStore('book_files');

      store.put(this._cleanBookForStorage(mergedBook));
      if (cleanFile) {
        fileStore.put({ id: mergedBook.id, file: cleanFile });
      }

      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('importBook aborted'));
    }));
  }

  // 獲取所有書籍 (按最後閱讀時間，再按新增時間排序)
  async getAllBooks(options = {}) {
    await this._ensureOpen();
    const includeFiles = options && options.includeFiles === true;

    return new Promise((resolve, reject) => {
      const hasFileStore = this.db.objectStoreNames.contains('book_files');
      const transaction = hasFileStore
        ? this.db.transaction(['books', 'book_files'], 'readonly')
        : this.db.transaction(['books'], 'readonly');
      const store = transaction.objectStore('books');
      const request = store.getAll();
      const fileKeysReq = hasFileStore ? transaction.objectStore('book_files').getAllKeys() : null;
      const filesReq = (includeFiles && hasFileStore) ? transaction.objectStore('book_files').getAll() : null;

      let booksResult = null;
      let fileKeysSet = hasFileStore ? null : new Set();
      let fileRecords = filesReq ? null : [];

      const tryComplete = () => {
        if (!booksResult || !fileKeysSet || !fileRecords) return;

        booksResult.sort((a, b) => {
          const la = Number(a.lastReadAt) || 0;
          const lb = Number(b.lastReadAt) || 0;
          if (lb !== la) return lb - la;
          return (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0);
        });

        for (let i = 0; i < booksResult.length; i++) {
          const b = booksResult[i];
          b.hasLocalFile = fileKeysSet.has(String(b.id));
        }

        if (includeFiles && hasFileStore) {
          const fileMap = new Map(fileRecords.map(f => [String(f.id), f.file]));
          for (let i = 0; i < booksResult.length; i++) {
            booksResult[i].file = fileMap.get(String(booksResult[i].id)) || null;
          }
        }

        resolve(booksResult);
      };

      request.onsuccess = () => { booksResult = request.result || []; tryComplete(); };
      request.onerror = () => reject(request.error);

      if (fileKeysReq) {
        fileKeysReq.onsuccess = () => {
          fileKeysSet = new Set(fileKeysReq.result ? fileKeysReq.result.map(String) : []);
          tryComplete();
        };
        fileKeysReq.onerror = () => { fileKeysSet = new Set(); tryComplete(); };
      }

      if (filesReq) {
        filesReq.onsuccess = () => { fileRecords = filesReq.result || []; tryComplete(); };
        filesReq.onerror = () => { fileRecords = []; tryComplete(); };
      }

      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('getAllBooks transaction aborted'));
    });
  }

  // 獲取單本書籍（單事務並行讀取元數據與檔案，減少 50% 事務開銷）
  async getBook(id) {
    await this._ensureOpen();
    return new Promise((resolve, reject) => {
      const hasFileStore = this.db.objectStoreNames.contains('book_files');
      const transaction = hasFileStore
        ? this.db.transaction(['books', 'book_files'], 'readonly')
        : this.db.transaction(['books'], 'readonly');

      const metaReq = transaction.objectStore('books').get(id);
      const fileReq = hasFileStore ? transaction.objectStore('book_files').get(id) : null;

      let meta = null;
      let metaDone = false;
      let fileRecord = null;
      let fileDone = !hasFileStore;

      const tryComplete = () => {
        if (!metaDone || !fileDone) return;
        if (!meta) { resolve(null); return; }
        if (hasFileStore) {
          if (!fileRecord || !fileRecord.file) {
            console.warn(`[BookLibrary] Book "${meta.title}" (${id}) metadata exists, but file is missing in book_files.`);
            resolve(null);
            return null;
          }
          resolve({ ...meta, hasLocalFile: true, file: fileRecord.file });
        } else {
          if (!meta.file) { resolve(null); return; }
          resolve({ ...meta, hasLocalFile: true, file: meta.file });
        }
      };

      metaReq.onsuccess = () => { meta = metaReq.result || null; metaDone = true; tryComplete(); };
      metaReq.onerror = () => reject(metaReq.error);

      if (fileReq) {
        fileReq.onsuccess = () => { fileRecord = fileReq.result || null; fileDone = true; tryComplete(); };
        fileReq.onerror = () => reject(fileReq.error);
      }

      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('getBook transaction aborted'));
    });
  }

  // 獲取單本書籍純元數據（極速，不載入大文件）
  async getBookMetadata(id) {
    await this._ensureOpen();
    return new Promise((resolve, reject) => {
      const hasFileStore = this.db.objectStoreNames.contains('book_files');
      const transaction = hasFileStore
        ? this.db.transaction(['books', 'book_files'], 'readonly')
        : this.db.transaction(['books'], 'readonly');
      const store = transaction.objectStore('books');
      const request = store.get(id);
      const fileKeyReq = hasFileStore ? transaction.objectStore('book_files').getKey(id) : null;

      let meta = null;
      let metaDone = false;
      let fileDone = !hasFileStore;
      let hasFile = false;

      const tryComplete = () => {
        if (!metaDone || !fileDone) return;
        if (meta) {
          meta.hasLocalFile = hasFileStore ? hasFile : Boolean(meta.file);
        }
        resolve(meta);
      };

      request.onsuccess = () => { meta = request.result || null; metaDone = true; tryComplete(); };
      request.onerror = () => reject(request.error);

      if (fileKeyReq) {
        fileKeyReq.onsuccess = () => { hasFile = fileKeyReq.result !== undefined; fileDone = true; tryComplete(); };
        fileKeyReq.onerror = () => { hasFile = false; fileDone = true; tryComplete(); };
      }

      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('getBookMetadata transaction aborted'));
    });
  }

  // 獲取單本書籍原始二進制檔案
  async getBookFile(id) {
    await this._ensureOpen();
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['book_files'], 'readonly');
      const request = transaction.objectStore('book_files').get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('getBookFile aborted'));
    });
  }

  // 刪除書籍 (納入佇列排程，失敗時自動回滾 _deletedBookIds)
  async deleteBook(id) {
    if (!id) return false;
    await this._ensureOpen();
    this._deletedBookIds.add(String(id));

    if (!this._progressQueue) {
      this._progressQueue = Promise.resolve();
    }

    const task = async () => {
      return new Promise((resolve, reject) => {
        const hasIndexStore = this.db.objectStoreNames.contains('book_indexes');
        const storeNames = hasIndexStore ? ['books', 'book_files', 'book_indexes'] : ['books', 'book_files'];
        const transaction = this.db.transaction(storeNames, 'readwrite');
        transaction.objectStore('books').delete(id);
        transaction.objectStore('book_files').delete(id);
        if (hasIndexStore) {
          transaction.objectStore('book_indexes').delete(id);
        }

        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('Delete transaction aborted'));
      });
    };

    this._progressQueue = this._progressQueue.then(task, task);
    const pending = this._progressQueue;
    this._progressQueue = pending.catch(() => {});
    try {
      return await pending;
    } catch (err) {
      this._deletedBookIds.delete(String(id));
      throw err;
    }
  }

  // 清理無效的孤立檔案二進制數據（並行啟動同事務查詢避免自動提交，出錯時嚴格中止絕不誤刪）
  async cleanOrphanedBooks() {
    await this._ensureOpen();
    try {
      const { allBookKeys, allFileKeys } = await new Promise((resolve, reject) => {
        const transaction = this.db.transaction(['books', 'book_files'], 'readonly');
        const bookReq = transaction.objectStore('books').getAllKeys();
        const fileReq = transaction.objectStore('book_files').getAllKeys();

        let bookKeys = null;
        let fileKeys = null;

        const done = () => {
          if (bookKeys && fileKeys) resolve({ allBookKeys: bookKeys, allFileKeys: fileKeys });
        };

        bookReq.onsuccess = () => { bookKeys = new Set((bookReq.result || []).map(String)); done(); };
        bookReq.onerror = () => reject(bookReq.error || new Error('Failed to read book keys'));
        fileReq.onsuccess = () => { fileKeys = fileReq.result || []; done(); };
        fileReq.onerror = () => reject(fileReq.error || new Error('Failed to read file keys'));
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('Orphan scan aborted'));
      });

      const orphanedFileIds = allFileKeys.filter(k => !allBookKeys.has(String(k)));
      if (orphanedFileIds.length > 0) {
        console.log(`[BookLibrary] Cleaning ${orphanedFileIds.length} orphaned files from book_files...`, orphanedFileIds);
        await this._enqueue(() => new Promise((resolve, reject) => {
          const delTx = this.db.transaction(['book_files'], 'readwrite');
          const delStore = delTx.objectStore('book_files');
          for (const fId of orphanedFileIds) {
            delStore.delete(fId);
          }
          delTx.oncomplete = () => resolve();
          delTx.onerror = () => reject(delTx.error);
          delTx.onabort = () => reject(delTx.error || new Error('Orphan delete aborted'));
        }));
      }

      // 同步清理已刪除書籍殘留的二進位檢索與量化向量快取
      if (this.db.objectStoreNames.contains('book_indexes')) {
        const allIndexKeys = await new Promise((resolve, reject) => {
          const tx = this.db.transaction(['book_indexes'], 'readonly');
          const req = tx.objectStore('book_indexes').getAllKeys();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
        });
        const orphanedIndexIds = allIndexKeys.filter(k => !allBookKeys.has(String(k)));
        if (orphanedIndexIds.length > 0) {
          await this._enqueue(() => new Promise((resolve, reject) => {
            const delTx = this.db.transaction(['book_indexes'], 'readwrite');
            const delStore = delTx.objectStore('book_indexes');
            for (const idxId of orphanedIndexIds) delStore.delete(idxId);
            delTx.oncomplete = () => resolve();
            delTx.onerror = () => reject(delTx.error);
            delTx.onabort = () => reject(delTx.error || new Error('Orphan index delete aborted'));
          }));
        }
      }
      return orphanedFileIds;
    } catch (e) {
      console.warn('[BookLibrary] Error cleaning orphaned files:', e);
      return [];
    }
  }

  // 核心單事務安全元數據變更器（按需更新 lastReadAt、等待事務真正 commit、透傳磁碟寫入異常）
  async _mutateBook(id, mutatorFn, options = {}) {
    if (!id || this._deletedBookIds.has(String(id))) {
      return null;
    }
    const touchLastRead = options.touchLastRead === true;

    return this._enqueue(async () => {
      if (this._deletedBookIds.has(String(id))) return null;
      await this._ensureOpen();

      return new Promise((resolve, reject) => {
        const transaction = this.db.transaction(['books'], 'readwrite');
        const store = transaction.objectStore('books');
        let returnValue = null;
        let mutated = false;

        const checkReq = store.get(id);
        checkReq.onsuccess = () => {
          if (!checkReq.result || this._deletedBookIds.has(String(id))) {
            returnValue = null;
            return;
          }
          const freshBook = checkReq.result;

          try {
            const res = mutatorFn(freshBook);
            if (touchLastRead) {
              freshBook.lastReadAt = Date.now();
            }
            returnValue = res !== undefined ? res : freshBook;
            mutated = true;
            store.put(this._cleanBookForStorage(freshBook));
          } catch (fnErr) {
            try { transaction.abort(); } catch (_) {}
            reject(fnErr);
          }
        };
        checkReq.onerror = () => reject(checkReq.error);

        transaction.oncomplete = () => resolve(mutated ? returnValue : null);
        transaction.onerror = () => reject(transaction.error || new Error('IndexedDB write failed'));
        transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
      });
    });
  }

  // 統一更新單書狀態（同步維護結構化 readingState 與兼容扁平 progress）
  async updateReadingState(id, stateEntry) {
    return this._mutateBook(id, (book) => {
      const curState = normalizeBookReadingState(book);
      const now = Date.now();
      const nextPos = stateEntry && stateEntry.position ? stateEntry.position : {};
      const nextPrefs = stateEntry && stateEntry.prefs ? stateEntry.prefs : {};
      const hasPos = Object.keys(nextPos).length > 0;
      const hasPrefs = Object.keys(nextPrefs).length > 0;

      if (hasPos) {
        curState.position = { ...curState.position, ...nextPos };
        curState.positionUpdatedAt = Math.max(curState.positionUpdatedAt, Number(stateEntry.positionUpdatedAt) || now);
      }
      if (hasPrefs) {
        curState.prefs = { ...curState.prefs, ...nextPrefs };
        curState.prefsUpdatedAt = Math.max(curState.prefsUpdatedAt, Number(stateEntry.prefsUpdatedAt) || now);
      }

      book.readingState = curState;
      book.progress = flattenReadingStateToProgress(curState);
      return book.progress;
    }, { touchLastRead: true });
  }

  // 更新閱讀進度（自動拆分為 position / prefs 並同步寫入 readingState 與 progress）
  async updateProgress(id, progressUpdate) {
    const now = Date.now();
    const { position, prefs } = splitProgressPatch(progressUpdate);
    return this.updateReadingState(id, {
      position,
      positionUpdatedAt: Object.keys(position).length > 0 ? now : 0,
      prefs,
      prefsUpdatedAt: Object.keys(prefs).length > 0 ? now : 0
    });
  }

  // 更新書籍封面（不修改 lastReadAt，防止打亂書架排序與破壞同步仲裁）
  async updateBookCover(id, cover) {
    return this._mutateBook(id, (book) => {
      book.cover = cover;
      return book;
    }, { touchLastRead: false });
  }

  // 更新書籍資料夾（不修改 lastReadAt）
  async updateBookFolder(id, folder) {
    return this._mutateBook(id, (book) => {
      book.folder = folder;
      return book;
    }, { touchLastRead: false });
  }

  // 保存或更新高亮筆記
  async saveNote(id, note) {
    return this._mutateBook(id, (book) => {
      if (!book.notes) book.notes = [];
      const existingIndex = note.noteId ? book.notes.findIndex(n => n.noteId === note.noteId) : -1;
      if (existingIndex > -1) {
        book.notes[existingIndex] = { ...book.notes[existingIndex], ...note, updatedAt: Date.now() };
      } else {
        book.notes.push({
          noteId: note.noteId || generateUniqueId('note'),
          createdAt: Date.now(),
          ...note
        });
      }
      return book.notes;
    }, { touchLastRead: false });
  }

  // 刪除高亮筆記
  async deleteNote(id, noteId) {
    return this._mutateBook(id, (book) => {
      if (book.notes) {
        book.notes = book.notes.filter(n => n.noteId !== noteId);
      }
      return book.notes || [];
    }, { touchLastRead: false });
  }

  // 保存書籤（修復 pdfPage 默認值去重不匹配與同毫秒 ID 衝突）
  async saveBookmark(id, bookmark) {
    return this._mutateBook(id, (book) => {
      if (!book.bookmarks) book.bookmarks = [];
      const targetChapter = bookmark.chapterIndex || 0;
      const targetElement = bookmark.elementIndex || 0;
      const targetPage = bookmark.currentPageIndex || 0;
      const targetPdf = bookmark.pdfPage || 1;
      const existingIndex = book.bookmarks.findIndex(b =>
        (b.chapterIndex || 0) === targetChapter &&
        (b.elementIndex || 0) === targetElement &&
        (b.currentPageIndex || 0) === targetPage &&
        (b.pdfPage || 1) === targetPdf
      );
      if (existingIndex === -1) {
        book.bookmarks.push({
          bookmarkId: generateUniqueId('bookmark'),
          createdAt: Date.now(),
          title: bookmark.title || 'Bookmark',
          chapterIndex: targetChapter,
          elementIndex: targetElement,
          currentPageIndex: targetPage,
          pdfPage: targetPdf
        });
      }
      return book.bookmarks;
    }, { touchLastRead: false });
  }

  // 刪除書籤
  async deleteBookmark(id, bookmarkId) {
    return this._mutateBook(id, (book) => {
      if (book.bookmarks) {
        book.bookmarks = book.bookmarks.filter(b => b.bookmarkId !== bookmarkId);
      }
      return book.bookmarks || [];
    }, { touchLastRead: false });
  }

  // 累加閱讀統計資訊
  async addReadingDuration(id, seconds) {
    if (!seconds || seconds <= 0) return null;
    return this._mutateBook(id, (book) => {
      if (!book.stats || typeof book.stats !== 'object') {
        book.stats = { totalTime: 0, readingDays: {}, hourlyDist: {} };
      }
      if (!book.stats.readingDays || typeof book.stats.readingDays !== 'object') {
        book.stats.readingDays = {};
      }
      if (!book.stats.hourlyDist || typeof book.stats.hourlyDist !== 'object') {
        book.stats.hourlyDist = {};
      }

      const now = new Date();
      const dateStr = now.getFullYear() + '-' +
                      String(now.getMonth() + 1).padStart(2, '0') + '-' +
                      String(now.getDate()).padStart(2, '0');
      const hour = now.getHours();

      book.stats.totalTime = (Number(book.stats.totalTime) || 0) + seconds;
      book.stats.readingDays[dateStr] = (Number(book.stats.readingDays[dateStr]) || 0) + seconds;
      book.stats.hourlyDist[hour] = (Number(book.stats.hourlyDist[hour]) || 0) + seconds;

      return book;
    }, { touchLastRead: true });
  }

  // 清理單本書籍的閱讀統計
  async clearBookStats(id) {
    return this._mutateBook(id, (book) => {
      book.stats = { totalTime: 0, readingDays: {}, hourlyDist: {} };
      return book;
    }, { touchLastRead: false });
  }

  // 清理所有書籍的閱讀統計（單個 readwrite 游標事務完成，比 2N 次事務快 50x–100x）
  async clearAllStats() {
    await this._ensureOpen();
    return this._enqueue(() => new Promise((resolve, reject) => {
      const transaction = this.db.transaction(['books'], 'readwrite');
      const store = transaction.objectStore('books');
      const cursorReq = store.openCursor();

      cursorReq.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) return;
        const book = cursor.value;
        book.stats = { totalTime: 0, readingDays: {}, hourlyDist: {} };
        cursor.update(this._cleanBookForStorage(book));
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);

      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('clearAllStats aborted'));
    }));
  }

  async saveAIChat(id, chat) {
    return this._mutateBook(id, (book) => {
      if (!book.aiChats) book.aiChats = [];
      const entry = {
        chatId: chat.chatId || generateUniqueId('chat'),
        createdAt: Date.now(),
        query: chat.query,
        reply: chat.reply
      };
      if (chat.scopeKey) entry.scopeKey = chat.scopeKey;
      if (Array.isArray(chat.citations) && chat.citations.length > 0) entry.citations = chat.citations;
      book.aiChats.push(entry);
      return book.aiChats;
    }, { touchLastRead: false });
  }

  async deleteAIChat(id, chatId) {
    return this._mutateBook(id, (book) => {
      if (book.aiChats) {
        book.aiChats = book.aiChats.filter(c => c.chatId !== chatId);
      }
      return book.aiChats || [];
    }, { touchLastRead: false });
  }

  async clearAllAIChats(id) {
    return this._mutateBook(id, (book) => {
      book.aiChats = [];
      return book.aiChats;
    }, { touchLastRead: false });
  }

  async saveBookSummary(id, summary) {
    return this._mutateBook(id, (book) => {
      book.bookSummary = summary;
      return book.bookSummary;
    }, { touchLastRead: false });
  }

  async saveChapterSummary(id, index, summary) {
    return this._mutateBook(id, (book) => {
      if (!book.chapterSummaries) book.chapterSummaries = {};
      book.chapterSummaries[index] = summary;
      return book.chapterSummaries;
    }, { touchLastRead: false });
  }

  // ==================== 獨立二進位檢索與量化向量索引快取 (book_indexes) ====================
  // 徹底與 books 元數據分離，絕不污染書架載入速度與 WebDAV 輕量同步流量

  async getBookIndex(id) {
    if (!id) return null;
    await this._ensureOpen();
    if (!this.db || !this.db.objectStoreNames.contains('book_indexes')) return null;
    return new Promise((resolve) => {
      try {
        const tx = this.db.transaction(['book_indexes'], 'readonly');
        const req = tx.objectStore('book_indexes').get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
        tx.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async saveBookIndex(id, indexRecord) {
    if (!id || !indexRecord || this._deletedBookIds.has(String(id))) return false;
    await this._ensureOpen();
    if (!this.db || !this.db.objectStoreNames.contains('book_indexes')) return false;
    return new Promise((resolve) => {
      try {
        const tx = this.db.transaction(['book_indexes'], 'readwrite');
        tx.objectStore('book_indexes').put({ ...indexRecord, id });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (_) {
        resolve(false);
      }
    });
  }

  async deleteBookIndex(id) {
    if (!id) return false;
    await this._ensureOpen();
    if (!this.db || !this.db.objectStoreNames.contains('book_indexes')) return false;
    return new Promise((resolve) => {
      try {
        const tx = this.db.transaction(['book_indexes'], 'readwrite');
        tx.objectStore('book_indexes').delete(id);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (_) {
        resolve(false);
      }
    });
  }
}
