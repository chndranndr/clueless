const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { getHealthStatus } = require('../src/main/index');
const {
  validateRequest,
  validateEvent,
  transitionOverlayState,
  REQUEST_SOURCES,
  EVENT_TYPES,
  OVERLAY_STATES,
  STATE_TRANSITIONS
} = require('../src/shared/contracts');
const { formatLog, logger } = require('../src/shared/logger');
const { SettingsStore, getAuthStatus } = require('../src/services/settings-store');
const { SessionStore } = require('../src/services/session-store');
const { PromptCatalog } = require('../src/services/prompt-catalog');
const { logicalSelectionToPixels, CaptureService } = require('../src/services/capture-service');
const { OverlayController } = require('../src/main/overlay-controller');
const { createApplication, configureMediaSession, clearMediaSession } = require('../src/main/app-lifecycle');
const { bindSelectionSurface } = require('../renderer/capture-surface');
const { IPC_CHANNELS, registerIpcHandlers } = require('../src/main/ipc');
const { createBridge } = require('../src/main/preload');
const { PiGateway, assertSupportedPiRuntime, isSupportedPiRuntime } = require('../src/services/pi-gateway');
const { DEFAULT_SHORTCUTS, registerShortcuts, validateShortcutMap } = require('../src/main/shortcuts');

describe('Scaffold Smoke Tests', () => {
  test('health status returns ok with platform metadata', () => {
    const health = getHealthStatus();
    assert.equal(health.status, 'ok');
    assert.equal(health.app, 'clueless');
    assert.equal(typeof health.node, 'string');
    assert.equal(health.initialState, 'hidden');
  });

  test('contracts enforce PRD §8.3 request schema and shapes', () => {
    assert.ok(validateRequest({
      requestId: 'req_001',
      sessionId: 'session_001',
      source: 'text',
      text: 'explain binary search',
      skill: 'dsa',
      language: 'cpp'
    }));

    assert.ok(validateRequest({
      requestId: 'req_002',
      sessionId: 'session_001',
      source: 'area',
      text: 'inspect this function',
      skill: 'dsa',
      language: 'cpp',
      contextPolicy: 'recent',
      image: {
        mimeType: 'image/jpeg',
        displayId: 'disp_0',
        logicalBounds: { x: 100, y: 150, width: 800, height: 600 },
        pixelSize: { width: 1600, height: 1200 },
        data: 'base64-payload'
      }
    }));

    assert.throws(() => validateRequest(null), /must be a non-null object/);
    assert.throws(() => validateRequest({ source: 'text' }), /requires a valid string requestId/);
    assert.throws(() => validateRequest({ requestId: 'req_1' }), /requires a valid string sessionId/);
    assert.throws(
      () => validateRequest({ requestId: 'req_1', sessionId: 'session_1', source: 'unknown' }),
      /Invalid request source/
    );
    assert.throws(
      () => validateRequest({ requestId: 'req_1', sessionId: 'session_1', source: 'text', contextPolicy: 'invalid' }),
      /Invalid contextPolicy/
    );

    assert.throws(
      () => validateRequest({
        requestId: 'req_1',
        sessionId: 'session_1',
        source: 'area',
        image: { mimeType: 'image/jpeg' }
      }),
      /requires a non-empty string displayId/
    );
    assert.throws(
      () => validateRequest({
        requestId: 'req_1',
        sessionId: 'session_1',
        source: 'area',
        image: { mimeType: 'image/jpeg', displayId: 'disp_0' }
      }),
      /requires logicalBounds object/
    );
    assert.throws(
      () => validateRequest({
        requestId: 'req_1',
        sessionId: 'session_1',
        source: 'area',
        image: {
          mimeType: 'image/jpeg',
          displayId: 'disp_0',
          logicalBounds: { x: 0, y: 0, width: 100, height: 100 }
        }
      }),
      /requires pixelSize object/
    );
    assert.throws(
      () => validateRequest({
        requestId: 'req_1',
        sessionId: 'session_1',
        source: 'area',
        image: {
          mimeType: 'image/jpeg',
          displayId: 'disp_0',
          logicalBounds: { x: 'invalid', y: 0, width: 100, height: 100 },
          pixelSize: { width: 100, height: 100 }
        }
      }),
      /logicalBounds must contain numeric x, y, width, height/
    );
  });

  test('contracts enforce PRD §8.4 event schema and shapes', () => {
    assert.ok(validateEvent({
      requestId: 'req_001',
      sessionId: 'session_001',
      type: 'started'
    }));
    assert.ok(validateEvent({
      requestId: 'req_001',
      sessionId: 'session_001',
      type: 'delta',
      delta: 'token chunk'
    }));
    assert.ok(validateEvent({
      requestId: 'req_001',
      sessionId: 'session_001',
      type: 'transcript',
      transcript: 'committed spoken words'
    }));

    assert.ok(validateEvent({
      requestId: 'req_001',
      sessionId: 'session_001',
      type: 'failed',
      error: {
        code: 'PROVIDER_AUTH',
        message: 'Authentication failed for provider',
        retryable: true
      }
    }));

    assert.throws(() => validateEvent({ type: 'completed' }), /requires a valid string requestId/);
    assert.throws(
      () => validateEvent({ requestId: 'req_1', type: 'completed' }),
      /requires a valid string sessionId/
    );
    assert.throws(
      () => validateEvent({ requestId: 'req_1', sessionId: 'session_1', type: 'bad_type' }),
      /Invalid event type/
    );
    assert.throws(
      () => validateEvent({
        requestId: 'req_1',
        sessionId: 'session_1',
        type: 'delta',
        delta: 123
      }),
      /Event delta must be a string if provided/
    );

    assert.throws(
      () => validateEvent({
        requestId: 'req_1',
        sessionId: 'session_1',
        type: 'failed',
        error: { code: 'ERR' }
      }),
      /requires a string message/
    );
    assert.throws(
      () => validateEvent({
        requestId: 'req_1',
        sessionId: 'session_1',
        type: 'failed',
        error: { code: 'ERR', message: 'Failed' }
      }),
      /requires a boolean retryable field/
    );
  });

  test('contracts enforce PRD §8.5 state transitions', () => {
    assert.equal(transitionOverlayState('hidden', 'toggle'), 'ready');
    assert.equal(transitionOverlayState('ready', 'capture'), 'capturing');
    assert.equal(transitionOverlayState('capturing', 'success'), 'generating');
    assert.equal(transitionOverlayState('generating', 'stream'), 'complete');

    assert.equal(transitionOverlayState('ready', 'text'), 'generating');
    assert.equal(transitionOverlayState('ready', 'voice'), 'listening');
    assert.equal(transitionOverlayState('listening', 'final'), 'generating');

    assert.equal(transitionOverlayState('capturing', 'cancel'), 'ready');
    assert.equal(transitionOverlayState('listening', 'cancel'), 'ready');
    assert.equal(transitionOverlayState('generating', 'cancel'), 'ready');

    assert.equal(transitionOverlayState('capturing', 'failure'), 'error');
    assert.equal(transitionOverlayState('listening', 'failure'), 'error');
    assert.equal(transitionOverlayState('generating', 'failure'), 'error');
    assert.equal(transitionOverlayState('error', 'retry'), 'generating');
    assert.equal(transitionOverlayState('error', 'dismiss'), 'ready');

    assert.equal(transitionOverlayState('ready', 'clear'), 'ready');

    assert.throws(
      () => transitionOverlayState('hidden', 'capture'),
      /Invalid transition action "capture" from state "hidden"/
    );
    assert.throws(
      () => transitionOverlayState('unknown', 'toggle'),
      /Invalid current state: unknown/
    );
  });

  test('logger produces valid JSON structure', () => {
    const raw = formatLog('info', 'test_event', { key: 'value' });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.level, 'info');
    assert.equal(parsed.event, 'test_event');
    assert.equal(parsed.key, 'value');
    assert.ok(parsed.timestamp);
  });
  test('settings persist validated values while masking provider credentials', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless-settings-'));
    const options = {
      userDataPath: directory,
      env: { OPENAI_API_KEY: 'synthetic-test-key-1234' },
      piAuthPath: path.join(directory, 'missing-auth')
    };
    const store = new SettingsStore(options);
    try {
      assert.equal(store.getPublicSettings().meetingTranscriptionProvider, 'openai');
      assert.equal(store.getPublicSettings().reasoningLevel, 'default');
      const saved = store.saveSettings({
        provider: 'openai',
        meetingTranscriptionProvider: 'sherpa',
        model: 'gpt-test',
        reasoningLevel: 'xhigh',
        presentationMode: true
      });
      assert.equal(saved.provider, 'openai');
      assert.equal(saved.meetingTranscriptionProvider, 'sherpa');
      assert.equal(saved.reasoningLevel, 'xhigh');
      assert.equal(saved.auth.maskedSuffix, '...1234');
      assert.equal(saved.presentationMode, true);
      assert.doesNotMatch(JSON.stringify(saved), /synthetic-test-key-1234/);
      assert.throws(() => store.saveSettings({ unknown: true }), /Unknown setting/);
      assert.throws(
        () => store.saveSettings({ meetingTranscriptionProvider: 'local' }),
        /Invalid meeting transcription provider/
      );
      assert.throws(
        () => store.saveSettings({ reasoningLevel: 'ultra' }),
        /Invalid reasoning level/
      );

      const persisted = JSON.parse(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8'));
      assert.equal(Object.prototype.hasOwnProperty.call(persisted, 'auth'), false);
      assert.equal(persisted.provider, 'openai');
      assert.equal(persisted.meetingTranscriptionProvider, 'sherpa');
      assert.equal(persisted.reasoningLevel, 'xhigh');
      assert.equal(new SettingsStore(options).getPublicSettings().meetingTranscriptionProvider, 'sherpa');
      assert.equal(new SettingsStore(options).getPublicSettings().reasoningLevel, 'xhigh');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('session memory bounds event count and removes image bytes', () => {
    const store = new SessionStore({ maxEvents: 2, maxBytes: 10000 });
    store.appendEvent({
      sessionId: 'session_memory',
      type: 'capture',
      image: { data: Buffer.from('private-image'), rawImage: Buffer.from('private-image') },
      text: 'first'
    });
    store.appendEvent({ sessionId: 'session_memory', type: 'delta', text: 'second' });
    store.appendEvent({ sessionId: 'session_memory', type: 'delta', text: 'third' });

    const history = store.getHistory('session_memory');
    assert.equal(history.length, 2);
    assert.equal(history[0].text, 'second');
    assert.equal(history[0].image, undefined);
    history[0].text = 'mutated';
    assert.equal(store.getHistory('session_memory')[0].text, 'second');
  });

  test('prompt catalog applies language constraints only to code skills', () => {
    const catalog = new PromptCatalog();
    assert.ok(catalog.getSkillPrompt('general').length > 0);
    assert.ok(catalog.listSkills().includes('coding-test'));
    assert.match(catalog.getSkillPrompt('coding-test'), /Inspect & Print Input/);
    assert.match(catalog.getSkillPrompt('coding-test', 'python'), /Language constraint: use python/);
    assert.match(catalog.getSkillPrompt('dsa', 'python'), /Language constraint: use python/);
    assert.throws(() => catalog.getSkillPrompt('dsa', 'not a language'), /Invalid programming language/);
    const shellHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.html'), 'utf8');
    assert.match(shellHtml, /<option value="coding-test">/);
  });

  test('capture coordinate conversion respects display origins, scale, and bounds', () => {
    const display = { scaleFactor: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } };
    assert.deepEqual(
      logicalSelectionToPixels(
        { x: -1900, y: 10, width: 100, height: 50, coordinateSpace: 'screen' },
        display,
        { width: 3840, height: 2160 }
      ),
      { x: 40, y: 20, width: 200, height: 100 }
    );
    assert.throws(
      () => logicalSelectionToPixels({ x: 2000, y: 100, width: 20, height: 20 }, display, { width: 3840, height: 2160 }),
      /outside the captured display/
    );
  });
  test('overlay reasserts Windows z-order without moving disabled windows', () => {
    const calls = [];
    const window = {
      on() {},
      getBounds: () => ({ x: 0, y: 0, width: 440, height: 620 }),
      setAlwaysOnTop: (...args) => calls.push(['setAlwaysOnTop', ...args]),
      setContentProtection() {},
      setIgnoreMouseEvents() {},
      show: () => calls.push(['show']),
      moveTop: () => calls.push(['moveTop'])
    };
    const overlay = new OverlayController({
      windowFactory: () => window,
      settingsStore: {
        getPublicSettings: () => ({ alwaysOnTop: true, contentProtection: false, displayFollow: false })
      }
    });

    overlay.show();
    overlay.reconcileAfterCreate();

    assert.equal(
      calls.filter((call) => call[0] === 'setAlwaysOnTop' && call[1] === true && call[2] === 'screen-saver').length,
      3
    );
    assert.equal(calls.filter((call) => call[0] === 'moveTop').length, 2);
    assert.equal(overlay.getState().visible, true);

    calls.length = 0;
    overlay.setAlwaysOnTop(false);
    assert.deepEqual(calls, [['setAlwaysOnTop', false]]);
  });
  test('IPC area cancellation returns without session events or renderer-selected display', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler() {}
    };
    const sessionEvents = [];
    let quitCalls = 0;
    const app = { quit: () => { quitCalls += 1; } };
    let captureOptions;
    const captureService = {
      captureDisplay: async () => {
        throw new Error('unused');
      },
      captureArea: async (options) => {
        captureOptions = options;
        const error = new Error('Area capture cancelled');
        error.code = 'CAPTURE_CANCELLED';
        error.retryable = false;
        throw error;
      }
    };
    const unregister = registerIpcHandlers({
      ipcMain,
      app,
      gateway: { executeRequest: async () => [], abortActivePiRun: async () => false },
      captureService,
      settingsStore: { getPublicSettings: () => ({ provider: 'openai-codex', model: 'default', skill: 'general', language: 'auto' }) },
      sessionStore: {
        appendEvent: (event) => sessionEvents.push(event),
        getHistory: () => [],
        clearSession: () => true
      },
      promptCatalog: { getSkillPrompt: () => 'system' }
    });
    const sent = [];
    const event = {
      sender: {
        isDestroyed: () => false,
        send: (...args) => sent.push(args)
      }
    };
    const result = await handlers.get(IPC_CHANNELS.captureArea)(event, {
      requestId: 'req_cancel',
      sessionId: 'session_cancel',
      display: { id: 'renderer-spoof' }
    });

    assert.deepEqual(result, { requestId: 'req_cancel', sessionId: 'session_cancel', cancelled: true });
    assert.equal(captureOptions.display, undefined);
    assert.equal(sent.length, 0);
    assert.equal(sessionEvents.length, 0);
    const quitResult = await handlers.get(IPC_CHANNELS.quit)();
    assert.deepEqual(quitResult, { quitting: true });
    assert.equal(quitCalls, 1);
    unregister();
  });

  test('IPC lists provider models and rejects a model the provider does not expose', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler(channel) { handlers.delete(channel); }
    };
    const saved = [];
    const unregister = registerIpcHandlers({
      ipcMain,
      app: { quit() {} },
      gateway: {
        executeRequest: async () => [],
        abortActivePiRun: async () => false,
        listModels: async (provider) => ({
          provider,
          available: true,
          defaultModel: 'gpt-5.5',
          resolvedDefaultModel: 'gpt-5.5',
          models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }]
        })
      },
      captureService: {},
      settingsStore: {
        getPublicSettings: () => ({ provider: 'openai-codex', model: 'default', skill: 'general', language: 'auto' }),
        saveSettings: (patch) => {
          saved.push(patch);
          return { provider: 'openai-codex', model: 'default', skill: 'general', language: 'auto', ...patch };
        }
      },
      sessionStore: { appendEvent() {}, getHistory: () => [], clearSession: () => true },
      promptCatalog: { getSkillPrompt: () => 'system' }
    });

    assert.deepEqual(await handlers.get(IPC_CHANNELS.getModels)(null, {}), {
      provider: 'openai-codex',
      available: true,
      defaultModel: 'gpt-5.5',
      resolvedDefaultModel: 'gpt-5.5',
      models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }]
    });
    await assert.rejects(handlers.get(IPC_CHANNELS.getModels)(null, { provider: 'nope' }), /Unsupported provider/);
    await assert.rejects(
      handlers.get(IPC_CHANNELS.saveSettings)(null, { provider: 'openai-codex', model: 'gpt-6-luna' }),
      (error) => error.code === 'MODEL_UNAVAILABLE' && /gpt-6-luna is not available/.test(error.message)
    );
    assert.deepEqual(saved, []);
    assert.deepEqual(
      await handlers.get(IPC_CHANNELS.saveSettings)(null, { provider: 'openai-codex', model: 'gpt-5.5', skill: 'general' }),
      { provider: 'openai-codex', model: 'gpt-5.5', skill: 'general', language: 'auto' }
    );
    assert.deepEqual(
      await handlers.get(IPC_CHANNELS.saveSettings)(null, { model: 'default' }),
      { provider: 'openai-codex', model: 'default', skill: 'general', language: 'auto' }
    );
    assert.deepEqual(saved, [
      { provider: 'openai-codex', model: 'gpt-5.5', skill: 'general' },
      { model: 'default' }
    ]);
    unregister();
  });

  test('Meeting capture diagnostics reach the logger only from the overlay with bounded fields', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler(channel) { handlers.delete(channel); }
    };
    const overlayWebContents = {};
    const unregister = registerIpcHandlers({
      ipcMain,
      app: { quit() {} },
      gateway: { executeRequest: async () => [], abortActivePiRun: async () => false },
      captureService: {},
      settingsStore: { getPublicSettings: () => ({}) },
      sessionStore: { appendEvent() {}, getHistory: () => [], clearSession: () => true },
      promptCatalog: { getSkillPrompt: () => 'system' },
      overlayController: { getWindow: () => ({ webContents: overlayWebContents }) },
      meetingService: {}
    });
    const records = [];
    const originalInfo = logger.info;
    logger.info = (...args) => records.push(args);
    try {
      const bridge = createBridge({
        invoke: (channel, payload) => handlers.get(channel)({ sender: overlayWebContents }, payload)
      });
      const payload = {
        stage: 'request-failed',
        source: 'system-audio',
        errorName: 'NotAllowedError',
        errorMessage: 'Permission denied from https://example.invalid/capture'
      };
      assert.deepEqual(await bridge.reportMeetingCaptureDiagnostic(payload), { reported: true });
      assert.deepEqual(records, [[
        'meeting_capture_diagnostic',
        {
          stage: 'request-failed',
          source: 'system-audio',
          errorName: 'NotAllowedError',
          errorMessage: 'Permission denied from [url]'
        }
      ]]);
      const diagnosticHandler = handlers.get(IPC_CHANNELS.meetingCaptureDiagnostic);
      assert.throws(() => diagnosticHandler({ sender: {} }, payload), /overlay renderer/);
      assert.throws(() => diagnosticHandler({ sender: overlayWebContents }, { ...payload, stack: 'private stack' }), /invalid fields/);
      assert.throws(() => diagnosticHandler({ sender: overlayWebContents }, { ...payload, source: 'display' }), /invalid source/);
      assert.throws(
        () => diagnosticHandler({ sender: overlayWebContents }, { stage: 'blocked', source: 'system-audio', reason: 'unknown' }),
        /invalid reason/
      );
      assert.throws(
        () => diagnosticHandler({ sender: overlayWebContents }, { ...payload, errorMessage: 'x'.repeat(241) }),
        /invalid error message/
      );
      assert.equal(records.length, 1);
    } finally {
      logger.info = originalInfo;
      unregister();
    }
  });

  test('IPC preserves complete streamed answers for follow-up context', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler() {}
    };
    const sessionStore = new SessionStore({ maxEvents: 50 });
    const requests = [];
    const gateway = {
      executeRequest: async (request, onEvent) => {
        requests.push(request);
        onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'started' });
        for (const delta of Array.from({ length: 25 }, (_value, index) => `part-${index};`)) {
          onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'delta', delta });
        }
        onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'completed' });
      },
      abortActivePiRun: async () => false
    };
    const unregister = registerIpcHandlers({
      ipcMain,
      app: { quit() {} },
      gateway,
      captureService: {},
      settingsStore: { getPublicSettings: () => ({ provider: 'openai-codex', model: 'default', skill: 'general', language: 'auto' }) },
      sessionStore,
      promptCatalog: { getSkillPrompt: () => 'system' }
    });
    const event = { sender: { isDestroyed: () => false, send() {} } };

    await handlers.get(IPC_CHANNELS.prompt)(event, {
      requestId: 'req_memory_1',
      sessionId: 'session_memory',
      source: 'text',
      text: 'Write a long code sample'
    });
    await handlers.get(IPC_CHANNELS.prompt)(event, {
      requestId: 'req_memory_2',
      sessionId: 'session_memory',
      source: 'text',
      text: 'Change the language to Java'
    });

    assert.match(requests[1].contextText, /Write a long code sample/);
    assert.match(requests[1].contextText, /part-0;/);
    assert.match(requests[1].contextText, /part-24;/);
    assert.equal(sessionStore.getHistory('session_memory').filter((event) => event.type === 'assistant').length, 2);
    unregister();
  });

  test('IPC carries area context into a same-session follow-up', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler() {}
    };
    const sessionStore = new SessionStore({ maxEvents: 50 });
    const requests = [];
    const codeParts = Array.from({ length: 25 }, (_value, index) => `code-part-${index};`);
    const gateway = {
      executeRequest: async (request, onEvent) => {
        requests.push(request);
        onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'started' });
        for (const delta of codeParts) {
          onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'delta', delta });
        }
        onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'completed' });
      },
      abortActivePiRun: async () => false
    };
    const unregister = registerIpcHandlers({
      ipcMain,
      app: { quit() {} },
      gateway,
      captureService: {
        captureDisplay: async () => { throw new Error('unused'); },
        captureArea: async () => ({
          requestId: 'req_area',
          sessionId: 'session_area',
          contextText: 'selected screen context',
          image: {
            mimeType: 'image/jpeg',
            data: 'encoded-image',
            displayId: 'display-1',
            logicalBounds: { x: 0, y: 0, width: 100, height: 100 },
            pixelSize: { width: 100, height: 100 }
          }
        })
      },
      settingsStore: { getPublicSettings: () => ({ provider: 'openai-codex', model: 'default', skill: 'general', language: 'auto' }) },
      sessionStore,
      promptCatalog: { getSkillPrompt: () => 'system' }
    });
    const event = { sender: { isDestroyed: () => false, send() {} } };

    assert.deepEqual(
      await handlers.get(IPC_CHANNELS.captureArea)(event, { requestId: 'req_area', sessionId: 'session_area' }),
      { requestId: 'req_area', sessionId: 'session_area' }
    );
    await handlers.get(IPC_CHANNELS.prompt)(event, {
      requestId: 'req_area_followup',
      sessionId: 'session_area',
      source: 'text',
      text: 'Change the language to Java'
    });

    assert.equal(requests.length, 2);
    assert.match(requests[1].contextText, /selected screen context/);
    assert.match(requests[1].contextText, /code-part-0;/);
    assert.match(requests[1].contextText, /code-part-24;/);
    unregister();
  });

  test('renderer submission and meeting capture rejection are reported', async () => {
    class Element {
      constructor() {
        this.children = [];
        this.listeners = new Map();
        this.dataset = {};
        this.hidden = false;
        this.style = {};
        this.value = '';
        this.checked = false;
        this.textContent = '';
        this.innerHTML = '';
      }
      setAttribute(name, value) {
        if (!this.attributes) this.attributes = new Map();
        this.attributes.set(name, value);
      }
      focus() {}
      addEventListener(type, listener) { this.listeners.set(type, listener); }
      append(...nodes) { this.children.push(...nodes); }
      replaceChildren(...nodes) { this.children = [...nodes]; }
      querySelectorAll() { return []; }
    }

    const ids = [
      'timeline', 'state-label', 'stop-generation', 'composer', 'prompt-input',
      'open-composer', 'capture-display', 'capture-area', 'composer-area',
      'settings-drawer', 'settings-toggle', 'settings-close', 'settings-cancel', 'settings-exit', 'clear-session',
      'clickthrough-toggle', 'pin-toggle', 'settings-form', 'provider-select',
      'model-select', 'model-note', 'reasoning-select', 'skill-select', 'language-input', 'skill-label', 'language-label',
      'presentation-mode', 'voice-confirmation', 'auth-status', 'protection-status',
      'api-key-controls', 'provider-api-key-label', 'provider-api-key', 'save-api-key', 'clear-api-key', 'api-key-note',
      'meeting-toggle', 'meeting-panel', 'meeting-status', 'meeting-hide', 'meeting-source',
      'meeting-disclosure', 'meeting-transcription-provider', 'meeting-model-install', 'meeting-model-note',
      'meeting-model-download', 'meeting-model-progress', 'meeting-model-status',
      'meeting-start', 'meeting-stop', 'meeting-duration', 'meeting-config-note', 'meeting-error',
      'meeting-transcript', 'meeting-summary', 'meeting-summary-content', 'meeting-export'
    ];
    const elements = new Map(ids.map((id) => [id, new Element()]));
    const document = {
      getElementById: (id) => elements.get(id),
      createElement: () => new Element()
    };
    let quitCalls = 0;
    let displayCalls = 0;
    let areaCalls = 0;
    let shortcutCallback;
    const captureDiagnostics = [];
    const savedPatches = [];
    const savedApiKeys = [];
    let geminiKeyConfigured = false;
    let currentSettings = {
      provider: 'openai-codex',
      meetingTranscriptionProvider: 'openai',
      model: 'default',
      reasoningLevel: 'default',
      skill: 'general',
      language: 'auto',
      presentationMode: false,
      voiceConfirmation: true
    };
    const api = {
      sendPrompt: () => new Promise(() => {}),
      captureDisplay: async () => { displayCalls += 1; return {}; },
      captureArea: async () => { areaCalls += 1; return {}; },
      abort: async () => ({}),
      quit: async () => { quitCalls += 1; return { quitting: true }; },
      getSettings: async () => ({
        provider: 'openai-codex',
        model: 'default',
        skill: 'general',
        language: 'auto',
        presentationMode: false,
        voiceConfirmation: true,
        auth: { configured: false, source: 'none', maskedSuffix: null, stored: false }
      }),
      getProviderAuth: async ({ provider }) => ({
        provider,
        auth: provider === 'gemini' && geminiKeyConfigured
          ? { configured: true, source: 'pi-auth', maskedSuffix: '...9876', stored: true }
          : { configured: false, source: 'none', maskedSuffix: null, stored: false }
      }),
      saveProviderApiKey: async ({ provider, apiKey }) => {
        savedApiKeys.push({ provider, apiKey });
        if (provider === 'gemini') geminiKeyConfigured = true;
        return {
          provider,
          auth: { configured: true, source: 'pi-auth', maskedSuffix: `...${apiKey.slice(-4)}`, stored: true }
        };
      },
      clearProviderApiKey: async ({ provider }) => {
        if (provider === 'gemini') geminiKeyConfigured = false;
        return {
          provider,
          auth: { configured: false, source: 'none', maskedSuffix: null, stored: false }
        };
      },
      getMeetingStatus: async () => ({ transcriptionConfigured: true }),
      getModels: async ({ provider }) => provider === 'deepseek'
        ? {
            provider,
            available: true,
            defaultModel: 'deepseek-v4-pro',
            resolvedDefaultModel: 'deepseek-v4-pro',
            models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }]
          }
        : provider === 'gemini'
          ? {
              provider,
              available: true,
              defaultModel: 'gemini-3.1-pro-preview',
              resolvedDefaultModel: geminiKeyConfigured ? 'gemini-2.5-pro' : 'gemini-3.1-pro-preview',
              models: geminiKeyConfigured
                ? [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }, { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }]
                : [{ id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' }]
            }
          : {
              provider,
              available: true,
              defaultModel: 'gpt-5.5',
              resolvedDefaultModel: 'gpt-5.5',
              models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }, { id: 'gpt-5.5', name: 'GPT-5.5' }]
            },
      startMeeting: async () => ({ meetingId: 'meeting_diagnostic' }),
      beginMeetingCapture: async () => ({}),
      appendMeetingAudio: async () => ({}),
      stopMeeting: async () => ({}),
      cancelMeeting: async () => ({}),
      exportMeeting: async () => ({}),
      downloadSherpaModel: async () => ({}),
      saveSettings: async (patch) => {
        savedPatches.push(patch);
        currentSettings = { ...currentSettings, ...patch };
        return { ...currentSettings };
      },
      clearSession: async () => ({}),
      getCapabilities: async () => ({ contentProtection: { supported: true } }),
      setClickThrough: async () => ({ enabled: false }),
      reportMeetingCaptureDiagnostic: (diagnostic) => {
        captureDiagnostics.push(diagnostic);
        return Promise.resolve();
      },
      onEvent() {},
      onStateChange() {},
      onMeetingEvent() {},
      onShortcut: (callback) => { shortcutCallback = callback; }
    };
    const shellSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
    vm.runInNewContext(shellSource, {
      window: { clueless: api },
      document,
      navigator: {
        clipboard: { writeText: async () => {} },
        mediaDevices: {
          getDisplayMedia: () => Promise.reject(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })),
          getUserMedia: () => Promise.reject(new Error('Microphone unavailable'))
        }
      },
      console,
      setTimeout,
      clearTimeout
    }, { filename: 'renderer/shell.js' });

    const promptInput = elements.get('prompt-input');
    promptInput.value = '  Change the language to Java  ';
    let prevented = false;
    elements.get('composer').listeners.get('submit')({ preventDefault: () => { prevented = true; } });

    const entry = elements.get('timeline').children[0];
    assert.equal(prevented, true);
    assert.match(entry.children[0].innerHTML, /user/);
    assert.match(entry.children[1].innerHTML, /Change the language to Java/);
    const drawer = elements.get('settings-drawer');
    drawer.hidden = true;
    shortcutCallback('captureDisplay');
    shortcutCallback('captureArea');
    shortcutCallback('openSettings');
    assert.equal(displayCalls, 1);
    assert.equal(areaCalls, 1);
    assert.equal(drawer.hidden, false);
    elements.get('settings-exit').listeners.get('click')();
    assert.equal(quitCalls, 1);
    await new Promise(setImmediate);

    const modelSelect = elements.get('model-select');
    assert.deepEqual(modelSelect.children.map((option) => [option.value, option.textContent]), [
      ['default', 'Default (gpt-5.5)'],
      ['gpt-5.4', 'GPT-5.4 (gpt-5.4)'],
      ['gpt-5.5', 'GPT-5.5 (gpt-5.5)']
    ]);
    assert.equal(modelSelect.value, 'default');
    assert.equal(elements.get('model-note').hidden, true);

    modelSelect.value = 'gpt-5.4';
    elements.get('provider-select').value = 'deepseek';
    elements.get('provider-select').listeners.get('change')();
    await new Promise(setImmediate);
    assert.deepEqual(modelSelect.children.map((option) => [option.value, option.textContent]), [
      ['default', 'Default (deepseek-v4-pro)'],
      ['deepseek-v4-pro', 'DeepSeek V4 Pro (deepseek-v4-pro)']
    ]);
    assert.equal(modelSelect.value, 'default');
    assert.equal(elements.get('model-note').hidden, false);
    assert.match(elements.get('model-note').textContent, /Model gpt-5\.4 is not available for deepseek/);

    elements.get('reasoning-select').value = 'high';
    elements.get('settings-form').listeners.get('submit')({ preventDefault() {} });
    await new Promise(setImmediate);
    assert.deepEqual(savedPatches.map((patch) => ({ ...patch })), [{
      provider: 'deepseek',
      model: 'default',
      reasoningLevel: 'high',
      skill: 'general',
      language: 'auto',
      presentationMode: false,
      voiceConfirmation: true
    }]);

    elements.get('provider-select').value = 'gemini';
    elements.get('provider-select').listeners.get('change')();
    await new Promise(setImmediate);
    assert.equal(elements.get('api-key-controls').hidden, false);
    assert.equal(elements.get('provider-api-key-label').textContent, 'Gemini API key');
    elements.get('provider-api-key').value = 'AIzaSyTestGeminiKey9876';
    await elements.get('save-api-key').listeners.get('click')();
    await new Promise(setImmediate);
    assert.deepEqual(savedApiKeys, [{ provider: 'gemini', apiKey: 'AIzaSyTestGeminiKey9876' }]);
    assert.equal(elements.get('provider-api-key').value, '');
    assert.equal(elements.get('auth-status').textContent, 'Authentication: pi-auth ...9876');
    assert.equal(elements.get('clear-api-key').hidden, false);
    assert.deepEqual(modelSelect.children.map((option) => option.value), ['default', 'gemini-2.5-pro', 'gemini-2.5-flash']);

    const meetingProviderSelect = elements.get('meeting-transcription-provider');
    assert.deepEqual(meetingProviderSelect.children.map((option) => [option.value, option.textContent]), [
      ['openai', 'OpenAI Realtime'],
      ['openai-whisper', 'OpenAI Whisper (whisper-1)'],
      ['sherpa', 'Sherpa · Local EN']
    ]);
    elements.get('settings-form').listeners.get('submit')({ preventDefault() {} });
    await new Promise(setImmediate);
    assert.deepEqual(meetingProviderSelect.children.map((option) => [option.value, option.textContent]), [
      ['gemini', 'Gemini Live'],
      ['sherpa', 'Sherpa · Local EN']
    ]);
    assert.equal(meetingProviderSelect.value, 'gemini');
    assert.match(elements.get('meeting-disclosure').textContent, /Gemini Live/);

    meetingProviderSelect.value = 'sherpa';
    await meetingProviderSelect.listeners.get('change')();
    await new Promise(setImmediate);
    assert.equal(meetingProviderSelect.value, 'sherpa');
    assert.match(elements.get('meeting-disclosure').textContent, /Sherpa transcription is English-only/);

    // Switch back to Gemini Live so meeting-start stays enabled for the capture diagnostic check below
    meetingProviderSelect.value = 'gemini';
    await meetingProviderSelect.listeners.get('change')();
    await new Promise(setImmediate);
    assert.equal(meetingProviderSelect.value, 'gemini');
    assert.match(elements.get('meeting-disclosure').textContent, /Gemini Live/);

    elements.get('meeting-source').value = 'system-audio';
    elements.get('meeting-start').listeners.get('click')();
    await new Promise(setImmediate);
    assert.deepEqual(captureDiagnostics.map(({ stage, source, errorName, errorMessage }) => [
      stage, source, errorName, errorMessage
    ]), [
      ['start-click', 'system-audio', undefined, undefined],
      ['request-start', 'system-audio', undefined, undefined],
      ['request-failed', 'system-audio', 'NotAllowedError', 'Permission denied']
    ]);
  });
  test('Settings shortcut reference lists every global shortcut', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.html'), 'utf8');
    const reference = html.match(/<section\s+class="shortcut-reference"[^>]*>[\s\S]*?<\/section>/)?.[0];
    assert.ok(reference);

    const entries = [...reference.matchAll(/<dt>([^<]+)<\/dt>\s*<dd><kbd>([^<]+)<\/kbd><\/dd>/g)]
      .map((match) => [match[1], match[2]]);
    assert.deepEqual(entries, [
      ['Toggle overlay', 'Ctrl/Cmd+Shift+Space'],
      ['Capture active display', 'Ctrl/Cmd+Shift+C'],
      ['Capture an area', 'Ctrl/Cmd+Shift+A'],
      ['Pause / Resume Watch Mode', 'Ctrl/Cmd+Shift+W'],
      ['Open Settings', 'Ctrl/Cmd+Shift+,']
    ]);
    assert.match(reference, /Ctrl on Windows · Cmd on macOS\./);
  });

  test('CaptureService converts an area-selection cancellation into CAPTURE_CANCELLED', async () => {
    const service = new CaptureService({ selectionWindowFactory: async () => null });
    await assert.rejects(
      service.captureArea({
        display: { id: 'display-1', bounds: { x: 0, y: 0, width: 100, height: 100 }, scaleFactor: 1 }
      }),
      (error) => error.code === 'CAPTURE_CANCELLED' && error.retryable === false
    );
  });
  test('area selection raises its transient window and preserves cancellation', async () => {
    const calls = [];
    let closed;
    class FakeSelectionWindow {
      constructor() {
        this.webContents = { on: () => {} };
      }
      setAlwaysOnTop(...args) { calls.push(['setAlwaysOnTop', ...args]); }
      show() { calls.push(['show']); }
      focus() { calls.push(['focus']); }
      moveTop() { calls.push(['moveTop']); }
      on(event, listener) {
        if (event === 'closed') closed = listener;
      }
      loadFile() { return Promise.resolve(); }
      isDestroyed() { return false; }
      close() {}
    }
    const service = new CaptureService({
      BrowserWindow: FakeSelectionWindow,
      selectionHtmlPath: 'selection.html'
    });
    const pending = service.captureArea({
      display: { id: 'display-1', bounds: { x: 0, y: 0, width: 100, height: 100 }, scaleFactor: 1 }
    });
    closed();

    await assert.rejects(
      pending,
      (error) => error.code === 'CAPTURE_CANCELLED' && error.retryable === false
    );
    assert.deepEqual(calls, [
      ['setAlwaysOnTop', true, 'screen-saver'],
      ['show'],
      ['focus'],
      ['moveTop']
    ]);
  });

  test('selection cancellation clears an active drag before mouseup', () => {
    for (const cancellation of ['escape', 'contextmenu']) {
      const listeners = new Map();
      const document = { addEventListener: (type, handler) => listeners.set(type, handler) };
      const selection = { style: { display: 'none' } };
      let cancelled = 0;
      let completed = 0;
      bindSelectionSurface({
        document,
        bridge: {
          cancel: () => { cancelled += 1; },
          complete: () => { completed += 1; }
        },
        selection
      });

      listeners.get('mousedown')({ button: 0, clientX: 10, clientY: 10 });
      if (cancellation === 'escape') {
        listeners.get('keydown')({ key: 'Escape' });
      } else {
        let prevented = false;
        listeners.get('contextmenu')({ preventDefault: () => { prevented = true; } });
        assert.equal(prevented, true);
      }
      listeners.get('mouseup')({ clientX: 30, clientY: 30 });
      assert.equal(cancelled, 1);
      assert.equal(completed, 0);
    }
  });

  test('shortcut registration rejects arrows and duplicate accelerators', () => {
    assert.deepEqual(DEFAULT_SHORTCUTS, {
      toggle: 'CommandOrControl+Shift+Space',
      captureDisplay: 'CommandOrControl+Shift+C',
      captureArea: 'CommandOrControl+Shift+A',
      toggleWatch: 'CommandOrControl+Shift+W',
      openSettings: 'CommandOrControl+Shift+,'
    });
    assert.throws(() => validateShortcutMap({ capture: 'ArrowLeft' }), /Arrow-key accelerators/);
    assert.throws(() => validateShortcutMap({ first: 'Ctrl+K', second: 'ctrl+k' }), /Shortcut accelerator conflict/);

    const registered = [];
    const result = registerShortcuts({
      register(accelerator, handler) {
        registered.push({ accelerator, handler });
        return true;
      }
    }, { capture: 'Ctrl+K' }, { capture: () => {} });
    assert.equal(result.registered, true);
    assert.equal(registered.length, 1);
    assert.equal(typeof registered[0].handler, 'function');
  });
  test('system loopback uses stable main-frame identity and stays scoped to the overlay', async () => {
    let displayHandler;
    let permissionRequestHandler;
    const shellPath = path.join(__dirname, '..', 'renderer', 'shell.html');
    const shellUrl = pathToFileURL(shellPath).href;
    const mainFrame = { url: shellUrl, processId: 10, routingId: 20, parent: null };
    const webContents = { getURL: () => shellUrl, mainFrame };
    const mediaSession = {
      setDisplayMediaRequestHandler: (handler) => { displayHandler = handler; },
      setPermissionRequestHandler: (handler) => { permissionRequestHandler = handler; }
    };
    configureMediaSession({
      electron: { session: { defaultSession: mediaSession } },
      overlayController: { shellPath, getWindow: () => ({ webContents }) }
    });
    const frame = { url: shellUrl, processId: 10, routingId: 20, parent: null };
    const subframe = { url: shellUrl, processId: 10, routingId: 21, parent: mainFrame };
    const invokeDisplay = (request) => new Promise((resolve) => displayHandler(request, resolve));
    const invokePermission = (sender, permission, details) => new Promise((resolve) => {
      permissionRequestHandler(sender, permission, resolve, details);
    });
    const baseRequest = {
      frame,
      securityOrigin: 'null',
      videoRequested: true,
      audioRequested: true,
      userGesture: true
    };

    assert.deepEqual(await invokeDisplay({ ...baseRequest, userGesture: false }), {});
    assert.deepEqual(await invokeDisplay({ ...baseRequest, frame: subframe }), {});
    assert.deepEqual(await invokeDisplay(baseRequest), { video: frame, audio: 'loopback' });
    assert.deepEqual(await invokeDisplay({ ...baseRequest, securityOrigin: 'https://other.example' }), {});
    assert.equal(await invokePermission(webContents, 'display-capture', {
      isMainFrame: true, requestingUrl: shellUrl
    }), true);
    assert.equal(await invokePermission(webContents, 'display-capture', {
      isMainFrame: false, requestingUrl: shellUrl
    }), false);
    assert.equal(await invokePermission(webContents, 'media', {
      isMainFrame: true, requestingUrl: shellUrl, securityOrigin: 'file://', mediaTypes: ['audio']
    }), true);
    assert.equal(await invokePermission(webContents, 'media', {
      isMainFrame: true, requestingUrl: shellUrl, securityOrigin: 'file:///', mediaTypes: []
    }), true);
    if (process.platform === 'win32') {
      const swappedDriveUrl = shellUrl.replace(/^file:\/\/\/([a-zA-Z]):/, (_match, drive) => (
        `file:///${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}:`
      ));
      assert.equal(await invokePermission(webContents, 'media', {
        isMainFrame: true, requestingUrl: swappedDriveUrl, securityOrigin: 'file:///', mediaTypes: []
      }), true);
    }
    assert.equal(await invokePermission(webContents, 'media', {
      isMainFrame: true, requestingUrl: shellUrl, securityOrigin: 'file://', mediaTypes: ['audio', 'video']
    }), false);
    assert.equal(await invokePermission(webContents, 'media', {
      isMainFrame: true, requestingUrl: shellUrl, securityOrigin: 'file://', mediaTypes: ['video']
    }), false);
    assert.equal(await invokePermission(webContents, 'media', {
      isMainFrame: false, requestingUrl: shellUrl, securityOrigin: 'file:///', mediaTypes: []
    }), false);
    assert.equal(await invokePermission({ getURL: () => shellUrl }, 'media', {
      isMainFrame: true, requestingUrl: shellUrl, securityOrigin: 'file:///', mediaTypes: []
    }), false);
    assert.equal(await invokePermission({ getURL: () => shellUrl }, 'display-capture', {
      isMainFrame: true, requestingUrl: shellUrl
    }), false);

    clearMediaSession(mediaSession);
    assert.equal(displayHandler, null);
    assert.equal(permissionRequestHandler, null);
  });
  test('application routes capture and Settings shortcuts through the renderer', async () => {
    const registrations = new Map();
    const shortcutEvents = [];
    let showCount = 0;
    const handlers = new Map();
    const overlayController = {
      show: () => { showCount += 1; },
      getWindow: () => ({
        webContents: {
          isDestroyed: () => false,
          send: (...args) => shortcutEvents.push(args)
        }
      }),
      getState: () => ({ clickThrough: false }),
      toggle() {},
      setClickThrough() {},
      destroy() {}
    };
    const electron = {
      app: { quit() {} },
      ipcMain: {
        handle: (channel, listener) => handlers.set(channel, listener),
        removeHandler() {}
      },
      globalShortcut: {
        register: (accelerator, callback) => {
          registrations.set(accelerator, callback);
          return true;
        },
        unregister() {}
      }
    };
    const application = createApplication(electron, {
      gateway: { abortActivePiRun: () => Promise.resolve(false), executeRequest: async () => {} },
      settingsStore: { userDataPath: path.join(os.tmpdir(), 'clueless-app-data'), getPublicSettings: () => ({}) },
      sessionStore: {},
      promptCatalog: {},
      overlayController
    });
    assert.equal(
      application.meetingStore.directoryPath,
      path.join(os.tmpdir(), 'clueless-app-data', 'meetings')
    );

    await application.initialize();
    assert.equal(application.shortcutStatus.registered, true);
    assert.deepEqual([...registrations.keys()], Object.values(DEFAULT_SHORTCUTS));

    const initialShowCount = showCount;
    registrations.get(DEFAULT_SHORTCUTS.captureDisplay)();
    registrations.get(DEFAULT_SHORTCUTS.captureArea)();
    registrations.get(DEFAULT_SHORTCUTS.openSettings)();

    assert.equal(showCount, initialShowCount + 3);
    assert.deepEqual(shortcutEvents, [
      [IPC_CHANNELS.shortcut, 'captureDisplay'],
      [IPC_CHANNELS.shortcut, 'captureArea'],
      [IPC_CHANNELS.shortcut, 'openSettings']
    ]);
    application.cleanup();
  });

  test('Pi gateway enforces its embedded Node runtime floor', async () => {
    assert.equal(isSupportedPiRuntime('22.19.0'), true);
    assert.equal(isSupportedPiRuntime('22.18.0'), false);
    assert.throws(() => assertSupportedPiRuntime('20.11.0'), /requires Node\.js 22\.19\.0/);
  });

  test('Pi gateway streams deltas and turns provider stop errors into failed events', async () => {
    const createSdk = (stopReason, onSessionOptions, onResourceOptions) => ({
      ModelRuntime: {
        create: async () => ({
          getModel: () => ({ id: 'gpt-5.5' }),
          getModels: () => []
        })
      },
      SessionManager: { inMemory: () => ({}) },
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        constructor(options) {
          onResourceOptions?.(options);
        }
        async reload() {}
      },
      createAgentSession: async (options) => {
        onSessionOptions?.(options);
        let listener;
        return {
          session: {
            subscribe(callback) {
              listener = callback;
              return () => { listener = null; };
            },
            async prompt() {
              listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'answer' } });
              listener?.({
                type: 'message_end',
                message: {
                  role: 'assistant',
                  stopReason,
                  errorMessage: stopReason === 'error' ? 'upstream failed' : undefined,
                  content: [{ type: 'text', text: 'answer' }]
                }
              });
            },
            dispose() {}
          }
        };
      }
    });
    const request = {
      requestId: 'req_pi',
      sessionId: 'session_pi',
      source: 'text',
      text: 'hello',
      provider: 'openai',
      model: 'gpt-5.5',
      systemPrompt: 'Use the requested language for examples.'
    };
    let sessionOptions;
    let resourceOptions;
    const successSdk = createSdk('stop', (options) => { sessionOptions = options; }, (options) => { resourceOptions = options; });
    const successEvents = await new PiGateway({ sdk: successSdk }).executeRequest(request);
    assert.deepEqual(successEvents.map((event) => event.type), ['started', 'delta', 'completed']);
    assert.deepEqual(sessionOptions.tools, []);
    assert.equal(sessionOptions.noTools, 'all');
    assert.deepEqual(sessionOptions.extensions, []);
    assert.deepEqual(sessionOptions.skills, []);
    assert.deepEqual(sessionOptions.promptTemplates, []);
    assert.deepEqual(sessionOptions.themes, []);
    assert.equal(sessionOptions.noContextFiles, true);
    assert.equal(resourceOptions.systemPrompt, 'Use the requested language for examples.');

    const failedEvents = await new PiGateway({ sdk: createSdk('error') }).executeRequest({
      ...request,
      requestId: 'req_pi_error'
    });
    const terminal = failedEvents[failedEvents.length - 1];
    assert.equal(terminal.type, 'failed');
    assert.equal(terminal.error.code, 'PROVIDER_ERROR');
  });
  test('Pi gateway uses the selected model and rejects one the provider does not expose', async () => {
    const created = [];
    const createdOptions = [];
    const sdk = {
      SessionManager: { inMemory: () => ({}) },
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
      },
      createAgentSession: async (options) => {
        created.push(options.model?.id);
        createdOptions.push(options);
        return { session: { subscribe: () => () => {}, prompt: async () => {}, dispose() {} } };
      }
    };
    const runtime = {
      getModels: () => [
        { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
        { id: 'gpt-5.5', name: 'GPT-5.5' }
      ]
    };
    const gateway = new PiGateway({ sdk, runtimeFactory: async () => runtime });
    assert.deepEqual(await gateway.listModels('openai-codex'), {
      provider: 'openai-codex',
      available: true,
      defaultModel: 'gpt-5.5',
      resolvedDefaultModel: 'gpt-5.5',
      models: [
        { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
        { id: 'gpt-5.5', name: 'GPT-5.5' }
      ]
    });

    const failed = await gateway.executeRequest({
      requestId: 'req_model_unavailable',
      sessionId: 'session_model',
      source: 'text',
      text: 'hello',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      systemPrompt: 'system'
    });
    assert.equal(failed[failed.length - 1].type, 'failed');
    assert.equal(failed[failed.length - 1].error.code, 'MODEL_UNAVAILABLE');
    assert.equal(failed[failed.length - 1].error.retryable, false);
    assert.deepEqual(created, []);

    const completed = await gateway.executeRequest({
      requestId: 'req_model_selected',
      sessionId: 'session_model',
      source: 'text',
      text: 'hello',
      provider: 'openai-codex',
      model: 'gpt-5.5',
      reasoningLevel: 'high',
      systemPrompt: 'system'
    });
    assert.equal(completed[completed.length - 1].type, 'completed');
    assert.deepEqual(created, ['gpt-5.5']);
    assert.equal(createdOptions[0].thinkingLevel, 'high');

    const defaultReasoning = await gateway.executeRequest({
      requestId: 'req_model_default_reasoning',
      sessionId: 'session_model',
      source: 'text',
      text: 'hello',
      provider: 'openai-codex',
      model: 'gpt-5.5',
      reasoningLevel: 'default',
      systemPrompt: 'system'
    });
    assert.equal(defaultReasoning[defaultReasoning.length - 1].type, 'completed');
    assert.equal('thinkingLevel' in createdOptions[1], false);
  });

  test('Pi gateway refreshes the provider catalog and filters non-chat entries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless-catalog-'));
    const agentDir = path.join(root, 'agent');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({
      'openai-codex': { type: 'oauth', access: 'access-token', refresh: 'refresh-token', expires: Date.now() + 3600_000, accountId: 'account' }
    }));
    const served = [];
    const server = http.createServer((request, response) => {
      served.push(request.url);
      response.writeHead(200, {
        'content-type': 'application/json',
        'last-modified': new Date().toUTCString(),
        etag: '"catalog-1"'
      });
      response.end(JSON.stringify({
        'gpt-6-luna': { id: 'gpt-6-luna', name: 'GPT-6 Luna', api: 'openai-codex-responses', provider: 'openai-codex', type: 'chat', input: ['text'] },
        'gpt-realtime-2.1': { id: 'gpt-realtime-2.1', name: 'GPT Realtime', api: 'openai-codex-responses', provider: 'openai-codex', type: 'chat', input: ['text'] }
      }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const gateway = new PiGateway({
        agentDir,
        catalogDir: path.join(root, 'cache'),
        catalogBaseUrl: `http://127.0.0.1:${server.address().port}`,
        modelRefreshTimeoutMs: 5000
      });
      const catalog = await gateway.listModels('openai-codex');
      assert.equal(catalog.available, true);
      assert.deepEqual(served, ['/api/models/providers/openai-codex']);
      assert.ok(catalog.models.some((model) => model.id === 'gpt-6-luna'));
      assert.equal(catalog.models.some((model) => model.id === 'gpt-realtime-2.1'), false);
      assert.ok(Array.isArray(catalog.models));
      assert.equal(new Set(catalog.models.map((model) => model.id)).size, catalog.models.length);

      const runtime = await gateway.getRuntime(await gateway.loadSdk());
      assert.equal(gateway.resolveModel(runtime, 'openai-codex', 'gpt-6-luna').id, 'gpt-6-luna');
      assert.throws(() => gateway.resolveModel(runtime, 'openai-codex', 'gpt-7-luna'), /not available for provider/);

      await gateway.listModels('openai-codex');
      assert.deepEqual(served, ['/api/models/providers/openai-codex']);
    } finally {
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('Pi gateway keeps non-chat bundled catalog entries out of the settings picker', async () => {
    const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless-catalog-offline-'));
    try {
      const gateway = new PiGateway({ catalogDir, allowModelNetwork: false });
      const openai = await gateway.listModels('openai');
      assert.ok(openai.models.some((model) => model.id === 'gpt-4o'));
      assert.equal(openai.models.some((model) => model.id === 'gpt-realtime-2.1'), false);

      const gemini = await gateway.listModels('gemini');
      assert.ok(gemini.models.length > 0);
      assert.equal(gemini.models.some((model) => /live|image|computer-use/.test(model.id)), false);

      const deepseek = await gateway.listModels('deepseek');
      assert.deepEqual(deepseek.models.map((model) => model.id), ['deepseek-v4-flash', 'deepseek-v4-pro']);
      assert.equal(deepseek.resolvedDefaultModel, 'deepseek-v4-pro');
    } finally {
      fs.rmSync(catalogDir, { recursive: true, force: true });
    }
  });

  test('Pi gateway preserves the newer run during same-id preemption', async () => {
    const sessions = [];
    const sdk = {
      SessionManager: { inMemory: () => ({}) },
      SettingsManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class {
        async reload() {}
      }
    };
    const gateway = new PiGateway({
      sdk,
      runtimeFactory: async () => ({
        getModel: () => ({ id: 'gpt-5.5' }),
        getModels: () => []
      }),
      sessionFactory: async () => {
        let resolvePrompt;
        const session = {
          subscribe() {
            return () => {};
          },
          prompt() {
            return new Promise((resolve) => { resolvePrompt = resolve; });
          },
          abort() {
            resolvePrompt?.();
          },
          dispose() {}
        };
        sessions.push(session);
        return session;
      }
    });
    const firstRequest = { requestId: 'req_same', sessionId: 'session_first', source: 'text', text: 'first' };
    const secondRequest = { requestId: 'req_same', sessionId: 'session_second', source: 'text', text: 'second' };
    const firstPromise = gateway.executeRequest(firstRequest);
    while (sessions.length < 1) await new Promise((resolve) => setTimeout(resolve, 0));
    const secondPromise = gateway.executeRequest(secondRequest);
    while (sessions.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));

    const firstEvents = await firstPromise;
    assert.equal(firstEvents[firstEvents.length - 1].type, 'cancelled');
    assert.equal(await gateway.abort('req_same'), true);
    const secondEvents = await secondPromise;
    assert.equal(secondEvents[secondEvents.length - 1].type, 'cancelled');
  });

  test('SettingsStore and getAuthStatus detect Gemini keys from Pi auth.json and env vars without leaking secrets', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless-gemini-auth-'));
    try {
      const piDir = path.join(directory, 'pi-agent');
      fs.mkdirSync(piDir, { recursive: true });

      const fromGoogleEnv = getAuthStatus('gemini', {
        env: { GOOGLE_API_KEY: 'AIzaSyGoogleEnvKey4321' },
        piAuthPath: piDir
      });
      assert.deepEqual(fromGoogleEnv, {
        configured: true,
        source: 'env',
        maskedSuffix: '...4321',
        stored: false
      });

      const fromGeminiEnv = getAuthStatus('gemini', {
        env: { GEMINI_API_KEY: 'AIzaSyGeminiEnvKey8765', GOOGLE_API_KEY: 'AIzaSyGoogleEnvKey4321' },
        piAuthPath: piDir
      });
      assert.deepEqual(fromGeminiEnv, {
        configured: true,
        source: 'env',
        maskedSuffix: '...8765',
        stored: false
      });

      fs.writeFileSync(path.join(piDir, 'auth.json'), JSON.stringify({
        google: { type: 'api_key', key: 'AIzaSyStoredPiAuth9999' }
      }));
      const store = new SettingsStore({
        userDataPath: directory,
        env: { GOOGLE_API_KEY: 'AIzaSyGoogleEnvKey4321' },
        piAuthPath: piDir
      });
      const auth = store.getProviderAuth('gemini');
      assert.deepEqual(auth, {
        configured: true,
        source: 'pi-auth',
        maskedSuffix: '...9999',
        stored: true
      });
      assert.doesNotMatch(JSON.stringify(auth), /AIzaSyStoredPiAuth9999/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('PiGateway saves and clears Gemini API keys in Pi auth.json and rejects invalid providers or keys', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless-gemini-key-'));
    const agentDir = path.join(root, 'agent');
    try {
      const gateway = new PiGateway({
        agentDir,
        catalogDir: path.join(root, 'cache'),
        allowModelNetwork: false,
        env: {}
      });
      await assert.rejects(
        gateway.saveProviderApiKey('openai-codex', 'test-key-1234'),
        (error) => error.code === 'PROVIDER_AUTH_UNSUPPORTED'
      );
      await assert.rejects(
        gateway.saveProviderApiKey('gemini', '   '),
        (error) => error.code === 'INVALID_API_KEY'
      );
      await assert.rejects(
        gateway.saveProviderApiKey('gemini', 'key with spaces'),
        (error) => error.code === 'INVALID_API_KEY'
      );

      const saved = await gateway.saveProviderApiKey('gemini', 'AIzaSySavedKey5678');
      assert.deepEqual(saved, {
        provider: 'gemini',
        configured: true,
        source: 'pi-auth',
        maskedSuffix: '...5678',
        stored: true
      });
      assert.doesNotMatch(JSON.stringify(saved), /AIzaSySavedKey5678/);

      const storedAuth = JSON.parse(fs.readFileSync(path.join(agentDir, 'auth.json'), 'utf8'));
      assert.deepEqual(storedAuth.google, { type: 'api_key', key: 'AIzaSySavedKey5678' });

      const cleared = await gateway.clearProviderApiKey('gemini');
      assert.deepEqual(cleared, { provider: 'gemini', cleared: true });
      const afterClear = JSON.parse(fs.readFileSync(path.join(agentDir, 'auth.json'), 'utf8'));
      assert.equal(afterClear.google, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('PiGateway uses GOOGLE_API_KEY fallback and discovers live Gemini generateContent models via header auth', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless-gemini-live-'));
    const agentDir = path.join(root, 'agent');
    const previousGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const seenRequests = [];
    const server = http.createServer((request, response) => {
      seenRequests.push({
        url: request.url,
        apiKeyHeader: request.headers['x-goog-api-key']
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        models: [
          {
            name: 'models/gemini-2.5-pro',
            displayName: 'Gemini 2.5 Pro',
            inputTokenLimit: 1048576,
            outputTokenLimit: 65536,
            supportedGenerationMethods: ['generateContent', 'countTokens']
          },
          {
            name: 'models/gemini-2.5-flash-live-test',
            displayName: 'Gemini 2.5 Flash Live',
            supportedGenerationMethods: ['generateContent']
          },
          {
            name: 'models/gemini-4.0-flash-exp',
            displayName: 'Gemini 4.0 Flash Experimental',
            inputTokenLimit: 2097152,
            outputTokenLimit: 65536,
            supportedGenerationMethods: ['generateContent']
          },
          {
            name: 'models/text-embedding-004',
            displayName: 'Text Embedding 004',
            supportedGenerationMethods: ['embedContent']
          },
          {
            name: 'models/imagen-3.0-generate-002',
            displayName: 'Imagen 3',
            supportedGenerationMethods: ['generateContent']
          },
          {
            name: 'models/deep-research-preview-04-2026',
            displayName: 'Deep Research',
            supportedGenerationMethods: ['generateContent']
          },
          {
            name: 'models/gemini-robotics-er-1.6-preview',
            displayName: 'Gemini Robotics',
            supportedGenerationMethods: ['generateContent']
          }
        ]
      }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;
      const gateway = new PiGateway({
        agentDir,
        catalogDir: path.join(root, 'cache'),
        catalogBaseUrl: `http://127.0.0.1:${server.address().port}`,
        geminiApiBaseUrl: baseUrl,
        env: { GOOGLE_API_KEY: 'AIzaSyFallbackGoogleKey1111' },
        modelRefreshTimeoutMs: 5000
      });
      const catalog = await gateway.listModels('gemini');
      assert.equal(catalog.available, true);
      assert.deepEqual(catalog.models.map((model) => model.id), ['gemini-2.5-pro', 'gemini-4.0-flash-exp']);
      assert.equal(catalog.resolvedDefaultModel, 'gemini-2.5-pro');

      const geminiApiCalls = seenRequests.filter((entry) => entry.url.startsWith('/v1beta/models'));
      assert.equal(geminiApiCalls.length, 1);
      assert.equal(geminiApiCalls[0].apiKeyHeader, 'AIzaSyFallbackGoogleKey1111');
      assert.doesNotMatch(geminiApiCalls[0].url, /AIzaSyFallbackGoogleKey1111/);

      const runtime = await gateway.getRuntime(await gateway.loadSdk());
      const discovered = gateway.resolveModel(runtime, 'gemini', 'gemini-4.0-flash-exp');
      assert.equal(discovered.id, 'gemini-4.0-flash-exp');
      assert.equal(discovered.api, 'google-generative-ai');
      assert.equal(discovered.contextWindow, 2097152);
    } finally {
      if (previousGeminiKey !== undefined) process.env.GEMINI_API_KEY = previousGeminiKey;
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('PiGateway discovers live OpenAI API chat models via Bearer auth and filters non-chat entries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless-openai-live-'));
    const agentDir = path.join(root, 'agent');
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const seenRequests = [];
    const server = http.createServer((request, response) => {
      seenRequests.push({
        url: request.url,
        authorization: request.headers.authorization
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gpt-4.1', object: 'model', created: 1744000000, owned_by: 'system' },
          { id: 'gpt-5.4', object: 'model', created: 1770000000, owned_by: 'system' },
          { id: 'gpt-5.7-preview', object: 'model', created: 1780000000, owned_by: 'system' },
          { id: 'o4-mini', object: 'model', created: 1745000000, owned_by: 'system' },
          { id: 'gpt-4o-realtime-preview', object: 'model', created: 1740000000, owned_by: 'system' },
          { id: 'gpt-4o-transcribe', object: 'model', created: 1742000000, owned_by: 'system' },
          { id: 'gpt-4o-mini-tts', object: 'model', created: 1742000000, owned_by: 'system' },
          { id: 'gpt-image-1', object: 'model', created: 1743000000, owned_by: 'system' },
          { id: 'gpt-3.5-turbo-instruct', object: 'model', created: 1692901427, owned_by: 'system' },
          { id: 'gpt-4o-search-preview', object: 'model', created: 1741000000, owned_by: 'system' },
          { id: 'o3-deep-research', object: 'model', created: 1746000000, owned_by: 'system' },
          { id: 'whisper-1', object: 'model', created: 1677532384, owned_by: 'openai-internal' },
          { id: 'tts-1-hd', object: 'model', created: 1699046015, owned_by: 'system' },
          { id: 'dall-e-3', object: 'model', created: 1698785189, owned_by: 'system' },
          { id: 'text-embedding-3-large', object: 'model', created: 1705953180, owned_by: 'system' },
          { id: 'omni-moderation-latest', object: 'model', created: 1731689265, owned_by: 'system' },
          { id: 'babbage-002', object: 'model', created: 1692634615, owned_by: 'system' },
          { id: 'sora-2', object: 'model', created: 1760000000, owned_by: 'system' }
        ]
      }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
      const gateway = new PiGateway({
        agentDir,
        catalogDir: path.join(root, 'cache'),
        catalogBaseUrl: `http://127.0.0.1:${server.address().port}`,
        openaiApiBaseUrl: baseUrl,
        env: { OPENAI_API_KEY: 'sk-test-openai-live-1234' },
        modelRefreshTimeoutMs: 5000
      });
      const catalog = await gateway.listModels('openai');
      assert.equal(catalog.available, true);
      assert.deepEqual(catalog.models.map((model) => model.id), ['gpt-5.7-preview', 'gpt-5.4', 'o4-mini', 'gpt-4.1']);
      assert.equal(catalog.resolvedDefaultModel, 'gpt-5.4');

      const openAiApiCalls = seenRequests.filter((entry) => entry.url === '/v1/models');
      assert.equal(openAiApiCalls.length, 1);
      assert.equal(openAiApiCalls[0].authorization, 'Bearer sk-test-openai-live-1234');
      assert.doesNotMatch(openAiApiCalls[0].url, /sk-test-openai-live-1234/);

      const runtime = await gateway.getRuntime(await gateway.loadSdk());
      const discovered = gateway.resolveModel(runtime, 'openai', 'gpt-5.7-preview');
      assert.equal(discovered.id, 'gpt-5.7-preview');
      assert.equal(discovered.api, 'openai-responses');
      assert.equal(discovered.reasoning, true);
      assert.equal(discovered.baseUrl, baseUrl);

      const bundled = gateway.resolveModel(runtime, 'openai', 'gpt-5.4');
      assert.equal(bundled.name, 'GPT-5.4');
      assert.equal(bundled.contextWindow, 272000);
    } finally {
      if (previousOpenAiKey !== undefined) process.env.OPENAI_API_KEY = previousOpenAiKey;
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('IPC provider auth handlers validate inputs and return masked status only', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler(channel) { handlers.delete(channel); }
    };
    let storedKey = null;
    const unregister = registerIpcHandlers({
      ipcMain,
      app: { quit() {} },
      gateway: {
        executeRequest: async () => [],
        abortActivePiRun: async () => false,
        saveProviderApiKey: async (_provider, key) => { storedKey = key; return { configured: true }; },
        clearProviderApiKey: async () => { storedKey = null; return { cleared: true }; }
      },
      captureService: {},
      settingsStore: {
        getPublicSettings: () => ({ provider: 'gemini', model: 'default', skill: 'general', language: 'auto' }),
        getProviderAuth: (provider) => provider === 'gemini' && storedKey
          ? { configured: true, source: 'pi-auth', maskedSuffix: `...${storedKey.slice(-4)}`, stored: true }
          : { configured: false, source: 'none', maskedSuffix: null, stored: false }
      },
      sessionStore: { appendEvent() {}, getHistory: () => [], clearSession: () => true },
      promptCatalog: { getSkillPrompt: () => 'system' }
    });
    try {
      const before = await handlers.get(IPC_CHANNELS.getProviderAuth)(null, { provider: 'gemini' });
      assert.deepEqual(before, {
        provider: 'gemini',
        auth: { configured: false, source: 'none', maskedSuffix: null, stored: false }
      });

      await assert.rejects(
        handlers.get(IPC_CHANNELS.getProviderAuth)(null, { provider: 'unknown' }),
        (error) => error.code === 'PROVIDER_UNSUPPORTED'
      );
      await assert.rejects(
        handlers.get(IPC_CHANNELS.saveProviderApiKey)(null, { provider: 'openai-codex', apiKey: 'secret-1234' }),
        (error) => error.code === 'PROVIDER_AUTH_UNSUPPORTED'
      );
      await assert.rejects(
        handlers.get(IPC_CHANNELS.saveProviderApiKey)(null, { provider: 'gemini', apiKey: '   ' }),
        (error) => error.code === 'INVALID_API_KEY'
      );

      const saved = await handlers.get(IPC_CHANNELS.saveProviderApiKey)(null, {
        provider: 'gemini',
        apiKey: 'AIzaSyIpcTestKey2468'
      });
      assert.deepEqual(saved, {
        provider: 'gemini',
        auth: { configured: true, source: 'pi-auth', maskedSuffix: '...2468', stored: true }
      });
      assert.doesNotMatch(JSON.stringify(saved), /AIzaSyIpcTestKey2468/);

      const cleared = await handlers.get(IPC_CHANNELS.clearProviderApiKey)(null, { provider: 'gemini' });
      assert.deepEqual(cleared, {
        provider: 'gemini',
        auth: { configured: false, source: 'none', maskedSuffix: null, stored: false }
      });
    } finally {
      unregister();
    }
  });
});
