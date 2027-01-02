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

function createBridge(ipcRenderer) {
  const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload);
  const subscribe = (channel, callback) => {
    if (typeof callback !== 'function') throw new TypeError('Event callback must be a function');
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.off(channel, listener);
  };

  return Object.freeze({
    sendPrompt: (request) => invoke(IPC_CHANNELS.prompt, request),
    captureDisplay: (options = {}) => invoke(IPC_CHANNELS.captureDisplay, options),
    captureArea: (options = {}) => invoke(IPC_CHANNELS.captureArea, options),
    abort: (requestId) => invoke(IPC_CHANNELS.abort, requestId ? { requestId } : {}),
    getSettings: () => invoke(IPC_CHANNELS.getSettings),
    getModels: (options = {}) => invoke(IPC_CHANNELS.getModels, options.provider ? { provider: options.provider } : {}),
    getProviderAuth: (options = {}) => invoke(IPC_CHANNELS.getProviderAuth, options.provider ? { provider: options.provider } : {}),
    saveProviderApiKey: ({ provider, apiKey }) => invoke(IPC_CHANNELS.saveProviderApiKey, { provider, apiKey }),
    clearProviderApiKey: ({ provider }) => invoke(IPC_CHANNELS.clearProviderApiKey, { provider }),
    saveSettings: (patch) => invoke(IPC_CHANNELS.saveSettings, patch),
    clearSession: (sessionId) => invoke(IPC_CHANNELS.clearSession, { sessionId }),
    getCapabilities: () => invoke(IPC_CHANNELS.getCapabilities),
    setClickThrough: (enabled) => invoke(IPC_CHANNELS.setClickThrough, { enabled }),
    getMeetingStatus: () => invoke(IPC_CHANNELS.meetingStatus),
    startMeeting: ({ source }) => invoke(IPC_CHANNELS.startMeeting, { source }),
    beginMeetingCapture: ({ meetingId }) => invoke(IPC_CHANNELS.beginMeetingCapture, { meetingId }),
    appendMeetingAudio: ({ meetingId, pcm }) => invoke(IPC_CHANNELS.appendMeetingAudio, { meetingId, pcm }),
    stopMeeting: ({ meetingId }) => invoke(IPC_CHANNELS.stopMeeting, { meetingId }),
    cancelMeeting: ({ meetingId }) => invoke(IPC_CHANNELS.cancelMeeting, { meetingId }),
    downloadSherpaModel: () => invoke(IPC_CHANNELS.downloadSherpaModel),
    exportMeeting: ({ meetingId }) => invoke(IPC_CHANNELS.exportMeeting, { meetingId }),
    reportMeetingCaptureDiagnostic: (diagnostic) => invoke(IPC_CHANNELS.meetingCaptureDiagnostic, diagnostic),
    getKnowledgeBase: () => invoke(IPC_CHANNELS.kbGet),
    setKnowledgeEnabled: ({ enabled }) => invoke(IPC_CHANNELS.kbSetEnabled, { enabled }),
    setActiveKnowledgeProfile: ({ profileId }) => invoke(IPC_CHANNELS.kbSetActive, { profileId }),
    saveKnowledgeProfile: (profile) => invoke(IPC_CHANNELS.kbSaveProfile, profile),
    deleteKnowledgeProfile: ({ profileId }) => invoke(IPC_CHANNELS.kbDeleteProfile, { profileId }),
    addKnowledgeNote: ({ profileId, title, content }) => invoke(IPC_CHANNELS.kbAddNote, { profileId, title, content }),
    importKnowledgeFile: ({ profileId }) => invoke(IPC_CHANNELS.kbImportFile, { profileId }),
    deleteKnowledgeDoc: ({ profileId, docId }) => invoke(IPC_CHANNELS.kbDeleteDoc, { profileId, docId }),
    getWatchStatus: () => invoke(IPC_CHANNELS.watchStatus),
    startWatch: (options = {}) => invoke(IPC_CHANNELS.watchStart, options),
    pauseWatch: () => invoke(IPC_CHANNELS.watchPause),
    resumeWatch: () => invoke(IPC_CHANNELS.watchResume),
    toggleWatchPause: () => invoke(IPC_CHANNELS.watchTogglePause),
    stopWatch: () => invoke(IPC_CHANNELS.watchStop),
    updateWatchOptions: (options = {}) => invoke(IPC_CHANNELS.watchUpdateOptions, options),
    quit: () => invoke(IPC_CHANNELS.quit),
    onEvent: (callback) => subscribe(IPC_CHANNELS.event, callback),
    onStateChange: (callback) => subscribe(IPC_CHANNELS.state, callback),
    onShortcut: (callback) => subscribe(IPC_CHANNELS.shortcut, callback),
    onMeetingEvent: (callback) => subscribe(IPC_CHANNELS.meetingEvent, callback),
    onWatchEvent: (callback) => subscribe(IPC_CHANNELS.watchEvent, callback)
  });
}

function exposePreloadApi(electron = require('electron')) {
  const bridge = createBridge(electron.ipcRenderer);
  electron.contextBridge.exposeInMainWorld('clueless', bridge);
  return bridge;
}

if (process.versions.electron && process.contextIsolated !== false) {
  try {
    exposePreloadApi();
  } catch (error) {
    console.error('[clueless] preload bridge failed', error);
    throw error;
  }
}

module.exports = { createBridge, exposePreloadApi };
