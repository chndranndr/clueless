'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveUserDataPath } = require('./settings-store');

const MEETING_ID = /^meeting_\d+_[a-z0-9]+$/;

function validateMeetingId(meetingId) {
  if (typeof meetingId !== 'string' || !MEETING_ID.test(meetingId)) {
    throw new Error('Invalid meetingId');
  }
  return meetingId;
}

function formatTimestamp(timestampMs, includeMilliseconds = true) {
  const hours = Math.floor(timestampMs / 3600000);
  const minutes = Math.floor((timestampMs % 3600000) / 60000);
  const seconds = Math.floor((timestampMs % 60000) / 1000);
  const millis = timestampMs % 1000;
  const clock = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return includeMilliseconds ? `${clock}.${String(millis).padStart(3, '0')}` : clock;
}

function formatMeetingMarkdown(meeting) {
  const transcriptionLabel = meeting.transcriptionProvider === 'sherpa'
    ? 'Sherpa local (English only)'
    : meeting.transcriptionProvider === 'gemini'
      ? 'Gemini Live'
      : meeting.transcriptionProvider === 'openai-whisper'
        ? 'OpenAI Whisper (whisper-1)'
        : 'OpenAI Realtime';
  const lines = [
    '# Meeting',
    '',
    `- Meeting ID: ${meeting.meetingId}`,
    `- Source: ${meeting.source === 'system-audio' ? 'System audio' : 'Microphone'}`,
    `- Transcription: ${transcriptionLabel}`,
    `- Started: ${new Date(meeting.startedAt).toISOString()}`,
    `- Ended: ${new Date(meeting.endedAt).toISOString()}`,
    `- Duration: ${formatTimestamp(meeting.durationMs)}`,
    '',
    '## Summary',
    '',
    meeting.summary?.summary || '',
    '',
    '## Key Points',
    ''
  ];
  for (const item of meeting.summary?.keyPoints || []) lines.push(`- ${item}`);
  lines.push('', '## Decisions', '');
  for (const item of meeting.summary?.decisions || []) lines.push(`- ${item}`);
  lines.push('', '## Action Items', '');
  for (const item of meeting.summary?.actionItems || []) lines.push(`- ${item}`);
  if (meeting.summaryError) {
    lines.push(
      '',
      '## Summary Error',
      '',
      `- Code: ${meeting.summaryError.code}`,
      `- Message: ${meeting.summaryError.message}`,
      `- Retryable: ${meeting.summaryError.retryable}`
    );
  }
  if (Array.isArray(meeting.glossary) && meeting.glossary.length > 0) {
    lines.push('', '## Glossary', '');
    for (const entry of meeting.glossary) {
      lines.push(`- **${entry.term}**: ${entry.definition}`);
    }
  }
  lines.push('', '## Transcript', '');
  for (const segment of meeting.transcript) {
    lines.push(`${formatTimestamp(segment.timestampMs, false)} ${segment.text}`);
    if (segment.translationEn) {
      lines.push(`  [EN] ${segment.translationEn}`);
    }
  }
  if (meeting.transcript.length === 0) lines.push('- No transcript segments.');
  lines.push('');
  return lines.join('\n');
}

class MeetingStore {
  constructor(options = {}) {
    const userDataPath = options.userDataPath || resolveUserDataPath();
    this.directoryPath = path.resolve(options.directoryPath || path.join(userDataPath, 'meetings'));
  }

  filePath(meetingId) {
    return path.join(this.directoryPath, `${validateMeetingId(meetingId)}.json`);
  }

  async save(meeting) {
    const filePath = this.filePath(meeting?.meetingId);
    await fs.mkdir(this.directoryPath, { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const data = `${JSON.stringify(meeting, null, 2)}\n`;
    try {
      await fs.writeFile(tempPath, data, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await fs.rename(tempPath, filePath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
    return meeting;
  }

  async get(meetingId) {
    try {
      return JSON.parse(await fs.readFile(this.filePath(meetingId), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
}

module.exports = { MEETING_ID, MeetingStore, formatMeetingMarkdown, formatTimestamp, validateMeetingId };
