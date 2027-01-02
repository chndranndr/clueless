'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { MeetingService } = require('../src/services/meeting-service');
const { MeetingStore } = require('../src/services/meeting-store');
const { TranscriptionService } = require('../src/services/transcription-service');

const SUMMARY = [
  '## Summary',
  'The team agreed on a Friday release.',
  '## key points',
  '- Launch is planned for Friday.',
  '## Decisions',
  '- Approve the Friday launch.',
  '## Action Items',
  '- Alice will publish the release notes.'
].join('\n');

class FakeWebSocket extends EventEmitter {
  static instances = [];

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.itemNumber = 0;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }

  send(raw) {
    const event = JSON.parse(raw);
    this.sent.push(event);
    if (event.type === 'session.update') {
      queueMicrotask(() => this.message({ type: 'session.updated' }));
    } else if (event.type === 'input_audio_buffer.commit') {
      const itemId = `item-${++this.itemNumber}`;
      queueMicrotask(() => {
        this.message({ type: 'input_audio_buffer.committed', item_id: itemId });
        this.message({ type: 'conversation.item.input_audio_transcription.delta', item_id: itemId, delta: 'We agreed on Friday.' });
        this.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, transcript: 'We agreed on Friday.' });
      });
    }
  }

  message(event) {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }

  close() {
    this.readyState = 3;
    queueMicrotask(() => this.emit('close'));
  }

  terminate() {
    this.readyState = 3;
  }
}

test('meeting lifecycle streams transcript, summarizes, persists, exports, and allows only one active meeting', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'clueless-meeting-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const exportPath = path.join(temp, 'meeting.md');
  const store = new MeetingStore({ userDataPath: path.join(temp, 'userData') });
  const transcription = new TranscriptionService({
    resolveApiKey: async () => 'test-secret-token',
    WebSocket: FakeWebSocket,
    connectTimeoutMs: 1000,
    finalTimeoutMs: 1000
  });
  const gatewayRequests = [];
  let releaseGatewayIdle;
  let idleWaitCalled = false;
  const gatewayIdle = new Promise((resolve) => { releaseGatewayIdle = resolve; });
  const gateway = {
    async waitForIdle() {
      idleWaitCalled = true;
      await gatewayIdle;
    },
    async executeRequest(request, onEvent) {
      gatewayRequests.push(request);
      const events = [
        { type: 'started' },
        { type: 'delta', delta: SUMMARY },
        { type: 'completed' }
      ];
      for (const event of events) onEvent(event);
      return events;
    }
  };
  const dialog = {
    async showSaveDialog(options) {
      assert.equal(options.filters[0].extensions[0], 'md');
      return { canceled: false, filePath: exportPath };
    }
  };
  const service = new MeetingService({
    transcriptionService: transcription,
    meetingStore: store,
    gateway,
    settingsStore: {
      getPublicSettings: () => ({ provider: 'openai-codex', model: 'default', skill: 'code-review', language: 'javascript' })
    },
    app: { getPath: () => temp },
    dialog
  });
  const events = [];
  service.onEvent((event) => events.push(event));
  assert.deepEqual(await service.getStatus(), { transcriptionConfigured: true });

  const { meetingId, source } = await service.startMeeting({ source: 'microphone' });
  assert.equal(source, 'microphone');
  await assert.rejects(
    service.startMeeting({ source: 'system-audio' }),
    (error) => error.code === 'MEETING_BUSY'
  );
  await service.beginMeetingCapture({ meetingId });
  const socket = FakeWebSocket.instances.at(-1);
  assert.equal(socket.url, 'wss://api.openai.com/v1/realtime?intent=transcription');
  assert.equal(socket.options.headers.Authorization, 'Bearer test-secret-token');
  assert.deepEqual(socket.sent[0], {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription: { model: 'gpt-live-transcribe', delay: 'low' },
          turn_detection: null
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
  const partialEvent = events.find((event) => event.type === 'transcript' && !event.final);
  const transcriptEvent = events.find((event) => event.type === 'transcript' && event.final);
  assert.ok(partialEvent);
  assert.ok(transcriptEvent);
  assert.ok(events.indexOf(partialEvent) < events.indexOf(transcriptEvent));
  assert.deepEqual(
    { meetingId: transcriptEvent.meetingId, segmentId: transcriptEvent.segmentId, timestampMs: transcriptEvent.timestampMs, text: transcriptEvent.text, final: transcriptEvent.final },
    { meetingId, segmentId: transcriptEvent.segmentId, timestampMs: 0, text: 'We agreed on Friday.', final: true }
  );

  const stopping = service.stopMeeting({ meetingId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(idleWaitCalled, true);
  assert.equal(gatewayRequests.length, 0);
  releaseGatewayIdle();
  const { meeting } = await stopping;
  assert.deepEqual(meeting.summary, {
    summary: 'The team agreed on a Friday release.',
    keyPoints: ['Launch is planned for Friday.'],
    decisions: ['Approve the Friday launch.'],
    actionItems: ['Alice will publish the release notes.']
  });
  assert.equal(gatewayRequests[0].provider, 'openai-codex');
  assert.equal(gatewayRequests[0].skill, 'general');
  assert.equal(gatewayRequests[0].language, 'auto');
  assert.match(gatewayRequests[0].systemPrompt, /faithfully summarize meeting transcripts/i);
  assert.match(gatewayRequests[0].contextText, /\[0 ms\] We agreed on Friday\./);
  assert.equal(JSON.stringify(meeting).includes('test-secret-token'), false);
  assert.equal(JSON.stringify(events).includes('test-secret-token'), false);

  const stored = await store.get(meetingId);
  assert.deepEqual(stored, meeting);
  assert.equal(Object.hasOwn(stored, 'audio'), false);
  assert.equal(events.at(-1).type, 'completed');
  assert.equal(events.at(-1).meeting.meetingId, meetingId);

  assert.deepEqual(await service.exportMeeting({ meetingId }), { saved: true });
  const markdown = await fs.readFile(exportPath, 'utf8');
  for (const field of [
    `Meeting ID: ${meetingId}`,
    'Source: Microphone',
    `Started: ${new Date(meeting.startedAt).toISOString()}`,
    `Ended: ${new Date(meeting.endedAt).toISOString()}`,
    'Duration: 00:00:00.720',
    '## Summary',
    'The team agreed on a Friday release.',
    '## Key Points',
    'Launch is planned for Friday.',
    '## Decisions',
    'Approve the Friday launch.',
    '## Action Items',
    'Alice will publish the release notes.',
    '## Transcript',
    '00:00:00 We agreed on Friday.'
  ]) assert.ok(markdown.includes(field), `Markdown export is missing ${field}`);
  assert.equal(markdown.includes('test-secret-token'), false);
});
test('failed transcription finalization saves available transcript and releases the active meeting slot', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'clueless-meeting-finalize-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const store = new MeetingStore({ userDataPath: path.join(temp, 'userData') });
  const transcriptionService = {
    isConfigured: async () => true,
    open: async ({ onTranscript }) => ({
      append() {},
      finish() {
        onTranscript({ segmentId: 'segment_partial', timestampMs: 0, text: 'Captured words', final: true });
        const error = new Error('Connection ended before final transcript.');
        error.code = 'TRANSCRIPTION_FAILED';
        error.retryable = true;
        throw error;
      },
      close() {}
    })
  };
  const service = new MeetingService({
    transcriptionService,
    meetingStore: store,
    gateway: { executeRequest: async () => [] },
    settingsStore: { getPublicSettings: () => ({ provider: 'openai-codex', model: 'default' }) }
  });
  const events = [];
  service.onEvent((event) => events.push(event));
  const { meetingId } = await service.startMeeting({ source: 'system-audio' });
  await service.beginMeetingCapture({ meetingId });
  await assert.rejects(
    service.stopMeeting({ meetingId }),
    (error) => error.code === 'TRANSCRIPTION_FAILED'
  );

  const saved = await store.get(meetingId);
  assert.equal(saved.transcript[0].text, 'Captured words');
  assert.equal(saved.summaryError.code, 'TRANSCRIPTION_FAILED');
  assert.equal(service.active, null);
  assert.deepEqual(
    { type: events.at(-1).type, persisted: events.at(-1).persisted },
    { type: 'failed', persisted: true }
  );
  const nextMeeting = await service.startMeeting({ source: 'microphone' });
  assert.notEqual(nextMeeting.meetingId, meetingId);
  await service.cancelMeeting({ meetingId: nextMeeting.meetingId });
});

test('meeting keeps stable timestamp order and latest final text after late or corrected segments', async () => {
  let provider;
  let saved;
  let summaryContext;
  const service = new MeetingService({
    transcriptionService: {
      isConfigured: async () => true,
      open: async (callbacks) => {
        provider = callbacks;
        return { finish: async () => {} };
      }
    },
    meetingStore: { save: async (meeting) => { saved = meeting; } },
    settingsStore: { getPublicSettings: () => ({ provider: 'fake', model: 'fake' }) },
    gateway: {
      async executeRequest(req, emit) {
        summaryContext = req.contextText;
        emit({ type: 'delta', delta: SUMMARY });
        return [{ type: 'completed' }];
      }
    }
  });
  const { meetingId } = await service.startMeeting({ source: 'microphone' });
  await service.beginMeetingCapture({ meetingId });
  const events = [];
  service.onEvent((event) => { if (event.type === 'transcript') events.push(event); });
  const send = (segmentId, timestampMs, text, final = true) =>
    provider.onTranscript({ segmentId, timestampMs, text, final });

  send('A', 5, 'partial A', false);
  send('A', 5, 'A');
  send('B', 10, 'B');
  send('C', 10, 'C');
  send('D', 3, 'D');
  send('C', 2, 'C moved earlier');
  send('C', 5, 'C corrected'); // now tied with A, but C was before A
  send('E', 5, 'E'); // a late arrival follows previous ties
  send('B', 1, 'B moved earlier');
  send('D', 1, 'D corrected');
  send('B', 20, '   '); // empty finals don't replace the last recognized text
  send('F', 51, 'unfinished F', false);
  send('G', 50, 'G');
  const { meeting } = await service.stopMeeting({ meetingId });
  const expected = [
    ['B', 1, 'B moved earlier'], ['D', 1, 'D corrected'],
    ['C', 5, 'C corrected'], ['A', 5, 'A'], ['E', 5, 'E'], ['G', 50, 'G']
  ].map(([segmentId, timestampMs, text]) => ({ segmentId, timestampMs, text }));
  assert.deepEqual(meeting.transcript, expected);
  assert.deepEqual(saved.transcript, expected);
  assert.equal(summaryContext, 'Timestamped transcript:\n' + expected.map(s => `[${s.timestampMs} ms] ${s.text}`).join('\n'));
  assert.deepEqual(events.map(e => e.segmentId), ['A','A','B','C','D','C','C','E','B','D','B','F','G']);
  assert.equal(events[0].final, false);
  assert.equal(events[10].text, '   ');
});

test('OpenAI Realtime falls back to gpt-4o-transcribe when gpt-live-transcribe is rejected and maps 401/403 to TRANSCRIPTION_AUTH', async () => {
  const attemptedModels = [];
  class FallbackWebSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit('open');
      });
    }

    send(raw) {
      const event = JSON.parse(raw);
      if (event.type === 'session.update') {
        const model = event.session?.audio?.input?.transcription?.model;
        attemptedModels.push(model);
        if (model === 'gpt-live-transcribe') {
          queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({
            type: 'error',
            error: { code: 'model_not_found', message: 'The model gpt-live-transcribe does not exist.' }
          }))));
        } else {
          queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' }))));
        }
      }
    }

    close() {
      this.readyState = 3;
      queueMicrotask(() => this.emit('close'));
    }

    terminate() {
      this.readyState = 3;
    }
  }

  const service = new TranscriptionService({
    resolveApiKey: async () => 'sk-test-fallback',
    WebSocket: FallbackWebSocket,
    connectTimeoutMs: 1000,
    finalTimeoutMs: 1000
  });
  const session = await service.open();
  assert.deepEqual(attemptedModels, ['gpt-live-transcribe', 'gpt-4o-transcribe']);
  session.close();

  class AuthFailWebSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 0;
      queueMicrotask(() => this.emit('unexpected-response', {}, { statusCode: 401 }));
    }

    terminate() {
      this.readyState = 3;
    }
  }

  const authService = new TranscriptionService({
    resolveApiKey: async () => 'sk-bad-key',
    WebSocket: AuthFailWebSocket,
    connectTimeoutMs: 1000
  });
  await assert.rejects(
    authService.open(),
    (error) => error.code === 'TRANSCRIPTION_AUTH' && error.retryable === false
  );
});
