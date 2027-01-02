'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const { KnowledgeStore } = require('../src/services/knowledge-store');
const { MeetingService } = require('../src/services/meeting-service');
const { MeetingStore, formatMeetingMarkdown } = require('../src/services/meeting-store');
const { PiGateway } = require('../src/services/pi-gateway');
const {
  GEMINI_DECISIONS_URL,
  GEMINI_DECISION_MODEL,
  OPENAI_DECISIONS_URL,
  OPENAI_DECISION_MODEL,
  GeminiDecisionsRouter
} = require('../src/services/gemini-decisions-router');
const { SettingsStore } = require('../src/services/settings-store');
const { MeetingCopilotService, parseAssistDraft } = require('../src/services/meeting-copilot-service');

const FINAL_SUMMARY = [
  '## Summary',
  'The team aligned on shipping the Redis cache migration behind a feature flag.',
  '## Key Points',
  '- Staging soak test completes Thursday 14:00 UTC.',
  '## Decisions',
  '- Keep write-through fallback enabled during rollout.',
  '## Action Items',
  '- Prepare feature flag for rollback.'
].join('\n');

test('GeminiDecisionsRouter calls /v1beta/decisions with header auth and falls back cleanly on non-Gemini or HTTP error', async () => {
  const fetchCalls = [];
  const router = new GeminiDecisionsRouter({
    resolveApiKey: async () => 'AIzaDecisionSecretKey',
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        async json() {
          return {
            answers: {
              needs_english_translation: { type: 'noul', noul: 0.96, confidence: 0.98 },
              is_direct_question: { type: 'noul', noul: 0.92, confidence: 0.94 },
              question_category: { type: 'choice', choice: 'technical', confidence: 0.91 },
              has_new_jargon_or_acronym: { type: 'noul', noul: 0.88, confidence: 0.9 },
              topic_shift_or_decision: { type: 'noul', noul: 0.81, confidence: 0.85 }
            }
          };
        }
      };
    }
  });

  const decision = await router.evaluate({
    provider: 'gemini',
    segment: { segmentId: 'seg_1', timestampMs: 4100, text: 'Apakah migrasi Redis TTL bisa selesai sebelum code freeze?' },
    recentSegments: []
  });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, GEMINI_DECISIONS_URL);
  assert.equal(fetchCalls[0].init.headers['x-goog-api-key'], 'AIzaDecisionSecretKey');
  const sentBody = JSON.parse(fetchCalls[0].init.body);
  assert.equal(sentBody.model, GEMINI_DECISION_MODEL);
  assert.ok(sentBody.questions.needs_english_translation);
  assert.ok(sentBody.questions.is_direct_question);
  assert.ok(sentBody.questions.question_category);
  assert.equal(decision.source, 'gemini-decisions');
  assert.equal(decision.needsEnglishTranslation, true);
  assert.equal(decision.isDirectQuestion, true);
  assert.equal(decision.questionCategory, 'technical');
  assert.equal(decision.hasNewJargonOrAcronym, true);
  assert.equal(decision.topicShiftOrDecision, true);

  // Non-Gemini provider uses heuristic without calling Decisions API
  const heuristic = await router.evaluate({
    provider: 'openai',
    segment: { segmentId: 'seg_2', timestampMs: 5000, text: 'Apakah API TTL sudah aman?' }
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(heuristic.source, 'heuristic');
  assert.equal(heuristic.needsEnglishTranslation, true);
  assert.equal(heuristic.isDirectQuestion, true);
  assert.equal(heuristic.hasNewJargonOrAcronym, true);

  // HTTP error falls back to heuristic without throwing
  const failingRouter = new GeminiDecisionsRouter({
    resolveApiKey: async () => 'AIzaDecisionSecretKey',
    fetch: async () => ({ ok: false, status: 503 })
  });
  const fallback = await failingRouter.evaluate({
    provider: 'gemini',
    segment: { segmentId: 'seg_3', timestampMs: 6000, text: 'Can we ship before Friday?' }
  });
  assert.equal(fallback.source, 'heuristic');
  assert.equal(fallback.isDirectQuestion, true);
  assert.equal(fallback.needsEnglishTranslation, false);
});

test('MeetingCopilotService runs all 4 parallel lanes with Knowledge Base without aborting active PiGateway run, and exports glossary + translations', async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'clueless-copilot-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const userDataPath = path.join(temp, 'userData');

  // Populate real KnowledgeStore
  const knowledgeStore = new KnowledgeStore({ userDataPath });
  const { profileId } = await knowledgeStore.saveProfile({
    name: 'Work — Backend Lead',
    role: 'Staff Backend Engineer',
    context: 'Leading Redis cache migration. Soak test ends Thursday 14:00 UTC.',
    responseStyle: 'Concise English bullets'
  });
  await knowledgeStore.addNote({
    profileId,
    title: 'Rollback Strategy',
    content: 'Ship behind a feature flag with write-through fallback for <1 min rollback.'
  });

  // Real PiGateway with fake SDK to verify detached runs do NOT abort activeRun
  let releaseMainRun;
  const mainRunGate = new Promise((resolve) => { releaseMainRun = resolve; });
  t.after(() => releaseMainRun?.());
  let mainRunAborted = false;
  const detachedRequests = [];

  const gateway = new PiGateway({
    timeoutMs: 5000,
    sdk: {
      ModelRuntime: { create: async () => ({}) }
    },
    runtimeFactory: () => ({
      getModels: () => [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input: ['text'] }],
      getModel: (_p, id) => ({ id, name: id, input: ['text'] }),
      getAuth: async () => ({ auth: { apiKey: 'AIzaTestKey' } })
    }),
    sessionFactory: async ({ resourceLoader }) => {
      let listener;
      return {
        subscribe(fn) { listener = fn; return () => { listener = null; }; },
        async abort() { mainRunAborted = true; },
        dispose() {},
        async prompt(promptText) {
          if (promptText.includes('USER_MAIN_OVERLAY_PROMPT')) {
            await mainRunGate;
            listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Main answer' } });
            listener?.({ type: 'message_end', message: { role: 'assistant', content: 'Main answer' } });
            return;
          }
          detachedRequests.push(promptText);
          let reply = FINAL_SUMMARY;
          if (promptText.includes('Translate the following meeting utterance')) {
            reply = 'Can the Redis cache migration finish before Friday code freeze?';
          } else if (promptText.includes('The speaker just asked')) {
            reply = '- Staging soak test finishes Thursday 14:00 UTC.\n- Recommend shipping behind a feature flag for <1 min rollback.';
          } else if (promptText.includes('Update the rolling meeting summary')) {
            reply = '## Key Points\n- Redis migration soak test ends Thu 14:00 UTC\n## Decisions\n- Keep write-through fallback enabled';
          } else if (promptText.includes('Extract any new technical terms')) {
            reply = 'Code Freeze: Cutoff window where only critical bugfixes merge.\nTTL: Time-to-live expiration window for cached keys.';
          }
          listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } });
          listener?.({ type: 'message_end', message: { role: 'assistant', content: reply } });
        }
      };
    }
  });

  // Start an in-flight main overlay request on PiGateway
  const mainRunPromise = gateway.executeRequest({
    requestId: 'req_main_overlay',
    sessionId: 'session_main',
    source: 'text',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    text: 'USER_MAIN_OVERLAY_PROMPT'
  });

  const router = new GeminiDecisionsRouter({
    resolveApiKey: async () => 'AIzaTestKey',
    fetch: async () => ({
      ok: true,
      async json() {
        return {
          answers: {
            needs_english_translation: { type: 'noul', noul: 0.95, confidence: 0.97 },
            is_direct_question: { type: 'noul', noul: 0.94, confidence: 0.94 },
            question_category: { type: 'choice', choice: 'technical', confidence: 0.92 },
            has_new_jargon_or_acronym: { type: 'noul', noul: 0.9, confidence: 0.9 },
            topic_shift_or_decision: { type: 'noul', noul: 0.88, confidence: 0.89 }
          }
        };
      }
    })
  });

  const settings = {
    provider: 'gemini',
    meetingTranscriptionProvider: 'gemini',
    model: 'gemini-2.5-flash',
    meetingLiveTranslation: true,
    meetingLiveAssist: true,
    meetingRollingNotes: true
  };
  const settingsStore = { getPublicSettings: () => settings };
  const copilotService = new MeetingCopilotService({
    gateway,
    settingsStore,
    knowledgeStore,
    router,
    assistCooldownMs: 8000
  });

  let emitTranscriptFromAdapter;
  const meetingStore = new MeetingStore({ userDataPath });
  const meetingService = new MeetingService({
    transcriptionProviders: {
      gemini: {
        isConfigured: async () => true,
        open: async ({ onTranscript }) => {
          emitTranscriptFromAdapter = onTranscript;
          return { append() {}, finish: async () => {}, close() {} };
        }
      }
    },
    meetingStore,
    gateway,
    settingsStore,
    copilotService
  });

  const events = [];
  meetingService.onEvent((event) => events.push(event));

  const { meetingId } = await meetingService.startMeeting({ source: 'system-audio' });
  await meetingService.beginMeetingCapture({ meetingId });

  emitTranscriptFromAdapter({
    segmentId: 'segment_1',
    timestampMs: 4150,
    text: 'Apakah migrasi Redis TTL bisa selesai sebelum code freeze hari Jumat?',
    final: true
  });
  // Duplicate question immediately after should be deduplicated by cooldown
  emitTranscriptFromAdapter({
    segmentId: 'segment_1_dup',
    timestampMs: 4200,
    text: 'Apakah migrasi Redis TTL bisa selesai sebelum code freeze hari Jumat?',
    final: true
  });

  await copilotService.flush(meetingId);

  // Main overlay run was NEVER aborted while all 4 copilot lanes executed!
  assert.equal(mainRunAborted, false);
  assert.ok(gateway.activeRun);

  // Verify all 4 lane events fired
  const translationEvent = events.find((e) => e.type === 'translation' && e.segmentId === 'segment_1');
  assert.ok(translationEvent);
  assert.match(translationEvent.text, /Redis cache migration/);

  const assistCompleted = events.filter((e) => e.type === 'assist-completed');
  assert.equal(assistCompleted.length, 1, 'Duplicate question within cooldown should not trigger twice');
  assert.equal(assistCompleted[0].category, 'technical');
  assert.equal(assistCompleted[0].confidence, 94);
  assert.equal(assistCompleted[0].talkingPoints.length, 2);

  // Verify KB context was injected into the Live Assist prompt
  const assistPrompt = detachedRequests.find((text) => text.includes('The speaker just asked'));
  assert.ok(assistPrompt);
  assert.match(assistPrompt, /Work — Backend Lead/);
  assert.match(assistPrompt, /write-through fallback/);

  const summaryEvent = events.find((e) => e.type === 'rolling-summary');
  assert.ok(summaryEvent);
  assert.match(summaryEvent.keyPoints[0], /soak test/i);

  const glossaryEvent = events.find((e) => e.type === 'rolling-glossary');
  assert.ok(glossaryEvent);
  assert.equal(glossaryEvent.entries.length, 2);

  // Release main run so stopMeeting's final Pi summary can proceed after idle
  releaseMainRun();
  const mainEvents = await mainRunPromise;
  assert.equal(mainEvents.at(-1).type, 'completed');

  const { meeting } = await meetingService.stopMeeting({ meetingId });
  assert.equal(meeting.transcript[0].translationEn, 'Can the Redis cache migration finish before Friday code freeze?');
  assert.equal(meeting.glossary.length, 2);
  assert.ok(meeting.rollingSummary);

  const markdown = formatMeetingMarkdown(meeting);
  assert.match(markdown, /## Glossary/);
  assert.match(markdown, /\*\*Code Freeze\*\*/);
  assert.match(markdown, /\[EN\] Can the Redis cache migration finish before Friday code freeze\?/);
});

test('MeetingCopilotService cancels in-flight lanes cleanly on cancelMeeting', async () => {
  let abortedCount = 0;
  const gateway = {
    runDetachedRequest: async (_req, _cb, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        abortedCount += 1;
        resolve({ status: 'cancelled', text: '' });
      });
    })
  };
  const settingsStore = {
    getPublicSettings: () => ({
      provider: 'openai',
      model: 'default',
      meetingLiveTranslation: true,
      meetingLiveAssist: true,
      meetingRollingNotes: true
    })
  };
  const copilot = new MeetingCopilotService({ gateway, settingsStore });
  const emitted = [];
  copilot.startSession('meeting_cancel_test');
  copilot.onTranscriptSegment(
    'meeting_cancel_test',
    { segmentId: 'seg_1', timestampMs: 1000, text: 'Apakah API TTL sudah selesai?', final: true },
    (event) => emitted.push(event)
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  copilot.cancelSession('meeting_cancel_test');
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.ok(abortedCount >= 1);
  assert.equal(emitted.some((e) => e.type === 'assist-completed' || e.type === 'translation'), false);
});

test('Phase 3 renderer handles copilot toggles, bilingual transcript, live assist copy/dismiss, rolling summary, and glossary', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.html'), 'utf8');
  for (const id of [
    'meeting-toggle-translation',
    'meeting-toggle-assist',
    'meeting-toggle-rolling',
    'meeting-workspace',
    'meeting-assist-card',
    'meeting-assist-badge',
    'meeting-assist-category',
    'meeting-assist-question',
    'meeting-assist-points',
    'meeting-assist-copy',
    'meeting-assist-dismiss',
    'meeting-rolling-summary-card',
    'meeting-rolling-keypoints',
    'meeting-rolling-decisions',
    'meeting-glossary-card',
    'meeting-glossary-count',
    'meeting-glossary-list',
    'meeting-tab-notes',
    'meeting-pipeline-status'
  ]) {
    assert.ok(html.includes(`id="${id}"`), `shell.html must include #${id}`);
  }

  class MockElement {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.checked = false;
      this.hidden = false;
      this.disabled = false;
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.scrollTop = 0;
      this.scrollHeight = 0;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatch(type, event = {}) {
      for (const fn of this.listeners.get(type) || []) fn(event);
    }

    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    focus() {}
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node) node.parentElement = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) {
        if (child) child.parentElement = null;
      }
      this.children = [];
      this.append(...nodes);
    }

    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      for (const child of this.children) {
        if (cls && child.className.split(/\s+/).includes(cls)) return child;
        const found = child.querySelector?.(selector);
        if (found) return found;
      }
      return null;
    }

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
    'meeting-transcript', 'meeting-summary', 'meeting-summary-content', 'meeting-export',
    'meeting-audio-meter', 'meeting-audio-level',
    'meeting-view-tabs', 'meeting-tab-transcript', 'meeting-tab-notes', 'meeting-tab-summary',
    'meeting-body', 'meeting-workspace', 'meeting-transcript-section',
    'meeting-toggle-translation', 'meeting-toggle-assist', 'meeting-toggle-rolling',
    'meeting-assist-card', 'meeting-assist-badge', 'meeting-assist-category', 'meeting-assist-question',
    'meeting-assist-points', 'meeting-assist-stream', 'meeting-assist-copy', 'meeting-assist-dismiss',
    'meeting-rolling-summary-card', 'meeting-rolling-updated', 'meeting-rolling-empty',
    'meeting-rolling-keypoints-group', 'meeting-rolling-keypoints',
    'meeting-rolling-decisions-group', 'meeting-rolling-decisions',
    'meeting-glossary-card', 'meeting-glossary-count', 'meeting-glossary-empty', 'meeting-glossary-list',
    'meeting-pipeline-status', 'meeting-kb-toggle'
  ];
  const elements = new Map(ids.map((id) => [id, new MockElement()]));
  elements.get('meeting-source').value = 'system-audio';

  let meetingEventHandler;
  const savedPatches = [];
  const copiedTexts = [];
  let settings = {
    provider: 'gemini',
    meetingTranscriptionProvider: 'gemini',
    model: 'gemini-2.5-flash',
    reasoningLevel: 'default',
    skill: 'general',
    language: 'auto',
    presentationMode: false,
    voiceConfirmation: true,
    meetingLiveTranslation: false,
    meetingLiveAssist: true,
    meetingRollingNotes: true,
    auth: { configured: true, source: 'pi-auth', maskedSuffix: '...1234', stored: true }
  };

  const api = {
    sendPrompt: async () => ({}),
    captureDisplay: async () => ({}),
    captureArea: async () => ({}),
    abort: async () => ({}),
    quit: async () => ({}),
    getSettings: async () => ({ ...settings }),
    saveSettings: async (patch) => {
      savedPatches.push(patch);
      settings = { ...settings, ...patch };
      return { ...settings };
    },
    getModels: async () => ({ available: true, models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }] }),
    getCapabilities: async () => ({ contentProtection: { supported: true } }),
    getMeetingStatus: async () => ({ transcriptionConfigured: true }),
    startMeeting: async () => ({ meetingId: 'meeting_1766000000000_phase3' }),
    beginMeetingCapture: async () => ({ startedAt: Date.now() }),
    appendMeetingAudio: async () => ({}),
    stopMeeting: async () => ({ meeting: null }),
    cancelMeeting: async () => ({ cancelled: true }),
    exportMeeting: async () => ({ saved: true }),
    downloadSherpaModel: async () => ({ installed: true }),
    onEvent: () => () => {},
    onStateChange: () => () => {},
    onShortcut: () => () => {},
    onMeetingEvent: (fn) => { meetingEventHandler = fn; return () => {}; }
  };

  class FakeAudioContext {
    constructor() { this.sampleRate = 48000; this.state = 'running'; this.destination = {}; }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
  }

  const fakeStream = {
    getVideoTracks: () => [],
    getAudioTracks: () => [{ readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} }],
    getTracks: () => [],
    removeTrack() {}
  };

  const shellSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell.js'), 'utf8');
  const windowObj = { clueless: api, AudioContext: FakeAudioContext };
  vm.runInNewContext(shellSource, {
    window: windowObj,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => new MockElement(tag)
    },
    navigator: {
      clipboard: { writeText: async (text) => { copiedTexts.push(text); } },
      mediaDevices: { getDisplayMedia: async () => fakeStream }
    },
    setTimeout,
    clearTimeout,
    Promise
  }, { filename: 'renderer/shell.js' });

  // Wait for initial loadSettings + loadMeetingStatus
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(elements.get('meeting-pipeline-status').textContent, /Gemini Live \(16kHz\) · Decisions Router · Pi Summary/);
  assert.equal(elements.get('meeting-toggle-translation').getAttribute('aria-pressed'), 'false');
  assert.equal(elements.get('meeting-toggle-assist').getAttribute('aria-pressed'), 'true');
  assert.equal(elements.get('meeting-toggle-rolling').getAttribute('aria-pressed'), 'true');

  // Toggle EN Translate on -> persists meetingLiveTranslation: true
  elements.get('meeting-toggle-translation').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(elements.get('meeting-toggle-translation').getAttribute('aria-pressed'), 'true');
  assert.deepEqual({ ...savedPatches.at(-1) }, { meetingLiveTranslation: true });

  // Start a meeting so meetingId is active
  elements.get('meeting-start').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 25));

  const meetingId = 'meeting_1766000000000_phase3';
  // 1. Transcript + inline EN translation
  meetingEventHandler({
    meetingId,
    type: 'transcript',
    segmentId: 'seg_1',
    timestampMs: 4100,
    text: 'Apakah migrasi Redis bisa selesai sebelum Jumat?',
    final: true
  });
  meetingEventHandler({
    meetingId,
    type: 'translation',
    segmentId: 'seg_1',
    text: 'Can the Redis migration finish before Friday?'
  });
  const transcriptItem = elements.get('meeting-transcript').children[0];
  assert.equal(transcriptItem.dataset.translated, 'true');
  assert.equal(transcriptItem.querySelector('.transcript-translation').hidden, false);
  assert.equal(transcriptItem.querySelector('.transcript-en-text').textContent, 'Can the Redis migration finish before Friday?');

  // 2. Live Assist streaming -> completed -> copy -> dismiss
  meetingEventHandler({
    meetingId,
    type: 'assist-started',
    assistId: 'assist_1',
    question: 'Apakah migrasi Redis bisa selesai sebelum Jumat?',
    category: 'technical',
    confidence: 94
  });
  assert.equal(elements.get('meeting-assist-card').hidden, false);
  assert.equal(elements.get('meeting-assist-category').textContent, 'technical');
  assert.match(elements.get('meeting-assist-badge').textContent, /94%/);

  meetingEventHandler({ meetingId, type: 'assist-delta', assistId: 'assist_1', delta: '- Soak test ends Thu 14:00 UTC.' });
  assert.match(elements.get('meeting-assist-stream').textContent, /Soak test ends Thu 14:00 UTC/);

  meetingEventHandler({
    meetingId,
    type: 'assist-completed',
    assistId: 'assist_1',
    question: 'Apakah migrasi Redis bisa selesai sebelum Jumat?',
    category: 'technical',
    confidence: 94,
    talkingPoints: ['Soak test ends Thu 14:00 UTC.', 'Ship behind a feature flag.']
  });
  assert.equal(elements.get('meeting-assist-points').children.length, 2);
  elements.get('meeting-assist-copy').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(copiedTexts[0], '- Soak test ends Thu 14:00 UTC.\n- Ship behind a feature flag.');

  elements.get('meeting-assist-dismiss').dispatch('click');
  assert.equal(elements.get('meeting-assist-card').hidden, true);

  // 3. Rolling Summary
  meetingEventHandler({
    meetingId,
    type: 'rolling-summary',
    keyPoints: ['Redis soak test finishes Thursday'],
    decisions: ['Keep write-through fallback enabled'],
    updatedAt: Date.now()
  });
  assert.equal(elements.get('meeting-rolling-empty').hidden, true);
  assert.equal(elements.get('meeting-rolling-keypoints').children.length, 1);
  assert.equal(elements.get('meeting-rolling-decisions').children.length, 1);

  // 4. Rolling Glossary
  meetingEventHandler({
    meetingId,
    type: 'rolling-glossary',
    entries: [
      { term: 'TTL', definition: 'Time-to-live cache expiration window', firstSeenMs: 4100 },
      { term: 'Code Freeze', definition: 'Cutoff where only critical fixes merge', firstSeenMs: 4100 }
    ]
  });
  assert.equal(elements.get('meeting-glossary-count').textContent, '2');
  assert.equal(elements.get('meeting-glossary-list').hidden, false);
  assert.equal(elements.get('meeting-glossary-list').children.length, 2);

  // 5. Narrow-width Notes tab switching
  elements.get('meeting-tab-notes').dispatch('click');
  assert.equal(elements.get('meeting-body').dataset.activeView, 'notes');
  assert.equal(elements.get('meeting-tab-notes').getAttribute('aria-selected'), 'true');
});

test('Heuristic question detection covers natural English and Indonesian questions and emits assist-failed on Pi error', async () => {
  const router = new GeminiDecisionsRouter();
  const positives = [
    ['Can you explain how the cache invalidation works', 'technical'],
    ['What\'s the current blocker for staging', 'status'],
    ['Could you walk me through your deployment pipeline', 'technical'],
    ['Tell me about a time you handled an outage', 'behavioral'],
    ['Coba jelasin arsitektur backend nya', 'technical'],
    ['Udah selesai belum testing API-nya', 'status'],
    ['Menurut kamu opsi mana yang lebih aman', 'decision'],
    ['Apa bedanya Redis sama Memcached', 'technical'],
    ['What do you mean by eventual consistency? Thanks.', 'clarification'],
    ['まず 簡単 に 自己 紹介 を お 願い で き ま す か ?', 'behavioral'],
    ['現在の進捗はどうですか？', 'status']
  ];
  for (const [text, expectedCategory] of positives) {
    const decision = await router.evaluate({
      provider: 'openai',
      segment: { segmentId: 'seg_pos', timestampMs: 1000, text }
    });
    assert.equal(decision.isDirectQuestion, true, `Expected question to be detected: "${text}"`);
    assert.equal(decision.questionCategory, expectedCategory, `Unexpected category for: "${text}"`);
  }

  const negatives = [
    'We deployed the release yesterday afternoon.',
    'Saya sudah push perubahan ke branch staging tadi pagi.'
  ];
  for (const text of negatives) {
    const decision = await router.evaluate({
      provider: 'openai',
      segment: { segmentId: 'seg_neg', timestampMs: 2000, text }
    });
    assert.equal(decision.isDirectQuestion, false, `Did not expect question for: "${text}"`);
  }

  // Non-Latin (Japanese) question must NOT be dropped by normalizeKey and includes draft translation when EN Translate is enabled
  const jpEvents = [];
  const jpCopilot = new MeetingCopilotService({
    gateway: {
      async runDetachedRequest(req) {
        if (req.requestId.startsWith('translate_')) {
          return { status: 'completed', text: 'Could you briefly introduce yourself first?' };
        }
        return {
          status: 'completed',
          text: [
            '- バックエンドエンジニアとして分散システムを担当しています。',
            '- 最近はRedisキャッシュ移行をリードしました。',
            '',
            '## English Translation',
            '- I work as a backend engineer focusing on distributed systems.',
            '- Recently I led the Redis cache migration.'
          ].join('\n')
        };
      }
    },
    settingsStore: {
      getPublicSettings: () => ({
        provider: 'gemini',
        model: 'default',
        meetingLiveTranslation: true,
        meetingLiveAssist: true,
        meetingRollingNotes: false
      })
    },
    router
  });
  jpCopilot.startSession('meeting_jp_assist');
  await jpCopilot.onTranscriptSegment(
    'meeting_jp_assist',
    { segmentId: 'seg_jp', timestampMs: 2080, text: 'まず 簡単 に 自己 紹介 を お 願い で き ま す か ?', final: true },
    (event) => jpEvents.push(event)
  );
  await jpCopilot.flush('meeting_jp_assist');
  assert.ok(jpEvents.some((event) => event.type === 'assist-started'), 'Expected Japanese question to trigger assist-started');
  const jpCompleted = jpEvents.find((event) => event.type === 'assist-completed');
  assert.ok(jpCompleted, 'Expected Japanese question to produce assist-completed');
  assert.equal(jpCompleted.talkingPoints.length, 2);
  assert.equal(jpCompleted.talkingPointTranslations.length, 2);
  assert.equal(jpCompleted.talkingPointTranslations[0], 'I work as a backend engineer focusing on distributed systems.');
  assert.deepEqual(parseAssistDraft('- Single bullet only'), { talkingPoints: ['Single bullet only'], translations: [] });
  jpCopilot.cleanup();

  const events = [];
  const copilot = new MeetingCopilotService({
    gateway: {
      async runDetachedRequest() {
        return { status: 'failed', text: '', error: { code: 'PROVIDER_ERROR', message: 'Upstream error' } };
      }
    },
    settingsStore: {
      getPublicSettings: () => ({
        provider: 'openai',
        model: 'default',
        meetingLiveTranslation: false,
        meetingLiveAssist: true,
        meetingRollingNotes: false
      })
    },
    router
  });

  copilot.startSession('meeting_assist_fail');
  await copilot.onTranscriptSegment(
    'meeting_assist_fail',
    { segmentId: 'seg_q', timestampMs: 3000, text: 'Can you explain the failover plan', final: true },
    (event) => events.push(event)
  );
  await copilot.flush('meeting_assist_fail');

  assert.ok(events.some((event) => event.type === 'assist-started'));
  const failed = events.find((event) => event.type === 'assist-failed');
  assert.ok(failed, 'Expected assist-failed event when Pi fails');
  assert.equal(failed.message, 'Upstream error');
  copilot.cleanup();
});

test('OpenAI Decisions API routes via /v1/decisions (gpt-6-luna) and meetingDecisionMode supports llm vs decision', async (t) => {
  const fetchCalls = [];
  const router = new GeminiDecisionsRouter({
    resolveOpenAiApiKey: async () => 'sk-openai-decision-secret',
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        async json() {
          return {
            model: OPENAI_DECISION_MODEL,
            answers: [
              { type: 'predicate', name: 'needs_english_translation', probability: 0.94 },
              { type: 'predicate', name: 'is_direct_question', probability: 0.91, confidence: 0.93 },
              { type: 'choice', name: 'question_category', choice: 'behavioral', confidence: 0.89 },
              { type: 'predicate', name: 'has_new_jargon_or_acronym', probability: 0.12 },
              { type: 'predicate', name: 'topic_shift_or_decision', probability: 0.35 }
            ]
          };
        }
      };
    }
  });

  const decision = await router.evaluate({
    provider: 'openai',
    decisionMode: 'decision',
    segment: { segmentId: 'seg_oai', timestampMs: 1200, text: 'まず簡単に自己紹介をお願いしますか？' },
    recentSegments: []
  });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, OPENAI_DECISIONS_URL);
  assert.equal(fetchCalls[0].init.headers.authorization, 'Bearer sk-openai-decision-secret');
  const sentBody = JSON.parse(fetchCalls[0].init.body);
  assert.equal(sentBody.model, OPENAI_DECISION_MODEL);
  assert.ok(Array.isArray(sentBody.questions));
  assert.ok(sentBody.questions.some((q) => q.name === 'is_direct_question' && q.type === 'predicate'));
  assert.ok(sentBody.questions.some((q) => q.name === 'question_category' && q.type === 'choice'));
  assert.equal(decision.source, 'openai-decisions');
  assert.equal(decision.needsEnglishTranslation, true);
  assert.equal(decision.isDirectQuestion, true);
  assert.equal(decision.questionCategory, 'behavioral');
  assert.equal(decision.hasNewJargonOrAcronym, false);

  // Configurable LLM mode routes through Pi SDK without hitting Decisions HTTP endpoint
  const piRequests = [];
  const llmEvents = [];
  const copilot = new MeetingCopilotService({
    gateway: {
      async runDetachedRequest(req) {
        piRequests.push(req);
        if (req.requestId.startsWith('decide_')) {
          return {
            status: 'completed',
            text: JSON.stringify({
              needsEnglishTranslation: false,
              isDirectQuestion: true,
              questionCategory: 'status',
              questionConfidence: 0.92,
              hasNewJargonOrAcronym: false,
              topicShiftOrDecision: false
            })
          };
        }
        return { status: 'completed', text: '- Staging soak test finishes Thursday.' };
      }
    },
    settingsStore: {
      getPublicSettings: () => ({
        provider: 'openai',
        model: 'default',
        meetingDecisionMode: 'llm',
        meetingLiveTranslation: false,
        meetingLiveAssist: true,
        meetingRollingNotes: false
      })
    },
    router
  });

  copilot.startSession('meeting_llm_router');
  await copilot.onTranscriptSegment(
    'meeting_llm_router',
    { segmentId: 'seg_llm', timestampMs: 2500, text: 'Any update on staging soak test', final: true },
    (event) => llmEvents.push(event)
  );
  await copilot.flush('meeting_llm_router');

  assert.equal(fetchCalls.length, 1, 'LLM mode must not call Decisions API');
  assert.ok(piRequests.some((req) => req.requestId.startsWith('decide_')));
  const assistCompleted = llmEvents.find((event) => event.type === 'assist-completed');
  assert.ok(assistCompleted);
  assert.equal(assistCompleted.category, 'status');
  copilot.cleanup();

  // SettingsStore persists and validates meetingDecisionMode
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'clueless-decision-mode-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const store = new SettingsStore({ userDataPath: temp });
  assert.equal(store.getPublicSettings().meetingDecisionMode, 'decision');
  store.saveSettings({ meetingDecisionMode: 'llm' });
  const reloaded = new SettingsStore({ userDataPath: temp });
  assert.equal(reloaded.getPublicSettings().meetingDecisionMode, 'llm');
  assert.throws(() => store.saveSettings({ meetingDecisionMode: 'invalid' }), /Invalid meeting decision mode/);
});
