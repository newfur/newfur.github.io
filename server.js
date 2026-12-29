const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

const ALLOWED_DIR_ROOTS = [
  path.resolve(__dirname, 'reader'),
  path.resolve(__dirname, '_locales'),
  path.resolve(__dirname, 'icons')
];
const ALLOWED_ROOT_FILES = new Map([
  ['/sw.js', path.resolve(__dirname, 'sw.js')],
  ['/manifest.webmanifest', path.resolve(__dirname, 'manifest.webmanifest')],
  ['/manifest.json', path.resolve(__dirname, 'manifest.json')]
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm'
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.webmanifest', '.svg']);
const MAX_WS_QUEUE = 64;

// In-memory 1-hour TTL cache for /api/voices (100x faster reloads)
let voicesCache = { data: null, serverDate: '', expiresAt: 0 };

function getSecMsGec() {
  const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
  const WIN_EPOCH = 11644473600;
  let unixSeconds = Math.floor(Date.now() / 1000) + WIN_EPOCH;
  unixSeconds -= (unixSeconds % 300);
  const ticks = BigInt(unixSeconds) * 10000000n;
  const strToHash = ticks.toString() + TRUSTED_CLIENT_TOKEN;
  return crypto.createHash('sha256').update(strToHash, 'ascii').digest('hex').toUpperCase();
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Same-origin non-CORS or native requests
  try {
    const u = new URL(origin);
    const host = (u.hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === (req.headers.host || '').split(':')[0].toLowerCase();
  } catch (_) {
    return false;
  }
}

function resolveSafePath(rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch (_) {
    return { status: 400 };
  }
  if (decoded.includes('\0')) return { status: 400 };

  if (ALLOWED_ROOT_FILES.has(decoded)) {
    return { status: 200, filePath: ALLOWED_ROOT_FILES.get(decoded) };
  }

  const normalized = path.posix.normalize(decoded);
  const resolved = path.resolve(__dirname, '.' + normalized);
  const inAllowedDir = ALLOWED_DIR_ROOTS.some(
    root => resolved === root || resolved.startsWith(root + path.sep)
  );
  if (!inAllowedDir) {
    return { status: 403 };
  }
  return { status: 200, filePath: resolved };
}

function handleRequest(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('405 Method Not Allowed');
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('400 Bad Request');
    return;
  }
  let pathname = parsedUrl.pathname;

  // Route API for voices list (cached for 1 hour)
  if (pathname === '/api/voices') {
    if (!isAllowedOrigin(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('403 Forbidden Origin');
      return;
    }

    if (voicesCache.data && Date.now() < voicesCache.expiresAt) {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'x-server-date': voicesCache.serverDate || new Date().toUTCString(),
        'Access-Control-Expose-Headers': 'x-server-date',
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(req.method === 'HEAD' ? undefined : voicesCache.data);
      return;
    }

    const secMsGec = getSecMsGec();
    const primaryUrl = `https://api.msedgeservices.com/tts/cognitiveservices/voices/list?Ocp-Apim-Subscription-Key=6A5AA1D4EAFF4E9FB37E23D68491D6F4&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=1-143.0.3650.75`;
    const fallbackUrl = 'https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=6A5AA1D4EAFF4E9FB37E23D68491D6F4';
    let clientClosed = false;
    let activeApiReq = null;
    req.on('close', () => {
      clientClosed = true;
      if (activeApiReq) activeApiReq.destroy();
    });

    const fetchVoices = (targetUrl, isFallback = false) => {
      if (clientClosed) return;
      activeApiReq = https.request(targetUrl, {
        method: 'GET',
        timeout: 15000,
        headers: {
          'Origin': 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'
        }
      }, (apiRes) => {
        if (!isFallback && apiRes.statusCode !== 200) {
          apiRes.resume(); // Drain socket before fallback to prevent leak
          return fetchVoices(fallbackUrl, true);
        }
        const serverDate = apiRes.headers['date'] || new Date().toUTCString();
        const chunks = [];
        apiRes.on('data', (chunk) => chunks.push(chunk));
        apiRes.on('end', () => {
          if (clientClosed || res.headersSent) return;
          const bodyBuf = Buffer.concat(chunks);
          if (apiRes.statusCode === 200 && bodyBuf.length > 2) {
            voicesCache = { data: bodyBuf, serverDate, expiresAt: Date.now() + 3600 * 1000 };
          }
          res.writeHead(apiRes.statusCode || 200, {
            'Content-Type': 'application/json; charset=utf-8',
            'x-server-date': serverDate,
            'Access-Control-Expose-Headers': 'x-server-date',
            'Cache-Control': 'public, max-age=3600'
          });
          res.end(req.method === 'HEAD' ? undefined : bodyBuf);
        });
      });
      activeApiReq.on('timeout', () => {
        activeApiReq.destroy(new Error('Upstream timeout'));
      });
      activeApiReq.on('error', (e) => {
        if (clientClosed) return;
        if (!isFallback) {
          return fetchVoices(fallbackUrl, true);
        }
        console.error(`Problem with request: ${e.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(`Proxy error: ${e.message}`);
        }
      });
      activeApiReq.end();
    };

    fetchVoices(primaryUrl);
    return;
  }

  // Redirect root to /reader/reader.html
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(302, { 'Location': '/reader/reader.html' });
    res.end();
    return;
  }

  if (pathname === '/favicon.ico') {
    pathname = '/icons/icon16.png';
  }

  const resolved = resolveSafePath(pathname);
  if (resolved.status !== 200) {
    res.writeHead(resolved.status, { 'Content-Type': 'text/plain' });
    res.end(resolved.status === 400 ? '400 Bad Request' : '403 Forbidden');
    return;
  }

  const localFilePath = resolved.filePath;
  fs.realpath(localFilePath, (rpErr, realFilePath) => {
    if (rpErr) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }

    const isAllowedReal =
      Array.from(ALLOWED_ROOT_FILES.values()).includes(realFilePath) ||
      ALLOWED_DIR_ROOTS.some(root => realFilePath.startsWith(root + path.sep));
    if (!isAllowedReal) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('403 Forbidden');
      return;
    }

    fs.stat(realFilePath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
        return;
      }

      const ext = path.extname(realFilePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const etag = `W/"${stats.size}-${Math.floor(stats.mtimeMs)}"`;
      const isImmutableAsset = pathname.startsWith('/reader/libs/') || pathname.startsWith('/reader/fonts/') || pathname.startsWith('/icons/');
      const cacheControl = isImmutableAsset ? 'public, max-age=86400' : 'no-cache';

      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, {
          'ETag': etag,
          'Cache-Control': cacheControl
        });
        res.end();
        return;
      }

      const headers = {
        'Content-Type': contentType,
        'ETag': etag,
        'Last-Modified': stats.mtime.toUTCString(),
        'Cache-Control': cacheControl
      };

      const acceptEncoding = String(req.headers['accept-encoding'] || '');
      const shouldCompress = COMPRESSIBLE_EXTS.has(ext) && stats.size > 1024;
      let compressor = null;
      if (shouldCompress) {
        if (acceptEncoding.includes('br') && typeof zlib.createBrotliCompress === 'function') {
          headers['Content-Encoding'] = 'br';
          headers['Vary'] = 'Accept-Encoding';
          compressor = zlib.createBrotliCompress({
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
          });
        } else if (acceptEncoding.includes('gzip')) {
          headers['Content-Encoding'] = 'gzip';
          headers['Vary'] = 'Accept-Encoding';
          compressor = zlib.createGzip({ level: 6 });
        }
      }

      if (!compressor) {
        headers['Content-Length'] = stats.size;
      }

      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const readStream = fs.createReadStream(realFilePath);
      readStream.on('error', (streamErr) => {
        console.error('File stream error:', streamErr);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
        }
        res.end();
      });

      if (compressor) {
        readStream.pipe(compressor).pipe(res);
      } else {
        readStream.pipe(res);
      }
    });
  });
}

const server = http.createServer(handleRequest);
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws, req) => {
  if (!isAllowedOrigin(req)) {
    ws.close(1008, 'Forbidden Origin');
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    ws.close(1008, 'Invalid URL');
    return;
  }

  if (parsedUrl.pathname === '/api/tts') {
    const upstreamParams = new URLSearchParams();
    const connId = parsedUrl.searchParams.get('ConnectionId');
    const secMsGec = parsedUrl.searchParams.get('Sec-MS-GEC');
    if (connId) upstreamParams.set('ConnectionId', connId);
    if (secMsGec) upstreamParams.set('Sec-MS-GEC', secMsGec);
    upstreamParams.set('Ocp-Apim-Subscription-Key', '6A5AA1D4EAFF4E9FB37E23D68491D6F4');
    upstreamParams.set('Sec-MS-GEC-Version', '1-143.0.3650.75');

    const targetUrl = `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?${upstreamParams.toString()}`;
    const targetWs = new WebSocket(targetUrl, {
      headers: {
        'Origin': 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'
      }
    });

    const msgQueue = [];
    let targetWsOpen = false;

    const safeClose = (socket) => {
      if (!socket) return;
      try {
        if (socket.readyState === WebSocket.OPEN) socket.close();
        else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      } catch (_) {}
    };

    targetWs.on('open', () => {
      targetWsOpen = true;
      while (msgQueue.length > 0 && targetWs.readyState === WebSocket.OPEN) {
        const { message, isBinary } = msgQueue.shift();
        targetWs.send(message, { binary: isBinary });
      }
    });

    ws.on('message', (message, isBinary) => {
      if (targetWsOpen) {
        if (targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(message, { binary: isBinary });
        }
      } else if (msgQueue.length < MAX_WS_QUEUE) {
        msgQueue.push({ message, isBinary });
      } else {
        ws.close(1008, 'Queue overflow');
        safeClose(targetWs);
      }
    });

    ws.on('close', () => safeClose(targetWs));

    targetWs.on('message', (data, isBinary) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data, { binary: isBinary });
      }
    });

    targetWs.on('close', () => safeClose(ws));
    targetWs.on('error', (err) => {
      console.error('Target Edge TTS WS error:', err);
      safeClose(ws);
    });
    ws.on('error', (err) => {
      console.error('Client WS proxy error:', err);
      safeClose(targetWs);
    });
  } else {
    ws.close(1008, 'Not Found');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`====================================================`);
  console.log(`Raconteur/读书人 Web Version running at:`);
  console.log(`http://${HOST}:${PORT}/`);
  console.log(`====================================================`);
});
