// rehearsal-drafts.js — 面试「提前预演准备草稿库」管理、零延迟命中匹配与 AI 一键预演生成模块
// 安全原则：初始自带的空白结构模板标记为 isTemplate: true，在用户编辑保存或点击「按简历+JD一键生成草稿」前，
// 绝不自动注入大模型 System Prompt，也绝不在语音流中弹出虚构履历，彻底杜绝假人设串台污染。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_DRAFTS = [
  {
    id: 'draft_intro',
    title: '1 分钟高光自我介绍（待填入个人履历）',
    keywords: ['自我介绍', '介绍一下你自己', '简单介绍', '背景', 'tell me about yourself', 'introduce yourself'],
    outline: '核心年限与技术/专业定位 → 最具代表性的核心战绩 → 与目标岗位的契合点',
    script: '（请点击上方「✨ 按简历+JD一键生成草稿」或直接在此编辑你的真实自我介绍定稿；未定制前本模板不会注入 AI 回答上下文。）',
    isTemplate: true
  },
  {
    id: 'draft_project',
    title: '核心代表项目深度攻坚 (STAR 模板)',
    keywords: ['最难', '最大挑战', '印象最深', '核心项目', '架构重构', '亮点', 'biggest challenge', 'proud of'],
    outline: '业务痛点与瓶颈(S/T) → 你主导的 2~3 步核心方案(A) → 最终量化结果指标(R)',
    script: '（请填入你简历中最拿手的 1 个代表项目：背景挑战、关键决策动作与量化收益；未定制前本模板不会注入 AI 回答上下文。）',
    isTemplate: true
  },
  {
    id: 'draft_incident',
    title: '突发问题 / 高频实战难点排查思路',
    keywords: ['线上故障', '报警', '超时', '排查', '止损', '难点', '优化', 'outage', 'troubleshoot'],
    outline: '第一步快速止损保主链路 → 监控/日志定位根因 → 复盘建设长效防线',
    script: '（请结合你的岗位方向填入典型实战排障或专项优化方法论；未定制前本模板不会注入 AI 回答上下文。）',
    isTemplate: true
  },
  {
    id: 'draft_motivation_salary',
    title: '求职动机与期望薪资口径',
    keywords: ['为什么离职', '离职原因', '跳槽', '期望薪资', '薪资范围', '其他offer', 'salary', 'why leaving'],
    outline: '肯定过往积累 → 看重目标团队发展空间 → 报出期望区间并留商量弹性',
    script: '（请填入你的换工作原因与真实期望薪资范围，也可在「设置 › 简历与岗位」填写后一键生成；未定制前本模板不会注入 AI 回答上下文。）',
    isTemplate: true
  },
  {
    id: 'draft_reverse_q',
    title: '反问面试官高分问题清单',
    keywords: ['有什么想问', '问题问我', '反问', 'questions for us', 'questions for me'],
    outline: '问团队未来半年最核心的攻坚目标 → 问入职前 3 个月的关键产出预期',
    script: '我有两个很关心的问题想请教：第一，咱们团队接下来半年最核心要推进的业务或技术攻坚重点是什么？第二，如果我有幸加入，您期望这个岗位在前 3 个月交付什么样的关键结果？',
    isTemplate: false
  }
];

function normalizeKeywords(kw) {
  if (Array.isArray(kw)) return kw.map((s) => String(s || '').trim()).filter(Boolean);
  return String(kw || '')
    .split(/[,，、;|/\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function createRehearsalDraftStore({ filePath }) {
  let drafts = null;

  function ensureLoaded() {
    if (drafts) return drafts;
    try {
      if (filePath && fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed) && parsed.length > 0) {
          drafts = parsed;
          return drafts;
        }
      }
    } catch (e) {
      console.error('[rehearsal-drafts] load error:', e && e.message);
    }
    drafts = DEFAULT_DRAFTS.map((d) => ({ ...d, keywords: d.keywords.slice(), updatedAt: Date.now() }));
    persist();
    return drafts;
  }

  function persist() {
    if (!filePath || !drafts) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(drafts, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch (e) {
      console.error('[rehearsal-drafts] save error:', e && e.message);
    }
  }

  function list() {
    return ensureLoaded().slice();
  }

  function countPersonalized() {
    return ensureLoaded().filter((d) => !d.isTemplate && String(d.script || '').trim().length > 0).length;
  }

  function upsert(item = {}) {
    const listRef = ensureLoaded();
    const clean = {
      id: item.id || ('draft_' + crypto.randomBytes(5).toString('hex')),
      title: String(item.title || '未命名预演草稿').replace(/（待填入个人履历）/g, '').trim().slice(0, 80),
      keywords: normalizeKeywords(item.keywords),
      outline: String(item.outline || '').trim().slice(0, 200),
      script: String(item.script || '').trim().slice(0, 3000),
      isTemplate: false,
      updatedAt: Date.now()
    };
    const idx = listRef.findIndex((d) => d.id === clean.id);
    if (idx >= 0) listRef[idx] = clean;
    else listRef.unshift(clean);
    persist();
    return list();
  }

  function replaceAll(newItems = []) {
    if (!Array.isArray(newItems) || !newItems.length) return list();
    drafts = newItems.map((item) => ({
      id: item.id || ('draft_' + crypto.randomBytes(5).toString('hex')),
      title: String(item.title || '预演草稿').trim().slice(0, 80),
      keywords: normalizeKeywords(item.keywords),
      outline: String(item.outline || '').trim().slice(0, 200),
      script: String(item.script || '').trim().slice(0, 3000),
      isTemplate: false,
      updatedAt: Date.now()
    }));
    persist();
    return list();
  }

  function remove(id) {
    const listRef = ensureLoaded();
    drafts = listRef.filter((d) => d.id !== id);
    persist();
    return list();
  }

  function resetDefaults() {
    drafts = DEFAULT_DRAFTS.map((d) => ({ ...d, keywords: d.keywords.slice(), updatedAt: Date.now() }));
    persist();
    return list();
  }

  /**
   * 毫秒级匹配面试官提问是否命中预演草稿
   * @param {string} questionText
   * @param {number} maxResults
   * @param {{ includeTemplates?: boolean }} options - 实时语音弹窗与 Prompt 注入传 { includeTemplates: false } 防模板干扰
   */
  function matchQuestion(questionText, maxResults = 2, { includeTemplates = true } = {}) {
    const q = String(questionText || '').toLowerCase().trim();
    if (!q) return [];
    const scored = [];
    for (const d of ensureLoaded()) {
      if (!includeTemplates && d.isTemplate) continue;
      let score = 0;
      const matchedKws = [];
      for (const kw of (d.keywords || [])) {
        const k = kw.toLowerCase();
        if (k && q.includes(k)) {
          score += k.length >= 4 ? 3 : 2;
          matchedKws.push(kw);
        }
      }
      const titleClean = (d.title || '').toLowerCase();
      if (titleClean && q.includes(titleClean)) score += 4;
      if (score > 0) {
        scored.push({ draft: d, score, matchedKws });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxResults);
  }

  /**
   * 构造注入到 System Prompt 的预演草稿参考块（严格跳过未编辑的空白结构模板 isTemplate === true，彻底杜绝虚构人设污染）
   */
  function buildPromptContext(questionText) {
    const hits = matchQuestion(questionText, 2, { includeTemplates: false });
    if (!hits.length) return '';
    const blocks = hits.map(({ draft }) =>
      `【预演草稿：${draft.title}】\n- 1秒提纲：${draft.outline}\n- 预演定稿话术：${draft.script}`
    );
    return (
      '=== 候选人提前预演准备好的标准草稿（高度匹配当前提问，请严格保持其中的数据指标与核心口径一致，并贴合面试官具体问法自然微调） ===\n' +
      blocks.join('\n\n')
    );
  }

  function exportMarkdown() {
    const all = ensureLoaded();
    const lines = [
      '# 面试提前预演草稿手册（Cheat-Sheet）',
      '',
      `> 共准备 **${all.length}** 份核心押题预演草稿（已个性化定制 **${countPersonalized()}** 份）。面试中检测到命中触发词时将 0 毫秒自动弹出已定制草稿。`,
      ''
    ];
    all.forEach((d, idx) => {
      lines.push(`## ${idx + 1}. ${d.title}${d.isTemplate ? ' *(空白模板·待填写)*' : ''}`);
      lines.push(`- **触发关键词**：${(d.keywords || []).join('、') || '无'}`);
      lines.push(`- **【1秒提纲】**：**${d.outline || '-'}**`);
      lines.push('', '**【预演定稿话术】**', '', d.script || '', '');
    });
    return lines.join('\n');
  }

  return {
    list,
    countPersonalized,
    upsert,
    replaceAll,
    remove,
    resetDefaults,
    matchQuestion,
    buildPromptContext,
    exportMarkdown
  };
}

function buildAiDraftGeneratorPrompt({ resumeText = '', jobDescription = '', starStories = '', salaryTarget = '' } = {}) {
  return (
    '你是一位资深面试辅导教练。请严格依据以下候选人的真实简历、目标岗位 JD、核心项目案例与期望薪资，为其量身定制 5 份最具实战命中率的【面试提前预演草稿】' +
    '（覆盖：1. 1分钟自我介绍；2. 核心代表项目深度攻坚 STAR；3. 岗位最常考的专业难点/问题排查高频题；4. 换工作动机与薪资预期；5. 高水平反问面试官问题）。严禁编造简历中不存在的工作年限或虚构指标。\n\n' +
    `【候选人简历】：\n${resumeText || '（未填写，请生成通用结构化表达框架并用方括号标注待填数字）'}\n\n` +
    `【目标岗位 JD】：\n${jobDescription || '（未填写）'}\n\n` +
    `【项目亮点/STAR】：\n${starStories || '（未填写）'}\n\n` +
    `【期望薪资】：${salaryTarget || '面议'}\n\n` +
    '请严格只输出一个合法的 JSON 数组（不要包裹 Markdown 代码块以外的任何多余解释文字），数组中每个对象必须包含以下 4 个字段：\n' +
    '[\n' +
    '  {\n' +
    '    "title": "草稿简短标题",\n' +
    '    "keywords": ["触发词1", "触发词2", "触发词3", "英文触发词"],\n' +
    '    "outline": "控制在28字以内的三段式【1秒提纲】骨架",\n' +
    '    "script": "第一人称自然口语化的高分预演定稿全文（120~200字，紧扣候选人真实数据指标）"\n' +
    '  }\n' +
    ']'
  );
}

function parseGeneratedDraftsJson(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('模型未返回有效的 JSON 草稿数组，请重试');
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('解析出的预演草稿列表为空');
  }
  return parsed;
}

module.exports = {
  DEFAULT_DRAFTS,
  createRehearsalDraftStore,
  buildAiDraftGeneratorPrompt,
  parseGeneratedDraftsJson
};
