// reader/parsers/epub-parser.js
// EPUB 電子書解析器，使用 JSZip 並行解壓、O(1) 資源索引、緩存與安全 CSS 隔離

import { getMsg } from '../i18n.js';

const EPUB_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const EPUB_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const EPUB_KNOWN_TAGS = new Set([
  'html', 'body', 'head', 'title', 'link', 'meta', 'style', 'div', 'p', 'span', 'a', 'img', 'image',
  'svg', 'path', 'g', 'br', 'hr', 'em', 'strong', 'i', 'b', 'u', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'code', 'table', 'tr', 'td', 'th', 'tbody', 'thead', 'tfoot', 'col', 'colgroup',
  'ul', 'ol', 'li',
  'tml', 'ml', 'ody', 'dy', 'ead', 'ad', 'itle', 'tle', 'le', 'ink', 'nk', 'eta', 'ta', 'tyle', 'yle',
  'iv', 'pan', 'an', 'mage', 'age', 'ge', 'trong', 'rong', 'ong', 'ng', 'lockquote', 'ockquote',
  'ckquote', 'kquote', 'quote', 'uote', 'ote', 'te', 'able', 'ble', 'foot', 'oot', 'ot', 'row'
]);
const EPUB_SELF_CLOSING_RE = /<([a-zA-Z][\w:-]*)(\s[^>]*?)?\/>/g;
const EPUB_EXTERNAL_URL_RE = /^(?:https?:|data:|blob:|\/\/)/i;
const EPUB_EXTERNAL_LINK_RE = /^(?:https?:|mailto:|tel:|javascript:|\/\/)/i;

export class EpubParser {
  constructor(fileBlob) {
    this.fileBlob = fileBlob;
    this.zip = null;
    this.opfPath = '';
    this.opfDir = '';
    this.metadata = {};
    this.manifest = {}; // id -> { href, mediaType }
    this.spine = [];    // list of manifest ids in reading order
    this.guide = {};    // type -> { href, title }
    this.chapters = []; // list of processed chapters: { title, href, content }
    this.cover = null;
    this.resourceUrls = [];
    this._zipLowerMap = null;
    this._zipBaseMap = null;
    this._imageUrlCache = new Map();
    this._cssUrlCache = new Map();
    this._chapterHtmlCache = new Map();
  }

  dispose() {
    for (const url of this.resourceUrls) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    this.resourceUrls = [];
    this._imageUrlCache.clear();
    this._cssUrlCache.clear();
    this._chapterHtmlCache.clear();
  }

  _ensureZipIndex() {
    if (this._zipLowerMap || !this.zip || !this.zip.files) return;
    const lowerMap = new Map();
    const baseMap = new Map();
    for (const key of Object.keys(this.zip.files)) {
      const entry = this.zip.files[key];
      const lower = key.toLowerCase();
      if (!lowerMap.has(lower)) lowerMap.set(lower, key);
      if (!entry.dir) {
        const slashIdx = lower.lastIndexOf('/');
        const base = slashIdx === -1 ? lower : lower.slice(slashIdx + 1);
        if (base && !baseMap.has(base)) baseMap.set(base, key);
      }
    }
    this._zipLowerMap = lowerMap;
    this._zipBaseMap = baseMap;
  }

  // 主解析函數
  async parse() {
    // 1. 加載 JSZip 並解壓
    this.zip = await JSZip.loadAsync(this.fileBlob);
    this._zipLowerMap = null;
    this._zipBaseMap = null;

    // 2. 獲取 opf 檔案路徑
    this.opfPath = await this._getOpfPath();
    this.opfDir = this._getDirectory(this.opfPath);

    // 3. 讀取並解析 OPF 檔案（使用寬容尋址以支援 URL 編碼與大小寫差異）
    const opfZipRes = this._findZipFile(this.opfPath);
    if (!opfZipRes) throw new Error(`Invalid EPUB: Missing OPF file (${this.opfPath})`);
    this.opfPath = opfZipRes.path;
    this.opfDir = this._getDirectory(this.opfPath);
    const opfText = await opfZipRes.file.async('string');
    this._parseOpf(opfText);

    // 4. 解析封面圖 (Blob) — 復用已讀取的 opfText，惰性評估候選源
    this.cover = await this._getCoverUrl(opfText);

    // 5. 解析目錄 (TOC)
    const tocChapters = await this._parseTOC();

    // 6. 找出所有在 spine 中但沒有出現在目錄 (TOC) 中的文件路徑，將其作為追加章節放入
    const tocCleanHrefs = new Set(tocChapters.map(ch => ch.cleanHref));

    // 建立 spineHrefs O(1) 索引映射表
    const spineIndexMap = new Map();
    let spineOrder = 0;
    for (let i = 0; i < this.spine.length; i++) {
      const item = this.manifest[this.spine[i]];
      if (item && item.href && !spineIndexMap.has(item.href)) {
        spineIndexMap.set(item.href, spineOrder++);
      }
    }

    this.spine.forEach(idref => {
      const item = this.manifest[idref];
      if (item && item.href && !tocCleanHrefs.has(item.href)) {
        let title = getMsg('notes_chapter_title') || 'Notes/Appendix';
        let preserveTitle = false;
        if (this.guide && this.guide.toc && item.href === this.guide.toc.href) {
          title = this.guide.toc.title || 'Table of Contents';
          preserveTitle = true;
        }
        tocChapters.push({
          title,
          href: item.href,
          hash: '',
          cleanHref: item.href,
          hiddenFromTOC: true,
          _preserveTitle: preserveTitle,
          getContent: async () => this.loadChapterContent(item.href)
        });
        tocCleanHrefs.add(item.href);
      }
    });

    // 7. 依照 spine 順序穩定排序（O(C log C)，未匹配 spine 的條目排在末尾而非 index -1）
    tocChapters.sort((a, b) => {
      const idxA = spineIndexMap.has(a.cleanHref) ? spineIndexMap.get(a.cleanHref) : Infinity;
      const idxB = spineIndexMap.has(b.cleanHref) ? spineIndexMap.get(b.cleanHref) : Infinity;
      return idxA - idxB;
    });

    // 8. 對於隱藏章節，繼承前一個章節的標題，使其在頂部標題列中顯示更自然
    for (let i = 0; i < tocChapters.length; i++) {
      if (tocChapters[i].hiddenFromTOC && !tocChapters[i]._preserveTitle) {
        if (i > 0) {
          tocChapters[i].title = tocChapters[i - 1].title;
        } else {
          tocChapters[i].title = this.metadata.title || 'Start';
        }
      }
      delete tocChapters[i]._preserveTitle;
    }

    this.chapters = tocChapters;

    return {
      metadata: {
        title: this.metadata.title || 'Unknown EPUB',
        author: this.metadata.author || 'Unknown Author',
        language: this.metadata.language || '',
        cover: this.cover,
        size: this.fileBlob ? this.fileBlob.size : 0
      },
      chapters: tocChapters,
      manifest: this.manifest,
      opfDir: this.opfDir,
      zip: this.zip
    };
  }

  // 獲取 .opf 文件路徑
  async _getOpfPath() {
    const containerRes = this._findZipFile('META-INF/container.xml');
    if (!containerRes) throw new Error('Invalid EPUB: Missing container.xml');

    const containerText = await containerRes.file.async('string');
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(containerText, 'text/xml');
    if (xmlDoc.querySelector('parsererror')) {
      throw new Error('Invalid EPUB: Malformed container.xml');
    }
    const rootfileNode = xmlDoc.querySelector('rootfile') || xmlDoc.getElementsByTagNameNS('*', 'rootfile')[0];

    if (!rootfileNode) throw new Error('Invalid EPUB: No rootfile node found');
    const fullPath = rootfileNode.getAttribute('full-path');
    if (!fullPath) throw new Error('Invalid EPUB: Missing rootfile full-path');
    return fullPath;
  }

  // 獲取路徑的文件夾部分
  _getDirectory(filePath) {
    if (!filePath) return '';
    const idx = filePath.lastIndexOf('/');
    return idx === -1 ? '' : filePath.slice(0, idx + 1);
  }

  // 解析 OPF（支援自定義 XML 命名空間前綴如 opf: / dc:）
  _parseOpf(opfText) {
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(opfText, 'text/xml');
    if (xmlDoc.querySelector('parsererror')) {
      console.warn('[EpubParser] OPF XML parsererror detected, attempting best-effort parse');
    }

    const firstByLocal = (localName) => {
      const nsNodes = xmlDoc.getElementsByTagNameNS('*', localName);
      if (nsNodes && nsNodes.length > 0) return nsNodes[0];
      return xmlDoc.querySelector(localName);
    };

    const titleNode = firstByLocal('title');
    const creatorNode = firstByLocal('creator');
    const langNode = firstByLocal('language');
    this.metadata.title = titleNode ? titleNode.textContent.trim() : '';
    this.metadata.author = creatorNode ? creatorNode.textContent.trim() : '';
    this.metadata.language = langNode ? langNode.textContent.trim() : '';

    // 解析清單 (Manifest)
    const manifestEl = firstByLocal('manifest');
    const itemNodes = manifestEl
      ? manifestEl.getElementsByTagNameNS('*', 'item')
      : xmlDoc.querySelectorAll('manifest > item');
    for (let i = 0; i < itemNodes.length; i++) {
      const node = itemNodes[i];
      const id = node.getAttribute('id');
      const href = node.getAttribute('href');
      if (!id || !href) continue;
      const mediaType = node.getAttribute('media-type') || '';
      const properties = node.getAttribute('properties') || '';

      this.manifest[id] = {
        id,
        href: this._resolvePath(this.opfDir, href),
        mediaType,
        properties
      };
    }

    // 解析脊骨 (Spine)
    const spineEl = firstByLocal('spine');
    const itemrefNodes = spineEl
      ? spineEl.getElementsByTagNameNS('*', 'itemref')
      : xmlDoc.querySelectorAll('spine > itemref');
    for (let i = 0; i < itemrefNodes.length; i++) {
      const idref = itemrefNodes[i].getAttribute('idref');
      if (idref) this.spine.push(idref);
    }

    // 解析導引 (Guide)
    this.guide = {};
    const guideEl = firstByLocal('guide');
    const refNodes = guideEl
      ? guideEl.getElementsByTagNameNS('*', 'reference')
      : xmlDoc.querySelectorAll('guide > reference');
    for (let i = 0; i < refNodes.length; i++) {
      const node = refNodes[i];
      const type = (node.getAttribute('type') || '').toLowerCase();
      const href = node.getAttribute('href');
      const title = node.getAttribute('title') || '';
      if (type && href) {
        this.guide[type] = {
          href: this._resolvePath(this.opfDir, href),
          title
        };
      }
    }
  }

  // 解析相對路徑 (支援 hash、query 清理與 URL 解碼規範化)
  _resolvePath(baseDir, relativePath) {
    if (!relativePath) return '';
    const hashIdx = relativePath.indexOf('#');
    let pathPart = hashIdx === -1 ? relativePath : relativePath.slice(0, hashIdx);
    const hashPart = hashIdx === -1 ? undefined : relativePath.slice(hashIdx + 1);

    // 移除 query 參數
    const qIdx = pathPart.indexOf('?');
    if (qIdx !== -1) pathPart = pathPart.slice(0, qIdx);

    try { pathPart = decodeURIComponent(pathPart); } catch (e) {}

    const absolute = pathPart.startsWith('/') ? pathPart.slice(1) : (baseDir || '') + pathPart;
    const parts = absolute.split('/');
    const result = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === '.' || part === '') continue;
      if (part === '..') {
        result.pop();
      } else {
        result.push(part);
      }
    }
    const resolvedPath = result.join('/');
    return hashPart !== undefined ? `${resolvedPath}#${hashPart}` : resolvedPath;
  }

  // O(1) 寬容尋找 ZIP 中的檔案（支援 URL 解碼、前綴路徑與大小寫容錯）
  _findZipFile(filePath) {
    if (!filePath || !this.zip) return null;
    let clean = filePath.split('#')[0].split('?')[0].replace(/^\/+/, '');
    try { clean = decodeURIComponent(clean); } catch (e) {}

    // 1. 直接精確匹配
    let f = this.zip.file(clean);
    if (f) return { file: f, path: clean };

    // 2. 加上 opfDir 相對路徑前綴匹配
    if (this.opfDir && !clean.startsWith(this.opfDir)) {
      const withOpf = this._resolvePath(this.opfDir, clean);
      f = this.zip.file(withOpf);
      if (f) return { file: f, path: withOpf };
    }

    // 3. O(1) 不區分大小寫全路徑匹配
    this._ensureZipIndex();
    const lower = clean.toLowerCase();
    const matchKey = this._zipLowerMap ? this._zipLowerMap.get(lower) : null;
    if (matchKey) return { file: this.zip.file(matchKey), path: matchKey };

    // 4. O(1) 純檔名匹配（容忍目錄層級結構變動）
    const slashIdx = lower.lastIndexOf('/');
    const basename = slashIdx === -1 ? lower : lower.slice(slashIdx + 1);
    if (basename && this._zipBaseMap) {
      const baseMatch = this._zipBaseMap.get(basename);
      if (baseMatch) return { file: this.zip.file(baseMatch), path: baseMatch };
    }

    return null;
  }

  // 輔助方法：根據魔數與副檔名精確偵測圖片 MIME
  _detectMimeType(uint8, fallbackPath = '') {
    if (!uint8 || uint8.length < 4) return 'image/jpeg';
    if (uint8[0] === 0xFF && uint8[1] === 0xD8 && uint8[2] === 0xFF) return 'image/jpeg';
    if (uint8[0] === 0x89 && uint8[1] === 0x50 && uint8[2] === 0x4E && uint8[3] === 0x47) return 'image/png';
    if (uint8[0] === 0x47 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x38) return 'image/gif';
    if (uint8.length >= 12 && uint8[0] === 0x52 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x46 &&
        uint8[8] === 0x57 && uint8[9] === 0x45 && uint8[10] === 0x42 && uint8[11] === 0x50) return 'image/webp';
    if (uint8[0] === 0x42 && uint8[1] === 0x4D) return 'image/bmp';
    const lower = (fallbackPath || '').toLowerCase();
    if (lower.endsWith('.svg')) return 'image/svg+xml';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.bmp')) return 'image/bmp';
    return 'image/jpeg';
  }

  _isLikelyImageBytes(uint8, pathStr = '') {
    if (!uint8 || uint8.length < 4) return false;
    // JPEG / PNG / GIF / WebP / BMP
    if (uint8[0] === 0xFF && uint8[1] === 0xD8 && uint8[2] === 0xFF) return true;
    if (uint8[0] === 0x89 && uint8[1] === 0x50 && uint8[2] === 0x4E && uint8[3] === 0x47) return true;
    if (uint8[0] === 0x47 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x38) return true;
    if (uint8.length >= 12 && uint8[0] === 0x52 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x46 &&
        uint8[8] === 0x57 && uint8[9] === 0x45 && uint8[10] === 0x42 && uint8[11] === 0x50) return true;
    if (uint8[0] === 0x42 && uint8[1] === 0x4D) return true;
    if ((pathStr || '').toLowerCase().endsWith('.svg')) return true;
    return false;
  }

  async _tryExtractCoverCandidate(cand) {
    let zipRes = this._findZipFile(cand.href);
    if (!zipRes) return null;

    const isHtml = cand.mediaType === 'application/xhtml+xml' ||
                   cand.mediaType === 'text/html' ||
                   /\.(x?html?)$/i.test(zipRes.path);

    if (isHtml) {
      try {
        const html = await zipRes.file.async('string');
        const imgMatch = html.match(/<image\s+[^>]*(?:xlink:href|href)=["']([^"']+)["']/i) ||
                         html.match(/<img\s+[^>]*src=["']([^"']+)["']/i);
        if (!imgMatch || !imgMatch[1]) return null;
        const htmlDir = this._getDirectory(zipRes.path);
        const resolvedImg = this._resolvePath(htmlDir, imgMatch[1]);
        const subRes = this._findZipFile(resolvedImg);
        if (!subRes) return null;
        zipRes = subRes;
      } catch (e) {
        return null;
      }
    }

    try {
      const uint8 = await zipRes.file.async('uint8array');
      if (uint8 && uint8.length > 50 && this._isLikelyImageBytes(uint8, zipRes.path)) {
        const mimeType = this._detectMimeType(uint8, zipRes.path);
        const blob = new Blob([uint8], { type: mimeType });
        console.log(`[EpubParser] Successfully extracted cover (${mimeType}, ${uint8.length} bytes) from [${cand.source}]: ${zipRes.path}`);
        return blob;
      }
    } catch (e) {}
    return null;
  }

  // 獲取封面圖 (Blob) - 按優先級惰性提取，避免無謂掃描全包
  async _getCoverUrl(opfText = '') {
    try {
      const tried = new Set();
      const tryList = async (list) => {
        for (const cand of list) {
          if (!cand || !cand.href || tried.has(cand.href)) continue;
          tried.add(cand.href);
          const blob = await this._tryExtractCoverCandidate(cand);
          if (blob) return blob;
        }
        return null;
      };

      // 候選 1：EPUB 3 標準 properties="cover-image"
      const tier1 = [];
      for (const item of Object.values(this.manifest)) {
        if (item.properties && item.properties.includes('cover-image')) {
          tier1.push({ href: item.href, mediaType: item.mediaType, source: 'properties:cover-image' });
        }
      }
      let cover = await tryList(tier1);
      if (cover) return cover;

      // 候選 2 & 3：EPUB 2 <meta name="cover"> 與已解析的 guide.cover
      const tier2 = [];
      if (opfText) {
        const metaCoverMatches = opfText.matchAll(/<meta\s+[^>]*(?:name=["']cover["'][^>]*content=["']([^"']+)["']|content=["']([^"']+)["'][^>]*name=["']cover["'])[^>]*>/gi);
        for (const match of metaCoverMatches) {
          const coverRef = match[1] || match[2];
          if (coverRef) {
            if (this.manifest[coverRef]) {
              tier2.push({ href: this.manifest[coverRef].href, mediaType: this.manifest[coverRef].mediaType, source: 'meta:cover:id' });
            } else {
              tier2.push({ href: this._resolvePath(this.opfDir, coverRef), mediaType: '', source: 'meta:cover:path' });
            }
          }
        }
      }
      if (this.guide && this.guide.cover && this.guide.cover.href) {
        tier2.push({ href: this.guide.cover.href, mediaType: '', source: 'guide:reference:cover' });
      }
      cover = await tryList(tier2);
      if (cover) return cover;

      // 候選 4：Manifest 中 ID 或 href 含有 cover 的圖片項
      const tier4 = [];
      for (const [id, item] of Object.entries(this.manifest)) {
        const idLower = (id || item.id || '').toLowerCase();
        const hrefLower = (item.href || '').toLowerCase();
        const isCoverName = idLower.includes('cover') || hrefLower.includes('cover');
        const isImage = (item.mediaType && item.mediaType.startsWith('image/')) || /\.(jpe?g|png|webp|gif|bmp|svg)$/i.test(item.href || '');
        if (isCoverName && isImage) {
          tier4.push({ href: item.href, mediaType: item.mediaType, source: 'manifest:cover-image' });
        }
      }
      cover = await tryList(tier4);
      if (cover) return cover;

      // 候選 5：僅當前 4 級均失敗時，才掃描 zip 包中含 cover 的圖片檔案（使用 Intl.Collator 排序）
      const zipCoverFiles = Object.keys(this.zip.files).filter(k =>
        !this.zip.files[k].dir &&
        !k.includes('__MACOSX') &&
        k.toLowerCase().includes('cover') &&
        /\.(jpe?g|png|webp|gif|bmp)$/i.test(k)
      );
      zipCoverFiles.sort(EPUB_COLLATOR.compare);
      cover = await tryList(zipCoverFiles.map(zf => ({ href: zf, mediaType: '', source: 'zip:cover-search' })));
      if (cover) return cover;

      // 候選 6：兜底尋找 Manifest 中的第一張圖片
      for (const item of Object.values(this.manifest)) {
        if ((item.mediaType && item.mediaType.startsWith('image/')) || /\.(jpe?g|png|webp|gif|bmp)$/i.test(item.href || '')) {
          cover = await tryList([{ href: item.href, mediaType: item.mediaType, source: 'manifest:first-image' }]);
          if (cover) return cover;
          break;
        }
      }
    } catch (e) {
      console.warn('Failed to parse cover image:', e);
    }
    return null;
  }

  // 檢驗 TOC 清單是否存在嚴重退化/損壞
  _isTocDegraded(list) {
    if (!list || list.length < 4) return false;
    let plainCount = 0;
    const plainMap = new Map();
    list.forEach(item => {
      if (!item.href.includes('#')) {
        plainCount++;
        const clean = item.href;
        plainMap.set(clean, (plainMap.get(clean) || 0) + 1);
      }
    });
    let duplicates = 0;
    plainMap.forEach(count => {
      if (count > 1) duplicates += (count - 1);
    });
    return plainCount > 0 && duplicates >= 3 && (duplicates / plainCount) > 0.2;
  }

  _expandSelfClosingNonVoidTags(htmlText) {
    return htmlText.replace(EPUB_SELF_CLOSING_RE, (match, tag, attrs) => {
      if (EPUB_VOID_TAGS.has(tag.toLowerCase())) return match;
      return `<${tag}${attrs || ''}></${tag}>`;
    });
  }

  // 解析 HTML / XHTML 格式目錄
  async _parseHtmlToc(htmlHref) {
    if (!htmlHref) return [];
    try {
      const zipRes = this._findZipFile(htmlHref);
      if (!zipRes) return [];
      let navText = await zipRes.file.async('string');
      navText = this._expandSelfClosingNonVoidTags(navText);
      const parser = new DOMParser();
      const doc = parser.parseFromString(navText, 'text/html');

      // 優先定位 epub:type="toc" 或 role="doc-toc" 的 <nav>，避免混入 page-list 與 landmarks
      const allNavs = Array.from(doc.querySelectorAll('nav'));
      let tocNav = allNavs.find(nav => {
        const epubType = (nav.getAttribute('epub:type') || nav.getAttribute('type') || '').toLowerCase();
        const role = (nav.getAttribute('role') || '').toLowerCase();
        return /\btoc\b/.test(epubType) || role === 'doc-toc';
      });
      let navLinks = tocNav ? tocNav.querySelectorAll('a') : [];
      if (navLinks.length === 0 && allNavs.length > 0) {
        navLinks = allNavs[0].querySelectorAll('a');
      }
      if (navLinks.length === 0) {
        navLinks = doc.querySelectorAll('a');
      }

      const list = [];
      const baseDir = this._getDirectory(zipRes.path);
      navLinks.forEach(link => {
        const hrefAttr = (link.getAttribute('href') || '').trim();
        if (!hrefAttr || hrefAttr === '#') return;
        if (EPUB_EXTERNAL_LINK_RE.test(hrefAttr)) return;
        const title = link.textContent.trim();
        if (!title) return;
        const resolvedHref = hrefAttr.startsWith('#')
          ? `${zipRes.path}${hrefAttr}`
          : this._resolvePath(baseDir, hrefAttr);

        let depth = 0;
        let parent = link.parentElement;
        while (parent && parent.tagName.toLowerCase() !== 'nav' && parent.tagName.toLowerCase() !== 'body' && parent.tagName.toLowerCase() !== 'html') {
          const tagName = parent.tagName.toLowerCase();
          if (tagName === 'ol' || tagName === 'ul') {
            depth++;
          }
          parent = parent.parentElement;
        }
        const finalDepth = Math.max(0, depth - 1);
        list.push({ title, href: resolvedHref, depth: finalDepth });
      });
      return list;
    } catch (e) {
      console.warn('HTML TOC parsing failed for', htmlHref, e);
      return [];
    }
  }

  // 解析 EPUB 2 的 NCX 目錄
  async _parseNcx(ncxHref) {
    if (!ncxHref) return [];
    try {
      const zipRes = this._findZipFile(ncxHref);
      if (!zipRes) return [];
      const ncxText = await zipRes.file.async('string');
      const parser = new DOMParser();
      const xmlDoc = parser.parseFromString(ncxText, 'text/xml');
      if (xmlDoc.querySelector('parsererror')) {
        console.warn('[EpubParser] NCX XML parsererror for', ncxHref);
      }

      let navPoints = Array.from(xmlDoc.getElementsByTagNameNS('*', 'navPoint'));
      if (navPoints.length === 0) {
        navPoints = Array.from(xmlDoc.getElementsByTagNameNS('*', 'navpoint'));
      }
      if (navPoints.length === 0) {
        navPoints = Array.from(xmlDoc.querySelectorAll('navPoint, navpoint'));
      }

      const list = [];
      const baseDir = this._getDirectory(zipRes.path);
      navPoints.forEach(point => {
        // 優先取直接子元素 navLabel 與 content，避免誤讀嵌套子 navPoint 的節點
        let directLabel = null;
        let directContent = null;
        for (let c = point.firstElementChild; c; c = c.nextElementSibling) {
          const local = (c.localName || c.tagName || '').toLowerCase();
          if (local === 'navlabel' && !directLabel) directLabel = c;
          else if (local === 'content' && !directContent) directContent = c;
        }

        let title = '';
        if (directLabel) {
          const texts = directLabel.getElementsByTagNameNS('*', 'text');
          title = (texts.length > 0 ? texts[0].textContent : directLabel.textContent).trim();
        }

        const src = directContent ? directContent.getAttribute('src') : null;
        if (title && src) {
          const resolvedHref = this._resolvePath(baseDir, src);

          let depth = 0;
          let parent = point.parentElement;
          while (parent) {
            const pTagName = (parent.localName || parent.tagName || '').toLowerCase();
            if (pTagName === 'navpoint') depth++;
            parent = parent.parentElement;
          }
          list.push({ title, href: resolvedHref, depth });
        }
      });
      return list;
    } catch (e) {
      console.warn('EPUB 2 NCX parsing failed for', ncxHref, e);
      return [];
    }
  }

  // 解析 TOC 目錄
  async _parseTOC() {
    const navItem = Object.values(this.manifest).find(item => item.properties && item.properties.includes('nav'));
    let ncxItem = Object.values(this.manifest).find(item => item.mediaType === 'application/x-dtbncx+xml');
    const guideTocHref = this.guide && this.guide.toc ? this.guide.toc.href : null;

    if (!ncxItem) {
      ncxItem = Object.entries(this.manifest).find(([id, item]) =>
        id.toLowerCase().includes('ncx') ||
        (item.href && item.href.toLowerCase().includes('.ncx'))
      )?.[1];
    }

    const fallbackHtmlItem = Object.entries(this.manifest).find(([id, item]) =>
      id.toLowerCase().includes('nav') ||
      id.toLowerCase().includes('toc') ||
      (item.href && (item.href.toLowerCase().includes('nav.xhtml') || item.href.toLowerCase().includes('toc.xhtml') || item.href.toLowerCase().includes('nav.html') || item.href.toLowerCase().includes('toc.html')))
    )?.[1];

    let tocList = [];

    if (navItem) {
      const navList = await this._parseHtmlToc(navItem.href);
      if (navList.length > 0 && !this._isTocDegraded(navList)) {
        tocList = navList;
      }
    }

    if (tocList.length === 0 && ncxItem) {
      const ncxList = await this._parseNcx(ncxItem.href);
      if (ncxList.length > 0) {
        if (!this._isTocDegraded(ncxList)) {
          tocList = ncxList;
        } else {
          console.warn('[EpubParser] NCX TOC appears degraded with excessive duplicate target files. Checking Guide/HTML TOC candidates...');
          const altHref = guideTocHref || fallbackHtmlItem?.href;
          if (altHref) {
            const altList = await this._parseHtmlToc(altHref);
            if (altList.length > 0 && !this._isTocDegraded(altList)) {
              console.log(`[EpubParser] Successfully recovered TOC using Guide/HTML TOC (${altList.length} items) from ${altHref}`);
              tocList = altList;
            }
          }
          if (tocList.length === 0) tocList = ncxList;
        }
      }
    }

    if (tocList.length === 0 && guideTocHref) {
      const guideList = await this._parseHtmlToc(guideTocHref);
      if (guideList.length > 0) tocList = guideList;
    }

    if (tocList.length === 0 && fallbackHtmlItem) {
      const fallbackList = await this._parseHtmlToc(fallbackHtmlItem.href);
      if (fallbackList.length > 0) tocList = fallbackList;
    }

    if (tocList.length === 0) {
      this.spine.forEach((id, index) => {
        const item = this.manifest[id];
        if (item) {
          tocList.push({
            title: `Chapter ${index + 1}`,
            href: item.href,
            depth: 0
          });
        }
      });
    }

    return tocList.map(ch => {
      const [cleanHref, hash] = ch.href.split('#');
      return {
        title: ch.title,
        href: ch.href,
        hash: hash || '',
        cleanHref,
        depth: ch.depth || 0,
        getContent: async () => this.loadChapterContent(cleanHref)
      };
    });
  }

  async _getCachedAssetUrl(zipPath) {
    const zipRes = this._findZipFile(zipPath);
    if (!zipRes) return null;
    if (this._imageUrlCache.has(zipRes.path)) {
      return this._imageUrlCache.get(zipRes.path);
    }
    const uint8 = await zipRes.file.async('uint8array');
    const mime = this._detectMimeType(uint8, zipRes.path);
    const url = URL.createObjectURL(new Blob([uint8], { type: mime }));
    this.resourceUrls.push(url);
    this._imageUrlCache.set(zipRes.path, url);
    return url;
  }

  async _getCachedCssUrl(zipPath) {
    const zipRes = this._findZipFile(zipPath);
    if (!zipRes) return null;
    if (this._cssUrlCache.has(zipRes.path)) {
      return this._cssUrlCache.get(zipRes.path);
    }
    let cssText = await zipRes.file.async('string');
    // 重寫 CSS 內部的相對 url(...)（例如背景圖、內嵌字體）
    const cssDir = this._getDirectory(zipRes.path);
    const urlMatches = [...cssText.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)];
    if (urlMatches.length > 0) {
      const replacements = new Map();
      await Promise.all(urlMatches.map(async (m) => {
        const rawRef = m[2].trim();
        if (!rawRef || EPUB_EXTERNAL_URL_RE.test(rawRef) || replacements.has(rawRef)) return;
        const resolved = this._resolvePath(cssDir, rawRef);
        const assetRes = this._findZipFile(resolved);
        if (!assetRes) return;
        try {
          if (this._imageUrlCache.has(assetRes.path)) {
            replacements.set(rawRef, this._imageUrlCache.get(assetRes.path));
          } else {
            const blob = await assetRes.file.async('blob');
            const blobUrl = URL.createObjectURL(blob);
            this.resourceUrls.push(blobUrl);
            this._imageUrlCache.set(assetRes.path, blobUrl);
            replacements.set(rawRef, blobUrl);
          }
        } catch (e) {}
      }));
      if (replacements.size > 0) {
        cssText = cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, ref) => {
          const hit = replacements.get(ref.trim());
          return hit ? `url("${hit}")` : full;
        });
      }
    }
    const scopedCss = this._scopeCSS(cssText, '.book-content');
    const cssBlob = new Blob([scopedCss], { type: 'text/css' });
    const cssUrl = URL.createObjectURL(cssBlob);
    this.resourceUrls.push(cssUrl);
    this._cssUrlCache.set(zipRes.path, cssUrl);
    return cssUrl;
  }

  // 讀取某個章節內容並並行替換資源引用為已緩存的 Object URL
  async loadChapterContent(cleanHref) {
    if (!this.resourceUrls) this.resourceUrls = [];

    const chapterZipRes = this._findZipFile(cleanHref);
    if (!chapterZipRes) return `<p style="color:red;">Error: Chapter file not found (${cleanHref})</p>`;

    const canonicalHref = chapterZipRes.path;
    if (this._chapterHtmlCache.has(canonicalHref)) {
      return this._chapterHtmlCache.get(canonicalHref);
    }

    let htmlText = await chapterZipRes.file.async('string');
    // 修復 XHTML 自閉合非空標籤（如 <script/>, <title/>, <a id="x"/>），避免 text/html 吞噬整章內容
    htmlText = this._expandSelfClosingNonVoidTags(htmlText);

    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlText, 'text/html');
    const baseDir = this._getDirectory(canonicalHref);

    // 1. 並行解壓並緩存所有圖片
    const images = Array.from(doc.querySelectorAll('img, image'));
    const imgTasks = images.map(async (img) => {
      const srcAttr = img.getAttribute('src') || img.getAttribute('xlink:href') || img.getAttribute('href');
      if (!srcAttr || EPUB_EXTERNAL_URL_RE.test(srcAttr)) return;
      const absoluteImgPath = this._resolvePath(baseDir, srcAttr);
      try {
        const imgUrl = await this._getCachedAssetUrl(absoluteImgPath);
        if (imgUrl) {
          if (img.tagName.toLowerCase() === 'image') {
            img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', imgUrl);
            img.setAttribute('href', imgUrl);
            img.setAttribute('xlink:href', imgUrl);
          } else {
            img.setAttribute('src', imgUrl);
          }
        }
      } catch (e) {
        console.error('Failed to load image:', absoluteImgPath, e);
      }
    });

    // 2. 並行解壓並緩存所有 CSS 樣式表
    const stylesheets = Array.from(doc.querySelectorAll('link[rel="stylesheet"]'));
    const cssTasks = stylesheets.map(async (link) => {
      const href = link.getAttribute('href');
      if (!href || EPUB_EXTERNAL_URL_RE.test(href)) return;
      const absoluteCssPath = this._resolvePath(baseDir, href);
      try {
        const cssUrl = await this._getCachedCssUrl(absoluteCssPath);
        if (cssUrl) {
          link.setAttribute('href', cssUrl);
        } else {
          link.remove(); // 移除 zip 中不存在的失效樣式表，避免產生 404
        }
      } catch (e) {
        console.error('Failed to load stylesheet:', absoluteCssPath, e);
        link.remove();
      }
    });

    await Promise.all([...imgTasks, ...cssTasks]);

    // 3. 獲取主體內容
    const body = doc.querySelector('body');
    if (!body) return htmlText;

    // 將章節內部跳轉 a 標籤轉換為自定義跳轉屬性
    const links = doc.querySelectorAll('a');
    links.forEach(a => {
      const href = (a.getAttribute('href') || '').trim();
      if (href && !EPUB_EXTERNAL_LINK_RE.test(href)) {
        const resolvedLink = href.startsWith('#')
          ? canonicalHref + href
          : this._resolvePath(baseDir, href);
        a.setAttribute('data-epub-href', resolvedLink);
        a.removeAttribute('href');
        a.style.cursor = 'pointer';
        a.style.textDecoration = 'underline';
      }
    });

    // 提取並隔離所有樣式標籤
    const styleElements = doc.querySelectorAll('link[rel="stylesheet"], style');
    let stylesHtml = '';
    styleElements.forEach(style => {
      const tag = style.tagName.toLowerCase();
      if (tag === 'style') {
        const scopedCssText = this._scopeCSS(style.textContent, '.book-content');
        if (scopedCssText) stylesHtml += `<style>${scopedCssText}</style>\n`;
        style.remove();
      } else if (tag === 'link') {
        stylesHtml += style.outerHTML + '\n';
        style.remove();
      }
    });

    const finalHtml = stylesHtml + body.innerHTML;
    this._chapterHtmlCache.set(canonicalHref, finalHtml);
    return finalHtml;
  }

  // 安全 CSS 隔離助手：正確處理選擇器前綴、逗號組合、:root 以及 @font-face/@keyframes 提升
  _scopeCSS(cssText, scopeSelector = '.book-content') {
    if (!cssText) return '';

    // 1. 移除註釋與 @charset / @import
    let cleanCss = cssText
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@charset\s+[^;]+;/gi, '')
      .replace(/@import\s+[^;]+;/gi, '');

    // 2. 提取必須位於頂層的 @font-face 與 @keyframes，避免被包進 @scope 而失效
    const hoistedRules = [];
    cleanCss = cleanCss.replace(/@font-face\s*\{[^{}]*\}/gi, (m) => {
      hoistedRules.push(m);
      return '';
    });
    cleanCss = cleanCss.replace(/@(?:-webkit-)?keyframes\s+[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi, (m) => {
      hoistedRules.push(m);
      return '';
    });

    // 3. 逐規則處理選擇器，僅替換獨立的 html / body / :root 選擇器（絕不破壞 .body-text、#html-wrap 或 url(body.png)）
    const rootTokenRe = /(^|[\s>+~,(])(?:html|body|:root)(?=$|[\s>+~,.#:\[),])/gi;
    const scopedBody = cleanCss.replace(/([^{}@]+)\{([^{}]*)\}/g, (match, rawSelectors, rawDecls) => {
      const selParts = rawSelectors.split(',').map(s => s.trim()).filter(Boolean);
      if (selParts.length === 0) return match;

      let targetsRootDirectly = false;
      const rewrittenSelectors = selParts.map(sel => {
        const replaced = sel.replace(rootTokenRe, (_, prefix) => `${prefix}${scopeSelector}`);
        if (replaced.trim() === scopeSelector) {
          targetsRootDirectly = true;
        }
        return replaced;
      });

      let decls = rawDecls;
      if (targetsRootDirectly) {
        const keptDecls = rawDecls
          .split(';')
          .map(decl => {
            const trimmed = decl.trim();
            if (!trimmed) return '';
            const colonIdx = trimmed.indexOf(':');
            if (colonIdx === -1) return trimmed;
            const propName = trimmed.slice(0, colonIdx).trim().toLowerCase();
            if (propName.startsWith('margin') || propName.startsWith('padding')) return '';
            return trimmed;
          })
          .filter(Boolean);
        decls = keptDecls.length > 0 ? keptDecls.join('; ') + ';' : '';
      }

      return `${rewrittenSelectors.join(', ')} { ${decls} }`;
    });

    const hoistedStr = hoistedRules.length > 0 ? hoistedRules.join('\n') + '\n' : '';
    return `${hoistedStr}@scope (${scopeSelector}) {\n${scopedBody}\n}`;
  }

  _cleanMalformedTagFragments(html) {
    if (!html) return '';
    let cleaned = html.trim();

    const firstOpen = cleaned.indexOf('<');
    const firstClose = cleaned.indexOf('>');
    if (firstClose > -1 && (firstOpen === -1 || firstClose < firstOpen)) {
      if (firstClose < 100) {
        const fragment = cleaned.substring(0, firstClose).trim().toLowerCase();
        let normFrag = fragment;
        if (normFrag.endsWith('/')) {
          normFrag = normFrag.substring(0, normFrag.length - 1).trim();
        } else if (normFrag.startsWith('/')) {
          normFrag = normFrag.substring(1).trim();
        }

        const isTag = (
          fragment === '' ||
          fragment.indexOf('=') > -1 ||
          EPUB_KNOWN_TAGS.has(normFrag)
        );
        if (isTag) {
          cleaned = cleaned.substring(firstClose + 1).trim();
        }
      }
    }

    const lastOpen = cleaned.lastIndexOf('<');
    const lastClose = cleaned.lastIndexOf('>');
    if (lastOpen > -1 && lastOpen > lastClose) {
      const fragment = cleaned.substring(lastOpen);
      if (fragment === '<' || (fragment.length > 1 && /^[a-zA-Z/!?]/.test(fragment.charAt(1)))) {
        cleaned = cleaned.substring(0, lastOpen).trim();
      }
    }

    return cleaned;
  }
}
