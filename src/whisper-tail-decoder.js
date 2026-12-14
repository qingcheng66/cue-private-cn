/**
 * Tail-Anchored Incremental Decoding & Overlap Stitching for Local Whisper
 * Inspired by KoljaB/RealtimeSTT (--preview-input-mode tail) & ufal/whisper_streaming (LocalAgreement)
 */

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const BOUNDARY_PUNCT_RE = /^[\s，。！？、；：,.!?;:'"“”‘’()（）\-…]+|[\s，。！？、；：,.!?;:'"“”‘’()（）\-…]+$/g;

function stripBoundaryPunct(str) {
  return String(str || '').replace(BOUNDARY_PUNCT_RE, '');
}

function normalizeForOverlap(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’()（）\-…]/g, '');
}

/**
 * Find the longest overlap between the suffix of `confirmedPrefix` and the prefix of `tailText`
 * and stitch them together seamlessly without duplicating overlapping words/characters.
 */
function stitchTailTranscript(confirmedPrefix, tailText) {
  const prefix = String(confirmedPrefix || '').trim();
  const tail = String(tailText || '').trim();
  if (!prefix) return tail;
  if (!tail) return prefix;

  const normPrefix = normalizeForOverlap(prefix);
  const normTail = normalizeForOverlap(tail);
  if (!normTail) return prefix;
  if (!normPrefix) return tail;

  // If the normalized tail is already completely contained at the end of prefix, no new words arrived
  if (normPrefix.endsWith(normTail)) {
    return prefix;
  }

  // 1. Try character-level normalized overlap (works great for CJK and mixed CJK/English)
  const maxCheck = Math.min(normPrefix.length, normTail.length, 24);
  let bestOverlapChars = 0;
  for (let len = maxCheck; len >= 2; len--) {
    const suffixSlice = normPrefix.slice(normPrefix.length - len);
    const prefixSlice = normTail.slice(0, len);
    if (suffixSlice === prefixSlice) {
      bestOverlapChars = len;
      break;
    }
  }

  if (bestOverlapChars >= 2) {
    // Map `bestOverlapChars` normalized characters back to raw index in `tail`
    let matchedNorm = 0;
    let rawCutIndex = 0;
    for (let i = 0; i < tail.length; i++) {
      const ch = tail[i];
      if (!/[\s，。！？、；：,.!?;:'"“”‘’()（）\-…]/.test(ch)) {
        matchedNorm++;
      }
      if (matchedNorm >= bestOverlapChars) {
        rawCutIndex = i + 1;
        break;
      }
    }
    // Skip any immediate leading punctuation/space right after the overlap cut
    let remainder = tail.slice(rawCutIndex).replace(/^[\s，。、；：,.;:]+/, '');
    if (!remainder) return prefix;
    const needsSpace = !CJK_CHAR_RE.test(prefix.slice(-1)) && !CJK_CHAR_RE.test(remainder[0]);
    return needsSpace ? `${prefix} ${remainder}` : `${prefix}${remainder}`;
  }

  // 2. Fallback: word-level overlap for space-separated English phrases
  const prefixWords = prefix.split(/\s+/);
  const tailWords = tail.split(/\s+/);
  const maxWordOverlap = Math.min(prefixWords.length, tailWords.length, 8);
  let bestWordOverlap = 0;
  for (let w = maxWordOverlap; w >= 1; w--) {
    const pSlice = prefixWords.slice(prefixWords.length - w).map((s) => stripBoundaryPunct(s).toLowerCase()).join(' ');
    const tSlice = tailWords.slice(0, w).map((s) => stripBoundaryPunct(s).toLowerCase()).join(' ');
    if (pSlice && pSlice === tSlice) {
      bestWordOverlap = w;
      break;
    }
  }

  if (bestWordOverlap >= 1) {
    const remainderWords = tailWords.slice(bestWordOverlap);
    if (remainderWords.length === 0) return prefix;
    return `${prefix} ${remainderWords.join(' ')}`;
  }

  // 3. No overlap detected: join cleanly
  const needsSpace = !CJK_CHAR_RE.test(prefix.slice(-1)) && !CJK_CHAR_RE.test(tail[0]);
  return needsSpace ? `${prefix} ${tail}` : `${prefix}${tail}`;
}

/**
 * Extract the trailing context from confirmed text to feed as Whisper `prompt` conditioning.
 */
function extractPromptHint(confirmedPrefix, maxChars = 120) {
  const text = String(confirmedPrefix || '').trim();
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

module.exports = {
  stitchTailTranscript,
  extractPromptHint,
  normalizeForOverlap
};
