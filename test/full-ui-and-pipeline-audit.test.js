const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('UI Scrims & Click-Through Audit: every modal scrim in index.html is whitelisted in renderer.js mousemove hit-test and styles.css', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'renderer/styles.css'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');

  const scrimIds = [...html.matchAll(/\bid=["']([a-z0-9-]+-scrim)["']/g)].map((m) => m[1]);
  assert.equal(scrimIds.length, 6, 'found all 6 active modal scrims with zero dead modals');

  const hitTestLine = js.split('\n').find((l) => l.includes('el.closest') && l.includes('#settings-scrim'));
  assert.ok(hitTestLine, 'found click-through hit-test line in renderer.js');

  for (const id of scrimIds) {
    assert.ok(hitTestLine.includes(`#${id}`), `renderer.js click-through whitelist must include #${id}`);
    assert.ok(css.includes(`#${id}`), `styles.css must style #${id}`);
  }

  // Ensure zero calls to undefined escapeHtml in renderer.js (renderer uses esc())
  assert.ok(!/\bescapeHtml\s*\(/.test(js), 'renderer.js must not call undefined escapeHtml()');
});

test('Deepgram Nova-3 Streaming STT Audit: default auto/zh never uses language=multi (which drops Mandarin Chinese)', () => {
  const { createStreamingSTT } = require('../src/stt-streaming');
  const autoRes = createStreamingSTT(
    { sttProvider: 'deepgram', apiKeys: { deepgram: 'dg_test_key' }, localWhisper: { language: 'auto' } },
    'them',
    { onTranscript: () => {}, onInterim: () => {}, onError: () => {}, onStatusChange: () => {} }
  );
  assert.equal(autoRes.type, 'streaming');
  assert.equal(autoRes.instance.language, 'auto');

  // Verify URL construction logic in source uses zh-CN for non-en, never 'multi'
  const sttSrc = fs.readFileSync(path.join(ROOT, 'src/stt-streaming.js'), 'utf8');
  assert.ok(!sttSrc.includes(": 'multi'"), 'Deepgram Nova-3 must not fall back to multi for Chinese interviews');
  assert.ok(sttSrc.includes("this.language === 'en' ? 'en' : 'zh-CN'"));
});

test('Multi-Turn Follow-Up Context & Hybrid Technical STAR Context Audit', () => {
  const { MODES } = require('../src/prompts');
  const { buildInterviewContext } = require('../src/interview-context');

  // answerThis must include recent transcript turns so follow-up pronouns ("那如果这个节点挂了呢？") resolve properly
  const built = MODES.answerThis.build({
    transcript: [
      { channel: 'them', text: '讲讲你们的 Redis 多级缓存网关架构？' },
      { channel: 'you', text: '我们在网关层加了本地缓存配合 SingleFlight 单飞锁。' }
    ],
    userText: '那如果持有单飞锁的这个节点突然挂了怎么办？'
  });
  assert.ok(built.includes('SingleFlight 单飞锁'), 'answerThis prompt includes recent conversation history');
  assert.ok(built.includes('持有单飞锁的这个节点突然挂了怎么办'), 'answerThis prompt includes target question');

  // Technical category questions must still inject starStories so answers cite real project metrics
  const ctx = buildInterviewContext(
    {
      resumeText: '5年分布式后端研发经验',
      starStories: '核心订单网关改造：峰值从 2.5万 QPS 提升至 9万 QPS，P99 降至 38ms'
    },
    'say',
    [{ channel: 'them', text: '高并发下怎么防止缓存雪崩和索引失效？' }]
  );
  assert.ok(ctx && ctx.includes('9万 QPS'), 'technical questions still receive compact STAR project metrics');
});

test('Permissions window & Self-Occlusion Screenshot Guard Audit', () => {
  const permHtml = fs.readFileSync(path.join(ROOT, 'renderer/permissions.html'), 'utf8');
  assert.ok(permHtml.includes('首次运行 · 系统权限授权'));
  assert.ok(!permHtml.includes('cue needs your permission'));

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('async function captureCleanScreen()'), 'main.js wraps screenshot capture with self-occlusion guard');
  assert.ok(mainSrc.includes('recentSelfEcho'), 'main.js filters speaker-bleed self-echo from triggering auto-answer');
});
