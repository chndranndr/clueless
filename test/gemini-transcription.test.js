'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { MeetingService } = require('../src/services/meeting-service');
const { MeetingStore } = require('../src/services/meeting-store');
const { PiGateway } = require('../src/services/pi-gateway');
const {
  GEMINI_INPUT_SAMPLE_RATE,
  GEMINI_LIVE_MODEL,
  GEMINI_LIVE_URL,
  GeminiTranscriptionService,
  resamplePcm24kTo16k
} = require('../src/services/gemini-transcription-service');

const SUMMARY = [
  '## Summary',
  'The team chose Gemini Live for meeting notes.',
  '## Key Points',
  '- Gemini Live streams 16 kHz PCM audio.',
  '## Decisions',
  '- Use Gemini Live when the Gemini provider is selected.',
  '## Action Items',
  '- Verify local Sherpa remains selectable.'
].join('\n');

class FakeGeminiWebSocket extends EventEmitter {
  static instances = [];

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.readyState = 0;
    this.bufferedAmount = 0;
    FakeGeminiWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }

  send(raw) {
    const event = JSON.parse(raw);
    this.sent.push(event);
    if (event.setup) {
      queueMicrotask(() => this.message({ setupComplete: {} }));
    } else if (event.realtimeInput?.activityEnd) {
      queueMicrotask(() => {
        this.message({
          serverContent: {
            inputTranscription: { text: 'We chose Gemini' }
          }
        });
        this.message({
          serverContent: {
            inputTranscription: { text: ' Live today.' },
            turnComplete: true
          }
        });
      });
    }
  }

  message(event) {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }

  close() {
    this.readyState = 3;
    queueMicrotask(() => this.emit('close', 1000, Buffer.from('')));
  }

  terminate() {
    this.readyState = 3;
  }
}

test('Gemini Live resamples 24 kHz PCM to 16 kHz PCM', () => {
  const state = { resamplePosition: 0, previousSample: null };
  const pcm24k = new Uint8Array(480 * 2);
  const view = new DataView(pcm24k.buffer);
  for (let i = 0; i < 480; i += 1) {
    view.setInt16(i * 2, 1200, true);
  }
  const pcm16k = resamplePcm24kTo16k(pcm24k, state);
  assert.equal(pcm16k.byteLength % 2, 0);
  const sampleCount = pcm16k.byteLength / 2;
  assert.ok(sampleCount >= 318 && sampleCount <= 321);
  const outView = new DataView(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength);
  assert.equal(outView.getInt16(0, true), 1200);
});

test('Gemini Live meeting lifecycle streams 16 kHz PCM, transcribes, summarizes, persists, and exports without leaking keys', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'clueless-gemini-meeting-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const exportPath = path.join(temp, 'gemini-meeting.md');
  const store = new MeetingStore({ userDataPath: path.join(temp, 'userData') });
  const gemini = new GeminiTranscriptionService({
    resolveApiKey: async () => 'AIzaTestGeminiLiveSecretKey',
    WebSocket: FakeGeminiWebSocket,
    connectTimeoutMs: 1000,
    finalTimeoutMs: 1000
  });
  let openAiCalled = 0;
  const openai = {
    async isConfigured() { openAiCalled += 1; return true; },
    async open() { openAiCalled += 1; throw new Error('OpenAI must not be opened'); }
  };
  const gatewayRequests = [];
  const gateway = {
    async waitForIdle() {},
    async executeRequest(request, onEvent) {
      gatewayRequests.push(request);
      onEvent({ type: 'delta', delta: SUMMARY });
      return [{ type: 'completed' }];
    }
  };
  const dialog = {
    async showSaveDialog() {
      return { canceled: false, filePath: exportPath };
    }
  };
  const service = new MeetingService({
    transcriptionProviders: { openai, gemini },
    meetingStore: store,
    gateway,
    settingsStore: {
      getPublicSettings: () => ({
        provider: 'gemini',
        meetingTranscriptionProvider: 'gemini',
        model: 'gemini-2.5-flash'
      })
    },
    app: { getPath: () => temp },
    dialog
  });
  const events = [];
  service.onEvent((event) => events.push(event));

  assert.deepEqual(await service.getStatus(), { transcriptionConfigured: true });
  const { meetingId } = await service.startMeeting({ source: 'microphone' });
  await service.beginMeetingCapture({ meetingId });

  const socket = FakeGeminiWebSocket.instances.at(-1);
  assert.equal(socket.url, GEMINI_LIVE_URL);
  assert.equal(socket.url.includes('AIzaTestGeminiLiveSecretKey'), false);
  assert.equal(socket.options.headers['x-goog-api-key'], 'AIzaTestGeminiLiveSecretKey');
  assert.deepEqual(socket.sent[0], {
    setup: {
      model: GEMINI_LIVE_MODEL,
      generationConfig: {
        responseModalities: ['AUDIO']
      },
      systemInstruction: {
        parts: [{ text: 'You are a passive meeting transcriber. Listen silently and do not respond.' }]
      },
      inputAudioTranscription: {},
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: true
        }
      }
    }
  });

  const voiced = new Uint8Array(480 * 2);
  for (let offset = 0; offset < voiced.length; offset += 2) {
    voiced[offset] = 0xd0;
    voiced[offset + 1] = 0x07;
  }
  await service.appendMeetingAudio({ meetingId, pcm: voiced });
  for (let frame = 0; frame < 35; frame += 1) {
    await service.appendMeetingAudio({ meetingId, pcm: new Uint8Array(480 * 2) });
  }

  assert.ok(socket.sent.some((msg) => msg.realtimeInput?.activityStart));
  const audioMessage = socket.sent.find((msg) => msg.realtimeInput?.audio);
  assert.ok(audioMessage);
  assert.equal(audioMessage.realtimeInput.audio.mimeType, `audio/pcm;rate=${GEMINI_INPUT_SAMPLE_RATE}`);
  assert.ok(socket.sent.some((msg) => msg.realtimeInput?.activityEnd));

  const partialEvent = events.find((event) => event.type === 'transcript' && !event.final);
  const finalEvent = events.find((event) => event.type === 'transcript' && event.final);
  assert.ok(partialEvent);
  assert.ok(finalEvent);
  assert.equal(finalEvent.text, 'We chose Gemini Live today.');
  assert.equal(finalEvent.timestampMs, 0);

  const { meeting } = await service.stopMeeting({ meetingId });
  assert.ok(socket.sent.some((msg) => msg.realtimeInput?.audioStreamEnd === true));
  assert.equal(meeting.transcriptionProvider, 'gemini');
  assert.equal(gatewayRequests[0].provider, 'gemini');
  assert.equal(gatewayRequests[0].model, 'gemini-2.5-flash');
  assert.equal(openAiCalled, 0);
  assert.equal(JSON.stringify(meeting).includes('AIzaTestGeminiLiveSecretKey'), false);
  assert.equal(JSON.stringify(events).includes('AIzaTestGeminiLiveSecretKey'), false);

  assert.deepEqual(await service.exportMeeting({ meetingId }), { saved: true });
  const markdown = await fs.readFile(exportPath, 'utf8');
  assert.ok(markdown.includes('- Transcription: Gemini Live'));
  assert.ok(markdown.includes('00:00:00 We chose Gemini Live today.'));
  assert.equal(markdown.includes('AIzaTestGeminiLiveSecretKey'), false);
});

test('Gemini provider allows choosing between Gemini Live and local Sherpa without touching OpenAI', async () => {
  let openAiChecks = 0;
  let geminiChecks = 0;
  let sherpaChecks = 0;
  const settings = {
    provider: 'gemini',
    meetingTranscriptionProvider: 'openai'
  };
  const service = new MeetingService({
    transcriptionProviders: {
      openai: {
        async getStatus() { openAiChecks += 1; return { transcriptionConfigured: true }; },
        async isConfigured() { openAiChecks += 1; return true; }
      },
      gemini: {
        async getStatus() { geminiChecks += 1; return { transcriptionConfigured: false }; },
        async isConfigured() { geminiChecks += 1; return false; }
      },
      sherpa: {
        async getStatus() { sherpaChecks += 1; return { transcriptionConfigured: true, modelInstalled: true }; },
        async isConfigured() { sherpaChecks += 1; return true; }
      }
    },
    meetingStore: { async save(meeting) { return meeting; } },
    gateway: { async executeRequest() { return []; } },
    settingsStore: { getPublicSettings: () => settings }
  });

  // Defaulting from legacy 'openai' while provider is 'gemini' routes to Gemini Live
  assert.deepEqual(await service.getStatus(), { transcriptionConfigured: false });
  await assert.rejects(
    service.startMeeting({ source: 'microphone' }),
    (error) => error.code === 'TRANSCRIPTION_NOT_CONFIGURED' && /Gemini API key/i.test(error.message)
  );
  assert.equal(geminiChecks, 2);
  assert.equal(openAiChecks, 0);

  // Switching to local Sherpa while provider is 'gemini' routes to Sherpa
  settings.meetingTranscriptionProvider = 'sherpa';
  assert.deepEqual(await service.getStatus(), { transcriptionConfigured: true, modelInstalled: true });
  assert.equal(sherpaChecks, 1);
  assert.equal(openAiChecks, 0);
});

test('Gemini Live maps auth close and unexpected-response failures to TRANSCRIPTION_AUTH', async () => {
  class AuthRejectSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 0;
      queueMicrotask(() => this.emit('unexpected-response', {}, { statusCode: 403 }));
    }
    terminate() { this.readyState = 3; }
    close() { this.readyState = 3; }
  }
  const service = new GeminiTranscriptionService({
    resolveApiKey: async () => 'AIzaInvalidKey',
    WebSocket: AuthRejectSocket,
    connectTimeoutMs: 1000
  });
  await assert.rejects(
    service.open(),
    (error) => error.code === 'TRANSCRIPTION_AUTH' && error.retryable === false && !error.message.includes('AIzaInvalidKey')
  );
});

test('PiGateway.getGeminiApiKey resolves Google API key without explicit runtime', async () => {
  let storedKey = null;
  const runtime = {
    async getAuth(provider) {
      assert.equal(provider, 'google');
      return storedKey ? { auth: { apiKey: storedKey } } : null;
    },
    async setRuntimeApiKey(provider, key) {
      assert.equal(provider, 'google');
      storedKey = key;
    }
  };
  const gateway = new PiGateway({
    sdk: {},
    runtimeFactory: () => runtime,
    env: { GOOGLE_API_KEY: 'AIzaEnvFallbackKey' }
  });
  assert.equal(await gateway.getGeminiApiKey(), 'AIzaEnvFallbackKey');
});
