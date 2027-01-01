const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

// Minimal DOM mock for verifying ephemeral word wrapping/unwrapping and user-highlight preservation
class MockNode {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
  }
  get isConnected() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur._isRoot === true;
  }
  appendChild(child) {
    if (child.nodeType === 11) { // DocumentFragment
      const kids = child.childNodes.slice();
      for (const k of kids) this.appendChild(k);
      child.childNodes.length = 0;
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newNode, refNode) {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.nodeType === 11) {
      const kids = newNode.childNodes.slice();
      for (const k of kids) this.insertBefore(k, refNode);
      newNode.childNodes.length = 0;
      return newNode;
    }
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) throw new Error('refNode not found');
    newNode.parentNode = this;
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  replaceChild(newNode, oldNode) {
    this.insertBefore(newNode, oldNode);
    this.removeChild(oldNode);
    return oldNode;
  }
  normalize() {
    for (let i = 0; i < this.childNodes.length; i++) {
      const curr = this.childNodes[i];
      if (curr.nodeType === 3) {
        while (i + 1 < this.childNodes.length && this.childNodes[i + 1].nodeType === 3) {
          curr.nodeValue += this.childNodes[i + 1].nodeValue;
          this.removeChild(this.childNodes[i + 1]);
        }
      } else if (curr.nodeType === 1) {
        curr.normalize();
      }
    }
  }
  get textContent() {
    if (this.nodeType === 3) return this.nodeValue;
    return this.childNodes.map(c => c.textContent).join('');
  }
  set textContent(val) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (val !== '' && val !== null && val !== undefined) {
      this.appendChild(new MockTextNode(String(val)));
    }
  }
}

class MockTextNode extends MockNode {
  constructor(val) {
    super(3);
    this.nodeValue = String(val);
  }
}

class MockFragment extends MockNode {
  constructor() { super(11); }
}

class MockClassList {
  constructor() { this._set = new Set(); }
  add(...names) { names.forEach(n => this._set.add(n)); }
  remove(...names) { names.forEach(n => this._set.delete(n)); }
  contains(n) { return this._set.has(n); }
  get length() { return this._set.size; }
  [Symbol.iterator]() { return this._set.values(); }
}
// Proxy numeric indexing on MockClassList for backward for-loop `el.classList[j]`
function createClassList() {
  const cl = new MockClassList();
  return new Proxy(cl, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        return Array.from(target._set)[Number(prop)];
      }
      const val = target[prop];
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });
}

class MockElement extends MockNode {
  constructor(tagName) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map();
    this.classList = createClassList();
  }
  set className(val) {
    this.classList = createClassList();
    String(val).split(/\s+/).filter(Boolean).forEach(c => this.classList.add(c));
  }
  get className() { return Array.from(this.classList).join(' '); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  getBoundingClientRect() { return { top: 200, bottom: 230, left: 40, width: 50, height: 30 }; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      if (n.nodeType === 1) {
        if (sel === '.tts-word' && n.classList.contains('tts-word')) out.push(n);
        if (sel === '.reading-word' && n.classList.contains('reading-word')) out.push(n);
        if (sel === '.highlight-yellow' && n.classList.contains('highlight-yellow')) out.push(n);
        for (const c of n.childNodes) walk(c);
      }
    };
    walk(this);
    return out;
  }
}

(async () => {
  // Set up minimal globals before importing tts.js
  global.document = {
    body: new MockElement('body'),
    createElement: (tag) => new MockElement(tag),
    createTextNode: (t) => new MockTextNode(t),
    createDocumentFragment: () => new MockFragment(),
    addEventListener: () => {}
  };
  global.document.body._isRoot = true;
  global.window = {
    scrollY: 0,
    innerHeight: 800,
    scrollTo: () => {},
    location: { protocol: 'https:', host: 'localhost' }
  };

  let ttsSrc = fs.readFileSync(path.join(ROOT, 'reader/tts.js'), 'utf8');
  ttsSrc = ttsSrc.replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1');
  const loadTts = new Function(
    'window', 'document', 'navigator', 'NodeFilter', 'console',
    `${ttsSrc}\nreturn { TTSEngine, normalizeWordBoundaries, parseEdgeAudioMetadataFrame, alignWordBoundariesToText, buildEstimatedWordBoundaries, findActiveWordIndex, buildSpeakTextWithMap };`
  );
  const ttsMod = loadTts(
    global.window,
    global.document,
    { userAgent: 'Mozilla/5.0', platform: 'MacIntel', maxTouchPoints: 0, language: 'zh-CN' },
    { SHOW_TEXT: 4 },
    { log() {}, warn() {}, error() {} }
  );
  const {
    TTSEngine,
    normalizeWordBoundaries,
    parseEdgeAudioMetadataFrame,
    alignWordBoundariesToText,
    buildEstimatedWordBoundaries,
    findActiveWordIndex,
    buildSpeakTextWithMap
  } = ttsMod;

  console.log('1. Testing Edge audio.metadata & compact native WordBoundary parsing...');
  const parsed = [];
  parseEdgeAudioMetadataFrame(JSON.stringify({
    Metadata: [
      { Type: 'WordBoundary', Data: { Offset: 500000, Duration: 7750000, text: { Text: '你好世界', Length: 4 } } },
      { Type: 'SentenceBoundary', Data: { Offset: 0, Duration: 10000000, text: { Text: 'ignored' } } },
      { Type: 'WordBoundary', Data: { Offset: 11250000, Duration: 3750000, text: { Text: '今天', Length: 2 } } }
    ]
  }), parsed);
  assert.strictEqual(parsed.length, 2);
  assert.strictEqual(parsed[0].text, '你好世界');
  assert.strictEqual(parsed[0].start, 0.05);
  assert.strictEqual(parsed[0].end, 0.825);
  assert.strictEqual(parsed[1].text, '今天');

  const compact = normalizeWordBoundaries([
    { o: 15000000, d: 2000000, t: '是' },
    { o: 500000, d: 7750000, t: '你好世界' }
  ]);
  assert.strictEqual(compact[0].text, '你好世界', 'normalizeWordBoundaries should sort by start time');
  assert.strictEqual(compact[1].start, 1.5);

  console.log('2. Testing sequential DOM text alignment (CJK, mixed English, footnotes, normalized symbols)...');
  const zhDom = '你好世界[1]，今天是2026年！测试 Edge Reader 逐字高亮效果。';
  const zhRaw = [
    { o: 500000, d: 7750000, t: '你好世界' },
    { o: 11250000, d: 3750000, t: '今天' },
    { o: 15000000, d: 2000000, t: '是' },
    { o: 17250000, d: 6625000, t: '2026' },
    { o: 23875000, d: 3250000, t: '年' },
    { o: 32750000, d: 5625000, t: '测试' },
    { o: 38625000, d: 2500000, t: 'Edge' },
    { o: 41250000, d: 5125000, t: 'Reader' },
    { o: 47500000, d: 3625000, t: '逐字' },
    { o: 51375000, d: 3500000, t: '高亮' },
    { o: 55000000, d: 5250000, t: '效果' }
  ];
  const zhAligned = alignWordBoundariesToText(zhDom, zhRaw);
  assert.strictEqual(zhAligned.length, zhRaw.length);
  for (let i = 0; i < zhAligned.length; i++) {
    assert.strictEqual(zhDom.slice(zhAligned[i].charStart, zhAligned[i].charEnd), zhRaw[i].t);
  }

  // Test TTS verbal expansion gap recovery (e.g. "$50" spoken as "五十" "美元")
  const gapDom = '他花费 $50 买了一本书。';
  const gapRaw = [
    { start: 0.0, end: 0.4, text: '他花费' },
    { start: 0.45, end: 0.7, text: '五十' },
    { start: 0.72, end: 1.0, text: '美元' },
    { start: 1.05, end: 1.5, text: '买了' },
    { start: 1.55, end: 2.0, text: '一本书' }
  ];
  const gapAligned = alignWordBoundariesToText(gapDom, gapRaw);
  assert.deepStrictEqual(gapAligned.map(w => w.text), ['他花费', '$50', '买了', '一本书']);
  assert.strictEqual(gapAligned[1].start, 0.45);
  assert.strictEqual(gapAligned[1].end, 1.0);

  // Test inline footnote inside a word + smart quotes
  const inlineDom = '中国①人民 don’t stop.';
  const inlineRaw = [
    { start: 0.0, end: 0.6, text: '中国人民' },
    { start: 0.7, end: 1.0, text: "don't" },
    { start: 1.1, end: 1.5, text: 'stop' }
  ];
  const inlineAligned = alignWordBoundariesToText(inlineDom, inlineRaw);
  assert.strictEqual(inlineAligned.length, 3);
  assert.strictEqual(inlineAligned[0].text, '中国①人民');
  assert.strictEqual(inlineAligned[1].text, 'don’t');
  assert.strictEqual(inlineAligned[2].text, 'stop');

  console.log('3. Testing findActiveWordIndex binary search & flicker-free inter-word holding...');
  assert.strictEqual(findActiveWordIndex(zhAligned, 0.0), 0, 'Short leading silence should immediately light up word 0');
  assert.strictEqual(findActiveWordIndex(zhAligned, 0.5), 0);
  // Comma pause between "你好世界" (ends 0.825) and "今天" (starts 1.125) should hold word 0 without flicker
  assert.strictEqual(findActiveWordIndex(zhAligned, 0.95), 0);
  assert.strictEqual(findActiveWordIndex(zhAligned, 1.12), 1, '+20ms lookahead snaps cleanly at word onset');
  assert.strictEqual(findActiveWordIndex(zhAligned, 5.6), zhAligned.length - 1);

  console.log('4. Testing fallback estimated word boundaries (OpenAI / Local TTS)...');
  const est = buildEstimatedWordBoundaries('春眠不觉晓，处处闻啼鸟。', 3.0, 'zh-CN');
  assert.ok(est.length >= 4, 'Estimated boundaries should segment CJK sentence into words');
  assert.ok(Math.abs(est[est.length - 1].end - 3.0) < 0.001, 'Total estimated duration should match audio duration');

  console.log('5. Testing buildSpeakTextWithMap for System Web Speech onboundary...');
  const { speakText, map } = buildSpeakTextWithMap('第一段[12]正文。');
  assert.strictEqual(speakText, '第一段正文。');
  assert.strictEqual('第一段[12]正文。'[map[3]], '正');

  console.log('6. Testing ephemeral DOM word wrapping, live style switching, and clean unwrapping preserving user highlights...');
  const engine = new TTSEngine();
  assert.strictEqual(engine.highlightStyle, 'highlight-style-theme', 'Default TTSEngine.highlightStyle must be highlight-style-theme');

  const sentenceSpan = document.createElement('span');
  sentenceSpan.className = 'tts-sentence';
  sentenceSpan.setAttribute('data-sentence-index', '0');
  sentenceSpan.appendChild(document.createTextNode('测试 '));
  const userHighlight = document.createElement('span');
  userHighlight.className = 'highlight-yellow';
  userHighlight.setAttribute('data-note-id', 'note_123');
  userHighlight.appendChild(document.createTextNode('Edge Reader'));
  sentenceSpan.appendChild(userHighlight);
  sentenceSpan.appendChild(document.createTextNode(' 逐字高亮。'));
  document.body.appendChild(sentenceSpan);

  const sentenceObj = {
    index: 0,
    text: '测试 Edge Reader 逐字高亮。',
    element: sentenceSpan,
    elements: [sentenceSpan]
  };
  const boundaries = [
    { start: 0.0, end: 0.4, text: '测试' },
    { start: 0.45, end: 0.75, text: 'Edge' },
    { start: 0.8, end: 1.2, text: 'Reader' },
    { start: 1.25, end: 1.6, text: '逐字' },
    { start: 1.65, end: 2.0, text: '高亮' }
  ];

  let wordChanges = [];
  engine.onWordChange = (el, sIdx, wIdx) => wordChanges.push({ text: el.textContent, sIdx, wIdx });
  engine._highlightSentence(sentenceObj, boundaries, 2.1);

  assert.ok(sentenceSpan.classList.contains('reading-sentence'), 'Sentence keeps reading-sentence class');
  assert.ok(sentenceSpan.classList.contains('has-word-highlight'), 'Sentence gets has-word-highlight marker');
  assert.strictEqual(sentenceSpan.textContent, '测试 Edge Reader 逐字高亮。', 'Full text unchanged after wrapping');

  const wrappedWords = sentenceSpan.querySelectorAll('.tts-word');
  assert.strictEqual(wrappedWords.length, 5, 'Should wrap 5 words cleanly');
  assert.strictEqual(sentenceSpan.querySelectorAll('.highlight-yellow').length, 1, 'User highlight preserved while wrapped');
  assert.strictEqual(wordChanges[0].text, '测试');

  // Advance playback time and check active word transition
  engine.currentAudio = { currentTime: 0.85, duration: 2.1 };
  engine._syncWordHighlightNow();
  const activeReading = sentenceSpan.querySelectorAll('.reading-word');
  assert.strictEqual(activeReading.length, 1);
  assert.strictEqual(activeReading[0].textContent, 'Reader');
  assert.ok(activeReading[0].classList.contains('highlight-style-theme'));

  // Live style switch without tearing down DOM
  engine.updateHighlightStyle('highlight-style-underline');
  assert.ok(activeReading[0].classList.contains('highlight-style-underline'));
  assert.ok(!activeReading[0].classList.contains('highlight-style-theme'));

  // Clear highlight unwraps cleanly and preserves user highlight intact
  engine._clearHighlight();
  assert.strictEqual(sentenceSpan.querySelectorAll('.tts-word').length, 0, 'All .tts-word spans unwrapped on clear');
  assert.strictEqual(sentenceSpan.querySelectorAll('.highlight-yellow').length, 1, 'User highlight intact after unwrap');
  assert.strictEqual(sentenceSpan.textContent, '测试 Edge Reader 逐字高亮。', 'Text restored cleanly');
  assert.ok(!sentenceSpan.classList.contains('has-word-highlight'));

  console.log('7. Testing static config: default theme = ocean, default style = highlight-style-theme & native wordBoundaryEnabled = true...');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'reader/reader.html'), 'utf8');
  assert.ok(
    /<option\s+value="highlight-style-theme"[^>]*selected/.test(htmlSrc),
    'reader.html must default tts-highlight-style-select to highlight-style-theme'
  );
  assert.ok(
    !/<option\s+value="highlight-style-yellow"[^>]*selected/.test(htmlSrc),
    'reader.html must NOT have selected on highlight-style-yellow'
  );
  assert.ok(
    /<button[^>]*class="theme-dot ocean active"/.test(htmlSrc),
    'reader.html must mark ocean theme dot active by default'
  );

  const themeInitSrc = fs.readFileSync(path.join(ROOT, 'reader/theme-init.js'), 'utf8');
  assert.ok(themeInitSrc.includes("theme = theme || 'ocean'"), 'theme-init.js must default to ocean theme');

  const readerJsSrc = fs.readFileSync(path.join(ROOT, 'reader/reader.js'), 'utf8');
  assert.ok(
    readerJsSrc.includes("getPref('theme', 'ocean')"),
    'reader.js must default theme to ocean'
  );
  assert.ok(
    readerJsSrc.includes("res.ttsHighlightStyle || 'highlight-style-theme'"),
    'reader.js must default ttsHighlightStyle to highlight-style-theme'
  );
  assert.ok(
    readerJsSrc.includes('tts.onWordChange ='),
    'reader.js must bind tts.onWordChange for paginated word-level auto-turn'
  );

  const swiftSrc = fs.readFileSync(path.join(ROOT, 'ios/App/App/AppDelegate.swift'), 'utf8');
  assert.ok(swiftSrc.includes('\\"wordBoundaryEnabled\\":\\"true\\"'), 'iOS AppDelegate.swift must enable wordBoundaryEnabled');
  assert.ok(swiftSrc.includes('Path:audio.metadata'), 'iOS AppDelegate.swift must parse Path:audio.metadata');
  assert.ok(!swiftSrc.includes('.mixWithOthers'), 'Architecture guardrail: NEVER add .mixWithOthers');

  const androidSrc = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/edgereader/app/NativeTTS.java'), 'utf8');
  assert.ok(androidSrc.includes('\\"wordBoundaryEnabled\\":\\"true\\"'), 'Android NativeTTS.java must enable wordBoundaryEnabled');
  assert.ok(androidSrc.includes('Path:audio.metadata'), 'Android NativeTTS.java must parse Path:audio.metadata');

  const cssSrc = fs.readFileSync(path.join(ROOT, 'reader/reader.css'), 'utf8');
  assert.ok(cssSrc.includes('.reading-word.highlight-style-theme'), 'reader.css must define .reading-word.highlight-style-theme');
  assert.ok(cssSrc.includes('--tts-highlighter-bg'), 'reader.css must define per-theme --tts-highlighter-bg variables');
  assert.ok(cssSrc.includes('.reading-sentence.has-word-highlight'), 'reader.css must suppress full-sentence fill when word highlight is active');

  console.log('\nALL WORD-LEVEL HIGHLIGHT TESTS PASSED!');
})().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
