'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const { KnowledgeStore, MAX_DOC_BYTES } = require('../src/services/knowledge-store');
const { SettingsStore } = require('../src/services/settings-store');
const { SessionStore } = require('../src/services/session-store');
const { IPC_CHANNELS, registerIpcHandlers } = require('../src/main/ipc');
const { createBridge } = require('../src/main/preload');

class FakeElement {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.listeners = new Map();
    this.dataset = {};
    this.attributes = new Map();
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    this.value = '';
    this.checked = false;
    this.textContent = '';
    this.innerHTML = '';
    this.className = '';
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  focus() {}
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
}

const SHELL_ELEMENT_IDS = [
  'timeline', 'state-label', 'stop-generation', 'composer', 'prompt-input',
  'open-composer', 'capture-display', 'capture-area', 'composer-area',
  'settings-drawer', 'settings-toggle', 'settings-close', 'settings-cancel', 'settings-exit', 'clear-session',
  'clickthrough-toggle', 'pin-toggle', 'settings-form', 'provider-select',
  'model-select', 'model-note', 'skill-select', 'language-input', 'skill-label', 'language-label',
  'presentation-mode', 'voice-confirmation', 'auth-status', 'protection-status',
  'settings-kb-manage', 'settings-kb-summary', 'settings-kb-general',
  'api-key-controls', 'provider-api-key-label', 'provider-api-key', 'save-api-key', 'clear-api-key', 'api-key-note',
  'meeting-toggle', 'meeting-panel', 'meeting-status', 'meeting-hide', 'meeting-source',
  'meeting-disclosure', 'meeting-transcription-provider', 'meeting-model-install', 'meeting-model-note',
  'meeting-model-download', 'meeting-model-progress', 'meeting-model-status',
  'meeting-start', 'meeting-stop', 'meeting-duration', 'meeting-config-note', 'meeting-error',
  'meeting-transcript', 'meeting-summary', 'meeting-summary-content', 'meeting-export',
  'meeting-kb-toggle', 'kb-drawer', 'kb-close', 'kb-enabled', 'kb-profile-select',
  'kb-new-profile', 'kb-delete-profile', 'kb-profile-form', 'kb-profile-name', 'kb-profile-role',
  'kb-profile-context', 'kb-profile-style', 'kb-save-profile', 'kb-docs-section',
  'kb-import-file', 'kb-doc-list', 'kb-note-form', 'kb-note-title', 'kb-note-content',
  'kb-add-note', 'kb-status', 'kb-error'
];

async function flushIo(ms = 25) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), 'Timed out waiting for expected UI state');
}

function mountBlackboxApp({ userDataPath, dialogResultProvider }) {
  const knowledgeStore = new KnowledgeStore({ userDataPath });
  const handlers = new Map();
  const overlayWebContents = { isDestroyed: () => false, send() {} };
  const overlayController = { getWindow: () => ({ webContents: overlayWebContents }) };
  const dialog = {
    async showOpenDialog(_owner, options) {
      return dialogResultProvider ? dialogResultProvider(options) : { canceled: true, filePaths: [] };
    }
  };

  const unregister = registerIpcHandlers({
    ipcMain: {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler(channel) { handlers.delete(channel); }
    },
    app: { quit() {} },
    gateway: {
      listModels: async (provider) => ({ provider, available: true, defaultModel: 'default', resolvedDefaultModel: 'default', models: [] })
    },
    captureService: {},
    settingsStore: {
      getPublicSettings: () => ({
        provider: 'gemini',
        meetingTranscriptionProvider: 'gemini',
        model: 'default',
        skill: 'general',
        language: 'auto',
        presentationMode: false,
        voiceConfirmation: true,
        auth: { configured: true, source: 'pi-auth', maskedSuffix: '...1234', stored: true }
      }),
      saveSettings: (patch) => patch
    },
    sessionStore: { getHistory: () => [], clearSession: () => true },
    promptCatalog: { getSkillPrompt: () => 'system' },
    capabilitiesProvider: () => ({ contentProtection: { supported: true } }),
    overlayController,
    meetingService: {
      onEvent: () => () => {},
      getStatus: async () => ({ transcriptionConfigured: true })
    },
    knowledgeStore,
    dialog,
    ownerWindow: () => overlayController.getWindow()
  });

  const bridge = createBridge({
    invoke: (channel, payload) => {
      const handler = handlers.get(channel);
      if (!handler) return Promise.reject(new Error(`No IPC handler for ${channel}`));
      return Promise.resolve().then(() => handler({ sender: overlayWebContents }, payload));
    },
    on() {},
    off() {}
  });

  const elements = new Map(SHELL_ELEMENT_IDS.map((id) => [id, new FakeElement()]));
  elements.get('kb-drawer').hidden = true;
  elements.get('kb-error').hidden = true;
  elements.get('kb-docs-section').hidden = true;

  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag)
  };

  const shellSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
  vm.runInNewContext(shellSource, {
    window: { clueless: bridge },
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    console,
    setTimeout,
    clearTimeout
  }, { filename: 'renderer/shell.js' });

  return {
    elements,
    handlers,
    knowledgeStore,
    overlayWebContents,
    unmount: () => unregister()
  };
}

test('Blackbox E2E: user creates profile, imports .md file, adds note, survives cold restart, and cleans up with zero orphans', async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'clueless-kb-e2e-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const userDataPath = path.join(temp, 'userData');
  const rfcPath = path.join(temp, 'redis-migration-rfc.md');
  await fsp.writeFile(
    rfcPath,
    '# Redis Migration RFC\nStaging soak test finishes Thursday 14:00 UTC.\nTarget API p99 latency must remain below 50ms.\n',
    'utf8'
  );

  // Session 1: full UI workflow
  let dialogOptionsSeen = null;
  const app1 = mountBlackboxApp({
    userDataPath,
    dialogResultProvider: (options) => {
      dialogOptionsSeen = options;
      return { canceled: false, filePaths: [rfcPath] };
    }
  });
  await flushIo();

  assert.equal(app1.elements.get('meeting-kb-toggle').textContent, 'KB: Off');
  app1.elements.get('meeting-kb-toggle').listeners.get('click')();
  await flushIo();
  assert.equal(app1.elements.get('kb-drawer').hidden, false);

  // Create profile via form
  app1.elements.get('kb-profile-name').value = 'Work — Backend Lead';
  app1.elements.get('kb-profile-role').value = 'Staff Backend Engineer';
  app1.elements.get('kb-profile-context').value = 'Leading Redis cache migration before Friday code freeze.';
  app1.elements.get('kb-profile-style').value = 'Concise English bullets';
  app1.elements.get('kb-profile-form').listeners.get('submit')({ preventDefault() {} });
  await waitFor(() => app1.elements.get('meeting-kb-toggle').textContent === 'KB: Work — Backend Lead');

  assert.equal(app1.elements.get('meeting-kb-toggle').textContent, 'KB: Work — Backend Lead');
  assert.equal(app1.elements.get('meeting-kb-toggle').dataset.active, 'true');
  assert.equal(app1.elements.get('kb-docs-section').hidden, false);

  // Import .md file via native dialog
  app1.elements.get('kb-import-file').listeners.get('click')();
  await waitFor(() => app1.elements.get('meeting-kb-toggle').textContent === 'KB: Work — Backend Lead · 1 doc');
  assert.deepEqual(dialogOptionsSeen.filters[0].extensions, ['md', 'txt', 'json']);
  assert.equal(app1.elements.get('meeting-kb-toggle').textContent, 'KB: Work — Backend Lead · 1 doc');

  // Add pasted quick note via form
  app1.elements.get('kb-note-title').value = 'Rollback Plan';
  app1.elements.get('kb-note-content').value = 'Keep write-through cache fallback behind a feature flag for <1 min rollback.';
  app1.elements.get('kb-note-form').listeners.get('submit')({ preventDefault() {} });
  await waitFor(() => app1.elements.get('meeting-kb-toggle').textContent === 'KB: Work — Backend Lead · 2 docs');

  assert.equal(app1.elements.get('meeting-kb-toggle').textContent, 'KB: Work — Backend Lead · 2 docs');
  assert.equal(app1.elements.get('kb-doc-list').children.length, 2);
  app1.unmount();

  // Session 2: cold restart pointing at the same userDataPath
  const app2 = mountBlackboxApp({ userDataPath });
  await waitFor(() => app2.elements.get('meeting-kb-toggle').textContent === 'KB: Work — Backend Lead · 2 docs');
  assert.equal(app2.elements.get('meeting-kb-toggle').textContent, 'KB: Work — Backend Lead · 2 docs');
  assert.equal(app2.elements.get('meeting-kb-toggle').dataset.active, 'true');

  // Verify small KB returns full-inject context
  const smallCtx = await app2.knowledgeStore.buildContextForQuery('Can we ship Redis before Friday?');
  assert.equal(smallCtx.mode, 'full');
  assert.match(smallCtx.promptContext, /Work — Backend Lead/);
  assert.match(smallCtx.promptContext, /Thursday 14:00 UTC/);
  assert.match(smallCtx.promptContext, /write-through cache fallback/);

  // Remove first doc via UI button, then delete profile via UI button
  app2.elements.get('meeting-kb-toggle').listeners.get('click')();
  await waitFor(() => app2.elements.get('kb-doc-list').children.length === 2);
  const firstDocRemoveBtn = app2.elements.get('kb-doc-list').children[0].children[2];
  firstDocRemoveBtn.listeners.get('click')();
  await waitFor(() => app2.elements.get('meeting-kb-toggle').textContent === 'KB: Work — Backend Lead · 1 doc');
  assert.equal(app2.elements.get('meeting-kb-toggle').textContent, 'KB: Work — Backend Lead · 1 doc');

  app2.elements.get('kb-delete-profile').listeners.get('click')();
  await waitFor(() => app2.elements.get('meeting-kb-toggle').textContent === 'KB: Off');
  assert.equal(app2.elements.get('meeting-kb-toggle').textContent, 'KB: Off');
  assert.equal(app2.elements.get('meeting-kb-toggle').dataset.active, 'false');

  // Zero orphan files left on disk
  const docsOnDisk = await fsp.readdir(path.join(userDataPath, 'knowledge', 'docs'));
  assert.deepEqual(docsOnDisk, []);
  app2.unmount();
});

test('Blackbox E2E: large KB (>10 KiB) switches to BM25 retrieval and ranks matching chunk first within budget', async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'clueless-kb-bm25-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const userDataPath = path.join(temp, 'userData');
  const app = mountBlackboxApp({ userDataPath });
  await flushIo();

  app.elements.get('meeting-kb-toggle').listeners.get('click')();
  await flushIo();
  app.elements.get('kb-profile-name').value = 'Architecture';
  app.elements.get('kb-profile-form').listeners.get('submit')({ preventDefault() {} });
  await waitFor(() => app.elements.get('meeting-kb-toggle').textContent === 'KB: Architecture');

  // Add >12 KiB of unrelated notes + 1 targeted note
  const filler = 'Quarterly marketing newsletter schedule and general office announcements. '.repeat(90);
  const countDocItems = () => app.elements.get('kb-doc-list').children.filter((c) => c.className === 'kb-doc-item').length;
  for (let i = 0; i < 2; i += 1) {
    app.elements.get('kb-note-title').value = `General Notes ${i + 1}`;
    app.elements.get('kb-note-content').value = filler;
    app.elements.get('kb-note-form').listeners.get('submit')({ preventDefault() {} });
    await waitFor(() => countDocItems() === i + 1);
  }
  app.elements.get('kb-note-title').value = 'Kubernetes Ingress Postmortem';
  app.elements.get('kb-note-content').value = 'Envoy ingress circuit breaker threshold is set to 500 concurrent requests with exponential backoff.';
  app.elements.get('kb-note-form').listeners.get('submit')({ preventDefault() {} });
  await waitFor(() => countDocItems() === 3);

  const result = await app.knowledgeStore.buildContextForQuery('What is the Envoy ingress circuit breaker threshold?', {
    maxContextBytes: 2048,
    topK: 2
  });
  assert.equal(result.mode, 'retrieved');
  assert.equal(result.chunks[0].title, 'Kubernetes Ingress Postmortem');
  assert.ok(Buffer.byteLength(result.promptContext, 'utf8') <= 2048);
  assert.match(result.promptContext, /500 concurrent requests/);

  // Toggle KB disabled via UI checkbox
  app.elements.get('kb-enabled').checked = false;
  app.elements.get('kb-enabled').listeners.get('change')();
  await waitFor(() => app.elements.get('meeting-kb-toggle').textContent === 'KB: Off');
  assert.equal(app.elements.get('meeting-kb-toggle').textContent, 'KB: Off');
  const disabledResult = await app.knowledgeStore.buildContextForQuery('Envoy');
  assert.equal(disabledResult.mode, 'disabled');
  assert.equal(disabledResult.promptContext, '');
  app.unmount();
});

test('Blackbox E2E security: rejects non-overlay senders, arbitrary filePath injection, bad extensions, and oversized files', async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'clueless-kb-sec-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const userDataPath = path.join(temp, 'userData');
  const badExtFile = path.join(temp, 'malware.exe');
  const hugeFile = path.join(temp, 'huge.txt');
  await fsp.writeFile(badExtFile, 'binary', 'utf8');
  await fsp.writeFile(hugeFile, 'x'.repeat(MAX_DOC_BYTES + 1024), 'utf8');

  let nextImportFile = badExtFile;
  const app = mountBlackboxApp({
    userDataPath,
    dialogResultProvider: () => ({ canceled: false, filePaths: [nextImportFile] })
  });
  await flushIo();

  const intruder = { sender: { isDestroyed: () => false, send() {} } };
  const overlay = { sender: app.overlayWebContents };

  // Non-overlay sender rejected on every KB channel
  await assert.rejects(app.handlers.get(IPC_CHANNELS.kbGet)(intruder), /overlay renderer/);
  await assert.rejects(app.handlers.get(IPC_CHANNELS.kbSaveProfile)(intruder, { name: 'Hack' }), /overlay renderer/);
  await assert.rejects(app.handlers.get(IPC_CHANNELS.kbImportFile)(intruder, { profileId: 'profile_1' }), /overlay renderer/);

  // Create valid profile as overlay
  const { profileId } = await app.handlers.get(IPC_CHANNELS.kbSaveProfile)(overlay, { name: 'Safe Profile' });

  // Renderer cannot pass arbitrary filePath to kbImportFile
  await assert.rejects(
    app.handlers.get(IPC_CHANNELS.kbImportFile)(overlay, { profileId, filePath: 'C:\\Windows\\win.ini' }),
    /invalid fields/
  );

  // Unsupported extension fails cleanly
  await assert.rejects(
    app.handlers.get(IPC_CHANNELS.kbImportFile)(overlay, { profileId }),
    (error) => error.code === 'KB_UNSUPPORTED_FILE'
  );

  // Oversized file fails cleanly
  nextImportFile = hugeFile;
  await assert.rejects(
    app.handlers.get(IPC_CHANNELS.kbImportFile)(overlay, { profileId }),
    (error) => error.code === 'KB_DOC_TOO_LARGE'
  );

  // Index remains valid and uncorrupted
  const reloaded = new KnowledgeStore({ userDataPath });
  assert.equal(reloaded.getState().profiles.length, 1);
  assert.equal(reloaded.getState().documents.length, 0);
  app.unmount();
});

test('General Knowledge Base: Settings controls KB, injects into general prompts and captures, and respects knowledgeBaseGeneral toggle', async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'clueless-kb-general-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const userDataPath = path.join(temp, 'userData');

  const settingsStore = new SettingsStore({ userDataPath });
  assert.equal(settingsStore.getPublicSettings().knowledgeBaseGeneral, true);
  assert.throws(() => settingsStore.saveSettings({ knowledgeBaseGeneral: 'yes' }), /must be boolean/);

  const knowledgeStore = new KnowledgeStore({ userDataPath });
  const sessionStore = new SessionStore();
  const capturedRequests = [];
  const handlers = new Map();
  const overlayWebContents = { isDestroyed: () => false, send() {} };
  const overlayController = { getWindow: () => ({ webContents: overlayWebContents }) };

  const unregister = registerIpcHandlers({
    ipcMain: {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler(channel) { handlers.delete(channel); }
    },
    app: { quit() {} },
    gateway: {
      listModels: async (provider) => ({ provider, available: true, defaultModel: 'default', resolvedDefaultModel: 'default', models: [] }),
      executeRequest: async (request, onEvent) => {
        capturedRequests.push(request);
        onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'started' });
        onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'delta', delta: 'ok' });
        onEvent({ requestId: request.requestId, sessionId: request.sessionId, type: 'completed' });
        return [];
      }
    },
    captureService: {
      captureDisplay: async () => ({
        image: {
          mimeType: 'image/png',
          displayId: 'display-1',
          logicalBounds: { x: 0, y: 0, width: 1280, height: 720 },
          pixelSize: { width: 1280, height: 720 },
          data: 'ZmFrZQ=='
        }
      })
    },
    settingsStore,
    sessionStore,
    promptCatalog: { getSkillPrompt: () => 'Base skill prompt.' },
    capabilitiesProvider: () => ({ contentProtection: { supported: true } }),
    overlayController,
    meetingService: {
      onEvent: () => () => {},
      getStatus: async () => ({ transcriptionConfigured: true })
    },
    knowledgeStore
  });
  t.after(() => unregister());

  const bridge = createBridge({
    invoke: (channel, payload) => {
      const handler = handlers.get(channel);
      if (!handler) return Promise.reject(new Error(`No IPC handler for ${channel}`));
      return Promise.resolve().then(() => handler({ sender: overlayWebContents }, payload));
    },
    on() {},
    off() {}
  });

  const elements = new Map(SHELL_ELEMENT_IDS.map((id) => [id, new FakeElement()]));
  elements.get('settings-drawer').hidden = true;
  elements.get('kb-drawer').hidden = true;
  elements.get('kb-error').hidden = true;
  elements.get('kb-docs-section').hidden = true;

  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag)
  };

  const shellSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
  vm.runInNewContext(shellSource, {
    window: { clueless: bridge },
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    console,
    setTimeout,
    clearTimeout
  }, { filename: 'renderer/shell.js' });
  await flushIo();

  // Open Settings without touching Meeting mode, then open KB drawer from Settings
  elements.get('settings-toggle').listeners.get('click')();
  await flushIo();
  assert.equal(elements.get('settings-drawer').hidden, false);
  assert.equal(elements.get('settings-kb-general').checked, true);
  assert.equal(elements.get('settings-kb-summary').textContent, 'Enabled · No active profile');

  elements.get('settings-kb-manage').listeners.get('click')();
  await flushIo();
  assert.equal(elements.get('kb-drawer').hidden, false);

  elements.get('kb-profile-name').value = 'General Coding';
  elements.get('kb-profile-role').value = 'Staff Engineer';
  elements.get('kb-profile-context').value = 'Uses TypeScript monorepo with strict null checks.';
  elements.get('kb-profile-style').value = 'Concise answers with code snippets';
  elements.get('kb-profile-form').listeners.get('submit')({ preventDefault() {} });
  await waitFor(() => elements.get('settings-kb-summary').textContent === 'Active: General Coding');

  elements.get('kb-note-title').value = 'API Conventions';
  elements.get('kb-note-content').value = 'All REST endpoints use /api/v2 prefix and snake_case JSON fields.';
  elements.get('kb-note-form').listeners.get('submit')({ preventDefault() {} });
  await waitFor(() => elements.get('settings-kb-summary').textContent === 'Active: General Coding · 1 doc');

  // General prompt injects KB into systemPrompt without polluting session history
  const overlay = { sender: overlayWebContents };
  await handlers.get(IPC_CHANNELS.prompt)(overlay, {
    requestId: 'req_general_1',
    sessionId: 'sess_general',
    source: 'text',
    text: 'How should I name my new endpoint?'
  });
  assert.equal(capturedRequests.length, 1);
  assert.match(capturedRequests[0].systemPrompt, /Base skill prompt\./);
  assert.match(capturedRequests[0].systemPrompt, /General Coding/);
  assert.match(capturedRequests[0].systemPrompt, /\/api\/v2 prefix/);
  assert.doesNotMatch(capturedRequests[0].contextText || '', /User Knowledge Base/);
  const historyText = JSON.stringify(sessionStore.getHistory('sess_general'));
  assert.doesNotMatch(historyText, /\/api\/v2 prefix/);

  // Display capture also injects KB into systemPrompt
  await handlers.get(IPC_CHANNELS.captureDisplay)(overlay, {
    requestId: 'req_capture_1',
    sessionId: 'sess_capture'
  });
  assert.equal(capturedRequests.length, 2);
  assert.match(capturedRequests[1].systemPrompt, /General Coding/);
  assert.match(capturedRequests[1].systemPrompt, /\/api\/v2 prefix/);

  // Turning off "Use in general prompts & captures" in Settings disables general KB injection
  elements.get('settings-kb-general').checked = false;
  elements.get('settings-form').listeners.get('submit')({ preventDefault() {} });
  await waitFor(() => settingsStore.getPublicSettings().knowledgeBaseGeneral === false);

  await handlers.get(IPC_CHANNELS.prompt)(overlay, {
    requestId: 'req_general_2',
    sessionId: 'sess_general_off',
    source: 'text',
    text: 'Another question'
  });
  assert.equal(capturedRequests.length, 3);
  assert.equal(capturedRequests[2].systemPrompt, 'Base skill prompt.');

  // KnowledgeStore itself remains enabled for Meeting mode
  const meetingCtx = await knowledgeStore.buildContextForQuery('API conventions');
  assert.equal(meetingCtx.enabled, true);
  assert.match(meetingCtx.promptContext, /\/api\/v2 prefix/);

  // Long profile context (>4000 chars) is accepted and preserved in promptContext
  const longContext = `${'Detailed project architecture guidelines and domain terminology. '.repeat(120)}UNIQUE_END_MARKER`;
  assert.ok(longContext.length > 4000);
  const longSaved = await knowledgeStore.saveProfile({ name: 'Long Context Profile', context: longContext });
  await knowledgeStore.setActiveProfile(longSaved.profileId);
  const longCtx = await knowledgeStore.buildContextForQuery('architecture');
  assert.match(longCtx.promptContext, /UNIQUE_END_MARKER/);
});
