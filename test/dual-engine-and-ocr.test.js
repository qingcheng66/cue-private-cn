const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { classifyUtteranceBoundary, createAutoQuestionController } = require('../src/question-detector');
const { analyzeOcrLayout, buildOcrAugmentedPrompt, recognizeScreenText } = require('../src/screen-ocr');
const {
  createLLM,
  resolveSettingsForMode,
  providerSupportsVision,
  geminiGenerationConfig,
  CURRENT_GROQ_FAST_DEFAULT,
  CURRENT_GROQ_SMART_DEFAULT
} = require('../src/llm');
const { createExamSheetStore } = require('../src/exam-sheet');

test('3-State Semantic Boundary Truncation: preamble buffering, terminal fast-track (120ms), incomplete clause hold (1350ms), and supersede merge', async () => {
  // 1. Preamble statement (not a question yet) -> state === 'preamble'
  const pre = classifyUtteranceBoundary('我看你简历上写做过九万并发的订单核心网关重构');
  assert.equal(pre.state, 'preamble');
  assert.equal(pre.isQuestion, false);

  // 2. Incomplete dangling clause -> state === 'incomplete', recommendedWaitMs === 1350
  const inc = classifyUtteranceBoundary('那如果当时线上突然出现了');
  assert.equal(inc.state, 'incomplete');
  assert.equal(inc.recommendedWaitMs, 1350);

  // 3. Complete terminal question -> state === 'complete_question', isTerminalFast === true, recommendedWaitMs === 120
  const comp = classifyUtteranceBoundary('你们是怎么解决缓存击穿问题的？');
  assert.equal(comp.state, 'complete_question');
  assert.equal(comp.isTerminalFast, true);
  assert.equal(comp.recommendedWaitMs, 120);

  // 4. Preamble merges automatically into the subsequent real question, and rapid follow-up triggers onSupersedeQuestion
  const detected = [];
  const superseded = [];
  const ctrl = createAutoQuestionController({
    debounceMs: 0,
    cooldownMs: 0,
    supersedeWindowMs: 2400,
    onQuestionDetected: (q) => detected.push(q),
    onSupersedeQuestion: (merged) => superseded.push(merged)
  });

  ctrl.onInterviewerTurn('我看你简历上写做过九万并发的订单核心网关重构');
  assert.equal(detected.length, 0, 'preamble must buffer without premature firing');

  ctrl.onInterviewerTurn('当时你们是怎么解决缓存击穿问题的？');
  assert.equal(detected.length, 1);
  assert.ok(detected[0].includes('九万并发的订单核心网关重构'), 'preamble merged into question');
  assert.ok(detected[0].includes('怎么解决缓存击穿问题'));

  // Immediate follow-up continuation within 2.4s window -> triggers Abort & Supersede
  ctrl.onInterviewerTurn('另外内存开销你们怎么控制的？');
  assert.equal(superseded.length, 1);
  assert.ok(superseded[0].includes('怎么解决缓存击穿问题'));
  assert.ok(superseded[0].includes('补充追问：另外内存开销你们怎么控制的？'));
});

test('Scene-Split Dual-Engine Router: interview routes to fastest configured ultra-low-TTFT engine while exam routes to Smart flagship', () => {
  const baseSettings = {
    provider: 'gemini',
    smart: false,
    interviewProvider: 'auto_fastest',
    examOcrEnabled: true,
    examUseSmart: true,
    apiKeys: {
      cerebras: 'csk-live-key',
      groq: 'gsk-live-key',
      gemini: 'AIza-live-key',
      deepseek: 'sk-ds-key'
    },
    models: {
      cerebras: { fast: 'qwen-3.8-27b', smart: 'qwen-3.8-27b' },
      groq: { fast: 'llama-3.1-8b-instant', smart: 'llama-3.3-70b-versatile' }, // retired IDs to verify self-heal
      gemini: { fast: 'gemini-3.8-flash', smart: 'gemini-3.1-pro-preview' },
      deepseek: { fast: 'deepseek-flash', smart: 'deepseek-v4-pro' }
    }
  };

  // 1. Live interview mode ('answerThis' / 'say') automatically selects Cerebras first
  const ivSettings = resolveSettingsForMode(baseSettings, 'answerThis');
  assert.equal(ivSettings.provider, 'cerebras');
  assert.equal(ivSettings.smart, false);
  assert.equal(ivSettings.zeroThinking, true);
  const ivLlm = createLLM(ivSettings);
  assert.equal(ivLlm.provider, 'cerebras');
  assert.equal(ivLlm.model, 'qwen-3.8-27b');

  // 2. When Cerebras key is absent, 'auto_fastest' picks Groq LPU and self-heals retired llama-3.1-8b-instant -> qwen/qwen3.8-27b
  const noCerebras = { ...baseSettings, apiKeys: { ...baseSettings.apiKeys, cerebras: '' } };
  const ivGroqSettings = resolveSettingsForMode(noCerebras, 'say');
  assert.equal(ivGroqSettings.provider, 'groq');
  const groqLlm = createLLM(ivGroqSettings);
  assert.equal(groqLlm.model, CURRENT_GROQ_FAST_DEFAULT);

  // Verify Groq smart tier self-heal as well
  const groqSmartLlm = createLLM({ ...noCerebras, provider: 'groq', smart: true });
  assert.equal(groqSmartLlm.model, CURRENT_GROQ_SMART_DEFAULT);

  // 3. Exam mode ('leetcode') keeps primary provider (Gemini) and upgrades to Smart flagship model
  const examSettings = resolveSettingsForMode(baseSettings, 'leetcode');
  assert.equal(examSettings.provider, 'gemini');
  assert.equal(examSettings.smart, true);
  assert.equal(examSettings.zeroThinking, false);
  const examLlm = createLLM(examSettings);
  assert.equal(examLlm.visionModel, 'gemini-3.1-pro-preview');

  // 4. Gemini flash-lite minimal thinking config vs standard flash low thinking
  const liteCfg = geminiGenerationConfig({ system: 's', maxTokens: 700, thinking: false, model: 'gemini-3.5-flash-lite' });
  assert.deepEqual(liteCfg.thinkingConfig, { thinkingLevel: 'minimal' });
  const stdCfg = geminiGenerationConfig({ system: 's', maxTokens: 700, thinking: false, model: 'gemini-3.8-flash' });
  assert.deepEqual(stdCfg.thinkingConfig, { thinkingLevel: 'low' });
});

test('Screen OCR Layout Denoising, Vision/Text-Only Augmentation & ExamSheet OCR Persistence', async () => {
  const rawOcr = [
    'Google Chrome',
    'https://leetcode.cn/problems/lru-cache/',
    '146. LRU 缓存机制',
    '请你设计并实现一个满足  LRU (最近最少使用) 缓存 约束的数据结构。',
    'class LRUCache {',
    'public:',
    '    LRUCache(int capacity) {',
    '    }'
  ].join('\n');

  const layout = analyzeOcrLayout(rawOcr);
  assert.equal(layout.usable, true);
  assert.equal(layout.hasCodeSignature, true);
  assert.ok(!layout.cleanText.includes('https://leetcode.cn'), 'browser URL bar noise stripped');
  assert.ok(layout.cleanText.includes('LRUCache(int capacity)'));

  // Vision model gets hybrid calibration prompt; text-only model (DeepSeek / Cerebras / Groq) gets standalone OCR prompt
  assert.equal(providerSupportsVision('gemini', 'gemini-3.1-pro-preview'), true);
  assert.equal(providerSupportsVision('deepseek', 'deepseek-v4-pro'), false);
  assert.equal(providerSupportsVision('cerebras', 'qwen-3.8-27b'), false);
  assert.equal(providerSupportsVision('ollama', 'qwen2.5vl:7b'), true);
  assert.equal(providerSupportsVision('ollama', 'qwen2.5-coder:7b'), false);

  const visionPrompt = buildOcrAugmentedPrompt('请解答屏幕题目', layout, { modelSupportsVision: true });
  assert.ok(visionPrompt.includes('本机离线高精度 OCR 提取的屏幕精确字符对照'));

  const textOnlyPrompt = buildOcrAugmentedPrompt('请解答屏幕题目', layout, { modelSupportsVision: false });
  assert.ok(textOnlyPrompt.includes('=== 屏幕题目与编辑器 OCR 原文 ==='));
  assert.ok(textOnlyPrompt.includes('class LRUCache'));

  // Mocked native OCR execution (darwin swift path)
  const fakePngDataUrl = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64');
  const ocrRes = await recognizeScreenText(fakePngDataUrl, {
    platform: 'darwin',
    execFn: (_cmd, _args, _opts, cb) => cb(null, rawOcr, '')
  });
  assert.equal(ocrRes.ok, true);
  assert.equal(ocrRes.engine, 'macos-vision');
  assert.ok(ocrRes.cleanText.includes('146. LRU 缓存机制'));

  // ExamSheet persists ocrText and exports it in Markdown report
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-exam-ocr-'));
  const sheet = createExamSheetStore({ filePath: path.join(tmpDir, 'exam-sheet.json') });
  const q = sheet.recordQuestion({
    imageDataUrl: fakePngDataUrl,
    status: 'analyzing',
    ocrText: ocrRes.cleanText,
    ocrEngine: ocrRes.engine,
    ocrElapsedMs: 95
  });
  sheet.saveAnalysisResult(q.id, '【核心思路】哈希表 + 双向链表 O(1)\n```cpp\nclass LRUCache {};\n```');
  const md = sheet.exportMarkdown();
  assert.ok(md.includes('#### 原题离线 OCR 提取文本'));
  assert.ok(md.includes('LRUCache(int capacity)'));
});
