'use strict';

const DEFAULT_BOUNDS = Object.freeze({ x: 0, y: 0, width: 480, height: 640 });

function numberOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function normalizeBounds(bounds = {}) {
  return {
    x: numberOr(bounds.x, DEFAULT_BOUNDS.x),
    y: numberOr(bounds.y, DEFAULT_BOUNDS.y),
    width: numberOr(bounds.width, DEFAULT_BOUNDS.width),
    height: numberOr(bounds.height, DEFAULT_BOUNDS.height)
  };
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum);
}

/** Keep the whole overlay inside a display work area without changing its size. */
function clampToWorkArea(bounds, workArea) {
  const next = normalizeBounds(bounds);
  if (!workArea || !Number.isFinite(workArea.x) || !Number.isFinite(workArea.y)
    || !Number.isFinite(workArea.width) || !Number.isFinite(workArea.height)) {
    return next;
  }

  const right = workArea.x + workArea.width - next.width;
  const bottom = workArea.y + workArea.height - next.height;
  return {
    ...next,
    x: clamp(next.x, workArea.x, Math.max(workArea.x, right)),
    y: clamp(next.y, workArea.y, Math.max(workArea.y, bottom))
  };
}

function booleanSetting(settings, key, fallback) {
  return typeof settings?.[key] === 'boolean' ? settings[key] : fallback;
}

class OverlayController {
  constructor(options = {}) {
    const {
      BrowserWindow,
      screen,
      preloadPath,
      shellPath,
      settingsStore,
      initialBounds,
      windowFactory
    } = options;

    if (typeof BrowserWindow !== 'function' && typeof windowFactory !== 'function') {
      throw new TypeError('OverlayController requires BrowserWindow or windowFactory');
    }

    this.BrowserWindow = BrowserWindow;
    this.screen = screen;
    this.preloadPath = preloadPath;
    this.shellPath = shellPath;
    this.settingsStore = settingsStore;
    this.windowFactory = windowFactory;
    this.window = null;
    this.state = {
      visible: false,
      clickThrough: false,
      alwaysOnTop: true,
      contentProtection: true,
      displayFollow: true,
      bounds: {
        ...normalizeBounds(initialBounds),
        width: DEFAULT_BOUNDS.width,
        height: DEFAULT_BOUNDS.height
      }
    };
    this.refreshSettings();
  }

  refreshSettings() {
    const settings = this.settingsStore && typeof this.settingsStore.getPublicSettings === 'function'
      ? this.settingsStore.getPublicSettings()
      : null;
    this.state.alwaysOnTop = booleanSetting(settings, 'alwaysOnTop', this.state.alwaysOnTop);
    this.state.contentProtection = booleanSetting(settings, 'contentProtection', this.state.contentProtection);
    this.state.displayFollow = booleanSetting(settings, 'displayFollow', this.state.displayFollow);
    return settings;
  }
  applySettings(settings) {
    this.state.alwaysOnTop = booleanSetting(settings, 'alwaysOnTop', this.state.alwaysOnTop);
    this.state.contentProtection = booleanSetting(settings, 'contentProtection', this.state.contentProtection);
    this.state.displayFollow = booleanSetting(settings, 'displayFollow', this.state.displayFollow);
    this.reconcileAfterCreate();
    return this.getState();
  }

  getActiveDisplay() {
    if (!this.screen) return null;
    try {
      if (typeof this.screen.getDisplayNearestPoint === 'function'
        && typeof this.screen.getCursorScreenPoint === 'function') {
        return this.screen.getDisplayNearestPoint(this.screen.getCursorScreenPoint());
      }
      if (typeof this.screen.getPrimaryDisplay === 'function') return this.screen.getPrimaryDisplay();
    } catch {
      return null;
    }
    return null;
  }

  create() {
    if (this.window) return this.window;

    this.refreshSettings();
    const initial = this.state.bounds;
    const windowOptions = {
      width: DEFAULT_BOUNDS.width,
      height: DEFAULT_BOUNDS.height,
      minWidth: 420,
      minHeight: 500,
      frame: false,
      transparent: true,
      alwaysOnTop: this.state.alwaysOnTop,
      skipTaskbar: false,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        ...(this.preloadPath ? { preload: this.preloadPath } : {})
      }
    };

    if (Number.isFinite(initial.x)) windowOptions.x = initial.x;
    if (Number.isFinite(initial.y)) windowOptions.y = initial.y;
    this.window = typeof this.windowFactory === 'function'
      ? this.windowFactory(windowOptions)
      : new this.BrowserWindow(windowOptions);

    if (!this.window) throw new Error('BrowserWindow factory returned no window');
    if (typeof this.window.on === 'function') {
      const createdWindow = this.window;
      this.window.on('closed', () => {
        if (this.window !== createdWindow) return;
        this.window = null;
        this.state.visible = false;
      });
    }

    if (typeof this.window.loadFile === 'function' && this.shellPath) {
      this.window.loadFile(this.shellPath);
    }
    this.reconcile();

    const actualBounds = this.getWindowBounds();
    if (actualBounds) {
      this.state.bounds = actualBounds;
      const display = this.getActiveDisplay();
      if (display?.workArea) this.applyBounds(clampToWorkArea(actualBounds, display.workArea), display);
    }
    return this.window;
  }

  getWindowBounds() {
    if (!this.window) return { ...this.state.bounds };
    if (typeof this.window.getBounds !== 'function') return { ...this.state.bounds };
    try {
      return normalizeBounds(this.window.getBounds());
    } catch {
      return { ...this.state.bounds };
    }
  }

  applyBounds(bounds, display) {
    const next = normalizeBounds(bounds);
    if (this.window && typeof this.window.setBounds === 'function') this.window.setBounds(next);
    this.state.bounds = next;
    if (display && Object.prototype.hasOwnProperty.call(display, 'id')) this.state.displayId = display.id;
    return { ...next };
  }
  reconcile() {
    if (!this.window) return;
    if (typeof this.window.setAlwaysOnTop === 'function') {
      if (this.state.alwaysOnTop) this.window.setAlwaysOnTop(true, 'screen-saver');
      else this.window.setAlwaysOnTop(false);
    }
    if (typeof this.window.setContentProtection === 'function') {
      try {
        this.window.setContentProtection(this.state.contentProtection);
      } catch {
        // Content protection is best effort on unsupported Electron platforms.
      }
    }
    if (typeof this.window.setIgnoreMouseEvents === 'function') {
      this.window.setIgnoreMouseEvents(this.state.clickThrough, { forward: true });
    }
  }
  reassertTop() {
    if (!this.window || !this.state.alwaysOnTop) return;
    if (typeof this.window.moveTop === 'function') this.window.moveTop();
  }

  show() {
    const window = this.create();
    this.refreshSettings();
    this.reconcile();
    if (this.state.displayFollow) this.moveToActiveDisplay();
    if (typeof window.show === 'function') window.show();
    this.reassertTop();
    this.state.visible = true;
    return window;
  }

  hide() {
    if (!this.window) return false;
    if (typeof this.window.hide === 'function') this.window.hide();
    this.state.visible = false;
    return true;
  }

  toggle() {
    return this.state.visible ? this.hide() : this.show();
  }

  focus() {
    const window = this.show();
    if (typeof window.focus === 'function') window.focus();
    return window;
  }

  destroy() {
    const window = this.window;
    this.window = null;
    this.state.visible = false;
    if (window && typeof window.destroy === 'function') window.destroy();
    return true;
  }

  setClickThrough(enabled) {
    this.state.clickThrough = Boolean(enabled);
    this.reconcileAfterCreate();
    return this.state.clickThrough;
  }

  setAlwaysOnTop(enabled) {
    this.state.alwaysOnTop = Boolean(enabled);
    this.reconcileAfterCreate();
    return this.state.alwaysOnTop;
  }

  setContentProtection(enabled) {
    this.state.contentProtection = Boolean(enabled);
    this.reconcileAfterCreate();
    return this.state.contentProtection;
  }

  reconcileAfterCreate() {
    if (this.window) {
      this.reconcile();
      this.reassertTop();
    }
    return this.getState();
  }

  moveToDisplay(display) {
    if (!display) return { ...this.state.bounds };
    this.create();
    const current = this.getWindowBounds();
    const next = display.workArea ? clampToWorkArea(current, display.workArea) : current;
    this.applyBounds(next, display);
    return { ...next };
  }


  moveToActiveDisplay() {
    return this.moveToDisplay(this.getActiveDisplay());
  }

  getWindow() {
    return this.window;
  }

  getState() {
    return {
      visible: this.state.visible,
      clickThrough: this.state.clickThrough,
      alwaysOnTop: this.state.alwaysOnTop,
      contentProtection: this.state.contentProtection,
      displayFollow: this.state.displayFollow,
      bounds: { ...this.state.bounds },
      ...(Object.prototype.hasOwnProperty.call(this.state, 'displayId') ? { displayId: this.state.displayId } : {})
    };
  }
}

module.exports = { OverlayController, clampToWorkArea };
