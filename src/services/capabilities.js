const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ALWAYS_ON_TOP_LEVELS = Object.freeze([
  'normal',
  'floating',
  'torn-off-menu',
  'modal-panel',
  'main-menu',
  'status',
  'pop-up-menu',
  'screen-saver'
]);

function loadElectron(explicitElectron) {
  if (explicitElectron) return explicitElectron;
  try {
    return require('electron');
  } catch {
    return {};
  }
}

function capabilityStatus(supported) {
  return supported ? 'available' : 'unavailable';
}

function getDisplayInfo(display) {
  return {
    id: String(display.id),
    bounds: display.bounds,
    workArea: display.workArea,
    scaleFactor: display.scaleFactor || 1,
    primary: Boolean(display.internal)
  };
}

function getPlatformCapabilities(options = {}) {
  const platform = options.platform || process.platform;
  const electron = loadElectron(options.electron);
  const BrowserWindow = electron.BrowserWindow;
  const desktopCapturer = electron.desktopCapturer;
  const screen = electron.screen;
  const contentProtectionSupported = Boolean(BrowserWindow?.prototype && typeof BrowserWindow.prototype.setContentProtection === 'function');
  const alwaysOnTopSupported = Boolean(BrowserWindow?.prototype && typeof BrowserWindow.prototype.setAlwaysOnTop === 'function');
  const displayCaptureSupported = Boolean(desktopCapturer && typeof desktopCapturer.getSources === 'function');

  let displays = [];
  let displayStatus = 'unavailable';
  if (screen && typeof screen.getAllDisplays === 'function') {
    try {
      displays = screen.getAllDisplays().map(getDisplayInfo);
      displayStatus = 'available';
    } catch {
      displayStatus = 'unknown';
    }
  }

  const userProfile = options.userProfile || process.env.USERPROFILE || os.homedir();
  const piAuthPath = options.piAuthPath || path.join(userProfile, '.pi', 'agent');
  const piLoginReady = fs.existsSync(piAuthPath);

  return {
    platform,
    windows: platform === 'win32',
    contentProtection: {
      supported: contentProtectionSupported,
      status: capabilityStatus(contentProtectionSupported)
    },
    alwaysOnTop: {
      supported: alwaysOnTopSupported,
      status: capabilityStatus(alwaysOnTopSupported),
      levels: alwaysOnTopSupported ? [...ALWAYS_ON_TOP_LEVELS] : []
    },
    displayCapture: {
      supported: displayCaptureSupported,
      status: capabilityStatus(displayCaptureSupported)
    },
    displays: {
      supported: displays.length > 0,
      status: displayStatus,
      count: displays.length,
      items: displays
    },
    piAuth: {
      configured: piLoginReady,
      source: piLoginReady ? 'pi-login' : 'none',
      path: piAuthPath
    }
  };
}

module.exports = {
  ALWAYS_ON_TOP_LEVELS,
  getPlatformCapabilities,
  getDisplayInfo
};
