// scratch/test_state_ssot.js
// 单一数据源 (Single Source of Truth) 状态层完整自动化测试：
// 1. GlobalPrefsStore Schema 读写、校验、旧版迁移与零白名单同步合并
// 2. BookStateManager 累积合并（连续字号/行距/翻页不互相覆盖）+ WAL 落盘即清（彻底消灭两本账）
// 3. 崩溃恢复（未落盘 WAL 自动回放合并）与旧 WAL 不覆盖新同步数据
// 4. position 与 prefs 独立时间戳双向合并（0% 改字号/语音 + 另一端 65% 进度 => 双端零丢失）

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const stateCode = fs.readFileSync(path.join(__dirname, '../reader/state.js'), 'utf8')
  .replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1');

function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
    _map: map
  };
}

function loadStateModule(localStorageMock) {
  const scope = {
    console,
    setTimeout,
    clearTimeout,
    localStorage: localStorageMock
  };
  const fn = new Function(
    'scope',
    `with (scope) {
      ${stateCode}
      return {
        BOOK_PREF_KEYS,
        BOOK_POSITION_KEYS,
        GLOBAL_PREFS_SCHEMA,
        GLOBAL_PREF_KEYS,
        GlobalPrefsStore,
        BookStateManager,
        splitProgressPatch,
        normalizeBookReadingState,
        flattenReadingStateToProgress,
        mergeBookReadingStates,
        computeBookPrefsSignature,
        computeBookPositionSignature
      };
    }`
  );
  return fn(scope);
}

async function runTests() {
  console.log('=== Single Source of Truth (reader/state.js) Test Suite ===\n');

  // ---------------------------------------------------------------
  // 1. GlobalPrefsStore: 统一 Schema、旧版迁移与零白名单同步合并
  // ---------------------------------------------------------------
  console.log('1. Testing GlobalPrefsStore unified schema, legacy migration & zero-whitelist sync...');
  {
    const lsA = createStorageMock();
    // 模拟旧版散落 localStorage 数据
    lsA.setItem('theme', JSON.stringify('sepia'));
    lsA.setItem('fontSize', JSON.stringify(22));
    lsA.setItem('lineHeight', JSON.stringify(1.8));
    lsA.setItem('ttsRate', JSON.stringify(1.3));
    lsA.setItem('ttsProvider', JSON.stringify('edge'));
    lsA.setItem('ttsVoicePrefs', JSON.stringify({ zh: 'zh-CN-YunjianNeural' }));
    lsA.setItem('edgereader_custom_folders', JSON.stringify(['科幻', '历史']));
    lsA.setItem('edgereader_deleted_folders', JSON.stringify(['已删目录']));
    lsA.setItem('edgereader_settings_updated_at', '5000');

    const modA = loadStateModule(lsA);
    const prefsA = new modA.GlobalPrefsStore();
    prefsA.loadSync();

    assert.strictEqual(prefsA.get('theme'), 'sepia');
    assert.strictEqual(prefsA.get('fontSize'), 22);
    assert.strictEqual(prefsA.get('lineHeight'), 1.8);
    assert.strictEqual(prefsA.get('ttsRate'), 1.3);
    assert.strictEqual(prefsA.get('ttsVoicePrefs').zh, 'zh-CN-YunjianNeural');
    assert.deepStrictEqual(prefsA.get('customFolders'), ['科幻', '历史']);
    assert.deepStrictEqual(prefsA.get('deletedFolders'), ['已删目录']);

    // 更新任意新偏好（例如 paperTexture, pagesDisplayed, ttsHighlightStyle, ttsOnlyEdge）
    prefsA.setMany({
      paperTexture: 'texture-warm',
      pagesDisplayed: '2',
      ttsHighlightStyle: 'highlight-style-underline',
      ttsOnlyEdge: true
    });
    const exported = prefsA.exportForSync();
    assert.strictEqual(exported.schemaVersion, 2);
    assert.strictEqual(exported.values.paperTexture, 'texture-warm');
    assert.strictEqual(exported.values.ttsOnlyEdge, true);

    // 同步到设备 B（旧时间戳 + 额外本地删除了一个文件夹）
    const lsB = createStorageMock();
    lsB.setItem('edgereader_deleted_folders', JSON.stringify(['历史']));
    lsB.setItem('edgereader_settings_updated_at', '1000');
    const modB = loadStateModule(lsB);
    const prefsB = new modB.GlobalPrefsStore();
    const mergeRes = prefsB.mergeFromSync(exported);

    assert.strictEqual(mergeRes.changedLocal, true);
    assert.strictEqual(mergeRes.needsRemotePush, true, '本地合并了新的文件夹删除墓碑应触发回推');
    assert.strictEqual(prefsB.get('theme'), 'sepia');
    assert.strictEqual(prefsB.get('fontSize'), 22);
    assert.strictEqual(prefsB.get('lineHeight'), 1.8);
    assert.strictEqual(prefsB.get('ttsRate'), 1.3);
    assert.strictEqual(prefsB.get('ttsVoicePrefs').zh, 'zh-CN-YunjianNeural');
    assert.strictEqual(prefsB.get('paperTexture'), 'texture-warm', '所有 Schema 字段必须零白名单自动同步');
    assert.strictEqual(prefsB.get('pagesDisplayed'), '2');
    assert.strictEqual(prefsB.get('ttsHighlightStyle'), 'highlight-style-underline');
    assert.strictEqual(prefsB.get('ttsOnlyEdge'), true);
    assert.deepStrictEqual(prefsB.get('customFolders'), ['科幻'], '被墓碑标记的「历史」必须被过滤');
    assert.ok(prefsB.get('deletedFolders').includes('历史') && prefsB.get('deletedFolders').includes('已删目录'));
    console.log('✅ GlobalPrefsStore schema, migration, tombstone union & zero-whitelist sync passed!');
  }

  // ---------------------------------------------------------------
  // 2. BookStateManager: 连续修改字号/行距/语音/翻页永不互相覆盖 + 落盘即清 WAL
  // ---------------------------------------------------------------
  console.log('\n2. Testing BookStateManager cumulative merge & WAL commit-and-clear (no dual books)...');
  {
    const ls = createStorageMock();
    const mod = loadStateModule(ls);
    const dbStore = new Map();
    const flushedIds = [];

    const mockLib = {
      async updateReadingState(id, entry) {
        const book = dbStore.get(id) || { id, lastReadAt: 0 };
        const cur = mod.normalizeBookReadingState(book);
        if (entry.position && Object.keys(entry.position).length > 0) {
          cur.position = { ...cur.position, ...entry.position };
          cur.positionUpdatedAt = Math.max(cur.positionUpdatedAt, entry.positionUpdatedAt || Date.now());
        }
        if (entry.prefs && Object.keys(entry.prefs).length > 0) {
          cur.prefs = { ...cur.prefs, ...entry.prefs };
          cur.prefsUpdatedAt = Math.max(cur.prefsUpdatedAt, entry.prefsUpdatedAt || Date.now());
        }
        book.readingState = cur;
        book.progress = mod.flattenReadingStateToProgress(cur);
        book.lastReadAt = Math.max(book.lastReadAt || 0, cur.positionUpdatedAt, cur.prefsUpdatedAt);
        dbStore.set(id, book);
      }
    };

    const mgr = new mod.BookStateManager(mockLib, {
      debounceMs: 5000,
      idbFlushDelayMs: 5000,
      onFlushedBook: (id) => flushedIds.push(id)
    });

    const book = { id: 'b1', title: 'Test Book', lastReadAt: 100, progress: { percent: 10 } };
    dbStore.set('b1', { ...book });

    // 模拟真实分页场景：连续调字号 -> 立即触发分页重定位 -> 调行距 -> 选 TTS 语音 -> 调倍速 -> 滚动闭包
    mgr.update(book, { fontSize: 24 });
    mgr.update(book, { chapterIndex: 3, elementIndex: 12, currentPageIndex: 4, percent: 25 });
    mgr.update(book, { lineHeight: 2.0 });
    mgr.update(book, { ttsVoice: 'zh-CN-YunjianNeural' });
    mgr.update(book, { ttsRate: 1.5 });
    mgr.update(book, () => ({ scrollTop: 880 }));

    // 内存中应立即可见所有已修改的字号/行距/语音/倍速
    assert.strictEqual(book.progress.fontSize, 24);
    assert.strictEqual(book.progress.lineHeight, 2.0);
    assert.strictEqual(book.progress.ttsVoice, 'zh-CN-YunjianNeural');
    assert.strictEqual(book.progress.ttsRate, 1.5);

    // 模拟立刻关书/点击同步 -> flush() 一次性全部落盘 IndexedDB，且绝不丢任何键
    await mgr.flush('b1');

    const persisted = dbStore.get('b1');
    assert.strictEqual(persisted.readingState.prefs.fontSize, 24, 'fontSize 必须完整落盘');
    assert.strictEqual(persisted.readingState.prefs.lineHeight, 2.0, 'lineHeight 必须完整落盘');
    assert.strictEqual(persisted.readingState.prefs.ttsVoice, 'zh-CN-YunjianNeural', 'ttsVoice 必须完整落盘');
    assert.strictEqual(persisted.readingState.prefs.ttsRate, 1.5, 'ttsRate 必须完整落盘');
    assert.strictEqual(persisted.readingState.position.percent, 25, '阅读位置 percent 必须完整落盘');
    assert.strictEqual(persisted.readingState.position.scrollTop, 880, '闭包 positionFn 返回值必须合并落盘');
    assert.strictEqual(flushedIds.length, 1);

    // 关键验证：IndexedDB 落盘成功后，临时 WAL 必须立即清空，彻底消灭 localStorage/IndexedDB 两本账！
    assert.strictEqual(ls.getItem('edgereader_pending_state_b1'), null, '落盘成功后 WAL 应立即删除');
    assert.strictEqual(ls.getItem('edgereader_progress_b1'), null, '旧版 progress 键也应清理');
    console.log('✅ Cumulative merge & commit-and-clear WAL passed!');
  }

  // ---------------------------------------------------------------
  // 3. 崩溃恢复：未落盘的 WAL 在下次开书时自动恢复，但旧 WAL 绝不覆盖新云端同步数据
  // ---------------------------------------------------------------
  console.log('\n3. Testing crash recovery WAL & stale-WAL protection...');
  {
    const ls = createStorageMock();
    const mod = loadStateModule(ls);
    const mgr = new mod.BookStateManager(null, { debounceMs: 5000, idbFlushDelayMs: 5000 });

    // 场景 A：iOS 在防抖窗口内崩溃（WAL 时间戳 2000 > IndexedDB 时间戳 1000）
    ls.setItem('edgereader_pending_state_b2', JSON.stringify({
      position: { percent: 42, chapterIndex: 5 },
      positionUpdatedAt: 2000,
      prefs: { fontSize: 25, ttsRate: 1.6 },
      prefsUpdatedAt: 2000
    }));
    const bookCrash = {
      id: 'b2',
      lastReadAt: 1000,
      readingState: {
        position: { percent: 30, chapterIndex: 3 },
        positionUpdatedAt: 1000,
        prefs: { fontSize: 19, ttsRate: 1.0 },
        prefsUpdatedAt: 1000
      }
    };
    mgr.hydrateBook(bookCrash, { autoFlushRecovered: false });
    assert.strictEqual(bookCrash.progress.percent, 42, '崩溃未落盘的新进度必须自动恢复');
    assert.strictEqual(bookCrash.progress.fontSize, 25, '崩溃未落盘的新字号必须自动恢复');
    assert.strictEqual(bookCrash.progress.ttsRate, 1.6, '崩溃未落盘的新倍速必须自动恢复');

    // 场景 B：WebDAV 同步了更新数据到 IndexedDB (ts=5000)，存在旧的 legacy localStorage (ts=1500)
    ls.setItem('edgereader_progress_b3', JSON.stringify({
      fontSize: 16,
      lineHeight: 1.3,
      ttsVoice: 'old-voice',
      lastUpdated: 1500
    }));
    const bookSynced = {
      id: 'b3',
      lastReadAt: 5000,
      readingState: {
        position: { percent: 60 },
        positionUpdatedAt: 5000,
        prefs: { fontSize: 23, lineHeight: 1.9, ttsVoice: 'zh-CN-YunxiNeural' },
        prefsUpdatedAt: 5000
      }
    };
    mgr.hydrateBook(bookSynced, { autoFlushRecovered: false });
    assert.strictEqual(bookSynced.progress.fontSize, 23, '旧 localStorage 绝不能覆盖刚同步的新字号');
    assert.strictEqual(bookSynced.progress.lineHeight, 1.9, '旧 localStorage 绝不能覆盖刚同步的新行距');
    assert.strictEqual(bookSynced.progress.ttsVoice, 'zh-CN-YunxiNeural', '旧 localStorage 绝不能覆盖刚同步的新语音');
    assert.strictEqual(ls.getItem('edgereader_progress_b3'), null, '过期旧缓存应被自动清除');
    console.log('✅ Crash recovery WAL & stale-WAL protection passed!');
  }

  // ---------------------------------------------------------------
  // 4. position 与 prefs 独立时间戳双向合并（跨设备并发修改零丢失）
  // ---------------------------------------------------------------
  console.log('\n4. Testing independent position vs prefs conflict-free merge...');
  {
    const mod = loadStateModule(createStorageMock());

    // 设备 B 已经读到 65%（positionUpdatedAt=3000），字号/语音是旧的（prefsUpdatedAt=1000）
    const deviceB = {
      id: 'b4',
      lastReadAt: 3000,
      readingState: {
        position: { percent: 65, chapterIndex: 8, currentPageIndex: 12 },
        positionUpdatedAt: 3000,
        prefs: { fontSize: 18, lineHeight: 1.4, ttsVoice: 'zh-CN-XiaoxiaoNeural', ttsRate: 1.0 },
        prefsUpdatedAt: 1000
      }
    };

    // 设备 A 在 0% 位置（positionUpdatedAt=500）调整了最新字号/行距/语音/倍速（prefsUpdatedAt=4000）
    const deviceA = {
      id: 'b4',
      lastReadAt: 4000,
      readingState: {
        position: { percent: 0, chapterIndex: 0, currentPageIndex: 0 },
        positionUpdatedAt: 500,
        prefs: { fontSize: 24, lineHeight: 2.0, ttsVoice: 'zh-CN-YunjianNeural', ttsRate: 1.5 },
        prefsUpdatedAt: 4000
      }
    };

    const merged = mod.mergeBookReadingStates(deviceB, deviceA);
    // 位置保留设备 B 的 65%（绝不被设备 A 的 0% 归零）
    assert.strictEqual(merged.readingState.position.percent, 65, '阅读位置必须保留 65%，绝不被 0% 覆盖');
    assert.strictEqual(merged.readingState.position.chapterIndex, 8);
    // 排版与语音采用设备 A 的最新配置（prefsUpdatedAt=4000 > 1000）
    assert.strictEqual(merged.readingState.prefs.fontSize, 24, '最新字号 24 必须胜出');
    assert.strictEqual(merged.readingState.prefs.lineHeight, 2.0, '最新行距 2.0 必须胜出');
    assert.strictEqual(merged.readingState.prefs.ttsVoice, 'zh-CN-YunjianNeural', '最新语音必须胜出');
    assert.strictEqual(merged.readingState.prefs.ttsRate, 1.5, '最新倍速 1.5 必须胜出');
    // 扁平 progress 视图保持完全同步
    assert.strictEqual(merged.progress.percent, 65);
    assert.strictEqual(merged.progress.fontSize, 24);
    assert.strictEqual(merged.progress.ttsVoice, 'zh-CN-YunjianNeural');
    console.log('✅ Independent position vs prefs conflict-free merge passed!');
  }

  // ---------------------------------------------------------------
  // 5. 静态回归防护：setTheme 绝不能在懒加载 MindElixir 未加载时抛 ReferenceError 阻断开书
  // ---------------------------------------------------------------
  console.log('\n5. Testing lazy-loaded MindElixir guard in setTheme()...');
  {
    const readerSrc = fs.readFileSync(path.join(__dirname, '../reader/reader.js'), 'utf8');
    const setThemeIdx = readerSrc.indexOf('function setTheme(');
    const setThemeBody = readerSrc.slice(setThemeIdx, setThemeIdx + 900);
    assert.ok(
      setThemeBody.includes("typeof MindElixir !== 'undefined'"),
      'setTheme 必须检查 typeof MindElixir !== undefined，防止懒加载未就绪时开书白屏'
    );
    console.log('✅ Lazy-loaded MindElixir guard in setTheme() verified!');
  }

  console.log('\n🎉 ALL SINGLE SOURCE OF TRUTH (SSOT) STATE TESTS PASSED 100%!');
}

runTests().catch((err) => {
  console.error('\n❌ SSOT Test failed:', err);
  process.exit(1);
});
