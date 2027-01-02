const { logger } = require('../shared/logger');

const { validateEvent, validateRequest } = require('../shared/contracts');
const { validateMeetingId } = require('../services/meeting-store');
const { API_KEY_PROVIDERS, PROVIDERS, getAuthStatus } = require('../services/settings-store');
const { validatePcmChunk } = require('../services/transcription-service');

const IPC_CHANNELS = Object.freeze({
  prompt: 'clueless:prompt',
  captureDisplay: 'clueless:capture-display',
  captureArea: 'clueless:capture-area',
  abort: 'clueless:abort',
  getSettings: 'clueless:get-settings',
  getModels: 'clueless:get-models',
  getProviderAuth: 'clueless:get-provider-auth',
  saveProviderApiKey: 'clueless:save-provider-api-key',
  clearProviderApiKey: 'clueless:clear-provider-api-key',
  saveSettings: 'clueless:save-settings',
  clearSession: 'clueless:clear-session',
  getCapabilities: 'clueless:get-capabilities',
  setClickThrough: 'clueless:set-click-through',
  event: 'clueless:event',
  state: 'clueless:state',
  shortcut: 'clueless:shortcut',
  quit: 'clueless:quit',
  meetingStatus: 'clueless:meeting-status',
  startMeeting: 'clueless:meeting-start',
  beginMeetingCapture: 'clueless:meeting-begin-capture',
  appendMeetingAudio: 'clueless:meeting-audio',
  stopMeeting: 'clueless:meeting-stop',
  cancelMeeting: 'clueless:meeting-cancel',
  exportMeeting: 'clueless:meeting-export',
  downloadSherpaModel: 'clueless:meeting-download-sherpa-model',
  meetingEvent: 'clueless:meeting-event',
  meetingCaptureDiagnostic: 'clueless:meeting-capture-diagnostic',
  kbGet: 'clueless:kb-get',
  kbSetEnabled: 'clueless:kb-set-enabled',
  kbSetActive: 'clueless:kb-set-active',
  kbSaveProfile: 'clueless:kb-save-profile',
  kbDeleteProfile: 'clueless:kb-delete-profile',
  kbAddNote: 'clueless:kb-add-note',
  kbImportFile: 'clueless:kb-import-file',
  kbDeleteDoc: 'clueless:kb-delete-doc',
  watchStatus: 'clueless:watch-status',
  watchStart: 'clueless:watch-start',
  watchPause: 'clueless:watch-pause',
  watchResume: 'clueless:watch-resume',
  watchTogglePause: 'clueless:watch-toggle-pause',
  watchStop: 'clueless:watch-stop',
  watchUpdateOptions: 'clueless:watch-update-options',
  watchEvent: 'clueless:watch-event'
});

function createId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function safeError(error, fallbackCode = 'IPC_ERROR') {
  const code = error?.code || fallbackCode;
  const rawMessage = error instanceof Error ? error.message : String(error || 'Request failed');
  const message = /api[_ -]?key|access[_ -]?token|authorization|secret|credential/i.test(rawMessage)
    ? 'Provider authentication failed. Check connection settings.'
    : rawMessage.slice(0, 400);
  return { code: String(code), message, retryable: error?.retryable !== false };
}

function buildContextText(history) {
  return history
    .slice(-20)
    .map((event) => {
      const text = event.text || event.ocrText || event.delta || event.transcript;
      return typeof text === 'string' && text.trim() ? `${event.type || 'event'}: ${text.trim()}` : '';
    })
    .filter(Boolean)
    .join('\n');
}
function validateMeetingPayload(payload, fields) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Meeting IPC payload must be an object');
  }
  const keys = Object.keys(payload);
  if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
    throw new Error('Meeting IPC payload has invalid fields');
  }
  if (fields.includes('meetingId')) validateMeetingId(payload.meetingId);
  if (fields.includes('pcm')) validatePcmChunk(payload.pcm);
  return payload;
}

function validateMeetingCaptureDiagnostic(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Meeting capture diagnostic must be an object');
  }
  const fields = {
    'start-click': ['stage', 'source'],
    blocked: ['stage', 'source', 'reason'],
    'request-start': ['stage', 'source'],
    'request-failed': ['stage', 'source', 'errorName', 'errorMessage']
  };
  const expected = Object.prototype.hasOwnProperty.call(fields, payload.stage) ? fields[payload.stage] : null;
  const keys = Reflect.ownKeys(payload);
  if (!expected || keys.length !== expected.length || keys.some((key) => typeof key !== 'string' || !expected.includes(key))) {
    throw new Error('Meeting capture diagnostic has invalid fields');
  }
  if (!['system-audio', 'microphone', 'invalid'].includes(payload.source)) {
    throw new Error('Meeting capture diagnostic has invalid source');
  }
  if (payload.source === 'invalid' && !['start-click', 'blocked'].includes(payload.stage)) {
    throw new Error('Meeting capture diagnostic has invalid source');
  }
  if (payload.stage === 'blocked') {
    if (!['transcription-unconfigured', 'meeting-active', 'invalid-source'].includes(payload.reason)) {
      throw new Error('Meeting capture diagnostic has invalid reason');
    }
    if (payload.reason === 'invalid-source' && payload.source !== 'invalid') {
      throw new Error('Meeting capture diagnostic has invalid reason');
    }
  }
  const diagnostic = { stage: payload.stage, source: payload.source };
  if (payload.stage === 'blocked') diagnostic.reason = payload.reason;
  if (payload.stage === 'request-failed') {
    if (typeof payload.errorName !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(payload.errorName)) {
      throw new Error('Meeting capture diagnostic has invalid error name');
    }
    if (typeof payload.errorMessage !== 'string' || payload.errorMessage.length > 240 || /[\u0000-\u001f\u007f]/.test(payload.errorMessage)) {
      throw new Error('Meeting capture diagnostic has invalid error message');
    }
    diagnostic.errorName = payload.errorName;
    diagnostic.errorMessage = payload.errorMessage.replace(/\b(?:(?:https?|file|ftp|wss?|data|blob|mailto|javascript|chrome-extension|devtools):[^\s]+|[a-z][a-z0-9+.-]{0,31}:\/\/[^\s]+|www\.[^\s]+)/gi, '[url]');
  }
  return diagnostic;
}


function assertMeetingSender(event, overlayController) {
  const sender = event?.sender;
  if (!sender || sender !== overlayController?.getWindow?.()?.webContents) {
    throw new Error('Meeting IPC is available only to the overlay renderer');
  }
  return sender;
}

function validateAllowedFields(payload, allowed, required = []) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Knowledge Base IPC payload must be an object');
  }
  const keys = Reflect.ownKeys(payload);
  if (keys.some((key) => typeof key !== 'string' || !allowed.includes(key))) {
    throw new Error('Knowledge Base IPC payload has invalid fields');
  }
  for (const field of required) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) {
      throw new Error(`Knowledge Base IPC payload missing required field: ${field}`);
    }
  }
  return payload;
}

function registerIpcHandlers(options) {
  const {
    ipcMain,
    app,
    gateway,
    captureService,
    settingsStore,
    sessionStore,
    promptCatalog,
    capabilitiesProvider,
    overlayController,
    meetingService,
    screenWatchService,
    knowledgeStore,
    dialog,
    ownerWindow
  } = options;
  if (!ipcMain || !app || typeof app.quit !== 'function' || !gateway || !captureService || !settingsStore || !sessionStore || !promptCatalog) {
    throw new Error('IPC registration requires main-process services');
  }
  const handlers = new Map();
  let meetingOwner = null;
  let watchOwner = null;
  const unsubscribeMeetingEvents = meetingService?.onEvent?.((payload) => {
    if (!meetingOwner || meetingOwner.isDestroyed?.()) return;
    meetingOwner.send(IPC_CHANNELS.meetingEvent, payload);
  });
  const unsubscribeWatchEvents = screenWatchService?.onEvent?.((payload) => {
    if (!watchOwner || watchOwner.isDestroyed?.()) return;
    watchOwner.send(IPC_CHANNELS.watchEvent, payload);
  });

  const sendEvent = (event, payload) => {
    validateEvent(payload);
    if (!event.sender.isDestroyed?.()) event.sender.send(IPC_CHANNELS.event, payload);
  };
  const sendState = (event, payload) => {
    if (!event.sender.isDestroyed?.()) event.sender.send(IPC_CHANNELS.state, payload);
  };
  const decorateRequest = async (payload, internal = false) => {
    validateRequest(payload);
    if (!internal && payload.image?.data) throw new Error('Renderer image payloads are not accepted');
    const publicSettings = settingsStore.getPublicSettings();
    const sessionId = payload.sessionId;
    const history = payload.contextPolicy === 'none' ? [] : sessionStore.getHistory(sessionId);
    const baseSystemPrompt = promptCatalog.getSkillPrompt(payload.skill || publicSettings.skill, payload.language || publicSettings.language);
    const baseContextText = payload.contextText || buildContextText(history);
    let kbPromptContext = '';
    if (publicSettings.knowledgeBaseGeneral !== false && knowledgeStore && typeof knowledgeStore.buildContextForQuery === 'function') {
      const query = [payload.text, baseContextText].filter(Boolean).join('\n').trim();
      try {
        const kbResult = await knowledgeStore.buildContextForQuery(query);
        if (kbResult?.promptContext) kbPromptContext = kbResult.promptContext;
      } catch {
        // Knowledge Base read failures must never block general prompts or captures.
      }
    }
    const systemPrompt = kbPromptContext
      ? `${baseSystemPrompt}\n\nUser Knowledge Base (use this context when relevant and follow any preferred response style; do not invent facts not supported by it):\n${kbPromptContext}`
      : baseSystemPrompt;
    const request = {
      ...payload,
      provider: payload.provider || publicSettings.provider,
      model: payload.model || publicSettings.model,
      reasoningLevel: payload.reasoningLevel || publicSettings.reasoningLevel,
      skill: payload.skill || publicSettings.skill,
      language: payload.language || publicSettings.language,
      systemPrompt,
      contextText: baseContextText
    };
    validateRequest(request);
    return request;
  };
  const dispatch = async (event, request) => {
    sessionStore.appendEvent({
      sessionId: request.sessionId,
      type: 'user',
      source: request.source,
      text: request.text || request.contextText || '',
      ocrText: request.contextText || ''
    });
    let assistantText = '';
    return gateway.executeRequest(request, (gatewayEvent) => {
      if (gatewayEvent.type === 'delta') assistantText += gatewayEvent.delta || '';
      if (gatewayEvent.type === 'completed' && assistantText) {
        sessionStore.appendEvent({
          sessionId: request.sessionId,
          requestId: request.requestId,
          type: 'assistant',
          text: assistantText
        });
      }
      sendEvent(event, gatewayEvent);
    });
  };
  const handle = (channel, listener) => {
    ipcMain.removeHandler?.(channel);
    ipcMain.handle(channel, listener);
    handlers.set(channel, listener);
  };

  handle(IPC_CHANNELS.prompt, async (event, payload) => {
    const request = await decorateRequest(payload);
    await dispatch(event, request);
    return { requestId: request.requestId, sessionId: request.sessionId };
  });

  const capture = (source) => async (event, payload = {}) => {
    const requestId = payload.requestId || createId('req');
    const sessionId = payload.sessionId || createId('session');
    try {
      const captureOptions = {
        requestId,
        sessionId,
        selection: payload.selection,
        contextText: payload.contextText
      };
      const captured = source === 'display'
        ? await captureService.captureDisplay(captureOptions)
        : await captureService.captureArea(captureOptions);
      const request = await decorateRequest({
        ...captured,
        requestId,
        sessionId,
        source,
        text: payload.text,
        contextPolicy: payload.contextPolicy || 'recent'
      }, true);
      sendEvent(event, { requestId, sessionId, type: 'capture' });
      await dispatch(event, request);
      return { requestId, sessionId };
    } catch (error) {
      if (error.code === 'CAPTURE_CANCELLED') return { requestId, sessionId, cancelled: true };
      sendEvent(event, { requestId, sessionId, type: 'failed', error: safeError(error, 'CAPTURE_FAILED') });
      return { requestId, sessionId, error: safeError(error, 'CAPTURE_FAILED') };
    }
  };
  handle(IPC_CHANNELS.captureDisplay, capture('display'));
  handle(IPC_CHANNELS.captureArea, capture('area'));
  handle(IPC_CHANNELS.setClickThrough, async (_event, payload = {}) => {
    const enabled = Boolean(payload.enabled);
    overlayController?.setClickThrough?.(enabled);
    return { enabled };
  });

  handle(IPC_CHANNELS.abort, async (_event, payload = {}) => ({ aborted: await gateway.abortActivePiRun(payload.requestId) }));
  handle(IPC_CHANNELS.getSettings, async () => settingsStore.getPublicSettings());
  const listProviderModels = async (provider) => {
    if (!PROVIDERS.includes(provider)) {
      const error = new Error(`Unsupported provider: ${provider}`);
      error.code = 'PROVIDER_UNSUPPORTED';
      error.retryable = false;
      throw error;
    }
    if (!gateway.listModels) return { provider, available: false, defaultModel: null, resolvedDefaultModel: null, models: [] };
    return gateway.listModels(provider);
  };
  handle(IPC_CHANNELS.getModels, async (_event, payload = {}) =>
    listProviderModels(payload.provider || settingsStore.getPublicSettings().provider));
  const resolveProviderAuth = (provider) => (
    typeof settingsStore.getProviderAuth === 'function'
      ? settingsStore.getProviderAuth(provider)
      : getAuthStatus(provider)
  );
  handle(IPC_CHANNELS.getProviderAuth, async (_event, payload = {}) => {
    const provider = payload?.provider || settingsStore.getPublicSettings().provider;
    if (!PROVIDERS.includes(provider)) {
      const error = new Error(`Unsupported provider: ${provider}`);
      error.code = 'PROVIDER_UNSUPPORTED';
      error.retryable = false;
      throw error;
    }
    return { provider, auth: resolveProviderAuth(provider) };
  });
  handle(IPC_CHANNELS.saveProviderApiKey, async (_event, payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      const error = new Error('Provider API key payload must be an object.');
      error.code = 'INVALID_API_KEY';
      error.retryable = false;
      throw error;
    }
    const provider = payload.provider;
    if (!API_KEY_PROVIDERS.includes(provider)) {
      const error = new Error(`Provider ${provider} does not accept an API key.`);
      error.code = 'PROVIDER_AUTH_UNSUPPORTED';
      error.retryable = false;
      throw error;
    }
    if (typeof payload.apiKey !== 'string' || !payload.apiKey.trim()) {
      const error = new Error('API key must be a non-empty string.');
      error.code = 'INVALID_API_KEY';
      error.retryable = false;
      throw error;
    }
    if (typeof gateway.saveProviderApiKey !== 'function') {
      const error = new Error('Provider API key storage is unavailable.');
      error.code = 'PROVIDER_AUTH';
      error.retryable = false;
      throw error;
    }
    await gateway.saveProviderApiKey(provider, payload.apiKey);
    return { provider, auth: resolveProviderAuth(provider) };
  });
  handle(IPC_CHANNELS.clearProviderApiKey, async (_event, payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      const error = new Error('Provider API key payload must be an object.');
      error.code = 'INVALID_API_KEY';
      error.retryable = false;
      throw error;
    }
    const provider = payload.provider;
    if (!API_KEY_PROVIDERS.includes(provider)) {
      const error = new Error(`Provider ${provider} does not accept an API key.`);
      error.code = 'PROVIDER_AUTH_UNSUPPORTED';
      error.retryable = false;
      throw error;
    }
    if (typeof gateway.clearProviderApiKey !== 'function') {
      const error = new Error('Provider API key storage is unavailable.');
      error.code = 'PROVIDER_AUTH';
      error.retryable = false;
      throw error;
    }
    await gateway.clearProviderApiKey(provider);
    return { provider, auth: resolveProviderAuth(provider) };
  });
  handle(IPC_CHANNELS.saveSettings, async (_event, patch) => {
    if (patch?.model && patch.model !== 'default') {
      const catalog = await listProviderModels(patch.provider || settingsStore.getPublicSettings().provider);
      if (catalog.available && !catalog.models.some((model) => model.id === patch.model)) {
        const error = new Error(`Model ${patch.model} is not available for provider ${catalog.provider}. Pick one of the listed models.`);
        error.code = 'MODEL_UNAVAILABLE';
        error.retryable = false;
        throw error;
      }
    }
    const settings = settingsStore.saveSettings(patch);
    overlayController?.applySettings?.(settings);
    return settings;
  });
  handle(IPC_CHANNELS.clearSession, async (event, payload = {}) => {
    if (typeof payload.sessionId !== 'string' || !payload.sessionId) throw new Error('clear-session requires sessionId');
    const cleared = sessionStore.clearSession(payload.sessionId);
    sendState(event, { sessionId: payload.sessionId, state: 'ready', message: 'Session cleared' });
    return { sessionId: payload.sessionId, cleared };
  });
  handle(IPC_CHANNELS.getCapabilities, async () => capabilitiesProvider?.() || {});
  handle(IPC_CHANNELS.quit, async () => {
    app.quit();
    return { quitting: true };
  });
  if (meetingService) {
    const meetingInvoke = (channel, fields, operation) => handle(channel, async (event, payload) => {
      const sender = assertMeetingSender(event, overlayController);
      if (!fields.length && payload !== undefined) throw new Error('Meeting IPC payload is not accepted');
      const validated = fields.length ? validateMeetingPayload(payload, fields) : {};
      if (channel === IPC_CHANNELS.downloadSherpaModel) meetingOwner = sender;
      const result = await operation(validated);
      if (channel === IPC_CHANNELS.startMeeting) meetingOwner = sender;
      if (channel === IPC_CHANNELS.cancelMeeting) meetingOwner = null;
      return result;
    });
    meetingInvoke(IPC_CHANNELS.meetingStatus, [], () => meetingService.getStatus());
    meetingInvoke(IPC_CHANNELS.downloadSherpaModel, [], () => meetingService.downloadSherpaModel(
      (progress) => meetingService.emit({ type: 'model-download-progress', ...progress })
    ));
    meetingInvoke(IPC_CHANNELS.startMeeting, ['source'], (payload) => meetingService.startMeeting(payload));
    meetingInvoke(IPC_CHANNELS.beginMeetingCapture, ['meetingId'], (payload) => meetingService.beginMeetingCapture(payload));
    meetingInvoke(IPC_CHANNELS.appendMeetingAudio, ['meetingId', 'pcm'], (payload) => meetingService.appendMeetingAudio(payload));
    meetingInvoke(IPC_CHANNELS.stopMeeting, ['meetingId'], (payload) => meetingService.stopMeeting(payload));
    meetingInvoke(IPC_CHANNELS.cancelMeeting, ['meetingId'], (payload) => meetingService.cancelMeeting(payload));
    meetingInvoke(IPC_CHANNELS.exportMeeting, ['meetingId'], (payload) => meetingService.exportMeeting(payload));
    handle(IPC_CHANNELS.meetingCaptureDiagnostic, (event, payload) => {
      assertMeetingSender(event, overlayController);
      logger.info('meeting_capture_diagnostic', validateMeetingCaptureDiagnostic(payload));
      return { reported: true };
    });
  }
  if (knowledgeStore) {
    const kbInvoke = (channel, allowed, required, operation) => handle(channel, async (event, payload) => {
      assertMeetingSender(event, overlayController);
      if (!allowed.length) {
        if (payload !== undefined) throw new Error('Knowledge Base IPC payload is not accepted');
        return operation({});
      }
      return operation(validateAllowedFields(payload, allowed, required));
    });
    kbInvoke(IPC_CHANNELS.kbGet, [], [], () => knowledgeStore.getState());
    kbInvoke(IPC_CHANNELS.kbSetEnabled, ['enabled'], ['enabled'], ({ enabled }) => knowledgeStore.setEnabled(enabled));
    kbInvoke(IPC_CHANNELS.kbSetActive, ['profileId'], ['profileId'], ({ profileId }) => knowledgeStore.setActiveProfile(profileId));
    kbInvoke(
      IPC_CHANNELS.kbSaveProfile,
      ['id', 'name', 'role', 'context', 'responseStyle'],
      ['name'],
      (profile) => knowledgeStore.saveProfile(profile)
    );
    kbInvoke(IPC_CHANNELS.kbDeleteProfile, ['profileId'], ['profileId'], ({ profileId }) => knowledgeStore.deleteProfile(profileId));
    kbInvoke(
      IPC_CHANNELS.kbAddNote,
      ['profileId', 'title', 'content'],
      ['profileId', 'title', 'content'],
      (note) => knowledgeStore.addNote(note)
    );
    kbInvoke(IPC_CHANNELS.kbImportFile, ['profileId'], ['profileId'], async ({ profileId }) => {
      if (!dialog?.showOpenDialog) {
        const error = new Error('File import dialog is unavailable.');
        error.code = 'KB_IMPORT_UNAVAILABLE';
        error.retryable = false;
        throw error;
      }
      const dialogOptions = {
        title: 'Import knowledge file',
        properties: ['openFile'],
        filters: [{ name: 'Knowledge files', extensions: ['md', 'txt', 'json'] }]
      };
      const owner = typeof ownerWindow === 'function' ? ownerWindow() : overlayController?.getWindow?.();
      const result = owner
        ? await dialog.showOpenDialog(owner, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result?.canceled || !Array.isArray(result?.filePaths) || !result.filePaths[0]) {
        return { cancelled: true, state: knowledgeStore.getState() };
      }
      const imported = await knowledgeStore.importDocumentFile({ profileId, filePath: result.filePaths[0] });
      return { cancelled: false, ...imported };
    });
    kbInvoke(IPC_CHANNELS.kbDeleteDoc, ['profileId', 'docId'], ['profileId', 'docId'], (payload) => knowledgeStore.deleteDocument(payload));
  }
  if (screenWatchService) {
    const watchInvoke = (channel, allowed, operation) => handle(channel, async (event, payload) => {
      watchOwner = assertMeetingSender(event, overlayController);
      if (!allowed.length) {
        if (payload !== undefined && (typeof payload !== 'object' || payload === null || Object.keys(payload).length > 0)) {
          throw new Error('Watch Mode IPC payload is not accepted');
        }
        return operation({});
      }
      return operation(validateAllowedFields(payload || {}, allowed));
    });
    watchInvoke(IPC_CHANNELS.watchStatus, [], () => screenWatchService.getStatus());
    watchInvoke(IPC_CHANNELS.watchStart, ['mode', 'preset', 'router', 'customPrompt'], (opts) => screenWatchService.start(opts));
    watchInvoke(IPC_CHANNELS.watchPause, [], () => screenWatchService.pause());
    watchInvoke(IPC_CHANNELS.watchResume, [], () => screenWatchService.resume());
    watchInvoke(IPC_CHANNELS.watchTogglePause, [], () => screenWatchService.togglePause());
    watchInvoke(IPC_CHANNELS.watchStop, [], () => screenWatchService.stop());
    watchInvoke(IPC_CHANNELS.watchUpdateOptions, ['preset', 'router', 'customPrompt'], (opts) => screenWatchService.updateOptions(opts));
  }

  return () => {
    for (const channel of handlers.keys()) ipcMain.removeHandler?.(channel);
    handlers.clear();
    unsubscribeMeetingEvents?.();
    unsubscribeWatchEvents?.();
    meetingOwner = null;
    watchOwner = null;
  };
}

module.exports = {
  IPC_CHANNELS,
  buildContextText,
  createId,
  registerIpcHandlers,
  assertMeetingSender,
  validateMeetingPayload,
  safeError
};
