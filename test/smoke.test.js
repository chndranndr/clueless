const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
const { formatLog } = require('../src/shared/logger');
const { SettingsStore } = require('../src/services/settings-store');
const { SessionStore } = require('../src/services/session-store');
const { PromptCatalog } = require('../src/services/prompt-catalog');
const { logicalSelectionToPixels, CaptureService } = require('../src/services/capture-service');
const { bindSelectionSurface } = require('../renderer/capture-surface');
const { IPC_CHANNELS, registerIpcHandlers } = require('../src/main/ipc');
const { PiGateway, assertSupportedPiRuntime, isSupportedPiRuntime } = require('../src/services/pi-gateway');
const { registerShortcuts, validateShortcutMap } = require('../src/main/shortcuts');

describe('Scaffold Smoke Tests', () => {
  test('health status returns ok with platform metadata', () => {
    const health = getHealthStatus();
    assert.equal(health.status, 'ok');
    assert.equal(health.app, 'clueless');
    assert.equal(typeof health.node, 'string');
    assert.equal(health.initialState, 'hidden');
  });

  test('contracts enforce PRD §8.3 request schema and shapes', () => {
    // Basic valid text request
    assert.ok(validateRequest({
      requestId: 'req_001',
      sessionId: 'session_001',
      source: 'text',
      text: 'explain binary search',
      skill: 'dsa',
      language: 'cpp'
    }));

    // Complete valid capture request with required PRD image shape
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

    // Rejections for missing/invalid request properties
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

    // Rejections for incomplete PRD image shape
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
    // Basic events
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

    // Complete event with required PRD error shape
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

    // Rejections for missing/invalid event properties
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

    // Rejections for incomplete PRD error shape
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
    // 1. Lifecycle: hidden -> ready -> capturing -> generating -> complete
    assert.equal(transitionOverlayState('hidden', 'toggle'), 'ready');
    assert.equal(transitionOverlayState('ready', 'capture'), 'capturing');
    assert.equal(transitionOverlayState('capturing', 'success'), 'generating');
    assert.equal(transitionOverlayState('generating', 'stream'), 'complete');

    // 2. Alternative inputs: text, voice
    assert.equal(transitionOverlayState('ready', 'text'), 'generating');
    assert.equal(transitionOverlayState('ready', 'voice'), 'listening');
    assert.equal(transitionOverlayState('listening', 'final'), 'generating');

    // 3. Cancellations
    assert.equal(transitionOverlayState('capturing', 'cancel'), 'ready');
    assert.equal(transitionOverlayState('listening', 'cancel'), 'ready');
    assert.equal(transitionOverlayState('generating', 'cancel'), 'ready');

    // 4. Errors & retry/dismiss
    assert.equal(transitionOverlayState('capturing', 'failure'), 'error');
    assert.equal(transitionOverlayState('listening', 'failure'), 'error');
    assert.equal(transitionOverlayState('generating', 'failure'), 'error');
    assert.equal(transitionOverlayState('error', 'retry'), 'generating');
    assert.equal(transitionOverlayState('error', 'dismiss'), 'ready');

    // 5. Clear session
    assert.equal(transitionOverlayState('ready', 'clear'), 'ready');

    // 6. Invalid transitions reject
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
      const saved = store.saveSettings({ provider: 'openai', model: 'gpt-test', presentationMode: true });
      assert.equal(saved.auth.maskedSuffix, '...1234');
      assert.equal(saved.presentationMode, true);
      assert.doesNotMatch(JSON.stringify(saved), /synthetic-test-key-1234/);
      assert.throws(() => store.saveSettings({ unknown: true }), /Unknown setting/);

      const persisted = JSON.parse(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8'));
      assert.equal(Object.prototype.hasOwnProperty.call(persisted, 'auth'), false);
      assert.equal(new SettingsStore(options).getPublicSettings().model, 'gpt-test');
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
    assert.match(catalog.getSkillPrompt('dsa', 'python'), /Language constraint: use python/);
    assert.throws(() => catalog.getSkillPrompt('dsa', 'not a language'), /Invalid programming language/);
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
  test('IPC area cancellation returns without session events or renderer-selected display', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler() {}
    };
    const sessionEvents = [];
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
    unregister();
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

  test('renderer submit adds the trimmed prompt to the timeline before sending', () => {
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
      addEventListener(type, listener) { this.listeners.set(type, listener); }
      append(...nodes) { this.children.push(...nodes); }
      replaceChildren(...nodes) { this.children = [...nodes]; }
      querySelectorAll() { return []; }
    }

    const ids = [
      'timeline', 'state-label', 'stop-generation', 'composer', 'prompt-input',
      'open-composer', 'capture-display', 'capture-area', 'composer-area',
      'settings-toggle', 'settings-close', 'settings-cancel', 'clear-session',
      'clickthrough-toggle', 'pin-toggle', 'settings-form', 'provider-select',
      'model-input', 'skill-select', 'language-input', 'skill-label', 'language-label',
      'presentation-mode', 'voice-confirmation', 'auth-status', 'protection-status'
    ];
    const elements = new Map(ids.map((id) => [id, new Element()]));
    const document = {
      getElementById: (id) => elements.get(id),
      createElement: () => new Element()
    };
    const api = {
      sendPrompt: () => new Promise(() => {}),
      captureDisplay: async () => ({}),
      captureArea: async () => ({}),
      abort: async () => ({}),
      getSettings: async () => ({
        provider: 'openai-codex',
        model: 'default',
        skill: 'general',
        language: 'auto',
        presentationMode: false,
        voiceConfirmation: true,
        auth: { configured: false }
      }),
      saveSettings: async () => ({}),
      clearSession: async () => ({}),
      getCapabilities: async () => ({ contentProtection: { supported: true } }),
      setClickThrough: async () => ({ enabled: false }),
      onEvent() {},
      onStateChange() {},
      onShortcut() {}
    };
    const shellSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
    vm.runInNewContext(shellSource, {
      window: { clueless: api },
      document,
      navigator: { clipboard: { writeText: async () => {} } },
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
});
