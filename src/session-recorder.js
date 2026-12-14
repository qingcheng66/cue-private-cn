// session-recorder.js — 面试全程本地 WAV 实时流式录音 + 面试问题/AI参考答案/本人实答全过程归档引擎
// 特点：
// 1. 基于真实时钟节拍（16kHz 16-bit PCM）将面试官系统声音(them)与本人麦克风(you)无漂移混音流式写入本地 .wav 文件；
//    每 5 秒原地刷新 WAV RIFF 文件头，即使意外断电/强退，磁盘上的 .wav 录音依然 100% 可正常播放。
// 2. 自动为每一句对话打上录音时间点 [MM:SS]，并将「面试官提问 ↔ AI 提纲话术 ↔ 你随后的实际口头回答」配对归档为 Markdown 与 JSON。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const BYTES_PER_SAMPLE = 2; // Int16LE

function formatTimestamp(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function buildWavHeader(dataSize, sampleRate = SAMPLE_RATE, channels = CHANNELS) {
  const byteRate = sampleRate * channels * BYTES_PER_SAMPLE;
  const blockAlign = channels * BYTES_PER_SAMPLE;
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function folderStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    date.getFullYear() + '-' +
    pad(date.getMonth() + 1) + '-' +
    pad(date.getDate()) + '_' +
    pad(date.getHours()) + '-' +
    pad(date.getMinutes()) + '-' +
    pad(date.getSeconds())
  );
}

const DEFAULT_MAX_SESSIONS = 15;
const DEFAULT_MAX_TOTAL_BYTES = 500 * 1024 * 1024; // 500 MB cap on local recordings

function dirSizeBytes(dirPath) {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const p = path.join(dirPath, ent.name);
      if (ent.isDirectory()) total += dirSizeBytes(p);
      else total += fs.statSync(p).size;
    }
  } catch (_) {}
  return total;
}

function createInterviewRecorder({
  baseDir,
  tickMs = 200,
  maxSessions = DEFAULT_MAX_SESSIONS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  pruneEmpty = true
} = {}) {
  let active = null; // current recording session object
  let metaSaveTimer = null;

  function ensureBaseDir() {
    if (baseDir) fs.mkdirSync(baseDir, { recursive: true });
    return baseDir;
  }

  function pruneOldSessions(excludeId = '') {
    if (!baseDir || !fs.existsSync(baseDir)) return 0;
    let removed = 0;
    try {
      const dirs = fs.readdirSync(baseDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('interview_') && d.name !== excludeId)
        .map((d) => {
          const full = path.join(baseDir, d.name);
          return { name: d.name, full, size: dirSizeBytes(full) };
        })
        .sort((a, b) => b.name.localeCompare(a.name)); // newest first

      let totalBytes = dirs.reduce((acc, d) => acc + d.size, 0);
      while (dirs.length > 0 && (dirs.length > maxSessions || totalBytes > maxTotalBytes)) {
        const oldest = dirs.pop();
        try {
          fs.rmSync(oldest.full, { recursive: true, force: true });
          totalBytes -= oldest.size;
          removed++;
        } catch (_) {}
      }
    } catch (_) {}
    return removed;
  }

  /**
   * 将当前队列按真实流逝样本数混音落盘（防止任一声道静音时时间轴错位）
   */
  function drainMixedAudio(session, forceAll = false) {
    if (!session || session.fd === null) return;
    const now = Date.now();
    const elapsedMs = Math.max(0, now - session.startedAt);
    const targetSamples = Math.floor((elapsedMs * SAMPLE_RATE) / 1000);
    const maxQueueSamples = Math.floor(Math.max(session.qYou.length, session.qThem.length) / 2);
    const neededSamples = forceAll
      ? Math.max(targetSamples - session.samplesWritten, maxQueueSamples)
      : Math.min(targetSamples - session.samplesWritten, SAMPLE_RATE * 2); // 单次最多补 2 秒

    if (neededSamples <= 0) return;

    const outBytes = neededSamples * 2;
    const out = Buffer.alloc(outBytes);

    for (let i = 0; i < neededSamples; i++) {
      let sYou = 0;
      let sThem = 0;
      if (i * 2 + 1 < session.qYou.length) {
        sYou = session.qYou.readInt16LE(i * 2);
      }
      if (i * 2 + 1 < session.qThem.length) {
        sThem = session.qThem.readInt16LE(i * 2);
      }
      // 柔和混音防爆音削顶
      let mixed = sYou + sThem;
      if (mixed > 32767) mixed = 32767;
      else if (mixed < -32768) mixed = -32768;
      out.writeInt16LE(mixed, i * 2);
    }

    const consumeBytes = neededSamples * 2;
    session.qYou = session.qYou.length > consumeBytes ? session.qYou.subarray(consumeBytes) : Buffer.alloc(0);
    session.qThem = session.qThem.length > consumeBytes ? session.qThem.subarray(consumeBytes) : Buffer.alloc(0);

    try {
      fs.writeSync(session.fd, out, 0, outBytes, 44 + session.dataBytes);
      session.dataBytes += outBytes;
      session.samplesWritten += neededSamples;
      if (now - session.lastHeaderSync >= 5000 || forceAll) {
        const hdr = buildWavHeader(session.dataBytes);
        fs.writeSync(session.fd, hdr, 0, 44, 0);
        session.lastHeaderSync = now;
      }
    } catch (e) {
      console.error('[recorder] wav write error:', e && e.message);
    }
  }

  function renderSessionMarkdown(s) {
    const startStr = new Date(s.startedAt).toLocaleString('zh-CN', { hour12: false });
    const durStr = formatTimestamp((s.endedAt || Date.now()) - s.startedAt);
    const lines = [
      `# 面试全程录音与问答复盘档案（${startStr}）`,
      '',
      `- **录音文件**：\`${path.basename(s.wavPath)}\`（时长 **${durStr}**，16kHz WAV 原声混音）`,
      `- **问答记录数**：共 **${s.qaPairs.length}** 轮核心问答 ｜ 对话转写共 **${s.turns.length}** 句`,
      '',
      '## 一、 核心面试问题与回答对照表',
      ''
    ];

    if (!s.qaPairs.length) {
      lines.push('*（本次会话暂未触发 AI 问答记录）*', '');
    } else {
      s.qaPairs.forEach((qa, idx) => {
        lines.push(`### Q${idx + 1} [${qa.timeLabel}] ${qa.question || '（现场语音/屏幕提问）'}`);
        lines.push(`- **触发模式**：${qa.modeLabel}`);
        lines.push('', '**【AI 参考提纲与话术】**', '', qa.aiAnswer || '*（生成中或为空）*', '');
        if (qa.candidateSpoken.length) {
          lines.push('**【我随后的实际口头回答（录音转写）】**', '');
          lines.push('> ' + qa.candidateSpoken.join(' '), '');
        }
      });
    }

    lines.push('## 二、 面试全过程时间轴实录（带录音定位锚点）', '');
    if (!s.turns.length) {
      lines.push('*（暂无语音转写实录）*');
    } else {
      for (const t of s.turns) {
        const role = t.channel === 'them' ? '👨‍💼 **面试官**' : '🙋 **我**';
        lines.push(`- \`[${t.timeLabel}]\` ${role}：${t.text}`);
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  function persistMetadata(s) {
    if (!s || !s.sessionDir) return;
    try {
      const md = renderSessionMarkdown(s);
      fs.writeFileSync(s.markdownPath, md, 'utf8');
      const meta = {
        id: s.id,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        durationMs: (s.endedAt || Date.now()) - s.startedAt,
        wavPath: s.wavPath,
        markdownPath: s.markdownPath,
        dataBytes: s.dataBytes,
        qaPairs: s.qaPairs,
        turns: s.turns
      };
      fs.writeFileSync(s.jsonPath, JSON.stringify(meta, null, 2), 'utf8');
    } catch (e) {
      console.error('[recorder] metadata save error:', e && e.message);
    }
  }

  function persistMetadataSoon(s, delayMs = 1500) {
    if (!s || !s.sessionDir) return;
    if (metaSaveTimer) return;
    metaSaveTimer = setTimeout(() => {
      metaSaveTimer = null;
      if (active === s) persistMetadata(s);
    }, delayMs);
    if (metaSaveTimer.unref) metaSaveTimer.unref();
  }

  function start() {
    if (active) return getState();
    ensureBaseDir();
    pruneOldSessions();
    const now = new Date();
    const stamp = folderStamp(now);
    const id = `interview_${stamp}_${crypto.randomBytes(2).toString('hex')}`;
    const sessionDir = path.join(baseDir, id);
    fs.mkdirSync(sessionDir, { recursive: true });

    const wavPath = path.join(sessionDir, `interview_${stamp}.wav`);
    const markdownPath = path.join(sessionDir, `面试全程问答与复盘_${stamp}.md`);
    const jsonPath = path.join(sessionDir, 'session.json');

    const fd = fs.openSync(wavPath, 'w', 0o600);
    fs.writeSync(fd, buildWavHeader(0), 0, 44, 0);

    active = {
      id,
      startedAt: now.getTime(),
      endedAt: null,
      sessionDir,
      wavPath,
      markdownPath,
      jsonPath,
      fd,
      qYou: Buffer.alloc(0),
      qThem: Buffer.alloc(0),
      dataBytes: 0,
      samplesWritten: 0,
      lastHeaderSync: now.getTime(),
      turns: [],
      qaPairs: [],
      timer: null
    };

    if (tickMs > 0) {
      active.timer = setInterval(() => drainMixedAudio(active, false), tickMs);
      if (active.timer.unref) active.timer.unref();
    }
    persistMetadata(active);
    return getState();
  }

  function pushAudio(channel, pcmBuffer) {
    if (!active || active.fd === null || !pcmBuffer || !pcmBuffer.length) return;
    const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    // 限制单队列上限 10 秒以防异常积压
    const maxCap = SAMPLE_RATE * 2 * 10;
    if (channel === 'them') {
      active.qThem = active.qThem.length < maxCap ? Buffer.concat([active.qThem, buf]) : active.qThem;
    } else {
      active.qYou = active.qYou.length < maxCap ? Buffer.concat([active.qYou, buf]) : active.qYou;
    }
  }

  function recordTranscriptTurn(channel, text, ts = Date.now()) {
    if (!active || !text || !String(text).trim()) return;
    const offsetMs = Math.max(0, ts - active.startedAt);
    const cleanText = String(text).trim();
    const entry = {
      channel,
      text: cleanText,
      ts,
      offsetMs,
      timeLabel: formatTimestamp(offsetMs)
    };
    active.turns.push(entry);

    // 若是候选人(you)在某道问答触发后说出的实际回答，自动归集到最新一张问答卡片下
    if (channel === 'you' && active.qaPairs.length > 0) {
      const latestQa = active.qaPairs[active.qaPairs.length - 1];
      // 仅在面试官尚未发出下一道新问题前归集
      if (!latestQa.closedByNextQuestion) {
        latestQa.candidateSpoken.push(cleanText);
      }
    } else if (channel === 'them' && active.qaPairs.length > 0) {
      active.qaPairs[active.qaPairs.length - 1].closedByNextQuestion = true;
    }

    persistMetadataSoon(active);
  }

  function recordQA({ mode, question, aiAnswer, ts = Date.now() }) {
    if (!active) return null;
    const offsetMs = Math.max(0, ts - active.startedAt);
    const modeLabels = {
      say: '语音面试提词 (Ctrl+Enter)',
      assist: '读屏 + 语音辅助 (Ctrl+Shift+Enter)',
      answerThis: '单题精准作答',
      ask: '手动追问'
    };
    // 自动回溯最近一句面试官提问作为题目
    let resolvedQ = String(question || '').trim();
    if (!resolvedQ) {
      const recentThem = active.turns.filter((t) => t.channel === 'them').slice(-2).map((t) => t.text).join(' ');
      resolvedQ = recentThem || '（现场面试提问）';
    }
    const qa = {
      id: 'qa_' + crypto.randomBytes(4).toString('hex'),
      ts,
      offsetMs,
      timeLabel: formatTimestamp(offsetMs),
      mode: mode || 'say',
      modeLabel: modeLabels[mode] || mode || '面试问答',
      question: resolvedQ,
      aiAnswer: String(aiAnswer || '').trim(),
      candidateSpoken: [],
      closedByNextQuestion: false
    };
    active.qaPairs.push(qa);
    persistMetadata(active);
    return qa;
  }

  function stop() {
    if (!active) return getState();
    const s = active;
    if (metaSaveTimer) { clearTimeout(metaSaveTimer); metaSaveTimer = null; }
    if (s.timer) { clearInterval(s.timer); s.timer = null; }
    drainMixedAudio(s, true);
    s.endedAt = Date.now();
    if (s.fd !== null) {
      try {
        const hdr = buildWavHeader(s.dataBytes);
        fs.writeSync(s.fd, hdr, 0, 44, 0);
        fs.closeSync(s.fd);
      } catch (e) {
        console.error('[recorder] close wav error:', e && e.message);
      }
      s.fd = null;
    }
    const durationMs = Math.max(0, s.endedAt - s.startedAt);
    const isEmptyShortSession = pruneEmpty &&
      s.turns.length === 0 &&
      s.qaPairs.length === 0 &&
      durationMs < 15000 &&
      s.dataBytes < SAMPLE_RATE * BYTES_PER_SAMPLE * 15;
    if (isEmptyShortSession) {
      try { fs.rmSync(s.sessionDir, { recursive: true, force: true }); } catch (_) {}
    } else {
      persistMetadata(s);
    }
    active = null;
    pruneOldSessions();
    return getState();
  }

  function listHistory(limit = 15) {
    ensureBaseDir();
    if (!baseDir || !fs.existsSync(baseDir)) return [];
    const dirs = fs.readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('interview_'))
      .map((d) => d.name)
      .sort()
      .reverse()
      .slice(0, limit);

    const out = [];
    for (const dirName of dirs) {
      const jp = path.join(baseDir, dirName, 'session.json');
      try {
        if (fs.existsSync(jp)) {
          const meta = JSON.parse(fs.readFileSync(jp, 'utf8'));
          out.push({
            id: meta.id,
            startedAt: meta.startedAt,
            endedAt: meta.endedAt,
            durationMs: meta.durationMs || 0,
            durationLabel: formatTimestamp(meta.durationMs || 0),
            qaCount: (meta.qaPairs || []).length,
            turnCount: (meta.turns || []).length,
            wavPath: meta.wavPath,
            markdownPath: meta.markdownPath,
            sessionDir: path.join(baseDir, dirName),
            qaPairs: (meta.qaPairs || []).slice(-10)
          });
        }
      } catch (_) {}
    }
    return out;
  }

  function getState() {
    return {
      recording: !!active,
      baseDir,
      current: active ? {
        id: active.id,
        startedAt: active.startedAt,
        durationMs: Date.now() - active.startedAt,
        durationLabel: formatTimestamp(Date.now() - active.startedAt),
        dataBytes: active.dataBytes,
        wavPath: active.wavPath,
        markdownPath: active.markdownPath,
        sessionDir: active.sessionDir,
        qaPairs: active.qaPairs.slice(),
        turnCount: active.turns.length
      } : null,
      history: listHistory(10)
    };
  }

  return {
    start,
    stop,
    pushAudio,
    recordTranscriptTurn,
    recordQA,
    drainMixedAudio: () => drainMixedAudio(active, false),
    pruneOldSessions,
    listHistory,
    getState
  };
}

module.exports = {
  SAMPLE_RATE,
  formatTimestamp,
  buildWavHeader,
  createInterviewRecorder
};
