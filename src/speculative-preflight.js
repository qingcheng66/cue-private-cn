const { classifyUtteranceBoundary } = require('./question-detector');

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’()（）\-…]+/g, '')
    .trim();
}

/**
 * Compute character-bigram / prefix similarity between speculative interim question and final question.
 * Returns a score in [0, 1].
 */
function computeQuestionSimilarity(speculativeQ, finalQ) {
  const a = normalizeText(speculativeQ);
  const b = normalizeText(finalQ);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.startsWith(a) || a.startsWith(b)) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return ratio >= 0.72 ? ratio : ratio * 0.85;
  }
  // Character bigram Jaccard similarity (fast, works for both CJK and English)
  const bigrams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let intersect = 0;
  for (const bg of sa) {
    if (sb.has(bg)) intersect++;
  }
  const union = sa.size + sb.size - intersect;
  return union > 0 ? intersect / union : 0;
}

/**
 * Speculative Pre-Flight Generation Controller
 * Inspired by LiveKit Agents (preemptive_generation) & Deepgram Flux (EagerEndOfTurn).
 * Starts silent background LLM inference during `stt:interim` pauses before `stt:final` commits,
 * buffers tokens in memory, and flushes them in 0ms on match (or aborts cleanly on mismatch).
 */
class SpeculativePreflightController {
  constructor({
    speculativeDelayMs = 200,
    matchThreshold = 0.78,
    maxFlightAgeMs = 12000,
    minQuestionChars = 6,
    startFlight = null,
    onStats = () => {}
  } = {}) {
    this.speculativeDelayMs = speculativeDelayMs;
    this.matchThreshold = matchThreshold;
    this.maxFlightAgeMs = maxFlightAgeMs;
    this.minQuestionChars = minQuestionChars;
    this.startFlight = startFlight;
    this.onStats = onStats;

    this.enabled = true;
    this.timer = null;
    this.flightTimer = null;
    this.pendingText = '';
    this.flight = null;
    this.stats = {
      launched: 0,
      hits: 0,
      aborted: 0,
      totalSavedMs: 0
    };
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
    if (!this.enabled) this.cancelAll();
  }

  onInterim(text, { isBusy = false } = {}) {
    if (!this.enabled || isBusy || typeof this.startFlight !== 'function') return;
    const trimmed = String(text || '').trim();
    if (trimmed.length < this.minQuestionChars) return;

    const classification = classifyUtteranceBoundary(trimmed);
    const looksLikeQuestion = classification.kind === 'complete_question' || classification.isQuestion;
    if (!looksLikeQuestion) return;

    // If an active speculative flight is running for a divergent utterance, abort it
    if (this.flight && !this.flight.claimed) {
      const sim = computeQuestionSimilarity(this.flight.question, trimmed);
      if (sim < 0.6) {
        this._abortFlight('diverged_on_interim');
      } else {
        // Already pre-flighting a very similar question; don't re-launch
        return;
      }
    }

    this.pendingText = trimmed;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this._launch(this.pendingText);
    }, this.speculativeDelayMs);
    if (this.timer.unref) this.timer.unref();
  }

  _launch(questionText) {
    if (!this.enabled || !questionText || typeof this.startFlight !== 'function') return;
    if (this.flight && !this.flight.claimed) return;

    const abortController = new AbortController();
    const flight = {
      id: `pf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      question: questionText,
      startedAt: Date.now(),
      firstTokenAt: null,
      tokens: [],
      fullText: '',
      done: false,
      error: null,
      claimed: false,
      abortController,
      liveListeners: null
    };

    this.flight = flight;
    this.stats.launched += 1;
    this._clearFlightTimer();
    if (this.maxFlightAgeMs > 0) {
      this.flightTimer = setTimeout(() => {
        this.flightTimer = null;
        if (this.flight === flight && !flight.claimed) {
          this._abortFlight('expired');
        }
      }, this.maxFlightAgeMs);
      if (this.flightTimer.unref) this.flightTimer.unref();
    }

    const onToken = (token) => {
      if (flight.abortController.signal.aborted) return;
      if (flight.firstTokenAt == null) flight.firstTokenAt = Date.now();
      flight.tokens.push(token);
      flight.fullText += token;
      if (flight.liveListeners && flight.liveListeners.onToken) {
        flight.liveListeners.onToken(token);
      }
    };

    const onDone = () => {
      flight.done = true;
      if (flight.liveListeners && flight.liveListeners.onDone) {
        flight.liveListeners.onDone(flight.fullText);
      }
    };

    const onError = (err) => {
      flight.error = err;
      flight.done = true;
      if (flight.liveListeners && flight.liveListeners.onError) {
        flight.liveListeners.onError(err);
      }
    };

    try {
      const maybePromise = this.startFlight({
        question: questionText,
        signal: abortController.signal,
        onToken,
        onDone,
        onError
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(
          () => { if (!flight.done && !flight.error) onDone(); },
          (err) => { if (!flight.done) onError(err); }
        );
      }
    } catch (err) {
      onError(err);
    }
  }

  /**
   * Attempt to claim an in-flight or completed speculative response for `finalQuestion`.
   * Returns `{ hit: true, flight, similarity, savedMs }` on match, or `{ hit: false }`.
   */
  claim(finalQuestion) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const flight = this.flight;
    if (!flight || flight.claimed || flight.abortController.signal.aborted) {
      return { hit: false };
    }

    const ageMs = Date.now() - flight.startedAt;
    if (ageMs > this.maxFlightAgeMs || flight.error) {
      this._abortFlight(flight.error ? 'error' : 'expired');
      return { hit: false };
    }

    const similarity = computeQuestionSimilarity(flight.question, finalQuestion);
    if (similarity < this.matchThreshold) {
      this._abortFlight('mismatch');
      return { hit: false, similarity };
    }

    flight.claimed = true;
    this._clearFlightTimer();
    this.flight = null;
    const savedMs = Math.max(0, Date.now() - flight.startedAt);
    this.stats.hits += 1;
    this.stats.totalSavedMs += savedMs;
    this.onStats({ ...this.stats });

    return {
      hit: true,
      flight,
      similarity,
      savedMs
    };
  }

  _clearFlightTimer() {
    if (this.flightTimer) {
      clearTimeout(this.flightTimer);
      this.flightTimer = null;
    }
  }

  _abortFlight(reason) {
    this._clearFlightTimer();
    if (!this.flight) return;
    if (!this.flight.claimed) {
      try { this.flight.abortController.abort(reason); } catch (_) {}
      this.stats.aborted += 1;
      this.onStats({ ...this.stats });
    }
    this.flight = null;
  }

  cancelAll() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this._clearFlightTimer();
    this._abortFlight('cancelled');
  }

  getStats() {
    return { ...this.stats };
  }
}

module.exports = {
  SpeculativePreflightController,
  computeQuestionSimilarity,
  normalizeText
};
