'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { logger } = require('../shared/logger');
const { SAMPLE_RATE, validatePcmChunk } = require('./transcription-service');
const { SherpaModelManager } = require('./sherpa-model');

const MAX_PENDING_AUDIO_BYTES = 1024 * 1024;
const VAD_FRAME_SAMPLES = 480;
const VAD_RMS_THRESHOLD = 500;
const VAD_SILENCE_FRAMES = 35;
const WORKER_READY_TIMEOUT_MS = 60000;
const WORKER_FINISH_TIMEOUT_MS = 30000;

function transcriptionError(code = 'TRANSCRIPTION_FAILED') {
  const messages = {
    SHERPA_MODEL_NOT_INSTALLED: 'Download the local English transcription model before starting a meeting.',
    SHERPA_MODEL_LOAD_FAILED: 'The local English transcription model could not be loaded. Retry the download or choose OpenAI Realtime.',
    SHERPA_INFERENCE_FAILED: 'Local English transcription failed. Try again or choose OpenAI Realtime.',
    SHERPA_WORKER_TIMEOUT: 'Local English transcription did not respond in time. Try again or choose OpenAI Realtime.',
    SHERPA_AUDIO_OVERLOAD: 'Local transcription could not keep up with the audio. Try again or choose OpenAI Realtime.',
    TRANSCRIPTION_FAILED: 'Local English transcription failed. Try again or choose OpenAI Realtime.'
  };
  const error = new Error(messages[code] || messages.TRANSCRIPTION_FAILED);
  error.code = code;
  error.retryable = code !== 'SHERPA_MODEL_NOT_INSTALLED';
  return error;
}

class SherpaTranscriptionSession {
  constructor({ worker, onTranscript, onFailure, connectTimeoutMs = WORKER_READY_TIMEOUT_MS, finishTimeoutMs = WORKER_FINISH_TIMEOUT_MS }) {
    this.worker = worker;
    this.onTranscript = onTranscript;
    this.onFailure = onFailure;
    this.connectTimeoutMs = connectTimeoutMs;
    this.finishTimeoutMs = finishTimeoutMs;
    this.ready = false;
    this.closing = false;
    this.finished = false;
    this.failed = false;
    this.finishPromise = null;
    this.connectWaiter = null;
    this.finishWaiter = null;
    this.sampleCount = 0;
    this.frameStartSample = 0;
    this.frameSamples = 0;
    this.frameSquares = 0;
    this.silenceFrames = 0;
    this.inSpeech = false;
    this.speechStarts = [];
    this.pendingAudioBytes = 0;
    this.currentSegment = null;
    this.worker.on('message', (message) => this.handleMessage(message));
    this.worker.on('error', (error) => {
      logger.warn('sherpa_worker_error', { message: typeof error?.message === 'string' ? error.message.slice(0, 160) : 'worker-error' });
      this.fail(transcriptionError('SHERPA_INFERENCE_FAILED'));
    });
    this.worker.on('exit', (code) => {
      if (!this.closing && !this.finished && !this.failed) this.fail(transcriptionError(code === 0 ? 'TRANSCRIPTION_FAILED' : 'SHERPA_INFERENCE_FAILED'));
    });
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(transcriptionError('SHERPA_WORKER_TIMEOUT')), this.connectTimeoutMs);
      timer.unref?.();
      this.connectWaiter = {
        resolve: () => { clearTimeout(timer); this.connectWaiter = null; resolve(); },
        reject: (error) => { clearTimeout(timer); this.connectWaiter = null; reject(error); }
      };
    });
  }

  handleMessage(message) {
    if (!message || this.closing || this.failed) return;
    if (message.type === 'ready') {
      if (!this.ready) {
        this.ready = true;
        this.connectWaiter?.resolve();
      }
    } else if (message.type === 'failure') {
      const code = message.code === 'SHERPA_MODEL_LOAD_FAILED' ? message.code : 'SHERPA_INFERENCE_FAILED';
      logger.warn('sherpa_worker_failed', { code, reason: typeof message.reason === 'string' ? message.reason.slice(0, 160) : 'unknown' });
      this.fail(transcriptionError(code));
    } else if (message.type === 'processed') {
      this.pendingAudioBytes = Math.max(0, this.pendingAudioBytes - (Number(message.byteLength) || 0));
    } else if (message.type === 'snapshot') {
      this.publishSnapshot(message);
    } else if (message.type === 'finished') {
      this.finalizeCurrentSegment(Number(message.sampleCount) || this.sampleCount);
      this.finished = true;
      this.closing = true;
      this.worker.terminate?.();
      const waiter = this.finishWaiter;
      this.finishWaiter = null;
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
  }

  publishSnapshot(message) {
    const snapshot = typeof message.text === 'string' ? message.text.trim() : '';
    const final = message.final === true || message.endpoint === true;
    if (!snapshot && !this.currentSegment) return;
    if (!this.currentSegment) {
      const sampleCount = Math.max(0, Number(message.sampleCount) || 0);
      const startIndex = this.speechStarts.findIndex((sample) => sample <= sampleCount);
      const sample = startIndex === -1
        ? Math.max(0, Number(message.chunkStartSample) || 0)
        : this.speechStarts.splice(startIndex, 1)[0];
      this.currentSegment = {
        segmentId: `segment_${randomUUID().replaceAll('-', '')}`,
        timestampMs: Math.round(sample * 1000 / SAMPLE_RATE),
        text: ''
      };
    }
    const text = snapshot || this.currentSegment.text;
    if (text !== this.currentSegment.text || (final && !this.currentSegment.final)) {
      this.currentSegment.text = text;
      this.currentSegment.final = final;
      this.emitTranscript(this.currentSegment, final);
    }
    if (final) {
      const sampleCount = Math.max(0, Number(message.sampleCount) || 0);
      this.speechStarts = this.speechStarts.filter((sample) => sample > sampleCount);
      this.currentSegment = null;
    }
  }

  emitTranscript(segment, final) {
    try {
      this.onTranscript?.({
        segmentId: segment.segmentId,
        timestampMs: segment.timestampMs,
        text: segment.text,
        final
      });
    } catch {
      // A closed renderer cannot interrupt the local inference worker.
    }
  }

  finalizeCurrentSegment(sampleCount) {
    if (!this.currentSegment) return;
    this.publishSnapshot({
      text: this.currentSegment.text,
      sampleCount,
      final: true
    });
  }

  processVadFrame() {
    const voiced = Math.sqrt(this.frameSquares / this.frameSamples) >= VAD_RMS_THRESHOLD;
    if (voiced) {
      if (!this.inSpeech) {
        this.inSpeech = true;
        this.speechStarts.push(this.frameStartSample);
        if (this.speechStarts.length > 128) this.speechStarts.shift();
      }
      this.silenceFrames = 0;
    } else if (this.inSpeech && ++this.silenceFrames >= VAD_SILENCE_FRAMES) {
      this.inSpeech = false;
      this.silenceFrames = 0;
    }
  }

  trackAudioStart(pcm) {
    const chunkStartSample = this.sampleCount;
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
    return chunkStartSample;
  }

  append(pcm) {
    validatePcmChunk(pcm);
    if (!this.ready || this.failed || this.closing || this.finishPromise) throw transcriptionError();
    if (this.pendingAudioBytes + pcm.byteLength > MAX_PENDING_AUDIO_BYTES) {
      const error = transcriptionError('SHERPA_AUDIO_OVERLOAD');
      this.fail(error);
      throw error;
    }
    const chunkStartSample = this.trackAudioStart(pcm);
    this.pendingAudioBytes += pcm.byteLength;
    const copy = Uint8Array.from(pcm);
    try {
      this.worker.postMessage({
        type: 'append',
        pcm: copy.buffer,
        byteLength: pcm.byteLength,
        chunkStartSample,
        sampleCount: this.sampleCount
      }, [copy.buffer]);
    } catch {
      this.pendingAudioBytes = Math.max(0, this.pendingAudioBytes - pcm.byteLength);
      const error = transcriptionError();
      this.fail(error);
      throw error;
    }
  }

  finish() {
    if (this.failed) return Promise.reject(transcriptionError());
    if (this.finished) return Promise.resolve();
    if (this.finishPromise) return this.finishPromise;
    if (!this.ready || this.closing) return Promise.reject(transcriptionError());
    this.finishPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = transcriptionError('SHERPA_WORKER_TIMEOUT');
        this.fail(error);
        reject(error);
      }, this.finishTimeoutMs);
      timer.unref?.();
      this.finishWaiter = { resolve, reject, timer };
      try {
        this.worker.postMessage({ type: 'finish', sampleCount: this.sampleCount });
      } catch {
        const error = transcriptionError();
        this.fail(error);
        reject(error);
      }
    });
    return this.finishPromise;
  }

  fail(error) {
    if (this.failed || this.closing) return;
    this.failed = true;
    const failure = error?.code ? error : transcriptionError();
    this.connectWaiter?.reject(failure);
    const waiter = this.finishWaiter;
    this.finishWaiter = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(failure);
    }
    try { this.onFailure?.(failure); } catch {}
    this.closing = true;
    this.worker.terminate?.();
  }

  close() {
    if (this.closing) return;
    this.closing = true;
    const error = transcriptionError();
    this.connectWaiter?.reject(error);
    const waiter = this.finishWaiter;
    this.finishWaiter = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.worker.terminate?.();
  }
}

class SherpaTranscriptionService {
  constructor(options = {}) {
    this.modelManager = options.modelManager || new SherpaModelManager({ userDataPath: options.userDataPath, fetchImpl: options.fetchImpl });
    this.workerFactory = options.workerFactory || ((modelPaths) => new Worker(path.join(__dirname, 'sherpa-worker.js'), { workerData: { modelPaths } }));
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.finishTimeoutMs = options.finishTimeoutMs;
  }

  async getStatus() {
    const model = await this.modelManager.getStatus();
    return {
      transcriptionConfigured: model.installed === true,
      modelInstalled: model.installed === true,
      verifiedModelFiles: model.verifiedFiles,
      totalModelFiles: model.totalFiles,
      totalModelBytes: model.totalBytes
    };
  }

  async isConfigured() {
    return (await this.getStatus()).transcriptionConfigured;
  }

  downloadModel(onProgress) {
    return this.modelManager.downloadModel(onProgress);
  }

  async open({ onSession, onTranscript, onFailure } = {}) {
    const status = await this.modelManager.getStatus();
    if (!status.installed) throw transcriptionError('SHERPA_MODEL_NOT_INSTALLED');
    let worker;
    try {
      worker = this.workerFactory(this.modelManager.getModelPaths());
    } catch {
      throw transcriptionError('SHERPA_MODEL_LOAD_FAILED');
    }
    const session = new SherpaTranscriptionSession({
      worker,
      onTranscript,
      onFailure,
      connectTimeoutMs: this.connectTimeoutMs,
      finishTimeoutMs: this.finishTimeoutMs
    });
    onSession?.(session);
    await session.connect();
    return session;
  }
}

module.exports = { SherpaTranscriptionService };
