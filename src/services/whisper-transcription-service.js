'use strict';

const { randomUUID } = require('node:crypto');
const { SAMPLE_RATE, validatePcmChunk } = require('./transcription-service');

const WHISPER_TRANSCRIPTIONS_URL = 'https://api.openai.com/v1/audio/transcriptions';
const WHISPER_MODEL = 'whisper-1';
const VAD_FRAME_SAMPLES = 480;
const VAD_RMS_THRESHOLD = 500;
const VAD_SILENCE_FRAMES = 35;
const MIN_UTTERANCE_SAMPLES = Math.floor(SAMPLE_RATE * 0.35);
const MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 20;
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

function safeWhisperError(code = 'TRANSCRIPTION_FAILED') {
  const error = new Error(code === 'TRANSCRIPTION_AUTH'
    ? 'OpenAI Whisper could not authenticate. Check Pi OpenAI API-key authentication.'
    : 'OpenAI Whisper transcription request failed. Check network and OpenAI API access.');
  error.code = code;
  error.retryable = code !== 'TRANSCRIPTION_AUTH';
  return error;
}

function encodeWavPcm16(chunks, sampleRate = SAMPLE_RATE) {
  const pcmBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const buffer = Buffer.alloc(44 + pcmBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + pcmBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM format chunk size
  buffer.writeUInt16LE(1, 20); // PCM linear quantization
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate (sampleRate * channels * bytesPerSample)
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(pcmBytes, 40);
  let offset = 44;
  for (const chunk of chunks) {
    Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(buffer, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

class WhisperTranscriptionSession {
  constructor(options = {}) {
    this.apiKey = options.apiKey;
    this.url = options.url || WHISPER_TRANSCRIPTIONS_URL;
    this.model = options.model || WHISPER_MODEL;
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.requestTimeoutMs = options.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
    this.onTranscript = options.onTranscript;
    this.onFailure = options.onFailure;

    this.closing = false;
    this.failed = false;
    this.abortController = new AbortController();
    this.sampleCount = 0;
    this.frameStartSample = 0;
    this.frameSamples = 0;
    this.frameSquares = 0;
    this.speechStartSample = null;
    this.silenceFrames = 0;
    this.utteranceChunks = [];
    this.utteranceSamples = 0;
    this.inFlight = new Set();
    this.lastFailure = null;
  }

  append(pcm) {
    validatePcmChunk(pcm);
    if (this.closing || this.failed) throw safeWhisperError();

    const copy = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let wasVoiced = this.speechStartSample !== null;

    for (let offset = 0; offset < copy.byteLength; offset += 2) {
      if (this.frameSamples === 0) this.frameStartSample = this.sampleCount;
      let sample = copy[offset] | (copy[offset + 1] << 8);
      if (sample > 32767) sample -= 65536;
      this.frameSquares += sample * sample;
      this.frameSamples += 1;
      this.sampleCount += 1;
      if (this.frameSamples === VAD_FRAME_SAMPLES) {
        this.processVadFrame();
        this.frameSamples = 0;
        this.frameSquares = 0;
        if (this.speechStartSample !== null) wasVoiced = true;
      }
    }

    if (wasVoiced || this.speechStartSample !== null) {
      this.utteranceChunks.push(copy);
      this.utteranceSamples += copy.byteLength / 2;
      if (this.utteranceSamples >= MAX_UTTERANCE_SAMPLES) {
        this.flushUtterance();
      }
    }
  }

  processVadFrame() {
    const voiced = Math.sqrt(this.frameSquares / this.frameSamples) >= VAD_RMS_THRESHOLD;
    if (voiced) {
      if (this.speechStartSample === null) this.speechStartSample = this.frameStartSample;
      this.silenceFrames = 0;
      return;
    }
    if (this.speechStartSample !== null && ++this.silenceFrames >= VAD_SILENCE_FRAMES) {
      this.flushUtterance();
    }
  }

  flushUtterance() {
    if (this.speechStartSample === null && this.utteranceChunks.length === 0) return;
    const startSample = this.speechStartSample ?? Math.max(0, this.sampleCount - this.utteranceSamples);
    const chunks = this.utteranceChunks;
    const totalSamples = this.utteranceSamples;

    this.speechStartSample = null;
    this.silenceFrames = 0;
    this.utteranceChunks = [];
    this.utteranceSamples = 0;

    if (!chunks.length || totalSamples < MIN_UTTERANCE_SAMPLES) return;

    const segmentId = `segment_${randomUUID().replaceAll('-', '')}`;
    const timestampMs = Math.round(startSample * 1000 / SAMPLE_RATE);
    const wavBuffer = encodeWavPcm16(chunks, SAMPLE_RATE);
    const task = this.transcribeWav(segmentId, timestampMs, wavBuffer);
    this.inFlight.add(task);
    task.finally(() => this.inFlight.delete(task));
  }

  async transcribeWav(segmentId, timestampMs, wavBuffer) {
    if (this.closing || this.failed || this.abortController.signal.aborted) return;
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([this.abortController.signal, timeoutSignal])
      : this.abortController.signal;

    const formData = new FormData();
    formData.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), `${segmentId}.wav`);
    formData.append('model', this.model);

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json'
        },
        body: formData,
        signal
      });
      if (this.closing || this.failed) return;
      if (response.status === 401 || response.status === 403) {
        this.fail('TRANSCRIPTION_AUTH');
        return;
      }
      if (!response.ok) {
        this.fail('TRANSCRIPTION_FAILED');
        return;
      }
      const payload = await response.json();
      const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
      if (text && !this.closing && !this.failed) {
        try {
          this.onTranscript?.({
            segmentId,
            timestampMs,
            text,
            final: true
          });
        } catch {
          // Closed renderer does not interrupt transcription.
        }
      }
    } catch (error) {
      if (this.closing || this.abortController.signal.aborted || error?.name === 'AbortError') return;
      this.fail('TRANSCRIPTION_FAILED');
    }
  }

  fail(code) {
    if (this.failed || this.closing) return;
    this.failed = true;
    const error = safeWhisperError(code);
    this.lastFailure = error;
    try { this.abortController.abort(); } catch {}
    try {
      this.onFailure?.(error);
    } catch {
      // IPC subscribers cannot interrupt transport cleanup.
    }
  }

  async finish() {
    if (this.failed) throw this.lastFailure || safeWhisperError();
    if (!this.closing) {
      if (this.frameSamples) {
        this.processVadFrame();
        this.frameSamples = 0;
        this.frameSquares = 0;
      }
      this.flushUtterance();
    }
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
    if (this.failed) throw this.lastFailure || safeWhisperError();
    this.close();
  }

  close() {
    if (this.closing) return;
    this.closing = true;
    this.utteranceChunks = [];
    this.utteranceSamples = 0;
    try { this.abortController.abort(); } catch {}
  }
}

class WhisperTranscriptionService {
  constructor(options = {}) {
    this.resolveApiKey = options.resolveApiKey || (async () => null);
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.url = options.url || WHISPER_TRANSCRIPTIONS_URL;
    this.model = options.model || WHISPER_MODEL;
    this.requestTimeoutMs = options.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async resolveCredential() {
    try {
      const apiKey = await this.resolveApiKey();
      return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : '';
    } catch {
      throw safeWhisperError('TRANSCRIPTION_AUTH');
    }
  }

  async isConfigured() {
    try {
      return Boolean(await this.resolveCredential());
    } catch {
      return false;
    }
  }

  async getStatus() {
    return { transcriptionConfigured: await this.isConfigured() };
  }

  async open({ onSession, onTranscript, onFailure } = {}) {
    const apiKey = await this.resolveCredential();
    if (!apiKey) {
      const error = new Error('Configure an OpenAI API key in Pi authentication settings to enable OpenAI Whisper transcription.');
      error.code = 'TRANSCRIPTION_NOT_CONFIGURED';
      error.retryable = false;
      throw error;
    }
    const session = new WhisperTranscriptionSession({
      apiKey,
      url: this.url,
      model: this.model,
      fetch: this.fetchImpl,
      requestTimeoutMs: this.requestTimeoutMs,
      onTranscript,
      onFailure
    });
    onSession?.(session);
    return session;
  }
}

module.exports = {
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_UTTERANCE_SAMPLES,
  MIN_UTTERANCE_SAMPLES,
  WHISPER_MODEL,
  WHISPER_TRANSCRIPTIONS_URL,
  WhisperTranscriptionService,
  WhisperTranscriptionSession,
  encodeWavPcm16,
  safeWhisperError
};
