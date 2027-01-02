'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { MeetingService } = require('../src/services/meeting-service');

if (!process.argv[2]) throw new Error('Pass the original meeting-service module for a paired comparison');
const baseline = require(path.resolve(process.argv[2])).MeetingService;
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

async function replay(Service, segments) {
  let transcriptCallback;
  let context;
  const service = new Service({
    transcriptionService: {
      isConfigured: async () => true,
      async open(callbacks) {
        transcriptCallback = callbacks.onTranscript;
        return { finish: async () => {} };
      }
    },
    meetingStore: { save: async () => {} },
    settingsStore: { getPublicSettings: () => ({ provider: 'mock', model: 'mock' }) },
    gateway: {
      async executeRequest(request, emit) {
        context = request.contextText;
        emit({ type: 'delta', delta: '## Summary\nOK\n## Key Points\n## Decisions\n## Action Items\n' });
        return [{ type: 'completed' }];
      }
    }
  });
  const { meetingId } = await service.startMeeting({ source: 'microphone' });
  await service.beginMeetingCapture({ meetingId });
  const started = performance.now();
  for (const segment of segments) transcriptCallback(segment);
  const ingestMs = performance.now() - started;
  const { meeting } = await service.stopMeeting({ meetingId });
  const throughStopMs = performance.now() - started;
  const hash = createHash('sha256').update(JSON.stringify([meeting.transcript, context])).digest('hex');
  return { ingestMs, throughStopMs, hash };
}

async function main() {
  for (const count of [100, 600, 1800]) {
    const segments = Array.from({ length: count }, (_, i) => ({
      segmentId: 's' + i, timestampMs: i * 2000, text: 'Synthetic sentence ' + i, final: true
    }));
    const measurements = [[], []];
    let expected;
    for (let round = 0; round < 18; round++) {
      for (const arm of (round % 2 ? [1, 0] : [0, 1])) {
        const result = await replay(arm === 0 ? baseline : MeetingService, segments);
        expected ??= result.hash;
        assert.equal(result.hash, expected);
        if (round >= 5) measurements[arm].push(result);
      }
    }
    const [before, after] = measurements.map(results => ({
      ingestMedianMs: median(results.map(r => r.ingestMs)),
      throughStopMedianMs: median(results.map(r => r.throughStopMs))
    }));
    console.log(JSON.stringify({ count, before, after, sha256: expected }));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
