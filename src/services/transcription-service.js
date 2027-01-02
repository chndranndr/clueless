'use strict';

const WebSocket = require('ws');
const { randomUUID } = require('node:crypto');
const { logger } = require('../shared/logger');

const TRANSCRIPTION_URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
const TRANSCRIPTION_MODELS = Object.freeze([
  Object.freeze({ model: 'gpt-live-transcribe', delay: 'low' }),
  Object.freeze({ model: 'gpt-4o-transcribe' }),
  Object.freeze({ model: 'gpt-4o-mini-transcribe' })
]);
const SAMPLE_RATE = 24000;
const MAX_AUDIO_CHUNK_BYTES = 64 * 1024;
const MAX_BUFFERED_AUDIO_BYTES = 1024 * 1024;
const VAD_FRAME_SAMPLES = 480;
const VAD_RMS_THRESHOLD = 500;
const VAD_SILENCE_FRAMES = 35;
const FINAL_TRANSCRIPT_TIMEOUT_MS = 15000;

function validatePcmChunk(pcm) {
  if (!(pcm instanceof Uint8Array) || pcm.byteLength === 0 || pcm.byteLength > MAX_AUDIO_CHUNK_BYTES || pcm.byteLength % 2 !== 0) {
    throw new Error(`PCM chunk must be an even-length Uint8Array no larger than ${MAX_AUDIO_CHUNK_BYTES} bytes`);
  }
  return pcm;
}

function safeTranscriptionError(code = 'TRANSCRIPTION_FAILED') {
  const error = new Error(code === 'TRANSCRIPTION_AUTH'
    ? 'Live transcription could not authenticate. Check Pi OpenAI API-key authentication.'
    : 'Live transcription connection failed. Check network and OpenAI access.');
  error.code = code;
  error.retryable = code !== 'TRANSCRIPTION_AUTH';
  return error;
}

class RealtimeTranscriptionSession {
  constructor({ socket, onTranscript, onFailure, connectTimeoutMs = 15000, finalTimeoutMs = FINAL_TRANSCRIPT_TIMEOUT_MS, transcriptionModels = TRANSCRIPTION_MODELS }) {
    this.socket = socket;
    this.onTranscript = onTranscript;
    this.onFailure = onFailure;
    this.connectTimeoutMs = connectTimeoutMs;
    this.finalTimeoutMs = finalTimeoutMs;
    this.transcriptionModels = Array.isArray(transcriptionModels) && transcriptionModels.length > 0
      ? transcriptionModels
      : TRANSCRIPTION_MODELS;
    this.modelIndex = 0;
    this.ready = false;
    this.closing = false;
    this.failed = false;
    this.pendingTurns = [];
    this.turnsByItemId = new Map();
    this.finalWaiter = null;
    this.sampleCount = 0;
    this.frameStartSample = 0;
    this.frameSamples = 0;
    this.frameSquares = 0;
    this.speechStartSample = null;
    this.silenceFrames = 0;
    this.finishConnect = null;
  }

  sendSessionUpdate() {
    const transcription = this.transcriptionModels[this.modelIndex] || TRANSCRIPTION_MODELS[0];
    this.socket.send(JSON.stringify({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: SAMPLE_RATE },
            transcription: { ...transcription },
            turn_detection: null
          }
        }
      }
    }));
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.failBeforeReady('TRANSCRIPTION_FAILED'), this.connectTimeoutMs);
      timer.unref?.();
      this.finishConnect = (error) => {
        clearTimeout(timer);
        this.finishConnect = null;
        if (error) reject(error);
        else resolve();
      };
      this.socket.on('open', () => {
        if (this.closing) return;
        try {
          this.sendSessionUpdate();
        } catch {
          this.failBeforeReady('TRANSCRIPTION_FAILED');
        }
      });
      this.socket.on('unexpected-response', (_req, res) => {
        const status = Number(res?.statusCode) || 0;
        logger.warn('openai_realtime_unexpected_response', { status });
        const code = status === 401 || status === 403 ? 'TRANSCRIPTION_AUTH' : 'TRANSCRIPTION_FAILED';
        if (!this.ready) this.failBeforeReady(code);
        else this.fail(code);
      });
      this.socket.on('message', (data) => this.handleMessage(data));
      this.socket.on('error', () => {
        if (!this.ready) this.failBeforeReady('TRANSCRIPTION_FAILED');
        else this.fail('TRANSCRIPTION_FAILED');
      });
      this.socket.on('close', (code) => {
        if (!this.closing && !this.failed) {
          logger.warn('openai_realtime_closed', { code: Number(code) || 0, ready: this.ready });
          if (!this.ready) this.failBeforeReady('TRANSCRIPTION_FAILED');
          else this.fail('TRANSCRIPTION_FAILED');
        }
      });
    });
  }

  failBeforeReady(code) {
    if (this.finishConnect) this.finishConnect(safeTranscriptionError(code));
    this.terminateSocket();
  }

  fail(code) {
    if (this.failed || this.closing) return;
    this.failed = true;
    const error = safeTranscriptionError(code);
    if (this.finalWaiter) {
      clearTimeout(this.finalWaiter.timer);
      this.finalWaiter.reject(error);
      this.finalWaiter = null;
    }
    try {
      this.onFailure?.(error);
    } catch {
      // IPC subscribers cannot interrupt transport cleanup.
    }
    this.terminateSocket();
  }

  handleMessage(data) {
    if (this.closing || this.failed) return;
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      if (!this.ready) this.failBeforeReady('TRANSCRIPTION_FAILED');
      else this.fail('TRANSCRIPTION_FAILED');
      return;
    }
    if (event.type === 'session.updated') {
      if (!this.ready) {
        this.ready = true;
        this.finishConnect?.();
      }
      return;
    }
    if (event.type === 'error') {
      const errorCode = typeof event.error?.code === 'string' ? event.error.code : '';
      const errorType = typeof event.error?.type === 'string' ? event.error.type : '';
      const authFailure = errorCode === 'invalid_api_key' || errorCode === 'authentication_error' || errorType === 'authentication_error';
      logger.warn('openai_realtime_server_error', {
        code: errorCode || 'unknown',
        type: errorType || 'unknown',
        model: this.transcriptionModels[this.modelIndex]?.model || 'unknown',
        ready: this.ready
      });
      if (!this.ready && !authFailure && this.modelIndex + 1 < this.transcriptionModels.length && this.socket.readyState === 1) {
        this.modelIndex += 1;
        try {
          this.sendSessionUpdate();
          return;
        } catch {
          // Fall through to failBeforeReady below.
        }
      }
      if (!this.ready) this.failBeforeReady(authFailure ? 'TRANSCRIPTION_AUTH' : 'TRANSCRIPTION_FAILED');
      else this.fail(authFailure ? 'TRANSCRIPTION_AUTH' : 'TRANSCRIPTION_FAILED');
      return;
    }
    if (!this.ready) return;
    if (event.type === 'input_audio_buffer.committed') {
      this.bindTurn(event.item_id);
    } else if (event.type === 'conversation.item.input_audio_transcription.delta') {
      const turn = this.findTurn(event.item_id);
      if (turn && typeof event.delta === 'string' && event.delta) {
        turn.text += event.delta;
        this.emitTranscript(turn, false);
      }
    } else if (event.type === 'conversation.item.input_audio_transcription.completed') {
      const turn = this.findTurn(event.item_id);
      if (turn) {
        turn.text = typeof event.transcript === 'string' ? event.transcript : turn.text;
        this.emitTranscript(turn, true);
        this.removeTurn(turn);
      }
    }
  }

  bindTurn(itemId) {
    if (typeof itemId !== 'string' || !itemId || this.turnsByItemId.has(itemId)) return;
    const turn = this.pendingTurns.find((candidate) => !candidate.itemId);
    if (turn) {
      turn.itemId = itemId;
      this.turnsByItemId.set(itemId, turn);
    }
  }

  findTurn(itemId) {
    if (typeof itemId === 'string' && itemId) {
      const bound = this.turnsByItemId.get(itemId);
      if (bound) return bound;
      this.bindTurn(itemId);
      return this.turnsByItemId.get(itemId) || null;
    }
    return this.pendingTurns[0] || null;
  }

  emitTranscript(turn, final) {
    try {
      this.onTranscript?.({
        segmentId: turn.segmentId,
        timestampMs: turn.timestampMs,
        text: turn.text,
        final
      });
    } catch {
      // A closed renderer does not affect transcription finalization.
    }
  }

  removeTurn(turn) {
    const index = this.pendingTurns.indexOf(turn);
    if (index !== -1) this.pendingTurns.splice(index, 1);
    if (turn.itemId) this.turnsByItemId.delete(turn.itemId);
    if (this.pendingTurns.length === 0 && this.finalWaiter) {
      const waiter = this.finalWaiter;
      this.finalWaiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  send(event) {
    if (!this.ready || this.failed || this.closing || this.socket.readyState !== 1) {
      throw safeTranscriptionError();
    }
    this.socket.send(JSON.stringify(event));
  }

  append(pcm) {
    validatePcmChunk(pcm);
    if (this.socket.bufferedAmount > MAX_BUFFERED_AUDIO_BYTES) {
      this.fail('TRANSCRIPTION_FAILED');
      throw safeTranscriptionError();
    }
    this.send({ type: 'input_audio_buffer.append', audio: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64') });
    for (let offset = 0; offset < pcm.byteLength; offset += 2) {
      if (this.frameSamples === 0) this.frameStartSample = this.sampleCount;
      let sample = pcm[offset] | (pcm[offset + 1] << 8);
      if (sample > 32767) sample -= 65536;
      this.frameSquares += sample * sample;
      this.frameSamples += 1;
      this.sampleCount += 1;
      if (this.frameSamples === VAD_FRAME_SAMPLES) {
        this.processVadFrame();
        this.frameSamples = 0;
        this.frameSquares = 0;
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
    if (this.speechStartSample !== null && ++this.silenceFrames >= VAD_SILENCE_FRAMES) this.commitTurn();
  }

  commitTurn() {
    if (this.speechStartSample === null) return;
    const turn = {
      segmentId: `segment_${randomUUID().replaceAll('-', '')}`,
      timestampMs: Math.round(this.speechStartSample * 1000 / SAMPLE_RATE),
      itemId: null,
      text: ''
    };
    this.pendingTurns.push(turn);
    this.speechStartSample = null;
    this.silenceFrames = 0;
    try {
      this.send({ type: 'input_audio_buffer.commit' });
    } catch (error) {
      this.removeTurn(turn);
      throw error;
    }
  }

  waitForPendingFinals() {
    if (this.pendingTurns.length === 0) return Promise.resolve();
    if (this.finalWaiter) return this.finalWaiter.promise;
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const timer = setTimeout(() => {
      if (this.finalWaiter?.promise !== promise) return;
      this.finalWaiter = null;
      reject(safeTranscriptionError());
    }, this.finalTimeoutMs);
    this.finalWaiter = { promise, resolve, reject, timer };
    return promise;
  }

  async finish() {
    if (this.failed) throw safeTranscriptionError();
    if (!this.closing) {
      if (this.frameSamples) {
        this.processVadFrame();
        this.frameSamples = 0;
        this.frameSquares = 0;
      }
      this.commitTurn();
    }
    await this.waitForPendingFinals();
    this.close();
  }

  close() {
    if (this.closing) return;
    if (!this.ready) {
      this.failBeforeReady('TRANSCRIPTION_FAILED');
      return;
    }
    this.closing = true;
    if (this.socket.readyState === 1) {
      try {
        this.socket.close();
        const timer = setTimeout(() => this.terminateSocket(), 1000);
        timer.unref?.();
      } catch {
        this.terminateSocket();
      }
    } else {
      this.terminateSocket();
    }
  }

  terminateSocket() {
    try {
      this.socket.terminate?.();
      if (this.socket.readyState === 1) this.socket.close();
    } catch {
      // Cleanup is best effort after the transport has failed or been cancelled.
    }
    this.closing = true;
  }
}

class TranscriptionService {
  constructor(options = {}) {
    this.resolveApiKey = options.resolveApiKey || (async () => null);
    this.WebSocket = options.WebSocket || WebSocket;
    this.url = options.url || TRANSCRIPTION_URL;
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.finalTimeoutMs = options.finalTimeoutMs;
  }

  async resolveCredential() {
    try {
      const apiKey = await this.resolveApiKey();
      return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : '';
    } catch {
      throw safeTranscriptionError('TRANSCRIPTION_AUTH');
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
      const error = new Error('Configure an OpenAI API key in Pi authentication settings to enable live transcription.');
      error.code = 'TRANSCRIPTION_NOT_CONFIGURED';
      error.retryable = false;
      throw error;
    }
    let socket;
    try {
      socket = new this.WebSocket(this.url, { headers: { Authorization: `Bearer ${apiKey}` } });
    } catch {
      throw safeTranscriptionError();
    }
    const session = new RealtimeTranscriptionSession({
      socket,
      onTranscript,
      onFailure,
      connectTimeoutMs: this.connectTimeoutMs,
      finalTimeoutMs: this.finalTimeoutMs
    });
    onSession?.(session);
    await session.connect();
    return session;
  }
}

module.exports = {
  FINAL_TRANSCRIPT_TIMEOUT_MS,
  MAX_AUDIO_CHUNK_BYTES,
  SAMPLE_RATE,
  TRANSCRIPTION_MODELS,
  TRANSCRIPTION_URL,
  TranscriptionService,
  RealtimeTranscriptionSession,
  safeTranscriptionError,
  validatePcmChunk
};
