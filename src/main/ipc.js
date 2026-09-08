const { validateEvent, validateRequest } = require('../shared/contracts');

const IPC_CHANNELS = Object.freeze({
  prompt: 'clueless:prompt',
  captureDisplay: 'clueless:capture-display',
  captureArea: 'clueless:capture-area',
  abort: 'clueless:abort',
  getSettings: 'clueless:get-settings',
  saveSettings: 'clueless:save-settings',
  clearSession: 'clueless:clear-session',
  getCapabilities: 'clueless:get-capabilities',
  setClickThrough: 'clueless:set-click-through',
  event: 'clueless:event',
  state: 'clueless:state',
  shortcut: 'clueless:shortcut'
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

function registerIpcHandlers(options) {
  const {
    ipcMain,
    gateway,
    captureService,
    settingsStore,
    sessionStore,
    promptCatalog,
    capabilitiesProvider,
    overlayController
  } = options;
  if (!ipcMain || !gateway || !captureService || !settingsStore || !sessionStore || !promptCatalog) {
    throw new Error('IPC registration requires main-process services');
  }
  const handlers = new Map();

  const sendEvent = (event, payload) => {
    validateEvent(payload);
    if (!event.sender.isDestroyed?.()) event.sender.send(IPC_CHANNELS.event, payload);
  };
  const sendState = (event, payload) => {
    if (!event.sender.isDestroyed?.()) event.sender.send(IPC_CHANNELS.state, payload);
  };
  const decorateRequest = (payload, internal = false) => {
    validateRequest(payload);
    if (!internal && payload.image?.data) throw new Error('Renderer image payloads are not accepted');
    const publicSettings = settingsStore.getPublicSettings();
    const sessionId = payload.sessionId;
    const history = payload.contextPolicy === 'none' ? [] : sessionStore.getHistory(sessionId);
    const systemPrompt = promptCatalog.getSkillPrompt(payload.skill || publicSettings.skill, payload.language || publicSettings.language);
    const request = {
      ...payload,
      provider: payload.provider || publicSettings.provider,
      model: payload.model || publicSettings.model,
      skill: payload.skill || publicSettings.skill,
      language: payload.language || publicSettings.language,
      systemPrompt,
      contextText: payload.contextText || buildContextText(history)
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
    const request = decorateRequest(payload);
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
      const request = decorateRequest({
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
  handle(IPC_CHANNELS.saveSettings, async (_event, patch) => {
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

  return () => {
    for (const channel of handlers.keys()) ipcMain.removeHandler?.(channel);
    handlers.clear();
  };
}

module.exports = {
  IPC_CHANNELS,
  buildContextText,
  createId,
  registerIpcHandlers,
  safeError
};
