const { UtteranceSegmenter } = require('./utterance-segmenter');
const { WhisperServerSession } = require('./whisper-server-session');
const { stitchTailTranscript, extractPromptHint } = require('./whisper-tail-decoder');

const CHANNELS = Object.freeze(['you', 'them']);
const DEFAULT_DRAIN_TIMEOUT_MS = 15000;
const DEFAULT_TAIL_WINDOW_MS = 2200;
const DEFAULT_TAIL_OVERLAP_MS = 450;

class LocalWhisperTranscriber {
  /** Coordinate two audio channels through one sequential, persistent model session. */
  constructor({
    sessionOptions,
    sessionFactory = (options) => new WhisperServerSession(options),
    segmenterFactory = (options) => new UtteranceSegmenter(options),
    drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
    tailAnchored = true,
    tailWindowMs = DEFAULT_TAIL_WINDOW_MS,
    tailOverlapMs = DEFAULT_TAIL_OVERLAP_MS,
    onTranscript = () => {},
    onInterim = () => {},
    onSpeechState = () => {},
    onStatus = () => {},
    onError = () => {}
  }) {
    this.session = sessionFactory({ ...sessionOptions, onState: onStatus });
    this.segmenterFactory = segmenterFactory;
    this.drainTimeoutMs = drainTimeoutMs;
    this.tailAnchored = tailAnchored;
    this.tailWindowMs = tailAnchored ? tailWindowMs : 0;
    this.tailOverlapMs = tailOverlapMs;
    this.onTranscript = onTranscript;
    this.onInterim = onInterim;
    this.onSpeechState = onSpeechState;
    this.onStatus = onStatus;
    this.onError = onError;
    this.segmenters = new Map();
    this.tailStates = new Map();
    this.queueTail = Promise.resolve();
    this.pendingJobs = 0;
    this.acceptingAudio = false;
    this.discardPendingJobs = false;
  }

  async start() {
    this.discardPendingJobs = false;
    this.tailStates.clear();
    await this.session.start();
    for (const channel of CHANNELS) {
      const isRemoteAudio = channel === 'them';
      this.segmenters.set(channel, this.segmenterFactory({
        channel,
        tailWindowMs: this.tailWindowMs,
        tailOverlapMs: this.tailOverlapMs,
        vadOptions: {
          onsetThreshold: isRemoteAudio ? 200 : 220,
          offsetThreshold: isRemoteAudio ? 120 : 130,
          silenceFrames: isRemoteAudio ? 20 : 18
        },
        onSpeechState: (speechChannel, speaking, durationMs) => {
          this.onSpeechState(speechChannel, speaking, durationMs);
        },
        onUtterance: (utteranceChannel, pcm) => this._enqueue(utteranceChannel, pcm),
        onTailChunk: this.tailWindowMs > 0
          ? (utteranceChannel, tailPcm, meta) => this._enqueueTail(utteranceChannel, tailPcm, meta)
          : null
      }));
    }
    this.acceptingAudio = true;
  }

  push(channel, pcm) {
    if (!this.acceptingAudio) return;
    const segmenter = this.segmenters.get(channel);
    if (!segmenter) throw new Error(`Unknown local Whisper channel: ${channel}`);
    segmenter.push(pcm);
  }

  async stop() {
    this.acceptingAudio = false;
    for (const segmenter of this.segmenters.values()) segmenter.stop();

    const drained = await this._drainQueue();
    if (!drained) {
      this.discardPendingJobs = true;
      this.session.abortInferences();
    }
    await this.session.stop({ force: !drained });
    this.segmenters.clear();
    this.tailStates.clear();
    this.onStatus({ status: 'off', message: 'Local Whisper stopped.' });
  }

  forceStop() {
    this.acceptingAudio = false;
    this.discardPendingJobs = true;
    this.session.abortInferences();
    return this.session.stop({ force: true });
  }

  _enqueue(channel, pcm) {
    this.pendingJobs += 1;
    this.onStatus({ status: 'transcribing', channel, pending: this.pendingJobs });

    const job = this.queueTail.then(async () => {
      if (this.discardPendingJobs) return;
      const text = await this.session.transcribe(pcm);
      if (text) this.onTranscript(channel, text);
    });

    this.queueTail = job
      .catch((error) => {
        if (!this.discardPendingJobs) this.onError(error);
      })
      .finally(() => {
        this.pendingJobs -= 1;
        if (this.acceptingAudio && this.pendingJobs === 0) {
          this.onStatus({ status: 'ready', message: 'Local Whisper is ready.' });
        }
      });
    return job;
  }

  _enqueueTail(channel, tailPcm, meta = {}) {
    this.pendingJobs += 1;
    this.onStatus({ status: 'transcribing', channel, pending: this.pendingJobs, mode: 'tail-anchored' });

    const job = this.queueTail.then(async () => {
      if (this.discardPendingJobs) return;
      const { utteranceId = 0, isFinal = false, fullPcm = null } = meta;
      let state = this.tailStates.get(channel);
      if (!state || state.utteranceId !== utteranceId) {
        state = { utteranceId, confirmedText: '' };
        this.tailStates.set(channel, state);
      }

      const prompt = extractPromptHint(state.confirmedText);
      const tailText = tailPcm && tailPcm.length >= 640
        ? await this.session.transcribe(tailPcm, prompt ? { prompt } : undefined)
        : '';

      let merged = stitchTailTranscript(state.confirmedText, tailText);
      if (!merged && isFinal && fullPcm && fullPcm.length >= 640) {
        merged = await this.session.transcribe(fullPcm);
      }
      state.confirmedText = merged;

      if (isFinal) {
        this.tailStates.delete(channel);
        if (merged) this.onTranscript(channel, merged);
      } else if (merged) {
        this.onInterim(channel, merged);
      }
    });

    this.queueTail = job
      .catch((error) => {
        if (!this.discardPendingJobs) this.onError(error);
      })
      .finally(() => {
        this.pendingJobs -= 1;
        if (this.acceptingAudio && this.pendingJobs === 0) {
          this.onStatus({ status: 'ready', message: 'Local Whisper is ready.' });
        }
      });
    return job;
  }

  async _drainQueue() {
    let timeout = null;
    try {
      return await Promise.race([
        this.queueTail.then(() => true),
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(false), this.drainTimeoutMs);
        })
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}

module.exports = {
  LocalWhisperTranscriber,
  CHANNELS,
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_TAIL_WINDOW_MS,
  DEFAULT_TAIL_OVERLAP_MS
};
