'use strict';

const { randomUUID } = require('node:crypto');
const { DEFAULT_JPEG_QUALITY, DEFAULT_MAX_DIMENSION, optimizeNativeImage } = require('./capture-service');
const { compareSignatures, computeSignatureFromNativeImage, hammingDistance } = require('./screen-hash');

const WATCH_PRESETS = Object.freeze(['auto', 'manga-translator', 'paper-explainer', 'coding-test', 'custom']);
const WATCH_MODES = Object.freeze(['display', 'area']);
const WATCH_ROUTERS = Object.freeze(['decisions', 'dhash']);

const DEFAULT_WATCH_OPTIONS = Object.freeze({
  pollIntervalMs: 1200,
  majorStableFrames: 2,
  minorStableFrames: 4,
  cooldownMs: 3500,
  errorHintCooldownMs: 8000,
  sessionCap: 30,
  maxCacheSize: 60,
  dhashChangeThreshold: 6,
  dhashMatchThreshold: 6,
  stabilityThreshold: 3,
  tileChangeThreshold: 6,
  majorTileCount: 4,
  majorFullThreshold: 10
});

const PRESET_PROMPTS = Object.freeze({
  'manga-translator': 'You are a concise manga reading assistant. Translate all visible dialogue and notable sound effects faithfully in reading order (usually right-to-left for Japanese manga), and add brief nuance/cultural notes only when helpful.',
  'paper-explainer': 'You are a concise scientific paper reading assistant. Translate or summarize the key claims, definitions, and equations visible on screen clearly without filler.',
  'coding-test': 'You are a concise coding test assistant. Break down the problem statement, key constraints, recommended approach, and time/space complexity clearly.',
  auto: 'You are a discreet real-time screen reading assistant. Identify the visible content (manga, scientific paper, coding problem, or technical documentation) and provide a concise, helpful translation or explanation.'
});

function watchError(code, message, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function buildShortSummary(text, fallbackLabel = 'Read screen') {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallbackLabel;
  return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
}

const VIEWPORT_AWARENESS_GUIDANCE = [
  'Viewport completeness check:',
  '- Inspect whether content is cut off at the top or bottom of the screen (e.g. truncated coding problem, missing constraints/examples, cut-off numbered criteria, or partial paragraphs/panels). If important details are missing, briefly state what is cut off and ask the user to scroll down (or up) rather than guessing.',
  '- When prior reading context is provided, check for skipped gaps (e.g. the previous screen ended at item 2a or Example 1 and the current screen starts at 2c, 3., or mid-sentence). If you suspect the user scrolled past part of the content, explicitly name the missing section/item and ask them to scroll slightly back up.'
].join('\n');

function buildWatchSystemPrompt({ preset = 'auto', contentType = 'other', customPrompt = '', mode = 'new' } = {}) {
  let base;
  if (preset === 'custom' && customPrompt.trim()) {
    base = customPrompt.trim();
  } else if (preset === 'auto') {
    if (contentType === 'manga') base = PRESET_PROMPTS['manga-translator'];
    else if (contentType === 'paper') base = PRESET_PROMPTS['paper-explainer'];
    else if (contentType === 'coding_test') base = PRESET_PROMPTS['coding-test'];
    else base = PRESET_PROMPTS.auto;
  } else {
    base = PRESET_PROMPTS[preset] || PRESET_PROMPTS.auto;
  }

  if (mode === 'continuation') {
    return `${base}\n\nThe user scrolled further within the same problem or document. Using the prior context text, focus ONLY on the newly visible details (such as new examples, constraints, follow-ups, or next section) and update any earlier assumptions if needed. Do not repeat the entire previous explanation.\n\n${VIEWPORT_AWARENESS_GUIDANCE}`;
  }
  if (mode === 'error-hint') {
    return `${base}\n\nA new error or failed test case appeared while the user is coding. Using the problem context, give a concise, targeted hint identifying the likely cause and how to fix it without repeating the whole problem explanation.`;
  }
  return `${base}\n\nIf prior reading context is provided, maintain continuity (names, terminology, ongoing story or problem) while focusing on the newly visible screen content without repeating earlier pages.\n\n${VIEWPORT_AWARENESS_GUIDANCE}`;
}

function validateWatchOptions(options = {}, current = {}) {
  const mode = options.mode !== undefined ? options.mode : (current.mode || 'display');
  const preset = options.preset !== undefined ? options.preset : (current.preset || 'auto');
  const router = options.router !== undefined ? options.router : (current.router || 'decisions');
  const customPrompt = options.customPrompt !== undefined ? String(options.customPrompt || '').slice(0, 1000) : (current.customPrompt || '');

  if (!WATCH_MODES.includes(mode)) throw watchError('WATCH_INVALID_OPTION', `Invalid watch mode: ${mode}`);
  if (!WATCH_PRESETS.includes(preset)) throw watchError('WATCH_INVALID_OPTION', `Invalid watch preset: ${preset}`);
  if (!WATCH_ROUTERS.includes(router)) throw watchError('WATCH_INVALID_OPTION', `Invalid watch router: ${router}`);
  return { mode, preset, router, customPrompt };
}

class ScreenWatchService {
  constructor(options = {}) {
    this.captureService = options.captureService;
    this.gateway = options.gateway;
    this.settingsStore = options.settingsStore;
    this.decisionsRouter = options.decisionsRouter || null;
    this.hashImage = options.hashImage || computeSignatureFromNativeImage;
    this.encodeImage = options.encodeImage || ((image, encOptions) => optimizeNativeImage(image, encOptions));
    this.setIntervalFn = options.setInterval || ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearInterval || ((id) => clearInterval(id));
    this.setTimeoutFn = options.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeout || ((id) => clearTimeout(id));
    this.now = options.now || (() => Date.now());

    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_WATCH_OPTIONS.pollIntervalMs;
    this.majorStableFrames = options.majorStableFrames ?? DEFAULT_WATCH_OPTIONS.majorStableFrames;
    this.minorStableFrames = options.minorStableFrames ?? DEFAULT_WATCH_OPTIONS.minorStableFrames;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_WATCH_OPTIONS.cooldownMs;
    this.errorHintCooldownMs = options.errorHintCooldownMs ?? DEFAULT_WATCH_OPTIONS.errorHintCooldownMs;
    this.sessionCap = options.sessionCap ?? DEFAULT_WATCH_OPTIONS.sessionCap;
    this.maxCacheSize = options.maxCacheSize ?? DEFAULT_WATCH_OPTIONS.maxCacheSize;
    this.dhashChangeThreshold = options.dhashChangeThreshold ?? DEFAULT_WATCH_OPTIONS.dhashChangeThreshold;
    this.dhashMatchThreshold = options.dhashMatchThreshold ?? DEFAULT_WATCH_OPTIONS.dhashMatchThreshold;
    this.stabilityThreshold = options.stabilityThreshold ?? DEFAULT_WATCH_OPTIONS.stabilityThreshold;
    this.tileChangeThreshold = options.tileChangeThreshold ?? DEFAULT_WATCH_OPTIONS.tileChangeThreshold;
    this.majorTileCount = options.majorTileCount ?? DEFAULT_WATCH_OPTIONS.majorTileCount;
    this.majorFullThreshold = options.majorFullThreshold ?? DEFAULT_WATCH_OPTIONS.majorFullThreshold;

    this.listeners = new Set();
    this.session = null;
    this.lastOptions = {
      mode: 'display',
      preset: 'auto',
      router: 'decisions',
      customPrompt: ''
    };
  }

  onEvent(listener) {
    if (typeof listener !== 'function') throw new TypeError('Watch event listener must be a function');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from the watch loop.
      }
    }
  }

  getStatus() {
    if (!this.session) {
      return {
        state: 'idle',
        mode: this.lastOptions.mode,
        preset: this.lastOptions.preset,
        router: this.lastOptions.router,
        customPrompt: this.lastOptions.customPrompt,
        analyzedCount: 0,
        sessionCap: this.sessionCap,
        cacheSize: 0,
        regionLabel: null
      };
    }
    return {
      state: this.session.state,
      mode: this.session.mode,
      preset: this.session.preset,
      router: this.session.router,
      customPrompt: this.session.customPrompt,
      analyzedCount: this.session.analyzedCount,
      sessionCap: this.sessionCap,
      cacheSize: this.session.cache.size,
      regionLabel: this.session.regionLabel
    };
  }

  async start(options = {}) {
    if (this.session) {
      throw watchError('WATCH_ACTIVE', 'A Watch Mode session is already active.');
    }
    const validated = validateWatchOptions(options, this.lastOptions);
    if (!this.captureService) {
      throw watchError('WATCH_UNAVAILABLE', 'Capture service is unavailable.');
    }

    let pinnedDisplay = null;
    let pinnedSelection = null;
    let regionLabel = 'Full screen';
    if (validated.mode === 'area') {
      const region = await this.captureService.selectPinnedRegion();
      pinnedDisplay = region.display;
      pinnedSelection = region.selection;
      regionLabel = `${Math.round(region.selection.width)}×${Math.round(region.selection.height)}`;
    }

    this.lastOptions = { ...validated };
    const session = {
      sessionId: `watch_${randomUUID()}`,
      state: 'watching',
      ...validated,
      display: pinnedDisplay,
      selection: pinnedSelection,
      regionLabel,
      timer: null,
      cooldownTimer: null,
      ticking: false,
      inFlight: false,
      abortController: null,
      pendingFrame: null,
      previousSampleSignature: null,
      lastEvaluatedSignature: null,
      stableCount: 0,
      lastAnalysisAt: 0,
      lastErrorHintAt: 0,
      analyzedCount: 0,
      pageSeq: 0,
      currentEntry: null,
      topicContexts: new Map(),
      cache: new Map(),
      stopped: false
    };
    this.session = session;
    session.timer = this.setIntervalFn(() => {
      void this.tick(session);
    }, this.pollIntervalMs);
    session.timer?.unref?.();

    this.emit({ type: 'started', ...this.getStatus() });
    return this.getStatus();
  }

  setState(session, nextState, extra = {}) {
    if (this.session !== session || session.stopped) return;
    session.state = nextState;
    this.emit({
      type: 'state',
      state: nextState,
      analyzedCount: session.analyzedCount,
      sessionCap: this.sessionCap,
      cacheSize: session.cache.size,
      ...extra
    });
  }

  pause() {
    const session = this.session;
    if (!session || session.stopped || session.state === 'paused') return this.getStatus();
    if (session.timer) {
      this.clearIntervalFn(session.timer);
      session.timer = null;
    }
    if (session.cooldownTimer) {
      this.clearTimeoutFn(session.cooldownTimer);
      session.cooldownTimer = null;
    }
    session.pendingFrame = null;
    session.abortController?.abort();
    session.abortController = null;
    session.state = 'paused';
    this.emit({
      type: 'paused',
      analyzedCount: session.analyzedCount,
      sessionCap: this.sessionCap,
      cacheSize: session.cache.size
    });
    return this.getStatus();
  }

  resume() {
    const session = this.session;
    if (!session || session.stopped) return this.getStatus();
    if (session.state !== 'paused') return this.getStatus();
    if (session.analyzedCount >= this.sessionCap) {
      this.emit({
        type: 'cap-reached',
        analyzedCount: session.analyzedCount,
        sessionCap: this.sessionCap,
        cacheSize: session.cache.size
      });
      return this.getStatus();
    }
    session.state = 'watching';
    session.previousSampleSignature = null;
    session.stableCount = 0;
    session.timer = this.setIntervalFn(() => {
      void this.tick(session);
    }, this.pollIntervalMs);
    session.timer?.unref?.();
    this.emit({
      type: 'resumed',
      analyzedCount: session.analyzedCount,
      sessionCap: this.sessionCap,
      cacheSize: session.cache.size
    });
    return this.getStatus();
  }

  togglePause() {
    if (!this.session) return this.getStatus();
    return this.session.state === 'paused' ? this.resume() : this.pause();
  }

  updateOptions(patch = {}) {
    const base = this.session || this.lastOptions;
    const validated = validateWatchOptions({ ...patch, mode: base.mode }, base);
    this.lastOptions = { ...this.lastOptions, preset: validated.preset, router: validated.router, customPrompt: validated.customPrompt };
    if (this.session) {
      this.session.preset = validated.preset;
      this.session.router = validated.router;
      this.session.customPrompt = validated.customPrompt;
    }
    return this.getStatus();
  }

  stop() {
    const session = this.session;
    if (!session) return this.getStatus();
    session.stopped = true;
    if (session.timer) {
      this.clearIntervalFn(session.timer);
      session.timer = null;
    }
    if (session.cooldownTimer) {
      this.clearTimeoutFn(session.cooldownTimer);
      session.cooldownTimer = null;
    }
    session.pendingFrame = null;
    session.abortController?.abort();
    session.abortController = null;
    session.cache.clear();
    session.topicContexts.clear();
    this.session = null;
    this.emit({ type: 'stopped', analyzedCount: session.analyzedCount, sessionCap: this.sessionCap, cacheSize: 0 });
    return this.getStatus();
  }

  cleanup() {
    this.stop();
    this.listeners.clear();
  }

  touchCacheEntry(session, entry) {
    session.cache.delete(entry.pageId);
    session.cache.set(entry.pageId, entry);
  }

  storeCacheEntry(session, { hash, topicId, contentType, explanationText }) {
    session.pageSeq += 1;
    const pageId = `page_${session.pageSeq}`;
    const resolvedTopicId = topicId || pageId;
    const entry = {
      pageId,
      hash,
      topicId: resolvedTopicId,
      contentType: contentType || 'other',
      shortSummary: buildShortSummary(explanationText, pageId),
      explanationText: String(explanationText || ''),
      timestamp: this.now()
    };
    session.cache.set(pageId, entry);
    while (session.cache.size > this.maxCacheSize) {
      const oldestKey = session.cache.keys().next().value;
      if (oldestKey === undefined) break;
      session.cache.delete(oldestKey);
    }
    const existingTopic = session.topicContexts.get(resolvedTopicId) || '';
    const mergedTopic = existingTopic
      ? `${existingTopic}\n\n---\n${entry.explanationText}`.slice(-4000)
      : entry.explanationText.slice(-4000);
    session.topicContexts.set(resolvedTopicId, mergedTopic);
    session.currentEntry = entry;
    return entry;
  }

  findDHashMatch(session, fullHash) {
    let best = null;
    let bestDistance = Infinity;
    for (const entry of session.cache.values()) {
      if (entry.hash === null || entry.hash === undefined) continue;
      const distance = hammingDistance(fullHash, entry.hash);
      if (distance <= this.dhashMatchThreshold && distance < bestDistance) {
        best = entry;
        bestDistance = distance;
      }
    }
    return best;
  }

  buildRollingWatchContext(session, maxEntries = 4, maxChars = 2800) {
    if (!session?.cache || session.cache.size === 0) return '';
    const recent = Array.from(session.cache.values()).slice(-maxEntries);
    const parts = [];
    let total = 0;
    for (const entry of recent) {
      if (!entry?.explanationText) continue;
      const chunk = `[${entry.pageId}] ${entry.explanationText}`;
      if (total + chunk.length > maxChars && parts.length > 0) break;
      parts.push(chunk.slice(0, maxChars - total));
      total += chunk.length;
    }
    return parts.join('\n\n---\n');
  }

  emitCacheHit(session, entry, source) {
    this.touchCacheEntry(session, entry);
    session.currentEntry = entry;
    this.emit({
      type: 'cache-hit',
      pageId: entry.pageId,
      topicId: entry.topicId,
      contentType: entry.contentType,
      source,
      explanation: entry.explanationText,
      analyzedCount: session.analyzedCount,
      sessionCap: this.sessionCap,
      cacheSize: session.cache.size
    });
    this.setState(session, 'watching', { lastStatus: 'cached' });
  }

  async tick(session = this.session) {
    if (!session || session.stopped || this.session !== session) return;
    if (session.state === 'paused' || session.ticking) return;
    session.ticking = true;
    let nativeImage = null;
    try {
      const captured = await this.captureService.captureWatchFrame({
        display: session.display,
        selection: session.selection
      });
      if (session.stopped || this.session !== session || session.state === 'paused') return;
      nativeImage = captured.nativeImage;
      const signature = this.hashImage(nativeImage);

      const motionFromLast = compareSignatures(signature, session.lastEvaluatedSignature, {
        stabilityThreshold: this.stabilityThreshold,
        tileChangeThreshold: this.tileChangeThreshold,
        majorTileCount: this.majorTileCount,
        majorFullThreshold: this.majorFullThreshold
      });
      if (session.lastEvaluatedSignature && motionFromLast.kind === 'unchanged') {
        session.previousSampleSignature = signature;
        session.stableCount = 0;
        if (session.state === 'stabilizing') {
          this.setState(session, 'watching');
        }
        return;
      }

      const stabilityCheck = compareSignatures(signature, session.previousSampleSignature, {
        stabilityThreshold: this.stabilityThreshold,
        tileChangeThreshold: this.tileChangeThreshold,
        majorTileCount: this.majorTileCount,
        majorFullThreshold: this.majorFullThreshold
      });
      session.previousSampleSignature = signature;
      if (session.lastEvaluatedSignature && stabilityCheck.kind !== 'unchanged') {
        session.stableCount = 1;
        this.setState(session, 'stabilizing', { motionKind: motionFromLast.kind });
        return;
      }

      session.stableCount += 1;
      const requiredFrames = motionFromLast.kind === 'minor' ? this.minorStableFrames : this.majorStableFrames;
      if (session.stableCount < requiredFrames) {
        this.setState(session, 'stabilizing', { motionKind: motionFromLast.kind });
        return;
      }

      session.stableCount = 0;
      session.lastEvaluatedSignature = signature;
      await this.evaluateSettledFrame(session, nativeImage, signature, captured);
    } catch (error) {
      if (!session.stopped && this.session === session) {
        this.emit({
          type: 'error',
          code: error?.code || 'WATCH_ERROR',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    } finally {
      nativeImage = null;
      session.ticking = false;
    }
  }

  async evaluateSettledFrame(session, nativeImage, signature, captured) {
    const publicSettings = this.settingsStore?.getPublicSettings?.() || {};
    const provider = publicSettings.provider || 'openai-codex';

    let decision = null;
    if (session.router === 'decisions' && this.decisionsRouter && (provider === 'gemini' || provider === 'openai')) {
      this.setState(session, 'checking');
      let compactBase64 = null;
      try {
        const compact = this.encodeImage(nativeImage, { maxDimension: 768, jpegQuality: 72 });
        compactBase64 = Buffer.from(compact.buffer).toString('base64');
        decision = await this.decisionsRouter.evaluate({
          provider,
          imageBase64: compactBase64,
          mimeType: 'image/jpeg',
          preset: session.preset,
          currentEntry: session.currentEntry,
          cachedEntries: Array.from(session.cache.values())
        });
      } finally {
        compactBase64 = null;
      }
      if (session.stopped || this.session !== session || session.state === 'paused') return;
    }

    if (decision) {
      if (!decision.hasReadableContent) {
        this.setState(session, 'watching', { lastStatus: 'skipped-unreadable' });
        return;
      }
      const isCodingContext = session.preset === 'coding-test' || decision.contentType === 'coding_test';
      if (decision.isIncrementalTypingOnly && !(isCodingContext && decision.hasNewErrorOrTestFailure)) {
        this.setState(session, 'watching', { lastStatus: 'skipped-typing' });
        return;
      }
      if (isCodingContext && decision.hasNewErrorOrTestFailure) {
        const nowMs = this.now();
        if (nowMs - session.lastErrorHintAt < this.errorHintCooldownMs) {
          this.setState(session, 'watching', { lastStatus: 'error-cooldown' });
          return;
        }
        session.lastErrorHintAt = nowMs;
        const topicId = session.currentEntry?.topicId || null;
        const contextText = (topicId ? (session.topicContexts.get(topicId) || '') : '') || this.buildRollingWatchContext(session);
        this.queueOrDispatch(session, nativeImage, signature, captured, {
          mode: 'error-hint',
          contentType: 'coding_test',
          topicId,
          contextText,
          decisionSource: decision.source
        });
        return;
      }
      if (decision.screenRelation === 'same_content' && decision.matchedPageId && session.cache.has(decision.matchedPageId)) {
        this.emitCacheHit(session, session.cache.get(decision.matchedPageId), decision.source);
        return;
      }
      if (decision.screenRelation === 'continuation_of_current' && session.currentEntry) {
        const topicId = session.currentEntry.topicId;
        const contextText = session.topicContexts.get(topicId) || session.currentEntry.explanationText || this.buildRollingWatchContext(session);
        this.queueOrDispatch(session, nativeImage, signature, captured, {
          mode: 'continuation',
          contentType: decision.contentType || session.currentEntry.contentType,
          topicId,
          contextText,
          decisionSource: decision.source
        });
        return;
      }
      this.queueOrDispatch(session, nativeImage, signature, captured, {
        mode: 'new',
        contentType: decision.contentType,
        topicId: null,
        contextText: this.buildRollingWatchContext(session),
        decisionSource: decision.source
      });
      return;
    }

    // Local dHash fallback
    const cached = this.findDHashMatch(session, signature.fullHash);
    if (cached) {
      this.emitCacheHit(session, cached, 'dhash');
      return;
    }
    this.queueOrDispatch(session, nativeImage, signature, captured, {
      mode: 'new',
      contentType: 'other',
      topicId: null,
      contextText: this.buildRollingWatchContext(session),
      decisionSource: 'dhash'
    });
  }

  queueOrDispatch(session, nativeImage, signature, captured, meta) {
    if (session.analyzedCount >= this.sessionCap) {
      this.pause();
      this.emit({
        type: 'cap-reached',
        analyzedCount: session.analyzedCount,
        sessionCap: this.sessionCap,
        cacheSize: session.cache.size
      });
      return;
    }

    let optimized = null;
    try {
      optimized = this.encodeImage(nativeImage, {
        maxDimension: DEFAULT_MAX_DIMENSION,
        jpegQuality: DEFAULT_JPEG_QUALITY
      });
    } catch (error) {
      this.emit({
        type: 'error',
        code: error?.code || 'WATCH_ENCODE_FAILED',
        message: error instanceof Error ? error.message : String(error)
      });
      return;
    }

    const frameJob = {
      imageData: Buffer.from(optimized.buffer).toString('base64'),
      pixelSize: optimized.pixelSize,
      displayId: String(captured.display?.id ?? '0'),
      logicalBounds: captured.logicalBounds || { x: 0, y: 0, width: 1, height: 1 },
      fullHash: signature.fullHash,
      ...meta
    };
    optimized = null;

    const elapsed = this.now() - session.lastAnalysisAt;
    const waitMs = session.lastAnalysisAt > 0 ? this.cooldownMs - elapsed : 0;
    if (session.inFlight || waitMs > 0) {
      session.pendingFrame = frameJob;
      if (!session.inFlight && !session.cooldownTimer && waitMs > 0) {
        session.cooldownTimer = this.setTimeoutFn(() => {
          session.cooldownTimer = null;
          this.drainPending(session);
        }, waitMs);
        session.cooldownTimer?.unref?.();
      }
      return;
    }

    void this.dispatchAnalysis(session, frameJob);
  }

  drainPending(session) {
    if (!session || session.stopped || this.session !== session || session.state === 'paused') return;
    if (session.inFlight || !session.pendingFrame) return;
    const nextJob = session.pendingFrame;
    session.pendingFrame = null;
    const elapsed = this.now() - session.lastAnalysisAt;
    const waitMs = session.lastAnalysisAt > 0 ? this.cooldownMs - elapsed : 0;
    if (waitMs > 0) {
      session.pendingFrame = nextJob;
      if (!session.cooldownTimer) {
        session.cooldownTimer = this.setTimeoutFn(() => {
          session.cooldownTimer = null;
          this.drainPending(session);
        }, waitMs);
        session.cooldownTimer?.unref?.();
      }
      return;
    }
    void this.dispatchAnalysis(session, nextJob);
  }

  async dispatchAnalysis(session, frameJob) {
    if (!session || session.stopped || this.session !== session || session.state === 'paused') return;
    if (session.analyzedCount >= this.sessionCap) {
      frameJob.imageData = null;
      this.pause();
      this.emit({
        type: 'cap-reached',
        analyzedCount: session.analyzedCount,
        sessionCap: this.sessionCap,
        cacheSize: session.cache.size
      });
      return;
    }

    const publicSettings = this.settingsStore?.getPublicSettings?.() || {};
    const requestId = `watch_req_${randomUUID()}`;
    const controller = new AbortController();
    session.inFlight = true;
    session.abortController = controller;
    session.lastAnalysisAt = this.now();
    this.setState(session, 'analyzing', { mode: frameJob.mode, contentType: frameJob.contentType, source: frameJob.decisionSource });
    this.emit({
      type: 'analysis-started',
      requestId,
      mode: frameJob.mode,
      contentType: frameJob.contentType,
      source: frameJob.decisionSource,
      analyzedCount: session.analyzedCount,
      sessionCap: this.sessionCap
    });

    let imageData = frameJob.imageData;
    frameJob.imageData = null;
    const request = {
      requestId,
      sessionId: session.sessionId,
      source: session.mode === 'area' ? 'area' : 'display',
      contextPolicy: 'none',
      provider: publicSettings.provider,
      model: publicSettings.model,
      reasoningLevel: publicSettings.reasoningLevel,
      skill: 'general',
      language: publicSettings.language || 'auto',
      systemPrompt: buildWatchSystemPrompt({
        preset: session.preset,
        contentType: frameJob.contentType,
        customPrompt: session.customPrompt,
        mode: frameJob.mode
      }),
      contextText: frameJob.contextText || this.buildRollingWatchContext(session),
      image: {
        mimeType: 'image/jpeg',
        data: imageData,
        displayId: frameJob.displayId,
        logicalBounds: frameJob.logicalBounds,
        pixelSize: frameJob.pixelSize
      }
    };
    imageData = null;

    let output = '';
    try {
      const result = typeof this.gateway.runDetachedRequest === 'function'
        ? await this.gateway.runDetachedRequest(request, (event) => {
            if (event.type === 'delta' && event.delta && !session.stopped && this.session === session) {
              output += event.delta;
              this.emit({
                type: 'delta',
                requestId,
                mode: frameJob.mode,
                delta: event.delta
              });
            }
          }, controller.signal)
        : await new Promise((resolve) => {
            void this.gateway.executeRequest(request, (event) => {
              if (event.type === 'delta' && event.delta && !session.stopped && this.session === session) {
                output += event.delta;
                this.emit({ type: 'delta', requestId, mode: frameJob.mode, delta: event.delta });
              }
            }).then((events) => {
              const last = events?.[events.length - 1];
              if (last?.type === 'failed') resolve({ status: 'failed', text: output, error: last.error });
              else if (last?.type === 'cancelled') resolve({ status: 'cancelled', text: output });
              else resolve({ status: 'completed', text: output });
            });
          });

      if (session.stopped || this.session !== session || controller.signal.aborted || result?.status === 'cancelled') {
        return;
      }
      if (result?.status === 'failed') {
        this.emit({
          type: 'error',
          code: result.error?.code || 'PROVIDER_ERROR',
          message: result.error?.message || 'Watch Mode analysis failed.'
        });
        if (session.state !== 'paused') this.setState(session, 'watching');
        return;
      }

      const finalText = (result?.text || output || '').trim();
      session.analyzedCount += 1;
      let storedEntry = null;
      if (frameJob.mode !== 'error-hint' && finalText) {
        storedEntry = this.storeCacheEntry(session, {
          hash: frameJob.fullHash,
          topicId: frameJob.mode === 'continuation' ? frameJob.topicId : null,
          contentType: frameJob.contentType,
          explanationText: finalText
        });
      }

      this.emit({
        type: 'completed',
        requestId,
        mode: frameJob.mode,
        pageId: storedEntry?.pageId || null,
        topicId: storedEntry?.topicId || frameJob.topicId || null,
        contentType: frameJob.contentType,
        source: frameJob.decisionSource,
        explanation: finalText,
        analyzedCount: session.analyzedCount,
        sessionCap: this.sessionCap,
        cacheSize: session.cache.size
      });

      if (session.analyzedCount >= this.sessionCap) {
        this.pause();
        this.emit({
          type: 'cap-reached',
          analyzedCount: session.analyzedCount,
          sessionCap: this.sessionCap,
          cacheSize: session.cache.size
        });
      } else if (session.state !== 'paused') {
        this.setState(session, 'watching');
      }
    } finally {
      request.image.data = '';
      session.inFlight = false;
      if (session.abortController === controller) session.abortController = null;
      if (!session.stopped && this.session === session && session.state !== 'paused') {
        this.drainPending(session);
      }
    }
  }
}

module.exports = {
  DEFAULT_WATCH_OPTIONS,
  PRESET_PROMPTS,
  WATCH_MODES,
  WATCH_PRESETS,
  WATCH_ROUTERS,
  ScreenWatchService,
  buildShortSummary,
  buildWatchSystemPrompt,
  validateWatchOptions
};
