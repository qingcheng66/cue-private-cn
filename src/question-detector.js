// question-detector.js — 面试实时流「铺垫蓄水 + 三态语义边界截断 + 连问抢占合并」引擎 (v7)
// 核心解决面试实时语音三大痛点：
// 1. 背景铺垫不抢答：面试官先念简历背景（如“我看你做过九万QPS网关”）时进入蓄水池，等后半句真问题出来后合并成完整上下文题；
// 2. 句尾语法三档动态截断：明确闭合问句（吗/呢/吧/？/考察动词完结）120ms 极速截断；悬空连词未完句（如果/假设/比如/呃…）顺延至 1350ms 防半句抢答；
// 3. 连问流式抢占合并（Abort & Supersede）：刚截断出题后 2.4 秒内若面试官又补半句追问（“另外内存开销也说说”），立即通知主进程中断旧流并合并重发。

const FILLER_ONLY_RE = /^(?:你好|您好|喂|嗯+|哦+|好(?:的|吧)?|明白(?:了)?|收到|清楚|了解|行|没问题|谢谢(?:你的分享|你)?|感谢|对(?:的)?|是(?:的)?|可以|ok|okay|yes|yeah|yep|sure|right|got it|makes sense|thank you|thanks|hello|hi)[。，！？,.!?\s]*$/i;

const MULTI_CLAUSE_FILLER_RE = /^(?:好的|嗯+|明白了|了解|收到|行)[，,、\s]*(?:明白了|了解|好的|谢谢[^?？]*)[。！!.\s]*$/i;

// 句尾悬空未完特征：落在条件连词、介词、并列过渡词或思考拖音词上，说明后半句还没说完
const INCOMPLETE_TAIL_RE = /(?:如果|假如|假设|万一|比如|例如|比方说|因为|由于|所以|但是|不过|而且|并且|以及|还有(?:就是)?|另外(?:就是)?|关于|针对|对于|至于|当(?:时|你|我们)?|在(?:那个|这个)?|那(?:个|么)?|就是(?:说)?|也就是说|或者(?:说)?|(?:出现|遇到|发生|碰到|用到|提到|采用|包含|导致|引起|造成|涉及)了?|呃+|嗯+|啊+|这个+|那个+|if|when|because|although|for example|such as|and|or|but|about|regarding)[，,、….\s]*$/i;

// 句尾明确完结疑问特征（命中后无需苦等 850ms，120ms 极速截断！）
const TERMINAL_FAST_END_RE = /(?:[?？]|(?:吗|呢|吧|么|对吧|是吧|对不对|是不是|行不行|好不好|可以吗|能说说吗|怎么看|如何|怎样|有哪些|是什么|为什么|多少|哪里|哪几块)[。！？!?\s]*)$/;

const CN_QUESTION_PATTERNS = [
  /[?？]/,
  /(?:为什么|为何|怎么|如何|什么|哪些|多少|哪里|哪块|哪几个|是否|能不能|可不可以|有没有|会不会|算不算|对不对)/,
  /(?:请|麻烦|能|可以)?(?:先)?(?:做个)?(?:一分钟的)?(?:简单|详细|展开|深入|具体)?(?:自我介绍|介绍|讲讲|说说|聊聊|谈谈|分享|举例|举个|解释|分析|对比|评价|回顾|复盘|拆解|推导)(?:一下|下)?/,
  /(?:有什么|有哪些)(?:区别|异同|优缺点|优势|劣势|难点|挑战|痛点|坑|收获|问题|想问|思路|方案)/,
  /(?:如果|假如|假设|万一).*(?:怎么|如何|你会|应该|处理|解决|排查|设计|保证|应对)/,
  /(?:设计|实现|手写|优化|重构)(?:一个|一套|一下)/,
  /(?:期望薪资|薪资范围|最快什么时候|到岗时间|职业规划|离职原因)/,
  /(?:吗|呢)[。！!.\s]*$/
];

const EN_QUESTION_PATTERNS = [
  /\?/,
  /\b(?:what|how|why|when|where|which|who|whom|whose)\b/i,
  /\b(?:tell me|walk me through|describe|explain|elaborate|share an example|give me an example|introduce yourself)\b/i,
  /\b(?:can you|could you|would you|have you ever|do you have|are you familiar|what would you do)\b/i,
  /\b(?:difference between|pros and cons|trade-?offs?|design a|implement a)\b/i
];

// 追问补充开头词（例如第一句刚触发，1.5秒后面试官补一句“还有就是内存怎么控？”或“另外时间复杂度呢？”）
const FOLLOWUP_CONTINUATION_HEAD_RE = /^(?:还有|另外|此外|顺便|以及|再问|补充|那如果|而且|同时|and also|also|plus|what about|how about)/i;

/**
 * 低于 1ms 的本地三态语义边界分类器
 * @param {string} rawText
 * @returns {{
 *   state: 'empty'|'filler'|'incomplete'|'preamble'|'complete_question',
 *   isQuestion: boolean,
 *   isTerminalFast: boolean,
 *   cleaned: string,
 *   reason: string,
 *   recommendedWaitMs: number
 * }}
 */
function classifyUtteranceBoundary(rawText) {
  const cleaned = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return { state: 'empty', isQuestion: false, isTerminalFast: false, cleaned: '', reason: 'empty', recommendedWaitMs: 0 };
  }

  if (FILLER_ONLY_RE.test(cleaned) || MULTI_CLAUSE_FILLER_RE.test(cleaned)) {
    return { state: 'filler', isQuestion: false, isTerminalFast: false, cleaned, reason: 'filler', recommendedWaitMs: 0 };
  }

  const hasCjk = /[\u4e00-\u9fff]/.test(cleaned);
  if ((hasCjk && cleaned.length < 4) || (!hasCjk && cleaned.length < 10)) {
    return { state: 'filler', isQuestion: false, isTerminalFast: false, cleaned, reason: 'too_short', recommendedWaitMs: 0 };
  }

  // 若末尾明显悬空未说完（且没有问号），强制标记为 incomplete 延长等待
  if (!/[?？]$/.test(cleaned) && INCOMPLETE_TAIL_RE.test(cleaned)) {
    return {
      state: 'incomplete',
      isQuestion: false,
      isTerminalFast: false,
      cleaned,
      reason: 'incomplete_tail',
      recommendedWaitMs: 1350
    };
  }

  let matchedPattern = '';
  for (const re of CN_QUESTION_PATTERNS) {
    if (re.test(cleaned)) { matchedPattern = 'cn_pattern'; break; }
  }
  if (!matchedPattern) {
    for (const re of EN_QUESTION_PATTERNS) {
      if (re.test(cleaned)) { matchedPattern = 'en_pattern'; break; }
    }
  }

  if (matchedPattern) {
    const isTerminalFast = TERMINAL_FAST_END_RE.test(cleaned) || (hasCjk && cleaned.length >= 12) || (!hasCjk && cleaned.length >= 28);
    return {
      state: 'complete_question',
      isQuestion: true,
      isTerminalFast,
      cleaned,
      reason: matchedPattern,
      recommendedWaitMs: isTerminalFast ? 120 : 380
    };
  }

  // 既非寒暄也非问句（如“我看你简历上写做过核心订单网关的高并发改造”）：进入背景铺垫蓄水池
  return {
    state: 'preamble',
    isQuestion: false,
    isTerminalFast: false,
    cleaned,
    reason: 'preamble_statement',
    recommendedWaitMs: 0
  };
}

/**
 * 兼容旧接口：返回是否构成实质提问
 */
function detectInterviewerQuestion(rawText) {
  const res = classifyUtteranceBoundary(rawText);
  return {
    isQuestion: res.isQuestion,
    cleaned: res.cleaned,
    reason: res.reason,
    state: res.state,
    recommendedWaitMs: res.recommendedWaitMs
  };
}

/**
 * 三态自适应语义截断与连问抢占合并控制器
 */
function createAutoQuestionController({
  fastDebounceMs = 120,
  normalDebounceMs = 380,
  incompleteHoldMs = 1350,
  preambleTtlMs = 14000,
  supersedeWindowMs = 2400,
  cooldownMs = 1200,
  debounceMs, // 若单测显式传入 <=0，支持同步零延迟冲刷
  onQuestionDetected,
  onSupersedeQuestion
} = {}) {
  let enabled = true;
  let activeParts = [];       // 当前正在说的分句缓冲
  let preambleClauses = [];   // [{ text, ts }] 最近未消费的背景铺垫陈述句
  let timer = null;
  let lastTriggeredAt = 0;
  let lastTriggeredQuestion = '';

  function clearPending() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    activeParts = [];
  }

  function prunePreambles(now) {
    preambleClauses = preambleClauses.filter((p) => now - p.ts <= preambleTtlMs).slice(-2);
  }

  function flushNow() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!enabled || !activeParts.length) {
      activeParts = [];
      return false;
    }

    const now = Date.now();
    prunePreambles(now);

    const combinedActive = activeParts.join(' ').replace(/\s+/g, ' ').trim();
    activeParts = [];
    const cls = classifyUtteranceBoundary(combinedActive);

    if (cls.state === 'empty' || cls.state === 'filler') {
      return false;
    }

    if (cls.state === 'preamble') {
      // 纯陈述背景铺垫：存入铺垫蓄水池，等待紧随其后的真问题合并，不单独抢答
      preambleClauses.push({ text: cls.cleaned, ts: now });
      prunePreambles(now);
      return false;
    }

    // 若悬空未完句超时仍未等到后续字，再次检查如果连起来包含疑问意图也可兜底放行，否则转入铺垫池
    let finalQuestionCore = cls.cleaned;
    if (cls.state === 'incomplete') {
      const hasAnyQ = CN_QUESTION_PATTERNS.some((r) => r.test(finalQuestionCore)) || EN_QUESTION_PATTERNS.some((r) => r.test(finalQuestionCore));
      if (!hasAnyQ) {
        preambleClauses.push({ text: finalQuestionCore, ts: now });
        prunePreambles(now);
        return false;
      }
    }

    // 组装前序背景铺垫 + 当前核心提问
    const prefix = preambleClauses.map((p) => p.text).join('，');
    preambleClauses = [];
    const fullQuestion = prefix ? `${prefix}，${finalQuestionCore}` : finalQuestionCore;

    // 防止完全相同的一句话在 8 秒内重复触发
    if (fullQuestion === lastTriggeredQuestion && now - lastTriggeredAt < 8000) {
      return false;
    }

    // 连问抢占合并（Supersede）：若距上一道刚触发的问题不足 supersedeWindowMs（如 2.4s 内追补了“另外复杂度也说说”）
    const sinceLast = now - lastTriggeredAt;
    if (
      lastTriggeredQuestion &&
      sinceLast >= 0 &&
      sinceLast <= supersedeWindowMs &&
      (FOLLOWUP_CONTINUATION_HEAD_RE.test(finalQuestionCore) || sinceLast <= 1600) &&
      typeof onSupersedeQuestion === 'function'
    ) {
      const mergedCompound = `${lastTriggeredQuestion}（补充追问：${finalQuestionCore}）`;
      lastTriggeredAt = now;
      lastTriggeredQuestion = mergedCompound;
      onSupersedeQuestion(mergedCompound, cls);
      return true;
    }

    const syncForce = typeof debounceMs === 'number' && debounceMs <= 0;
    const waitMore = cooldownMs - sinceLast;
    if (!syncForce && waitMore > 0) {
      activeParts = [fullQuestion];
      timer = setTimeout(flushNow, waitMore);
      if (timer.unref) timer.unref();
      return false;
    }

    lastTriggeredAt = now;
    lastTriggeredQuestion = fullQuestion;
    if (typeof onQuestionDetected === 'function') {
      onQuestionDetected(fullQuestion, cls);
    }
    return true;
  }

  function onInterviewerTurn(text) {
    if (!enabled) return;
    const t = String(text || '').trim();
    if (!t) return;
    activeParts.push(t);

    if (typeof debounceMs === 'number' && debounceMs <= 0) {
      flushNow();
      return;
    }

    const preview = activeParts.join(' ').replace(/\s+/g, ' ').trim();
    const cls = classifyUtteranceBoundary(preview);

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    // 若只是寒暄或背景铺垫，短延时落库即可，不阻塞后续句子
    let waitMs = normalDebounceMs;
    if (cls.state === 'filler' || cls.state === 'preamble') {
      waitMs = 80;
    } else if (cls.state === 'incomplete') {
      waitMs = incompleteHoldMs;
    } else if (cls.state === 'complete_question') {
      waitMs = cls.isTerminalFast ? fastDebounceMs : normalDebounceMs;
    }
    if (typeof debounceMs === 'number' && debounceMs > 0 && cls.state === 'complete_question' && !cls.isTerminalFast) {
      waitMs = debounceMs;
    }

    timer = setTimeout(flushNow, waitMs);
    if (timer.unref) timer.unref();
  }

  return {
    isEnabled() { return enabled; },
    setEnabled(v) {
      enabled = !!v;
      if (!enabled) {
        clearPending();
        preambleClauses = [];
      }
      return enabled;
    },
    getPreambleSnapshot() {
      prunePreambles(Date.now());
      return preambleClauses.map((p) => p.text);
    },
    onInterviewerTurn,
    flushNow,
    clearPending
  };
}

module.exports = {
  classifyUtteranceBoundary,
  detectInterviewerQuestion,
  createAutoQuestionController
};
