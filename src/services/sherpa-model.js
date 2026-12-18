'use strict';

const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MODEL_ID = 'csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17';
const MODEL_REVISION = 'd42f2d9f7ca24806fb667456a18a9f1b60f70d16';
const MODEL_BASE_URL = `https://huggingface.co/${MODEL_ID}/resolve/${MODEL_REVISION}`;
const MODEL_FILES = Object.freeze([
  Object.freeze({
    key: 'encoder',
    name: 'encoder-epoch-99-avg-1.int8.onnx',
    size: 42845182,
    algorithm: 'sha256',
    digest: '3810755ce7c3ab26b42a8bcf39d191308fa27fb0f53358823ba46141d03b7eb3'
  }),
  Object.freeze({
    key: 'decoder',
    name: 'decoder-epoch-99-avg-1.int8.onnx',
    size: 539499,
    algorithm: 'sha256',
    digest: '21e2a2acd961b3ac72f55be2f10f1a285e1b0b0ba010d7c0b6eab141411b163c'
  }),
  Object.freeze({
    key: 'joiner',
    name: 'joiner-epoch-99-avg-1.int8.onnx',
    size: 259572,
    algorithm: 'sha256',
    digest: 'e085d73b593cf9b0707f370dbd656d58327d3fe36d80d849202ef81df02cb01e'
  }),
  Object.freeze({
    key: 'tokens',
    name: 'tokens.txt',
    size: 5048,
    algorithm: 'sha1',
    digest: 'b4d1bf82e68de1354f2a3f5fd51094d61d65c77c',
    gitBlob: true
  })
]);
const TOTAL_MODEL_BYTES = MODEL_FILES.reduce((total, file) => total + file.size, 0);

function modelError(code, message, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

async function verifyModelFile(filePath, file) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size !== file.size) return false;
    const hash = createHash(file.algorithm);
    if (file.gitBlob) hash.update(`blob ${file.size}\0`);
    for await (const chunk of createReadStream(filePath)) hash.update(chunk);
    return hash.digest('hex') === file.digest;
  } catch {
    return false;
  }
}

class SherpaModelManager {
  constructor({ userDataPath, fetchImpl = globalThis.fetch } = {}) {
    if (typeof userDataPath !== 'string' || !userDataPath.trim()) {
      throw new Error('SherpaModelManager requires the application userData path');
    }
    if (typeof fetchImpl !== 'function') throw new Error('Sherpa model downloads require Node fetch');
    this.directoryPath = path.join(path.resolve(userDataPath), 'sherpa-onnx', 'streaming-zipformer-en-20M-2023-02-17');
    this.fetch = fetchImpl;
    this.downloadPromise = null;
  }

  getModelPaths() {
    return Object.fromEntries(MODEL_FILES.map((file) => [file.key, path.join(this.directoryPath, file.name)]));
  }

  async getStatus() {
    const verified = await Promise.all(MODEL_FILES.map((file) => verifyModelFile(path.join(this.directoryPath, file.name), file)));
    const verifiedFiles = verified.filter(Boolean).length;
    return {
      installed: verifiedFiles === MODEL_FILES.length,
      verifiedFiles,
      totalFiles: MODEL_FILES.length,
      totalBytes: TOTAL_MODEL_BYTES
    };
  }

  downloadModel(onProgress) {
    if (this.downloadPromise) {
      return Promise.reject(modelError('SHERPA_MODEL_DOWNLOAD_IN_PROGRESS', 'The local English model is already downloading.', true));
    }
    this.downloadPromise = this.performDownload(onProgress).finally(() => { this.downloadPromise = null; });
    return this.downloadPromise;
  }

  async performDownload(onProgress) {
    const installed = await this.getStatus();
    if (installed.installed) return installed;
    await fs.mkdir(this.directoryPath, { recursive: true });
    let completedBytes = 0;
    let lastPercent = -1;
    const reportProgress = (receivedBytes) => {
      const percent = Math.floor(receivedBytes * 100 / TOTAL_MODEL_BYTES);
      if (percent === lastPercent) return;
      lastPercent = percent;
      onProgress?.({ receivedBytes, totalBytes: TOTAL_MODEL_BYTES });
    };
    reportProgress(0);
    for (const file of MODEL_FILES) {
      const destination = path.join(this.directoryPath, file.name);
      if (await verifyModelFile(destination, file)) {
        completedBytes += file.size;
        reportProgress(completedBytes);
        continue;
      }
      await this.downloadFile(file, destination, completedBytes, reportProgress);
      completedBytes += file.size;
    }
    const status = await this.getStatus();
    if (!status.installed) {
      throw modelError('SHERPA_MODEL_INTEGRITY_FAILED', 'The local English model failed integrity verification. Retry the download.', true);
    }
    return status;
  }

  async downloadFile(file, destination, completedBytes, reportProgress) {
    const url = `${MODEL_BASE_URL}/${file.name}`;
    const temporaryPath = `${destination}.${process.pid}.download`;
    let handle;
    try {
      await fs.rm(temporaryPath, { force: true });
      const response = await this.fetch(url, { redirect: 'follow' });
      if (!response.ok || !response.body) {
        throw modelError('SHERPA_MODEL_DOWNLOAD_FAILED', `Could not download ${file.name} (HTTP ${response.status}). Check the connection and retry.`, true);
      }
      const hash = createHash(file.algorithm);
      if (file.gitBlob) hash.update(`blob ${file.size}\0`);
      handle = await fs.open(temporaryPath, 'wx', 0o600);
      let fileBytes = 0;
      for await (const chunk of response.body) {
        fileBytes += chunk.byteLength;
        if (fileBytes > file.size) {
          throw modelError('SHERPA_MODEL_INTEGRITY_FAILED', `Downloaded ${file.name} has an unexpected size. Retry the download.`, true);
        }
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
          if (!bytesWritten) throw new Error('Model file write made no progress');
          offset += bytesWritten;
        }
        reportProgress(completedBytes + fileBytes);
      }
      await handle.sync();
      await handle.close();
      handle = null;
      if (fileBytes !== file.size || hash.digest('hex') !== file.digest) {
        throw modelError('SHERPA_MODEL_INTEGRITY_FAILED', `Downloaded ${file.name} failed integrity verification. Retry the download.`, true);
      }
      try {
        await fs.rename(temporaryPath, destination);
      } catch (error) {
        if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
        await fs.rm(destination, { force: true });
        await fs.rename(temporaryPath, destination);
      }
    } catch (error) {
      await handle?.close().catch(() => {});
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
      if (typeof error?.code === 'string' && error.code.startsWith('SHERPA_MODEL_')) throw error;
      throw modelError('SHERPA_MODEL_DOWNLOAD_FAILED', `Could not download ${file.name}. Check the connection and retry.`, true);
    }
  }
}

module.exports = {
  MODEL_BASE_URL,
  MODEL_FILES,
  MODEL_REVISION,
  TOTAL_MODEL_BYTES,
  SherpaModelManager
};
