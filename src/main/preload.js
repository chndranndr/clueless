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
    saveSettings: (patch) => invoke(IPC_CHANNELS.saveSettings, patch),
    clearSession: (sessionId) => invoke(IPC_CHANNELS.clearSession, { sessionId }),
    getCapabilities: () => invoke(IPC_CHANNELS.getCapabilities),
    setClickThrough: (enabled) => invoke(IPC_CHANNELS.setClickThrough, { enabled }),
    onEvent: (callback) => subscribe(IPC_CHANNELS.event, callback),
    onStateChange: (callback) => subscribe(IPC_CHANNELS.state, callback),
    onShortcut: (callback) => subscribe(IPC_CHANNELS.shortcut, callback)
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
