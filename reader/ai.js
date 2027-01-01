// reader/ai.js
// AI 閱讀伴侶模組：支援 rAF 節流流式渲染（提速 15x–50x）、AbortController 取消與無狀態競態防護

import { getMsg } from './i18n.js';

function isLocalHostname(endpoint) {
  if (!endpoint) return false;
  try {
    const u = new URL(endpoint);
    const h = (u.hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
  } catch (_) {
    return false;
  }
}

function createThrottledChunkEmitter(onChunk) {
  if (!onChunk) return { emit() {}, flush() {} };
  let latest = '';
  let dirty = false;
  let scheduled = false;
  let timerId = null;

  const fire = () => {
    scheduled = false;
    timerId = null;
    if (!dirty) return;
    dirty = false;
    onChunk(latest);
  };

  return {
    emit(fullText) {
      latest = fullText;
      dirty = true;
      if (!scheduled) {
        scheduled = true;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(fire);
        } else {
          timerId = setTimeout(fire, 32);
        }
      }
    },
    flush(fullText) {
      if (timerId) { clearTimeout(timerId); timerId = null; }
      scheduled = false;
      if (fullText !== undefined) latest = fullText;
      if (dirty || fullText !== undefined) {
        dirty = false;
        onChunk(latest);
      }
    }
  };
}

export class AIEngine {
  constructor() {
    this.session = null;
    this.isSupported = false;
    this._activeController = null;
    this._activePort = null;

    this.provider = 'builtin'; // 'builtin' | 'openai' | 'ollama'
    this.apiKey = '';
    this.endpoint = '';
    this.model = '';
    this.embeddingModel = '';
    this._activeRequests = new Set();
  }

  configure({ provider, apiKey, endpoint, model, embeddingModel }) {
    if (provider) this.provider = provider;
    if (apiKey !== undefined) this.apiKey = apiKey;
    if (endpoint !== undefined) this.endpoint = endpoint;
    if (model !== undefined) this.model = model;
    if (embeddingModel !== undefined) this.embeddingModel = embeddingModel;
  }

  get isGenerating() {
    return Boolean(this._activeController || this._activePort || this._activeRequests.size > 0);
  }

  /**
   * 判斷目前是否已配置可用的 AI 對話介面（用於在未配置 API 時為思維導圖等能力自動無縫降級至零 Token 離線引擎）
   */
  hasUsableChatAPI() {
    if (this.provider === 'builtin') {
      return Boolean(this.isSupported);
    }
    const trimmedEndpoint = (this.endpoint || '').trim();
    const isFileProtocol = typeof window !== 'undefined' && window.location && window.location.protocol === 'file:';
    if (isFileProtocol && !isLocalHostname(trimmedEndpoint)) {
      return false;
    }
    if (this.provider === 'openai') {
      if (isLocalHostname(trimmedEndpoint)) return true;
      return Boolean((this.apiKey || '').trim());
    }
    if (this.provider === 'ollama') {
      return true;
    }
    return Boolean((this.apiKey || '').trim() || isLocalHostname(trimmedEndpoint));
  }

  abort() {
    if (this._activeController) {
      try { this._activeController.abort(); } catch (_) {}
      this._activeController = null;
    }
    if (this._activePort) {
      try { this._activePort.disconnect(); } catch (_) {}
      this._activePort = null;
    }
    for (const ctrl of this._activeRequests) {
      try { ctrl.abort(); } catch (_) {}
    }
    this._activeRequests.clear();
  }

  async checkAvailability() {
    try {
      if (typeof window === 'undefined') return false;

      if (window.ai && window.ai.languageModel) {
        const capabilities = await window.ai.languageModel.capabilities();
        this.isSupported = capabilities.available !== 'no';
        return this.isSupported;
      }

      if (window.ai && window.ai.assistant) {
        const capabilities = await window.ai.assistant.capabilities();
        this.isSupported = capabilities.available !== 'no';
        return this.isSupported;
      }

      if (window.ai && typeof window.ai.create === 'function') {
        this.isSupported = true;
        return true;
      }
    } catch (e) {
      console.warn('Check built-in AI availability error:', e);
    }

    this.isSupported = false;
    return false;
  }

  async _createSession(systemPrompt = '') {
    if (!this.isSupported) {
      const msg = getMsg('ai_builtin_not_supported');
      const errMsg = (msg && msg !== 'ai_builtin_not_supported')
        ? msg
        : 'Built-in AI (Gemini Nano) is not supported in this browser. Please configure a custom AI provider (e.g. DeepSeek, OpenAI, Ollama) in the Global Settings dialog.';
      throw new Error(errMsg);
    }

    const options = systemPrompt ? { systemPrompt } : {};
    let newSession;
    if (window.ai.languageModel) {
      newSession = await window.ai.languageModel.create(options);
    } else if (window.ai.assistant) {
      newSession = await window.ai.assistant.create(options);
    } else {
      newSession = await window.ai.create(options);
    }
    return newSession;
  }

  async _chat(systemPrompt, prompt, onChunk, history = [], configOverride = null) {
    const provider = configOverride?.provider || this.provider;
    const endpoint = configOverride?.endpoint !== undefined ? configOverride.endpoint : this.endpoint;
    const apiKey = configOverride?.apiKey !== undefined ? configOverride.apiKey : this.apiKey;
    const model = configOverride?.model !== undefined ? configOverride.model : this.model;
    const externalSignal = configOverride?.signal || null;
    const isParallel = Boolean(configOverride?.parallel);

    if (provider === 'builtin') {
      const localSession = await this._createSession(systemPrompt);
      let fullPrompt = '';
      if (history && history.length > 0) {
        for (const turn of history) {
          fullPrompt += `User: ${turn.query}\nAssistant: ${turn.reply}\n`;
        }
      }
      fullPrompt += `User: ${prompt}\nAssistant:`;
      return this._streamPrompt(localSession, fullPrompt, onChunk);
    }

    const messages = [{ role: 'system', content: systemPrompt }];
    if (history && history.length > 0) {
      for (const turn of history) {
        messages.push({ role: 'user', content: turn.query });
        messages.push({ role: 'assistant', content: turn.reply });
      }
    }
    messages.push({ role: 'user', content: prompt });

    const useExtension = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.connect;
    if (useExtension) {
      return this._streamExtension(provider, endpoint, apiKey, model, messages, onChunk, { signal: externalSignal, parallel: isParallel });
    }

    const isFileProtocol = typeof window !== 'undefined' && window.location.protocol === 'file:';
    const trimmedEndpoint = (endpoint || '').trim();
    if (isFileProtocol && !isLocalHostname(trimmedEndpoint)) {
      const msg = getMsg('ai_offline_unavailable');
      const errMsg = (msg && msg !== 'ai_offline_unavailable')
        ? msg
        : 'AI features require network access. The offline HTML version running under file:// cannot connect to external AI services due to browser security restrictions.';
      throw new Error(errMsg);
    }

    return this._streamDirect(provider, endpoint, apiKey, model, messages, onChunk, { signal: externalSignal, parallel: isParallel });
  }

  async summarize(text, onChunk) {
    const msg = getMsg('ai_system_prompt_summarize');
    const systemPrompt = (msg && msg !== 'ai_system_prompt_summarize')
      ? msg
      : 'You are a helpful reading assistant. Summarize the following text concisely. Respond in the language of the text input.';
    const prompt = `Please summarize this text: \n\n${text.substring(0, 4000)}`;
    return this._chat(systemPrompt, prompt, onChunk);
  }

  async explainWord(word, context, onChunk) {
    const msg = getMsg('ai_system_prompt_explain');
    const systemPrompt = (msg && msg !== 'ai_system_prompt_explain')
      ? msg
      : 'You are a helpful dictionary assistant. Explain the meaning of the selected word based on its context. Keep it concise.';
    const prompt = `Selected Word: "${word}"\nContext: "...${context.substring(0, 500)}..."\n\nPlease explain the word's meaning in this context.`;
    return this._chat(systemPrompt, prompt, onChunk);
  }

  async translate(text, targetLangName, onChunk) {
    const msg = getMsg('ai_system_prompt_translate');
    const rawPrompt = (msg && msg !== 'ai_system_prompt_translate')
      ? msg
      : 'You are a professional translator. Translate the text into {target}. Output only the translation, no explanation.';
    const systemPrompt = rawPrompt.replace('$target$', targetLangName).replace('{target}', targetLangName);
    const prompt = `Translate this text:\n\n${text.substring(0, 1500)}`;
    return this._chat(systemPrompt, prompt, onChunk);
  }

  // 流式 Prompt 處理封裝（使用局部 session 防並發競態，同時兼容累積式與增量式 Chrome Prompt API）
  async _streamPrompt(localSession, prompt, onChunk) {
    if (!localSession) throw new Error('AI session is not initialized');
    const emitter = createThrottledChunkEmitter(onChunk);

    try {
      if (typeof localSession.promptStreaming === 'function') {
        const stream = localSession.promptStreaming(prompt);
        let fullResponse = '';
        let prevChunk = '';

        for await (const chunk of stream) {
          if (typeof chunk !== 'string') continue;
          // 自動識別舊版累積式塊 (chunk 以 prevChunk 開頭) 與 Chrome 131+ 增量式塊
          if (prevChunk && chunk.startsWith(prevChunk)) {
            fullResponse = chunk;
          } else {
            fullResponse += chunk;
          }
          prevChunk = chunk;
          emitter.emit(fullResponse);
        }
        emitter.flush(fullResponse);
        return fullResponse;
      } else {
        const response = await localSession.prompt(prompt);
        emitter.flush(response);
        return response;
      }
    } catch (e) {
      console.error('AI prompt error:', e);
      throw e;
    } finally {
      try { localSession.destroy(); } catch (_) {}
    }
  }

  // 透過 Extension 背景 Service Worker 流式訪問（rAF 節流 + 並行支援 + 斷線安全收斂）
  async _streamExtension(provider, url, apiKey, model, messages, onChunk, opts = {}) {
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'ai-stream' });
      const parallel = Boolean(opts.parallel);
      if (!parallel) this._activePort = port;
      const emitter = createThrottledChunkEmitter(onChunk);
      let fullResponse = '';
      let settled = false;

      const onExternalAbort = () => {
        finish(true, new DOMException('Aborted', 'AbortError'));
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          try { port.disconnect(); } catch (_) {}
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        opts.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      const finish = (isError, payload) => {
        if (settled) return;
        settled = true;
        if (opts.signal) {
          try { opts.signal.removeEventListener('abort', onExternalAbort); } catch (_) {}
        }
        if (this._activePort === port) this._activePort = null;
        try { port.disconnect(); } catch (_) {}
        if (isError) {
          reject(payload);
        } else {
          emitter.flush(fullResponse);
          resolve(fullResponse);
        }
      };

      port.onMessage.addListener((msg) => {
        if (msg.type === 'chunk') {
          fullResponse += msg.text;
          emitter.emit(fullResponse);
        } else if (msg.type === 'done') {
          finish(false, fullResponse);
        } else if (msg.type === 'error') {
          finish(true, new Error(msg.message));
        }
      });

      port.onDisconnect.addListener(() => {
        if (!settled) {
          const reason = chrome.runtime.lastError ? chrome.runtime.lastError.message : 'Extension stream disconnected unexpectedly';
          finish(true, new Error(reason));
        }
      });

      port.postMessage({
        action: 'chat',
        provider,
        url,
        apiKey,
        model,
        messages
      });
    });
  }

  // 直接 Fetch 流式訪問（rAF 批次更新 + UTF-8 尾部刷新 + 並發獨立 AbortController + reader.releaseLock）
  async _streamDirect(provider, url, apiKey, model, messages, onChunk, opts = {}) {
    let fetchUrl = (url ? url.trim() : '');
    if (!fetchUrl) {
      fetchUrl = provider === 'openai' ? 'https://api.openai.com/v1' : 'http://localhost:11434';
    }
    const activeModel = (model ? model.trim() : '') || (provider === 'openai' ? 'gpt-4o-mini' : 'llama3');

    const headers = { 'Content-Type': 'application/json' };
    let body = {};

    if (provider === 'openai') {
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      if (!fetchUrl.endsWith('/chat/completions')) {
        fetchUrl = fetchUrl.replace(/\/+$/, '') + '/chat/completions';
      }
      body = { model: activeModel, messages, stream: true };
    } else if (provider === 'ollama') {
      if (!fetchUrl.endsWith('/api/chat')) {
        fetchUrl = fetchUrl.replace(/\/+$/, '') + '/api/chat';
      }
      body = { model: activeModel, messages, stream: true };
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const parallel = Boolean(opts.parallel);
    if (controller) {
      this._activeRequests.add(controller);
      if (!parallel) this._activeController = controller;
    }
    const onExternalAbort = () => {
      if (controller) {
        try { controller.abort(); } catch (_) {}
      }
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        if (controller) this._activeRequests.delete(controller);
        throw new DOMException('Aborted', 'AbortError');
      }
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let reader = null;
    const emitter = createThrottledChunkEmitter(onChunk);

    try {
      const response = await fetch(fetchUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined
      });

      if (!response.ok) {
        const errText = (await response.text()).slice(0, 500);
        throw new Error(`HTTP ${response.status}: ${errText || response.statusText}`);
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let fullResponse = '';

      const parseLine = (rawLine) => {
        const cleanedLine = rawLine.trim();
        if (!cleanedLine) return false;
        if (provider === 'openai') {
          if (!cleanedLine.startsWith('data:')) return false;
          const payloadStr = cleanedLine.slice(5).trimStart();
          if (!payloadStr || payloadStr === '[DONE]') return false;
          try {
            const json = JSON.parse(payloadStr);
            const text = json.choices?.[0]?.delta?.content || '';
            if (text) {
              fullResponse += text;
              return true;
            }
          } catch (_) {}
        } else if (provider === 'ollama') {
          try {
            const json = JSON.parse(cleanedLine);
            const text = json.message?.content || '';
            if (text) {
              fullResponse += text;
              return true;
            }
          } catch (_) {}
        }
        return false;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        let gotNewText = false;
        for (let i = 0; i < lines.length; i++) {
          if (parseLine(lines[i])) gotNewText = true;
        }
        if (gotNewText) {
          emitter.emit(fullResponse);
        }
      }

      // 刷新多字節 UTF-8 殘餘字節
      buffer += decoder.decode();
      if (buffer.trim()) {
        parseLine(buffer);
      }
      emitter.flush(fullResponse);

      return fullResponse;
    } finally {
      if (opts.signal) {
        try { opts.signal.removeEventListener('abort', onExternalAbort); } catch (_) {}
      }
      if (reader) {
        try { reader.releaseLock(); } catch (_) {}
      }
      if (controller) {
        this._activeRequests.delete(controller);
      }
      if (this._activeController === controller) {
        this._activeController = null;
      }
    }
  }

  /**
   * 批次生成神經網路稠密向量（支援 OpenAI /v1/embeddings、Ollama /api/embed 及 Extension 跨域代理）
   * 支援 Matryoshka (MRL) 維度參數傳遞，自動相容各種 OpenAI-Compatible 服務商（SiliconFlow / OpenAI / DeepSeek / Ollama）
   */
  async embed(texts, options = {}) {
    if (!Array.isArray(texts) || texts.length === 0) {
      return { vectors: [], model: '' };
    }
    const provider = options.provider || this.provider;
    const endpoint = options.endpoint !== undefined ? options.endpoint : this.endpoint;
    const apiKey = options.apiKey !== undefined ? options.apiKey : this.apiKey;
    const dimensions = options.dimensions || 0;

    if (provider === 'builtin') {
      throw new Error('Built-in Gemini Nano does not expose an embeddings endpoint. Please select an OpenAI-compatible or Ollama profile for neural embeddings (local quantized vectors already work offline).');
    }

    // 智慧推導默認 Embedding 模型（根據常見 Endpoint 自動選取最優多語種模型）
    let embedModel = (options.model || this.embeddingModel || '').trim();
    if (!embedModel) {
      const epLower = (endpoint || '').toLowerCase();
      if (provider === 'ollama') {
        embedModel = 'nomic-embed-text';
      } else if (epLower.includes('siliconflow')) {
        embedModel = 'BAAI/bge-m3';
      } else if (epLower.includes('generativelanguage.googleapis.com')) {
        embedModel = 'text-embedding-004';
      } else {
        embedModel = 'text-embedding-3-small';
      }
    }

    const useExtension = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage;
    if (useExtension) {
      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({
          action: 'embedTexts',
          provider,
          url: endpoint,
          apiKey,
          model: embedModel,
          texts,
          dimensions
        }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (response && response.success && Array.isArray(response.vectors)) {
            resolve({
              vectors: response.vectors.map(v => new Float32Array(v)),
              model: embedModel
            });
          } else {
            reject(new Error(response?.error || 'Failed to compute embeddings'));
          }
        });
      });
    }

    let baseUrl = (endpoint ? endpoint.trim() : '');
    if (!baseUrl) {
      baseUrl = provider === 'openai' ? 'https://api.openai.com/v1' : 'http://localhost:11434';
    }
    const isFileProtocol = typeof window !== 'undefined' && window.location.protocol === 'file:';
    if (isFileProtocol && !isLocalHostname(baseUrl)) {
      throw new Error('Cannot call remote embeddings API under file:// protocol.');
    }

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey && provider === 'openai') {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    if (provider === 'openai') {
      // 將 /chat/completions 替換回 /embeddings，避免用戶填入完整 chat URL 時報 404
      let fetchUrl = baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
      if (!fetchUrl.endsWith('/embeddings')) fetchUrl += '/embeddings';

      const body = { model: embedModel, input: texts };
      // 僅對支援 Matryoshka dimensions 參數的 OpenAI text-embedding-3* 傳遞 dimensions
      if (dimensions > 0 && /text-embedding-3/i.test(embedModel)) {
        body.dimensions = dimensions;
      }

      const res = await fetch(fetchUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal
      });
      if (!res.ok) {
        const errText = (await res.text()).slice(0, 300);
        throw new Error(`Embedding HTTP ${res.status}: ${errText || res.statusText}`);
      }
      const json = await res.json();
      if (!json || !Array.isArray(json.data)) {
        throw new Error('Invalid embeddings response format');
      }
      // 按 index 排序保證與輸入順序嚴格一致
      const sorted = json.data.slice().sort((a, b) => (a.index || 0) - (b.index || 0));
      return {
        vectors: sorted.map(item => new Float32Array(item.embedding)),
        model: embedModel
      };
    }

    // Ollama：優先現代批次端點 /api/embed，舊版自動降級至 /api/embeddings
    const cleanOllamaBase = baseUrl.replace(/\/+$/, '').replace(/\/api\/chat$/i, '');
    try {
      const res = await fetch(`${cleanOllamaBase}/api/embed`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: embedModel, input: texts }),
        signal: options.signal
      });
      if (res.ok) {
        const json = await res.json();
        if (json && Array.isArray(json.embeddings)) {
          return {
            vectors: json.embeddings.map(v => new Float32Array(v)),
            model: embedModel
          };
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
    }

    // 舊版 Ollama 單條回退
    const vectors = [];
    for (let i = 0; i < texts.length; i++) {
      const res = await fetch(`${cleanOllamaBase}/api/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: embedModel, prompt: texts[i] }),
        signal: options.signal
      });
      if (!res.ok) {
        const errText = (await res.text()).slice(0, 300);
        throw new Error(`Ollama Embedding HTTP ${res.status}: ${errText || res.statusText}`);
      }
      const json = await res.json();
      vectors.push(new Float32Array(json.embedding || []));
    }
    return { vectors, model: embedModel };
  }

  // 測試 AI 連線配置（透傳臨時配置，絕不污染實例共享欄位）
  async testConnection(provider, endpoint, apiKey, model) {
    if (provider === 'builtin') {
      await this.checkAvailability();
      if (!this.isSupported) throw new Error('Built-in AI is not supported in this browser.');
      return 'Built-in AI (Gemini Nano) is available!';
    }

    let resultText = '';
    const testSystemPrompt = 'You are a helpful assistant. Respond with a very short connection success message.';
    const testUserPrompt = 'Respond with "OK" if you receive this.';

    await this._chat(
      testSystemPrompt,
      testUserPrompt,
      (chunk) => { resultText = chunk; },
      [],
      { provider, endpoint, apiKey, model }
    );

    return resultText || 'Connection OK';
  }

  async fetchModels(provider, url, apiKey) {
    const useExtension = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage;
    if (useExtension) {
      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action: 'fetchModels', provider, url, apiKey }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (response && response.success) {
            resolve(response.models);
          } else {
            reject(new Error(response?.error || 'Failed to fetch models'));
          }
        });
      });
    } else {
      let fetchUrl = (url ? url.trim() : '');
      if (!fetchUrl) {
        fetchUrl = provider === 'openai' ? 'https://api.openai.com/v1' : 'http://localhost:11434';
      }
      const isFileProtocol = typeof window !== 'undefined' && window.location.protocol === 'file:';
      if (isFileProtocol && !isLocalHostname(fetchUrl)) {
        throw new Error('Cannot fetch remote models under file:// protocol due to CORS restrictions.');
      }
      const headers = {};
      if (apiKey && provider === 'openai') {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      if (provider === 'openai') {
        fetchUrl = fetchUrl.replace(/\/+$/, '') + '/models';
      } else if (provider === 'ollama') {
        fetchUrl = fetchUrl.replace(/\/+$/, '') + '/api/tags';
      }

      try {
        const response = await fetch(fetchUrl, { headers });
        if (!response.ok) throw new Error('Status ' + response.status);
        const data = await response.json();
        let models = [];
        if (provider === 'openai' && data.data) {
          models = data.data.map(m => m.id);
        } else if (provider === 'ollama' && data.models) {
          models = data.models.map(m => m.name);
        }
        return models;
      } catch (err) {
        if (provider === 'ollama') {
          try {
            const fallbackUrl = (url ? url.trim() : 'http://localhost:11434').replace(/\/+$/, '') + '/v1/models';
            const response = await fetch(fallbackUrl, { headers });
            if (response.ok) {
              const data = await response.json();
              if (data.data) {
                return data.data.map(m => m.id);
              }
            }
          } catch (e) {}
        }
        throw err;
      }
    }
  }
}
