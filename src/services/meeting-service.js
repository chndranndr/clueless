'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { formatMeetingMarkdown, validateMeetingId } = require('./meeting-store');
const { SAMPLE_RATE, validatePcmChunk } = require('./transcription-service');

const SOURCES = new Set(['system-audio', 'microphone']);
const SUMMARY_SECTIONS = Object.freeze([
  ['Summary', 'summary'],
  ['Key Points', 'keyPoints'],
  ['Decisions', 'decisions'],
  ['Action Items', 'actionItems']
]);

function meetingError(code, message, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function createMeetingId() {
  return `meeting_${Date.now()}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function validateSource(source) {
  if (!SOURCES.has(source)) throw meetingError('INVALID_MEETING_SOURCE', 'Meeting source must be system-audio or microphone.');
  return source;
}

function parseSummary(text) {
  const input = String(text || '').replace(/\r\n?/g, '\n').trim();
  const matches = [...input.matchAll(/^## (Summary|Key Points|Decisions|Action Items)\s*$/gim)];
  if (matches.length !== SUMMARY_SECTIONS.length || SUMMARY_SECTIONS.some(([heading], index) => matches[index]?.[1].toLowerCase() !== heading.toLowerCase())) {
    throw meetingError('SUMMARY_FORMAT', 'The meeting summary did not contain the required sections.');
  }
  const summary = {};
  for (let index = 0; index < SUMMARY_SECTIONS.length; index += 1) {
    const [, key] = SUMMARY_SECTIONS[index];
    const start = matches[index].index + matches[index][0].length;
    const end = matches[index + 1]?.index ?? input.length;
    const sectionText = input.slice(start, end).trim();
    if (key === 'summary') {
      summary[key] = sectionText.replace(/^[-*+]\s+/gm, '').trim();
    } else {
      summary[key] = sectionText.split('\n')
        .map((line) => line.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim())
        .filter(Boolean);
    }
  }
  return summary;
}

function safeFailure(error, fallback = 'The meeting could not be completed.') {
  const code = /^[A-Z0-9_]{1,64}$/.test(error?.code || '') ? error.code : 'MEETING_FAILED';
  const message = typeof error?.message === 'string' && error.message.length <= 240
    ? error.message
    : fallback;
  return { code, message, retryable: error?.retryable === true };
}

function toMeetingError(error, fallback) {
  const failure = safeFailure(error, fallback);
  return meetingError(failure.code, failure.message, failure.retryable);
}
function transcriptionFailureMessage(provider) {
  if (provider === 'sherpa') {
    return 'Local English transcription failed. Try again or choose another transcription provider.';
  }
  if (provider === 'gemini') {
    return 'Gemini Live transcription connection failed. Check network and Gemini API access.';
  }
  if (provider === 'openai-whisper') {
    return 'OpenAI Whisper transcription request failed. Check network and OpenAI API access.';
  }
  return 'Live transcription connection failed. Check network and OpenAI access.';
}

class MeetingService {
  constructor(options = {}) {
    this.transcriptionProviders = {
      openai: options.transcriptionProviders?.openai || options.transcriptionService,
      'openai-whisper': options.transcriptionProviders?.['openai-whisper'],
      gemini: options.transcriptionProviders?.gemini,
      sherpa: options.transcriptionProviders?.sherpa
    };
    this.meetingStore = options.meetingStore;
    this.gateway = options.gateway;
    this.settingsStore = options.settingsStore;
    this.copilotService = options.copilotService || null;
    this.dialog = options.dialog;
    this.app = options.app;
    this.ownerWindow = options.ownerWindow || (() => null);
    this.active = null;
    this.listeners = new Set();
    const hasTranscriptionProvider = Boolean(
      this.transcriptionProviders.openai
      || this.transcriptionProviders['openai-whisper']
      || this.transcriptionProviders.gemini
      || this.transcriptionProviders.sherpa
    );
    if (!hasTranscriptionProvider || !this.meetingStore || !this.gateway || !this.settingsStore) {
      throw new Error('MeetingService requires transcription, storage, settings, and Pi services');
    }
  }

  selectedTranscriptionProvider() {
    const settings = this.settingsStore.getPublicSettings();
    let provider;
    if (settings.meetingTranscriptionProvider === 'sherpa') {
      provider = 'sherpa';
    } else if (settings.meetingTranscriptionProvider === 'gemini') {
      provider = 'gemini';
    } else if (settings.meetingTranscriptionProvider === 'openai-whisper') {
      provider = 'openai-whisper';
    } else if (settings.provider === 'gemini' && this.transcriptionProviders.gemini) {
      provider = 'gemini';
    } else {
      provider = 'openai';
    }
    const service = this.transcriptionProviders[provider];
    if (!service) throw meetingError('TRANSCRIPTION_PROVIDER_UNAVAILABLE', 'The selected transcription provider is unavailable.');
    return { provider, service };
  }

  async getStatus() {
    const { service } = this.selectedTranscriptionProvider();
    return typeof service.getStatus === 'function'
      ? service.getStatus()
      : { transcriptionConfigured: await service.isConfigured() };
  }

  async downloadSherpaModel(onProgress) {
    if (this.active) throw meetingError('MEETING_BUSY', 'The local model cannot be downloaded during a meeting.');
    if (this.settingsStore.getPublicSettings().meetingTranscriptionProvider !== 'sherpa') {
      throw meetingError('TRANSCRIPTION_PROVIDER_NOT_SELECTED', 'Select Sherpa before downloading its local English model.');
    }
    const sherpa = this.transcriptionProviders.sherpa;
    if (typeof sherpa?.downloadModel !== 'function') {
      throw meetingError('TRANSCRIPTION_PROVIDER_UNAVAILABLE', 'The local English transcription model is unavailable.');
    }
    return sherpa.downloadModel(onProgress);
  }

  onEvent(listener) {
    if (typeof listener !== 'function') throw new TypeError('Meeting event listener must be a function');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A renderer closing cannot interrupt recording or finalization.
      }
    }
  }

  async startMeeting(payload = {}) {
    const source = validateSource(payload.source);
    if (this.active) throw meetingError('MEETING_BUSY', 'Another meeting is already active.');
    const selected = this.selectedTranscriptionProvider();
    const active = {
      meetingId: createMeetingId(),
      source,
      transcriptionProvider: selected.provider,
      transcriptionService: selected.service,
      state: 'checking-provider',
      transcription: null,
      startedAt: null,
      audioSamples: 0,
      lastProgressMs: 0,
      transcript: [],
      segmentById: new Map(),
      latestTranscriptMs: -Infinity,
      cancelled: false
    };
    this.active = active;
    try {
      if (!(await active.transcriptionService.isConfigured())) {
        const message = active.transcriptionProvider === 'sherpa'
          ? 'Download the local English transcription model before starting a meeting.'
          : active.transcriptionProvider === 'gemini'
            ? 'Configure a Gemini API key in Pi authentication settings to enable Gemini Live transcription.'
            : active.transcriptionProvider === 'openai-whisper'
              ? 'Configure an OpenAI API key in Pi authentication settings to enable OpenAI Whisper transcription.'
              : 'Configure an OpenAI API key in Pi authentication settings to enable live transcription.';
        throw meetingError('TRANSCRIPTION_NOT_CONFIGURED', message);
      }
      if (this.active !== active || active.cancelled) throw meetingError('MEETING_CANCELLED', 'Meeting capture was cancelled.');
      active.state = 'awaiting-capture';
      return { meetingId: active.meetingId, source };
    } catch (error) {
      if (this.active === active) this.active = null;
      throw error;
    }
  }

  requireActive(meetingId) {
    validateMeetingId(meetingId);
    if (!this.active || this.active.meetingId !== meetingId) {
      throw meetingError('MEETING_NOT_ACTIVE', 'Meeting is not active.');
    }
    return this.active;
  }

  async beginMeetingCapture({ meetingId } = {}) {
    const active = this.requireActive(meetingId);
    if (active.state !== 'awaiting-capture') throw meetingError('MEETING_STATE', 'Meeting capture cannot be started in its current state.');
    active.state = 'connecting';
    try {
      const transcription = await active.transcriptionService.open({
        onSession: (session) => { active.transcription = session; },
        onTranscript: (segment) => this.receiveTranscript(active, segment),
        onFailure: (error) => this.failActive(active, error)
      });
      if (active.cancelled || this.active !== active) {
        transcription.close();
        throw meetingError('MEETING_CANCELLED', 'Meeting capture was cancelled.');
      }
      if (active.state === 'failed') {
        throw meetingError('TRANSCRIPTION_FAILED', transcriptionFailureMessage(active.transcriptionProvider), true);
      }
      active.transcription = transcription;
      active.startedAt = Date.now();
      active.state = 'recording';
      this.copilotService?.startSession?.(active.meetingId);
      this.emit({ meetingId: active.meetingId, type: 'recording', startedAt: active.startedAt });
      return { startedAt: active.startedAt };
    } catch (error) {
      if (active.cancelled || this.active !== active) throw meetingError('MEETING_CANCELLED', 'Meeting capture was cancelled.');
      this.failActive(active, error, false);
      throw toMeetingError(error, transcriptionFailureMessage(active.transcriptionProvider));
    }
  }

  receiveTranscript(active, segment) {
    if (this.active !== active || active.cancelled || !segment || typeof segment.segmentId !== 'string') return;
    const transcriptEvent = {
      meetingId: active.meetingId,
      type: 'transcript',
      segmentId: segment.segmentId,
      timestampMs: Math.max(0, Math.round(segment.timestampMs)),
      text: typeof segment.text === 'string' ? segment.text : '',
      final: Boolean(segment.final)
    };
    if (transcriptEvent.final && transcriptEvent.text.trim()) {
      const { segmentId, timestampMs, text } = transcriptEvent;
      const existing = active.segmentById.get(segmentId);
      if (existing) {
        existing.timestampMs = timestampMs;
        existing.text = text;
      } else {
        const saved = { segmentId, timestampMs, text };
        active.transcript.push(saved);
        active.segmentById.set(segmentId, saved);
      }
      // Ordinary finals arrive chronologically. Corrections and late arrivals
      // retain the existing stable timestamp order, including ties.
      if (existing || !(timestampMs >= active.latestTranscriptMs)) {
        active.transcript.sort((a, b) => a.timestampMs - b.timestampMs);
      }
      active.latestTranscriptMs = Math.max(active.latestTranscriptMs, timestampMs);
    }
    this.emit(transcriptEvent);
    if (transcriptEvent.final && transcriptEvent.text.trim()) {
      this.copilotService?.onTranscriptSegment?.(
        active.meetingId,
        transcriptEvent,
        (copilotEvent) => {
          if (this.active === active && !active.cancelled) this.emit(copilotEvent);
        }
      );
    }
  }

  failActive(active, error, close = true) {
    if (this.active !== active || active.state === 'failed' || active.state === 'stopping' || active.cancelled) return;
    active.state = 'failed';
    const failure = safeFailure(error, transcriptionFailureMessage(active.transcriptionProvider));
    if (close) active.transcription?.close();
    this.emit({ meetingId: active.meetingId, type: 'failed', error: failure });
  }

  async appendMeetingAudio({ meetingId, pcm } = {}) {
    const active = this.requireActive(meetingId);
    if (active.state !== 'recording') throw meetingError('MEETING_STATE', 'Meeting is not recording.');
    validatePcmChunk(pcm);
    try {
      active.transcription.append(pcm);
    } catch (error) {
      this.failActive(active, error);
      throw toMeetingError(error, transcriptionFailureMessage(active.transcriptionProvider));
    }
    active.audioSamples += pcm.byteLength / 2;
    const durationMs = Math.floor(active.audioSamples * 1000 / SAMPLE_RATE);
    if (durationMs - active.lastProgressMs >= 1000) {
      active.lastProgressMs = durationMs;
      this.emit({ meetingId: active.meetingId, type: 'progress', durationMs });
    }
    return { accepted: true };
  }

  async summarize(active, meeting) {
    const settings = this.settingsStore.getPublicSettings();
    const transcript = meeting.transcript.map((segment) => `[${segment.timestampMs} ms] ${segment.text}`).join('\n');
    const request = {
      requestId: `summary_${active.meetingId}`,
      sessionId: active.meetingId,
      source: 'text',
      text: 'Summarize the meeting transcript concisely. Return only four Markdown sections, in this exact order: ## Summary, ## Key Points, ## Decisions, ## Action Items. Use brief prose for Summary and concise bullet lists for the other sections. Do not invent details; leave a section empty when the transcript contains none.',
      contextText: `Timestamped transcript:\n${transcript || '(No transcript was recognized.)'}`,
      contextPolicy: 'none',
      provider: settings.provider,
      model: settings.model,
      reasoningLevel: settings.reasoningLevel,
      skill: 'general',
      language: 'auto',
      systemPrompt: 'You faithfully summarize meeting transcripts. Distinguish decisions from proposed actions. Never invent owners, deadlines, or decisions.'
    };
    await this.gateway.waitForIdle?.();
    let output = '';
    const events = await this.gateway.executeRequest(request, (event) => {
      if (event.type === 'delta') output += event.delta || '';
    });
    const terminal = events[events.length - 1];
    if (terminal?.type !== 'completed') {
      throw meetingError('SUMMARY_FAILED', 'Pi could not summarize the meeting. The transcript was saved.');
    }
    return parseSummary(output);
  }

  createMeetingRecord(active, copilotSnapshot = null) {
    const translations = copilotSnapshot?.translations;
    const record = {
      meetingId: active.meetingId,
      source: active.source,
      startedAt: active.startedAt,
      endedAt: Date.now(),
      transcriptionProvider: active.transcriptionProvider,
      durationMs: Math.floor(active.audioSamples * 1000 / SAMPLE_RATE),
      transcript: active.transcript.map((segment) => {
        const translationEn = translations?.get?.(segment.segmentId);
        return translationEn ? { ...segment, translationEn } : { ...segment };
      }),
      summary: null
    };
    if (copilotSnapshot?.glossary?.length) {
      record.glossary = copilotSnapshot.glossary.map((entry) => ({ ...entry }));
    }
    if (copilotSnapshot?.rollingSummary) {
      record.rollingSummary = copilotSnapshot.rollingSummary;
    }
    return record;
  }

  async persistFailedMeeting(active, meeting, error, fallback) {
    meeting.summaryError = safeFailure(error, fallback);
    try {
      await this.meetingStore.save(meeting);
    } catch {
      const saveError = meetingError('MEETING_SAVE_FAILED', 'Meeting transcript could not be saved locally.');
      if (this.active === active) this.active = null;
      this.emit({ meetingId: meeting.meetingId, type: 'failed', error: safeFailure(saveError), persisted: false });
      return { persisted: false, error: saveError };
    }
    if (this.active === active) this.active = null;
    this.emit({ meetingId: meeting.meetingId, type: 'failed', error: meeting.summaryError, persisted: true });
    return { persisted: true, error };
  }

  async stopMeeting({ meetingId } = {}) {
    const active = this.requireActive(meetingId);
    if (active.state !== 'recording') throw meetingError('MEETING_STATE', 'Meeting is not recording.');
    active.state = 'stopping';
    try {
      await active.transcription.finish();
      active.transcription = null;
    } catch (error) {
      active.transcription = null;
      const copilotSnapshot = this.copilotService?.stopSession?.(active.meetingId) || null;
      if (active.cancelled || this.active !== active) throw toMeetingError(error, transcriptionFailureMessage(active.transcriptionProvider));
      const persisted = await this.persistFailedMeeting(
        active,
        this.createMeetingRecord(active, copilotSnapshot),
        error,
        transcriptionFailureMessage(active.transcriptionProvider)
      );
      throw persisted.persisted
        ? toMeetingError(error, transcriptionFailureMessage(active.transcriptionProvider))
        : persisted.error;
    }
    const copilotSnapshot = this.copilotService?.stopSession?.(active.meetingId) || null;
    const meeting = this.createMeetingRecord(active, copilotSnapshot);
    active.state = 'summarizing';
    this.emit({ meetingId: active.meetingId, type: 'summarizing' });
    try {
      meeting.summary = await this.summarize(active, meeting);
    } catch (error) {
      if (active.cancelled || this.active !== active) throw toMeetingError(error, 'Pi could not summarize the meeting.');
      const persisted = await this.persistFailedMeeting(
        active,
        meeting,
        error,
        'Pi could not summarize the meeting. The transcript was saved.'
      );
      if (!persisted.persisted) throw persisted.error;
      throw meetingError('SUMMARY_FAILED', 'Pi could not summarize the meeting. The transcript was saved.');
    }
    try {
      await this.meetingStore.save(meeting);
    } catch {
      const error = meetingError('MEETING_SAVE_FAILED', 'Meeting could not be saved locally.');
      if (this.active === active) this.active = null;
      this.emit({ meetingId: meeting.meetingId, type: 'failed', error: safeFailure(error), persisted: false });
      throw error;
    }
    this.active = null;
    this.emit({ meetingId: meeting.meetingId, type: 'completed', meeting });
    return { meeting };
  }

  async cancelMeeting({ meetingId } = {}) {
    const active = this.requireActive(meetingId);
    if (['stopping', 'summarizing'].includes(active.state)) {
      throw meetingError('MEETING_STATE', 'A meeting cannot be cancelled after finalization starts.');
    }
    active.cancelled = true;
    this.copilotService?.cancelSession?.(active.meetingId);
    active.transcription?.close();
    this.active = null;
    return { cancelled: true };
  }

  async exportMeeting({ meetingId } = {}) {
    validateMeetingId(meetingId);
    const meeting = await this.meetingStore.get(meetingId);
    if (!meeting) throw meetingError('MEETING_NOT_FOUND', 'The finished meeting was not found.');
    if (!this.dialog?.showSaveDialog) throw meetingError('EXPORT_UNAVAILABLE', 'Markdown export is unavailable.');
    const defaultDirectory = this.app?.getPath?.('documents') || this.app?.getPath?.('home') || process.cwd();
    const options = {
      title: 'Export meeting notes',
      defaultPath: path.join(defaultDirectory, `${meeting.meetingId}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    };
    const owner = this.ownerWindow?.();
    const result = owner
      ? await this.dialog.showSaveDialog(owner, options)
      : await this.dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { saved: false, cancelled: true };
    await fs.writeFile(result.filePath, formatMeetingMarkdown(meeting), 'utf8');
    return { saved: true };
  }

  cleanup() {
    const active = this.active;
    if (active) {
      active.cancelled = true;
      this.copilotService?.cancelSession?.(active.meetingId);
      active.transcription?.close();
      this.active = null;
    }
    this.copilotService?.cleanup?.();
    this.listeners.clear();
  }
}

module.exports = { MeetingService, SUMMARY_SECTIONS, createMeetingId, meetingError, parseSummary, safeFailure, validateSource };
