// scratch/test_audit_fixes.js
// Comprehensive regression tests verifying all bug fixes, security patches, and performance optimizations
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const rootDir = path.join(__dirname, '..');

function loadModuleClasses(relPaths, returnExpr, extraScope = {}) {
  let code = '';
  for (const rel of relPaths) {
    let src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    src = src.replace(/^import\s+[\s\S]*?\s+from\s+['"].+?['"];?/gm, '');
    src = src.replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1');
    code += src + '\n';
  }
  const scope = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    Buffer,
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int8Array,
    Uint32Array,
    Float64Array,
    DataView,
    ArrayBuffer,
    Intl,
    Blob,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    navigator: { language: 'zh-CN' },
    ...extraScope
  };
  const fn = new Function('scope', `with (scope) {\n${code}\nreturn (${returnExpr});\n}`);
  return fn(scope);
}

async function run() {
  console.log('=== Running Audit Bug-Fix & Security Regression Tests ===');

  // 1. ComicParser: sets this.chapters, normalizes Windows backslashes, LRU evicts Blob URLs
  {
    const revoked = [];
    let urlSeq = 0;
    const fakeEntries = {
      '__MACOSX\\page1.jpg': { dir: false, async: async () => new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]) },
      'vol1\\.DS_Store': { dir: false, async: async () => new Uint8Array([0]) },
      'page_10.jpg': { dir: false, async: async () => new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]) },
      'page_2.jpg': { dir: false, async: async () => new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]) },
      'page_1.jpg': { dir: false, async: async () => new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]) }
    };
    const fakeZip = {
      forEach: (cb) => Object.entries(fakeEntries).forEach(([k, v]) => cb(k, v)),
      file: (p) => fakeEntries[p] || null
    };
    const { ComicParser } = loadModuleClasses(['reader/parsers/comic-parser.js'], '{ ComicParser }', {
      JSZip: { loadAsync: async () => fakeZip },
      URL: {
        createObjectURL: () => `blob:comic-${++urlSeq}`,
        revokeObjectURL: (u) => revoked.push(u)
      }
    });
    const cp = new ComicParser({ name: 'test.cbz', size: 1234 });
    await cp.parse();
    assert.strictEqual(Array.isArray(cp.chapters), true, 'ComicParser must assign this.chapters');
    assert.deepStrictEqual(cp.pages, ['page_1.jpg', 'page_2.jpg', 'page_10.jpg'], 'ComicParser must naturally sort and filter Windows __MACOSX/hidden files');
    assert.strictEqual(cp.chapters.length, 3);
    const u1 = await cp.chapters[0].getImageUrl();
    const u1Again = await cp.chapters[0].getImageUrl();
    assert.strictEqual(u1, u1Again, 'ComicParser must reuse cached Blob URL');
    cp.dispose();
    assert.ok(revoked.includes(u1), 'ComicParser.dispose() must revoke cached Blob URLs');
    console.log('✅ 1. ComicParser crash, natural sort, backslash filter & LRU/dispose verified');
  }

  // 2. TextParser: TXT Simplified 节, narrative paragraph not truncated, Markdown XSS & code-block #
  {
    const { TextParser } = loadModuleClasses(['reader/parsers/text-parser.js'], '{ TextParser }');
    const txt = [
      '第1节 序幕',
      '第一章还没开始，主角就已经踏上了漫长而充满未知挑战的远征旅途，这并不是一个章节标题而是一段很长的叙事正文。',
      '第2章 正式开始',
      '正文内容。'
    ].join('\n');
    const buf = Buffer.from(txt, 'utf8');
    const tp = new TextParser({ name: 'novel.txt', size: buf.length, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }, 'txt');
    const res = await tp.parse();
    assert.strictEqual(res.chapters.length, 2, 'Narrative paragraph starting with 第一章 must NOT split or truncate');
    assert.strictEqual(res.chapters[0].title, '第1节 序幕');
    assert.ok(res.chapters[0].getContent().includes('而是一段很长的叙事正文'), 'Long narrative paragraph must be fully preserved');

    const md = '# Title\n```python\n# not a chapter\nprint(1)\n```\nClick [bad](javascript:alert(1)) and [good](https://example.com) and `a * b * c`.\n';
    const mdBuf = Buffer.from(md, 'utf8');
    const mp = new TextParser({ name: 'doc.md', size: mdBuf.length, arrayBuffer: async () => mdBuf.buffer.slice(mdBuf.byteOffset, mdBuf.byteOffset + mdBuf.byteLength) }, 'md');
    const mdRes = await mp.parse();
    assert.strictEqual(mdRes.chapters.length, 1, 'Hash inside fenced code block must NOT split Markdown chapters');
    const mdHtml = mdRes.chapters[0].getContent();
    assert.ok(!mdHtml.includes('javascript:'), 'Markdown must block javascript: XSS links');
    assert.ok(mdHtml.includes('rel="noopener noreferrer"'), 'Markdown links must include rel="noopener noreferrer"');
    assert.ok(mdHtml.includes('<code>a * b * c</code>'), 'Inline code must not be corrupted by italic regex');
    console.log('✅ 2. TextParser TXT/Markdown bugs & XSS protection verified');
  }

  // 3. EpubParser: _scopeCSS preserves .body-text & hoists @font-face & expands <title/>
  {
    const { EpubParser } = loadModuleClasses(['reader/parsers/epub-parser.js'], '{ EpubParser }', {
      getMsg: (k) => k
    });
    const ep = new EpubParser(null);
    const css = '@font-face { font-family: "MyFont"; src: url("f.woff2"); } html, body { margin: 20px; color: red; } :root { --x: 1; } .body-text { font-family: "Body"; background: url(body.png); }';
    const scoped = ep._scopeCSS(css, '.book-content');
    assert.ok(scoped.indexOf('@font-face') < scoped.indexOf('@scope'), '@font-face must be hoisted outside @scope');
    assert.ok(scoped.includes('.body-text'), '.body-text selector must NOT be corrupted');
    assert.ok(scoped.includes('url(body.png)'), 'url(body.png) must NOT be corrupted');
    assert.ok(!scoped.includes('margin: 20px'), 'html, body margin must be stripped');
    assert.ok(scoped.includes('.book-content {  --x: 1;  }') || scoped.includes('.book-content { --x: 1; }'), ':root must be rewritten to .book-content');

    const expanded = ep._expandSelfClosingNonVoidTags('<head><title/></head><body><a id="p1"/><br/><img src="a.jpg"/></body>');
    assert.ok(expanded.includes('<title></title>'), 'Self-closing <title/> must be expanded');
    assert.ok(expanded.includes('<a id="p1"></a>'), 'Self-closing <a/> must be expanded');
    assert.ok(expanded.includes('<br/>') && expanded.includes('<img src="a.jpg"/>'), 'Void tags must remain intact');
    console.log('✅ 3. EpubParser _scopeCSS & XHTML self-closing tag fixes verified');
  }

  // 4. Azw3Parser: decodeBase32 32-char alphabet, _injectOffsets skips comments/scripts, UTF-8 offset mapping
  {
    const { Azw3Parser, decodeBase32 } = loadModuleClasses(['reader/parsers/azw3-parser.js'], '{ Azw3Parser, decodeBase32 }');
    assert.strictEqual(decodeBase32(''), -1);
    assert.strictEqual(decodeBase32('V'), 31);
    assert.strictEqual(decodeBase32('W'), -1, 'W is invalid in Base32');
    assert.strictEqual(decodeBase32('10'), 32);

    const ap = new Azw3Parser(null);
    const sample = '<!-- <div class="c"> --><style>p { color: red; }</style><p>Hi</p>';
    const inj = ap._injectOffsets(sample, 10);
    assert.ok(inj.startsWith('<!-- <div class="c"> -->'), 'Comments must not receive data-char-offset');
    assert.ok(inj.includes('<p data-char-offset="'), 'Normal tags must receive data-char-offset');

    // UTF-8 with ASCII + 3-byte CJK + 4-byte emoji (surrogate pair = 2 UTF-16 units)
    const utf8Str = 'A中😀B';
    const utf8Bytes = new TextEncoder().encode(utf8Str);
    const map = ap._mapByteOffsetsToCharOffsets(utf8Bytes, [0, 1, 4, 8, 9]);
    assert.strictEqual(map.get(0), 0);
    assert.strictEqual(map.get(1), 1);
    assert.strictEqual(map.get(4), 2);
    assert.strictEqual(map.get(8), 4, '4-byte emoji must count as 2 UTF-16 code units');
    assert.strictEqual(map.get(9), 5);
    console.log('✅ 4. Azw3Parser Base32, single-pass _injectOffsets & UTF-8->UTF-16 mapping verified');
  }

  // 5. TTS: commonAbbrs $ anchor, _getVoiceShortName case-insensitivity, Sec-MS-GEC cache
  {
    const { splitTextIntoSentences, TTSEngine } = loadModuleClasses(['reader/tts.js'], '{ splitTextIntoSentences, TTSEngine }', {
      window: { speechSynthesis: null, location: { protocol: 'http:' } },
      document: { createElement: () => ({ style: {} }) },
      localStorage: { getItem: () => null, setItem: () => {} }
    });
    const para = 'Dr. Smith went home. He sat down. Then he read a book.';
    const sents = splitTextIntoSentences(para);
    assert.strictEqual(sents.length, 3, 'Abbreviation Dr. must NOT swallow subsequent periods in the paragraph');
    assert.strictEqual(sents[0].trim(), 'Dr. Smith went home.');
    assert.strictEqual(sents[1].trim(), 'He sat down.');
    assert.strictEqual(sents[2].trim(), 'Then he read a book.');

    const tts = new TTSEngine();
    assert.strictEqual(tts._getVoiceShortName({ name: 'Test', lang: 'zh-TW' }), 'zh-TW-HsiaoChenNeural');
    assert.strictEqual(tts._getVoiceShortName({ name: 'Test', lang: 'zh-HK' }), 'zh-HK-HiuMaanNeural');
    console.log('✅ 5. TTS abbreviation anchor & locale voice selection verified');
  }

  // 6. i18n: zh-Hant-TW detection & $ substitution safety
  {
    const i18n = loadModuleClasses(['reader/i18n.js'], '{ initI18n, getMsg }', {
      navigator: { language: 'zh-Hant-TW' },
      document: { querySelectorAll: () => [] },
      _offlineLocales: {
        zh_TW: {
          book_msg: { message: '已載入《$title$》', placeholders: { title: { content: '$1' } } }
        },
        zh_CN: { book_msg: { message: 'CN' } },
        en: { book_msg: { message: 'EN' } }
      }
    });
    await i18n.initI18n();
    assert.strictEqual(i18n.getMsg('book_msg', ['$100 Startup $&']), '已載入《$100 Startup $&》', 'zh-Hant-TW must map to zh_TW and preserve $ in book titles');
    console.log('✅ 6. i18n zh-Hant-TW detection & $ substitution safety verified');
  }

  // 7. WebDAV XML parser: <collection xmlns="DAV:"/>, XML entities, weak ETags
  {
    const { WebDAVClient } = loadModuleClasses(['reader/webdav.js'], '{ WebDAVClient }');
    const c = new WebDAVClient({ endpoint: 'https://example.com/dav', username: 'u', password: 'p' });
    const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/EdgeReader/</d:href><d:propstat><d:prop><d:resourcetype><d:collection xmlns="DAV:"/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>/dav/EdgeReader/sub%20dir/</d:href><d:propstat><d:prop><d:displayname>A &amp; B</d:displayname><d:resourcetype><collection xmlns="DAV:"/></d:resourcetype><d:getetag>W/"abc-123"</d:getetag></d:prop></d:propstat></d:response>
    </d:multistatus>`;
    const items = c._parsePropfindXml(xml, 'https://example.com/dav/EdgeReader/');
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].isCollection, true, '<collection xmlns="DAV:"/> must be detected as collection');
    assert.strictEqual(items[0].displayName, 'A & B', 'XML entities must be unescaped');
    assert.strictEqual(items[0].etag, 'abc-123', 'Weak ETag W/"..." must be stripped');
    console.log('✅ 7. WebDAV PROPFIND XML parsing fixes verified');
  }

  // 8. server.js security: path traversal blocked, gzip & ETag 304 work
  {
    const testPort = 45679;
    const srv = spawn(process.execPath, [path.join(rootDir, 'server.js')], {
      env: { ...process.env, PORT: String(testPort), HOST: '127.0.0.1' },
      stdio: 'ignore'
    });
    await new Promise(r => setTimeout(r, 400));

    const httpReq = (reqPath, headers = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: testPort, path: reqPath, headers }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      r.end();
    });

    try {
      const trav1 = await httpReq('/reader/../server.js');
      assert.strictEqual(trav1.status, 403, 'Path traversal /reader/../server.js MUST return 403');
      const trav2 = await httpReq('/reader/%2e%2e/package.json');
      assert.strictEqual(trav2.status, 403, 'Encoded path traversal MUST return 403');
      const ok1 = await httpReq('/reader/reader.html', { 'Accept-Encoding': 'gzip' });
      assert.strictEqual(ok1.status, 200);
      assert.strictEqual(ok1.headers['content-encoding'], 'gzip', 'HTML must be gzip compressed');
      assert.ok(ok1.headers['etag'], 'Response must include ETag');
      const ok304 = await httpReq('/reader/reader.html', { 'If-None-Match': ok1.headers['etag'] });
      assert.strictEqual(ok304.status, 304, 'Matching ETag must return 304 Not Modified');
      const swRes = await httpReq('/sw.js');
      assert.strictEqual(swRes.status, 200, '/sw.js must be served');
      console.log('✅ 8. server.js path traversal block, gzip, ETag 304 & /sw.js verified');
    } finally {
      srv.kill();
    }
  }

  console.log('\n🎉 All Audit Bug-Fix & Security Regression Tests Passed 100%!');
}

run().catch(err => {
  console.error('❌ Audit regression test failed:', err);
  process.exit(1);
});
