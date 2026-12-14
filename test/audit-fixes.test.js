const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { buildPreflightReport } = require('../src/preflight-check');
const {
  createSTT,
  transcribeDashScope,
  resolveDashScopeAsrUrl,
  extractDashScopeTranscript,
  DASHSCOPE_DEFAULT_ASR_MODEL
} = require('../src/stt');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('Audit P0/P1: macOS OCR uses zero-compiler osascript JXA Vision and Windows OCR loads IRandomAccessStream & disposes resources', () => {
  const ocrSrc = read('src/screen-ocr.js');
  assert.ok(ocrSrc.includes("'/usr/bin/osascript'"), 'macOS OCR must use osascript JXA instead of swift -e');
  assert.ok(ocrSrc.includes("ObjC.import('Vision')"), 'JXA script must import Apple Vision');
  assert.ok(ocrSrc.includes('Windows.Storage.Streams.IRandomAccessStream'), 'Windows OCR must declare IRandomAccessStream');
  assert.ok(ocrSrc.includes('Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr'), 'Windows OCR must reference Windows.Media.Ocr assembly');
  assert.ok(ocrSrc.includes('$bitmap.Dispose()') && ocrSrc.includes('$stream.Dispose()'), 'Windows OCR must dispose WinRT handles');
});

test('Audit P1: main.js hides window before protection, wires captureQuestionOnly, guards permWin, and aborts speculative flights', () => {
  const mainSrc = read('main.js');
  assert.match(mainSrc, /const winOptions = \{[\s\S]{0,180}show:\s*false,/, 'BrowserWindow must start with show: false');
  assert.ok(mainSrc.includes("ipcMain.handle('exam:captureOnly', () => captureQuestionOnly())"), 'exam:captureOnly must call captureQuestionOnly');
  assert.ok(mainSrc.includes('captureQuestion: () => captureQuestionOnly()'), 'captureQuestion shortcut must call captureQuestionOnly');
  assert.ok(mainSrc.includes("permWin.on('closed', () => { permWin = null; })"), 'permWin must clear reference on closed');
  assert.ok(mainSrc.includes('if (permWin && !permWin.isDestroyed())'), 'window-all-closed must guard destroyed permWin');
  assert.ok(mainSrc.includes('if (guard.signal) guard.signal.addEventListener(\'abort\', abortSpecFlight'), 'speculative flight must abort on watchdog timeout');
  assert.ok(mainSrc.includes('const imageDataUrl = await captureCleanScreen();\n    if (!imageDataUrl) return;'), 'pollSlides must use captureCleanScreen');
});

test('Audit P1: after-pack.js targets macOS .app/Contents/Resources/whisper-runtime', () => {
  const afterPackSrc = read('scripts/after-pack.js');
  assert.ok(afterPackSrc.includes("'Contents', 'Resources'"), 'macOS afterPack must place whisper-runtime inside .app/Contents/Resources');
});

test('Audit P1/P2: preflight-check flags missing local Whisper runtime/model and avoids false .en warning for cloud STT', () => {
  const missingRuntime = buildPreflightReport({
    settings: { sttProvider: 'local', localWhisper: { modelId: 'base', language: 'auto' } },
    llmReady: true,
    localWhisperRuntimeAvailable: false,
    localWhisperModelInstalled: false
  });
  const sttCheck1 = missingRuntime.checks.find((c) => c.id === 'stt');
  assert.equal(sttCheck1.level, 'fail');

  const missingModel = buildPreflightReport({
    settings: { sttProvider: 'local', localWhisper: { modelId: 'base', language: 'auto' } },
    llmReady: true,
    localWhisperRuntimeAvailable: true,
    localWhisperModelInstalled: false
  });
  const sttCheck2 = missingModel.checks.find((c) => c.id === 'stt');
  assert.equal(sttCheck2.level, 'fail');

  const cloudWithOldLocalEn = buildPreflightReport({
    settings: { sttProvider: 'deepgram', localWhisper: { modelId: 'base.en', language: 'auto' } },
    llmReady: true,
    sttAvailable: true,
    sttProviders: ['deepgram']
  });
  const sttCheck3 = cloudWithOldLocalEn.checks.find((c) => c.id === 'stt');
  assert.equal(sttCheck3.level, 'pass', 'cloud STT should not warn about unused local .en model');
});

test('Audit P1/P2: renderer fixes click-through desync, provider wrap, AudioWorklet reuse, and zero publikState reference', () => {
  const html = read('renderer/index.html');
  const js = read('renderer/renderer.js');
  const worklet = read('renderer/audio-worklet-processor.js');

  assert.ok(html.includes('class="s-seg s-seg-wrap" id="provider-seg"'), '#provider-seg must wrap buttons');
  assert.ok(!js.includes('publikState'), 'stale publikState reference must be removed');
  assert.ok(js.includes('syncClickThroughAt(lastPointerX, lastPointerY)'), 'passthrough:state must resync click-through state');
  assert.ok(js.includes('let sysStream = null, sysCtx = null, sysWorklet = null, sysStarting = false, sysGen = 0;'), 'startSystemAudio must use generation guard');
  assert.ok(js.includes('suppressDraftsRerender = true'), 'drafts inline auto-save must not tear down modal DOM');
  assert.ok(js.includes('function esc(s) { return String(s ?? \'\')'), 'esc() must coerce null/undefined safely');
  const flushBody = worklet.slice(worklet.indexOf('_flush()'));
  assert.ok(!flushBody.includes('new Float32Array'), 'AudioWorklet _flush() should reuse Float32Array buffer');
});

test('DashScope Qwen-Audio-ASR: URL resolution, WAV Data URI payload, response parsing, and createSTT routing', async () => {
  assert.equal(
    resolveDashScopeAsrUrl('https://dashscope.aliyuncs.com/api/v1'),
    'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
  );
  assert.equal(
    resolveDashScopeAsrUrl('https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1/'),
    'https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
  );
  assert.equal(
    extractDashScopeTranscript({ output: { text: '  请介绍一下你的双路 RAG 架构  ' } }),
    '请介绍一下你的双路 RAG 架构'
  );
  assert.equal(
    extractDashScopeTranscript({ output: { choices: [{ message: { content: [{ text: '你好世界' }] } }] } }),
    '你好世界'
  );

  let captured = null;
  const text = await transcribeDashScope('sk-dash-test', Buffer.from('RIFFfakewav'), {
    model: DASHSCOPE_DEFAULT_ASR_MODEL,
    baseUrl: 'https://ws-abc.cn-beijing.maas.aliyuncs.com/api/v1',
    fetchFn: async (url, init) => {
      captured = { url, headers: init.headers, body: JSON.parse(init.body) };
      return {
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ output: { text: '请讲一下 Redis 原子限流怎么做的' } }); }
      };
    }
  });
  assert.equal(text, '请讲一下 Redis 原子限流怎么做的');
  assert.equal(captured.url, 'https://ws-abc.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
  assert.equal(captured.headers['X-DashScope-SSE'], 'disable');
  assert.equal(captured.body.model, 'qwen-audio-3.1-asr-flash');
  assert.equal(captured.body.parameters.format, 'wav');
  assert.equal(captured.body.parameters.sample_rate, '16000');
  assert.ok(captured.body.input.messages[0].content[0].input_audio.data.startsWith('data:audio/wav;base64,'));

  const stt = createSTT({ sttProvider: 'auto', apiKeys: { dashscope: 'sk-dash-test' } });
  assert.equal(stt.available, true);
  assert.deepEqual(stt.providers, ['dashscope']);
  assert.deepEqual(stt.models, ['qwen-audio-3.1-asr-flash']);
});

test('Hardening: SpeculativePreflight auto-aborts unclaimed flights, recorder prunes empty/old sessions, meetings write 0600, and sandbox is enabled', async () => {
  const os = require('os');
  const { SpeculativePreflightController } = require('../src/speculative-preflight');
  const { createInterviewRecorder } = require('../src/session-recorder');
  const { saveMeetingsFile } = require('../src/meetings');

  // 1. SpeculativePreflight auto-expires unclaimed flight
  let aborted = false;
  const ctrl = new SpeculativePreflightController({
    speculativeDelayMs: 10,
    maxFlightAgeMs: 60,
    startFlight: ({ signal }) => new Promise(() => {
      signal.addEventListener('abort', () => { aborted = true; });
    })
  });
  ctrl.onInterim('请问你们是怎么做分布式锁和限流的？');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(aborted, true, 'unclaimed speculative flight must auto-abort on maxFlightAgeMs');
  ctrl.cancelAll();

  // 2. InterviewRecorder auto-prunes empty short sessions on stop
  const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-rec-prune-'));
  const rec = createInterviewRecorder({ baseDir: recDir, tickMs: 0, maxSessions: 2, pruneEmpty: true });
  rec.start();
  rec.stop();
  assert.equal(fs.readdirSync(recDir).length, 0, 'empty short accidental recording must be pruned on stop');
  fs.rmSync(recDir, { recursive: true, force: true });

  // 3. saveMeetingsFile writes atomically with 0600 permissions
  const meetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-meet-perm-'));
  const meetFile = path.join(meetDir, 'meetings.json');
  assert.equal(saveMeetingsFile(meetFile, [{ id: 'm1', transcript: [] }]), true);
  assert.equal(fs.existsSync(meetFile + '.tmp'), false, 'no stray .tmp file left behind');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(meetFile).mode & 0o777, 0o600, 'meetings.json must be 0600');
  }
  fs.rmSync(meetDir, { recursive: true, force: true });

  // 4. Main & renderer hardening invariants
  const mainSrc = read('main.js');
  const rendererSrc = read('renderer/renderer.js');
  const resumeSrc = read('src/resume.js');
  assert.ok(!mainSrc.includes('sandbox: false'), 'all BrowserWindows must have sandbox: true');
  assert.ok(mainSrc.includes('MAX_BATCH_BUFFER_BYTES'), 'batch audio buffers must have byte cap');
  assert.ok(mainSrc.includes("url.startsWith('file://')"), 'media permissions must be restricted to file://');
  assert.ok(rendererSrc.includes('const MAX_TS_ROWS = 200;'), 'transcript sidebar must cap DOM rows');
  assert.ok(resumeSrc.includes('MAX_DOCUMENT_BYTES'), 'resume parser must enforce max document size');
});
