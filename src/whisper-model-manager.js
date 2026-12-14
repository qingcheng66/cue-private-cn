const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { once } = require('events');
const { finished } = require('stream/promises');
const { WHISPER_MODELS, getCandidateModelUrls } = require('./whisper-model-catalog');

const MODEL_DIRECTORY_NAME = 'whisper-models';
const PROGRESS_INTERVAL_MS = 150;

class WhisperModelManager {
  /**
   * Manage verified model artifacts under Electron's userData directory.
   * Automatically falls back to hf-mirror.com when huggingface.co is unreachable,
   * while still enforcing exact byte length and SHA-256 verification.
   */
  constructor({ userDataPath, fetchImpl = global.fetch, now = Date.now, models = WHISPER_MODELS, preferMirror = false, customBaseUrl = '' } = {}) {
    if (!userDataPath) throw new Error('WhisperModelManager requires a userDataPath.');
    if (typeof fetchImpl !== 'function') throw new Error('A Fetch-compatible implementation is required.');

    this.modelDirectory = path.join(userDataPath, MODEL_DIRECTORY_NAME);
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.preferMirror = preferMirror;
    this.customBaseUrl = customBaseUrl;
    this.models = Object.freeze(Array.from(models));
    this.modelById = new Map(this.models.map((model) => [model.id, model]));
    this.activeDownload = null;
  }

  getModelPath(modelId) {
    return path.join(this.modelDirectory, this._requireModel(modelId).filename);
  }

  getPartialPath(modelId) {
    return `${this.getModelPath(modelId)}.part`;
  }

  async listModels() {
    await fs.promises.mkdir(this.modelDirectory, { recursive: true });
    return Promise.all(this.models.map(async (model) => {
      const [installedBytes, partialBytes] = await Promise.all([
        this._getFileSize(this.getModelPath(model.id)),
        this._getFileSize(this.getPartialPath(model.id))
      ]);
      return {
        ...model,
        installed: installedBytes === model.bytes,
        installedBytes,
        partialBytes,
        downloading: this.activeDownload?.modelId === model.id
      };
    }));
  }

  _resolveDownloadUrls(model) {
    if (model.repoPath) {
      return getCandidateModelUrls(model, {
        preferMirror: this.preferMirror,
        customBaseUrl: this.customBaseUrl
      });
    }
    const list = [model.url];
    if (model.mirrorUrl && model.mirrorUrl !== model.url) {
      list.push(model.mirrorUrl);
    } else if (typeof model.url === 'string' && model.url.startsWith('https://huggingface.co/')) {
      list.push(model.url.replace('https://huggingface.co/', 'https://hf-mirror.com/'));
    }
    return [...new Set(list.filter(Boolean))];
  }

  async _fetchWithMirrorFallback(urls, headers, signal) {
    let lastError = null;
    for (let idx = 0; idx < urls.length; idx++) {
      const url = urls[idx];
      try {
        const response = await this.fetchImpl(url, {
          headers,
          redirect: 'follow',
          signal
        });
        if (response.ok) {
          return { response, sourceUrl: url, usedFallback: idx > 0 };
        }
        lastError = new Error(`模型下载返回 HTTP ${response.status} (${url})`);
        // 404 or explicit range error should still try mirror in case primary edge blocked/throttled
      } catch (err) {
        if (signal && signal.aborted) throw err;
        lastError = err;
      }
    }
    throw lastError || new Error('模型下载连接失败，主源与国内镜像源均不可达。');
  }

  /**
   * Download one model at a time. A valid partial file is resumed with Range;
   * completed bytes remain on cancellation so the next attempt can continue.
   */
  async download(modelId, onProgress = () => {}) {
    const model = this._requireModel(modelId);
    if (this.activeDownload) {
      throw new Error(`正在下载模型 ${this.activeDownload.modelId}，请等待或取消后再试。`);
    }

    await fs.promises.mkdir(this.modelDirectory, { recursive: true });
    const targetPath = this.getModelPath(modelId);
    const partialPath = this.getPartialPath(modelId);
    const targetBytes = await this._getFileSize(targetPath);
    if (targetBytes === model.bytes) {
      try {
        await this._verifyArtifact(targetPath, model);
        return { modelId, installed: true, resumed: false };
      } catch {
        await fs.promises.rm(targetPath, { force: true });
      }
    } else {
      await fs.promises.rm(targetPath, { force: true });
    }

    let partialBytes = await this._getFileSize(partialPath);
    if (partialBytes > model.bytes) {
      await fs.promises.truncate(partialPath, 0);
      partialBytes = 0;
    }
    if (partialBytes === model.bytes) {
      try {
        await this._verifyArtifact(partialPath, model);
        await fs.promises.rename(partialPath, targetPath);
        return { modelId, installed: true, resumed: true };
      } catch {
        await fs.promises.truncate(partialPath, 0);
        partialBytes = 0;
      }
    }

    const abortController = new AbortController();
    this.activeDownload = { modelId, abortController };
    const headers = partialBytes > 0 ? { Range: `bytes=${partialBytes}-` } : {};
    const candidateUrls = this._resolveDownloadUrls(model);

    try {
      const { response, sourceUrl, usedFallback } = await this._fetchWithMirrorFallback(
        candidateUrls,
        headers,
        abortController.signal
      );
      const shouldAppend = partialBytes > 0 && response.status === 206;

      if (!shouldAppend) partialBytes = 0;
      await this._writeResponseBody(response, partialPath, model, partialBytes, shouldAppend, onProgress);
      await this._verifyArtifact(partialPath, model);
      await fs.promises.rename(partialPath, targetPath);
      onProgress({ modelId, receivedBytes: model.bytes, totalBytes: model.bytes, percent: 100, sourceUrl, usedFallback });
      return { modelId, installed: true, resumed: shouldAppend, sourceUrl, usedFallback };
    } catch (error) {
      if (abortController.signal.aborted) {
        const cancelledError = new Error(`已取消下载模型 ${modelId} (cancelled)。`);
        cancelledError.code = 'DOWNLOAD_CANCELLED';
        throw cancelledError;
      }
      if (error.code === 'ARTIFACT_CHECKSUM_MISMATCH' || error.code === 'ARTIFACT_SIZE_MISMATCH') {
        await fs.promises.rm(partialPath, { force: true });
      }
      throw error;
    } finally {
      this.activeDownload = null;
    }
  }

  cancelDownload(modelId) {
    if (!this.activeDownload || this.activeDownload.modelId !== modelId) return false;
    this.activeDownload.abortController.abort();
    return true;
  }

  async deleteModel(modelId) {
    this._requireModel(modelId);
    if (this.activeDownload?.modelId === modelId) {
      throw new Error('请先取消正在进行的下载，再删除该模型。');
    }
    await Promise.all([
      fs.promises.rm(this.getModelPath(modelId), { force: true }),
      fs.promises.rm(this.getPartialPath(modelId), { force: true })
    ]);
    return { modelId, installed: false };
  }

  async importModel(modelId, sourcePath) {
    const model = this._requireModel(modelId);
    if (!sourcePath) throw new Error('未选择任何模型文件。');
    if (this.activeDownload) throw new Error('请等待当前模型下载完成后再导入。');

    await fs.promises.mkdir(this.modelDirectory, { recursive: true });
    const targetPath = this.getModelPath(modelId);
    const importingPath = `${targetPath}.importing`;
    await fs.promises.copyFile(sourcePath, importingPath);
    try {
      await this._verifyArtifact(importingPath, model);
      await fs.promises.rm(targetPath, { force: true });
      await fs.promises.rename(importingPath, targetPath);
      return { modelId, installed: true };
    } catch (error) {
      await fs.promises.rm(importingPath, { force: true });
      throw error;
    }
  }

  async verifyInstalledModel(modelId) {
    const model = this._requireModel(modelId);
    const modelPath = this.getModelPath(modelId);
    await fs.promises.access(modelPath, fs.constants.R_OK);
    await this._verifyArtifact(modelPath, model);
    return modelPath;
  }

  async _sha256(filePath) {
    const hash = crypto.createHash('sha256');
    const input = fs.createReadStream(filePath);
    for await (const chunk of input) hash.update(chunk);
    return hash.digest('hex');
  }

  async _verifyArtifact(filePath, model) {
    const bytes = await this._getFileSize(filePath);
    if (bytes !== model.bytes) {
      const error = new Error(`模型文件大小不匹配 (size mismatch for ${model.id})：期望 ${model.bytes} 字节，实际 ${bytes} 字节。`);
      error.code = 'ARTIFACT_SIZE_MISMATCH';
      throw error;
    }
    const sha256 = await this._sha256(filePath);
    if (sha256 !== model.sha256) {
      const error = new Error(`模型 SHA-256 校验和不匹配 (checksum mismatch for ${model.id})，文件可能已损坏。`);
      error.code = 'ARTIFACT_CHECKSUM_MISMATCH';
      throw error;
    }
  }

  async _getFileSize(filePath) {
    try {
      return (await fs.promises.stat(filePath)).size;
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
  }

  _requireModel(modelId) {
    const model = this.modelById.get(modelId);
    if (!model) throw new Error(`不支持的 Whisper 模型 (Unsupported Whisper model): ${modelId}`);
    return model;
  }

  async _writeResponseBody(response, partialPath, model, startingBytes, append, onProgress) {
    if (!response.body) throw new Error('模型下载响应体为空。');
    const output = fs.createWriteStream(partialPath, { flags: append ? 'a' : 'w' });
    const outputFinished = finished(output);
    let receivedBytes = startingBytes;
    let lastProgressAt = 0;

    try {
      for await (const chunk of response.body) {
        const buffer = Buffer.from(chunk);
        receivedBytes += buffer.length;
        if (receivedBytes > model.bytes) {
          throw new Error(`下载体积超出模型 ${model.id} 预期大小。`);
        }
        if (!output.write(buffer)) await once(output, 'drain');

        const progressTime = this.now();
        if (progressTime - lastProgressAt >= PROGRESS_INTERVAL_MS) {
          lastProgressAt = progressTime;
          onProgress({
            modelId: model.id,
            receivedBytes,
            totalBytes: model.bytes,
            percent: Math.floor((receivedBytes / model.bytes) * 100)
          });
        }
      }
    } finally {
      output.end();
      await outputFinished;
    }
  }
}

module.exports = { WhisperModelManager, MODEL_DIRECTORY_NAME };
