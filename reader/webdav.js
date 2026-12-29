// reader/webdav.js
// 跨平台 WebDAV 客户端驱动（目录缓存、乐观 PUT、安全 404/超时处理、扩展大文件直连流式传输）

const MINIMAL_PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:displayname/><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/>' +
  '</d:prop></d:propfind>';

function decodeXmlEntities(str) {
  if (!str || !str.includes('&')) return str;
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const target = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target) return headers[k];
  }
  return null;
}

export class WebDAVClient {
  constructor(options = {}) {
    let rawEndpoint = (options.endpoint || '').trim().replace(/\/+$/, '');
    let username = (options.username || '').trim();
    let password = (options.password || '').trim();

    // 智能提取：若用户在 endpoint 中直接输入了凭据 (如 https://user:pass@example.com/dav)
    if (rawEndpoint.includes('@')) {
      try {
        const u = new URL(rawEndpoint);
        if (u.username && !username) username = decodeURIComponent(u.username);
        if (u.password && !password) password = decodeURIComponent(u.password);
        u.username = '';
        u.password = '';
        rawEndpoint = u.toString().replace(/\/+$/, '');
      } catch (_) {}
    }

    this.endpoint = rawEndpoint;
    this.username = username;
    this.password = password;
    this.remotePath = this._normalizeRemotePath(options.remotePath || '/EdgeReader');
    this.timeout = options.timeout || 30000;
    this._ensuredDirs = new Set(); // 已确认存在的远端目录缓存，消除重复 PROPFIND 风暴

    // 智能去重：若 endpoint 末尾已经包含了 remotePath，防止形成 /EdgeReader/EdgeReader 双重路径
    if (this.remotePath && this.remotePath !== '/' && this.endpoint.endsWith(this.remotePath)) {
      this.endpoint = this.endpoint.slice(0, -this.remotePath.length).replace(/\/+$/, '');
    }
  }

  // 人性化格式化 HTTP 错误提示，精准定位 401/403 认证与权限问题
  _formatHttpError(action, relativePath, status, statusText = '') {
    if (status === 401 || status === 403) {
      const typeStr = status === 401 ? '401 Unauthorized' : '403 Forbidden';
      return `WebDAV 认证失败或访问受限 (HTTP ${typeStr}): 无法执行 ${action} ${relativePath}。\n` +
        `【排查建议】\n` +
        `1. 请检查 WebDAV 用户名与密码是否正确（注意区分大小写，避免前后多出空格）；\n` +
        `2. 若您的云盘服务（如 Nextcloud、坚果云、群晖等）开启了双因素认证(2FA)，必须使用专属「应用令牌 / App Password」代替网页登录密码；\n` +
        `3. 若使用的是公共只读分享或访客账户，由于只读权限允许下载却禁止上传，写入时会触发 401/403，请更换为具有完整读写权限的账号；\n` +
        `4. 若服务器配置了 HTTP 强制跳转 HTTPS，请直接将服务地址协议修改为 https://。`;
    }
    if (status === 404) {
      return `WebDAV 路径不存在 (HTTP 404 Not Found): ${relativePath}`;
    }
    return `WebDAV ${action} ${relativePath} failed with status ${status}: ${statusText || ''}`;
  }

  // 规范化远端根路径，确保以 / 开头，保留单 '/'
  _normalizeRemotePath(p) {
    if (!p) return '/EdgeReader';
    let clean = p.trim().replace(/\\/g, '/');
    if (!clean.startsWith('/')) clean = '/' + clean;
    clean = clean.replace(/\/+$/, '');
    return clean || '/';
  }

  // 构造 HTTP Authorization 请求头（安全 UTF-8 编码）
  _getAuthHeader() {
    if (!this.username && !this.password) return null;
    const cred = `${this.username}:${this.password}`;
    try {
      if (typeof TextEncoder !== 'undefined') {
        const utf8Bytes = new TextEncoder().encode(cred);
        let binaryStr = '';
        const CHUNK = 32768;
        for (let i = 0; i < utf8Bytes.length; i += CHUNK) {
          binaryStr += String.fromCharCode.apply(null, utf8Bytes.subarray(i, i + CHUNK));
        }
        return `Basic ${btoa(binaryStr)}`;
      }
      const b64 = (typeof btoa === 'function')
        ? btoa(unescape(encodeURIComponent(cred)))
        : Buffer.from(cred).toString('base64');
      return `Basic ${b64}`;
    } catch (e) {
      console.log('[WebDAV] Failed to encode credentials:', e);
      return null;
    }
  }

  // 拼接并对 URL 路径进行安全编码（保留 / 分隔符）
  buildUrl(relativePath = '') {
    let combined = this.remotePath === '/' ? '' : this.remotePath;
    if (relativePath) {
      const rel = relativePath.startsWith('/') ? relativePath : '/' + relativePath;
      combined += rel;
    }
    if (!combined) combined = '/';
    const segments = combined.split('/').map(seg => encodeURIComponent(seg));
    const encodedPath = segments.join('/');
    return `${this.endpoint}${encodedPath}`;
  }

  _isCapacitorNative() {
    return Boolean(typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp);
  }

  _isExtensionEnv() {
    return typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.sendMessage && chrome.runtime.id);
  }

  // 统一底层 HTTP 发送请求
  async request({ url, method = 'GET', headers = {}, body = null, responseType = 'text', timeout = null }) {
    const finalHeaders = { ...headers };
    const auth = this._getAuthHeader();
    if (auth && !finalHeaders['Authorization']) {
      finalHeaders['Authorization'] = auth;
    }

    const effectiveTimeout = timeout || this.timeout;

    // 1. Capacitor 原生环境
    if (this._isCapacitorNative()) {
      if (body instanceof Blob && body.size > 5 * 1024 * 1024 && typeof window.CapacitorWebFetch === 'function') {
        try {
          const streamRes = await this._requestFetch({
            url,
            method,
            headers: finalHeaders,
            body,
            responseType,
            timeout: effectiveTimeout,
            fetchFn: window.CapacitorWebFetch
          });
          // 只要收到了有效 HTTP 响应（包含 401/403/404/413/500），绝不降级重复 Base64 上传大文件
          if (streamRes && typeof streamRes.status === 'number' && streamRes.status > 0) {
            return streamRes;
          }
        } catch (streamErr) {
          // 仅网络/CORS 异常才降级到 CapacitorHttp
        }
      }
      return this._requestCapacitor({ url, method, headers: finalHeaders, body, responseType, timeout: effectiveTimeout });
    }

    // 2. Chrome / Edge 扩展环境
    if (this._isExtensionEnv()) {
      // 超大二进制(>15MB)在扩展页直接流式 fetch（拥有 <all_urls> 权限），彻底规避 Chrome 64 MiB IPC 上限与 4x 内存膨胀
      const isLargeBinaryUpload = (body instanceof Blob && body.size > 15 * 1024 * 1024) ||
                                  (body instanceof ArrayBuffer && body.byteLength > 15 * 1024 * 1024) ||
                                  (ArrayBuffer.isView(body) && body.byteLength > 15 * 1024 * 1024);
      if (isLargeBinaryUpload && typeof fetch === 'function') {
        try {
          return await this._requestFetch({ url, method, headers: finalHeaders, body, responseType, timeout: effectiveTimeout });
        } catch (_) {}
      }

      try {
        return await this._requestExtension({ url, method, headers: finalHeaders, body, responseType, timeout: effectiveTimeout });
      } catch (extErr) {
        if (extErr && extErr.isChannelError) {
          return this._requestFetch({ url, method, headers: finalHeaders, body, responseType, timeout: effectiveTimeout });
        }
        throw extErr;
      }
    }

    // 3. 浏览器标准 fetch（纯 Web / PWA / Node）
    return this._requestFetch({ url, method, headers: finalHeaders, body, responseType, timeout: effectiveTimeout });
  }

  _bytesToBase64(bytes) {
    let bin = '';
    const CHUNK = 32768;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  // Chrome 扩展 Service Worker 代理通道
  async _requestExtension({ url, method, headers, body, responseType, timeout = null }) {
    let bodyBase64 = null;
    if (body !== null && method !== 'GET' && method !== 'HEAD') {
      if (body instanceof Blob) {
        bodyBase64 = await this._blobToBase64(body);
      } else if (typeof body === 'string') {
        bodyBase64 = this._bytesToBase64(new TextEncoder().encode(body));
      } else if (ArrayBuffer.isView(body)) {
        bodyBase64 = this._bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      } else if (body instanceof ArrayBuffer) {
        bodyBase64 = this._bytesToBase64(new Uint8Array(body));
      }
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const timeoutErr = new Error(`WebDAV request timeout (${timeout || this.timeout}ms) for ${method} ${url}`);
        timeoutErr.isChannelError = false;
        reject(timeoutErr);
      }, timeout || this.timeout);

      try {
        chrome.runtime.sendMessage({
          action: 'webdavRequest',
          url,
          method,
          headers,
          bodyBase64,
          responseType
        }, (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            const channelErr = new Error(chrome.runtime.lastError.message || 'Extension messaging channel error');
            channelErr.isChannelError = true;
            reject(channelErr);
            return;
          }
          if (!res || !res.success) {
            const reqError = new Error(res ? res.error : 'WebDAV network request failed');
            reqError.isChannelError = false;
            reject(reqError);
            return;
          }

          let resultData = res.data;
          if (res.ok && (responseType === 'blob' || responseType === 'arraybuffer') && res.dataBase64) {
            const bytes = this._base64ToUint8Array(res.dataBase64);
            if (responseType === 'blob') {
              const mime = getHeaderCaseInsensitive(res.headers, 'content-type') || 'application/octet-stream';
              resultData = new Blob([bytes], { type: mime });
            } else {
              resultData = bytes.buffer;
            }
          }

          resolve({
            status: res.status,
            statusText: res.statusText || String(res.status),
            headers: res.headers || {},
            data: resultData,
            ok: res.ok
          });
        });
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err.isChannelError = true;
        reject(err);
      }
    });
  }

  async _requestFetch({ url, method, headers, body, responseType, timeout = null, fetchFn = null }) {
    const activeFetch = fetchFn || (typeof fetch !== 'undefined' ? fetch : null);
    if (!activeFetch) throw new Error('No fetch implementation available');

    const effectiveTimeout = timeout || this.timeout;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), effectiveTimeout) : null;

    try {
      const fetchOptions = {
        method,
        headers,
        credentials: 'omit',
        signal: controller ? controller.signal : undefined
      };

      if (body !== null && method !== 'GET' && method !== 'HEAD') {
        fetchOptions.body = body;
      }

      let res = await activeFetch(url, fetchOptions);

      // HTTP -> HTTPS 401 自动升级重试
      if (res.status === 401 && url.startsWith('http://')) {
        const httpsUrl = 'https://' + url.slice(7);
        try {
          const retryRes = await activeFetch(httpsUrl, fetchOptions);
          if (retryRes && (retryRes.ok || retryRes.status !== 401)) {
            res = retryRes;
            if (this.endpoint.startsWith('http://')) {
              this.endpoint = 'https://' + this.endpoint.slice(7);
            }
          }
        } catch (_) {}
      }

      // 仅在 2xx/207 成功响应时按目标类型解析，防止 404/401/500 HTML 触发 res.json() SyntaxError
      let data = null;
      const isSuccess = res.ok || res.status === 207;
      if (isSuccess) {
        if (responseType === 'json') {
          const txt = await res.text();
          data = txt ? JSON.parse(txt) : null;
        } else if (responseType === 'blob') {
          data = await res.blob();
        } else if (responseType === 'arraybuffer') {
          data = await res.arrayBuffer();
        } else {
          data = await res.text();
        }
      } else {
        // 消费并丢弃错误响应体以复用连接
        try { await res.text(); } catch (_) {}
      }

      return {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
        data,
        ok: res.ok
      };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(`WebDAV request timeout (${effectiveTimeout}ms) for ${method} ${url}`);
      }
      throw err;
    } finally {
      // 超时计时器持续覆盖到响应体完全读取完毕，防止大文件下载半途假死永不释放锁
      if (timer) clearTimeout(timer);
    }
  }

  // 高性能低内存 Blob -> Base64 转换
  async _blobToBase64(blob) {
    if (typeof FileReader !== 'undefined') {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = reader.result;
          if (typeof res === 'string') {
            const commaIdx = res.indexOf(',');
            resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
          } else {
            resolve('');
          }
        };
        reader.onerror = (e) => reject(reader.error || e);
        reader.readAsDataURL(blob);
      });
    }

    const arrayBuf = await blob.arrayBuffer();
    return this._bytesToBase64(new Uint8Array(arrayBuf));
  }

  _base64ToUint8Array(base64Str) {
    const binary = atob(base64Str);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  _base64ToBlob(base64Str, mimeType = 'application/octet-stream') {
    const bytes = this._base64ToUint8Array(base64Str);
    return new Blob([bytes], { type: mimeType });
  }

  async _requestCapacitor({ url, method, headers, body, responseType, timeout = null }) {
    const CapHttp = window.Capacitor.Plugins.CapacitorHttp;
    const effectiveTimeout = timeout || this.timeout;

    let payloadData = body;
    let dataType = undefined;

    if (body instanceof Blob) {
      payloadData = await this._blobToBase64(body);
      dataType = 'file';
      headers['Content-Type'] = headers['Content-Type'] || body.type || 'application/octet-stream';
    } else if (ArrayBuffer.isView(body)) {
      payloadData = this._bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      dataType = 'file';
      headers['Content-Type'] = headers['Content-Type'] || 'application/octet-stream';
    } else if (body instanceof ArrayBuffer) {
      payloadData = this._bytesToBase64(new Uint8Array(body));
      dataType = 'file';
      headers['Content-Type'] = headers['Content-Type'] || 'application/octet-stream';
    }

    const options = {
      url,
      method,
      headers,
      data: payloadData,
      connectTimeout: effectiveTimeout,
      readTimeout: effectiveTimeout,
      responseType: (responseType === 'blob' || responseType === 'arraybuffer') ? 'arraybuffer' : 'text'
    };

    if (dataType) {
      options.dataType = dataType;
    }

    let res;
    try {
      res = await CapHttp.request(options);
    } finally {
      payloadData = null;
      options.data = null;
    }

    const ok = res.status >= 200 && res.status < 300;
    let resultData = ok || res.status === 207 ? res.data : null;

    if (ok) {
      if (responseType === 'json' && typeof resultData === 'string') {
        try { resultData = JSON.parse(resultData); } catch (e) { resultData = null; }
      } else if (responseType === 'blob' && (resultData instanceof ArrayBuffer || typeof resultData === 'string')) {
        const mime = getHeaderCaseInsensitive(res.headers, 'content-type') || 'application/octet-stream';
        if (typeof resultData === 'string') {
          resultData = this._base64ToBlob(resultData, mime);
        } else {
          resultData = new Blob([resultData], { type: mime });
        }
      } else if (responseType === 'arraybuffer' && typeof resultData === 'string') {
        resultData = this._base64ToUint8Array(resultData).buffer;
      }
    }

    return {
      status: res.status,
      statusText: String(res.status),
      headers: res.headers || {},
      data: resultData,
      ok
    };
  }

  // 检查远端文件或目录是否存在
  async exists(relativePath = '') {
    const url = this.buildUrl(relativePath);
    try {
      const res = await this.request({
        url,
        method: 'PROPFIND',
        headers: {
          'Depth': '0',
          'Content-Type': 'application/xml; charset=utf-8'
        },
        body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>'
      });
      return res.status === 207 || (res.status >= 200 && res.status < 300);
    } catch (e) {
      return false;
    }
  }

  // 创建单级目录 (MKCOL)
  async mkcol(relativePath = '') {
    const url = this.buildUrl(relativePath);
    const res = await this.request({
      url: url.endsWith('/') ? url : url + '/',
      method: 'MKCOL'
    });
    if (res.status === 201 || res.status === 405) {
      return true;
    }
    throw new Error(this._formatHttpError('MKCOL', relativePath, res.status, res.statusText));
  }

  // 递归逐级创建远端目录（带目录缓存，命中后 0 次网络请求！）
  async ensureDir(relativePath = '') {
    let clean = (relativePath || '').trim().replace(/\\/g, '/');
    if (!clean.startsWith('/')) clean = '/' + clean;
    clean = clean.replace(/\/+$/, '');

    const base = this.remotePath === '/' ? '' : this.remotePath;
    const fullPath = base + (clean === '/' ? '' : clean);
    if (!fullPath || this._ensuredDirs.has(fullPath)) {
      return true;
    }

    const parts = fullPath.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += '/' + part;
      if (this._ensuredDirs.has(current)) continue;

      const dirUrl = `${this.endpoint}${current.split('/').map(encodeURIComponent).join('/')}/`;
      let existsOk = false;
      try {
        const checkRes = await this.request({
          url: dirUrl,
          method: 'PROPFIND',
          headers: {
            'Depth': '0',
            'Content-Type': 'application/xml; charset=utf-8'
          },
          body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>'
        });
        if (checkRes.status === 401 || checkRes.status === 403) {
          throw new Error(this._formatHttpError('PROPFIND', current, checkRes.status, checkRes.statusText));
        }
        if (checkRes.status === 207 || (checkRes.status >= 200 && checkRes.status < 300)) {
          existsOk = true;
          this._ensuredDirs.add(current);
          continue;
        }
      } catch (e) {
        if (e && e.message && (e.message.includes('401') || e.message.includes('403'))) throw e;
      }

      if (!existsOk) {
        const mkRes = await this.request({
          url: dirUrl,
          method: 'MKCOL'
        });
        if (mkRes.status === 401 || mkRes.status === 403) {
          throw new Error(this._formatHttpError('MKCOL', current, mkRes.status, mkRes.statusText));
        }
        if (mkRes.status === 201 || mkRes.status === 405 || mkRes.status === 200) {
          this._ensuredDirs.add(current);
        } else {
          console.log(`[WebDAV] MKCOL on ${dirUrl} returned ${mkRes.status}`);
        }
      }
    }
    return true;
  }

  // 列举目录内容 (PROPFIND Depth: 1，精简属性集减少 5x–10x XML 体积)
  async listDir(relativePath = '') {
    const url = this.buildUrl(relativePath);
    const targetUrl = url.endsWith('/') ? url : url + '/';

    const res = await this.request({
      url: targetUrl,
      method: 'PROPFIND',
      headers: {
        'Depth': '1',
        'Content-Type': 'application/xml; charset=utf-8'
      },
      body: MINIMAL_PROPFIND_BODY,
      responseType: 'text'
    });

    if (res.status === 404) {
      return [];
    }
    if (res.status !== 207 && !(res.status >= 200 && res.status < 300)) {
      throw new Error(this._formatHttpError('PROPFIND', relativePath, res.status, res.statusText));
    }

    return this._parsePropfindXml(res.data, targetUrl);
  }

  // 解析 WebDAV 207 Multi-Status XML 响应
  _parsePropfindXml(xmlText, requestUrl) {
    if (!xmlText) return [];
    const items = [];

    const responseRegex = /<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response>/gi;
    const normalizedReqRaw = requestUrl.replace(/^https?:\/\/[^\/]+/, '').replace(/\/+$/, '');
    let normalizedReqDecoded = normalizedReqRaw;
    try { normalizedReqDecoded = decodeURIComponent(normalizedReqRaw); } catch (_) {}

    let match;
    while ((match = responseRegex.exec(xmlText)) !== null) {
      const respContent = match[1];

      const hrefMatch = /<(?:[\w.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?href>/i.exec(respContent);
      const href = hrefMatch ? decodeXmlEntities(hrefMatch[1].trim()) : '';

      const nameMatch = /<(?:[\w.-]+:)?displayname\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?displayname>/i.exec(respContent);
      let displayName = nameMatch ? decodeXmlEntities(nameMatch[1].trim()) : '';

      // 兼容带属性的 <collection xmlns="DAV:"/>
      const isCollection = /<(?:[\w.-]+:)?collection\b[^>]*\/?>(?:<\/(?:[\w.-]+:)?collection>)?/i.test(respContent);

      const lenMatch = /<(?:[\w.-]+:)?getcontentlength\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?getcontentlength>/i.exec(respContent);
      const size = lenMatch ? parseInt(lenMatch[1].trim(), 10) || 0 : 0;

      const modMatch = /<(?:[\w.-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?getlastmodified>/i.exec(respContent);
      const lastModified = modMatch ? new Date(modMatch[1].trim()).getTime() || 0 : 0;

      const etagMatch = /<(?:[\w.-]+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?getetag>/i.exec(respContent);
      const rawEtag = etagMatch ? decodeXmlEntities(etagMatch[1].trim()) : '';
      const etag = rawEtag.replace(/^W\//i, '').replace(/^"|"$/g, '');

      let decodedHref = href;
      try {
        decodedHref = decodeURIComponent(href);
        const cleanHref = decodedHref.replace(/\/+$/, '');
        const filename = cleanHref.substring(cleanHref.lastIndexOf('/') + 1);
        if (!displayName) displayName = filename;
      } catch (e) {
        if (!displayName) displayName = href;
      }

      const normalizedHref = href.replace(/^https?:\/\/[^\/]+/, '').replace(/\/+$/, '');
      let normalizedHrefDecoded = normalizedHref;
      try { normalizedHrefDecoded = decodeURIComponent(normalizedHref); } catch (_) {}
      if (normalizedHrefDecoded === normalizedReqDecoded) {
        continue;
      }

      items.push({
        href,
        displayName,
        isCollection,
        size,
        lastModified,
        etag
      });
    }

    return items;
  }

  // 上传文件 (PUT，带目录缓存与乐观直传，减少 2–4 次多余 PROPFIND)
  async putFile(relativePath, data, contentType = 'application/octet-stream', options = {}) {
    const cleanRel = relativePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const lastSlash = cleanRel.lastIndexOf('/');
    const parentDir = lastSlash > 0 ? cleanRel.substring(0, lastSlash) : '';
    const base = this.remotePath === '/' ? '' : this.remotePath;
    const fullParentDir = base + (parentDir ? '/' + parentDir : '');

    // 若父目录尚未确认存在且非跳过模式，先确保一次（后续同目录 PUT 将 0 开销命中缓存）
    if (parentDir && !this._ensuredDirs.has(fullParentDir)) {
      await this.ensureDir(parentDir);
    }

    const url = this.buildUrl(relativePath);
    const headers = {
      'Content-Type': contentType,
      ...(options.headers || {})
    };

    let bodyData = data;
    if (data !== null && typeof data === 'object' && !(data instanceof Blob) && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
      bodyData = JSON.stringify(data);
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }

    let timeout = options.timeout;
    const byteSize = (data instanceof Blob)
      ? data.size
      : (data instanceof ArrayBuffer || ArrayBuffer.isView(data))
        ? data.byteLength
        : 0;
    if (!timeout && byteSize > 10 * 1024 * 1024) {
      timeout = 300000;
    }

    let res = await this.request({
      url,
      method: 'PUT',
      headers,
      body: bodyData,
      responseType: 'text',
      timeout
    });

    // 若缓存的父目录被远端手动删除，收到 404/409 后自动失效缓存并重建目录重试一次
    if ((res.status === 404 || res.status === 409) && parentDir) {
      this._ensuredDirs.delete(fullParentDir);
      await this.ensureDir(parentDir);
      res = await this.request({
        url,
        method: 'PUT',
        headers,
        body: bodyData,
        responseType: 'text',
        timeout
      });
    }

    if (res.status === 200 || res.status === 201 || res.status === 204) {
      return true;
    }
    throw new Error(this._formatHttpError('PUT', relativePath, res.status, res.statusText));
  }

  // 获取文件内容 (GET)
  async getFile(relativePath, responseType = 'text', options = {}) {
    const url = this.buildUrl(relativePath);
    let timeout = options.timeout;
    if (!timeout && (responseType === 'blob' || responseType === 'arraybuffer')) {
      timeout = 300000;
    }

    const res = await this.request({
      url,
      method: 'GET',
      responseType,
      timeout
    });

    if (res.status === 200) {
      return res.data;
    }
    if (res.status === 404) {
      return null;
    }
    throw new Error(this._formatHttpError('GET', relativePath, res.status, res.statusText));
  }

  // 删除文件或目录 (DELETE)
  async deleteFile(relativePath) {
    const url = this.buildUrl(relativePath);
    const res = await this.request({
      url,
      method: 'DELETE'
    });
    return res.status === 200 || res.status === 204 || res.status === 404;
  }

  // 自检连接性与读写鉴权
  async testConnection() {
    if (!this.endpoint) {
      throw new Error('WebDAV 服务地址不能为空');
    }

    const startTime = Date.now();
    const targetUrl = this.buildUrl('');
    let rootRes;
    try {
      rootRes = await this.request({
        url: targetUrl.endsWith('/') ? targetUrl : targetUrl + '/',
        method: 'PROPFIND',
        headers: { 'Depth': '0' }
      });
    } catch (netErr) {
      try {
        rootRes = await this.request({
          url: this.endpoint + '/',
          method: 'PROPFIND',
          headers: { 'Depth': '0' }
        });
      } catch (_) {
        throw new Error(`网络连接失败或跨域受限 (CORS): ${netErr.message || netErr}`);
      }
    }

    if (rootRes && (rootRes.status === 401 || rootRes.status === 403)) {
      throw new Error(this._formatHttpError('PROPFIND', this.remotePath, rootRes.status, rootRes.statusText));
    }

    await this.ensureDir('');

    const testFile = `_ping_${Date.now()}.tmp`;
    const testPayload = JSON.stringify({ ping: 'ok', timestamp: Date.now() });
    let wroteTestFile = false;

    try {
      await this.putFile(testFile, testPayload, 'application/json');
      wroteTestFile = true;
      const readBack = await this.getFile(testFile, 'text');
      if (!readBack || !readBack.includes('ping')) {
        throw new Error('写入的文件读取校验不一致');
      }
    } catch (rwErr) {
      throw new Error(`WebDAV 读写权限受限: ${rwErr.message || rwErr}`);
    } finally {
      if (wroteTestFile) {
        try { await this.deleteFile(testFile); } catch (_) {}
      }
    }

    const duration = Date.now() - startTime;
    return {
      success: true,
      latency: duration,
      message: `连接成功！响应延迟: ${duration}ms`
    };
  }
}
