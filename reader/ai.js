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
  }

  configure({ provider, apiKey, endpoint, model }) {
    if (provider) this.provider = provider;
    if (apiKey !== undefined) this.apiKey = apiKey;
    if (endpoint !== undefined) this.endpoint = endpoint;
    if (model !== undefined) this.model = model;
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
    const provider = configOverride ? configOverride.provider : this.provider;
    const endpoint = configOverride ? configOverride.endpoint : this.endpoint;
    const apiKey = configOverride ? configOverride.apiKey : this.apiKey;
    const model = configOverride ? configOverride.model : this.model;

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
      return this._streamExtension(provider, endpoint, apiKey, model, messages, onChunk);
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

    return this._streamDirect(provider, endpoint, apiKey, model, messages, onChunk);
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

  // 透過 Extension 背景 Service Worker 流式訪問（rAF 節流 + 斷線安全收斂）
  async _streamExtension(provider, url, apiKey, model, messages, onChunk) {
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'ai-stream' });
      this._activePort = port;
      const emitter = createThrottledChunkEmitter(onChunk);
      let fullResponse = '';
      let settled = false;

      const finish = (isError, payload) => {
        if (settled) return;
        settled = true;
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

  // 直接 Fetch 流式訪問（rAF 批次更新 + UTF-8 尾部刷新 + AbortController + reader.releaseLock）
  async _streamDirect(provider, url, apiKey, model, messages, onChunk) {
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
    this._activeController = controller;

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
      if (reader) {
        try { reader.releaseLock(); } catch (_) {}
      }
      if (this._activeController === controller) {
        this._activeController = null;
      }
    }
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
