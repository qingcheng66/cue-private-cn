const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const publikModule = require('../src/publik');
const { MODES, formatTranscript } = require('../src/prompts');
const { detectCategory, buildInterviewContext, parseResume } = require('../src/interview-context');
const { DEFAULT_MODEL_ID } = require('../src/whisper-model-catalog');
const builderConfig = require('../electron-builder.cjs');

test('publik login gate, telemetry, and auto-updater are completely removed offline', async () => {
  assert.equal(publikModule.hasAppToken(), false);
  assert.equal(publikModule.DEFAULT_BASE_URL, '');
  const gate = await publikModule.ensureSignedIn({ close() {} });
  assert.equal(gate.choice, 'own_key');
  assert.equal(gate.key, '');

  assert.equal(builderConfig.publish, null);
  assert.ok(!builderConfig.files.includes('publik-updater.cjs'), 'electron-builder must not package deleted publik-updater.cjs');

  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(!mainSource.includes('publikModule.ensureSignedIn('), 'main.js must not invoke ensureSignedIn gate');
  assert.ok(!mainSource.includes('startUpdates'), 'main.js must not reference auto-updater');
  assert.ok(!mainSource.includes('publik:state'), 'main.js must not expose dead publik IPC');
});

test('Chinese & bilingual dual-mode prompts (interview outline + full-type online test solving)', () => {
  const saySys = MODES.say.buildSystem('=== 候选人真实简历与背景 ===\n后端架构师，熟悉 Go 与 Redis', '');
  assert.ok(saySys.includes('【1秒提纲】'));
  assert.ok(saySys.includes('【直出话术】'));
  assert.ok(saySys.includes('【防追问】'));
  assert.ok(saySys.includes('后端架构师'));

  const lcSys = MODES.leetcode.buildSystem('ignored resume', 'ignored style');
  assert.ok(lcSys.includes('单选题 / 多选题 / 判断题'));
  assert.ok(lcSys.includes('【答案汇总】'));
  assert.ok(lcSys.includes('ACM'));
  assert.ok(lcSys.includes('【完整代码】'));
  assert.ok(!lcSys.includes('ignored resume'), 'leetcode mode must stay free of personal resume noise');

  const formatted = formatTranscript([
    { channel: 'them', text: '请介绍一下你在高并发系统设计上的经验？' },
    { channel: 'you', text: '好的，我之前主导过日活千万的订单网关。' }
  ]);
  assert.ok(formatted.includes('面试官(Them): 请介绍一下你在高并发系统设计上的经验？'));
});

test('Chinese interview question classification & Chinese resume parsing', () => {
  assert.equal(detectCategory([{ channel: 'them', text: '能分享一个你遇到过最大的挑战和怎么解决的吗？' }]), 'behavioral');
  assert.equal(detectCategory([{ channel: 'them', text: '你为什么想离职看新机会？未来三年职业规划是什么？' }]), 'motivation');
  assert.equal(detectCategory([{ channel: 'them', text: '如果线上突然发生内存泄漏报警，你会怎么处理？' }]), 'situational');
  assert.equal(detectCategory([{ channel: 'them', text: '先做个自我介绍，讲讲你最近负责的核心项目。' }]), 'experience');
  assert.equal(detectCategory([{ channel: 'them', text: '你的期望薪资大概在什么范围？最快什么时候到岗？' }]), 'compensation');
  assert.equal(detectCategory([{ channel: 'them', text: '说说 Redis 缓存穿透和缓存雪崩有什么区别，怎么设计高并发秒杀系统？' }]), 'technical');

  const parsed = parseResume('张三\n个人简介\n5年全栈与分布式开发经验，专注高性能服务架构。\n工作经历\n某科技公司 高级工程师 负责核心交易链路重构，QPS提升3倍。\n专业技能\nGo, Python, Kubernetes, Redis, PostgreSQL');
  assert.ok(parsed && parsed.parsed);
  assert.ok(parsed.sections.experience.includes('QPS提升3倍'));

  const ctx = buildInterviewContext(
    {
      resumeText: '张三\n工作经历\n主导核心交易网关重构，延迟降低40%。',
      jobDescription: '招聘资深后端工程师，要求精通分布式架构与高并发调优。',
      starStories: '双十一峰值流量削峰改造项目：引入本地缓存+消息队列异步化，零故障扛住10万QPS。'
    },
    'say',
    [{ channel: 'them', text: '讲讲你印象最深的一次技术攻坚挑战？' }]
  );
  assert.ok(ctx.includes('双十一峰值流量削峰改造项目'));
  assert.ok(ctx.includes('目标岗位要求'));
});

test('Default Whisper model is multilingual (base) rather than English-only (base.en)', () => {
  assert.equal(DEFAULT_MODEL_ID, 'base');
});
