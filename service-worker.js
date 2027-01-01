// service-worker.js
// 監聽用戶點擊擴充功能圖標事件，並打開全螢幕網頁版閱讀器
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({
    url: chrome.runtime.getURL("reader/reader.html")
  });
});

function isSafeHttpUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

// 設定 declarativeNetRequest 以便在向 Edge TTS 發送 WebSocket 請求時重寫 Origin 標頭
function setupRules() {
  const rules = [
    {
      id: 1,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          {
            header: "Origin",
            operation: "set",
            value: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
          },
          {
            header: "User-Agent",
            operation: "set",
            value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"
          }
        ]
      },
      condition: {
        urlFilter: "msedgeservices.com",
        resourceTypes: ["websocket", "xmlhttprequest"]
      }
    },
    {
      id: 2,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          {
            header: "Origin",
            operation: "set",
            value: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
          },
          {
            header: "User-Agent",
            operation: "set",
            value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"
          }
        ]
      },
      condition: {
        urlFilter: "speech.platform.bing.com",
        resourceTypes: ["websocket", "xmlhttprequest"]
      }
    }
  ];

  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1, 2],
    addRules: rules
  }, () => {
    if (chrome.runtime.lastError) {
      console.error("Failed to update dynamic rules:", chrome.runtime.lastError);
    } else {
      console.log("Successfully registered Edge TTS dynamic rules.");
    }
  });
}

// 動態規則已持久化，僅在安裝與啟動時更新，避免每次 SW 喚醒都發生競態刪改規則
chrome.runtime.onInstalled.addListener(setupRules);
chrome.runtime.onStartup.addListener(setupRules);

async function getSecMsGecForSW() {
  const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
  const WIN_EPOCH = 11644473600;
  let unixSeconds = Math.floor(Date.now() / 1000) + WIN_EPOCH;
  unixSeconds -= (unixSeconds % 300);
  const ticks = BigInt(unixSeconds) * 10000000n;
  const strToHash = ticks.toString() + TRUSTED_CLIENT_TOKEN;
  const encoder = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(strToHash));
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

// 監聽來自前台的訊息，代理 CORS 限制的請求（嚴格校驗 sender.id 與 http/https 協議）
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) {
    return false;
  }

  if (request.action === "fetchVoices") {
    (async () => {
      try {
        const secMsGec = await getSecMsGecForSW().catch(() => null);
        const edgeUrl = secMsGec
          ? `https://api.msedgeservices.com/tts/cognitiveservices/voices/list?Ocp-Apim-Subscription-Key=6A5AA1D4EAFF4E9FB37E23D68491D6F4&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=1-143.0.3650.75`
          : null;
        let r = edgeUrl ? await fetch(edgeUrl).catch(() => null) : null;
        if (!r || !r.ok) {
          r = await fetch("https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=6A5AA1D4EAFF4E9FB37E23D68491D6F4");
        }
        if (!r.ok) throw new Error("Status " + r.status);
        const serverDate = r.headers.get("Date");
        const data = await r.json();
        sendResponse({ success: true, data, serverDate });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.action === "fetchModels") {
    const { provider, url, apiKey } = request;
    let fetchUrl = (url ? url.trim() : "");
    if (!fetchUrl) {
      fetchUrl = provider === "openai" ? "https://api.openai.com/v1" : "http://localhost:11434";
    }
    const headers = {};
    if (apiKey && provider === "openai") {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }

    if (provider === "openai") {
      fetchUrl = fetchUrl.replace(/\/+$/, "") + "/models";
    } else if (provider === "ollama") {
      fetchUrl = fetchUrl.replace(/\/+$/, "") + "/api/tags";
    }

    if (!isSafeHttpUrl(fetchUrl)) {
      sendResponse({ success: false, error: "Invalid URL scheme" });
      return false;
    }

    fetch(fetchUrl, { headers })
      .then(r => {
        if (!r.ok) throw new Error("Status " + r.status);
        return r.json();
      })
      .then(data => {
        let models = [];
        if (provider === "openai" && data.data) {
          models = data.data.map(m => m.id);
        } else if (provider === "ollama" && data.models) {
          models = data.models.map(m => m.name);
        }
        sendResponse({ success: true, models });
      })
      .catch(err => {
        if (provider === "ollama") {
          const fallbackUrl = (url ? url.trim() : "http://localhost:11434").replace(/\/+$/, "") + "/v1/models";
          if (!isSafeHttpUrl(fallbackUrl)) {
            sendResponse({ success: false, error: err.message });
            return;
          }
          fetch(fallbackUrl, { headers })
            .then(r => {
              if (!r.ok) throw new Error("Status " + r.status);
              return r.json();
            })
            .then(data => {
              if (data && data.data) {
                const models = data.data.map(m => m.id);
                sendResponse({ success: true, models });
              } else {
                sendResponse({ success: false, error: err.message });
              }
            })
            .catch(() => sendResponse({ success: false, error: err.message }));
        } else {
          sendResponse({ success: false, error: err.message });
        }
      });
    return true;
  }

  // 代理 AI Embeddings 請求（無 CORS 限制）
  if (request.action === 'embedTexts') {
    (async () => {
      try {
        const { provider, url, apiKey, model, texts, dimensions } = request;
        let baseUrl = (url ? url.trim() : '');
        if (!baseUrl) {
          baseUrl = provider === 'openai' ? 'https://api.openai.com/v1' : 'http://localhost:11434';
        }
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey && provider === 'openai') headers['Authorization'] = `Bearer ${apiKey}`;

        if (provider === 'openai') {
          let fetchUrl = baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
          if (!fetchUrl.endsWith('/embeddings')) fetchUrl += '/embeddings';
          if (!isSafeHttpUrl(fetchUrl)) throw new Error('Invalid Embedding URL scheme');
          const body = { model, input: texts };
          if (dimensions > 0 && /text-embedding-3/i.test(model || '')) body.dimensions = dimensions;
          const res = await fetch(fetchUrl, { method: 'POST', headers, body: JSON.stringify(body) });
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
          const json = await res.json();
          const sorted = (json.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
          sendResponse({ success: true, vectors: sorted.map(d => d.embedding) });
        } else {
          const cleanBase = baseUrl.replace(/\/+$/, '').replace(/\/api\/chat$/i, '');
          const batchUrl = `${cleanBase}/api/embed`;
          if (!isSafeHttpUrl(batchUrl)) throw new Error('Invalid Ollama URL scheme');
          const res = await fetch(batchUrl, { method: 'POST', headers, body: JSON.stringify({ model, input: texts }) });
          if (res.ok) {
            const json = await res.json();
            if (Array.isArray(json.embeddings)) {
              sendResponse({ success: true, vectors: json.embeddings });
              return;
            }
          }
          const singleUrl = `${cleanBase}/api/embeddings`;
          const vectors = [];
          for (const t of texts) {
            const r = await fetch(singleUrl, { method: 'POST', headers, body: JSON.stringify({ model, prompt: t }) });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const j = await r.json();
            vectors.push(j.embedding || []);
          }
          sendResponse({ success: true, vectors });
        }
      } catch (err) {
        sendResponse({ success: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  // 代理 WebDAV 請求
  if (request.action === 'webdavRequest') {
    (async () => {
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => controller.abort(), 120000);
      try {
        const { url, method, headers, bodyBase64, responseType } = request;
        if (!isSafeHttpUrl(url)) {
          throw new Error('Invalid WebDAV URL scheme');
        }
        const fetchOptions = {
          method: method || 'GET',
          headers: headers || {},
          credentials: 'omit',
          signal: controller.signal
        };

        if (bodyBase64 && method !== 'GET' && method !== 'HEAD') {
          const binary = atob(bodyBase64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          fetchOptions.body = bytes;
        }

        const res = await fetch(url, fetchOptions);
        const resHeaders = {};
        res.headers.forEach((v, k) => {
          resHeaders[k.toLowerCase()] = v;
        });

        let data = null;
        let dataBase64 = null;
        const isSuccess = res.ok || res.status === 207;
        if (isSuccess) {
          if (responseType === 'json') {
            try {
              const txt = await res.text();
              data = txt ? JSON.parse(txt) : null;
            } catch (_) {
              data = null;
            }
          } else if (responseType === 'blob' || responseType === 'arraybuffer') {
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let bin = '';
            const CHUNK = 32768;
            for (let i = 0; i < bytes.length; i += CHUNK) {
              bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
            }
            dataBase64 = btoa(bin);
          } else {
            data = await res.text();
          }
        } else {
          try { await res.text(); } catch (_) {}
        }

        sendResponse({
          success: true,
          status: res.status,
          statusText: res.statusText,
          headers: resHeaders,
          data,
          dataBase64,
          ok: res.ok
        });
      } catch (err) {
        sendResponse({
          success: false,
          error: err.message || String(err)
        });
      } finally {
        clearTimeout(timeoutTimer);
      }
    })();
    return true;
  }
});

// 監聽來自前台的長連接，用於流式傳輸 AI 回答（支援斷線自動中止上游 fetch，杜絕 unhandled rejection）
chrome.runtime.onConnect.addListener((port) => {
  if (!port.sender || port.sender.id !== chrome.runtime.id) {
    port.disconnect();
    return;
  }
  if (port.name === "ai-stream") {
    let portDisconnected = false;
    let activeController = null;

    port.onDisconnect.addListener(() => {
      portDisconnected = true;
      if (activeController) {
        try { activeController.abort(); } catch (_) {}
      }
    });

    const safePost = (payload) => {
      if (portDisconnected) return;
      try {
        port.postMessage(payload);
      } catch (_) {
        portDisconnected = true;
      }
    };

    port.onMessage.addListener(async (msg) => {
      if (msg.action === "chat") {
        const { provider, url, apiKey, model, messages } = msg;
        activeController = new AbortController();
        let reader = null;
        try {
          let fetchUrl = (url ? url.trim() : "");
          if (!fetchUrl) {
            fetchUrl = provider === "openai" ? "https://api.openai.com/v1" : "http://localhost:11434";
          }
          const activeModel = (model ? model.trim() : "") || (provider === "openai" ? "gpt-4o-mini" : "llama3");

          const headers = { "Content-Type": "application/json" };
          let body = {};

          if (provider === "openai") {
            if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
            if (!fetchUrl.endsWith("/chat/completions")) {
              fetchUrl = fetchUrl.replace(/\/+$/, "") + "/chat/completions";
            }
            body = { model: activeModel, messages, stream: true };
          } else if (provider === "ollama") {
            if (!fetchUrl.endsWith("/api/chat")) {
              fetchUrl = fetchUrl.replace(/\/+$/, "") + "/api/chat";
            }
            body = { model: activeModel, messages, stream: true };
          } else {
            throw new Error(`Unsupported AI provider: ${provider}`);
          }

          if (!isSafeHttpUrl(fetchUrl)) {
            throw new Error("Invalid AI endpoint URL scheme");
          }

          const response = await fetch(fetchUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: activeController.signal
          });

          if (!response.ok) {
            const errText = (await response.text()).slice(0, 500);
            throw new Error(`HTTP ${response.status}: ${errText || response.statusText}`);
          }

          reader = response.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";

          const processLine = (rawLine) => {
            const cleanedLine = rawLine.trim();
            if (!cleanedLine) return;
            if (provider === "openai") {
              if (!cleanedLine.startsWith("data:")) return;
              const payloadStr = cleanedLine.slice(5).trimStart();
              if (!payloadStr || payloadStr === "[DONE]") return;
              try {
                const json = JSON.parse(payloadStr);
                const text = json.choices?.[0]?.delta?.content || "";
                if (text) safePost({ type: "chunk", text });
              } catch (e) {}
            } else if (provider === "ollama") {
              try {
                const json = JSON.parse(cleanedLine);
                const text = json.message?.content || "";
                if (text) safePost({ type: "chunk", text });
              } catch (e) {}
            }
          };

          while (!portDisconnected) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (let i = 0; i < lines.length; i++) {
              processLine(lines[i]);
            }
          }

          // 刷新 UTF-8 解碼器殘餘多字節序列並處理最後一行
          buffer += decoder.decode();
          if (buffer.trim() && !portDisconnected) {
            processLine(buffer);
          }

          safePost({ type: "done" });
        } catch (error) {
          if (!portDisconnected) {
            safePost({ type: "error", message: error.message });
          }
        } finally {
          if (reader) {
            try { reader.releaseLock(); } catch (_) {}
          }
          activeController = null;
        }
      }
    });
  }
});
