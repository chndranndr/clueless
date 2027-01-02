'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { MeetingService } = require('../src/services/meeting-service');
const { MeetingStore } = require('../src/services/meeting-store');
const { SettingsStore } = require('../src/services/settings-store');
const { SAMPLE_RATE } = require('../src/services/transcription-service');
const {
  WHISPER_MODEL,
  WHISPER_TRANSCRIPTIONS_URL,
  WhisperTranscriptionService,
  encodeWavPcm16
} = require('../src/services/whisper-transcription-service');

const SUMMARY = [
  '## Summary',
  'The team aligned on Whisper STT for OpenAI API users.',
  '## Key Points',
  '- Whisper-1 handles multilingual meeting audio reliably.',
  '## Decisions',
  '- Offer OpenAI Whisper alongside OpenAI Realtime.',
  '## Action Items',
  '- Ship the Whisper transcription adapter.'
].join('\n');

function makePcmChunk(sampleCount, amplitude) {
  const buf = new Uint8Array(sampleCount * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(i * 2, amplitude, true);
  }
  return buf;
}

test('encodeWavPcm16 produces a valid 24 kHz 16-bit mono RIFF/WAVE buffer', () => {
  const chunk = makePcmChunk(480, 1200);
  const wav = encodeWavPcm16([chunk], SAMPLE_RATE);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), SAMPLE_RATE);
  assert.equal(wav.readUInt16LE(34), 16); // 16-bit
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), chunk.byteLength);
  assert.equal(wav.byteLength, 44 + chunk.byteLength);
});

test('OpenAI Whisper meeting lifecycle segments speech via VAD, calls /v1/audio/transcriptions, summarizes, persists, and exports without leaking keys', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'clueless-whisper-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const exportPath = path.join(temp, 'whisper-meeting.md');
  const fetchCalls = [];

  const whisper = new WhisperTranscriptionService({
    resolveApiKey: async () => 'sk-whisper-secret-test-key',
    fetch: async (url, init) => {
      const formEntries = {};
      for (const [key, value] of init.body.entries()) {
        formEntries[key] = value;
      }
      fetchCalls.push({ url, headers: init.headers, formEntries });
      return {
        ok: true,
        status: 200,
        async json() {
          return { text: 'Kita pakai OpenAI Whisper untuk transkripsi meeting.' };
        }
      };
    }
  });

  const store = new MeetingStore({ userDataPath: path.join(temp, 'userData') });
  const settingsStore = new SettingsStore({
    userDataPath: path.join(temp, 'userData'),
    env: { OPENAI_API_KEY: 'sk-whisper-secret-test-key' },
    piAuthPath: path.join(temp, 'missing-auth')
  });
  settingsStore.saveSettings({
    provider: 'openai',
    meetingTranscriptionProvider: 'openai-whisper'
  });
  assert.equal(settingsStore.getPublicSettings().meetingTranscriptionProvider, 'openai-whisper');

  const gateway = {
    async waitForIdle() {},
    async executeRequest(_request, onEvent) {
      const events = [
        { type: 'started' },
        { type: 'delta', delta: SUMMARY },
        { type: 'completed' }
      ];
      for (const event of events) onEvent(event);
      return events;
    }
  };

  const service = new MeetingService({
    transcriptionProviders: { 'openai-whisper': whisper },
    meetingStore: store,
    gateway,
    settingsStore,
    app: { getPath: () => temp },
    dialog: {
      async showSaveDialog() {
        return { canceled: false, filePath: exportPath };
      }
    }
  });

  assert.deepEqual(await service.getStatus(), { transcriptionConfigured: true });

  const { meetingId } = await service.startMeeting({ source: 'system-audio' });
  await service.beginMeetingCapture({ meetingId });

  // Send ~0.5s of voiced PCM (25 * 480 = 12000 samples) followed by 40 frames of silence to trigger VAD flush
  for (let i = 0; i < 25; i += 1) {
    service.appendMeetingAudio({ meetingId, pcm: makePcmChunk(480, 2000) });
  }
  for (let i = 0; i < 40; i += 1) {
    service.appendMeetingAudio({ meetingId, pcm: makePcmChunk(480, 0) });
  }

  const { meeting } = await service.stopMeeting({ meetingId });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, WHISPER_TRANSCRIPTIONS_URL);
  assert.equal(fetchCalls[0].headers.Authorization, 'Bearer sk-whisper-secret-test-key');
  assert.equal(fetchCalls[0].formEntries.model, WHISPER_MODEL);
  assert.ok(fetchCalls[0].formEntries.file instanceof Blob);
  assert.ok(fetchCalls[0].formEntries.file.size > 44);

  assert.equal(meeting.transcriptionProvider, 'openai-whisper');
  assert.equal(meeting.transcript.length, 1);
  assert.equal(meeting.transcript[0].text, 'Kita pakai OpenAI Whisper untuk transkripsi meeting.');

  const exported = await service.exportMeeting({ meetingId });
  assert.equal(exported.saved, true);
  const markdown = await fs.readFile(exportPath, 'utf8');
  assert.match(markdown, /OpenAI Whisper \(whisper-1\)/);
  assert.match(markdown, /Kita pakai OpenAI Whisper untuk transkripsi meeting\./);
  assert.doesNotMatch(markdown, /sk-whisper-secret-test-key/);
});

test('OpenAI Whisper maps HTTP 401/403 failures to TRANSCRIPTION_AUTH without leaking secrets', async () => {
  const failures = [];
  const whisper = new WhisperTranscriptionService({
    resolveApiKey: async () => 'sk-invalid-secret',
    fetch: async () => ({ ok: false, status: 401 })
  });
  const session = await whisper.open({
    onFailure: (error) => failures.push(error)
  });

  for (let i = 0; i < 25; i += 1) {
    session.append(makePcmChunk(480, 2500));
  }
  await assert.rejects(() => session.finish(), (error) => {
    assert.equal(error.code, 'TRANSCRIPTION_AUTH');
    assert.equal(error.retryable, false);
    assert.doesNotMatch(error.message, /sk-invalid-secret/);
    return true;
  });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'TRANSCRIPTION_AUTH');
});
