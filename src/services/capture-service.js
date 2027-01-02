const { Buffer } = require('node:buffer');

const DEFAULT_THUMBNAIL_SIZE = Object.freeze({ width: 1920, height: 1080 });
const DEFAULT_MAX_DIMENSION = 1280;
const DEFAULT_JPEG_QUALITY = 82;

function captureError(message, cause) {
  const error = new Error(message);
  error.code = 'CAPTURE_FAILED';
  error.retryable = true;
  if (cause) error.cause = cause;
  return error;
}

function displayId(display) {
  return String(display.id);
}

function mapSourceToDisplay(sources, display) {
  const id = displayId(display);
  const match = sources.find((source) => String(source.display_id || '') === id);
  if (match) return match;
  const explicitId = sources.find((source) => String(source.id || '') === `screen:${id}:0`);
  if (explicitId) return explicitId;
  throw captureError(`No desktop source matched display ${id}`);
}

function getDisplayAndScale(displayOrScale) {
  if (typeof displayOrScale === 'number') return { scaleFactor: displayOrScale, bounds: { x: 0, y: 0 } };
  const display = displayOrScale || {};
  return {
    scaleFactor: Number(display.scaleFactor) > 0 ? display.scaleFactor : 1,
    bounds: display.bounds || { x: 0, y: 0 }
  };
}

function logicalSelectionToPixels(selection, displayOrScale, imageSize) {
  if (!selection || typeof selection !== 'object') throw captureError('Selection must be an object');
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!Number.isFinite(selection[key])) throw captureError(`Selection ${key} must be numeric`);
  }
  if (selection.width <= 0 || selection.height <= 0) throw captureError('Selection must have non-zero dimensions');

  const { scaleFactor, bounds } = getDisplayAndScale(displayOrScale);
  const absolute = selection.coordinateSpace === 'screen';
  const logicalX = absolute ? selection.x - bounds.x : selection.x;
  const logicalY = absolute ? selection.y - bounds.y : selection.y;
  const expectedScale = imageSize && displayOrScale?.bounds
    ? { x: imageSize.width / displayOrScale.bounds.width, y: imageSize.height / displayOrScale.bounds.height }
    : { x: scaleFactor, y: scaleFactor };
  const scaleX = imageSize && displayOrScale?.bounds && Math.abs(imageSize.width - displayOrScale.bounds.width * scaleFactor) > 1
    ? expectedScale.x
    : scaleFactor;
  const scaleY = imageSize && displayOrScale?.bounds && Math.abs(imageSize.height - displayOrScale.bounds.height * scaleFactor) > 1
    ? expectedScale.y
    : scaleFactor;

  const left = Math.floor(logicalX * scaleX);
  const top = Math.floor(logicalY * scaleY);
  const right = Math.ceil((logicalX + selection.width) * scaleX);
  const bottom = Math.ceil((logicalY + selection.height) * scaleY);
  const result = {
    x: imageSize ? Math.max(0, Math.min(imageSize.width, left)) : left,
    y: imageSize ? Math.max(0, Math.min(imageSize.height, top)) : top,
    width: imageSize ? Math.max(0, Math.min(imageSize.width, right) - Math.max(0, Math.min(imageSize.width, left))) : right - left,
    height: imageSize ? Math.max(0, Math.min(imageSize.height, bottom) - Math.max(0, Math.min(imageSize.height, top))) : bottom - top
  };
  if (result.width <= 0 || result.height <= 0) throw captureError('Selection is outside the captured display');
  return result;
}

function optimizeNativeImage(image, options = {}) {
  if (!image || typeof image.getSize !== 'function' || typeof image.toJPEG !== 'function') {
    throw captureError('Desktop source did not provide an image thumbnail');
  }
  const maxDimension = options.maxDimension || DEFAULT_MAX_DIMENSION;
  const quality = options.jpegQuality || DEFAULT_JPEG_QUALITY;
  const size = image.getSize();
  const max = Math.max(size.width, size.height);
  const resized = max > maxDimension && typeof image.resize === 'function'
    ? image.resize({ width: Math.round(size.width * maxDimension / max), height: Math.round(size.height * maxDimension / max), quality: 'good' })
    : image;
  return { buffer: resized.toJPEG(quality), pixelSize: resized.getSize() };
}

function makeRequest({ requestId, sessionId, source, imageBuffer, display, logicalBounds, pixelSize, contextText }) {
  return {
    requestId,
    sessionId,
    source,
    contextText: contextText || '',
    image: {
      mimeType: 'image/jpeg',
      data: imageBuffer.toString('base64'),
      displayId: displayId(display),
      logicalBounds,
      pixelSize
    },
    capturedAt: Date.now()
  };
}

class CaptureService {
  constructor(options = {}) {
    let electron = {};
    try {
      electron = require('electron');
    } catch {
      // Pure coordinate and adapter tests run without Electron.
    }
    this.BrowserWindow = options.BrowserWindow || electron.BrowserWindow;
    this.desktopCapturer = options.desktopCapturer || electron.desktopCapturer;
    this.screen = options.screen || electron.screen;
    this.extractText = options.extractText;
    this.thumbnailSize = options.thumbnailSize || DEFAULT_THUMBNAIL_SIZE;
    this.maxDimension = options.maxDimension || DEFAULT_MAX_DIMENSION;
    this.jpegQuality = options.jpegQuality || DEFAULT_JPEG_QUALITY;
    this.selectionWindowFactory = options.selectionWindowFactory;
    this.selectionHtmlPath = options.selectionHtmlPath;
    this.selectionPreloadPath = options.selectionPreloadPath;
    this.contentProtection = options.contentProtection !== false;
    this.active = false;
  }

  async withCapture(operation) {
    if (this.active) throw captureError('Another capture is already in progress');
    this.active = true;
    try {
      return await operation();
    } finally {
      this.active = false;
    }
  }

  getActiveDisplay() {
    try {
      const point = this.screen.getCursorScreenPoint();
      return this.screen.getDisplayNearestPoint(point);
    } catch (error) {
      throw captureError('Could not determine the active display', error);
    }
  }

  async getSource(display) {
    let sources;
    try {
      sources = await this.desktopCapturer.getSources({ types: ['screen'], thumbnailSize: this.thumbnailSize });
    } catch (error) {
      throw captureError('Could not enumerate desktop sources', error);
    }
    if (!Array.isArray(sources) || sources.length === 0) throw captureError('No desktop capture source is available');
    return mapSourceToDisplay(sources, display);
  }

  async buildRequest({ requestId, sessionId, source, display, logicalBounds, thumbnail, contextText }) {
    let rawBuffer;
    try {
      const optimized = optimizeNativeImage(thumbnail, {
        maxDimension: this.maxDimension,
        jpegQuality: this.jpegQuality
      });
      rawBuffer = Buffer.from(optimized.buffer);
      const extractedText = contextText ?? (this.extractText ? await this.extractText(rawBuffer, { display, logicalBounds }) : '');
      return makeRequest({
        requestId,
        sessionId,
        source,
        imageBuffer: rawBuffer,
        display,
        logicalBounds,
        pixelSize: optimized.pixelSize,
        contextText: extractedText
      });
    } catch (error) {
      if (error.code === 'CAPTURE_FAILED') throw error;
      throw captureError('Could not prepare captured image', error);
    } finally {
      rawBuffer = null;
      thumbnail = null;
    }
  }

  captureDisplay(options = {}) {
    return this.withCapture(async () => {
      const display = options.display || this.getActiveDisplay();
      const source = await this.getSource(display);
      return this.buildRequest({
        requestId: options.requestId || `req_${Date.now()}`,
        sessionId: options.sessionId || `session_${Date.now()}`,
        source: 'display',
        display,
        logicalBounds: { ...display.bounds },
        thumbnail: source.thumbnail,
        contextText: options.contextText
      });
    });
  }

  captureArea(options = {}) {
    return this.withCapture(async () => {
      const display = options.display || this.getActiveDisplay();
      const selection = options.selection || await this.selectArea(display);
      if (!selection) {
        const error = new Error('Area capture cancelled');
        error.code = 'CAPTURE_CANCELLED';
        error.retryable = false;
        throw error;
      }
      logicalSelectionToPixels(selection, display);
      const source = await this.getSource(display);
      const imageSize = source.thumbnail?.getSize?.();
      if (!imageSize || typeof source.thumbnail.crop !== 'function') throw captureError('Desktop source did not provide image dimensions');
      const pixelRect = logicalSelectionToPixels(selection, display, imageSize);
      const cropped = source.thumbnail.crop(pixelRect);
      return this.buildRequest({
        requestId: options.requestId || `req_${Date.now()}`,
        sessionId: options.sessionId || `session_${Date.now()}`,
        source: 'area',
        display,
        logicalBounds: { ...selection },
        thumbnail: cropped,
        contextText: options.contextText
      });
    });
  }

  selectPinnedRegion(options = {}) {
    return this.withCapture(async () => {
      const display = options.display || this.getActiveDisplay();
      const selection = options.selection || await this.selectArea(display);
      if (!selection) {
        const error = new Error('Area capture cancelled');
        error.code = 'CAPTURE_CANCELLED';
        error.retryable = false;
        throw error;
      }
      logicalSelectionToPixels(selection, display);
      return { display, selection: { ...selection } };
    });
  }

  async captureWatchFrame({ display, selection } = {}) {
    const targetDisplay = display || this.getActiveDisplay();
    const source = await this.getSource(targetDisplay);
    let frame = source.thumbnail;
    let logicalBounds = { ...targetDisplay.bounds };
    if (selection) {
      const imageSize = source.thumbnail?.getSize?.();
      if (!imageSize || typeof source.thumbnail.crop !== 'function') {
        throw captureError('Desktop source did not provide image dimensions');
      }
      const pixelRect = logicalSelectionToPixels(selection, targetDisplay, imageSize);
      frame = source.thumbnail.crop(pixelRect);
      logicalBounds = { ...selection };
    }
    return {
      nativeImage: frame,
      display: targetDisplay,
      logicalBounds
    };
  }
  async selectArea(display) {
    if (this.selectionWindowFactory) return this.selectionWindowFactory(display);
    if (!this.BrowserWindow || !this.selectionHtmlPath) throw captureError('Area selection surface is unavailable');
    const bounds = display.bounds;
    const win = new this.BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        preload: this.selectionPreloadPath
      }
    });
    if (this.contentProtection && typeof win.setContentProtection === 'function') win.setContentProtection(true);
    if (typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(true, 'screen-saver');
    win.show?.();
    win.focus?.();
    if (typeof win.moveTop === 'function') win.moveTop();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (selection) => {
        if (settled) return;
        settled = true;
        if (!win.isDestroyed?.()) win.close();
        resolve(selection || null);
      };
      win.on('closed', () => finish(null));
      win.webContents.on('ipc-message', (_event, channel, payload) => {
        if (channel !== 'clueless:area-selection') return;
        if (payload?.cancelled) return finish(null);
        try {
          logicalSelectionToPixels(payload, display);
          finish(payload);
        } catch {
          finish(null);
        }
      });
      void win.loadFile(this.selectionHtmlPath).catch(() => finish(null));
    });
  }
}

module.exports = {
  CaptureService,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_MAX_DIMENSION,
  DEFAULT_THUMBNAIL_SIZE,
  captureError,
  logicalSelectionToPixels,
  makeRequest,
  mapSourceToDisplay,
  optimizeNativeImage
};
