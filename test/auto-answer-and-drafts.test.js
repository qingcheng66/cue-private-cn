const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { detectInterviewerQuestion, createAutoQuestionController } = require('../src/question-detector');
const { createRehearsalDraftStore, parseGeneratedDraftsJson } = require('../src/rehearsal-drafts');

test('QuestionDetector: detects Chinese and English interview questions (with or without question marks) and ignores filler', () => {
  assert.equal(detectInterviewerQuestion('好的').isQuestion, false);
  assert.equal(detectInterviewerQuestion('嗯嗯，明白了').isQuestion, false);
  assert.equal(detectInterviewerQuestion('Okay, got it.').isQuestion, false);

  assert.equal(detectInterviewerQuestion('请先简单介绍一下你自己和最近做的项目').isQuestion, true);
  assert.equal(detectInterviewerQuestion('如果线上突然出现大量超时报警你会怎么排查').isQuestion, true);
  assert.equal(detectInterviewerQuestion('说说 Redis 和 Memcached 有什么区别').isQuestion, true);
  assert.equal(detectInterviewerQuestion('你当时的期望薪资大概是多少').isQuestion, true);

  assert.equal(detectInterviewerQuestion('Tell me about a time you handled a production incident.').isQuestion, true);
  assert.equal(detectInterviewerQuestion('How would you design a distributed rate limiter?').isQuestion, true);

  const triggered = [];
  const ctrl = createAutoQuestionController({
    debounceMs: 0,
    cooldownMs: 0,
    onQuestionDetected: (q) => triggered.push(q)
  });
  ctrl.onInterviewerTurn('好的');
  assert.equal(triggered.length, 0);
  ctrl.onInterviewerTurn('讲讲你在核心网关重构里遇到的最大挑战是什么');
  assert.equal(triggered.length, 1);
  assert.ok(triggered[0].includes('最大挑战'));
});

test('RehearsalDraftStore: starter templates never contaminate prompt context until personalized, plus CRUD and AI JSON parser', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-drafts-test-'));
  const filePath = path.join(tmpDir, 'rehearsal-drafts.json');
  const store = createRehearsalDraftStore({ filePath });

  const defaults = store.list();
  assert.ok(defaults.length >= 5);

  // Unedited starter templates (isTemplate: true) must NOT inject fake persona into LLM prompt context
  assert.equal(store.buildPromptContext('先做个自我介绍吧，简单介绍下你的背景'), '');
  assert.equal(store.matchQuestion('先做个自我介绍吧', 1, { includeTemplates: false }).length, 0);

  // Once user customizes a draft via upsert, it becomes active (isTemplate: false) for 0ms match & prompt context
  store.upsert({
    id: 'draft_incident',
    title: '线上突发故障应急排查',
    keywords: ['超时', '报警', '排查', '止损'],
    outline: '第一步先降级止损 → 定位根因 → 复盘兜底',
    script: '我的原则是先止损再查根因：第一步先切流降级保主链路。'
  });

  const liveHits = store.matchQuestion('线上如果遇到大量超时报警你怎么排查和止损？', 1, { includeTemplates: false });
  assert.equal(liveHits.length, 1);
  assert.equal(liveHits[0].draft.isTemplate, false);

  const ctx = store.buildPromptContext('线上如果遇到大量超时报警你怎么排查和止损？');
  assert.ok(ctx.includes('提前预演准备好的标准草稿'));
  assert.ok(ctx.includes('先止损再查根因'));

  const parsed = parseGeneratedDraftsJson('```json\n[{"title":"系统设计预演","keywords":["秒杀","高并发"],"outline":"削峰→限流→扣减","script":"我会采用消息队列削峰…"}]\n```');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, '系统设计预演');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
