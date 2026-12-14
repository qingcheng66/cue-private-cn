const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractLatestCodeBlock,
  computeNudgedBounds,
  buildPreflightReport
} = require('../src/preflight-check');

test('extractLatestCodeBlock: strips markdown fences and picks full solution block', () => {
  const md = [
    '**【核心思路】** 哈希表一次遍历',
    '```python',
    'class Solution:',
    '    def twoSum(self, nums, target):',
    '        seen = {}',
    '        for i, x in enumerate(nums):',
    '            if target - x in seen:',
    '                return [seen[target - x], i]',
    '            seen[x] = i',
    '```',
    '**【复杂度】** 时间 `O(n)`'
  ].join('\n');

  const code = extractLatestCodeBlock(md);
  assert.ok(code.startsWith('class Solution:'));
  assert.ok(!code.includes('```'));
  assert.equal(extractLatestCodeBlock('**【答案】B、C**'), '【答案】B、C');
});

test('computeNudgedBounds: nudges and resets overlay while clamping inside display workArea', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  const initial = { x: 390, y: 10, width: 1140, height: 600 };

  const movedRight = computeNudgedBounds(initial, workArea, 'right', { stepPx: 60, mainW: 580, sideW: 280 });
  assert.equal(movedRight.x, 450);

  const clampedTop = computeNudgedBounds(initial, workArea, 'up', { stepPx: 100, mainW: 580, sideW: 280 });
  assert.equal(clampedTop.y, 0);

  const reset = computeNudgedBounds({ x: 900, y: 400, width: 1140, height: 600 }, workArea, 'reset', { mainW: 580, sideW: 280 });
  assert.equal(reset.x + 280, Math.round((1920 - 580) / 2));
  assert.equal(reset.y, 6);
});

test('buildPreflightReport: flags missing LLM key, shortcut conflicts, and passes full green setup', () => {
  const bad = buildPreflightReport({
    platform: 'win32',
    winBuild: 22631,
    isLocalConsole: true,
    shortcutState: { say: true, leetcode: false, passthrough: true, copyCode: true },
    settings: { resumeText: '', localWhisper: { modelId: 'base.en', language: 'auto' } },
    llmReady: false,
    llmError: '尚未填写 API Key',
    sttAvailable: false,
    draftsCount: 5,
    userDataWritable: true
  });
  assert.equal(bad.status, 'action_needed');
  assert.equal(bad.counts.fail, 1);
  assert.ok(bad.checks.find((c) => c.id === 'shortcuts').level === 'warn');
  assert.ok(bad.checks.find((c) => c.id === 'stt').level === 'warn');

  const green = buildPreflightReport({
    platform: 'win32',
    winBuild: 22631,
    isLocalConsole: true,
    shortcutState: { say: true, leetcode: true, passthrough: true, copyCode: true },
    settings: { resumeText: '五年后端高并发架构经验，主导九万QPS核心交易网关重构与多级缓存容灾设计。', jobDescription: '资深后端工程师', localWhisper: { modelId: 'base', language: 'auto' } },
    llmReady: true,
    llmProviderName: 'Gemini',
    llmModel: 'gemini-2.5-flash',
    sttAvailable: true,
    sttProviders: ['gemini'],
    draftsCount: 5,
    userDataWritable: true
  });
  assert.equal(green.status, 'ready');
  assert.equal(green.counts.fail, 0);
  assert.equal(green.counts.warn, 0);
  assert.equal(green.counts.pass, 6);
});
