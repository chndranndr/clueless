const os = require('node:os');
const path = require('node:path');
const { validateEvent, validateRequest } = require('../shared/contracts');
const { REASONING_LEVELS, resolveUserDataPath } = require('./settings-store');

const PROVIDER_MAP = Object.freeze({
  'openai-codex': Object.freeze({ piProvider: 'openai-codex', env: ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'], defaultModel: 'gpt-5.5' }),
  openai: Object.freeze({
    piProvider: 'openai',
    env: ['OPENAI_API_KEY'],
    defaultModel: 'gpt-5.5',
    preferredDefaults: Object.freeze(['gpt-5.5', 'gpt-5.4', 'gpt-5.2', 'gpt-5.1', 'gpt-5', 'gpt-4.1', 'gpt-4o', 'gpt-4o-mini'])
  }),
  deepseek: Object.freeze({ piProvider: 'deepseek', env: ['DEEPSEEK_API_KEY'], defaultModel: 'deepseek-v4-pro' }),
  gemini: Object.freeze({
    piProvider: 'google',
    env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    defaultModel: 'gemini-3.1-pro-preview',
    preferredDefaults: Object.freeze(['gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'])
  })
});
const DEFAULT_TIMEOUT_MS = 120000;
const MIN_PI_NODE_VERSION = Object.freeze({ major: 22, minor: 19 });
const CATALOG_REFRESH_TIMEOUT_MS = 15000;
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_MAX_MODEL_PAGES = 5;
const OPENAI_API_BASE_URL = 'https://api.openai.com/v1';
const OPENAI_CHAT_MODEL_ID = /^(?:gpt-|chatgpt-|o\d+(?:$|[-.]))/i;
const NON_CHAT_MODEL_ID = /(?:^|[-_.])(?:realtime|live|image|imagen|veo|tts|whisper|transcribe|diarize|moderation|instruct|search-preview|embedding|aqa|computer-use|deep-research|robotics|audio|video|sora)(?:$|[-_.])/i;

/** Bundled and live catalogs carry non-chat entries (realtime, live, image) that a text session cannot run. */
function isSelectableModel(model) {
  if (!model || typeof model.id !== 'string' || !model.id.trim()) return false;
  if (model.type !== undefined && model.type !== 'chat') return false;
  if (Array.isArray(model.input) && !model.input.includes('text')) return false;
  return !NON_CHAT_MODEL_ID.test(model.id);
}

function parseGeminiApiModels(payload) {
  const rawModels = Array.isArray(payload?.models) ? payload.models : [];
  const entries = [];
  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object') continue;
    if (!Array.isArray(entry.supportedGenerationMethods) || !entry.supportedGenerationMethods.includes('generateContent')) {
      continue;
    }
    const id = String(entry.name || '').replace(/^models\//, '').trim();
    if (!isSelectableModel({ id, input: ['text', 'image'] })) continue;
    entries.push({
      id,
      displayName: typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : id,
      inputTokenLimit: Number(entry.inputTokenLimit) || 0,
      outputTokenLimit: Number(entry.outputTokenLimit) || 0
    });
  }
  return entries;
}

function mergeGeminiModels(existingModels, apiEntries, baseUrl = GEMINI_API_BASE_URL) {
  const existingById = new Map();
  for (const model of existingModels || []) {
    if (model && typeof model.id === 'string' && !existingById.has(model.id)) {
      existingById.set(model.id, model);
    }
  }
  const seen = new Set();
  const merged = [];
  for (const entry of apiEntries || []) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const existing = existingById.get(entry.id);
    if (existing) {
      merged.push({
        ...existing,
        name: existing.name || entry.displayName || entry.id
      });
    } else {
      merged.push({
        id: entry.id,
        name: entry.displayName || entry.id,
        api: 'google-generative-ai',
        provider: 'google',
        baseUrl,
        reasoning: /gemini-(?:2\.5|3|4)|thinking/i.test(entry.id),
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: entry.inputTokenLimit > 0 ? entry.inputTokenLimit : 1048576,
        maxTokens: entry.outputTokenLimit > 0 ? entry.outputTokenLimit : 65536
      });
    }
  }
  return merged;
}

function parseOpenAiApiModels(payload) {
  const rawModels = Array.isArray(payload?.data) ? payload.data : [];
  const entries = [];
  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id || '').trim();
    if (!OPENAI_CHAT_MODEL_ID.test(id)) continue;
    if (!isSelectableModel({ id, input: ['text', 'image'] })) continue;
    entries.push({
      id,
      created: Number(entry.created) || 0
    });
  }
  entries.sort((a, b) => (b.created - a.created) || a.id.localeCompare(b.id));
  return entries;
}

function mergeOpenAiModels(existingModels, apiEntries, baseUrl = OPENAI_API_BASE_URL) {
  const existingById = new Map();
  for (const model of existingModels || []) {
    if (model && typeof model.id === 'string' && !existingById.has(model.id)) {
      existingById.set(model.id, model);
    }
  }
  const seen = new Set();
  const merged = [];
  for (const entry of apiEntries || []) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const existing = existingById.get(entry.id);
    if (existing) {
      merged.push({
        ...existing,
        name: existing.name || entry.id
      });
    } else {
      merged.push({
        id: entry.id,
        name: entry.id,
        api: 'openai-responses',
        provider: 'openai',
        baseUrl,
        reasoning: /^(?:o\d|gpt-5)(?!.*-chat-latest$)/i.test(entry.id),
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 32768
      });
    }
  }
  return merged;
}

function isSupportedPiRuntime(version = process.versions.node) {
  const match = /^(\d+)\.(\d+)/.exec(String(version));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > MIN_PI_NODE_VERSION.major
    || (major === MIN_PI_NODE_VERSION.major && minor >= MIN_PI_NODE_VERSION.minor);
}

function assertSupportedPiRuntime(version = process.versions.node) {
  if (!isSupportedPiRuntime(version)) {
    const error = new Error(`Pi SDK requires Node.js ${MIN_PI_NODE_VERSION.major}.${MIN_PI_NODE_VERSION.minor}.0 or newer; current runtime is ${version}`);
    error.code = 'RUNTIME_UNSUPPORTED';
    error.retryable = false;
    throw error;
  }
  return true;
}

function resolveProvider(provider) {
  const config = PROVIDER_MAP[provider];
  if (!config) throw new Error(`Unsupported provider: ${provider}`);
  return { id: provider, ...config };
}

function buildPrompt(request) {
  const text = typeof request.text === 'string' ? request.text.trim() : '';
  const contextText = typeof request.contextText === 'string' ? request.contextText.trim() : '';
  const sourcePrompt = request.image ? `Analyze the captured ${request.source === 'area' ? 'screen area' : 'display'} and answer the user's request.` : '';
  const parts = [contextText, sourcePrompt, text].filter(Boolean);
  if (parts.length === 0) throw new Error('Request has no text or image context');
  return parts.join('\n\n');
}

function resolveThinkingLevel(requestedLevel) {
  if (!requestedLevel || requestedLevel === 'default') return undefined;
  return REASONING_LEVELS.includes(requestedLevel) ? requestedLevel : undefined;
}

function buildRestrictedSessionOptions({ cwd, agentDir, model, thinkingLevel, modelRuntime, sessionManager, settingsManager, resourceLoader }) {
  const options = {
    cwd,
    agentDir,
    model,
    modelRuntime,
    sessionManager,
    settingsManager,
    resourceLoader,
    tools: [],
    noTools: 'all',
    extensions: [],
    skills: [],
    promptTemplates: [],
    themes: [],
    noContextFiles: true
  };
  if (thinkingLevel) options.thinkingLevel = thinkingLevel;
  return options;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part && part.type === 'text').map((part) => part.text).join('');
}

function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/api[_ -]?key|access[_ -]?token|authorization|secret|credential/i.test(message)) {
    return 'Provider authentication failed. Check connection settings.';
  }
  return message.slice(0, 400) || 'The provider request failed.';
}

function serializeGatewayError(error, fallbackCode = 'PROVIDER_ERROR') {
  if (error && typeof error === 'object' && error.code && error.message) {
    return {
      code: String(error.code),
      message: safeErrorMessage(error),
      retryable: error.retryable !== false
    };
  }
  const message = safeErrorMessage(error);
  const code = /auth|credential|api key/i.test(message) ? 'PROVIDER_AUTH' : fallbackCode;
  return { code, message, retryable: code !== 'INVALID_REQUEST' };
}

async function defaultLoadSdk() {
  return import('@earendil-works/pi-coding-agent');
}

class PiGateway {
  constructor(options = {}) {
    this.options = options;
    this.sdk = options.sdk || null;
    this.env = options.env || process.env;
    this.geminiApiBaseUrl = (options.geminiApiBaseUrl || GEMINI_API_BASE_URL).replace(/\/+$/, '');
    this.openaiApiBaseUrl = (options.openaiApiBaseUrl || OPENAI_API_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.runtimePromise = null;
    this.catalogRefreshes = new Map();
    this.activeRun = null;
    this.runs = new Map();
    this.idleWaiters = new Set();
  }
  waitForIdle() {
    if (!this.activeRun) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  notifyIdle() {
    if (this.activeRun) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  async loadSdk() {
    assertSupportedPiRuntime(this.options.nodeVersion);
    if (!this.sdk) this.sdk = await (this.options.loadSdk || defaultLoadSdk)();
    return this.sdk;
  }

  async getRuntime(sdk) {
    if (!this.runtimePromise) {
      if (this.options.runtimeFactory) {
        this.runtimePromise = Promise.resolve(this.options.runtimeFactory({ sdk }));
      } else {
        const agentDir = this.options.agentDir || path.join(os.homedir(), '.pi', 'agent');
        const catalogDir = this.options.catalogDir || path.join(resolveUserDataPath(this.options.userDataPath), 'pi');
        this.runtimePromise = sdk.ModelRuntime.create({
          authPath: path.join(agentDir, 'auth.json'),
          modelsPath: path.join(catalogDir, 'models.json'),
          catalogBaseUrl: this.options.catalogBaseUrl,
          allowModelNetwork: this.options.allowModelNetwork !== false,
          refreshOnCreate: false,
          modelRefreshTimeoutMs: this.options.modelRefreshTimeoutMs || CATALOG_REFRESH_TIMEOUT_MS
        });
      }
    }
    return this.runtimePromise;
  }

  async syncProviderFallbackAuth(runtime, provider) {
    if (typeof runtime?.getAuth !== 'function' || typeof runtime?.setRuntimeApiKey !== 'function') return;
    if (provider === 'gemini') {
      const current = await runtime.getAuth('google');
      if (current?.auth?.apiKey) return;
      const fallback = this.env?.GOOGLE_API_KEY;
      if (typeof fallback === 'string' && fallback.trim()) {
        await runtime.setRuntimeApiKey('google', fallback.trim());
      }
      return;
    }
    if (provider === 'openai') {
      const current = await runtime.getAuth('openai');
      if (current?.auth?.apiKey) return;
      const fallback = this.env?.OPENAI_API_KEY;
      if (typeof fallback === 'string' && fallback.trim()) {
        await runtime.setRuntimeApiKey('openai', fallback.trim());
      }
    }
  }

  async getGeminiApiKey(runtime) {
    let resolvedRuntime = runtime;
    if (!resolvedRuntime) {
      try {
        const sdk = await this.loadSdk();
        resolvedRuntime = await this.getRuntime(sdk);
      } catch {
        const error = new Error('Pi could not resolve provider authentication.');
        error.code = 'PROVIDER_AUTH';
        error.retryable = false;
        throw error;
      }
    }
    await this.syncProviderFallbackAuth(resolvedRuntime, 'gemini');
    const resolved = await resolvedRuntime?.getAuth?.('google');
    const apiKey = resolved?.auth?.apiKey;
    return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;
  }

  async fetchGeminiApiModels(apiKey, timeoutMs) {
    if (!apiKey || typeof this.fetchImpl !== 'function') return null;
    const collected = [];
    let pageToken = '';
    for (let page = 0; page < GEMINI_MAX_MODEL_PAGES; page += 1) {
      const url = new URL(`${this.geminiApiBaseUrl}/models`);
      url.searchParams.set('pageSize', '200');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      try {
        const response = await this.fetchImpl(url.toString(), {
          headers: {
            'x-goog-api-key': apiKey,
            accept: 'application/json'
          },
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response?.ok) return null;
        const payload = await response.json();
        collected.push(...parseGeminiApiModels(payload));
        pageToken = typeof payload?.nextPageToken === 'string' ? payload.nextPageToken.trim() : '';
        if (!pageToken) break;
      } catch {
        return null;
      }
    }
    return collected;
  }

  async fetchOpenAiApiModels(apiKey, timeoutMs) {
    if (!apiKey || typeof this.fetchImpl !== 'function') return null;
    try {
      const response = await this.fetchImpl(`${this.openaiApiBaseUrl}/models`, {
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: 'application/json'
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response?.ok) return null;
      const payload = await response.json();
      return parseOpenAiApiModels(payload);
    } catch {
      return null;
    }
  }

  refreshCatalog(runtime, providerId) {
    if (!this.catalogRefreshes) this.catalogRefreshes = new Map();
    if (!this.catalogRefreshes.has(providerId)) {
      const allowNetwork = this.options.allowModelNetwork !== false;
      const timeout = this.options.modelRefreshTimeoutMs || CATALOG_REFRESH_TIMEOUT_MS;
      const refresh = (async () => {
        if (runtime.refresh) {
          await Promise.resolve(runtime.refresh({ providers: [providerId], allowNetwork, signal: AbortSignal.timeout(timeout) })).catch(() => {});
        }
        if (
          providerId === 'google'
          && allowNetwork
          && !this.env?.PI_OFFLINE
          && typeof this.fetchImpl === 'function'
          && typeof runtime.registerProvider === 'function'
        ) {
          const apiKey = await this.getGeminiApiKey(runtime).catch(() => null);
          if (apiKey) {
            const entries = await this.fetchGeminiApiModels(apiKey, timeout);
            if (Array.isArray(entries) && entries.length > 0) {
              const merged = mergeGeminiModels(runtime.getModels?.('google') || [], entries, this.geminiApiBaseUrl);
              if (merged.length > 0) {
                runtime.registerProvider('google', { models: merged });
              }
            }
          }
        }
        if (
          providerId === 'openai'
          && allowNetwork
          && !this.env?.PI_OFFLINE
          && typeof this.fetchImpl === 'function'
          && typeof runtime.registerProvider === 'function'
        ) {
          const apiKey = await this.getOpenAiApiKey(runtime).catch(() => null);
          if (apiKey) {
            const entries = await this.fetchOpenAiApiModels(apiKey, timeout);
            if (Array.isArray(entries) && entries.length > 0) {
              const merged = mergeOpenAiModels(runtime.getModels?.('openai') || [], entries, this.openaiApiBaseUrl);
              if (merged.length > 0) {
                runtime.registerProvider('openai', { models: merged });
              }
            }
          }
        }
      })().catch(() => {});
      this.catalogRefreshes.set(providerId, refresh);
    }
    return this.catalogRefreshes.get(providerId);
  }
  async getOpenAiApiKey(runtime) {
    let resolvedRuntime = runtime;
    if (!resolvedRuntime) {
      try {
        const sdk = await this.loadSdk();
        resolvedRuntime = await this.getRuntime(sdk);
      } catch {
        const error = new Error('Pi could not resolve provider authentication.');
        error.code = 'PROVIDER_AUTH';
        error.retryable = false;
        throw error;
      }
    }
    await this.syncProviderFallbackAuth(resolvedRuntime, 'openai');
    const providerAuth = await resolvedRuntime?.getAuth?.('openai');
    const apiKey = providerAuth?.auth?.apiKey;
    return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;
  }

  resolveModel(runtime, provider, requestedModel) {
    const config = resolveProvider(provider || 'openai-codex');
    const models = runtime.getModels?.(config.piProvider) || [];
    const findModel = (modelId) => runtime.getModel?.(config.piProvider, modelId) || models.find((model) => model.id === modelId);
    const requested = requestedModel && requestedModel !== 'default' ? requestedModel : '';
    if (!requested) {
      const candidates = [config.defaultModel, ...(config.preferredDefaults || [])].filter(Boolean);
      for (const candidate of candidates) {
        const match = findModel(candidate);
        if (match) return match;
      }
      return models.find(isSelectableModel) || models[0];
    }
    const model = findModel(requested);
    if (model) return model;
    const error = new Error(`Model ${requested} is not available for provider ${config.piProvider}`);
    error.code = 'MODEL_UNAVAILABLE';
    error.retryable = false;
    throw error;
  }

  async saveProviderApiKey(provider, apiKey) {
    const config = resolveProvider(provider);
    if (config.id === 'openai-codex') {
      const error = new Error('OpenAI Codex uses Pi OAuth login rather than an API key.');
      error.code = 'PROVIDER_AUTH_UNSUPPORTED';
      error.retryable = false;
      throw error;
    }
    const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!trimmed || trimmed.length > 512 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
      const error = new Error('API key must be a non-empty value without whitespace or control characters.');
      error.code = 'INVALID_API_KEY';
      error.retryable = false;
      throw error;
    }
    const sdk = await this.loadSdk();
    const runtime = await this.getRuntime(sdk);
    if (typeof runtime.removeRuntimeApiKey === 'function') {
      await runtime.removeRuntimeApiKey(config.piProvider);
    }
    if (typeof runtime.login !== 'function') {
      const error = new Error('Pi SDK credential storage is unavailable.');
      error.code = 'PROVIDER_AUTH';
      error.retryable = false;
      throw error;
    }
    await runtime.login(config.piProvider, 'api_key', { prompt: async () => trimmed });
    this.catalogRefreshes?.delete(config.piProvider);
    return {
      provider: config.id,
      configured: true,
      source: 'pi-auth',
      maskedSuffix: `...${trimmed.slice(-4)}`,
      stored: true
    };
  }

  async clearProviderApiKey(provider) {
    const config = resolveProvider(provider);
    if (config.id === 'openai-codex') {
      const error = new Error('OpenAI Codex uses Pi OAuth login rather than an API key.');
      error.code = 'PROVIDER_AUTH_UNSUPPORTED';
      error.retryable = false;
      throw error;
    }
    const sdk = await this.loadSdk();
    const runtime = await this.getRuntime(sdk);
    if (typeof runtime.logout !== 'function') {
      const error = new Error('Pi SDK credential storage is unavailable.');
      error.code = 'PROVIDER_AUTH';
      error.retryable = false;
      throw error;
    }
    await runtime.logout(config.piProvider);
    if ((config.piProvider === 'google' || config.piProvider === 'openai') && typeof runtime.unregisterProvider === 'function') {
      runtime.unregisterProvider(config.piProvider);
    }
    this.catalogRefreshes?.delete(config.piProvider);
    await this.syncProviderFallbackAuth(runtime, config.id);
    return { provider: config.id, cleared: true };
  }

  async listModels(provider) {
    const config = resolveProvider(provider || 'openai-codex');
    const catalog = { provider: config.id, available: false, defaultModel: config.defaultModel, resolvedDefaultModel: null, models: [] };
    try {
      const sdk = await this.loadSdk();
      const runtime = await this.getRuntime(sdk);
      await this.syncProviderFallbackAuth(runtime, config.id);
      await this.refreshCatalog(runtime, config.piProvider);
      catalog.models = (runtime.getModels?.(config.piProvider) || [])
        .filter(isSelectableModel)
        .map((model) => ({ id: model.id, name: model.name || model.id }));
      catalog.resolvedDefaultModel = this.resolveModel(runtime, config.id, 'default')?.id || null;
      catalog.available = true;
    } catch {
      // The settings picker offers the provider default only while the catalog is unavailable.
    }
    return catalog;
  }

  async createSession(request, sdk, runtime, prompt) {
    const provider = resolveProvider(request.provider || 'openai-codex');
    await this.syncProviderFallbackAuth(runtime, provider.id);
    await this.refreshCatalog(runtime, provider.piProvider);
    const model = this.resolveModel(runtime, provider.id, request.model);
    if (!model) {
      const error = new Error(`Model is unavailable for provider ${provider.id}`);
      error.code = 'MODEL_UNAVAILABLE';
      error.retryable = false;
      throw error;
    }
    const cwd = this.options.cwd || process.cwd();
    const agentDir = this.options.agentDir || path.join(os.homedir(), '.pi', 'agent');
    const sessionManager = sdk.SessionManager?.inMemory ? sdk.SessionManager.inMemory(cwd) : undefined;
    const settingsManager = sdk.SettingsManager?.inMemory
      ? sdk.SettingsManager.inMemory({ retry: { enabled: false } })
      : sdk.SettingsManager?.create
        ? sdk.SettingsManager.create(cwd, agentDir)
        : undefined;
    const resourceLoader = sdk.DefaultResourceLoader
      ? new sdk.DefaultResourceLoader({
          cwd,
          agentDir,
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          systemPrompt: request.systemPrompt || undefined
        })
      : undefined;
    if (resourceLoader?.reload) await resourceLoader.reload();

    const thinkingLevel = resolveThinkingLevel(request.reasoningLevel);
    const sessionOptions = buildRestrictedSessionOptions({
      cwd,
      agentDir,
      model,
      thinkingLevel,
      modelRuntime: runtime,
      sessionManager,
      settingsManager,
      resourceLoader
    });
    const createAgentSession = this.options.sessionFactory || sdk.createAgentSession;
    if (typeof createAgentSession !== 'function') throw new Error('Pi SDK session factory is unavailable');
    const result = await createAgentSession(sessionOptions);
    return { session: result.session || result, model, prompt };
  }

  emit(run, event) {
    validateEvent(event);
    run.events.push(event);
    if (typeof run.onEvent === 'function') run.onEvent(event);
  }

  async abort(requestId) {
    const run = requestId ? this.runs.get(requestId) : this.activeRun;
    if (!run) return false;
    run.cancelled = true;
    run.controller.abort();
    try {
      await run.session?.abort?.();
    } catch {
      // The request is already being cancelled; its terminal event is authoritative.
    }
    return true;
  }

  async executeRequest(request, onEvent) {
    validateRequest(request);
    const normalizedRequest = {
      ...request,
      provider: request.provider || this.options.provider || 'openai-codex'
    };
    const run = {
      request: normalizedRequest,
      onEvent,
      controller: new AbortController(),
      session: null,
      events: [],
      cancelled: false,
      timedOut: false,
      completed: false,
      providerError: null
    };
    if (this.activeRun) await this.abort(this.activeRun.request.requestId);
    this.activeRun = run;
    this.runs.set(normalizedRequest.requestId, run);
    this.emit(run, { requestId: normalizedRequest.requestId, sessionId: normalizedRequest.sessionId, type: 'started' });

    const timeoutMs = normalizedRequest.timeoutMs || this.options.timeoutMs || DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      run.timedOut = true;
      run.controller.abort();
      void run.session?.abort?.();
    }, timeoutMs);
    let unsubscribe;
    let imageData = normalizedRequest.image?.data;
    try {
      const sdk = await this.loadSdk();
      const runtime = await this.getRuntime(sdk);
      if (run.controller.signal.aborted) throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
      const prompt = buildPrompt(normalizedRequest);
      const prepared = await this.createSession(normalizedRequest, sdk, runtime, prompt);
      run.session = prepared.session;
      unsubscribe = run.session.subscribe?.((event) => {
        if (run.cancelled || run.timedOut) return;
        if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
          this.emit(run, {
            requestId: normalizedRequest.requestId,
            sessionId: normalizedRequest.sessionId,
            type: 'delta',
            delta: event.assistantMessageEvent.delta
          });
        }
        if (event.type === 'message_end' && event.message?.role === 'assistant') {
          if (event.message.stopReason === 'error') {
            const error = new Error(event.message.errorMessage || 'Provider request failed');
            error.code = 'PROVIDER_ERROR';
            error.retryable = true;
            run.providerError = error;
            return;
          }
          if (event.message.stopReason === 'aborted') {
            run.cancelled = true;
            return;
          }
          const text = contentToText(event.message.content);
          if (text && !run.events.some((item) => item.type === 'delta')) {
            this.emit(run, { requestId: normalizedRequest.requestId, sessionId: normalizedRequest.sessionId, type: 'delta', delta: text });
          }
        }
      });
      const images = imageData ? [{ type: 'image', data: imageData, mimeType: normalizedRequest.image.mimeType }] : undefined;
      imageData = null;
      await run.session.prompt(prompt, images ? { images } : undefined);
      if (run.cancelled || run.timedOut || run.controller.signal.aborted) {
        if (run.timedOut) throw Object.assign(new Error('The provider request timed out'), { code: 'TIMEOUT', retryable: true });
        throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
      }
      if (run.providerError) throw run.providerError;
      run.completed = true;
      this.emit(run, { requestId: normalizedRequest.requestId, sessionId: normalizedRequest.sessionId, type: 'completed' });
    } catch (error) {
      if (run.timedOut) {
        this.emit(run, {
          requestId: normalizedRequest.requestId,
          sessionId: normalizedRequest.sessionId,
          type: 'failed',
          error: { code: 'TIMEOUT', message: 'The provider took too long to respond.', retryable: true }
        });
      } else if (run.cancelled || error?.name === 'AbortError' || run.controller.signal.aborted) {
        this.emit(run, { requestId: normalizedRequest.requestId, sessionId: normalizedRequest.sessionId, type: 'cancelled' });
      } else {
        const serialized = serializeGatewayError(error);
        this.emit(run, { requestId: normalizedRequest.requestId, sessionId: normalizedRequest.sessionId, type: 'failed', error: serialized });
      }
    } finally {
      clearTimeout(timer);
      imageData = null;
      unsubscribe?.();
      try {
        run.session?.dispose?.();
      } catch {
        // Disposal is best effort after a terminal event.
      }
      if (this.runs.get(normalizedRequest.requestId) === run) this.runs.delete(normalizedRequest.requestId);
      if (this.activeRun === run) {
        this.activeRun = null;
        this.notifyIdle();
      }
    }
    return run.events;
  }

  abortActivePiRun(requestId) {
    return this.abort(requestId);
  }

  /**
   * Executes an isolated, restricted Pi session without preempting or modifying `this.activeRun`.
   * Used by background Meeting Copilot lanes so parallel tasks never abort user overlay prompts.
   */
  async runDetachedRequest(request, onEvent, externalSignal) {
    validateRequest(request);
    const normalizedRequest = {
      ...request,
      provider: request.provider || this.options.provider || 'openai-codex'
    };
    const controller = new AbortController();
    const timeoutMs = normalizedRequest.timeoutMs || this.options.timeoutMs || DEFAULT_TIMEOUT_MS;
    let session = null;
    let cancelled = false;
    let timedOut = false;
    let providerError = null;
    let output = '';
    let unsubscribe;
    let imageData = normalizedRequest.image?.data || null;

    const abortRun = () => {
      cancelled = true;
      controller.abort();
      void session?.abort?.();
    };
    if (externalSignal?.aborted) {
      return { status: 'cancelled', text: '' };
    }
    externalSignal?.addEventListener?.('abort', abortRun, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      void session?.abort?.();
    }, timeoutMs);
    timer.unref?.();

    try {
      const sdk = await this.loadSdk();
      const runtime = await this.getRuntime(sdk);
      if (controller.signal.aborted) return { status: 'cancelled', text: '' };
      const prompt = buildPrompt(normalizedRequest);
      const prepared = await this.createSession(normalizedRequest, sdk, runtime, prompt);
      session = prepared.session;
      unsubscribe = session.subscribe?.((event) => {
        if (cancelled || timedOut) return;
        if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
          const delta = event.assistantMessageEvent.delta || '';
          output += delta;
          onEvent?.({
            requestId: normalizedRequest.requestId,
            sessionId: normalizedRequest.sessionId,
            type: 'delta',
            delta
          });
        }
        if (event.type === 'message_end' && event.message?.role === 'assistant') {
          if (event.message.stopReason === 'error') {
            const error = new Error(event.message.errorMessage || 'Provider request failed');
            error.code = 'PROVIDER_ERROR';
            error.retryable = true;
            providerError = error;
            return;
          }
          if (event.message.stopReason === 'aborted') {
            cancelled = true;
            return;
          }
          const text = contentToText(event.message.content);
          if (text && !output) {
            output = text;
            onEvent?.({
              requestId: normalizedRequest.requestId,
              sessionId: normalizedRequest.sessionId,
              type: 'delta',
              delta: text
            });
          }
        }
      });
      const images = imageData ? [{ type: 'image', data: imageData, mimeType: normalizedRequest.image.mimeType }] : undefined;
      imageData = null;
      await session.prompt(prompt, images ? { images } : undefined);
      if (timedOut) {
        return { status: 'failed', text: output, error: { code: 'TIMEOUT', message: 'The provider took too long to respond.', retryable: true } };
      }
      if (cancelled || controller.signal.aborted) {
        return { status: 'cancelled', text: output };
      }
      if (providerError) throw providerError;
      return { status: 'completed', text: output };
    } catch (error) {
      if (cancelled || error?.name === 'AbortError' || controller.signal.aborted) {
        return { status: 'cancelled', text: output };
      }
      return { status: 'failed', text: output, error: serializeGatewayError(error) };
    } finally {
      clearTimeout(timer);
      imageData = null;
      externalSignal?.removeEventListener?.('abort', abortRun);
      unsubscribe?.();
      try {
        session?.dispose?.();
      } catch {
        // Best-effort session disposal.
      }
    }
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  GEMINI_API_BASE_URL,
  MIN_PI_NODE_VERSION,
  OPENAI_API_BASE_URL,
  PROVIDER_MAP,
  PiGateway,
  assertSupportedPiRuntime,
  buildPrompt,
  buildRestrictedSessionOptions,
  contentToText,
  isSelectableModel,
  isSupportedPiRuntime,
  mergeGeminiModels,
  mergeOpenAiModels,
  parseGeminiApiModels,
  parseOpenAiApiModels,
  resolveProvider,
  resolveThinkingLevel,
  serializeGatewayError
};
