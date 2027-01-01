// reader/parsers/text-parser.js
// 純文本 (TXT, Markdown) 與 FB2 電子書解析器，提供高性能惰性章節編譯、安全轉義與多編碼解碼

const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const HTML_ESCAPE_TEST_RE = /[&<>"]/;
const HTML_ESCAPE_GLOBAL_RE = /[&<>"]/g;
const TXT_CHAPTER_RE = /^\s*(?:第\s*[一二三四五六七八九十百千万萬零〇两兩0-9]+\s*[章回卷折篇幕節节](?:[\s:：、.\-—].*)?|Chapter\s+[0-9]+(?:[\s:：.\-—].*)?|序章|前言|楔子|尾声|尾聲|番外(?:[\s:：.\-—].*)?)$/i;
const TXT_FALLBACK_CHUNK_SIZE = 25000;
const SAFE_LINK_PROTOCOL_RE = /^(?:https?:\/\/|mailto:|#)/i;

export class TextParser {
  constructor(fileBlob, format) {
    this.fileBlob = fileBlob;
    this.format = (format || 'txt').toLowerCase();
    this.title = (this.fileBlob && this.fileBlob.name) ? this.fileBlob.name.replace(/\.[a-z0-9]+$/i, '') : 'Unknown Text';
    this.author = 'Unknown Author';
  }

  async parse() {
    if (this.format === 'fb2') {
      return this._parseFB2();
    }

    // 讀取文本內容，自動偵測中文編碼 (UTF-8, GB18030, Big5)
    const arrayBuffer = await this.fileBlob.arrayBuffer();
    const text = this._decodeText(arrayBuffer);

    if (this.format === 'md' || this.format === 'markdown') {
      return this._parseMarkdown(text);
    } else {
      return this._parseTXT(text);
    }
  }

  // 解碼二進位，處理中文字元集亂碼問題
  _decodeText(arrayBuffer, preferredEncoding = null) {
    const uint8 = new Uint8Array(arrayBuffer);

    // 1. 檢測 BOM（先檢查 4 字節 UTF-32 BOM，再檢查 3/2 字節 BOM）
    if (uint8.length >= 3 && uint8[0] === 0xEF && uint8[1] === 0xBB && uint8[2] === 0xBF) {
      return new TextDecoder('utf-8').decode(arrayBuffer);
    }
    if (uint8.length >= 4 && uint8[0] === 0xFF && uint8[1] === 0xFE && uint8[2] === 0x00 && uint8[3] === 0x00) {
      try { return new TextDecoder('utf-32le').decode(arrayBuffer); } catch (e) {}
    }
    if (uint8.length >= 4 && uint8[0] === 0x00 && uint8[1] === 0x00 && uint8[2] === 0xFE && uint8[3] === 0xFF) {
      try { return new TextDecoder('utf-32be').decode(arrayBuffer); } catch (e) {}
    }
    if (uint8.length >= 2 && uint8[0] === 0xFE && uint8[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(arrayBuffer);
    }
    if (uint8.length >= 2 && uint8[0] === 0xFF && uint8[1] === 0xFE) {
      return new TextDecoder('utf-16le').decode(arrayBuffer);
    }

    // 若 XML 等格式聲明了明確編碼（如 FB2 的 windows-1251），優先使用
    if (preferredEncoding) {
      try {
        return new TextDecoder(preferredEncoding).decode(arrayBuffer);
      } catch (e) {}
    }

    // 2. 使用嚴格 UTF-8 解碼嘗試
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(arrayBuffer);
    } catch (e) {
      // 3. 若 UTF-8 失敗，依語系優先嘗試 Big5 或 GB18030，並在嚴重亂碼時交叉回退
      const userLang = (typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'zh-cn').toLowerCase();
      const preferBig5 = userLang.includes('tw') || userLang.includes('hk') || userLang.includes('mo') || userLang.includes('hant');
      const primary = preferBig5 ? 'big5' : 'gb18030';
      const secondary = preferBig5 ? 'gb18030' : 'big5';

      try {
        const primaryText = new TextDecoder(primary, { fatal: true }).decode(arrayBuffer);
        return primaryText;
      } catch (e1) {
        try {
          return new TextDecoder(secondary, { fatal: true }).decode(arrayBuffer);
        } catch (e2) {
          try {
            return new TextDecoder(primary).decode(arrayBuffer);
          } catch (err) {
            return new TextDecoder('utf-8', { fatal: false }).decode(arrayBuffer);
          }
        }
      }
    }
  }

  _escapeHTML(str) {
    if (!str || !HTML_ESCAPE_TEST_RE.test(str)) return str;
    return str.replace(HTML_ESCAPE_GLOBAL_RE, ch => HTML_ESCAPE_MAP[ch]);
  }

  // 1. TXT 高性能惰性解析：單遍掃描行偏移量，僅在訪問章節時才生成 HTML（10x–50x 提速）
  _parseTXT(text) {
    const len = text.length;
    const rawChapters = [];

    let currentTitle = 'Start';
    let currentStart = 0;
    let hasContent = false;
    let pos = 0;

    while (pos < len) {
      let nl = text.indexOf('\n', pos);
      if (nl === -1) nl = len;
      let lineEnd = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;

      // 快速去除前後空白而不生成多餘子串
      let s = pos;
      let e = lineEnd;
      while (s < e && text.charCodeAt(s) <= 32) s++;
      while (e > s && text.charCodeAt(e - 1) <= 32) e--;

      const trimmedLen = e - s;
      if (trimmedLen > 0) {
        // 僅對長度 <= 60 且首字元可能是章節前綴的行執行子串與正則匹配（10x+ 提速）
        let isHeading = false;
        let lineStr = '';
        if (trimmedLen <= 60) {
          const c0 = text.charCodeAt(s);
          // '第'(31532) 'C'(67) 'c'(99) '序'(24207) '前'(21069) '楔'(26964) '尾'(23614) '番'(30058)
          if (c0 === 31532 || c0 === 67 || c0 === 99 || c0 === 24207 || c0 === 21069 || c0 === 26964 || c0 === 23614 || c0 === 30058) {
            lineStr = text.slice(s, e);
            if (TXT_CHAPTER_RE.test(lineStr) && !/[。！？!?].+/.test(lineStr)) {
              isHeading = true;
            }
          }
        }

        if (isHeading) {
          if (hasContent) {
            rawChapters.push({ title: currentTitle, start: currentStart, end: pos });
          }
          currentTitle = lineStr.length > 50 ? lineStr.slice(0, 50) : lineStr;
          currentStart = nl < len ? nl + 1 : len;
          hasContent = false;
        } else {
          hasContent = true;
        }
      }

      pos = nl + 1;
    }

    if (hasContent || rawChapters.length === 0) {
      rawChapters.push({ title: currentTitle, start: currentStart, end: len });
    }

    // 若無章節標題且文本極長，按 ~25KB 在換行處切分，防止渲染單個超大 DOM 導致瀏覽器卡死
    const finalRanges = [];
    for (let i = 0; i < rawChapters.length; i++) {
      const ch = rawChapters[i];
      if (rawChapters.length <= 2 && (ch.end - ch.start) > TXT_FALLBACK_CHUNK_SIZE * 1.6) {
        let chunkStart = ch.start;
        let partNum = 1;
        while (chunkStart < ch.end) {
          let chunkEnd = Math.min(chunkStart + TXT_FALLBACK_CHUNK_SIZE, ch.end);
          if (chunkEnd < ch.end) {
            const nextNl = text.indexOf('\n', chunkEnd);
            if (nextNl !== -1 && nextNl - chunkEnd < 2000 && nextNl < ch.end) {
              chunkEnd = nextNl + 1;
            }
          }
          finalRanges.push({
            title: rawChapters.length === 1 ? `Part ${partNum}` : `${ch.title} (${partNum})`,
            start: chunkStart,
            end: chunkEnd
          });
          chunkStart = chunkEnd;
          partNum++;
        }
      } else {
        finalRanges.push(ch);
      }
    }

    const chapters = finalRanges.map((range, idx) => {
      let cachedHtml = null;
      return {
        title: range.title,
        href: `chapter-${idx + 1}`,
        getPlainText: () => text.slice(range.start, range.end),
        getContent: () => {
          if (cachedHtml !== null) return cachedHtml;
          cachedHtml = this._renderTxtSlice(text, range.start, range.end);
          return cachedHtml;
        }
      };
    });

    return {
      metadata: {
        title: this.title,
        author: this.author,
        cover: '',
        size: this.fileBlob ? this.fileBlob.size : 0
      },
      chapters
    };
  }

  _renderTxtSlice(text, start, end) {
    const out = [];
    let pos = start;
    while (pos < end) {
      let nl = text.indexOf('\n', pos);
      if (nl === -1 || nl > end) nl = end;
      let s = pos;
      let e = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      while (s < e && text.charCodeAt(s) <= 32) s++;
      while (e > s && text.charCodeAt(e - 1) <= 32) e--;
      if (e > s) {
        out.push(`<p>${this._escapeHTML(text.slice(s, e))}</p>`);
      }
      pos = nl + 1;
    }
    return out.join('\n');
  }

  _wrapParas(paras) {
    let cached = null;
    return () => {
      if (cached === null) {
        cached = paras.map(p => `<p>${this._escapeHTML(p)}</p>`).join('\n');
      }
      return cached;
    };
  }

  // 2. Markdown 惰性解析（支持圍欄代碼塊、XSS 鏈接過濾、保留連續標題）
  _parseMarkdown(text) {
    const chapters = [];
    const lines = text.split(/\r?\n/);

    let currentChapterTitle = 'Introduction';
    let currentChapterLines = [];
    let chapterIndex = 1;
    let inCodeFence = false;
    let fenceChar = '';

    const pushChapter = (title, chLines) => {
      let cachedHtml = null;
      chapters.push({
        title,
        href: `chapter-${chapterIndex++}`,
        getPlainText: () => chLines.join('\n'),
        getContent: () => {
          if (cachedHtml === null) cachedHtml = this._renderMarkdownLines(chLines);
          return cachedHtml;
        }
      });
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      // 追蹤 ``` 或 ~~~ 代碼塊，防止塊內的 # 注釋觸發誤分章
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (fenceMatch) {
        if (!inCodeFence) {
          inCodeFence = true;
          fenceChar = fenceMatch[1][0];
        } else if (fenceMatch[1][0] === fenceChar) {
          inCodeFence = false;
          fenceChar = '';
        }
        currentChapterLines.push(line);
        continue;
      }

      if (!inCodeFence) {
        const headerMatch = line.match(/^(#{1,3})\s+(.+)$/);
        if (headerMatch) {
          if (currentChapterLines.length > 0) {
            pushChapter(currentChapterTitle, currentChapterLines);
          }
          currentChapterTitle = headerMatch[2].trim();
          currentChapterLines = [line];
          continue;
        }
      }
      currentChapterLines.push(line);
    }

    if (currentChapterLines.length > 0 || chapters.length === 0) {
      pushChapter(currentChapterTitle, currentChapterLines);
    }

    return {
      metadata: {
        title: this.title,
        author: this.author,
        cover: '',
        size: this.fileBlob ? this.fileBlob.size : 0
      },
      chapters
    };
  }

  _compileMarkdown(lines) {
    let cached = null;
    return () => {
      if (cached === null) cached = this._renderMarkdownLines(lines);
      return cached;
    };
  }

  // 輕量級安全 Markdown 轉 HTML 編譯器
  _renderMarkdownLines(lines) {
    const compiledHtml = [];
    let inList = false;
    let inCodeBlock = false;
    let codeFenceChar = '';
    let codeLines = [];

    const parseInline = (text) => {
      // 先提取行內代碼保護其中的 * / _ / [ ] 符號，避免破壞代碼片段
      const codeSlots = [];
      let safe = this._escapeHTML(text).replace(/`([^`]+)`/g, (_, code) => {
        const idx = codeSlots.length;
        codeSlots.push(`<code>${code}</code>`);
        return `\u0000CODE${idx}\u0000`;
      });

      safe = safe
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^\w*])\*([^*\s](?:[^*]*?[^*\s])?)\*(?!\*)/g, '$1<em>$2</em>')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, rawUrl) => {
          const url = rawUrl.trim();
          if (!SAFE_LINK_PROTOCOL_RE.test(url)) return label;
          return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
        });

      if (codeSlots.length > 0) {
        safe = safe.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)]);
      }
      return safe;
    };

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const line = rawLine.trim();

      const fenceMatch = line.match(/^(`{3,}|~{3,})/);
      if (fenceMatch) {
        if (!inCodeBlock) {
          if (inList) { compiledHtml.push('</ul>'); inList = false; }
          inCodeBlock = true;
          codeFenceChar = fenceMatch[1][0];
          codeLines = [];
        } else if (fenceMatch[1][0] === codeFenceChar) {
          compiledHtml.push(`<pre><code>${this._escapeHTML(codeLines.join('\n'))}</code></pre>`);
          inCodeBlock = false;
          codeFenceChar = '';
          codeLines = [];
        } else {
          codeLines.push(rawLine);
        }
        continue;
      }

      if (inCodeBlock) {
        codeLines.push(rawLine);
        continue;
      }

      if (!line) {
        if (inList) {
          compiledHtml.push('</ul>');
          inList = false;
        }
        continue;
      }

      const listMatch = line.match(/^[\-\*]\s+(.+)$/);
      if (listMatch) {
        if (!inList) {
          compiledHtml.push('<ul>');
          inList = true;
        }
        compiledHtml.push(`<li>${parseInline(listMatch[1])}</li>`);
        continue;
      }

      if (inList) {
        compiledHtml.push('</ul>');
        inList = false;
      }

      const headerMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headerMatch) {
        const level = headerMatch[1].length;
        compiledHtml.push(`<h${level}>${parseInline(headerMatch[2])}</h${level}>`);
      } else {
        compiledHtml.push(`<p>${parseInline(line)}</p>`);
      }
    }

    if (inCodeBlock) {
      compiledHtml.push(`<pre><code>${this._escapeHTML(codeLines.join('\n'))}</code></pre>`);
    }
    if (inList) compiledHtml.push('</ul>');

    return compiledHtml.join('\n');
  }

  // 3. FB2 XML 解析（支持 XML encoding 探測如 windows-1251、xlink:href 封面與內聯圖片、安全 DOM 轉換）
  async _parseFB2() {
    const arrayBuffer = await this.fileBlob.arrayBuffer();
    const headBytes = new Uint8Array(arrayBuffer, 0, Math.min(arrayBuffer.byteLength, 256));
    let asciiHead = '';
    for (let i = 0; i < headBytes.length; i++) {
      asciiHead += String.fromCharCode(headBytes[i]);
    }
    const encMatch = asciiHead.match(/<\?xml[^>]+encoding=["']([^"']+)["']/i);
    const declaredEncoding = encMatch ? encMatch[1].trim() : null;
    const xmlText = this._decodeText(arrayBuffer, declaredEncoding);

    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(xmlText, 'text/xml');
    if (xmlDoc.querySelector('parsererror')) {
      throw new Error('Invalid FB2 XML document');
    }

    // 解析元數據
    const titleNode = xmlDoc.querySelector('book-title');
    const title = titleNode ? titleNode.textContent.trim() : this.title;

    const authorNode = xmlDoc.querySelector('author');
    let author = 'Unknown Author';
    if (authorNode) {
      const first = authorNode.querySelector('first-name')?.textContent || '';
      const last = authorNode.querySelector('last-name')?.textContent || '';
      author = `${first} ${last}`.trim() || 'Unknown Author';
    }

    // 預建立 binary Map（避免 CSS selector 注入並支持內聯圖片解析）
    const binaryMap = new Map();
    const binaryNodes = xmlDoc.getElementsByTagName('binary');
    for (let i = 0; i < binaryNodes.length; i++) {
      const bNode = binaryNodes[i];
      const id = bNode.getAttribute('id');
      if (id) {
        const contentType = bNode.getAttribute('content-type') || 'image/jpeg';
        binaryMap.set(id, `data:${contentType};base64,${bNode.textContent.replace(/\s+/g, '')}`);
      }
    }

    const getHref = (imgNode) => {
      if (!imgNode) return '';
      return (
        imgNode.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') ||
        imgNode.getAttribute('l:href') ||
        imgNode.getAttribute('xlink:href') ||
        imgNode.getAttribute('href') ||
        ''
      );
    };

    // 解析封面
    let coverUrl = '';
    const coverImageNode = xmlDoc.querySelector('coverpage image');
    if (coverImageNode) {
      const coverId = getHref(coverImageNode).replace(/^#/, '');
      if (coverId && binaryMap.has(coverId)) {
        coverUrl = binaryMap.get(coverId);
      }
    }

    const convertFb2ElementToHtml = (el) => {
      const serializer = new XMLSerializer();
      const parts = [];
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          const t = child.nodeValue;
          if (t && t.trim()) parts.push(this._escapeHTML(t));
          continue;
        }
        if (child.nodeType !== 1) continue;
        const tag = (child.localName || child.nodeName || '').toLowerCase();
        if (tag === 'title') continue; // 頂層標題已提取為章節名
        if (tag === 'empty-line') {
          parts.push('<br/>');
        } else if (tag === 'image') {
          const imgId = getHref(child).replace(/^#/, '');
          const dataUrl = binaryMap.get(imgId);
          if (dataUrl) parts.push(`<p><img src="${dataUrl}" alt=""/></p>`);
        } else {
          let raw = serializer.serializeToString(child);
          raw = raw
            .replace(/\s+xmlns(?::\w+)?="[^"]*"/g, '')
            .replace(/<empty-line\b[^>]*\/?>(?:<\/empty-line>)?/gi, '<br/>')
            .replace(/<emphasis\b[^>]*>/gi, '<em>')
            .replace(/<\/emphasis>/gi, '</em>')
            .replace(/<image\b[^>]*?(?:(?:l:|xlink:)?href)=["']#?([^"']+)["'][^>]*\/?>(?:<\/image>)?/gi, (_, refId) => {
              const src = binaryMap.get(refId);
              return src ? `<img src="${src}" alt=""/>` : '';
            });
          parts.push(raw);
        }
      }
      return parts.join('\n');
    };

    // 解析章節
    const chapters = [];
    const sections = xmlDoc.querySelectorAll('body > section');

    sections.forEach((section, idx) => {
      let directTitle = null;
      for (let c = section.firstElementChild; c; c = c.nextElementSibling) {
        if ((c.localName || c.nodeName || '').toLowerCase() === 'title') {
          directTitle = c;
          break;
        }
      }
      const chTitle = directTitle ? directTitle.textContent.trim().replace(/\s+/g, ' ') : `Chapter ${idx + 1}`;
      const htmlContent = convertFb2ElementToHtml(section);

      chapters.push({
        title: chTitle || `Chapter ${idx + 1}`,
        href: `chapter-${idx + 1}`,
        getContent: () => htmlContent
      });
    });

    if (chapters.length === 0) {
      const body = xmlDoc.querySelector('body');
      const bodyHtml = body ? convertFb2ElementToHtml(body) : '<p>Empty Book</p>';
      chapters.push({
        title: 'Book Content',
        href: 'chapter-1',
        getContent: () => bodyHtml
      });
    }

    return {
      metadata: {
        title,
        author,
        cover: coverUrl,
        size: this.fileBlob ? this.fileBlob.size : 0
      },
      chapters
    };
  }
}
