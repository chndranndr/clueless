'use strict';

const WebSocket = require('ws');
const { randomUUID } = require('node:crypto');
const {
  FINAL_TRANSCRIPT_TIMEOUT_MS,
  SAMPLE_RATE,
  validatePcmChunk
} = require('./transcription-service');

const GEMINI_LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const GEMINI_LIVE_MODEL = 'models/gemini-2.5-flash-native-audio-preview-12-2025';
const GEMINI_INPUT_SAMPLE_RATE = 16000;
const MAX_BUFFERED_AUDIO_BYTES = 1024 * 1024;
const VAD_FRAME_SAMPLES = 480;
const VAD_RMS_THRESHOLD = 500;
const VAD_SILENCE_FRAMES = 35;

function safeGeminiTranscriptionError(code = 'TRANSCRIPTION_FAILED') {
  const messages = {
    TRANSCRIPTION_AUTH: 'Gemini Live transcription could not authenticate. Check Pi Gemini API-key authentication.',
    TRANSCRIPTION_NOT_CONFIGURED: 'Configure a Gemini API key in Pi authentication settings to enable Gemini Live transcription.',
    TRANSCRIPTION_FAILED: 'Gemini Live transcription connection failed. Check network and Gemini API access.'
  };
  const error = new Error(messages[code] || messages.TRANSCRIPTION_FAILED);
  error.code = code;
  error.retryable = code !== 'TRANSCRIPTION_AUTH' && code !== 'TRANSCRIPTION_NOT_CONFIGURED';
  return error;
}

function clampPcm16(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-32768, Math.min(32767, Math.round(value)));
}

function resamplePcm24kTo16k(pcm, state) {
  const inputSamples = pcm.byteLength / 2;
  if (!inputSamples) return new Uint8Array(0);
  const inputView = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const sampleAt = (index) => inputView.getInt16(index * 2, true);
  const step = SAMPLE_RATE / GEMINI_INPUT_SAMPLE_RATE;
  const output = new Uint8Array((Math.ceil(inputSamples / step) + 2) * 2);
  const outputView = new DataView(output.buffer);
  let position = state.resamplePosition;
  let outputSamples = 0;

  while (position < inputSamples) {
    const base = Math.floor(position);
    if (base + 1 >= inputSamples) break;
    const fraction = position - base;
    const left = base < 0 ? state.previousSample : sampleAt(base);
    const right = base < 0 ? sampleAt(0) : sampleAt(base + 1);
    if (left === null || left === undefined) {
      position += step;
      continue;
    }
    outputView.setInt16(outputSamples * 2, clampPcm16(left + (right - left) * fraction), true);
    outputSamples += 1;
    position += step;
  }

  state.resamplePosition = position - inputSamples;
  state.previousSample = sampleAt(inputSamples - 1);
  return output.subarray(0, outputSamples * 2);
}

class GeminiLiveTranscriptionSession {
  constructor({
    socket,
    model = GEMINI_LIVE_MODEL,
    onTranscript,
    onFailure,
    connectTimeoutMs = 15000,
    finalTimeoutMs = FINAL_TRANSCRIPT_TIMEOUT_MS
  }) {
    this.socket = socket;
    this.model = model;
    this.onTranscript = onTranscript;
    this.onFailure = onFailure;
    this.connectTimeoutMs = connectTimeoutMs;
    this.finalTimeoutMs = finalTimeoutMs;
    this.ready = false;
    this.closing = false;
    this.failed = false;
    this.pendingTurns = [];
    this.finalWaiter = null;
    this.sampleCount = 0;
    this.frameStartSample = 0;
    this.frameSamples = 0;
    this.frameSquares = 0;
    this.inSpeech = false;
    this.silenceFrames = 0;
    this.resampleState = { resamplePosition: 0, previousSample: null };
    this.finishConnect = null;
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
          this.socket.send(JSON.stringify({
            setup: {
              model: this.model,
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
          }));
        } catch {
          this.failBeforeReady('TRANSCRIPTION_FAILED');
        }
      });
      this.socket.on('message', (data) => this.handleMessage(data));
      this.socket.on('unexpected-response', (_req, res) => {
        const authFailure = res?.statusCode === 401 || res?.statusCode === 403;
        const code = authFailure ? 'TRANSCRIPTION_AUTH' : 'TRANSCRIPTION_FAILED';
        if (!this.ready) this.failBeforeReady(code);
        else this.fail(code);
      });
      this.socket.on('error', () => {
        if (!this.ready) this.failBeforeReady('TRANSCRIPTION_FAILED');
        else this.fail('TRANSCRIPTION_FAILED');
      });
      this.socket.on('close', (closeCode, reason) => {
        if (!this.closing && !this.failed) {
          const reasonText = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason || '');
          const authFailure = closeCode === 1008
            || closeCode === 4001
            || closeCode === 4003
            || /api[_ -]?key|unauthenticated|permission|unauthorized/i.test(reasonText);
          const code = authFailure ? 'TRANSCRIPTION_AUTH' : 'TRANSCRIPTION_FAILED';
          if (!this.ready) this.failBeforeReady(code);
          else this.fail(code);
        }
      });
    });
  }

  failBeforeReady(code) {
    if (this.finishConnect) this.finishConnect(safeGeminiTranscriptionError(code));
    this.terminateSocket();
  }

  fail(code) {
    if (this.failed || this.closing) return;
    this.failed = true;
    const error = safeGeminiTranscriptionError(code);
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
      const raw = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      event = JSON.parse(raw);
    } catch {
      if (!this.ready) this.failBeforeReady('TRANSCRIPTION_FAILED');
      else this.fail('TRANSCRIPTION_FAILED');
      return;
    }
    if (event.setupComplete !== undefined) {
      if (!this.ready) {
        this.ready = true;
        this.finishConnect?.();
      }
      return;
    }
    if (event.error) {
      const status = String(event.error.status || '');
      const code = Number(event.error.code);
      const authFailure = code === 401
        || code === 403
        || status === 'UNAUTHENTICATED'
        || status === 'PERMISSION_DENIED';
      const errorCode = authFailure ? 'TRANSCRIPTION_AUTH' : 'TRANSCRIPTION_FAILED';
      if (!this.ready) this.failBeforeReady(errorCode);
      else this.fail(errorCode);
      return;
    }
    if (!this.ready) return;

    const serverContent = event.serverContent;
    if (!serverContent || typeof serverContent !== 'object') return;

    const inputTranscription = serverContent.inputTranscription;
    if (inputTranscription && typeof inputTranscription.text === 'string' && inputTranscription.text) {
      const turn = this.getOrCreateActiveTurn();
      turn.text += inputTranscription.text;
      const trimmed = turn.text.trim();
      if (trimmed) {
        this.emitTranscript(turn, trimmed, false);
      }
    }

    if (inputTranscription?.finished === true || serverContent.turnComplete === true) {
      this.finalizeNextTurn();
    }
  }

  getOrCreateActiveTurn() {
    if (this.pendingTurns.length > 0) return this.pendingTurns[0];
    const turn = {
      segmentId: `segment_${randomUUID().replaceAll('-', '')}`,
      timestampMs: Math.round(this.sampleCount * 1000 / SAMPLE_RATE),
      text: '',
      ended: false
    };
    this.pendingTurns.push(turn);
    return turn;
  }

  finalizeNextTurn() {
    const turn = this.pendingTurns.shift();
    if (turn) {
      const trimmed = turn.text.trim();
      if (trimmed) {
        this.emitTranscript(turn, trimmed, true);
      }
    }
    if (this.pendingTurns.length === 0 && this.finalWaiter) {
      const waiter = this.finalWaiter;
      this.finalWaiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  emitTranscript(turn, text, final) {
    try {
      this.onTranscript?.({
        segmentId: turn.segmentId,
        timestampMs: turn.timestampMs,
        text,
        final
      });
    } catch {
      // A closed renderer does not affect transcription finalization.
    }
  }

  send(event) {
    if (!this.ready || this.failed || this.closing || this.socket.readyState !== 1) {
      throw safeGeminiTranscriptionError();
    }
    this.socket.send(JSON.stringify(event));
  }

  startSpeechTurn(startSample) {
    this.inSpeech = true;
    this.silenceFrames = 0;
    const turn = {
      segmentId: `segment_${randomUUID().replaceAll('-', '')}`,
      timestampMs: Math.round(startSample * 1000 / SAMPLE_RATE),
      text: '',
      ended: false
    };
    this.pendingTurns.push(turn);
    try {
      this.send({ realtimeInput: { activityStart: {} } });
    } catch (error) {
      const index = this.pendingTurns.indexOf(turn);
      if (index !== -1) this.pendingTurns.splice(index, 1);
      this.inSpeech = false;
      throw error;
    }
  }

  endSpeechTurn() {
    if (!this.inSpeech) return;
    this.inSpeech = false;
    this.silenceFrames = 0;
    const activeTurn = [...this.pendingTurns].reverse().find((candidate) => !candidate.ended);
    if (activeTurn) activeTurn.ended = true;
    this.send({ realtimeInput: { activityEnd: {} } });
  }

  processVadFrame(events) {
    const voiced = Math.sqrt(this.frameSquares / this.frameSamples) >= VAD_RMS_THRESHOLD;
    if (voiced) {
      if (!this.inSpeech) {
        events.started = true;
        this.startSpeechTurn(this.frameStartSample);
      }
      this.silenceFrames = 0;
      events.shouldEnd = false;
      return;
    }
    if (this.inSpeech && ++this.silenceFrames >= VAD_SILENCE_FRAMES) {
      events.shouldEnd = true;
    }
  }

  append(pcm) {
    validatePcmChunk(pcm);
    if (this.socket.bufferedAmount > MAX_BUFFERED_AUDIO_BYTES) {
      this.fail('TRANSCRIPTION_FAILED');
      throw safeGeminiTranscriptionError();
    }
    const vadEvents = { started: false, shouldEnd: false };
    for (let offset = 0; offset < pcm.byteLength; offset += 2) {
      if (this.frameSamples === 0) this.frameStartSample = this.sampleCount;
      let sample = pcm[offset] | (pcm[offset + 1] << 8);
      if (sample > 32767) sample -= 65536;
      this.frameSquares += sample * sample;
      this.frameSamples += 1;
      this.sampleCount += 1;
      if (this.frameSamples === VAD_FRAME_SAMPLES) {
        this.processVadFrame(vadEvents);
        this.frameSamples = 0;
        this.frameSquares = 0;
      }
    }

    const resampled = resamplePcm24kTo16k(pcm, this.resampleState);
    if (resampled.byteLength > 0) {
      this.send({
        realtimeInput: {
          audio: {
            data: Buffer.from(resampled.buffer, resampled.byteOffset, resampled.byteLength).toString('base64'),
            mimeType: `audio/pcm;rate=${GEMINI_INPUT_SAMPLE_RATE}`
          }
        }
      });
    }

    if (vadEvents.shouldEnd && this.inSpeech) {
      this.endSpeechTurn();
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
      reject(safeGeminiTranscriptionError());
    }, this.finalTimeoutMs);
    timer.unref?.();
    this.finalWaiter = { promise, resolve, reject, timer };
    return promise;
  }

  async finish() {
    if (this.failed) throw safeGeminiTranscriptionError();
    if (!this.closing) {
      if (this.frameSamples) {
        const vadEvents = { started: false, shouldEnd: false };
        this.processVadFrame(vadEvents);
        this.frameSamples = 0;
        this.frameSquares = 0;
      }
      if (this.inSpeech) {
        this.endSpeechTurn();
      }
      this.send({ realtimeInput: { audioStreamEnd: true } });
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

class GeminiTranscriptionService {
  constructor(options = {}) {
    this.resolveApiKey = options.resolveApiKey || (async () => null);
    this.WebSocket = options.WebSocket || WebSocket;
    this.url = options.url || GEMINI_LIVE_URL;
    this.model = options.model || GEMINI_LIVE_MODEL;
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.finalTimeoutMs = options.finalTimeoutMs;
  }

  async resolveCredential() {
    try {
      const apiKey = await this.resolveApiKey();
      return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : '';
    } catch {
      throw safeGeminiTranscriptionError('TRANSCRIPTION_AUTH');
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
      throw safeGeminiTranscriptionError('TRANSCRIPTION_NOT_CONFIGURED');
    }
    let socket;
    try {
      socket = new this.WebSocket(this.url, { headers: { 'x-goog-api-key': apiKey } });
    } catch {
      throw safeGeminiTranscriptionError();
    }
    const session = new GeminiLiveTranscriptionSession({
      socket,
      model: this.model,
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
  GEMINI_INPUT_SAMPLE_RATE,
  GEMINI_LIVE_MODEL,
  GEMINI_LIVE_URL,
  GeminiLiveTranscriptionSession,
  GeminiTranscriptionService,
  resamplePcm24kTo16k,
  safeGeminiTranscriptionError
};
