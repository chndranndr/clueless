const path = require('node:path');
const { CaptureService } = require('../services/capture-service');
const { getPlatformCapabilities } = require('../services/capabilities');
const { PiGateway } = require('../services/pi-gateway');
const { PromptCatalog } = require('../services/prompt-catalog');
const { SessionStore } = require('../services/session-store');
const { SettingsStore } = require('../services/settings-store');
const { IPC_CHANNELS, registerIpcHandlers } = require('./ipc');
const { OverlayController } = require('./overlay-controller');
const { registerShortcuts, unregisterShortcuts } = require('./shortcuts');

function loadElectron(explicitElectron) {
  if (explicitElectron) return explicitElectron;
  try {
    return require('electron');
  } catch {
    return {};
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
  let unregisterIpc;
  let shortcutStatus;
  let tray;
  let initialized = false;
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
      gateway,
      captureService,
      settingsStore,
      sessionStore,
      promptCatalog,
      overlayController,
      capabilitiesProvider: () => getPlatformCapabilities({ electron })
    });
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
        captureArea: () => triggerRenderer('captureArea')
      }
    });
    tray = createTray({ electron, app, overlayController, onSettings: () => triggerRenderer('openSettings') });
    overlayController.show();
    return application;
  }

  function cleanup() {
    unregisterIpc?.();
    unregisterShortcuts({ globalShortcut: electron.globalShortcut });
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

module.exports = { createApplication, createTray, start };
