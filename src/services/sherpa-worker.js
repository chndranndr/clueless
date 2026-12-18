'use strict';

const { parentPort, workerData } = require('node:worker_threads');

let recognizer;
let stream;
let inputSampleCount = 0;
let nextOutputSample = 0;
let previousSample = null;
let closed = false;

function release() {
  if (closed) return;
  closed = true;
  try { stream?.free?.(); } catch {}
  try { recognizer?.free?.(); } catch {}
  stream = null;
  recognizer = null;
}

function readPcmAs16Khz(pcm) {
  const input = new Uint8Array(pcm);
  const inputSamples = input.byteLength / 2;
  const output = new Float32Array(Math.ceil(inputSamples * 2 / 3) + 2);
  let outputLength = 0;
  for (let offset = 0; offset < input.byteLength; offset += 2) {
    let sample = input[offset] | (input[offset + 1] << 8);
    if (sample > 32767) sample -= 65536;
    const current = sample / 32768;
    while (nextOutputSample <= inputSampleCount) {
      const outputSample = nextOutputSample === inputSampleCount || previousSample === null
        ? current
        : previousSample + (current - previousSample) * (nextOutputSample - (inputSampleCount - 1));
      output[outputLength++] = outputSample;
      nextOutputSample += 1.5;
    }
    previousSample = current;
    inputSampleCount += 1;
  }
  return output.subarray(0, outputLength);
}

const TAIL_PADDING_SAMPLES = 8000;

function emitSnapshot(message, final = false, endpoint = false) {
  const result = recognizer.getResult(stream);
  parentPort.postMessage({
    type: 'snapshot',
    text: typeof result?.text === 'string' ? result.text.trim() : '',
    sampleCount: message.sampleCount,
    chunkStartSample: message.chunkStartSample,
    final,
    endpoint
  });
}

function decodeReadyAudio() {
  while (recognizer.isReady(stream)) recognizer.decode(stream);
}

function handleMessage(message) {
  if (message?.type === 'append') {
    const samples = readPcmAs16Khz(message.pcm);
    if (samples.length) stream.acceptWaveform(16000, samples);
    decodeReadyAudio();
    const endpoint = recognizer.isEndpoint(stream);
    emitSnapshot(message, false, endpoint);
    if (endpoint) recognizer.reset(stream);
    parentPort.postMessage({ type: 'processed', byteLength: message.byteLength });
  } else if (message?.type === 'finish') {
    stream.acceptWaveform(16000, new Float32Array(TAIL_PADDING_SAMPLES));
    stream.inputFinished();
    decodeReadyAudio();
    emitSnapshot({ sampleCount: message.sampleCount, chunkStartSample: message.sampleCount }, true, true);
    release();
    parentPort.postMessage({ type: 'finished', sampleCount: message.sampleCount });
  }
}

try {
  const { createOnlineRecognizer } = require('sherpa-onnx');
  const { encoder, decoder, joiner, tokens } = workerData.modelPaths;
  recognizer = createOnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder, decoder, joiner },
      tokens,
      numThreads: 1,
      provider: 'cpu',
      debug: 0
    },
    decodingMethod: 'greedy_search',
    maxActivePaths: 4,
    enableEndpoint: 1,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.2,
    rule3MinUtteranceLength: 20
  });
  stream = recognizer.createStream();
  parentPort.on('message', (message) => {
    try {
      if (!closed) handleMessage(message);
    } catch (error) {
      release();
      parentPort.postMessage({
        type: 'failure',
        code: 'SHERPA_INFERENCE_FAILED',
        reason: typeof error?.message === 'string' ? error.message.slice(0, 160) : 'inference-error'
      });
    }
  });
  parentPort.postMessage({ type: 'ready' });
} catch (error) {
  release();
  parentPort.postMessage({
    type: 'failure',
    code: 'SHERPA_MODEL_LOAD_FAILED',
    reason: typeof error?.message === 'string' ? error.message.slice(0, 160) : 'load-error'
  });
}
