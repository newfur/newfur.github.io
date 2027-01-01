// scratch/test_search_vector_mindmap_layout.js
// 全面回歸測試：壓縮倒排索引 BM25+、32x BQ + SQ4/SQ8 向量量化壓縮、IndexedDB 二進位熱加載、
// 混合 RAG、零 Token 蒸餾與秒級思維導圖、MindElixir 優先渲染、分頁側邊欄重排與無縫跨章翻頁

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = path.join(__dirname, '..');

function loadEngines() {
  const veSrc = fs.readFileSync(path.join(rootDir, 'reader/vector-engine.js'), 'utf8')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"].+?['"];?/gm, '')
    .replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1');
  const seSrc = fs.readFileSync(path.join(rootDir, 'reader/search-engine.js'), 'utf8')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"].+?['"];?/gm, '')
    .replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1')
    .replace(/^export\s*\{[\s\S]*?\};?/gm, '');

  const fn = new Function('scope', `
    with (scope) {
      ${veSrc}
      ${seSrc}
      return {
        stripHtmlFast,
        tokenizeText,
        semanticChunkText,
        CompressedInvertedIndex,
        QuantizedVectorStore,
        fuseHybridRRFAndMMR,
        extractEntityGraphFast,
        distillTextExtractive,
        buildExtractiveBookSkeleton,
        generateInstantLocalMindmap,
        packBookIndexSnapshot,
        unpackBookIndexSnapshot,
        BookSearchEngine,
        parseMindmapTree,
        exportMindmapToMarkdown,
        renderStreamingMindmapPreview,
        splitMarkdownTopBlocks,
        StreamingMarkdownRenderer
      };
    }
  `);

  return fn({
    console,
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    CompressionStream: typeof CompressionStream !== 'undefined' ? CompressionStream : undefined,
    DecompressionStream: typeof DecompressionStream !== 'undefined' ? DecompressionStream : undefined,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int32Array,
    Float32Array,
    DataView,
    ArrayBuffer,
    Intl,
    performance,
    localStorage: { _m: new Map(), getItem(k) { return this._m.get(k) || null; }, setItem(k, v) { this._m.set(k, String(v)); } }
  });
}

(async () => {
  console.log('=== Running Search, Vector Quantization, RAG, Mindmap & Layout Regression Suite ===');
  const E = loadEngines();

  // 1. stripHtmlFast
  console.log('1. Testing stripHtmlFast zero-DOM HTML extraction...');
  const dirtyHtml = `
    <html><head><title>Ignored Title</title><style>.a{color:red}</style></head>
    <body>
      <script>alert("xss")</script>
      <svg><text>SVG Noise</text></svg>
      <h1>第一章 &ldquo;沙漠奇遇&rdquo;</h1>
      <p>六年前，在撒哈拉沙漠上&mdash;&mdash;我的飞机坏了&#x3002;</p>
      <p>我比大海中遇难漂浮在木筏上的人还要孤单&amp;无助。</p>
    </body></html>
  `;
  const plain = E.stripHtmlFast(dirtyHtml);
  assert(!plain.includes('alert'), 'must strip script');
  assert(!plain.includes('color:red'), 'must strip style');
  assert(!plain.includes('SVG Noise'), 'must strip svg');
  assert(!plain.includes('Ignored Title'), 'must strip head/title');
  assert(plain.includes('第一章 “沙漠奇遇”'), 'must decode named entities');
  assert(plain.includes('——我的飞机坏了。'), 'must decode hex numeric entities');
  assert(plain.includes('孤单&无助'), 'must decode &amp;');
  assert(plain.includes('\n'), 'must preserve paragraph newlines');
  console.log('✅ stripHtmlFast passed!');

  // 2. CompressedInvertedIndex & BM25+
  console.log('2. Testing Delta-Varint CompressedInvertedIndex & BM25+...');
  const docs = [
    { title: '前言', text: '献给童年时代的莱翁维尔特，所有的成年人最初都是孩子。' },
    { title: '第一章 沙漠中的奇遇', text: '六年前，在撒哈拉沙漠上，我的飞机发动机坏了，饮用水只够八天，我比木筏上的人还要孤单。' },
    { title: '第二章 狐狸的秘密', text: '小王子遇见了一只狐狸。狐狸说驯服的意思就是建立联系，彼此需要，成为世界上的唯一。' },
    { title: '第三章 真正重要的东西', text: '只有用心才能看得清，真正重要的东西用肉眼是看不见的。正是因为你为玫瑰花费了时间，才使得玫瑰变得如此重要。' }
  ];
  const inv = new E.CompressedInvertedIndex();
  inv.build(docs);
  const bm25Hits = inv.searchBM25('小王子 驯服 狐狸', 3);
  assert(bm25Hits.length >= 1 && bm25Hits[0].docId === 2, 'BM25+ must rank Chapter 2 #1 for 小王子 驯服 狐狸');
  const bm25Hits2 = inv.searchBM25('玫瑰 花费时间', 3);
  assert(bm25Hits2.length >= 1 && bm25Hits2[0].docId === 3, 'BM25+ must rank Chapter 3 #1 for 玫瑰 花费时间');
  const invStats = inv.getStats();
  assert(invStats.postingsBytes > 0 && invStats.uniqueTerms > 20, 'inverted index must build compressed postings');
  console.log(`✅ CompressedInvertedIndex passed (${invStats.uniqueTerms} terms, ${invStats.postingsBytes} bytes)!`);

  // 3. QuantizedVectorStore: 32x BQ + SQ4 (8x) + SQ8 (4x) + Recall Verification
  console.log('3. Testing QuantizedVectorStore (32x BQ + SQ4/SQ8 + Matryoshka MRL + Recall@5)...');
  const N_VEC = 1200;
  const DIM = 256;
  // 生成有結構聚類的歸一化隨機向量，驗證兩階段量化重排的真實 Recall@5
  let seed = 42;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 0xFFFFFFFF) * 2 - 1; };
  const rawVecs = [];
  for (let i = 0; i < N_VEC; i++) {
    const v = new Float32Array(DIM);
    for (let d = 0; d < DIM; d++) v[d] = rand();
    rawVecs.push(E.QuantizedVectorStore.normalizeAndTruncate(v, DIM));
  }
  // 構造查詢向量與 5 個強相關鄰居
  const queryVec = E.QuantizedVectorStore.normalizeAndTruncate(Float32Array.from({ length: DIM }, () => rand()), DIM);
  const plantedIds = [17, 233, 512, 888, 1024];
  for (let p = 0; p < plantedIds.length; p++) {
    const v = new Float32Array(DIM);
    for (let d = 0; d < DIM; d++) v[d] = queryVec[d] * 0.85 + rand() * 0.15;
    rawVecs[plantedIds[p]] = E.QuantizedVectorStore.normalizeAndTruncate(v, DIM);
  }

  for (const mode of ['sq4', 'sq8']) {
    const store = new E.QuantizedVectorStore({ dim: DIM, quantMode: mode });
    store.buildFromFloatVectors(rawVecs, { quantMode: mode });
    const stats = store.getCompressionStats();
    assert.strictEqual(stats.bqCompressionRatio, 32.0, 'BQ must achieve exact 32.0x compression over Float32');
    if (mode === 'sq4') assert(stats.totalCompressionRatio >= 5.5, `SQ4+BQ combined ratio should be >=5.5x, got ${stats.totalCompressionRatio}x`);
    if (mode === 'sq8') assert(stats.totalCompressionRatio >= 3.2, `SQ8+BQ combined ratio should be >=3.2x, got ${stats.totalCompressionRatio}x`);

    const hits = store.search(queryVec, 5, { oversample: 8 });
    const hitSet = new Set(hits.map(h => h.docId));
    const recalled = plantedIds.filter(id => hitSet.has(id)).length;
    assert.strictEqual(recalled, 5, `${mode.toUpperCase()} two-stage search must recall all 5/5 planted nearest neighbors, got ${recalled}`);
  }
  // MRL truncation test (1536d -> 256d)
  const highDim = new Float32Array(1536).fill(1);
  const mrl = E.QuantizedVectorStore.normalizeAndTruncate(highDim, 256);
  assert.strictEqual(mrl.length, 256, 'MRL must truncate to 256d');
  let normSq = 0;
  for (let d = 0; d < 256; d++) normSq += mrl[d] * mrl[d];
  assert(Math.abs(normSq - 1.0) < 1e-4, 'MRL output must be L2 normalized');
  console.log('✅ QuantizedVectorStore 32x BQ + SQ4/SQ8 + MRL passed (5/5 Recall@5)!');

  // 4. BookSearchEngine End-to-End: Cold Build -> Binary Deflate Cache -> Warm Hydrate -> 3-Mode Search -> Hybrid RAG
  console.log('4. Testing BookSearchEngine cold build, IndexedDB deflate cache round-trip, 3-mode search & RAG...');
  const fakeIndexStore = new Map();
  const mockLibrary = {
    async getBookIndex(id) { return fakeIndexStore.get(id) || null; },
    async saveBookIndex(id, rec) { fakeIndexStore.set(id, rec); return true; }
  };
  const sharedHtml = `
    <div id="sec1"><h2>沙漠奇遇</h2><p>六年前在撒哈拉沙漠飞机坏了，我比木筏上的人还要孤单。</p></div>
    <div id="sec2"><h2>狐狸与玫瑰</h2><p>小王子驯服了狐狸，狐狸告诉他真正重要的东西用肉眼看不见，要对自己的玫瑰负责。</p></div>
  `;
  const fakeBookMeta = { id: 'book_test_1', title: '小王子', fileHash: 'hash_abc', size: 12345 };
  const fakeEpubData = {
    zip: {
      file: (href) => href === 'text/part1.xhtml' ? { async: async () => sharedHtml } : null
    },
    chapters: [
      { title: '第一章 沙漠奇遇', cleanHref: 'text/part1.xhtml', hash: 'sec1' },
      { title: '第二章 狐狸与玫瑰', cleanHref: 'text/part1.xhtml', hash: 'sec2' },
      { title: '第三章 星空告别', getPlainText: () => '夜晚仰望星空，每一颗星星都在对你微笑，就像五亿个小铃铛在夜空中响起。' }
    ]
  };

  const engine1 = new E.BookSearchEngine();
  const ok1 = await engine1.buildOrLoadIndex(fakeBookMeta, fakeEpubData, mockLibrary);
  assert.strictEqual(ok1, true, 'cold index build must succeed');
  assert.strictEqual(engine1.chapters.length, 3, 'must split shared cleanHref by anchors into 3 distinct chapters');
  assert(engine1.chapters[1].text.includes('狐狸'), 'sub-chapter 2 must isolate 狐狸 text');
  assert(!engine1.chapters[0].text.includes('狐狸'), 'sub-chapter 1 must not bleed into sub-chapter 2');

  // 等待背景寫盤完成
  await new Promise(r => setTimeout(r, 80));
  assert(fakeIndexStore.has('book_test_1'), 'compressed binary snapshot must be persisted to mock IndexedDB');

  // 熱啟動還原（無需讀取任何 EPUB/ZIP！）
  const engine2 = new E.BookSearchEngine();
  const ok2 = await engine2.buildOrLoadIndex(fakeBookMeta, { chapters: fakeEpubData.chapters }, mockLibrary);
  assert.strictEqual(ok2, true, 'warm cache hydration must succeed');
  assert.strictEqual(engine2.hydratedFromCache, true, 'must mark hydratedFromCache = true');
  assert.strictEqual(engine2.chapters.length, 3, 'hydrated chapters must match exactly');
  assert.strictEqual(engine2.chunks.length, engine1.chunks.length, 'hydrated chunks must match exactly');

  // 三模檢索測試：精確、多關鍵詞布林 AND、語義
  const exactRes = engine2.searchBook('撒哈拉沙漠', { mode: 'exact' });
  assert.strictEqual(exactRes.exactCount, 1);
  assert.strictEqual(exactRes.results[0].chapterIndex, 0);

  const multiRes = engine2.searchBook('小王子 玫瑰', { mode: 'exact' });
  assert(multiRes.exactCount >= 1 && multiRes.results[0].chapterIndex === 1, 'multi-term AND search must find 小王子 + 玫瑰 in chapter 1');

  const semRes = engine2.searchBook('为什么感到孤独', { mode: 'semantic' });
  assert(semRes.results.length >= 1, 'semantic search must return results for conceptual query');

  // RAG 意圖路由測試
  const ragBookMap = engine2.retrieveForAI('请生成全书思维导图', { currentChapterIndex: 0 });
  assert.strictEqual(ragBookMap.intent, 'mindmap_book');
  assert(ragBookMap.skeletonContext.includes('沙漠奇遇') && ragBookMap.skeletonContext.includes('星空告别'), 'full-book mindmap RAG must inject whole-book extractive skeleton covering all chapters');

  const ragSpec = engine2.retrieveForAI('第3章讲了什么？', { currentChapterIndex: 0 });
  assert.strictEqual(ragSpec.intent, 'specific_chapters');
  assert(ragSpec.selectedChunks.some(c => c.chapterIndex === 2), 'specific chapter query must route directly to chapter 3');
  console.log('✅ BookSearchEngine build, deflate cache hydration, 3-mode search & RAG routing passed!');

  // 5. MindmapEngine: Fault-Tolerant Parser, Instant 0-Token Mindmap, Export & Streaming Preview
  console.log('5. Testing MindmapEngine fault-tolerant parser, instant local mindmap & streaming renderer...');
  const messyMindmap = `
mindmap
\troot((不一样的中国史))
\t\t- 周人遗产(礼乐制度) [Ch.1]
\t\t\t* **西周分封**
\t\t\t1. 礼乐文明
\t\t文字演变
\t\t\t甲骨文
  `;
  const tree = E.parseMindmapTree(messyMindmap, 'Fallback');
  assert(tree && tree.nodeData && tree.nodeData.root === true, 'must parse root node');
  assert.strictEqual(tree.nodeData.topic, '不一样的中国史');
  assert.strictEqual(tree.nodeData.children.length, 2, 'must preserve both top-level branches despite mixed tabs/bullets/parens');
  assert.strictEqual(tree.nodeData.children[0].chapterHint, 0, 'must parse [Ch.1] chapterHint');
  assert.strictEqual(tree.nodeData.children[0].children[0].topic, '西周分封', 'must strip markdown bold & bullets');

  const instantCode = E.generateInstantLocalMindmap({
    bookTitle: '小王子',
    chapters: engine2.chapters,
    currentChapterIndex: 1,
    entityGraph: engine2.entityGraph,
    scope: 'book'
  });
  assert(instantCode.startsWith('mindmap\n  root((小王子))'), 'instant local mindmap must output valid mermaid mindmap');
  const instantParsed = E.parseMindmapTree(instantCode);
  assert(instantParsed.nodeData.children.length >= 3, 'instant local mindmap must have chapter branches');
  const exportedMd = E.exportMindmapToMarkdown(instantParsed.nodeData);
  assert(exportedMd.startsWith('# 小王子\n'), 'Markdown export must preserve hierarchy');

  // StreamingMarkdownRenderer block splitting
  const mdBlocks = E.splitMarkdownTopBlocks('第一段内容。\n\n```mermaid\nmindmap\n  root(A)\n\n    B\n```\n\n收尾段落');
  assert.strictEqual(mdBlocks.length, 3, 'code fence containing blank lines must stay intact as 1 block');
  const previewHtml = E.renderStreamingMindmapPreview('mindmap\n  root(测试)\n    分支A');
  assert(previewHtml.includes('mindmap-streaming-preview') && previewHtml.includes('分支A'), 'streaming mindmap preview must render live tree');
  console.log('✅ MindmapEngine & StreamingMarkdownRenderer passed!');

  // 6. Static Architectural Guardrails for Layout Reflow, Smooth Chapter Transitions & MindElixir-First
  console.log('6. Testing sidebar reflow, seamless chapter transition & MindElixir-first guardrails...');
  const readerJs = fs.readFileSync(path.join(rootDir, 'reader/reader.js'), 'utf8');
  const readerCss = fs.readFileSync(path.join(rootDir, 'reader/reader.css'), 'utf8');
  const libraryJs = fs.readFileSync(path.join(rootDir, 'reader/library.js'), 'utf8');

  assert(readerJs.includes('getDeterministicReaderViewportWidth'), 'must compute deterministic target viewport width without mid-transition padding race');
  assert(readerJs.includes('reflowPaginatedLayoutPreservingAnchor'), 'must preserve reading anchor on sidebar/AI toggle and resize');
  assert(readerJs.includes('runSeamlessChapterTransition'), 'must use hardware-composited seamless cross-chapter transitions');
  assert(readerJs.includes('seamlessTransitionToken') && readerJs.includes('scheduleNextPaint'), 'must guard seamless transitions against stale/throttled rAF races');
  assert(readerJs.includes('colGapVal = sidePadding * 2;'), 'narrow paginated viewports (<768px or dual-sidebar) must keep colGapVal >= 2*sidePadding to prevent adjacent-page text bleed');
  assert(readerJs.includes('maxSafePaperPad'), 'paper card padding must clamp to sidePadding and half colGap to prevent card overlap in narrow viewports');
  assert(readerJs.includes('prefetchAdjacentChapters'), 'must proactively prefetch adjacent chapters');
  assert(readerCss.includes('.no-page-transition'), 'CSS must provide .no-page-transition for 0ms instant layout snaps');
  assert(readerCss.includes('.book-content-clone'), 'CSS must style .book-content-clone identically to #book-content');
  assert(readerCss.includes('width: calc(100% - 32px) !important;'), 'mobile paginated container must fit inside 100% viewport with content-box 16px side padding');
  assert(libraryJs.includes("'book_indexes'"), 'IndexedDB V2 must include isolated book_indexes store');
  // Verify renderMermaidBlocks checks isMindmap BEFORE calling ensureMermaidLibraryLoaded
  const idxMindmapCheck = readerJs.indexOf('if (isMindmap)');
  const idxMermaidLoad = readerJs.indexOf('await ensureMermaidLibraryLoaded()');
  assert(idxMindmapCheck > 0 && idxMermaidLoad > idxMindmapCheck, 'renderMermaidBlocks must take MindElixir-first path before loading 3.34MB mermaid.min.js');

  // Verify 0-Token offline mindmap UX: promoted chip + automatic zero-API fallback
  const aiJsCode = fs.readFileSync(path.join(rootDir, 'reader/ai.js'), 'utf8')
    .replace(/import\s+\{[^}]*\}\s+from\s+['"][^'"]+['"];?/g, '')
    .replace(/export\s+class\s+/g, 'class ');
  const aiSandbox = {
    getMsg: (k) => k,
    URL,
    console,
    setTimeout,
    clearTimeout,
    window: { location: { protocol: 'https:' } }
  };
  vm.createContext(aiSandbox);
  vm.runInContext(aiJsCode + '\nglobalThis.__AIEngine = AIEngine;', aiSandbox);
  const aiTest = new aiSandbox.__AIEngine();
  assert.strictEqual(aiTest.hasUsableChatAPI(), false, 'default unsupported builtin AI must report no usable chat API');
  aiTest.configure({ provider: 'openai', endpoint: 'https://api.deepseek.com', apiKey: '' });
  assert.strictEqual(aiTest.hasUsableChatAPI(), false, 'cloud OpenAI provider with empty apiKey must report no usable chat API');
  aiTest.configure({ provider: 'openai', endpoint: 'http://localhost:1234/v1', apiKey: '' });
  assert.strictEqual(aiTest.hasUsableChatAPI(), true, 'localhost OpenAI-compatible provider should be usable without apiKey');
  aiTest.configure({ provider: 'openai', endpoint: 'https://api.deepseek.com', apiKey: 'sk-test' });
  assert.strictEqual(aiTest.hasUsableChatAPI(), true, 'cloud OpenAI provider with apiKey should be usable');

  assert(readerJs.includes('instant-offline-chip') && readerJs.includes('<span>离线导图</span>'), 'offline mindmap chip must be prominently rendered');
  assert(readerJs.includes('!ai.hasUsableChatAPI()') && readerJs.includes('buildInstantLocalMindmapReply'), 'mindmap queries without configured API must auto-fallback to 0-token offline mindmap');
  assert(readerJs.includes('appendOfflineMindmapSwitchBar'), 'offline mindmap bubbles must provide 1-click chapter/book switch bar');
  console.log('✅ All layout reflow, smooth chapter transition, MindElixir-first & 0-Token fallback guardrails passed!');

  console.log('\n🎉 ALL SEARCH / VECTOR / RAG / MINDMAP / LAYOUT TESTS PASSED 100%!');
})();
