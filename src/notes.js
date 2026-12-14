// Structured meeting notes — 会话结束自动生成结构化中文纪要（保留标准英文头以兼容解析器）

function buildNotesPrompt(transcript) {
  const who = (t) => (t.channel === 'them' ? 'Them' : 'You');
  const lines = transcript.map((t) => who(t) + ': ' + t.text).join('\n');
  return (
    '对话转写记录:\n' +
    (lines || '(empty)') +
    '\n\n请用简洁专业的简体中文编写本次面试/会议纪要，但必须严格保留以下五个英文标题（每个标题单独占一行，以便系统结构化归档）：\n' +
    'Meeting Summary:\n' +
    'Key Points:\n' +
    'Decisions:\n' +
    'Action Items:\n' +
    'Follow-Up:\n' +
    '每个要点以短横线 "-" 开头，Meeting Summary 控制在 2–3 句话内。'
  );
}

const HEADERS = [
  ['summary', /^(?:meeting summary|会议摘要|总结)\s*:?\s*$/i],
  ['keyPoints', /^(?:key points|核心要点)\s*:?\s*$/i],
  ['decisions', /^(?:decisions|已达成结论)\s*:?\s*$/i],
  ['actionItems', /^(?:action items|待办事项)\s*:?\s*$/i],
  ['followUp', /^(?:follow[- ]up|后续跟进)\s*:?\s*$/i]
];

function parseNotes(text) {
  const out = { summary: '', keyPoints: [], decisions: [], actionItems: [], followUp: [] };
  if (!text || !text.trim()) return out;

  const lines = text.split(/\r?\n/);
  let cur = null;
  const buckets = { summary: [], keyPoints: [], decisions: [], actionItems: [], followUp: [] };
  for (const raw of lines) {
    const line = raw.trim();
    const matched = HEADERS.find(([, re]) => re.test(line));
    if (matched) { cur = matched[0]; continue; }
    if (!cur) continue;
    if (!line) { cur = null; continue; }
    buckets[cur].push(line);
  }
  for (const [k, arr] of Object.entries(buckets)) {
    if (k === 'summary') { out.summary = arr.join(' ').trim(); continue; }
    out[k] = arr.map((l) => l.replace(/^[-*•]\s*/, '').replace(/^\[[ x]\]\s*/, '').replace(/^[0-9]+[.)]\s*/, '').trim()).filter(Boolean);
  }

  const anything = Object.values(buckets).some((a) => a.length);
  if (!anything && text.trim()) out.summary = text.trim();
  return out;
}

module.exports = { buildNotesPrompt, parseNotes };