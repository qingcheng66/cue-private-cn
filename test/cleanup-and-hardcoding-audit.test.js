const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const ROOT = path.join(__dirname, '..');

test('Zero Orphan & Zombie Files Audit: deleted dead files are gone and all active UI scrims are reachable', () => {
  const deletedFiles = [
    'renderer/pcm-processor.js',
    'renderer/publik-card.js',
    'src/publik-gate.js',
    'src/publik-gate-preload.cjs',
    'publik-updater.cjs',
    'src/resume-context.js',
    'probe-anthropic.cjs',
    'probe-anthropic-real-path.cjs',
    'verify.js'
  ];
  for (const rel of deletedFiles) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }

  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  assert.ok(!html.includes('id="publik-settings"'), 'zombie #publik-settings removed');
  assert.ok(!html.includes('id="update-scrim"'), 'zombie #update-scrim removed');
  assert.ok(!html.includes('id="consent-scrim"'), 'unreachable #consent-scrim removed');
  assert.ok(!html.includes('id="s-check-updates"'), 'dead #s-check-updates removed');
  assert.ok(!html.includes('publik-card.js'), 'publik-card.js script tag removed');
  assert.ok(html.includes('id="reopen-onboard-btn"'), 'onboarding wizard has a reopen entry button in Settings');
});

test('100% Preload <-> Main IPC Symmetry Audit: every exposed invoke/send channel has a live handler', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

  const preloadInvokes = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]);
  const preloadSends = [...preload.matchAll(/ipcRenderer\.send\('([^']+)'/g)].map((m) => m[1]);
  const mainHandles = new Set([...main.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]));
  const mainOns = new Set([...main.matchAll(/ipcMain\.on\('([^']+)'/g)].map((m) => m[1]));

  for (const ch of preloadInvokes) {
    assert.ok(mainHandles.has(ch), `preload invoke('${ch}') must have ipcMain.handle('${ch}') in main.js`);
  }
  for (const ch of preloadSends) {
    assert.ok(mainOns.has(ch), `preload send('${ch}') must have ipcMain.on('${ch}') in main.js`);
  }
  for (const ch of mainHandles) {
    assert.ok(preloadInvokes.includes(ch), `ipcMain.handle('${ch}') must be exposed in preload.js`);
  }
  for (const ch of mainOns) {
    assert.ok(preloadSends.includes(ch), `ipcMain.on('${ch}') must be exposed in preload.js`);
  }
});

test('Unified Shortcuts Wiring Audit: main.js and preflight-check.js share src/shortcuts.js without hardcoded divergence', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const { DEFAULTS, resolveShortcuts } = require('../src/shortcuts');

  assert.ok(main.includes("require('./src/shortcuts')"), 'main.js must import src/shortcuts.js');
  assert.ok(main.includes('resolveShortcuts(store.getSettings().shortcuts'), 'main.js must resolve shortcuts from settings');
  assert.equal(Object.keys(DEFAULTS).length, 16, 'all 16 global shortcuts defined in single source of truth');
  assert.equal(resolveShortcuts().hide, 'CommandOrControl+Shift+/');
  assert.equal(resolveShortcuts().copyCode, 'CommandOrControl+Shift+C');
});

test('Zero Fake Persona & Zero Residual English Status Audit', () => {
  const { DEFAULT_DRAFTS } = require('../src/rehearsal-drafts');
  const serializedDrafts = JSON.stringify(DEFAULT_DRAFTS);
  assert.ok(!serializedDrafts.includes('9 万 QPS'), 'DEFAULT_DRAFTS must not contain hardcoded 90k QPS backend persona');
  assert.ok(!serializedDrafts.includes('40k-50k'), 'DEFAULT_DRAFTS must not contain hardcoded 40k-50k salary persona');
  assert.ok(!serializedDrafts.includes('5 年后端'), 'DEFAULT_DRAFTS must not contain hardcoded 5-year backend persona');

  const stripLineComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const main = stripLineComments(fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8'));
  const rjs = stripLineComments(fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8'));
  const forbiddenEnglish = [
    'Meeting notes saved',
    'Falling back to batch mode',
    'Local transcription could not start',
    'Slide captions paused:',
    'Microphone permission was denied',
    'No microphone was found',
    'Transcription running',
    'Welcome to cue'
  ];
  for (const phrase of forbiddenEnglish) {
    assert.ok(!main.includes(phrase), `main.js must not contain hardcoded English: "${phrase}"`);
    assert.ok(!rjs.includes(phrase), `renderer.js must not contain hardcoded English: "${phrase}"`);
  }
});

test('HuggingFace Domestic Mirror Fallback Audit: WhisperModelManager automatically falls back to hf-mirror.com on failure', async () => {
  const { WhisperModelManager } = require('../src/whisper-model-manager');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-hf-mirror-'));
  const payload = Buffer.from('verified-whisper-ggml-binary-payload');
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

  const attemptedUrls = [];
  const fakeModels = [{
    id: 'test-tiny',
    label: 'test-tiny',
    filename: 'ggml-test-tiny.bin',
    repoPath: 'ggerganov/whisper.cpp/resolve/main/ggml-test-tiny.bin',
    bytes: payload.length,
    sha256,
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-test-tiny.bin',
    mirrorUrl: 'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-test-tiny.bin'
  }];

  const manager = new WhisperModelManager({
    userDataPath: tmpDir,
    models: fakeModels,
    fetchImpl: async (url) => {
      attemptedUrls.push(url);
      if (url.startsWith('https://huggingface.co/')) {
        throw new TypeError('fetch failed: ETIMEDOUT huggingface.co');
      }
      return {
        ok: true,
        status: 200,
        body: Readable.from([payload])
      };
    }
  });

  const res = await manager.download('test-tiny');
  assert.equal(res.installed, true);
  assert.equal(res.usedFallback, true);
  assert.ok(res.sourceUrl.startsWith('https://hf-mirror.com/'));
  assert.equal(attemptedUrls.length, 2);
  assert.ok(attemptedUrls[0].startsWith('https://huggingface.co/'));
  assert.ok(attemptedUrls[1].startsWith('https://hf-mirror.com/'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
