// preflight-check.js — 上场前实战就绪一键自检、零失焦窗口键盘平移与纯代码块提取模块
const { resolveShortcuts, findConflicts, SHORTCUT_LABELS, formatAcceleratorForDisplay } = require('./shortcuts');

/**
 * 从最新 AI Markdown 输出中提取纯代码（自动剥离 ```lang 围栏），便于笔试免鼠标一键复制粘贴
 * 若输出中不含代码块，则返回去除加粗标记后的首行核心答案或全文
 */
function extractLatestCodeBlock(markdownText) {
  const raw = String(markdownText || '').trim();
  if (!raw) return '';
  const blocks = [];
  const re = /```(?:[a-zA-Z0-9_+-]+)?\s*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m[1] && m[1].trim()) blocks.push(m[1].trimEnd());
  }
  if (blocks.length > 0) {
    blocks.sort((a, b) => b.length - a.length);
    return blocks[0];
  }
  return raw.replace(/\*\*([^*]+)\*\*/g, '$1').trim();
}

/**
 * 计算免鼠标全局热键平移或归位后的悬浮窗安全坐标（防止移出显示器可视区）
 */
function computeNudgedBounds(bounds, workArea, direction, { stepPx = 56, mainW = 580, sideW = 280 } = {}) {
  const b = { ...bounds };
  const wa = workArea || { x: 0, y: 0, width: 1920, height: 1080 };
  if (direction === 'reset') {
    const centerMainX = Math.round(wa.x + (wa.width - mainW) / 2);
    b.x = centerMainX - sideW;
    b.y = wa.y + 6;
    return b;
  }
  const dx = direction === 'left' ? -stepPx : direction === 'right' ? stepPx : 0;
  const dy = direction === 'up' ? -stepPx : direction === 'down' ? stepPx : 0;
  const minMainX = wa.x - mainW + 120;
  const maxMainX = wa.x + wa.width - 120;
  const nextMainX = Math.max(minMainX, Math.min((b.x + sideW) + dx, maxMainX));
  b.x = nextMainX - sideW;
  b.y = Math.max(wa.y, Math.min(b.y + dy, wa.y + wa.height - 140));
  return b;
}

/**
 * 生成上场前 6 项核心生死线自检诊断报告
 */
function buildPreflightReport({
  platform = process.platform,
  winBuild = 0,
  isLocalConsole = true,
  noProtectEnv = false,
  shortcutState = {},
  settings = {},
  llmReady = false,
  llmProviderName = '',
  llmModel = '',
  llmError = '',
  interviewRouteLabel = '',
  examRouteLabel = '',
  sttAvailable = false,
  sttProviders = [],
  localWhisperRuntimeAvailable = null,
  localWhisperModelInstalled = null,
  draftsCount = 0,
  personalizedDraftsCount = null,
  userDataWritable = true
} = {}) {
  const checks = [];

  // 1. 系统级防捕获隐身检查
  if (noProtectEnv) {
    checks.push({
      id: 'stealth',
      title: '系统级屏幕共享防捕获隐身',
      level: 'fail',
      detail: '当前环境变量 CUE_NO_PROTECT 已关闭防捕获保护，共享屏幕会暴露悬浮窗！',
      fix: '启动前请移除 CUE_NO_PROTECT 环境变量，并用 OBS 显示器采集验证隐身。'
    });
  } else if (platform === 'win32') {
    if (!isLocalConsole) {
      checks.push({
        id: 'stealth',
        title: '系统级屏幕共享防捕获隐身',
        level: 'warn',
        detail: '检测到当前处于远程桌面 (RDP) / 云桌面会话，Windows 为防黑屏已跳过防捕获标记。',
        fix: '正式面试或考试请务必在本地物理显示器直接登录运行。'
      });
    } else if (winBuild >= 19041) {
      checks.push({
        id: 'stealth',
        title: '系统级屏幕共享防捕获隐身',
        level: 'pass',
        detail: `Windows Build ${winBuild} 本地会话已启用 WDA_EXCLUDEFROMCAPTURE + 工具栏隐藏任务栏/Alt-Tab。`,
        fix: '若使用 Zoom，请在共享设置中勾选「带窗口过滤的高级捕捉」。'
      });
    } else {
      checks.push({
        id: 'stealth',
        title: '系统级屏幕共享防捕获隐身',
        level: 'fail',
        detail: `当前 Windows 版本 (${winBuild}) 低于 19041 (2004)，不支持底层窗口剔除。`,
        fix: '请升级至 Windows 10 2004+ 或 Windows 11。'
      });
    }
  } else if (platform === 'darwin') {
    checks.push({
      id: 'stealth',
      title: '系统级屏幕共享防捕获隐身',
      level: 'warn',
      detail: 'macOS 已启用 NSWindowSharingNone 窗口保护与 Dock 隐藏，但 macOS 15.4+ 全桌面共享存在系统级限制。',
      fix: '在 macOS 参加视频会议共享时，请务必选择「仅共享单个浏览器/IDE窗口」，切勿选整个桌面！'
    });
  } else {
    checks.push({
      id: 'stealth',
      title: '系统级屏幕共享防捕获隐身',
      level: 'warn',
      detail: 'Linux 桌面环境无统一底层防捕获原语。',
      fix: '正式实战强烈建议使用 Windows 10/11 或 macOS 单窗口共享。'
    });
  }

  // 2. 核心全局快捷键注册与冲突检查（统一读取 src/shortcuts.js）
  const resolvedKeymap = resolveShortcuts(settings.shortcuts || {});
  const configConflicts = findConflicts(resolvedKeymap);
  const coreActions = ['say', 'leetcode', 'captureQuestion', 'passthrough', 'copyCode', 'hide', 'listening', 'nudgeUp', 'nudgeDown', 'nudgeLeft', 'nudgeRight'];
  const failedKeys = coreActions
    .filter((k) => shortcutState[k] === false)
    .map((k) => `${SHORTCUT_LABELS[k] || k} (${formatAcceleratorForDisplay(resolvedKeymap[k], platform)})`);

  if (configConflicts.length > 0) {
    const conflictSummary = configConflicts
      .map(([a, b, accel]) => `${SHORTCUT_LABELS[a] || a} 与 ${SHORTCUT_LABELS[b] || b} 共用 ${formatAcceleratorForDisplay(accel, platform)}`)
      .join('；');
    checks.push({
      id: 'shortcuts',
      title: '零失焦全局热键独占检测',
      level: 'warn',
      detail: `发现快捷键配置重复：${conflictSummary}`,
      fix: '请调整重复的热键绑定，避免全局快捷键互相覆盖。'
    });
  } else if (failedKeys.length === 0) {
    checks.push({
      id: 'shortcuts',
      title: '零失焦全局热键独占检测',
      level: 'pass',
      detail: '答题、提词、鼠标穿透、免失焦平移窗口与一键复制代码热键均注册成功，无软件冲突。',
      fix: `笔试时可开启 ${formatAcceleratorForDisplay(resolvedKeymap.passthrough, platform)} 全穿透，用 Ctrl/Cmd+Alt+方向键 免鼠标挪动面板。`
    });
  } else {
    checks.push({
      id: 'shortcuts',
      title: '零失焦全局热键独占检测',
      level: 'warn',
      detail: `以下热键被系统内其他软件（如微信/截图工具/浏览器插件）抢占：${failedKeys.join('、')}`,
      fix: '请先退出冲突软件后台热键，确保考试过程中按键 100% 响应。'
    });
  }

  // 3. 大模型与视觉解题连通就绪度
  if (llmReady) {
    checks.push({
      id: 'llm',
      title: '主推理与多模态视觉引擎',
      level: 'pass',
      detail: `主引擎已就绪：${llmProviderName || settings.provider} (${llmModel || '默认模型'})` + (interviewRouteLabel ? ` ｜ ⚡面试极速流：${interviewRouteLabel}` : '') + (examRouteLabel ? ` ｜ 🎯做题流：${examRouteLabel}` : '') + '。',
      fix: '线上笔试包含图片题时，请确保开启离线 OCR 或选择具备视觉识别能力的模型。'
    });
  } else {
    checks.push({
      id: 'llm',
      title: '主推理与多模态视觉引擎',
      level: 'fail',
      detail: llmError || '尚未配置有效的大模型 API Key 或本地 Ollama 服务。',
      fix: '点击顶栏「设置 › 模型与密钥」填入 API Key 或选择本地 Ollama。'
    });
  }

  // 4. 双声道中文/多语种语音识别 (STT)
  const langMode = (settings.localWhisper && settings.localWhisper.language) || 'auto';
  const modelId = (settings.localWhisper && settings.localWhisper.modelId) || 'base';
  const isLocalStt = settings.sttProvider === 'local';
  if (isLocalStt && modelId.endsWith('.en') && langMode !== 'en') {
    checks.push({
      id: 'stt',
      title: '双声道中文与混合语音识别',
      level: 'warn',
      detail: `本地 Whisper 当前选择了纯英文模型 (${modelId})，识别中文会出现乱码。`,
      fix: '请在「设置 › 语音与监听」切换为多语言 base 或 small 模型。'
    });
  } else if (isLocalStt && localWhisperRuntimeAvailable === false) {
    checks.push({
      id: 'stt',
      title: '双声道中文与混合语音识别',
      level: 'fail',
      detail: '已选择本地离线 Whisper 模式，但未检测到本地 whisper.cpp 运行时引擎。',
      fix: '源码运行请先执行 npm run prepare:whisper，或切换到 Deepgram / Groq / OpenAI 云端语音。'
    });
  } else if (isLocalStt && localWhisperModelInstalled === false) {
    checks.push({
      id: 'stt',
      title: '双声道中文与混合语音识别',
      level: 'fail',
      detail: `已选择本地离线模型 (${modelId})，但该模型文件尚未下载到本地。`,
      fix: '请打开「设置 › 语音与监听」点击「下载模型」或导入本地 .bin 文件后再开启监听。'
    });
  } else if (sttAvailable || isLocalStt) {
    checks.push({
      id: 'stt',
      title: '双声道中文与混合语音识别',
      level: 'pass',
      detail: `语音链路就绪（语言模式: ${langMode}，自动问题检测: ${settings.autoAnswer !== false ? '已开启' : '已关闭'}，通道: ${(sttProviders || []).join('/') || '本地离线 Whisper'}）。`,
      fix: '面试开场前点击顶栏「开始监听」说一句话，确认转写栏能实时跳出文字。'
    });
  } else {
    checks.push({
      id: 'stt',
      title: '双声道中文与混合语音识别',
      level: 'warn',
      detail: '当前尚未配置可用的语音转写密钥（若仅用于线上笔试抓题可忽略此项）。',
      fix: '语音面试建议配置 Deepgram / Groq / Gemini / OpenAI 密钥或启用本地离线 Whisper。'
    });
  }

  // 5. 简历背景、岗位 JD 与 0ms 预演草稿库
  const resumeLen = String(settings.resumeText || '').trim().length;
  const jdLen = String(settings.jobDescription || '').trim().length;
  const effectiveDrafts = personalizedDraftsCount !== null ? personalizedDraftsCount : draftsCount;
  if (resumeLen >= 20 && effectiveDrafts > 0) {
    checks.push({
      id: 'context',
      title: '个人简历、JD 与提前预演草稿本',
      level: 'pass',
      detail: `已挂载简历 (${resumeLen} 字)${jdLen ? ` + 岗位 JD (${jdLen} 字)` : ''}，并备妥 ${effectiveDrafts} 份已定制的 0ms 秒弹预演草稿。`,
      fix: '可在「📝 预演稿」中点击「按简历+JD一键生成草稿」刷新本场专属押题话术。'
    });
  } else {
    checks.push({
      id: 'context',
      title: '个人简历、JD 与提前预演草稿本',
      level: 'warn',
      detail: `当前简历字数 ${resumeLen} 字，已定制专属预演草稿 ${effectiveDrafts} 份（空白结构模板不会注入 AI，以防人设污染）。`,
      fix: '面试前建议在「设置 › 简历与岗位」导入 PDF/Word 简历，并在「📝 预演稿」一键生成专属草稿。'
    });
  }

  // 6. 本地录音与总答卷持久化存储
  checks.push({
    id: 'storage',
    title: '本地 16kHz 录音与总答卷落盘存储',
    level: userDataWritable ? 'pass' : 'fail',
    detail: userDataWritable
      ? '本地私有存储目录读写正常（零云端遥测上传，答卷快照与 16kHz WAV 录音自动实时防断电保存）。'
      : '本地数据目录不可写，答卷与录音将无法落盘保存！',
    fix: userDataWritable ? '无需额外操作。' : '请检查磁盘剩余空间与应用目录读写权限。'
  });

  const failCount = checks.filter((c) => c.level === 'fail').length;
  const warnCount = checks.filter((c) => c.level === 'warn').length;
  const passCount = checks.filter((c) => c.level === 'pass').length;
  const status = failCount > 0 ? 'action_needed' : warnCount > 0 ? 'warn' : 'ready';

  return {
    status,
    summary: failCount > 0
      ? `发现 ${failCount} 项阻断问题需在开场前处理（${passCount}/6 项已就绪）`
      : warnCount > 0
        ? `核心链路可用，有 ${warnCount} 项实战注意事项请留意（${passCount}/6 项绿灯）`
        : '全部 6 项实战指标绿灯通过，随时可上场！',
    counts: { pass: passCount, warn: warnCount, fail: failCount },
    checks
  };
}

module.exports = {
  extractLatestCodeBlock,
  computeNudgedBounds,
  buildPreflightReport
};
