// reader/parsers/comic-parser.js
// CBZ 漫畫存檔解析器，支持圖片過濾、自然排序、LRU 緩存與大圖 Object URL 惰性預取

const COMIC_IMG_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif'];
const COMIC_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const COMIC_MAX_CACHED_PAGES = 6;

function detectComicImageMime(uint8, filePath) {
  if (uint8 && uint8.length >= 12) {
    if (uint8[0] === 0x89 && uint8[1] === 0x50 && uint8[2] === 0x4E && uint8[3] === 0x47) return 'image/png';
    if (uint8[0] === 0xFF && uint8[1] === 0xD8 && uint8[2] === 0xFF) return 'image/jpeg';
    if (uint8[0] === 0x47 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x38) return 'image/gif';
    if (uint8[0] === 0x52 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x46 &&
        uint8[8] === 0x57 && uint8[9] === 0x45 && uint8[10] === 0x42 && uint8[11] === 0x50) return 'image/webp';
    if (uint8[0] === 0x42 && uint8[1] === 0x4D) return 'image/bmp';
    if (uint8[4] === 0x66 && uint8[5] === 0x74 && uint8[6] === 0x79 && uint8[7] === 0x70) return 'image/avif';
  }
  const pLower = (filePath || '').toLowerCase();
  if (pLower.endsWith('.png')) return 'image/png';
  if (pLower.endsWith('.webp')) return 'image/webp';
  if (pLower.endsWith('.gif')) return 'image/gif';
  if (pLower.endsWith('.bmp')) return 'image/bmp';
  if (pLower.endsWith('.avif')) return 'image/avif';
  return 'image/jpeg';
}

export class ComicParser {
  constructor(fileBlob) {
    this.fileBlob = fileBlob;
    this.title = (this.fileBlob && this.fileBlob.name) ? this.fileBlob.name.replace(/\.cbz$/i, '') : 'Unknown Comic';
    this.zip = null;
    this.pages = [];
    this.chapters = [];
    this.resourceUrls = [];
    this._urlCache = new Map(); // pageIndex -> objectUrl (LRU ordered)
    this._inflightLoads = new Map(); // pageIndex -> Promise<string>
  }

  async _loadPageUrl(pageIndex, prefetchAdjacent = false) {
    if (this._urlCache.has(pageIndex)) {
      const url = this._urlCache.get(pageIndex);
      // Refresh LRU position
      this._urlCache.delete(pageIndex);
      this._urlCache.set(pageIndex, url);
      if (prefetchAdjacent) this._prefetchAdjacent(pageIndex);
      return url;
    }

    if (this._inflightLoads.has(pageIndex)) {
      return this._inflightLoads.get(pageIndex);
    }

    const filePath = this.pages[pageIndex];
    const promise = (async () => {
      const file = this.zip ? this.zip.file(filePath) : null;
      if (!file) throw new Error(`File not found: ${filePath}`);
      const uint8 = await file.async('uint8array');
      const mime = detectComicImageMime(uint8, filePath);
      const blob = new Blob([uint8], { type: mime });
      const url = URL.createObjectURL(blob);

      // Evict oldest URLs if cache exceeds limit
      while (this._urlCache.size >= COMIC_MAX_CACHED_PAGES) {
        const oldestKey = this._urlCache.keys().next().value;
        const oldestUrl = this._urlCache.get(oldestKey);
        this._urlCache.delete(oldestKey);
        try { URL.revokeObjectURL(oldestUrl); } catch (e) {}
      }
      this._urlCache.set(pageIndex, url);
      return url;
    })();

    this._inflightLoads.set(pageIndex, promise);
    try {
      const url = await promise;
      if (prefetchAdjacent) this._prefetchAdjacent(pageIndex);
      return url;
    } finally {
      this._inflightLoads.delete(pageIndex);
    }
  }

  _prefetchAdjacent(pageIndex) {
    const nextIdx = pageIndex + 1;
    if (nextIdx < this.pages.length && !this._urlCache.has(nextIdx) && !this._inflightLoads.has(nextIdx)) {
      this._loadPageUrl(nextIdx, false).catch(() => {});
    }
  }

  dispose() {
    for (const url of this._urlCache.values()) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    this._urlCache.clear();
    this._inflightLoads.clear();
    this.resourceUrls = [];
  }

  async parse() {
    // 1. 加載 JSZip
    this.zip = await JSZip.loadAsync(this.fileBlob);

    // 2. 過濾並收集所有圖片檔案
    const imageFiles = [];

    this.zip.forEach((relativePath, file) => {
      if (file.dir) return;

      const normalized = relativePath.replace(/\\/g, '/').toLowerCase();
      const basename = normalized.slice(normalized.lastIndexOf('/') + 1);
      // 排除 macOS / Windows 隱藏垃圾文件
      if (normalized.includes('__macosx/') || basename.startsWith('.')) return;

      for (let i = 0; i < COMIC_IMG_EXTENSIONS.length; i++) {
        if (normalized.endsWith(COMIC_IMG_EXTENSIONS[i])) {
          imageFiles.push(relativePath);
          break;
        }
      }
    });

    // 3. 使用預編譯 Intl.Collator 自然排序 (比每次 localeCompare 快 20x+)
    imageFiles.sort(COMIC_COLLATOR.compare);

    this.pages = imageFiles;

    // 4. 將第一頁作為書籍封面
    let coverBlob = null;
    if (this.pages.length > 0) {
      try {
        const coverFile = this.zip.file(this.pages[0]);
        if (coverFile) {
          const uint8 = await coverFile.async('uint8array');
          const mime = detectComicImageMime(uint8, this.pages[0]);
          coverBlob = new Blob([uint8], { type: mime });
        }
      } catch (e) {
        console.warn('Failed to extract CBZ cover:', e);
      }
    }

    // 5. 將每一頁封裝為虛擬章節並賦值到 this.chapters
    const chapters = this.pages.map((filePath, index) => ({
      title: `Page ${index + 1}`,
      href: `page-${index + 1}`,
      pageIndex: index,
      filePath,
      getImageUrl: () => this._loadPageUrl(index, true)
    }));

    this.chapters = chapters;

    return {
      metadata: {
        title: this.title,
        author: 'Unknown Artist',
        cover: coverBlob,
        size: this.fileBlob ? this.fileBlob.size : 0
      },
      chapters: this.chapters,
      pages: this.pages
    };
  }
}
