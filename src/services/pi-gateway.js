const os = require('node:os');
const path = require('node:path');
const { validateEvent, validateRequest } = require('../shared/contracts');

const PROVIDER_MAP = Object.freeze({
  'openai-codex': Object.freeze({ piProvider: 'openai-codex', env: ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'], defaultModel: 'gpt-5.5' }),
  openai: Object.freeze({ piProvider: 'openai', env: ['OPENAI_API_KEY'], defaultModel: 'gpt-5.5' }),
  deepseek: Object.freeze({ piProvider: 'deepseek', env: ['DEEPSEEK_API_KEY'], defaultModel: 'deepseek-v4-pro' }),
  gemini: Object.freeze({ piProvider: 'google', env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], defaultModel: 'gemini-3.1-pro-preview' })
});
const DEFAULT_TIMEOUT_MS = 120000;
const MIN_PI_NODE_VERSION = Object.freeze({ major: 22, minor: 19 });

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

function buildRestrictedSessionOptions({ cwd, agentDir, model, modelRuntime, sessionManager, settingsManager, resourceLoader }) {
  return {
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
    this.runtimePromise = null;
    this.activeRun = null;
    this.runs = new Map();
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
        this.runtimePromise = sdk.ModelRuntime.create({
          authPath: path.join(agentDir, 'auth.json'),
          modelsPath: null,
          allowModelNetwork: false
        });
      }
    }
    return this.runtimePromise;
  }

  resolveModel(runtime, provider, requestedModel) {
    const config = resolveProvider(provider || 'openai-codex');
    const modelId = requestedModel && requestedModel !== 'default' ? requestedModel : config.defaultModel;
    const exact = runtime.getModel?.(config.piProvider, modelId);
    if (exact) return exact;
    const models = runtime.getModels?.(config.piProvider) || [];
    return models.find((model) => model.id === modelId) || models[0];
  }

  async createSession(request, sdk, runtime, prompt) {
    const provider = resolveProvider(request.provider || 'openai-codex');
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

    const sessionOptions = buildRestrictedSessionOptions({
      cwd,
      agentDir,
      model,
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
      if (this.activeRun === run) this.activeRun = null;
    }
    return run.events;
  }

  abortActivePiRun(requestId) {
    return this.abort(requestId);
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MIN_PI_NODE_VERSION,
  PROVIDER_MAP,
  PiGateway,
  assertSupportedPiRuntime,
  buildPrompt,
  buildRestrictedSessionOptions,
  contentToText,
  isSupportedPiRuntime,
  resolveProvider,
  serializeGatewayError
};
