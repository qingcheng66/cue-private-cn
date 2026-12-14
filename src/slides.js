// Slides — 屏幕画面/幻灯片/切换题目自动变化检测（纯内存哈希对比，不落盘图片）
const crypto = require('crypto');

const DEFAULT_THRESHOLD = 5;
const DEFAULT_STABLE_REQUIRED = 2;
const DEFAULT_MAX_SLIDES = 50;

function toGray(width, height, rgba) {
  const n = width * height;
  const gray = new Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4] || 0;
    const g = rgba[i * 4 + 1] || 0;
    const b = rgba[i * 4 + 2] || 0;
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  return gray;
}

function downsample8x8(width, height, gray) {
  const out = new Array(64).fill(0);
  const counts = new Array(64).fill(0);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const ox = Math.min(7, Math.floor((x * 8) / width));
      const oy = Math.min(7, Math.floor((y * 8) / height));
      const idx = oy * 8 + ox;
      out[idx] += gray[y * width + x];
      counts[idx] += 1;
    }
  }
  for (let i = 0; i < 64; i++) {
    if (counts[i]) out[i] /= counts[i];
  }
  return out;
}

function hashRGBA(width, height, rgba) {
  if (!width || !height || !rgba || rgba.length < width * height * 4) return null;
  if (width < 8 || height < 8) return null;
  const gray = toGray(width, height, rgba);
  const small = downsample8x8(width, height, gray);
  const avg = small.reduce((a, b) => a + b, 0) / 64;
  let h = 0n;
  for (let i = 0; i < 64; i++) {
    if (small[i] > avg) h |= 1n << BigInt(i);
  }
  return h.toString(16).padStart(16, '0');
}

function popcountBigInt(x) {
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

function hammingDistance(hashA, hashB) {
  if (!hashA || !hashB) return Infinity;
  try {
    const a = BigInt('0x' + hashA);
    const b = BigInt('0x' + hashB);
    return popcountBigInt(a ^ b);
  } catch {
    return Infinity;
  }
}

function shouldEmitSlide(lastHash, newHash, opts = {}) {
  const threshold = opts.threshold != null ? opts.threshold : DEFAULT_THRESHOLD;
  const requiredStable = opts.requiredStable != null ? opts.requiredStable : DEFAULT_STABLE_REQUIRED;
  const stableCount = opts.stableCount || 0;
  if (!newHash) return { emit: false, stableCount: 0 };
  if (!lastHash) return { emit: true, stableCount: requiredStable };
  const dist = hammingDistance(lastHash, newHash);
  if (dist <= threshold) return { emit: false, stableCount: 0, distance: dist };
  const next = stableCount + 1;
  if (next >= requiredStable) return { emit: true, stableCount: next, distance: dist };
  return { emit: false, stableCount: next, distance: dist };
}

function createSlideStore(opts = {}) {
  const max = opts.maxSlides || DEFAULT_MAX_SLIDES;
  let slides = [];
  return {
    list() { return slides.slice(); },
    count() { return slides.length; },
    clear() { slides = []; },
    add({ hash, caption, txStart, txEnd }) {
      const slide = {
        id: crypto.randomBytes(8).toString('hex'),
        ts: Date.now(),
        hash: hash || null,
        caption: String(caption || '').trim(),
        txStart: txStart != null ? txStart : 0,
        txEnd: txEnd != null ? txEnd : txStart != null ? txStart : 0
      };
      slides.push(slide);
      if (slides.length > max) slides.splice(0, slides.length - max);
      return slide;
    }
  };
}

function clampSlidesConfig(input = {}) {
  const intervalMs = Math.max(1500, Math.min(15000, Number(input.intervalMs) || 3000));
  const threshold = Math.max(0, Math.min(20, Number(input.threshold) || DEFAULT_THRESHOLD));
  const maxSlides = Math.max(10, Math.min(200, Number(input.maxSlides) || DEFAULT_MAX_SLIDES));
  return {
    enabled: !!input.enabled,
    intervalMs,
    threshold,
    maxSlides,
    stableRequired: DEFAULT_STABLE_REQUIRED
  };
}

function buildSlideSystem() {
  return '你是屏幕画面实时摘要助手。请用简体中文极简概括截图内容：第一行写出画面标题或题目主题，随后用 3–5 条要点提取关键数据、图表结论或题目核心信息。纯文本输出，不要任何开场白。';
}

function buildSlideUser(transcriptSlice) {
  const lines = (transcriptSlice || [])
    .map((t) => (t.channel === 'them' ? 'Them: ' : 'You: ') + t.text)
    .join('\n');
  return '请提取当前屏幕画面的核心信息。' +
    (lines ? '\n\n近期对话上下文：\n' + lines.slice(0, 1200) : '');
}

module.exports = {
  DEFAULT_THRESHOLD,
  DEFAULT_STABLE_REQUIRED,
  DEFAULT_MAX_SLIDES,
  toGray,
  downsample8x8,
  hashRGBA,
  hammingDistance,
  shouldEmitSlide,
  createSlideStore,
  clampSlidesConfig,
  buildSlideSystem,
  buildSlideUser
};
