const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { extractAnswerSummary, createExamSheetStore } = require('../src/exam-sheet');
const { createInterviewRecorder, formatTimestamp } = require('../src/session-recorder');

test('ExamSheetStore: manual capture-only, active analysis trigger, answer extraction, flag/notes, and full Markdown sheet export', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-exam-test-'));
  const filePath = path.join(tmpDir, 'exam-sheet.json');
  const store = createExamSheetStore({ filePath });

  // 1. Capture-only (pending, no AI call yet)
  const q1 = store.recordQuestion({ imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=', status: 'pending' });
  assert.equal(q1.seq, 1);
  assert.equal(q1.status, 'pending');
  assert.equal(store.getOverview().stats.pending, 1);

  // 2. Actively trigger analysis on q1 (multiple-choice)
  store.markAnalyzing(q1.id);
  store.saveAnalysisResult(q1.id, '**【答案】B、C（互斥锁防击穿与 MVCC）**\n- B 正确\n- C 正确');
  const q1After = store.getQuestion(q1.id);
  assert.equal(q1After.status, 'solved');
  assert.equal(q1After.questionType, '客观选择题');
  assert.equal(q1After.summaryAnswer, 'B、C');

  // 3. Record & solve q2 (coding problem) + flag for review + add personal note
  const q2 = store.recordQuestion({ status: 'analyzing' });
  store.saveAnalysisResult(q2.id, '**【核心思路】**：前缀和 + 哈希表 O(n)\n```python\ndef solve(): pass\n```');
  store.updateMeta(q2.id, { flagged: true, userNote: '已通过全部本地样例' });

  const ov = store.getOverview();
  assert.equal(ov.stats.total, 2);
  assert.equal(ov.stats.solved, 2);
  assert.equal(ov.stats.flagged, 1);

  const md = store.exportMarkdown();
  assert.ok(md.includes('第 1 题'));
  assert.ok(md.includes('**B、C**'));
  assert.ok(md.includes('⭐ 待复核'));
  assert.ok(md.includes('已通过全部本地样例'));

  // Reload from disk to verify persistence
  const reloaded = createExamSheetStore({ filePath });
  assert.equal(reloaded.getOverview().items.length, 2);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('InterviewRecorder: streams valid 16kHz WAV to disk, pairs interviewer question + AI answer + candidate spoken reply with timestamps', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-rec-test-'));
  const rec = createInterviewRecorder({ baseDir: tmpDir, tickMs: 0 });

  assert.equal(formatTimestamp(125000), '02:05');

  const st1 = rec.start();
  assert.equal(st1.recording, true);

  // Simulate 16kHz Int16LE PCM audio on both 'them' (interviewer) and 'you' (candidate)
  const pcmThem = Buffer.alloc(3200); // 100ms
  const pcmYou = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) {
    pcmThem.writeInt16LE(1200, i * 2);
    pcmYou.writeInt16LE(800, i * 2);
  }
  rec.pushAudio('them', pcmThem);
  rec.pushAudio('you', pcmYou);

  // Transcript + Q&A + Candidate follow-up speech
  rec.recordTranscriptTurn('them', '请讲一下 Redis 线上大量超时的排查思路？');
  rec.recordQA({
    mode: 'say',
    question: '',
    aiAnswer: '**【1秒提纲】** 先降级止损 → 查连接池与大Key'
  });
  rec.recordTranscriptTurn('you', '遇到这种故障我第一步会先开启网关本地缓存降级止损。');

  const wavPath = rec.getState().current.wavPath;
  const mdPath = rec.getState().current.markdownPath;

  const afterStop = rec.stop();
  assert.equal(afterStop.recording, false);
  assert.equal(afterStop.history.length, 1);

  // Verify valid RIFF/WAVE header & mixed audio payload written to disk
  const wavBuf = fs.readFileSync(wavPath);
  assert.equal(wavBuf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wavBuf.toString('ascii', 8, 12), 'WAVE');
  const dataBytes = wavBuf.readUInt32LE(40);
  assert.ok(dataBytes >= 3200, 'WAV file must contain flushed PCM samples');
  assert.equal(wavBuf.length, 44 + dataBytes);

  // Verify Markdown Q&A pairing & candidate actual spoken answer capture
  const md = fs.readFileSync(mdPath, 'utf8');
  assert.ok(md.includes('请讲一下 Redis 线上大量超时的排查思路？'));
  assert.ok(md.includes('先降级止损 → 查连接池与大Key'));
  assert.ok(md.includes('遇到这种故障我第一步会先开启网关本地缓存降级止损。'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
