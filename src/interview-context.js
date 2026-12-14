// interview-context.js
// 中英双语面试问题自动分类与个人简历/岗位 JD 智能上下文注入模块

// ── 问题类别检测（同时支持中文与英文面试提问） ─────────────────────────────────
const CATEGORY_PATTERNS = {
  behavioral: [
    /tell me about a time/i, /give me an example/i, /describe a situation/i,
    /when you (had|have|faced|dealt|worked|led|managed|failed|struggled)/i,
    /biggest (challenge|achievement|failure|mistake|success)/i,
    /how did you handle/i, /walk me through a time/i, /have you ever/i,
    /conflict with/i, /difficult (coworker|colleague|manager|teammate)/i,
    /under pressure/i, /tight deadline/i, /disagree(d)? with/i,
    /took initiative/i, /learned (quickly|fast|new)/i, /gave feedback/i,
    /leadership (without|experience)/i, /proud of/i,
    /most (challenging|difficult|proud|rewarding)/i,
    /example of (when|a time|how)/i,
    /situation (where|when|in which)/i,
    // 中文行为面高频问法
    /最大(的)?(挑战|困难|难点|挫折|成就|收获|亮点)/,
    /(印象最深|最自豪|最有成就感|最难啃|最棘手)(的)?(一件事|项目|经历|问题)/,
    /(意见不一致|分歧|冲突|争执|不配合|推动跨部门)/,
    /(压力最大|时间紧|紧急排期|加班赶工|抗压)/,
    /举(一)?个.*例子/, /分享(一次|一个).*经历/, /遇到过什么(困难|坑|阻力)/,
    /怎么(解决|处理|协调|推进|克服)(的|这个)/, /犯过什么错/, /复盘过/
  ],
  motivation: [
    /why (do you want|are you interested|this company|this role|us|here)/i,
    /why (are you leaving|did you leave|move on)/i,
    /what (attracted|draws|interests|excites|appeals) (you|to)/i,
    /where do you see yourself/i, /5 years/i, /career goals/i,
    /ideal (role|company|environment|manager|team)/i,
    /what (kind of|type of) (work|manager|team)/i,
    /motivates you/i, /passionate about/i,
    /why (are you|looking for) (a new|new|this)/i,
    /why should we hire/i,
    /what (do you|would you) bring/i,
    /long.term (goal|plan|career)/i,
    /looking for (in|from) (your next|a new|this)/i,
    /new opportunity/i,
    // 中文求职动机与规划高频问法
    /为什么(想|考虑|选择|来)?(离职|跳槽|换工作|看机会|加入我们|投我们|应聘)/,
    /(离职原因|跳槽原因|看机会的原因)/,
    /(职业规划|未来规划|三年规划|五年规划|发展方向)/,
    /(为什么录用你|你的优势|核心竞争力|比别人强在哪|优缺点)/,
    /看重(公司|团队|下一份工作)(的)?什么/, /对我们(公司|业务|团队)了解多少/
  ],
  situational: [
    /what would you do if/i, /how would you (handle|approach|deal with)/i,
    /imagine you/i, /hypothetically/i, /if you (joined|started|were)/i,
    /how would you prioritize/i, /production (outage|incident|down)/i,
    /codebase (is a mess|legacy|technical debt)/i,
    /disagree with (your manager|a decision)/i,
    /walked into/i, /first (30|60|90) days/i,
    // 中文情景假设与线上排障高频问法
    /如果.*(线上|生产环境|服务器|系统|服务).*(出现|发生|挂了|崩溃|报警|故障|慢查询|内存泄漏|CPU飙高|宕机)/,
    /(假如|假设|如果让你)(接手|负责|重构|排期|设计)/,
    /需求(临时变更|做不完|冲突|优先级怎么排)/,
    /入职后(前三个月|第一件事|怎么快速上手)/, /历史技术债/
  ],
  experience: [
    /tell me about your (experience|background|role|work|time) (at|in|with|on)/i,
    /walk me through your (resume|background|experience|role|career|most recent)/i,
    /walk me through (your|the) (role|position|work|project)/i,
    /what (were you responsible|did you do|was your role)/i,
    /biggest (project|achievement) (at|there|in your)/i,
    /tech stack/i, /day.to.day/i, /what did you build/i,
    /tell me more about/i, /elaborate on/i,
    /tell me about yourself/i,
    /tell me about your (current|previous|last|recent) (role|job|position|company)/i,
    /tell me about your time at/i,
    /what have you been working on/i,
    /walk me through what you('ve)? (done|built|worked on)/i,
    /can you (elaborate|expand) on/i,
    /your (most recent|last|current|previous) (role|job|position)/i,
    // 中文自我介绍与项目履历深挖
    /(自我介绍|介绍一下你自己|简单介绍下背景)/,
    /介绍(一下)?(你最近|简历上|做过)(的)?(这个|哪个|核心)?(项目|工作|业务|系统)/,
    /在(这个项目|团队|上家公司)里(主要负责什么|扮演什么角色|做了哪几块)/,
    /平时(主要用什么技术栈|日常工作内容)/, /展开讲讲/, /具体怎么实现的/
  ],
  compensation: [
    /salary (expectation|requirement|range)/i, /compensation/i,
    /how much (are you|do you) (making|expect|want)/i,
    /when can you start/i, /notice period/i, /start date/i,
    /other (offer|interview|option)/i, /interviewing elsewhere/i,
    /do you have (any )?questions/i, /questions for us/i, /questions for me/i,
    /anything (you'?d? like to|you want to) ask/i,
    /we have (a few minutes|some time) (left|for questions)/i,
    // 中文谈薪、到岗与反问环节
    /(期望薪资|薪资要求|薪资范围|目前薪资|总包|年包|待遇怎么看)/,
    /(最快什么时候到岗|入职时间|交接期多久)/,
    /(手头还有其他|还在面其他)(offer|机会|公司)吗/i,
    /你(还有什么|有什么)(问题)?想问(我|我们)(的)?/, /反问环节/
  ],
  technical: [
    /system design/i, /design (a|an|the) (system|service|api|database|url|feed|chat|cache|queue)/i,
    /explain (how|what|why|the difference|the concept)/i,
    /tradeoff/i, /trade.off/i,
    /sql vs nosql/i, /difference between/i,
    /what is .{2,40}\?/i,
    /how does .{2,40} work/i,
    /how would you design/i,
    /complexity/i, /algorithm/i, /data structure/i,
    /scale (this|to|it|a)/i, /architecture/i,
    /when (would you use|should you use|to use)/i,
    /pros and cons/i, /advantages (of|and disadvantages)/i,
    /implement (a|an|the)/i, /how (is|are|do|does|would)/i,
    // 中文技术原理与架构设计高频问法
    /(系统设计|架构设计|怎么设计一个|高并发|高可用|分布式|微服务)/,
    /(底层原理|实现原理|工作机制|源码|生命周期|内存模型|垃圾回收)/,
    /(.{1,20})和(.{1,20})(有什么区别|对比|优缺点|怎么选)/,
    /(时间复杂度|空间复杂度|算法优化|索引失效|事务隔离|缓存穿透|缓存雪崩|消息队列)/
  ],
};

function detectCategory(transcript) {
  if (!transcript || !transcript.length) return 'general';
  const recentThem = transcript
    .filter(t => t.channel === 'them')
    .slice(-5)
    .map(t => t.text)
    .join(' ');
  if (!recentThem) return 'general';

  for (const [category, patterns] of Object.entries(CATEGORY_PATTERNS)) {
    if (patterns.some(re => re.test(recentThem))) return category;
  }
  return 'general';
}

// ── 简历智能分段解析（同时兼容中英文简历标题） ───────────────────────────────────
const SECTION_PATTERNS = [
  { key: 'name',       re: null, label: null },
  { key: 'summary',    re: /(?:summary|objective|profile|about|个人总结|个人简介|自我评价|求职意向)[^\n]*\n([\s\S]{15,500}?)(?=\n(?:[A-Z]|工作经历|工作经验|项目经历|项目经验|专业技能|技术栈|教育经历|教育背景)|\n\n|$)/i, label: '个人简介 / Summary' },
  { key: 'experience', re: /(?:experience|work history|employment|工作经历|工作经验|实习经历|职业经历)[^\n]*\n([\s\S]{20,2000}?)(?=\n(?:education|skills|projects|certif|awards|项目经历|项目经验|专业技能|技术栈|教育经历|教育背景|$))/i, label: '工作经历 / Experience' },
  { key: 'projects',   re: /(?:projects?|portfolio|项目经历|项目经验|核心项目)[^\n]*\n([\s\S]{15,1200}?)(?=\n(?:experience|education|skills|certif|awards|work|工作经历|工作经验|专业技能|技术栈|教育经历|教育背景|$))/i, label: '项目经验 / Projects' },
  { key: 'skills',     re: /(?:skills?|technical skills?|competencies|tech stack|专业技能|技术栈|个人技能|核心技能)[^\n]*\n([\s\S]{10,700}?)(?=\n(?:experience|education|projects|certif|awards|work|工作经历|工作经验|项目经历|项目经验|教育经历|教育背景|$))/i, label: '技术栈与技能 / Skills' },
  { key: 'education',  re: /(?:education|academic|教育经历|教育背景|学历背景)[^\n]*\n([\s\S]{10,400}?)(?=\n(?:experience|skills|projects|certif|awards|work|工作经历|工作经验|项目经历|项目经验|专业技能|$))/i, label: '教育背景 / Education' },
];

function parseResume(text) {
  if (!text || !text.trim()) return null;
  const clean = text.trim();
  const sections = {};
  const firstLine = clean.split('\n').find(l => l.trim().length > 1 && l.trim().length < 80);
  if (firstLine) sections.name = firstLine.trim();
  for (const { key, re } of SECTION_PATTERNS) {
    if (!re) continue;
    const m = re.exec(clean);
    if (m && m[1]) sections[key] = m[1].trim().replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
  }
  return { sections, raw: clean, parsed: Object.keys(sections).length > 1 };
}

function clip(text, limit) {
  if (!text) return '';
  if (text.length <= limit) return text;
  return text.slice(0, limit).trimEnd() + '…';
}

function buildResumeBlock(resumeText, limit = 2400) {
  if (!resumeText || !resumeText.trim()) return '';
  const parsed = parseResume(resumeText);
  if (!parsed) return '';
  if (parsed.parsed) {
    const parts = [];
    let rem = limit;
    const order = ['name', 'summary', 'experience', 'projects', 'skills', 'education'];
    for (const key of order) {
      if (rem <= 0) break;
      const val = parsed.sections[key];
      if (!val) continue;
      const sp = SECTION_PATTERNS.find(s => s.key === key);
      const label = sp && sp.label;
      const chunk = label ? `${label}:\n${clip(val, Math.min(rem - label.length - 2, 900))}` : clip(val, 80);
      parts.push(chunk);
      rem -= chunk.length;
    }
    return parts.join('\n\n');
  }
  return clip(parsed.raw, limit);
}

function buildJDBlock(jd, limit = 600) {
  if (!jd || !jd.trim()) return '';
  return '目标岗位要求 (Job Description):\n' + clip(jd.trim().replace(/\s+/g, ' '), limit);
}

function buildInterviewContext(settings, mode, transcript) {
  // 纯截屏做题模式不注入个人简历，避免干扰客观解题
  if (mode === 'leetcode') return null;

  const category = detectCategory(transcript || []);

  const resume    = settings.resumeText || '';
  const jd        = settings.jobDescription || '';
  const stories   = settings.starStories || '';
  const whyCo     = settings.whyCompany || '';
  const whyLeave  = settings.whyLeaving || '';
  const workStyle = settings.workStyle || '';
  const salary    = settings.salaryTarget || '';
  const questions = settings.questionsToAsk || '';

  const hasResume  = resume.trim().length > 0;
  const hasStories = stories.trim().length > 0;
  const hasJD      = jd.trim().length > 0;

  const blocks = [];

  if (hasResume) {
    const resumeLimit = (category === 'behavioral' || category === 'experience') ? 2400 : 1500;
    const rb = buildResumeBlock(resume, resumeLimit);
    if (rb) blocks.push('=== 候选人真实简历与背景 ===\n' + rb);
  }

  if (hasJD) {
    blocks.push(buildJDBlock(jd, category === 'technical' ? 350 : 650));
  }

  switch (category) {
    case 'behavioral':
      if (hasStories) {
        blocks.push(
          '=== 核心项目与 STAR 实战案例（行为面优先引用） ===\n' +
          clip(stories.trim(), 2000) + '\n' +
          '重要指令：回答行为类提问时优先使用上述真实案例，按「背景(S) → 任务(T) → 关键动作(A) → 量化结果(R)」组织，突出具体指标数据。'
        );
      } else if (hasResume) {
        blocks.push('（未单独填写 STAR 案例，请直接基于上方简历中的真实工作与项目经历提炼具体案例作答，切忌空泛套话。）');
      }
      if (workStyle) blocks.push('工作风格与价值观:\n' + clip(workStyle, 400));
      break;

    case 'motivation':
      if (whyCo)     blocks.push('求职动机 / 为什么选择该公司:\n' + clip(whyCo, 500));
      if (whyLeave)  blocks.push('换工作原因:\n' + clip(whyLeave, 300));
      if (workStyle) blocks.push('工作风格与团队偏好:\n' + clip(workStyle, 400));
      break;

    case 'situational':
      if (workStyle)  blocks.push('决策与排障习惯:\n' + clip(workStyle, 500));
      if (hasStories) blocks.push('相关实战经历参考:\n' + clip(stories, 800));
      break;

    case 'experience':
      if (hasStories) blocks.push('核心项目亮点补充:\n' + clip(stories, 1000));
      break;

    case 'compensation':
      if (salary)    blocks.push('期望薪资区间:\n' + salary);
      if (questions) blocks.push('准备好的反问面试官问题:\n' + clip(questions, 600));
      break;

    case 'technical':
      if (hasStories) blocks.push('候选人核心实战项目参考（技术原理回答可自然关联其中的真实指标）:\n' + clip(stories, 700));
      break;

    case 'general':
    default:
      if (hasStories) blocks.push('核心项目亮点:\n' + clip(stories, 600));
      if (salary)     blocks.push('期望薪资参考:\n' + salary);
      if (questions)  blocks.push('备选反问问题:\n' + clip(questions, 400));
      break;
  }

  if (!blocks.length) return null;

  const tailorNote = hasJD
    ? '\n请结合候选人背景，在回答中自然体现与上述目标岗位要求的高匹配度。'
    : '';

  return blocks.join('\n\n') + tailorNote;
}

function buildResumeContext(resumeText, jobDescription) {
  if (!resumeText || !String(resumeText).trim()) return null;
  if (typeof jobDescription === 'number') {
    const cleaned = String(resumeText).trim().replace(/\s+/g, ' ');
    const limit = jobDescription || 1200;
    const clipped = cleaned.length > limit ? cleaned.slice(0, limit).trimEnd() + '…' : cleaned;
    return ['候选人简历背景:', clipped, '回答关于候选人的提问时请引用上述简历信息。'].join('\n');
  }
  const rb = buildResumeBlock(resumeText, 1800);
  const jb = buildJDBlock(jobDescription || '', 600);
  const parts = [];
  if (rb) parts.push('=== 候选人真实简历与背景 ===\n' + rb);
  if (jb) parts.push(jb);
  if (!parts.length) return null;
  return parts.join('\n\n');
}

module.exports = { buildInterviewContext, buildResumeContext, detectCategory, parseResume };
