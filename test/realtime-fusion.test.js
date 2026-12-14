const test = require('node:test');
const assert = require('node:assert/strict');
const { stitchTailTranscript, extractPromptHint } = require('../src/whisper-tail-decoder');
const { UtteranceSegmenter } = require('../src/utterance-segmenter');
const { LocalWhisperTranscriber } = require('../src/local-whisper-transcriber');
const { SpeculativePreflightController, computeQuestionSimilarity } = require('../src/speculative-preflight');

function makeSpeechFrame(amplitude = 2500, samples = 480) {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(amplitude, i * 2);
  }
  return buf;
}

function makeSilenceFrame(samples = 480) {
  return Buffer.alloc(samples * 2);
}

test('stitchTailTranscript: stitches CJK character overlap and English word overlap without duplication', () => {
  assert.equal(
    stitchTailTranscript('请自我介绍一下你最近做过的', '最近做过的微服务架构项目。'),
    '请自我介绍一下你最近做过的微服务架构项目。'
  );
  assert.equal(
    stitchTailTranscript('Tell me about your recent', 'Your recent distributed cache design.'),
    'Tell me about your recent distributed cache design.'
  );
  assert.equal(
    stitchTailTranscript('你觉得 Redis 缓存雪崩', '缓存雪崩'),
    '你觉得 Redis 缓存雪崩'
  );
  assert.equal(
    extractPromptHint('A'.repeat(200), 50),
    'A'.repeat(50)
  );
});

test('LocalWhisperTranscriber tail-anchored mode: emits O(1) tail chunks, passes prompt hint, and fires onInterim + final onTranscript', async () => {
  const calls = [];
  const interims = [];
  const finals = [];

  const mockSession = {
    start: async () => {},
    stop: async () => {},
    abortInferences: () => {},
    transcribe: async (pcm, options = {}) => {
      calls.push({ bytes: pcm.length, prompt: options.prompt || '' });
      if (calls.length === 1) return '请介绍一下你在高并发';
      if (calls.length === 2) return '高并发场景下的限流';
      return '的限流方案设计？';
    }
  };

  const transcriber = new LocalWhisperTranscriber({
    sessionOptions: {},
    sessionFactory: () => mockSession,
    tailAnchored: true,
    tailWindowMs: 1000,
    tailOverlapMs: 300,
    onInterim: (ch, text) => interims.push({ ch, text }),
    onTranscript: (ch, text) => finals.push({ ch, text })
  });

  await transcriber.start();

  // Push 1.5 seconds of speech (50 frames * 30ms = 1500ms > 1000ms tailWindowMs)
  const speech = makeSpeechFrame(2500, 480);
  for (let i = 0; i < 50; i++) {
    transcriber.push('them', speech);
  }
  // Push 0.75s silence to trigger speech end (25 frames * 30ms)
  const silence = makeSilenceFrame(480);
  for (let i = 0; i < 25; i++) {
    transcriber.push('them', silence);
  }

  await transcriber.stop();

  assert.ok(calls.length >= 2, `Expected >= 2 tail calls, got ${calls.length}`);
  assert.equal(calls[1].prompt, '请介绍一下你在高并发');
  assert.ok(calls[1].bytes <= 45000, `Expected tail window < 42000 bytes, got ${calls[1].bytes}`);
  assert.ok(interims.length >= 1);
  assert.equal(interims[0].text, '请介绍一下你在高并发');
  assert.equal(finals.length, 1);
  assert.equal(finals[0].text, '请介绍一下你在高并发场景下的限流方案设计？');
});

test('SpeculativePreflightController: launches on interim question pause, buffers tokens, and flushes on claim hit', async () => {
  let aborted = false;
  let launchedPrompt = '';
  const controller = new SpeculativePreflightController({
    speculativeDelayMs: 25,
    matchThreshold: 0.78,
    startFlight: async ({ question, signal, onToken }) => {
      launchedPrompt = question;
      signal.addEventListener('abort', () => { aborted = true; });
      onToken('1. 先讲');
      onToken('结论：使用');
      onToken('令牌桶限流。');
    }
  });

  // Filler should NOT launch
  controller.onInterim('嗯好的收到');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(launchedPrompt, '');

  // Question interim SHOULD launch after 25ms
  controller.onInterim('Redis 缓存穿透和雪崩怎么解决');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(launchedPrompt, 'Redis 缓存穿透和雪崩怎么解决');
  assert.equal(aborted, false);

  // Final transcript with minor punctuation addition -> HIT
  const claim = controller.claim('Redis 缓存穿透和雪崩怎么解决？');
  assert.equal(claim.hit, true);
  assert.ok(claim.similarity >= 0.95);
  assert.equal(claim.flight.tokens.join(''), '1. 先讲结论：使用令牌桶限流。');
});

test('SpeculativePreflightController: aborts speculative flight when final transcript diverges', async () => {
  let abortedReason = null;
  const controller = new SpeculativePreflightController({
    speculativeDelayMs: 20,
    matchThreshold: 0.78,
    startFlight: ({ signal }) => new Promise(() => {
      signal.addEventListener('abort', () => { abortedReason = signal.reason || 'aborted'; });
    })
  });

  controller.onInterim('请问你用过 Kafka 吗？');
  await new Promise((r) => setTimeout(r, 40));

  const claim = controller.claim('请手写一个 LRU Cache 算法实现。');
  assert.equal(claim.hit, false);
  assert.equal(abortedReason, 'mismatch');
  assert.ok(computeQuestionSimilarity('请问你用过 Kafka 吗？', '请手写一个 LRU Cache 算法实现。') < 0.3);
});
