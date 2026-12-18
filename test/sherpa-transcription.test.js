'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { MeetingService } = require('../src/services/meeting-service');
const { SherpaModelManager, MODEL_BASE_URL, MODEL_FILES, MODEL_REVISION, TOTAL_MODEL_BYTES } = require('../src/services/sherpa-model');
const { SherpaTranscriptionService } = require('../src/services/sherpa-transcription-service');
const { IPC_CHANNELS, registerIpcHandlers } = require('../src/main/ipc');
const { createBridge } = require('../src/main/preload');

const SUMMARY = [
  '## Summary',
  'The team agreed to meet tomorrow.',
  '## Key Points',
  '- The date changed.',
  '## Decisions',
  '- Meet tomorrow.',
  '## Action Items',
  '- Notify the team.'
].join('\n');

function createPcm(samples, value) {
  const pcm = new Uint8Array(samples * 2);
  const view = new DataView(pcm.buffer);
  for (let index = 0; index < samples; index += 1) view.setInt16(index * 2, value, true);
  return pcm;
}

class FakeSherpaWorker extends EventEmitter {
  constructor() {
    super();
    this.lastSampleCount = 0;
    this.lastChunkStartSample = 0;
    this.terminated = false;
  }
  ready() { queueMicrotask(() => this.emit('message', { type: 'ready' })); }

  postMessage(message) {
    if (message.type === 'append') {
      this.lastSampleCount = message.sampleCount;
      this.lastChunkStartSample = message.chunkStartSample;
      queueMicrotask(() => this.emit('message', { type: 'processed', byteLength: message.byteLength }));
    } else if (message.type === 'finish') {
      queueMicrotask(() => {
        this.emit('message', {
          type: 'snapshot', text: '', sampleCount: message.sampleCount,
          chunkStartSample: message.sampleCount, final: true, endpoint: true
        });
        this.emit('message', { type: 'finished', sampleCount: message.sampleCount });
      });
    }
  }

  snapshot(text, endpoint = false) {
    this.emit('message', {
      type: 'snapshot',
      text,
      endpoint,
      sampleCount: this.lastSampleCount,
      chunkStartSample: this.lastChunkStartSample
    });
  }

  terminate() {
    this.terminated = true;
    return Promise.resolve(0);
  }
}

function createModelManager(installed = true) {
  return {
    async getStatus() {
      return {
        installed,
        verifiedFiles: installed ? 4 : 0,
        totalFiles: 4,
        totalBytes: TOTAL_MODEL_BYTES
      };
    },
    getModelPaths() {
      return { encoder: 'encoder.onnx', decoder: 'decoder.onnx', joiner: 'joiner.onnx', tokens: 'tokens.txt' };
    },
    async downloadModel() { return { installed: true }; }
  };
}

test('Sherpa readiness checks never download model files and use the pinned model revision', async (t) => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'clueless-sherpa-model-'));
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  let fetchCalls = 0;
  const manager = new SherpaModelManager({
    userDataPath,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('Unexpected download'); }
  });

  const status = await manager.getStatus();
  assert.equal(status.installed, false);
  assert.equal(status.verifiedFiles, 0);
  assert.equal(fetchCalls, 0);
  assert.equal(MODEL_REVISION, 'd42f2d9f7ca24806fb667456a18a9f1b60f70d16');
  assert.equal(MODEL_BASE_URL, `https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/${MODEL_REVISION}`);
  assert.deepEqual(MODEL_FILES.map(({ name }) => name), [
    'encoder-epoch-99-avg-1.int8.onnx',
    'decoder-epoch-99-avg-1.int8.onnx',
    'joiner-epoch-99-avg-1.int8.onnx',
    'tokens.txt'
  ]);
  assert.equal(TOTAL_MODEL_BYTES, 43649301);
  assert.deepEqual(MODEL_FILES.map(({ size, digest }) => [size, digest]), [
    [42845182, '3810755ce7c3ab26b42a8bcf39d191308fa27fb0f53358823ba46141d03b7eb3'],
    [539499, '21e2a2acd961b3ac72f55be2f10f1a285e1b0b0ba010d7c0b6eab141411b163c'],
    [259572, 'e085d73b593cf9b0707f370dbd656d58327d3fe36d80d849202ef81df02cb01e'],
    [5048, 'b4d1bf82e68de1354f2a3f5fd51094d61d65c77c']
  ]);
  assert.ok(Object.values(manager.getModelPaths()).every((filePath) => filePath.startsWith(userDataPath)));
});

test('Sherpa model download uses its pinned URL and rejects unverified files', async (t) => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'clueless-sherpa-download-'));
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  const requestedUrls = [];
  const manager = new SherpaModelManager({
    userDataPath,
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from('not the pinned model');
          }
        }
      };
    }
  });

  await assert.rejects(
    manager.downloadModel(),
    (error) => error.code === 'SHERPA_MODEL_INTEGRITY_FAILED' && error.retryable === true
  );
  assert.deepEqual(requestedUrls, [`${MODEL_BASE_URL}/${MODEL_FILES[0].name}`]);
  assert.equal((await manager.getStatus()).installed, false);
  assert.deepEqual(await fs.readdir(manager.directoryPath), []);
});

test('Sherpa streams upsertable local segments and finalizes them without OpenAI auth', async () => {
  const worker = new FakeSherpaWorker();
  const sherpa = new SherpaTranscriptionService({
    modelManager: createModelManager(),
    workerFactory: () => { worker.ready(); return worker; }
  });
  let openAiAuthChecks = 0;
  let openAiOpens = 0;
  const openai = {
    async getStatus() { return { transcriptionConfigured: false }; },
    async isConfigured() { openAiAuthChecks += 1; return false; },
    async open() { openAiOpens += 1; throw new Error('OpenAI must not be opened'); }
  };
  const settings = {
    meetingTranscriptionProvider: 'sherpa',
    provider: 'deepseek',
    model: 'summary-model'
  };
  const savedMeetings = [];
  const summaryRequests = [];
  const meetingEvents = [];
  const service = new MeetingService({
    transcriptionProviders: { openai, sherpa },
    meetingStore: { async save(meeting) { savedMeetings.push(meeting); return meeting; } },
    gateway: {
      async executeRequest(request, onEvent) {
        summaryRequests.push(request);
        onEvent({ type: 'delta', delta: SUMMARY });
        return [{ type: 'completed' }];
      }
    },
    settingsStore: { getPublicSettings: () => settings }
  });
  service.onEvent((event) => meetingEvents.push(event));

  assert.deepEqual(await service.getStatus(), {
    transcriptionConfigured: true,
    modelInstalled: true,
    verifiedModelFiles: 4,
    totalModelFiles: 4,
    totalModelBytes: TOTAL_MODEL_BYTES
  });
  const { meetingId } = await service.startMeeting({ source: 'microphone' });
  await service.beginMeetingCapture({ meetingId });
  await service.appendMeetingAudio({ meetingId, pcm: createPcm(4800, 0) });
  await service.appendMeetingAudio({ meetingId, pcm: createPcm(480, 1000) });

  worker.snapshot(' We agreed to meet ');
  worker.snapshot('  We agreed to meet on Friday');
  worker.snapshot(' We agreed to meet tomorrow. ', true);
  const { meeting } = await service.stopMeeting({ meetingId });

  const transcriptEvents = meetingEvents.filter((event) => event.type === 'transcript');
  assert.equal(transcriptEvents.length, 3);
  assert.deepEqual(transcriptEvents.map(({ text, final }) => [text, final]), [
    ['We agreed to meet', false],
    ['We agreed to meet on Friday', false],
    ['We agreed to meet tomorrow.', true]
  ]);
  assert.equal(new Set(transcriptEvents.map((event) => event.segmentId)).size, 1);
  assert.ok(transcriptEvents.every((event) => event.timestampMs === 200));
  assert.deepEqual(meeting.transcript, [{
    segmentId: transcriptEvents[0].segmentId,
    timestampMs: 200,
    text: 'We agreed to meet tomorrow.'
  }]);
  assert.equal(meeting.transcriptionProvider, 'sherpa');
  assert.equal(savedMeetings.length, 1);
  assert.equal(summaryRequests[0].provider, 'deepseek');
  assert.equal(summaryRequests[0].model, 'summary-model');
  assert.equal([...summaryRequests[0].contextText.matchAll(/We agreed to meet tomorrow\./g)].length, 1);
  assert.equal(openAiAuthChecks, 0);
  assert.equal(openAiOpens, 0);
  assert.equal(worker.terminated, true);
});

test('Sherpa readiness failure blocks Start without falling back to OpenAI', async () => {
  let openAiChecks = 0;
  const settings = { meetingTranscriptionProvider: 'sherpa' };
  const service = new MeetingService({
    transcriptionProviders: {
      openai: { async isConfigured() { openAiChecks += 1; return true; } },
      sherpa: {
        async isConfigured() { return false; },
        async getStatus() { return { transcriptionConfigured: false, modelInstalled: false }; }
      }
    },
    meetingStore: { async save(meeting) { return meeting; } },
    gateway: { async executeRequest() { return []; } },
    settingsStore: { getPublicSettings: () => settings }
  });

  assert.equal((await service.getStatus()).modelInstalled, false);
  await assert.rejects(
    service.startMeeting({ source: 'system-audio' }),
    (error) => error.code === 'TRANSCRIPTION_NOT_CONFIGURED'
  );
  assert.equal(openAiChecks, 0);
});

test('Sherpa model download IPC is overlay-owned and rejects renderer payloads', async () => {
  const handlers = new Map();
  const sent = [];
  const downloads = [];
  const overlayWebContents = {
    isDestroyed: () => false,
    send: (...args) => sent.push(args)
  };
  const listeners = new Set();
  const meetingService = {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(event) { for (const listener of listeners) listener(event); },
    async downloadSherpaModel(onProgress) {
      downloads.push(true);
      onProgress({ receivedBytes: 12, totalBytes: 24 });
      return { installed: true };
    }
  };
  const unregister = registerIpcHandlers({
    ipcMain: {
      handle(channel, listener) { handlers.set(channel, listener); },
      removeHandler(channel) { handlers.delete(channel); }
    },
    app: { quit() {} },
    gateway: {},
    captureService: {},
    settingsStore: { getPublicSettings: () => ({}) },
    sessionStore: {},
    promptCatalog: {},
    overlayController: { getWindow: () => ({ webContents: overlayWebContents }) },
    meetingService
  });
  const bridgeInvocations = [];
  const bridge = createBridge({
    invoke: async (...args) => { bridgeInvocations.push(args); return { installed: true }; },
    on() {},
    off() {}
  });
  const handler = handlers.get(IPC_CHANNELS.downloadSherpaModel);

  assert.deepEqual(await bridge.downloadSherpaModel(), { installed: true });
  assert.deepEqual(bridgeInvocations, [[IPC_CHANNELS.downloadSherpaModel, undefined]]);
  assert.deepEqual(await handler({ sender: overlayWebContents }), { installed: true });
  assert.deepEqual(sent, [[IPC_CHANNELS.meetingEvent, {
    type: 'model-download-progress',
    receivedBytes: 12,
    totalBytes: 24
  }]]);
  await assert.rejects(handler({ sender: overlayWebContents }, {}), /payload is not accepted/);
  await assert.rejects(handler({ sender: { isDestroyed: () => false, send() {} } }), /overlay renderer/);
  assert.equal(downloads.length, 1);
  unregister();
});
