const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { logger } = require('../shared/logger');
const { CaptureService } = require('../services/capture-service');
const { getPlatformCapabilities } = require('../services/capabilities');
const { PiGateway } = require('../services/pi-gateway');
const { PromptCatalog } = require('../services/prompt-catalog');
const { SessionStore } = require('../services/session-store');
const { SettingsStore } = require('../services/settings-store');
const { IPC_CHANNELS, registerIpcHandlers } = require('./ipc');
const { OverlayController } = require('./overlay-controller');
const { registerShortcuts, unregisterShortcuts } = require('./shortcuts');
const { MeetingService } = require('../services/meeting-service');
const { MeetingStore } = require('../services/meeting-store');
const { KnowledgeStore } = require('../services/knowledge-store');
const { GeminiDecisionsRouter } = require('../services/gemini-decisions-router');
const { ScreenDecisionsRouter } = require('../services/screen-decisions-router');
const { ScreenWatchService } = require('../services/screen-watch-service');
const { MeetingCopilotService } = require('../services/meeting-copilot-service');
const { TranscriptionService } = require('../services/transcription-service');
const { WhisperTranscriptionService } = require('../services/whisper-transcription-service');
const { GeminiTranscriptionService } = require('../services/gemini-transcription-service');
const { SherpaTranscriptionService } = require('../services/sherpa-transcription-service');

function loadElectron(explicitElectron) {
  if (explicitElectron) return explicitElectron;
  try {
    return require('electron');
  } catch {
    return {};
  }
}

function matchesFileUrl(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string') return false;
  try {
    const actualHref = new URL(value).href.split('#')[0];
    const expectedHref = new URL(expected).href.split('#')[0];
    if (actualHref === expectedHref) return true;
    return process.platform === 'win32'
      && actualHref.startsWith('file:///')
      && expectedHref.startsWith('file:///')
      && actualHref.toLowerCase() === expectedHref.toLowerCase();
  } catch {
    return false;
  }
}

function configureMediaSession({ electron, overlayController }) {
  const mediaSession = electron.session?.defaultSession;
  if (!mediaSession) {
    logger.error('meeting_media_session_unavailable');
    return null;
  }
  const expectedUrl = typeof overlayController.shellPath === 'string'
    ? pathToFileURL(overlayController.shellPath).href
    : null;
  const isOverlayMainFrame = (frame) => {
    const mainFrame = overlayController.getWindow()?.webContents?.mainFrame;
    return Boolean(
      expectedUrl
      && frame
      && frame.parent === null
      && mainFrame
      && frame.processId === mainFrame.processId
      && frame.routingId === mainFrame.routingId
      && matchesFileUrl(frame.url, expectedUrl)
    );
  };
  const isFileOrigin = (origin) => typeof origin === 'string'
    && (origin === 'null' || origin === 'file://' || origin.startsWith('file://'));
  const originKind = (origin) => origin === 'null'
    ? 'opaque'
    : isFileOrigin(origin)
      ? 'file'
      : typeof origin === 'string' ? 'other' : 'missing';
  const isOverlayWebContents = (webContents) => Boolean(
    expectedUrl
    && webContents === overlayController.getWindow()?.webContents
    && matchesFileUrl(webContents.getURL?.(), expectedUrl)
  );
  const ownsOverlayRequest = (webContents, details = {}, securityOrigin = details.securityOrigin) => Boolean(
    isOverlayWebContents(webContents)
    && details.isMainFrame === true
    && (!details.requestingUrl || matchesFileUrl(details.requestingUrl, expectedUrl))
    && (securityOrigin === undefined || isFileOrigin(securityOrigin))
  );
  if (typeof mediaSession.setDisplayMediaRequestHandler === 'function') {
    mediaSession.setDisplayMediaRequestHandler((request, callback) => {
      const videoRequested = request?.videoRequested === true;
      const audioRequested = request?.audioRequested === true;
      const userGesture = request?.userGesture === true;
      const originAllowed = isFileOrigin(request?.securityOrigin);
      const frameMatchesOverlay = isOverlayMainFrame(request?.frame);
      const reasons = [];
      if (!videoRequested) reasons.push('video-not-requested');
      if (!audioRequested) reasons.push('audio-not-requested');
      if (!userGesture) reasons.push('missing-user-gesture');
      if (!originAllowed) reasons.push('origin-not-allowed');
      if (!frameMatchesOverlay) reasons.push('frame-not-overlay-main');
      const decision = {
        videoRequested,
        audioRequested,
        userGesture,
        originKind: originKind(request?.securityOrigin),
        frameIsMain: request?.frame?.parent === null,
        frameUrlMatchesShell: matchesFileUrl(request?.frame?.url, expectedUrl),
        frameMatchesOverlay,
        reasons
      };
      if (reasons.length) {
        logger.warn('meeting_display_capture_denied', decision);
        callback({});
        return;
      }
      logger.info('meeting_display_capture_allowed', decision);
      callback({ video: request.frame, audio: 'loopback' });
    });
  }
  if (typeof mediaSession.setPermissionRequestHandler === 'function') {
    mediaSession.setPermissionRequestHandler((webContents, permission, callback, details = {}) => {
      const ownsRequest = ownsOverlayRequest(webContents, details);
      const mediaTypes = Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
      const audioOnly = mediaTypes.length > 0 && mediaTypes.every((type) => type === 'audio');
      const displayPrecheck = mediaTypes.length === 0;
      const granted = ownsRequest && (
        permission === 'display-capture'
        || (permission === 'media' && (audioOnly || displayPrecheck))
      );
      if (permission === 'display-capture' || permission === 'media') {
        const requestingUrlMatchesShell = typeof details.requestingUrl === 'string'
          ? matchesFileUrl(details.requestingUrl, expectedUrl)
          : null;
        const decision = {
          permission,
          granted,
          isMainFrame: details.isMainFrame === true,
          requestingUrlMatchesShell,
          originKind: originKind(details.securityOrigin),
          mediaTypes: mediaTypes.filter((type) => type === 'audio' || type === 'video'),
          senderMatchesOverlay: webContents === overlayController.getWindow()?.webContents,
          senderUrlMatchesShell: matchesFileUrl(webContents.getURL?.(), expectedUrl)
        };
        const eventPrefix = permission === 'display-capture' ? 'meeting_display_permission' : 'meeting_media_permission';
        if (granted) logger.info(`${eventPrefix}_granted`, decision);
        else logger.warn(`${eventPrefix}_denied`, decision);
      }
      callback(granted);
    });
  }
  logger.info('meeting_media_handlers_registered', {
    displayMediaRequestHandler: typeof mediaSession.setDisplayMediaRequestHandler === 'function',
    permissionRequestHandler: typeof mediaSession.setPermissionRequestHandler === 'function'
  });
  return mediaSession;
}

function clearMediaSession(mediaSession) {
  try {
    mediaSession?.setDisplayMediaRequestHandler?.(null);
  } catch {
    // The session is already shutting down.
  }
  try {
    mediaSession?.setPermissionRequestHandler?.(null);
  } catch {
    // The session is already shutting down.
  }
}

function createTray({ electron, app, overlayController, onSettings }) {
  if (!electron.Tray || !electron.Menu) return null;
  const icon = electron.nativeImage?.createEmpty ? electron.nativeImage.createEmpty() : '';
  const tray = new electron.Tray(icon);
  const menu = electron.Menu.buildFromTemplate([
    { label: 'Toggle Overlay', click: () => overlayController.toggle() },
    { label: 'Settings', click: () => onSettings?.() },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]);
  tray.setToolTip?.('Clueless');
  tray.setContextMenu(menu);
  return tray;
}

function createApplication(explicitElectron, options = {}) {
  const electron = loadElectron(explicitElectron);
  const { app } = electron;
  if (!app) throw new Error('Electron app is unavailable');
  const root = path.resolve(__dirname, '../..');
  const settingsStore = options.settingsStore || new SettingsStore(options.settingsOptions);
  const sessionStore = options.sessionStore || new SessionStore();
  const promptCatalog = options.promptCatalog || new PromptCatalog({ promptDir: path.join(root, 'prompts') });
  const gateway = options.gateway || new PiGateway(options.gatewayOptions);
  const captureService = options.captureService || new CaptureService({
    BrowserWindow: electron.BrowserWindow,
    desktopCapturer: electron.desktopCapturer,
    screen: electron.screen,
    selectionHtmlPath: path.join(root, 'renderer', 'capture-surface.html'),
    selectionPreloadPath: path.join(__dirname, 'selection-preload.js'),
    contentProtection: settingsStore.getPublicSettings().contentProtection
  });
  const overlayController = options.overlayController || new OverlayController({
    BrowserWindow: electron.BrowserWindow,
    screen: electron.screen,
    preloadPath: path.join(__dirname, 'preload.js'),
    shellPath: path.join(root, 'renderer', 'shell.html'),
    settingsStore
  });
  const meetingStore = options.meetingStore || new MeetingStore({ userDataPath: settingsStore.userDataPath || app.getPath?.('userData') });
  const knowledgeStore = options.knowledgeStore || new KnowledgeStore({ userDataPath: settingsStore.userDataPath || app.getPath?.('userData') });
  const transcriptionService = options.transcriptionService || new TranscriptionService({
    ...options.transcriptionOptions,
    resolveApiKey: () => gateway.getOpenAiApiKey()
  });
  const whisperTranscriptionService = options.whisperTranscriptionService || new WhisperTranscriptionService({
    ...options.whisperTranscriptionOptions,
    resolveApiKey: () => gateway.getOpenAiApiKey()
  });
  const geminiTranscriptionService = options.geminiTranscriptionService || new GeminiTranscriptionService({
    ...options.geminiTranscriptionOptions,
    resolveApiKey: () => gateway.getGeminiApiKey()
  });
  const sherpaTranscriptionService = options.sherpaTranscriptionService || new SherpaTranscriptionService({
    ...options.sherpaTranscriptionOptions,
    userDataPath: settingsStore.userDataPath || app.getPath?.('userData')
  });
  const meetingCopilotService = options.meetingCopilotService || new MeetingCopilotService({
    gateway,
    settingsStore,
    knowledgeStore,
    router: options.decisionsRouter || new GeminiDecisionsRouter({
      resolveApiKey: () => gateway.getGeminiApiKey(),
      resolveOpenAiApiKey: () => gateway.getOpenAiApiKey()
    })
  });
  const meetingService = options.meetingService || new MeetingService({
    transcriptionProviders: {
      openai: transcriptionService,
      'openai-whisper': whisperTranscriptionService,
      gemini: geminiTranscriptionService,
      sherpa: sherpaTranscriptionService
    },
    meetingStore,
    gateway,
    settingsStore,
    copilotService: meetingCopilotService,
    dialog: electron.dialog,
    app,
    ownerWindow: () => overlayController.getWindow()
  });
  const screenWatchService = options.screenWatchService || new ScreenWatchService({
    captureService,
    gateway,
    settingsStore,
    decisionsRouter: options.screenDecisionsRouter || new ScreenDecisionsRouter({
      resolveGeminiApiKey: () => gateway.getGeminiApiKey(),
      resolveOpenAiApiKey: () => gateway.getOpenAiApiKey()
    })
  });
  let unregisterIpc;
  let shortcutStatus;
  let tray;
  let initialized = false;
  let mediaSession;
  function triggerRenderer(action) {
    overlayController.show();
    const window = overlayController.getWindow();
    if (window?.webContents && !window.webContents.isDestroyed?.()) {
      window.webContents.send(IPC_CHANNELS.shortcut, action);
    }
  }


  async function initialize() {
    if (initialized) return application;
    initialized = true;
    unregisterIpc = registerIpcHandlers({
      ipcMain: electron.ipcMain,
      app,
      gateway,
      captureService,
      settingsStore,
      sessionStore,
      promptCatalog,
      overlayController,
      capabilitiesProvider: () => getPlatformCapabilities({ electron }),
      meetingService,
      screenWatchService,
      knowledgeStore,
      dialog: electron.dialog,
      ownerWindow: () => overlayController.getWindow()
    });
    mediaSession = configureMediaSession({ electron, overlayController });
    shortcutStatus = registerShortcuts({
      globalShortcut: electron.globalShortcut,
      handlers: {
        toggle: () => {
          if (overlayController.getState().clickThrough) {
            overlayController.setClickThrough(false);
            triggerRenderer('clickThroughOff');
            return;
          }
          overlayController.toggle();
        },
        captureDisplay: () => triggerRenderer('captureDisplay'),
        captureArea: () => triggerRenderer('captureArea'),
        toggleWatch: () => triggerRenderer('toggleWatch'),
        openSettings: () => triggerRenderer('openSettings')
      }
    });
    tray = createTray({ electron, app, overlayController, onSettings: () => triggerRenderer('openSettings') });
    overlayController.show();
    return application;
  }

  function cleanup() {
    unregisterIpc?.();
    unregisterShortcuts({ globalShortcut: electron.globalShortcut });
    meetingService.cleanup?.();
    screenWatchService.cleanup?.();
    clearMediaSession(mediaSession);
    void gateway.abortActivePiRun?.();
    tray?.destroy?.();
    overlayController.destroy();
    initialized = false;
  }

  const application = {
    app,
    electron,
    settingsStore,
    sessionStore,
    promptCatalog,
    gateway,
    captureService,
    overlayController,
    initialize,
    meetingStore,
    knowledgeStore,
    meetingCopilotService,
    transcriptionService,
    whisperTranscriptionService,
    geminiTranscriptionService,
    sherpaTranscriptionService,
    meetingService,
    screenWatchService,
    cleanup,
    get shortcutStatus() { return shortcutStatus; },
    get tray() { return tray; }
  };
  return application;
}

async function start(explicitElectron) {
  const electron = loadElectron(explicitElectron);
  if (!electron.app) return require('./index').start();
  if (process.argv.includes('--health') || process.argv.includes('--check')) {
    await electron.app.whenReady();
    process.stdout.write(JSON.stringify({ status: 'ok', app: 'clueless', initialState: 'hidden' }) + '\n');
    electron.app.quit();
    return null;
  }
  if (!electron.app.requestSingleInstanceLock()) {
    logger.warn('app_single_instance_lock_unavailable');
    electron.app.quit();
    return null;
  }
  const application = createApplication(electron);
  electron.app.on('second-instance', () => application.overlayController.focus());
  electron.app.on('before-quit', () => application.cleanup());
  electron.app.on('window-all-closed', (event) => event.preventDefault());
  await electron.app.whenReady();
  await application.initialize();
  electron.app.on('activate', () => application.overlayController.show());
  return application;

}
if (process.versions.electron) {
  void start().catch((error) => {
    process.stderr.write(`[clueless] startup failed: ${error.stack || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { createApplication, createTray, start, configureMediaSession, clearMediaSession, matchesFileUrl };
