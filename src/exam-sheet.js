// exam-sheet.js — 手动抓屏记题、按需主动发起分析与后台「总答卷」持久化管理引擎
// 设计原则：绝不后台盲目自动轮询答题；每次由用户手动记题（仅存题 / 记题并分析），
// 后台统一编号归档每道题的截图、题型、首行答案摘要、完整解析与复核标记，汇总成完整答卷。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * 从大模型返回的 Markdown 文本中提取精简答案徽章与题型分类，供总答卷答题卡一览展示。
 */
function extractAnswerSummary(markdown) {
  const text = String(markdown || '').trim();
  if (!text) return { questionType: '未分析', summaryAnswer: '待分析' };

  // 1. 同屏多题答案汇总
  const multiMatch = text.match(/【答案汇总】\s*([^\n*]+)/);
  if (multiMatch && multiMatch[1]) {
    return {
      questionType: '多题汇总',
      summaryAnswer: multiMatch[1].replace(/\*+/g, '').trim().slice(0, 48)
    };
  }

  // 2. 单选 / 多选 / 判断 / 填空首行【答案】
  const ansMatch = text.match(/【答案】\s*([^\n]+)/);
  if (ansMatch && ansMatch[1]) {
    const clean = ansMatch[1].replace(/\*+/g, '').trim();
    // 提取前部选项字母或核心短答案（如 "B（附核心词）" -> "B" 或保留短文本）
    const optMatch = clean.match(/^([A-H](?:[、,\s/]+[A-H])*)(?=[\s（(。，]|$)/i);
    return {
      questionType: optMatch ? '客观选择题' : '填空/简答题',
      summaryAnswer: optMatch ? optMatch[1].toUpperCase().replace(/\s+/g, '') : clean.slice(0, 32)
    };
  }

  // 3. 算法编程题或 SQL 代码题
  if (/```sql/i.test(text)) {
    return { questionType: 'SQL 题', summaryAnswer: 'SQL 已生成' };
  }
  if (/```/.test(text) || /【完整代码】|【核心思路】/.test(text)) {
    const ideaMatch = text.match(/【核心思路】[:：]?\s*([^\n]+)/);
    const shortIdea = ideaMatch && ideaMatch[1]
      ? ideaMatch[1].replace(/\*+/g, '').trim().slice(0, 22)
      : '代码已解答';
    return { questionType: '编程算法题', summaryAnswer: shortIdea };
  }

  // 4. 兜底取首行有效文字
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) || '';
  return {
    questionType: '综合问答题',
    summaryAnswer: firstLine.replace(/[*#`>-]/g, '').trim().slice(0, 28) || '已解答'
  };
}

function createExamSheetStore({ filePath }) {
  let state = null;

  function ensureLoaded() {
    if (state) return state;
    try {
      if (filePath && fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.items)) {
          state = {
            title: parsed.title || '线上测试答卷',
            startedAt: parsed.startedAt || Date.now(),
            nextSeq: Number(parsed.nextSeq) || (parsed.items.length + 1),
            items: parsed.items
          };
          return state;
        }
      }
    } catch (e) {
      console.error('[exam-sheet] load error:', e && e.message);
    }
    state = {
      title: '线上测试答卷',
      startedAt: Date.now(),
      nextSeq: 1,
      items: []
    };
    return state;
  }

  function persist() {
    if (!filePath || !state) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch (e) {
      console.error('[exam-sheet] save error:', e && e.message);
    }
  }

  function getStats() {
    const s = ensureLoaded();
    const total = s.items.length;
    const solved = s.items.filter((i) => i.status === 'solved').length;
    const pending = s.items.filter((i) => i.status === 'pending' || i.status === 'error').length;
    const analyzing = s.items.filter((i) => i.status === 'analyzing').length;
    const flagged = s.items.filter((i) => !!i.flagged).length;
    return { total, solved, pending, analyzing, flagged };
  }

  /**
   * 获取脱敏/轻量视图给前端渲染总答卷列表（保留截图缩略 DataURL 以供回看原题）
   */
  function getOverview() {
    const s = ensureLoaded();
    return {
      title: s.title,
      startedAt: s.startedAt,
      stats: getStats(),
      items: s.items.slice()
    };
  }

  /**
   * 手动抓屏记录一道新题目（默认 status='pending' 仅存题，或 'analyzing' 准备立即分析）
   */
  function recordQuestion({ imageDataUrl = null, userNote = '', status = 'pending', ocrText = '', ocrEngine = '', ocrElapsedMs = 0 } = {}) {
    const s = ensureLoaded();
    const now = Date.now();
    const item = {
      id: 'q_' + crypto.randomBytes(6).toString('hex'),
      seq: s.nextSeq++,
      createdAt: now,
      updatedAt: now,
      status, // 'pending' | 'analyzing' | 'solved' | 'error'
      questionType: status === 'analyzing' ? '分析中…' : '待分析',
      summaryAnswer: status === 'analyzing' ? '推理中…' : '待发起分析',
      fullAnalysis: '',
      userNote: String(userNote || '').trim(),
      flagged: false,
      ocrText: String(ocrText || '').trim(),
      ocrEngine: String(ocrEngine || ''),
      ocrElapsedMs: Number(ocrElapsedMs) || 0,
      imageDataUrl: imageDataUrl || null
    };
    s.items.push(item);
    // 最多保留最近 120 道题记录、其中最近 10 道题保留高清原题截图，防止超长考试 JSON 与 IPC 体积膨胀
    const MAX_EXAM_ITEMS = 120;
    if (s.items.length > MAX_EXAM_ITEMS) {
      s.items.splice(0, s.items.length - MAX_EXAM_ITEMS);
    }
    const MAX_STORED_IMAGES = 10;
    let imgCount = 0;
    for (let idx = s.items.length - 1; idx >= 0; idx--) {
      if (s.items[idx].imageDataUrl) {
        imgCount++;
        if (imgCount > MAX_STORED_IMAGES) s.items[idx].imageDataUrl = null;
      }
    }
    persist();
    return item;
  }

  function getQuestion(id) {
    const s = ensureLoaded();
    return s.items.find((i) => i.id === id) || null;
  }

  function markAnalyzing(id) {
    const item = getQuestion(id);
    if (!item) return null;
    item.status = 'analyzing';
    item.summaryAnswer = '推理中…';
    item.updatedAt = Date.now();
    persist();
    return item;
  }

  function saveOcrResult(id, ocrInfo = {}) {
    const item = getQuestion(id);
    if (!item || !ocrInfo) return null;
    if (typeof ocrInfo.cleanText === 'string' && ocrInfo.cleanText.trim()) {
      item.ocrText = ocrInfo.cleanText.trim().slice(0, 6500);
    }
    if (ocrInfo.engine) item.ocrEngine = String(ocrInfo.engine);
    if (Number.isFinite(ocrInfo.elapsedMs)) item.ocrElapsedMs = Number(ocrInfo.elapsedMs);
    item.updatedAt = Date.now();
    persist();
    return item;
  }

  function saveAnalysisResult(id, markdownText) {
    const item = getQuestion(id);
    if (!item) return null;
    const extracted = extractAnswerSummary(markdownText);
    item.status = 'solved';
    item.questionType = extracted.questionType;
    item.summaryAnswer = extracted.summaryAnswer;
    item.fullAnalysis = String(markdownText || '').trim();
    item.updatedAt = Date.now();
    persist();
    return item;
  }

  function markAnalysisError(id, errMsg) {
    const item = getQuestion(id);
    if (!item) return null;
    item.status = 'error';
    item.summaryAnswer = '分析失败(可重试)';
    item.fullAnalysis = `分析出错：${errMsg || '未知错误'}`;
    item.updatedAt = Date.now();
    persist();
    return item;
  }

  function updateMeta(id, patch = {}) {
    const item = getQuestion(id);
    if (!item) return null;
    if (typeof patch.flagged === 'boolean') item.flagged = patch.flagged;
    if (typeof patch.userNote === 'string') item.userNote = patch.userNote.trim().slice(0, 500);
    if (typeof patch.summaryAnswer === 'string' && patch.summaryAnswer.trim()) {
      item.summaryAnswer = patch.summaryAnswer.trim().slice(0, 48);
    }
    item.updatedAt = Date.now();
    persist();
    return item;
  }

  function removeQuestion(id) {
    const s = ensureLoaded();
    const before = s.items.length;
    s.items = s.items.filter((i) => i.id !== id);
    if (s.items.length !== before) persist();
    return getOverview();
  }

  function clearSheet() {
    state = {
      title: '线上测试答卷',
      startedAt: Date.now(),
      nextSeq: 1,
      items: []
    };
    persist();
    return getOverview();
  }

  function exportMarkdown() {
    const s = ensureLoaded();
    const st = getStats();
    const dt = new Date(s.startedAt).toLocaleString('zh-CN', { hour12: false });
    const lines = [
      `# ${s.title}（汇总报告）`,
      '',
      `- **建卷时间**：${dt}`,
      `- **总答题统计**：共记录 **${st.total}** 题 ｜ 已解答 **${st.solved}** 题 ｜ 待分析 **${st.pending}** 题 ｜ 标记复核 **${st.flagged}** 题`,
      '',
      '## 一、 答题卡速览表',
      '',
      '| 题号 | 题型 | AI 核心答案摘要 | 复核标记 | 个人作答备注 |',
      '| :--- | :--- | :--- | :--- | :--- |'
    ];
    for (const item of s.items) {
      lines.push(
        `| 第 ${item.seq} 题 | ${item.questionType} | **${(item.summaryAnswer || '').replace(/\|/g, '｜')}** | ${item.flagged ? '⭐ 待复核' : '正常'} | ${(item.userNote || '-').replace(/\|/g, '｜')} |`
      );
    }
    lines.push('', '## 二、 逐题详细解析与代码档案', '');
    for (const item of s.items) {
      const timeStr = new Date(item.createdAt).toLocaleTimeString('zh-CN', { hour12: false });
      lines.push(`### 第 ${item.seq} 题 [${item.questionType}] ${item.flagged ? '⭐' : ''}（记录于 ${timeStr}）`);
      lines.push(`- **答案速览**：**${item.summaryAnswer}**`);
      if (item.userNote) lines.push(`- **我的备注**：${item.userNote}`);
      if (item.ocrText) {
        lines.push('', '#### 原题离线 OCR 提取文本', '```text', item.ocrText, '```');
      }
      lines.push('', item.fullAnalysis || '*（本题尚未发起 AI 分析）*', '');
    }
    return lines.join('\n');
  }

  return {
    getOverview,
    getQuestion,
    recordQuestion,
    markAnalyzing,
    saveOcrResult,
    saveAnalysisResult,
    markAnalysisError,
    updateMeta,
    removeQuestion,
    clearSheet,
    exportMarkdown
  };
}

module.exports = {
  extractAnswerSummary,
  createExamSheetStore
};
