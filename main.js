const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, desktopCapturer, shell, dialog, systemPreferences, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const store = require('./src/store');
const { captureScreenshot } = require('./src/screen');
const { createSTT } = require('./src/stt');
const { UtteranceBatcher, DEFAULT_MIN_GAP_MS } = require('./src/publik-stt-batcher');
const { parseDocumentFile } = require('./src/resume');
const { createLLM, normalizeProviderName, resolveSettingsForMode, providerSupportsVision } = require('./src/llm');
const { recognizeScreenText, buildOcrAugmentedPrompt } = require('./src/screen-ocr');
const { giveUpTimer } = require('./src/give-up');
const { checkOwnKey } = require('./src/own-key-check');
const { MODES } = require('./src/prompts');
const { rms16 } = require('./src/wav');
const { createStreamingSTT } = require('./src/stt-streaming');
const { AdaptiveVAD, AudioRingBuffer } = require('./src/vad');
const { buildInterviewContext, detectCategory } = require('./src/interview-context');
const { startAppLink, stopAppLink, recordEvent } = require('./src/applink');
const publik = require('./src/publik-ui');
const { resolveShortcuts, isValid: isValidShortcut } = require('./src/shortcuts');
const { createMeetingStore } = require('./src/meetings');
const { createMeetingMemory } = require('./src/meeting-memory');
const { createExamSheetStore } = require('./src/exam-sheet');
const { createInterviewRecorder } = require('./src/session-recorder');
const { createAutoQuestionController } = require('./src/question-detector');
const { SpeculativePreflightController } = require('./src/speculative-preflight');
const { createRehearsalDraftStore, buildAiDraftGeneratorPrompt, parseGeneratedDraftsJson } = require('./src/rehearsal-drafts');
const { extractLatestCodeBlock, computeNudgedBounds, buildPreflightReport } = require('./src/preflight-check');
const {
  hashRGBA,
  shouldEmitSlide,
  createSlideStore,
  clampSlidesConfig,
  buildSlideSystem,
  buildSlideUser,
  DEFAULT_STABLE_REQUIRED
} = require('./src/slides');

// macOS system-audio loopback (the "them" channel via getDisplayMedia) does not
// start on Electron 31–38 unless these Chromium features are enabled; without
// them getDisplayMedia rejects with "Error starting capture" and meeting audio
// silently never works. Electron 39+ wires this up itself, where this is a
// harmless no-op. Must run before app is ready.
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
}

// Linux Wayland / Ozone native rendering configuration. Without this, Electron
// falls back to XWayland even on a native Wayland session; 'auto' picks Wayland
// when available and X11 otherwise. Harmless no-op on X11-only sessions.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'UseOzonePlatform,WaylandWindowDecorations');
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
}
const { WhisperModelManager } = require('./src/whisper-model-manager');
const { requireWhisperModel } = require('./src/whisper-model-catalog');
const { locateWhisperRuntime } = require('./src/whisper-runtime');
const { LocalWhisperTranscriber } = require('./src/local-whisper-transcriber');

let win = null;
// Which global shortcuts cue actually holds. `globalShortcut.register` returns
// false when another application already owns the combination, and nothing used
// to look at that — so the only symptom was a key that did nothing. Iris reads
// this and can say which key is taken instead of guessing from a screenshot.
const shortcutState = {};
const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';
const isLinux = process.platform === 'linux';

// -------- Windows version helpers --------
// WDA_EXCLUDEFROMCAPTURE (setContentProtection) requires Windows 10 build 19041+.
// os.release() returns the NT kernel version e.g. "10.0.19041" or "10.0.22000" (Win11).
function getWindowsBuild() {
  if (!isWindows) return 0;
  const parts = os.release().split('.').map(Number);
  return parts[2] || 0; // third segment is the build number
}
const WIN_BUILD = getWindowsBuild();
const WIN_SUPPORTS_CONTENT_PROTECTION = !isWindows || WIN_BUILD >= 19041;

// WDA_EXCLUDEFROMCAPTURE (win.setContentProtection(true)) is documented to
// exclude a window's content from third-party capture surfaces (BitBlt,
// PrintWindow, DXGI Desktop Duplication, screen recording / screen share)
// WITHOUT touching the live composited image on an ordinary, physically
// scanned-out desktop session — the user still sees the window fine. But on
// a Windows session whose own visible surface is ITSELF a remoted or
// composited pipeline — a Remote Desktop (RDP) connection, a Windows 365 /
// Cloud PC session, most VM consoles, a CI runner's virtual desktop — the
// same flag has been observed to make the window render nothing at all, to
// the user as much as to any capture tool (see
// cue-windows-overlay-not-visible-for-mic-grant: PrintWindow(PW_RENDERFULLCONTENT)
// sampled zero color variance, and a full-desktop screenshot showed the
// always-on-top window occluding nothing, only ever reproduced with
// protection on and never with it off). Windows sets the SESSIONNAME
// environment variable to exactly "Console" for a locally-attached
// interactive session; every remoted session gets a different value
// (e.g. "RDP-Tcp#3"), and a non-interactive/service context has none at
// all. Anything other than a confirmed local console session is treated as
// unsafe to protect: a window the user can see (even if a screen-share
// viewer also could) is strictly better than a window that is invisible to
// everyone, including the user trying to grant it microphone access.
const WIN_IS_LOCAL_CONSOLE_SESSION = !isWindows || process.env.SESSIONNAME === 'Console';

let permWin = null;
// Windows never blocks startup on an unresolved permission (see app.whenReady()
// below), so launchApp() can already have run once by the time the user grants
// access and clicks Continue in the gate window (permissions:continue also
// calls launchApp()). Without this guard the second call re-creates the main
// BrowserWindow (createWindow() has no existing-window check), re-registers
// global shortcuts and re-starts the applink server -- a real, reachable
// regression, not a hypothetical.
let appLaunched = false;

// -------- capture / transcript state --------
const state = { capturing: false, busy: false, transcribing: { you: false, them: false } };
let sttDisabled = false; // set when the key can't reach any speech model (stops retry spam)
const buffers = { you: [], them: [] };
const publikSttBatchers = { you: new UtteranceBatcher(), them: new UtteranceBatcher() };
const sttInFlight = { you: Promise.resolve(null), them: Promise.resolve(null) }; // the channel's transcription request, if any
let sttSession = 0; // one per listening session; a piece only ever joins the session it was heard in
let stopFlush = null; // the stop flush still running: { session, cancelled }
const STOP_FLUSH_MS = 40000; // the stop flush starts no request after this
const lastSttText = { you: '', them: '' }; // the channel's latest text, whisper context for a piece after a cut
let sttSessionShown = false; // the current session has shown text (an old session's late text then waits no more)
const NEW_SESSION_FIRST = { message: 'a new session started first' };
let publikSttNoticeAt = 0; // last "not transcribed" notice for a lost piece (passing publik error)
const transcript = []; // { channel, text, ts } — capped at MAX_TRANSCRIPT_TURNS
const MAX_TRANSCRIPT_TURNS = 200; // ~30–40 minutes of conversation at normal pace
let meetingMemory = null; // persists the transcript per meeting + notes; see src/meeting-memory.js
let restoredTurns = []; // turns of an interrupted meeting resumed at launch, replayed to the renderer once
// -------- slides state (memory-only, never written to disk) --------
let slideStore = createSlideStore({ maxSlides: 50 });
let slideTimer = null;
let slideLastHash = null;
let slideStableCount = 0;
let slideBusy = false;
let slideDisabled = false; // set when the chat key rejects slide captions (stops cost spam)
let slideTxCursor = 0; // transcript.length at last emitted slide
const FLUSH_MS = 900;
const STREAM_INACTIVITY_MS = 25000; // abort a stalled LLM stream so state.busy can't wedge forever
const THINKING_PING_MS = 5000; // at most one "Thinking…" signal to the renderer per 5 s
const MIN_BYTES = Math.floor(16000 * 2 * 0.12); // ~0.12s
const RMS_GATE = 180;
let flushTimer = null;
let whisperModelManager = null;
let localWhisperTranscriber = null;
let activeWhisperModelId = null;
let desiredCaptureState = false;
let captureTransition = Promise.resolve(false);

// -------- streaming STT state --------
let streamingSTT = { you: null, them: null }; // streaming STT instances per channel
let streamingMode = false; // true when using WebSocket streaming STT
const vad = {
  you: new AdaptiveVAD({
    onsetThreshold: 220,
    offsetThreshold: 130,
    silenceFrames: 18,       // ~540ms silence before end
    onSpeechStart: () => send('vad:state', { channel: 'you', speaking: true }),
    onSpeechEnd: (dur) => send('vad:state', { channel: 'you', speaking: false, durationMs: dur })
  }),
  them: new AdaptiveVAD({
    onsetThreshold: 200,
    offsetThreshold: 120,
    silenceFrames: 20,       // ~600ms for remote audio (more forgiving)
    onSpeechStart: () => send('vad:state', { channel: 'them', speaking: true }),
    onSpeechEnd: (dur) => send('vad:state', { channel: 'them', speaking: false, durationMs: dur })
  })
};
// Pre-speech ring buffers (300ms) so we never clip the start of a word
const ringBuffers = {
  you: new AudioRingBuffer(300, 16000),
  them: new AudioRingBuffer(300, 16000)
};

let examSheet = null;
let interviewRecorder = null;
let rehearsalDrafts = null;
let queuedAutoQuestion = '';
let latestAnswerMarkdown = '';
let activeAutoAbort = null;
let lastInterimDraftId = '';
let lastInterimDraftAt = 0;

function tryPreMatchDraft(utteranceText, stage = 'final') {
  if (!rehearsalDrafts || !utteranceText || utteranceText.length < 4) return;
  const hits = rehearsalDrafts.matchQuestion(utteranceText, 1, { includeTemplates: false });
  if (hits.length > 0) {
    const d = hits[0].draft;
    const now = Date.now();
    if (d.id === lastInterimDraftId && now - lastInterimDraftAt < 14000) return;
    lastInterimDraftId = d.id;
    lastInterimDraftAt = now;
    send('draft:matched', { question: utteranceText, draft: d, matchedKws: hits[0].matchedKws, stage });
  }
}

const speculativePreflight = new SpeculativePreflightController({
  speculativeDelayMs: 200,
  matchThreshold: 0.78,
  startFlight: async ({ question, signal, onToken }) => {
    const rawSettings = store.getSettings();
    if (rawSettings.autoAnswer === false) return;
    const settings = resolveSettingsForMode(rawSettings, 'answerThis');
    const llm = createLLM(settings);
    if (!llm.ready) return;
    const def = MODES.answerThis;
    let contextBlock = buildInterviewContext(rawSettings, 'answerThis', transcript);
    if (rehearsalDrafts) {
      const draftCtx = rehearsalDrafts.buildPromptContext(question);
      if (draftCtx) contextBlock = contextBlock ? contextBlock + '\n\n' + draftCtx : draftCtx;
    }
    const memoryBlock = meetingMemory ? meetingMemory.memoryBlock() : null;
    if (memoryBlock) contextBlock = contextBlock ? contextBlock + '\n\n' + memoryBlock : memoryBlock;
    const system = def.buildSystem ? def.buildSystem(contextBlock, rawSettings.aiRules || '') : (def.system || '');
    const built = def.build({ transcript, userText: question });
    await llm.stream({
      system,
      turns: [{ role: 'user', text: built }],
      onToken,
      signal
    });
  }
});

function handleAutoDetectedQuestion(questionText) {
  const settings = store.getSettings();
  if (settings.autoAnswer === false) return;
  tryPreMatchDraft(questionText, 'final');
  if (state.busy) {
    speculativePreflight.cancelAll();
    queuedAutoQuestion = questionText;
    return;
  }
  const speculativeClaim = speculativePreflight.claim(questionText);
  runFeature('answerThis', questionText, { autoTriggered: true, speculativeClaim }).catch(() => {});
}

// 连问抢占合并（Abort & Supersede）：面试官 2.4 秒内追补后半句时，中断旧流立即回答合并后的完整连问
function handleSupersededQuestion(mergedCompoundQuestion) {
  const settings = store.getSettings();
  if (settings.autoAnswer === false) return;
  tryPreMatchDraft(mergedCompoundQuestion, 'supersede');
  speculativePreflight.cancelAll();
  if (state.busy && activeAutoAbort) {
    queuedAutoQuestion = mergedCompoundQuestion;
    try { activeAutoAbort.abort(); } catch (_) {}
    return;
  }
  if (state.busy) {
    queuedAutoQuestion = mergedCompoundQuestion;
    return;
  }
  runFeature('answerThis', mergedCompoundQuestion, { autoTriggered: true, superseded: true }).catch(() => {});
}

const autoQuestionCtrl = createAutoQuestionController({
  fastDebounceMs: 120,
  normalDebounceMs: 380,
  incompleteHoldMs: 1350,
  supersedeWindowMs: 2400,
  cooldownMs: 1200,
  onQuestionDetected: handleAutoDetectedQuestion,
  onSupersedeQuestion: handleSupersededQuestion
});

function pushTranscript(turn) {
  transcript.push(turn);
  if (transcript.length > MAX_TRANSCRIPT_TURNS) transcript.splice(0, transcript.length - MAX_TRANSCRIPT_TURNS);
  if (meetingMemory) meetingMemory.onTurn(turn);
  if (interviewRecorder) {
    interviewRecorder.recordTranscriptTurn(turn.channel, turn.text, turn.ts);
    send('recorder:state', interviewRecorder.getState());
  }
  if (turn && turn.channel === 'them' && store.getSettings().autoAnswer !== false) {
    // 扬声器外放回声防误触：若 4.5 秒内我方麦克风 (you) 刚说过高度重合的同一句话，判定为扬声器串音，不触发自动作答
    const norm = (s) => String(s || '').replace(/[\s，。！？,.!?]/g, '').toLowerCase();
    const tNorm = norm(turn.text);
    const recentSelfEcho = tNorm.length >= 4 && transcript.slice(-6).some((prev) =>
      prev !== turn &&
      prev.channel === 'you' &&
      Math.abs((turn.ts || Date.now()) - (prev.ts || 0)) < 4500 &&
      (norm(prev.text).includes(tNorm) || tNorm.includes(norm(prev.text)))
    );
    if (!recentSelfEcho) {
      autoQuestionCtrl.onInterviewerTurn(turn.text);
    }
  }
}

function send(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }

function getWhisperRuntime() {
  return locateWhisperRuntime({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    platform: process.platform,
    architecture: process.arch,
    environment: process.env
  });
}

function publishTranscript(channel, text) {
  if (!text || !text.trim()) return;
  const turn = { channel, text: text.trim(), ts: Date.now() };
  pushTranscript(turn);
  send('transcript', turn);
  send('stt:final', { channel, text: turn.text });
}

async function startLocalWhisper(settings) {
  if (!whisperModelManager) throw new Error('本地 Whisper 模型管理器尚未就绪。');
  const localSettings = settings.localWhisper || {};
  const model = requireWhisperModel(localSettings.modelId || 'base');
  const runtime = getWhisperRuntime();
  if (!runtime.available) throw new Error(runtime.message);
  activeWhisperModelId = model.id;
  let transcriber = null;
  try {
    const modelPath = await whisperModelManager.verifyInstalledModel(model.id).catch((error) => {
      if (error.code === 'ENOENT') {
        throw new Error(`请先在「设置 › 语音与监听」中下载 ${model.id} 离线语音模型后再开启监听。`);
      }
      throw error;
    });

    transcriber = new LocalWhisperTranscriber({
      sessionOptions: {
        executablePath: runtime.executablePath,
        runtimeDirectory: runtime.runtimeDirectory,
        modelPath,
        language: model.englishOnly ? 'en' : (localSettings.language || 'auto'),
        threads: Number(localSettings.threads) || 0,
        tinydiarize: model.tinydiarize
      },
      onTranscript: publishTranscript,
      onInterim: (ch, text) => {
        send('stt:interim', { channel: ch, text });
        if (ch === 'them' && store.getSettings().autoAnswer !== false) {
          tryPreMatchDraft(text, 'interim');
          speculativePreflight.onInterim(text, { isBusy: state.busy });
        }
      },
      onSpeechState: (channel, speaking, durationMs) => {
        send('vad:state', { channel, speaking, durationMs });
      },
      onStatus: (status) => send('stt:status', { provider: 'local', ...status }),
      onError: (error) => {
        sttDisabled = true;
        console.log('[local-whisper] error', error && error.message);
        send('stt:status', { provider: 'local', status: 'error' });
        send('status', { message: `本地离线转写异常：${error.message}（为保护隐私，音频未外发至任何云端服务）。` });
      }
    });

    localWhisperTranscriber = transcriber;
    await transcriber.start();
  } catch (error) {
    if (localWhisperTranscriber === transcriber) localWhisperTranscriber = null;
    activeWhisperModelId = null;
    if (transcriber) await transcriber.forceStop().catch(() => {});
    throw error;
  }
}

async function getWhisperOverview() {
  if (!whisperModelManager) throw new Error('本地 Whisper 模型管理器尚未就绪。');
  const runtime = getWhisperRuntime();
  const models = await whisperModelManager.listModels();
  return {
    runtime: {
      available: runtime.available,
      version: runtime.version,
      target: runtime.target,
      message: runtime.message || null
    },
    models
  };
}

// -------- window --------
// The window has a transparent, click-through strip on each side of the main column so
// the history sidebar can slide out left or right. Must match --main-w/--side-w in
// styles.css. Saved windowX is the main column's x, not the window's.
const MAIN_W = 580, SIDE_W = 280;

function saveWindowPosition() {
  if (!win || win.isDestroyed()) return;
  const [x, y] = win.getPosition();
  store.setSettings({ windowX: x + SIDE_W, windowY: y });
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const W = SIDE_W + MAIN_W + SIDE_W, H = 600;

  const savedSettings = store.getSettings();
  let startX = Math.round(workArea.x + (workArea.width - MAIN_W) / 2);
  let startY = workArea.y + 4;

  if (savedSettings.windowX !== null && savedSettings.windowY !== null) {
    const clampedX = Math.max(workArea.x - MAIN_W + 100, Math.min(savedSettings.windowX, workArea.x + workArea.width - 100));
    // Keep the whole window on screen, not just a 40px sliver of it. The old
    // `- 40` let a 600px-tall window sit at y=607 on a 960px display, pushing
    // the composer and action row off the bottom edge with no way to reach them.
    const clampedY = Math.max(workArea.y, Math.min(savedSettings.windowY, workArea.y + workArea.height - H));
    startX = clampedX;
    startY = clampedY;
  }

  const winOptions = {
    width: W,
    height: H,
    x: startX - SIDE_W,
    y: startY,
    show: false,
    enableLargerThanScreen: true,
    // The window is shown inactive and never takes focus, so without this macOS spends the
    // first click only activating it and a press on the drag handle does nothing.
    acceptFirstMouse: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  };

  // Fix 1: On Windows, set type:'toolbar' which sets WS_EX_TOOLWINDOW.
  // This removes the window from Alt+Tab AND the taskbar entirely.
  // On macOS, this is not needed (dock hiding + Mission Control handle it).
  if (isWindows) {
    winOptions.type = 'toolbar';
  }

  win = new BrowserWindow(winOptions);

  // Fix 2: Only call setContentProtection if the OS supports it, and only on
  // a session where it will not blank the window out for the user themself
  // (see WIN_IS_LOCAL_CONSOLE_SESSION above — RDP/VM/Cloud-PC-style sessions
  // render a WDA_EXCLUDEFROMCAPTURE window fully invisible, not just hidden
  // from capture). On older builds, or a non-local-console Windows session,
  // we skip it silently and send a warning to the renderer instead.
  const shouldProtect = !process.env.CUE_NO_PROTECT && WIN_IS_LOCAL_CONSOLE_SESSION;
  if (shouldProtect) {
    if (isLinux) {
      // setContentProtection has no effect on Linux (no windowing-system-level
      // capture-exclusion primitive it can map to) — skip the no-op call and
      // say so, rather than pretending the window is hidden from screen shares.
      console.log('[cue] Running on Linux: native screen protection (setContentProtection) is not supported and has been skipped.');
    } else if (WIN_SUPPORTS_CONTENT_PROTECTION) {
      win.setContentProtection(true);
    } else {
      // Will notify the renderer after it loads
      console.log(`[cue] Windows build ${WIN_BUILD} < 19041 — setContentProtection not supported. Window may appear in screen shares.`);
    }
  } else if (isWindows && !WIN_IS_LOCAL_CONSOLE_SESSION && !process.env.CUE_NO_PROTECT) {
    console.log(`[cue] Windows session is not a local console session (SESSIONNAME=${process.env.SESSIONNAME}) — skipping setContentProtection so the window stays visible to you. Window may appear in screen shares.`);
  }

  win.setAlwaysOnTop(true, 'screen-saver', 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (isMac && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  let moveSaveTimer = null;
  win.on('moved', () => {
    clearTimeout(moveSaveTimer);
    moveSaveTimer = setTimeout(saveWindowPosition, 500);
  });
  win.on('closed', () => {
    clearTimeout(moveSaveTimer);
    stopWindowDrag();
  });

  win.setTitle('Microsoft Edge Update'); // set before load

  win.webContents.on('did-finish-load', () => {
    win.showInactive();
    win.setTitle('Microsoft Edge Update');
    if (restoredTurns.length) {
      // A meeting was in progress when cue last exited: put its transcript back
      // in the sidebar so Recap / Follow-up pick up where the conversation was.
      const turns = restoredTurns;
      restoredTurns = [];
      send('transcript:restore', { turns });
      const ageMin = Math.max(1, Math.round((Date.now() - turns[turns.length - 1].ts) / 60000));
      send('status', { message: `已自动恢复 ${ageMin} 分钟前未结束的会话记录（共 ${turns.length} 条对话）。` });
    }
    if (isWindows && shouldProtect && !WIN_SUPPORTS_CONTENT_PROTECTION) {
      send('status', {
        message: `提示：当前 Windows 版本 (Build ${WIN_BUILD}) 低于 19041，不支持屏幕共享防捕获隐身，建议升级至 Win10 2004+ 或 Win11。`
      });
    }
    if (isWindows && !process.env.CUE_NO_PROTECT && !WIN_IS_LOCAL_CONSOLE_SESSION) {
      send('status', {
        message: '提示：检测到当前为远程桌面/虚拟机非本地会话，为防窗口黑屏已临时关闭防捕获标记（正式面试请在本地物理机直接运行）。'
      });
    }
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    console.log('[cue] renderer gone', JSON.stringify(d));
    recordEvent({ level: 'fatal', event: 'renderer_gone', code: d && d.reason, msg: 'renderer process ended: ' + JSON.stringify(d), frame: 'BrowserWindow' });
  });
}

// -------- STT flushing (batch mode fallback) --------
// Said once when listening has no transcription path at all. With publik
// selected and connected, src/stt.js transcribes through publik API, so this
// only shows when publik is not set up (or its key was revoked) or another
// provider without an audio key is selected.
function noTranscriptionMessage() {
  return '语音转写未就绪：请在「设置 › 语音与监听」中选择本地离线 Whisper，或在「模型与密钥」中填入 Deepgram / OpenAI / Groq / Gemini 密钥。（截屏解题功能不受影响，可直接按快捷键使用）';
}

async function flushChannel(channel) {
  const busy = state.transcribing[channel];
  const settings = store.getSettings();
  const stt = createSTT(settings);
  const viaPublik = stt.providers[0] === publik.PUBLIK_PROVIDER;
  // Another provider: the audio waits in the buffer while a request is in
  // flight and goes out with the next window.
  if (busy && !viaPublik) return;
  const chunks = buffers[channel];
  buffers[channel] = [];
  const windowPcm = chunks.length ? Buffer.concat(chunks) : null;
  // silence gate: a window that is too short or too quiet is not speech
  const voiced = windowPcm && windowPcm.length >= MIN_BYTES && rms16(windowPcm) >= RMS_GATE ? windowPcm : null;
  let pcm = voiced;
  if (viaPublik) {
    // publik API: whole utterances cut at pauses, so two busy channels stay
    // under the key's 60 requests a minute and a question is never cut inside
    // a word; a sentence reaches whisper within about 10 s of its end
    // (src/publik-stt-batcher.js). The batcher gets the raw window, pauses
    // included: it finds them in 30 ms frames. While this channel's request
    // is in flight, the window still goes in (each pause is found where it
    // is), and nothing is sent: a piece after a pause waits for its own
    // request (0.2.12 smoke: "No." after a 2 s pause was joined to the
    // sentence before it while a slow request ran, and whisper dropped it).
    if (busy) { publikSttBatchers[channel].feed(windowPcm); return; }
    pcm = publikSttBatchers[channel].push(windowPcm);
  } else {
    publikSttBatchers[channel].reset();
  }
  if (!pcm) return;
  // After publik refused for good (balance used up, a refused request), do
  // not send every utterance again; listening resumes on the next start or
  // a Settings save, which clear sttDisabled.
  if (sttDisabled && stt.providers[0] === publik.PUBLIK_PROVIDER) return;

  const session = sttSession;
  // A piece that starts at a cut goes with the text before it, so whisper
  // reads its first words in context (src/stt.js promptWithContext).
  const context = publikSttBatchers[channel].continuesCut(pcm) ? lastSttText[channel] : '';
  const failed = await transcribePiece(channel, pcm, settings, stt, { context, session });
  if (!failed || failed.stale) return;
  // Stopped while it was in flight: the stop flush gives it its one more try.
  if (session !== sttSession || !state.capturing) return;
  failed.handled = true;
  // A passing publik failure: the batcher sends the piece once more, first
  // in line, after the delay; a second failure is final, and said.
  if (!publikSttBatchers[channel].retry(pcm, failed.delayMs)) reportLostAudio(pcm, failed.error);
}

// publik API: busy (429), a server error, or no answer in time (no status)
// is passing; anything else (balance used up, key revoked) is not.
function isPassingSttError(err) {
  return Boolean(err) && (err.status === 429 || !err.status || err.status >= 500);
}

// The wait before the one more try: the gateway's Retry-After (2.5 s to
// 20 s), else 5 s after a 429 (the key allows 60 requests a minute, chat
// included), else the channel's 2.5 s spacing (a 5xx or a timeout).
function sttRetryDelayMs(err) {
  if (err && err.retryAfterMs > 0) return Math.min(Math.max(err.retryAfterMs, DEFAULT_MIN_GAP_MS), 20000);
  return err && err.status === 429 ? 5000 : DEFAULT_MIN_GAP_MS;
}

// Why a piece was lost, as part of a sentence. Not the error's own message:
// a 429 says "Wait 2 seconds and try again", which does not apply to audio
// that is gone (0.2.12 smoke).
function lostAudioReason(err) {
  if (!err) return '';
  if (err === NEW_SESSION_FIRST) return '新会话已提前启动';
  if (err.status === 429) return '转写接口繁忙限流 (429)';
  if (err.status >= 500) return '转写服务端响应异常';
  if (!err.status) return '转写连接超时';
  return String(err.message || '').trim().replace(/[\s.!]+$/, '');
}

function lostAudioMessage(bytes, err, atStop) {
  const secs = Math.max(1, Math.round(bytes / 32000));
  const reason = lostAudioReason(err);
  const why = reason ? `（原因：${reason}）` : '';
  return atStop
    ? `停止监听前最后约 ${secs} 秒语音未能完成转写${why}。`
    : `约 ${secs} 秒语音片段未能完成转写${why}，后续监听继续保持运行。`;
}

function reportLostAudio(pcm, err) {
  recordEvent({ level: 'error', event: 'stt_lost', code: err && (err.code || (err.status ? 'http_' + err.status : null)), msg: err && err.message, frame: 'reportLostAudio', context: { bytes: pcm ? pcm.length : 0 } });
  const now = Date.now();
  if (now - publikSttNoticeAt <= 60000) return;
  publikSttNoticeAt = now;
  send('status', { message: lostAudioMessage(pcm ? pcm.length : 0, err, false) });
}

// Transcribes one piece for a channel and publishes its text. A passing
// publik failure is not reported here: it comes back as
// { error, delayMs, pcm, session, context } for the caller to try once more.
// Text for a session that already ended while a newer one runs is never
// published: it comes back as { stale } (nothing from an old session joins
// a new one).
function transcribePiece(channel, pcm, settings, stt, { context = '', session = sttSession } = {}) {
  const run = (async () => {
    state.transcribing[channel] = true;
    try {
      if (!stt.available) {
        if (!sttDisabled) { sttDisabled = true; send('status', { message: noTranscriptionMessage(settings) }); }
        return null;
      }
      const res = await stt.transcribe(pcm, { context });
      if (session !== sttSession) {
        // Stop, then Start before this text came back: the text is the old
        // session's last words. Shown (and in the notes) while the new
        // session has shown nothing, so the order holds; else said as lost.
        const text = !res.error && res.text ? res.text.trim() : '';
        if (text.length > 1 && !sttSessionShown && !/^[?!.,;:\-…]+$/.test(text)) {
          const turn = { channel, text, ts: Date.now() };
          pushTranscript(turn);
          send('transcript', turn);
          return null;
        }
        return { stale: true, pcm, session, error: res.error || (text ? NEW_SESSION_FIRST : null) };
      }
      if (res.error) {
        if (res.error.provider === publik.PUBLIK_PROVIDER && isPassingSttError(res.error)) {
          return { error: res.error, delayMs: sttRetryDelayMs(res.error), pcm, session, context };
        }
        handleSttError(res.error, settings);
        return null;
      }
      if (res.text && res.text.trim() && res.text.trim().length > 1 && !/^[?!.,;:\-…]+$/.test(res.text.trim())) {
        const turn = { channel, text: res.text.trim(), ts: Date.now() };
        pushTranscript(turn);
        send('transcript', turn);
        lastSttText[channel] = turn.text;
        sttSessionShown = true;
      }
      return null;
    } catch (e) {
      console.log('[stt] error', e && e.message);
      recordEvent({ level: 'error', event: 'stt_failed', msg: e && e.message ? e.message : String(e), frame: 'transcribePiece', context: { channel } });
      return null;
    } finally {
      state.transcribing[channel] = false;
    }
  })();
  sttInFlight[channel] = run.catch(() => null);
  return run;
}

// The meeting notes after a Stop. They wait for the last words, so they hold
// them. "Meeting notes saved (N turns)." is said once, for the last Stop,
// with the turns those notes were written from (0.2.12 smoke: Stop, Start
// and Stop again within 5 s said "(13 turns)" twice, for notes that did not
// hold the last turn).
let notesStatusFor = 0;
function notesAfterStop(memory, lastWords) {
  const stop = ++notesStatusFor;
  return lastWords.then(() => memory.refreshNotes()).then((notes) => {
    if (notes && stop === notesStatusFor) send('status', { message: `已自动生成并保存本次会话纪要（共 ${notes.turns} 轮对话）。` });
  }).catch(() => {});
}

// A new listening session: nothing held, waiting for a retry or still in
// the stop flush of the last session joins it (a piece that failed after
// Stop came back as the first request of the next session, verify of eee01af).
function startSttSession() {
  sttSession++;
  if (stopFlush) stopFlush.cancelled = true;
  buffers.you = []; buffers.them = [];
  publikSttBatchers.you.reset(); publikSttBatchers.them.reset();
  lastSttText.you = ''; lastSttText.them = '';
  sttSessionShown = false;
}

// The session stopped: what the publik batchers still hold (the sentence
// being spoken at that moment, and audio that arrived since the last flush)
// is taken now, before the buffers are cleared.
function takeHeldAudio() {
  const settings = store.getSettings();
  const stt = createSTT(settings);
  if (stt.providers[0] !== publik.PUBLIK_PROVIDER || sttDisabled) return null;
  const pieces = {};
  for (const channel of ['you', 'them']) {
    const batcher = publikSttBatchers[channel];
    const rest = buffers[channel].length ? Buffer.concat(buffers[channel]) : null;
    buffers[channel] = [];
    // A retry already waiting keeps what is left of its delay (Retry-After),
    // at least the channel's 2.5 s spacing (verify of ba8a0fe: Retry-After
    // 15 s, sent 3 s after the 429 at Stop).
    const now = Date.now();
    pieces[channel] = batcher.flush(rest).map((pcm) => ({
      pcm,
      tried: batcher.wasRetried(pcm) ? 1 : 0,
      delayMs: Math.max(DEFAULT_MIN_GAP_MS, batcher.retryDueAt(pcm) - now),
      continues: batcher.continuesCut(pcm)
    }));
  }
  return { session: sttSession, pieces };
}

// The stop flush. Per channel, in order: the request in flight at Stop
// (when it fails, it gets its one more try here, not in the next session),
// then the held pieces. A passing failure is tried once more after
// sttRetryDelayMs (Retry-After honored up to 20 s), and the next request on
// the channel waits as long. Each try gets a fresh transcriber, so its 30 s
// local back-off never blocks the last words. Bounded by STOP_FLUSH_MS, and
// ended by a new Start. Words lost in the end are named in a notice; the
// meeting notes are written after this.
async function sendHeldAudio(held) {
  if (!held) return;
  const flush = { session: held.session, cancelled: false };
  stopFlush = flush;
  const until = Date.now() + STOP_FLUSH_MS;
  let lostBytes = 0;
  let lastErr = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await Promise.all(['you', 'them'].map(async (channel) => {
    const queue = [];
    let notBefore = 0;
    const inFlight = await sttInFlight[channel];
    if (inFlight && inFlight.session === held.session && inFlight.pcm && !inFlight.handled) {
      if (inFlight.stale) { if (inFlight.error) { lostBytes += inFlight.pcm.length; lastErr = inFlight.error; } } // no error: no words in it
      else if (inFlight.error) {
        queue.push({ pcm: inFlight.pcm, tried: publikSttBatchers[channel].wasRetried(inFlight.pcm) ? 2 : 1, error: inFlight.error, delayMs: inFlight.delayMs, context: inFlight.context });
        notBefore = Date.now() + inFlight.delayMs;
      }
    }
    queue.push(...held.pieces[channel]);
    for (const item of queue) {
      let done = false;
      while (!done && item.tried < 2 && !flush.cancelled) {
        const wait = Math.max(notBefore, item.tried ? Date.now() + item.delayMs : 0) - Date.now();
        if (wait > 0) {
          if (Date.now() + wait > until) break;
          await sleep(wait);
        }
        if (flush.cancelled || Date.now() > until) break;
        const settings = store.getSettings();
        const context = item.context != null ? item.context : (item.continues ? lastSttText[channel] : '');
        const res = await transcribePiece(channel, item.pcm, settings, createSTT(settings), { context, session: held.session });
        item.tried++;
        if (!res) done = true; // transcribed, or a lasting error already said
        else if (res.stale) { if (res.error) item.error = res.error; else done = true; break; }
        else { item.error = res.error; item.delayMs = res.delayMs; notBefore = Date.now() + res.delayMs; }
      }
      if (!done) { lostBytes += item.pcm.length; lastErr = item.error || lastErr || (flush.cancelled ? NEW_SESSION_FIRST : null); }
    }
  }));
  if (stopFlush === flush) stopFlush = null;
  if (lostBytes) send('status', { message: lostAudioMessage(lostBytes, lastErr, true) });
}

function handleSttError(err, settings) {
  console.log('[stt] error', err.provider, err.status, err.code, err.message);
  // Recorded before the early return, because the second and hundredth
  // occurrence still tell you the state cue is stuck in.
  recordEvent({
    level: 'error',
    event: 'stt_rejected',
    code: err.code || (err.status ? 'http_' + err.status : null),
    msg: err.message,
    frame: 'handleSttError',
    context: { provider: err.provider, status: err.status || null, alreadyDisabled: sttDisabled },
  });
  if (sttDisabled) return;
  if (err.provider === publik.PUBLIK_PROVIDER) {
    // publik API: busy (429), unreachable (5xx, network) or a timeout is
    // passing (after its one more try): say what was lost, at most once a
    // minute, and keep listening. Anything
    // else (balance used up, key revoked, a refused request) stops
    // transcription with the gateway's own sentence and its one button --
    // "update your key" is wrong for a key cue minted.
    const passing = isPassingSttError(err);
    if (passing) { reportLostAudio(null, err); return; }
    sttDisabled = true;
    send('status', { message: `语音转写已停止：${err.message}` });
    
    return;
  }
  const isQuota = err.status === 429 || err.code === 'RESOURCE_EXHAUSTED' || (err.message && err.message.includes('Quota exceeded'));
  const noAccess = err.status === 403 || err.status === 401 || err.code === 'model_not_found' || isQuota;
  sttDisabled = true; // stop hammering the API every few seconds
  if (noAccess) {
    send('status', { message: `语音转写已暂停：你的 ${err.provider} 密钥无效或额度已用尽，请在「设置中心」更新密钥后重试。` });
  } else {
    send('status', { message: `语音转写异常 (${err.provider})：` + err.message });
  }
}

function startFlushLoop() {
  if (flushTimer) return;
  flushTimer = setInterval(() => { flushChannel('you'); flushChannel('them'); }, FLUSH_MS);
}
function stopFlushLoop() { if (flushTimer) { clearInterval(flushTimer); flushTimer = null; } }

// -------- streaming STT setup --------
function initStreamingSTT() {
  const settings = store.getSettings();
  streamingMode = false;

  ['you', 'them'].forEach((channel) => {
    let instance = null; // set below; lets the callbacks tell a stale instance from the live one
    const sttInstance = createStreamingSTT(settings, channel, {
      onTranscript: (ch, text) => {
        if (instance && streamingSTT[ch] !== instance) return; // stale instance after a stop/start

        const turn = { channel: ch, text, ts: Date.now() };
        pushTranscript(turn);
        send('transcript', turn);
        send('stt:final', { channel: ch, text });
      },
      onInterim: (ch, text) => {
        if (instance && streamingSTT[ch] !== instance) return;
        send('stt:interim', { channel: ch, text });
        if (ch === 'them' && store.getSettings().autoAnswer !== false) {
          tryPreMatchDraft(text, 'interim');
          speculativePreflight.onInterim(text, { isBusy: state.busy });
        }
      },
      onError: (err) => {
        // A socket torn down by a quick stop/start can still report an error a
        // moment later; acting on it would kill the sessions that replaced it
        // and start the batch loop alongside them (double transcription).
        if (instance && streamingSTT[channel] !== instance) return;
        console.log('[streaming-stt] error', err.provider, err.message);
        const batchFallbackAvailable = createSTT(settings).available;
        stopStreamingSTT(); // close WebSockets and clear keep-alive intervals
        if (batchFallbackAvailable) {
          send('status', { message: `实时流式转写 (${err.provider}) 连接异常：${err.message}，已自动降级为分段转写模式。` });
          startFlushLoop();
        } else if (!sttDisabled) {
          sttDisabled = true;
          send('status', { message: `语音转写已停止 (${err.provider})：${err.message}（当前所选转写源无分段降级通道）。` });
        }
        streamingMode = false;
      },
      onStatusChange: (ch, status) => {
        send('stt:status', { channel: ch, status });
        if (status === 'connected') {
          console.log(`[streaming-stt] ${ch} channel connected`);
        }
      }
    });

    if (sttInstance.type === 'streaming' && sttInstance.instance) {
      instance = sttInstance.instance;
      streamingMode = true;
      streamingSTT[channel] = instance;
      instance.connect();
    }
  });

  return streamingMode;
}

function stopStreamingSTT() {
  ['you', 'them'].forEach((channel) => {
    if (streamingSTT[channel]) {
      streamingSTT[channel].disconnect();
      streamingSTT[channel] = null;
    }
  });
  streamingMode = false;
}

// -------- slides: auto tracking (opt-in, memory-only) --------
// Cheap hash poll (32px thumbnail) every intervalMs; full-res VLM caption only
// on stable change. Never blocks runFeature (own slideBusy flag). Images are
// never stored — only hash + caption + transcript window.
function getSlidesConfig() {
  return clampSlidesConfig(store.getSettings().slides || {});
}

async function captureHashFrame() {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 32, height: 32 }
  });
  if (!sources.length) return null;
  const img = sources[0].thumbnail;
  if (!img || img.isEmpty()) return null;
  const size = img.getSize();
  const bmp = img.toBitmap();
  if (!bmp || !size.width || !size.height) return null;
  return { width: size.width, height: size.height, data: bmp };
}

async function captionSlide(imageDataUrl, transcriptSlice) {
  const settings = store.getSettings();
  const llm = createLLM(settings);
  if (!llm.ready) throw new Error(llm.configurationError || 'Complete the provider settings.');
  // A fixed 25 s total limit (never re-armed). When it gives up, the request
  // is cancelled too, so a long think is not billed for a caption nobody sees.
  const guard = giveUpTimer(STREAM_INACTIVITY_MS, 'slide caption timed out');
  try {
    return await Promise.race([
      llm.stream({
        system: buildSlideSystem(),
        turns: [{ role: 'user', text: buildSlideUser(transcriptSlice) }],
        imageDataUrl,
        maxTokens: 300,
        // A caption cut at the cap is trimmed and ends with "…", never with
        // the chat answer's "(Cut off: …)" note.
        lengthCut: 'ellipsis',
        signal: guard.signal,
        onToken: () => {},
        onRetry: (r) => recordEvent({ level: 'info', event: 'llm_filter_retry', msg: `${r.from} -> ${r.to}`, frame: 'captionSlide', context: { mode: 'caption', from: r.from, to: r.to, finishReason: r.finishReason } })
      }),
      guard.expired
    ]);
  } finally {
    guard.clear();
  }
}

async function pollSlides() {
  if (!state.capturing || slideBusy || slideDisabled) return;
  const cfg = getSlidesConfig();
  if (!cfg.enabled) return;
  if (slideStore.count() >= cfg.maxSlides) return;
  let frame = null;
  try {
    frame = await captureHashFrame();
  } catch {
    return;
  }
  if (!frame) return;
  const newHash = hashRGBA(frame.width, frame.height, frame.data);
  if (!newHash) return;
  const decision = shouldEmitSlide(slideLastHash, newHash, {
    threshold: cfg.threshold,
    stableCount: slideStableCount,
    requiredStable: DEFAULT_STABLE_REQUIRED
  });
  slideStableCount = decision.stableCount;
  if (!decision.emit) {
    if (slideLastHash && decision.distance != null && decision.distance <= cfg.threshold) slideLastHash = slideLastHash;
    return;
  }
  slideLastHash = newHash;
  slideStableCount = decision.stableCount;
  // Stable change: take one full-res frame and caption it.
  slideBusy = true;
  try {
    const imageDataUrl = await captureCleanScreen();
    if (!imageDataUrl) return;
    const txStart = slideTxCursor;
    const txEnd = transcript.length;
    const slice = transcript.slice(txStart, txEnd).slice(-8);
    const caption = (await captionSlide(imageDataUrl, slice) || '').trim();
    if (!caption) return;
    const slide = slideStore.add({ hash: newHash, caption, txStart, txEnd });
    slideTxCursor = txEnd;
    send('slides:update', { count: slideStore.count(), last: slide });
    recordEvent({ level: 'info', event: 'slide_captured', msg: 'slide ' + slideStore.count() + ' captioned' });
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (/429|quota|401|403|model_not_found/i.test(msg)) {
      slideDisabled = true;
      send('status', { message: '画面切换自动摘要已暂停：' + msg });
    } else {
      console.log('[slides] caption failed', msg);
    }
  } finally {
    slideBusy = false;
  }
}

function startSlideLoop() {
  stopSlideLoop();
  const cfg = getSlidesConfig();
  if (!cfg.enabled) return;
  slideTimer = setInterval(() => { pollSlides().catch(() => {}); }, cfg.intervalMs);
  if (slideTimer.unref) slideTimer.unref();
}

function stopSlideLoop() {
  if (slideTimer) { clearInterval(slideTimer); slideTimer = null; }
}

function resetSlidesSession() {
  slideStore.clear();
  slideLastHash = null;
  slideStableCount = 0;
  slideBusy = false;
  slideDisabled = false;
  slideTxCursor = transcript.length;
}

// -------- audio routing (streaming or batch) --------
// Per-channel level report every few seconds while capturing, so "cue never
// hears me" reports can be told apart: no chunks (capture never reached the
// main process), chunks but rms≈0 (a silent/muted device), or healthy audio
// that the transcriber is dropping.
const AUDIO_LEVEL_LOG_MS = 5000;
const audioLevels = { you: { chunks: 0, peakRms: 0 }, them: { chunks: 0, peakRms: 0 }, lastLog: 0 };
function noteAudioLevel(channel, buf) {
  const lv = audioLevels[channel];
  lv.chunks++;
  if (buf.length >= 2) lv.peakRms = Math.max(lv.peakRms, rms16(buf));
  const now = Date.now();
  if (now - audioLevels.lastLog < AUDIO_LEVEL_LOG_MS) return;
  audioLevels.lastLog = now;
  const fmt = (c) => `${c}: chunks=${audioLevels[c].chunks} peakRms=${Math.round(audioLevels[c].peakRms)}`;
  console.log(`[audio] ${fmt('you')} | ${fmt('them')} (gate=${RMS_GATE}, mode=${localWhisperTranscriber ? 'local' : streamingMode ? 'streaming' : 'batch'})`);
  audioLevels.you = { chunks: 0, peakRms: 0 };
  audioLevels.them = { chunks: 0, peakRms: 0 };
}

function routeAudio(channel, pcmBuffer) {
  const buf = Buffer.from(pcmBuffer);
  if (interviewRecorder) interviewRecorder.pushAudio(channel, buf);
  noteAudioLevel(channel, buf);

  if (localWhisperTranscriber) {
    localWhisperTranscriber.push(channel, buf);
    return;
  }

  // Always run through VAD for speech state detection
  vad[channel].processChunk(buf);

  // Keep pre-speech buffer
  ringBuffers[channel].write(buf);

  if (streamingMode && streamingSTT[channel]) {
    // Streaming mode: send raw PCM directly to the WebSocket
    streamingSTT[channel].sendAudio(pcmBuffer);
  } else {
    // Batch mode: accumulate in buffers with a 20s sliding byte cap so a slow/stalled STT
    // request can never cause unbounded memory growth or oversized 413 payloads.
    const MAX_BATCH_BUFFER_BYTES = 16000 * 2 * 20;
    buffers[channel].push(buf);
    let totalBytes = 0;
    for (let i = buffers[channel].length - 1; i >= 0; i--) {
      totalBytes += buffers[channel][i].length;
      if (totalBytes > MAX_BATCH_BUFFER_BYTES) {
        buffers[channel].splice(0, i);
        break;
      }
    }
  }
}

// -------- capture toggle --------
// Mic + system audio are both captured in the RENDERER (getUserMedia for the mic,
// getDisplayMedia loopback for system audio) so they run inside cue's own process
// and use cue's own Screen-Recording grant — no separate helper binary to authorize.
async function setCapturing(active) {
  if (active === state.capturing) return state.capturing;

  if (active) {
    sttDisabled = false; // reset on re-enable
    startSttSession();
    const settings = store.getSettings();
    if ((settings.sttProvider || 'auto') === 'local') {
      try {
        await startLocalWhisper(settings);
        state.capturing = true;
        console.log('[cue] capture started, mode: local');
        slideDisabled = false;
        slideTxCursor = transcript.length;
        slideStore = createSlideStore({ maxSlides: getSlidesConfig().maxSlides });
        slideLastHash = null;
        slideStableCount = 0;
        startSlideLoop();
        if (interviewRecorder && settings.recordAudio !== false) {
          interviewRecorder.start();
          send('recorder:state', interviewRecorder.getState());
        }
        send('capture:state', { active: true, streaming: false, mode: 'local' });
        send('slides:update', { count: 0, last: null });
        return true;
      } catch (error) {
        state.capturing = false;
  speculativePreflight.cancelAll();
        desiredCaptureState = false;
        if (error.code === 'STARTUP_CANCELLED') {
          send('stt:status', { provider: 'local', status: 'off' });
          send('capture:state', { active: false, streaming: false, mode: 'local' });
          return false;
        }
        send('stt:status', { provider: 'local', status: 'error' });
        send('status', { message: `本地离线转写启动失败：${error.message}（音频未外发至任何云端服务）。` });
        send('capture:state', { active: false, streaming: false, mode: 'local' });
        return false;
      }
    }

    state.capturing = true;
    // Try streaming first, fall back to batch
    const streaming = initStreamingSTT();
    if (!streaming) {
      startFlushLoop();
    }
    slideDisabled = false;
    slideTxCursor = transcript.length;
    const slideCfg = getSlidesConfig();
    slideStore = createSlideStore({ maxSlides: slideCfg.maxSlides });
    slideLastHash = null;
    slideStableCount = 0;
    startSlideLoop();
    if (interviewRecorder && settings.recordAudio !== false) {
      interviewRecorder.start();
      send('recorder:state', interviewRecorder.getState());
    }
    console.log('[cue] capture started, mode:', streaming ? 'streaming' : 'batch');
    send('capture:state', { active: true, streaming: streamingMode, mode: streaming ? 'streaming' : 'batch' });
    send('slides:update', { count: 0, last: null });
    return true;
  }

  state.capturing = false;
  speculativePreflight.cancelAll();
  if (interviewRecorder) {
    interviewRecorder.stop();
    send('recorder:state', interviewRecorder.getState());
  }
  stopFlushLoop();
  stopStreamingSTT();
  // The last words before the stop go out as final pieces, not dropped.
  const lastWords = sendHeldAudio(takeHeldAudio()).catch(() => {});
  if (meetingMemory) {
    // Write/refresh the notes for this meeting in the background so the
    // summary survives even if cue is closed before the meeting formally ends.
    // They wait for the last words, so the notes hold them too.
    notesAfterStop(meetingMemory, lastWords);
  }
  stopSlideLoop();
  buffers.you = []; buffers.them = [];
  publikSttBatchers.you.reset(); publikSttBatchers.them.reset();
  vad.you.reset(); vad.them.reset();
  ringBuffers.you.clear(); ringBuffers.them.clear();
  const stoppingLocalTranscriber = localWhisperTranscriber;
  localWhisperTranscriber = null;
  send('capture:state', { active: false, streaming: false, mode: stoppingLocalTranscriber ? 'local' : 'off' });
  if (stoppingLocalTranscriber) {
    send('stt:status', { provider: 'local', status: 'stopping' });
    try {
      await stoppingLocalTranscriber.stop();
    } catch (error) {
      console.log('[local-whisper] stop error', error && error.message);
    } finally {
      activeWhisperModelId = null;
    }
  }
  return false;
}

// -------- feature runner --------
/**
 * 抓屏防自遮挡包装：在 macOS 15.4+ 或未启用底层 WDA_EXCLUDEFROMCAPTURE 的环境中，
 * 截屏瞬间将悬浮窗透明度置 0（不改变窗口焦点、不触发底层网页 blur），拍完 35ms 立即恢复，绝不拍到悬浮窗自身！
 */
async function captureCleanScreen() {
  const mayCaptureSelf = isMac || isLinux || !!process.env.CUE_NO_PROTECT || !WIN_SUPPORTS_CONTENT_PROTECTION || !WIN_IS_LOCAL_CONSOLE_SESSION;
  const canHideAlpha = mayCaptureSelf && win && !win.isDestroyed() && typeof win.setOpacity === 'function';
  let prevOpacity = 1;
  if (canHideAlpha) {
    try {
      prevOpacity = typeof win.getOpacity === 'function' ? win.getOpacity() : 1;
      win.setOpacity(0);
      await new Promise((r) => setTimeout(r, 38));
    } catch (_) {}
  }
  try {
    return await captureScreenshot();
  } finally {
    if (canHideAlpha && win && !win.isDestroyed()) {
      try { win.setOpacity(prevOpacity || 1); } catch (_) {}
    }
  }
}

async function captureQuestionOnly() {
  if (!examSheet) return null;
  let imageDataUrl = null;
  try {
    imageDataUrl = await captureCleanScreen();
    if (!imageDataUrl) throw new Error('未能获取到屏幕画面');
  } catch (e) {
    send('status', { message: '抓屏记题失败：请检查系统屏幕录制权限（' + (e && e.message ? e.message : String(e)) + '）' });
    return null;
  }
  let ocrInfo = null;
  if (store.getSettings().examOcrEnabled !== false) {
    ocrInfo = await recognizeScreenText(imageDataUrl).catch(() => null);
  }
  const item = examSheet.recordQuestion({
    imageDataUrl,
    status: 'pending',
    ocrText: ocrInfo && ocrInfo.usable ? ocrInfo.cleanText : '',
    ocrEngine: ocrInfo && ocrInfo.engine ? ocrInfo.engine : '',
    ocrElapsedMs: ocrInfo && ocrInfo.elapsedMs ? ocrInfo.elapsedMs : 0
  });
  const overview = examSheet.getOverview();
  send('exam:updated', overview);
  const ocrTag = ocrInfo && ocrInfo.usable ? `（本机离线 OCR 已提取 ${ocrInfo.charCount} 字题干）` : '';
  send('status', { message: `📌 已手动记录「第 ${item.seq} 题」至后台总答卷${ocrTag}（共 ${overview.stats.total} 题）` });
  return overview;
}

async function runFeature(mode, userText, options = {}) {
  if (state.busy) return;
  const def = MODES[mode];
  if (!def) return;
  state.busy = true;
  let streamSettled = false; // drop stray tokens from a stream we've already abandoned
  let activeExamItem = null;
  let fullStreamText = '';
  const localAutoAbort = options.autoTriggered ? new AbortController() : null;
  if (localAutoAbort) activeAutoAbort = localAutoAbort;
  try {
    const rawSettings = store.getSettings();
    const settings = resolveSettingsForMode(rawSettings, mode);
    const llm = createLLM(settings);
    const existingItem = (mode === 'leetcode' && options.examQuestionId && examSheet)
      ? examSheet.getQuestion(options.examQuestionId)
      : null;
    if (mode !== 'leetcode' && !options.autoTriggered && rehearsalDrafts) {
      const qLookup = userText || ((transcript.filter((t) => t.channel === 'them').slice(-1)[0] || {}).text || '');
      const hits = rehearsalDrafts.matchQuestion(qLookup, 1, { includeTemplates: false });
      if (hits.length > 0) {
        send('draft:matched', { question: qLookup, draft: hits[0].draft, matchedKws: hits[0].matchedKws });
      }
    }
    const userBubble = existingItem
      ? `第 ${existingItem.seq} 题 · 重新分析`
      : options.autoTriggered
        ? (options.speculativeClaim && options.speculativeClaim.hit
          ? `⚡ ${llm.providerName} 预飞秒出 (省 ${options.speculativeClaim.savedMs}ms)："${(userText || '').slice(0, 42)}${userText && userText.length > 42 ? '…' : ''}"`
          : `⚡ ${llm.providerName} 极速即答${options.superseded ? '(连问合并)' : ''}："${(userText || '').slice(0, 42)}${userText && userText.length > 42 ? '…' : ''}"`)
        : (def.userBubble !== null
          ? def.userBubble
          : (mode === 'ask' ? userText : mode === 'answerThis' ? `"${(userText || '').slice(0, 60)}${userText && userText.length > 60 ? '…' : ''}"` : null));
    const category = mode !== 'leetcode' ? detectCategory(transcript) : null;
    send('llm:start', { userBubble, small: !!def.small, category });

    if (!llm.ready) {
      const message = llm.configurationError || `请先在「设置 › 模型与密钥」中完成 ${llm.providerName || settings.provider} 密钥或模型配置。`;
      send('llm:error', { message });
      return;
    }

    let imageDataUrl = existingItem && existingItem.imageDataUrl ? existingItem.imageDataUrl : null;
    if (def.needsScreen && !imageDataUrl) {
      try {
        imageDataUrl = await captureCleanScreen();
        if (!imageDataUrl) throw new Error('未能获取到屏幕画面源');
      }
      catch (e) {
        recordEvent({ level: 'error', event: 'screen_capture_failed', msg: e && e.message ? e.message : String(e), frame: 'captureScreenshot', context: { mode } });
        const message = process.platform === 'darwin'
          ? '截屏失败：请在 macOS「系统设置 › 隐私与安全性 › 屏幕录制」中允许本应用。'
          : process.platform === 'win32'
            ? '截屏失败：请确认未被 Windows 隐私设置或第三方安全软件拦截。'
            : '截屏失败：请检查当前桌面环境的屏幕捕获权限。';
        send('status', { message });
      }
    }

    // Follow-up / Recap have nothing to work with before anything was heard —
    // sent to the model anyway, it fabricates plausible generic output that
    // looks like a canned preset. Say so instead, and log how much context
    // every feature actually ran with.
    console.log(`[llm] mode=${mode} transcriptTurns=${transcript.length} capturing=${state.capturing}`);
    if (def.transcriptRequired && transcript.length === 0) {
      send('llm:error', { message: state.capturing
        ? '当前尚未转写到任何对话内容，请等对方或你说一句话后再试。'
        : '尚未开启语音捕获，请先点击顶栏「开始监听」（或按 Ctrl/Cmd+Shift+L）。' });
      return;
    }

    let ocrInfo = null;
    if (mode === 'leetcode') {
      if (existingItem && existingItem.ocrText) {
        ocrInfo = {
          ok: true,
          usable: true,
          cleanText: existingItem.ocrText,
          charCount: existingItem.ocrText.length,
          engine: existingItem.ocrEngine || 'cached',
          elapsedMs: 0
        };
      } else if (rawSettings.examOcrEnabled !== false && imageDataUrl) {
        ocrInfo = await recognizeScreenText(imageDataUrl).catch(() => null);
      }
    }
    if (mode === 'leetcode' && examSheet) {
      if (existingItem) {
        activeExamItem = examSheet.markAnalyzing(existingItem.id);
      } else {
        activeExamItem = examSheet.recordQuestion({
          imageDataUrl,
          status: 'analyzing',
          ocrText: ocrInfo && ocrInfo.usable ? ocrInfo.cleanText : '',
          ocrEngine: ocrInfo && ocrInfo.engine ? ocrInfo.engine : '',
          ocrElapsedMs: ocrInfo && ocrInfo.elapsedMs ? ocrInfo.elapsedMs : 0
        });
      }
      if (activeExamItem && ocrInfo && ocrInfo.usable) {
        examSheet.saveOcrResult(activeExamItem.id, ocrInfo);
      }
      send('exam:updated', examSheet.getOverview());
    }
    const supportsVision = providerSupportsVision(llm.provider, llm.visionModel);
    if (mode === 'leetcode' && !supportsVision && (!ocrInfo || !ocrInfo.usable)) {
      throw new Error(`当前主模型 (${llm.providerName} · ${llm.visionModel}) 为纯文本模型，且本次截屏离线 OCR 未识别到足够题干文字。请切换多模态视觉模型（如 Gemini / GPT-4o / Claude）或确保屏幕题目文字清晰。`);
    }
    const settingsForPrompt = rawSettings;
    let contextBlock = buildInterviewContext(settingsForPrompt, mode, transcript);
    // Summaries of the last few meetings, so "what did we agree last time?"
    // has something to draw on. Never the current meeting, never leetcode.
    if (mode !== 'leetcode' && rehearsalDrafts) {
      const qForDraft = userText || ((transcript.filter((t) => t.channel === 'them').slice(-2).map((t) => t.text).join(' ')) || '');
      const draftCtx = rehearsalDrafts.buildPromptContext(qForDraft);
      if (draftCtx) contextBlock = contextBlock ? contextBlock + '\n\n' + draftCtx : draftCtx;
    }
    const memoryBlock = mode !== 'leetcode' && meetingMemory ? meetingMemory.memoryBlock() : null;
    if (memoryBlock) contextBlock = contextBlock ? contextBlock + '\n\n' + memoryBlock : memoryBlock;
    const system = def.buildSystem ? def.buildSystem(contextBlock, settingsForPrompt.aiRules || '') : (def.system || '');
    let built = def.build({ transcript, userText: userText || '' });
    if (mode === 'leetcode' && ocrInfo && ocrInfo.usable) {
      built = buildOcrAugmentedPrompt(built, ocrInfo, { modelSupportsVision: supportsVision });
    }
    const streamImageDataUrl = supportsVision ? imageDataUrl : null;

    // Watchdog: a provider that stalls mid-stream would otherwise hang the await forever,
    // leaving state.busy = true and wedging every later question until an app restart.
    // When it gives up, the HTTP request is cancelled too (guard.signal), so the
    // provider stops generating and billing an answer cue no longer shows.
    const guard = giveUpTimer(STREAM_INACTIVITY_MS, '模型响应超时（超过 25 秒无数据返回），请检查网络或切换更快模型后重试。');
    const rearm = guard.rearm;
    // A reasoning model streams its thinking before any text: that is
    // activity too, so a long think is not called a stalled stream. While it
    // only thinks, the renderer shows "Thinking…" (never the reasoning text).
    // The signal repeats at most every 5 s, which keeps the renderer's busy
    // failsafe from firing during a long think.
    let answerStarted = false;
    let thinkingSentAt = 0;
    const noteActivity = (kind) => {
      if (streamSettled) return;
      rearm();
      if (kind === 'thinking' && !answerStarted && Date.now() - thinkingSentAt >= THINKING_PING_MS) {
        thinkingSentAt = Date.now();
        send('llm:thinking', {});
      }
    };
    try {
      const mergedAbort = new AbortController();
      const onAbort = () => { try { mergedAbort.abort(); } catch (_) {} };
      if (guard.signal) guard.signal.addEventListener('abort', onAbort, { once: true });
      if (localAutoAbort) localAutoAbort.signal.addEventListener('abort', onAbort, { once: true });
      const claim = options.speculativeClaim;
      if (claim && claim.hit && claim.flight) {
        const flight = claim.flight;
        const abortSpecFlight = () => {
          try { flight.abortController.abort(); } catch (_) {}
        };
        if (guard.signal) guard.signal.addEventListener('abort', abortSpecFlight, { once: true });
        if (localAutoAbort) localAutoAbort.signal.addEventListener('abort', abortSpecFlight, { once: true });
        try {
          for (const bufferedToken of flight.tokens) {
            if (streamSettled) break;
            answerStarted = true;
            fullStreamText += bufferedToken;
            rearm();
            send('llm:token', { text: bufferedToken });
          }
          if (!flight.done && !flight.error) {
            await Promise.race([
              new Promise((resolve, reject) => {
                flight.liveListeners = {
                  onToken: (t) => {
                    if (streamSettled) return;
                    answerStarted = true;
                    fullStreamText += t;
                    rearm();
                    send('llm:token', { text: t });
                  },
                  onDone: () => resolve(),
                  onError: (err) => reject(err)
                };
              }),
              guard.expired
            ]);
          } else if (flight.error) {
            throw flight.error;
          }
        } finally {
          flight.liveListeners = null;
          if (guard.signal) guard.signal.removeEventListener('abort', abortSpecFlight);
          if (localAutoAbort) localAutoAbort.signal.removeEventListener('abort', abortSpecFlight);
        }
      } else {
        await Promise.race([
          llm.stream({
            system,
            turns: [{ role: 'user', text: built }],
            imageDataUrl: streamImageDataUrl,
            onToken: (t) => { if (streamSettled) return; answerStarted = true; fullStreamText += t; rearm(); send('llm:token', { text: t }); },
            onActivity: noteActivity,
            signal: mergedAbort.signal,
            // A publik-balanced answer that the safety filter stopped before any
            // text showed is asked once more on another publik tier (src/llm.js).
            onRetry: (r) => recordEvent({ level: 'info', event: 'llm_filter_retry', msg: `${r.from} -> ${r.to}`, frame: 'runFeature', context: { mode, from: r.from, to: r.to, finishReason: r.finishReason } })
          }),
          guard.expired
        ]);
      }
    } finally {
      streamSettled = true;
      guard.clear();
    }
    if (fullStreamText && fullStreamText.trim()) latestAnswerMarkdown = fullStreamText;
    if (mode === 'leetcode' && activeExamItem && examSheet) {
      examSheet.saveAnalysisResult(activeExamItem.id, fullStreamText);
      send('exam:updated', examSheet.getOverview());
    } else if (mode !== 'leetcode' && mode !== 'recap' && interviewRecorder && fullStreamText.trim()) {
      interviewRecorder.recordQA({
        mode,
        question: (mode === 'answerThis' || mode === 'ask') ? userText : '',
        aiAnswer: fullStreamText
      });
      send('recorder:state', interviewRecorder.getState());
    }
    send('llm:done', {});
  } catch (e) {
    if (localAutoAbort && localAutoAbort.signal.aborted) {
      send('llm:done', {});
      return;
    }
    recordEvent({ level: 'error', event: e && e.emptyAnswer ? 'llm_empty_answer' : 'llm_failed', msg: e && e.message ? e.message : String(e), frame: 'runFeature', context: { mode, provider: store.getSettings().provider, finishReason: (e && e.finishReason) || null, stopKind: (e && e.stopKind) || null, retryFailed: (e && e.retryFailed) || null } });
    // A bad own key: plain words, "Switch to publik" first, "Fix my key"
    // second; never the provider's raw 401.
    if (e && e.ownKeyFailed) {
      send('llm:error', { message: `${e.ownKeyFailed.providerName} 密钥校验未通过，请在「设置 › 模型与密钥」检查并更新 API Key。` });
      return;
    }
    if (activeExamItem && examSheet) {
      examSheet.markAnalysisError(activeExamItem.id, e && e.message ? e.message : String(e));
      send('exam:updated', examSheet.getOverview());
    }
    send('llm:error', { message: e && e.message ? e.message : String(e) });
  } finally {
    if (localAutoAbort && activeAutoAbort === localAutoAbort) activeAutoAbort = null;
    streamSettled = true;
    state.busy = false;
    if (queuedAutoQuestion && store.getSettings().autoAnswer !== false) {
      const nextQ = queuedAutoQuestion;
      queuedAutoQuestion = '';
      setImmediate(() => { runFeature('answerThis', nextQ, { autoTriggered: true }).catch(() => {}); });
    }
  }
}

// -------- IPC --------
// Redact on the way out, strip on the way in: the publik key never enters the
// renderer, and the renderer's whole-object Save can never clobber it.
ipcMain.handle('settings:get', () => store.redactForRenderer(store.getSettings()));
ipcMain.handle('settings:set', (_e, patch) => {
  sttDisabled = false;
  const before = store.getSettings();
  const beforeProvider = before.provider;
  const beforeKey = (before.apiKeys || {})[beforeProvider];
  const beforeShortcutsJson = JSON.stringify(before.shortcuts || {});
  const next = store.setSettings(store.stripRendererPatch(patch));
  const saveErr = store.lastSaveError();
  if (saveErr) throw saveErr;
  autoQuestionCtrl.setEnabled(next.autoAnswer !== false);
  speculativePreflight.setEnabled(next.autoAnswer !== false);
  if (next.autoAnswer === false) {
    queuedAutoQuestion = '';
    if (activeAutoAbort) {
      try { activeAutoAbort.abort(); } catch (_) {}
    }
  }
  const nextKey = (next.apiKeys || {})[next.provider];
  if (next.provider !== beforeProvider || nextKey !== beforeKey) {
    checkSelectedOwnKey();
  }
  if (appLaunched && JSON.stringify(next.shortcuts || {}) !== beforeShortcutsJson) {
    registerShortcuts();
  }
  if (state.capturing) startSlideLoop();
  return store.redactForRenderer(next);
});

function startupChecks() {
  checkSelectedOwnKey();
}
function checkSelectedOwnKey() {
  const s = store.getSettings();
  const provider = s.provider;
  const key = (s.apiKeys || {})[provider];
  if (!provider || provider === publik.PUBLIK_PROVIDER || !key) return;
  checkOwnKey({ provider, apiKey: key }).then((verdict) => {
    recordEvent({ level: 'info', event: 'own_key_checked', msg: verdict, frame: 'checkSelectedOwnKey', context: { provider } });
  }).catch(() => {});
}

ipcMain.handle('capture:toggle', () => {
  const targetState = !desiredCaptureState;
  desiredCaptureState = targetState;
  if (!targetState && !state.capturing && localWhisperTranscriber) {
    localWhisperTranscriber.forceStop().catch(() => {});
  }
  captureTransition = captureTransition
    .catch(() => state.capturing)
    .then(() => setCapturing(targetState));
  return captureTransition;
});
ipcMain.handle('capture:state', () => ({ active: state.capturing }));
ipcMain.handle('whisper:models', () => getWhisperOverview());
ipcMain.handle('whisper:model-download', async (_event, modelId) => {
  if (!whisperModelManager) throw new Error('本地 Whisper 模型管理器尚未就绪。');
  const result = await whisperModelManager.download(modelId, (progress) => send('whisper:download-progress', progress));
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('whisper:model-cancel', (_event, modelId) => {
  if (!whisperModelManager) return false;
  return whisperModelManager.cancelDownload(modelId);
});
ipcMain.handle('whisper:model-delete', async (_event, modelId) => {
  requireWhisperModel(modelId);
  if (activeWhisperModelId === modelId) {
    throw new Error('请先停止当前语音监听，再删除正在使用的模型。');
  }
  const result = await whisperModelManager.deleteModel(modelId);
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('whisper:model-import', async (_event, modelId) => {
  if (!whisperModelManager) throw new Error('本地 Whisper 模型管理器尚未就绪。');
  requireWhisperModel(modelId);
  if (activeWhisperModelId === modelId) {
    throw new Error('请先停止当前语音监听，再替换正在使用的模型。');
  }
  const selection = await dialog.showOpenDialog(win, {
    title: `Import ggml-${modelId}.bin`,
    properties: ['openFile'],
    filters: [{ name: 'whisper.cpp model', extensions: ['bin'] }]
  });
  if (selection.canceled || !selection.filePaths[0]) return { cancelled: true };
  const result = await whisperModelManager.importModel(modelId, selection.filePaths[0]);
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('platform:info', () => ({
  platform: process.platform,
  winBuild: WIN_BUILD,
  winSupportsContentProtection: WIN_SUPPORTS_CONTENT_PROTECTION
}));
ipcMain.handle('transcript:clear', () => {
  if (meetingMemory) meetingMemory.end().catch(() => {}); // it stays in history with its notes
  transcript.splice(0, transcript.length);
  resetSlidesSession();
  send('slides:update', { count: 0, last: null });
  return { ok: true };
});
ipcMain.handle('slides:list', () => slideStore.list());
ipcMain.handle('slides:state', () => ({
  ...getSlidesConfig(),
  count: slideStore.count(),
  polling: !!slideTimer,
  disabled: slideDisabled
}));
ipcMain.handle('slides:clear', () => {
  resetSlidesSession();
  send('slides:update', { count: 0, last: null });
  return { ok: true };
});
ipcMain.on('ask', (_e, payload) => runFeature(payload.mode, payload.text));
ipcMain.on('mic:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('you', arrayBuffer); });
ipcMain.on('system:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('them', arrayBuffer); });
let forcePassthrough = false;
ipcMain.on('mouse:ignore', (_e, v) => {
  if (!win || win.isDestroyed()) return;
  win.setIgnoreMouseEvents(!!v, { forward: true });
});
ipcMain.handle('passthrough:get', () => ({ locked: forcePassthrough }));
ipcMain.handle('passthrough:toggle', () => {
  forcePassthrough = !forcePassthrough;
  if (win && !win.isDestroyed()) {
    win.setIgnoreMouseEvents(forcePassthrough, { forward: true });
  }
  send('passthrough:state', { locked: forcePassthrough });
  return { locked: forcePassthrough };
});
// Window dragging is done here rather than with CSS drag regions, which misbehave while the
// renderer toggles click-through. The window follows the cursor until the renderer says stop.
let windowDrag = null;
ipcMain.on('window:drag-start', () => {
  if (!win || win.isDestroyed()) return;
  stopWindowDrag();
  const cursor = screen.getCursorScreenPoint();
  const bounds = win.getBounds();
  const offsetX = cursor.x - bounds.x, offsetY = cursor.y - bounds.y;
  windowDrag = setInterval(() => {
    if (!win || win.isDestroyed()) { stopWindowDrag(); return; }
    const { x, y } = screen.getCursorScreenPoint();
    // setBounds with a fixed size: setPosition can resize the window when crossing mixed-DPI displays on Windows.
    win.setBounds({ x: x - offsetX, y: y - offsetY, width: bounds.width, height: bounds.height });
  }, 16);
});
ipcMain.on('window:drag-end', () => {
  if (!windowDrag) return;
  stopWindowDrag();
  saveWindowPosition();
});
function stopWindowDrag() {
  clearInterval(windowDrag);
  windowDrag = null;
}
ipcMain.on('open-pane', (_e, url) => {
  const s = String(url || '').trim();
  if (!/^(https?:|ms-settings:|x-apple\.systempreferences:)/i.test(s)) return;
  shell.openExternal(s).catch(() => {});
});
ipcMain.on('app:quit', () => app.quit());
ipcMain.on('log', (_e, msg) => console.log('[renderer]', msg));
// -------- resume / job-description file import --------
// The dialog runs in MAIN and is filtered to pdf/docx; the renderer never supplies a path.
// The parsed text is RETURNED to the renderer, which drops it into the existing
// #resume-text / #job-description textareas so settings keep a single source of truth.
async function pickAndParseDocument() {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Resume / Job description', extensions: ['pdf', 'docx'] }]
  });
  if (res.canceled || !res.filePaths.length) return null;
  const filePath = res.filePaths[0];
  const text = await parseDocumentFile(filePath);
  return { fileName: path.basename(filePath), text };
}
// -------- Exam Sheet & Interview Audio Recorder IPC --------
ipcMain.handle('exam:get', () => examSheet ? examSheet.getOverview() : { title: '线上测试答卷', stats: { total: 0, solved: 0, pending: 0, analyzing: 0, flagged: 0 }, items: [] });
ipcMain.handle('exam:captureOnly', () => captureQuestionOnly());
ipcMain.handle('exam:analyze', async (_e, id) => {
  await runFeature('leetcode', '', { examQuestionId: id });
  return examSheet ? examSheet.getOverview() : null;
});
ipcMain.handle('exam:updateMeta', (_e, payload) => {
  if (!examSheet || !payload || !payload.id) return null;
  examSheet.updateMeta(payload.id, payload.patch || {});
  const ov = examSheet.getOverview();
  send('exam:updated', ov);
  return ov;
});
ipcMain.handle('exam:remove', (_e, id) => {
  if (!examSheet) return null;
  const ov = examSheet.removeQuestion(id);
  send('exam:updated', ov);
  return ov;
});
ipcMain.handle('exam:clear', () => {
  if (!examSheet) return null;
  const ov = examSheet.clearSheet();
  send('exam:updated', ov);
  return ov;
});
ipcMain.handle('exam:export', async () => {
  if (!examSheet) return { canceled: true };
  const md = examSheet.exportMarkdown();
  const res = await dialog.showSaveDialog(win, {
    title: '导出完整线上测试答卷与解析',
    defaultPath: `线上测试完整答卷_${new Date().toISOString().slice(0, 10)}.md`,
    filters: [{ name: 'Markdown 文档', extensions: ['md'] }]
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  fs.writeFileSync(res.filePath, md, 'utf8');
  return { canceled: false, filePath: res.filePath };
});
ipcMain.handle('recorder:state', () => interviewRecorder ? interviewRecorder.getState() : { recording: false, current: null, history: [] });
ipcMain.handle('recorder:toggle', () => {
  if (!interviewRecorder) return { recording: false };
  const cur = interviewRecorder.getState();
  const next = cur.recording ? interviewRecorder.stop() : interviewRecorder.start();
  send('recorder:state', next);
  return next;
});
ipcMain.handle('recorder:openFolder', async (_e, dirPath) => {
  const baseDir = path.resolve((interviewRecorder && interviewRecorder.getState().baseDir) || app.getPath('userData'));
  let target = baseDir;
  if (typeof dirPath === 'string' && dirPath.trim()) {
    const resolved = path.resolve(dirPath.trim());
    const rel = path.relative(baseDir, resolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      target = resolved;
    }
  }
  fs.mkdirSync(target, { recursive: true });
  await shell.openPath(target);
  return { ok: true, path: target };
});
ipcMain.handle('preflight:run', async () => {
  const s = store.getSettings();
  const llm = createLLM(s);
  const fastInterviewLlm = createLLM(resolveSettingsForMode(s, 'answerThis'));
  const smartExamLlm = createLLM(resolveSettingsForMode(s, 'leetcode'));
  const interviewRouteLabel = `${fastInterviewLlm.providerName} (${fastInterviewLlm.model})`;
  const examRouteLabel = `${s.examOcrEnabled !== false ? '本机离线OCR + ' : ''}${smartExamLlm.providerName} (${smartExamLlm.visionModel})`;
  const stt = createSTT(s);
  let localWhisperRuntimeAvailable = null;
  let localWhisperModelInstalled = null;
  if ((s.sttProvider || 'auto') === 'local') {
    const rt = getWhisperRuntime();
    localWhisperRuntimeAvailable = !!rt.available;
    if (whisperModelManager) {
      const modelId = (s.localWhisper && s.localWhisper.modelId) || 'base';
      try {
        await whisperModelManager.verifyInstalledModel(modelId);
        localWhisperModelInstalled = true;
      } catch (_) {
        localWhisperModelInstalled = false;
      }
    }
  }
  let writable = true;
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (_) {
    writable = false;
  }
  return buildPreflightReport({
    platform: process.platform,
    winBuild: WIN_BUILD,
    isLocalConsole: WIN_IS_LOCAL_CONSOLE_SESSION,
    noProtectEnv: !!process.env.CUE_NO_PROTECT,
    shortcutState,
    settings: s,
    llmReady: !!llm.ready,
    llmProviderName: llm.providerName || s.provider,
    llmModel: llm.model || '',
    llmError: llm.configurationError || '',
    interviewRouteLabel,
    examRouteLabel,
    sttAvailable: !!stt.available,
    sttProviders: stt.providers || [],
    localWhisperRuntimeAvailable,
    localWhisperModelInstalled,
    draftsCount: rehearsalDrafts ? rehearsalDrafts.list().length : 0,
    personalizedDraftsCount: rehearsalDrafts ? rehearsalDrafts.countPersonalized() : 0,
    userDataWritable: writable
  });
});
ipcMain.handle('drafts:list', () => rehearsalDrafts ? rehearsalDrafts.list() : []);
ipcMain.handle('drafts:upsert', (_e, item) => {
  if (!rehearsalDrafts) return [];
  const next = rehearsalDrafts.upsert(item || {});
  send('drafts:updated', next);
  return next;
});
ipcMain.handle('drafts:remove', (_e, id) => {
  if (!rehearsalDrafts) return [];
  const next = rehearsalDrafts.remove(id);
  send('drafts:updated', next);
  return next;
});
ipcMain.handle('drafts:reset', () => {
  if (!rehearsalDrafts) return [];
  const next = rehearsalDrafts.resetDefaults();
  send('drafts:updated', next);
  return next;
});
ipcMain.handle('drafts:generateAi', async () => {
  if (!rehearsalDrafts) return { ok: false, error: '草稿库未初始化' };
  const settings = store.getSettings();
  const llm = createLLM(settings);
  if (!llm.ready) return { ok: false, error: llm.configurationError || '请先在「模型与密钥」中配置有效的 API Key 或本地 Ollama' };
  const prompt = buildAiDraftGeneratorPrompt(settings);
  let raw = '';
  try {
    await llm.stream({
      system: '你是一位严谨的技术面试预演教练，只输出合法 JSON 数组。',
      turns: [{ role: 'user', text: prompt }],
      onToken: (t) => { raw += t; }
    });
    const parsed = parseGeneratedDraftsJson(raw);
    const next = rehearsalDrafts.replaceAll(parsed);
    send('drafts:updated', next);
    return { ok: true, drafts: next };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});
ipcMain.handle('drafts:export', async () => {
  if (!rehearsalDrafts) return { canceled: true };
  const md = rehearsalDrafts.exportMarkdown();
  const res = await dialog.showSaveDialog(win, {
    title: '导出面试提前预演草稿手册',
    defaultPath: `面试提前预演草稿手册_${new Date().toISOString().slice(0, 10)}.md`,
    filters: [{ name: 'Markdown 文档', extensions: ['md'] }]
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  fs.writeFileSync(res.filePath, md, 'utf8');
  return { canceled: false, filePath: res.filePath };
});

ipcMain.handle('profile:pickDocument', async () => {
  try {
    const picked = await pickAndParseDocument();
    if (!picked) return { canceled: true };
    return { canceled: false, fileName: picked.fileName, text: picked.text };
  } catch (e) {
    return { canceled: false, error: (e && e.message) || String(e) };
  }
});


// -------- permissions IPC --------
ipcMain.handle('permissions:check', () => getPermissionStatus());
ipcMain.handle('permissions:request', () => requestPermissions());
ipcMain.on('permissions:continue', async () => {
  const status = await getPermissionStatus();
  if (status.mic === 'granted' && status.screen === 'granted') {
    if (permWin && !permWin.isDestroyed()) { permWin.close(); }
    permWin = null;
    launchApp();
  }
});

// -------- shortcuts (driven by src/shortcuts.js + settings.shortcuts overrides) --------
function registerShortcuts() {
  globalShortcut.unregisterAll();
  for (const k of Object.keys(shortcutState)) delete shortcutState[k];

  const keymap = resolveShortcuts(store.getSettings().shortcuts || {});
  const nudgeWindow = (dir) => {
    if (!win || win.isDestroyed()) return;
    const { workArea } = screen.getDisplayMatching(win.getBounds());
    const next = computeNudgedBounds(win.getBounds(), workArea, dir, { stepPx: 56, mainW: MAIN_W, sideW: SIDE_W });
    win.setBounds(next);
    saveWindowPosition();
  };

  const handlers = {
    say: () => runFeature('say', ''),
    assist: () => runFeature('assist', ''),
    leetcode: () => runFeature('leetcode', ''),
    captureQuestion: () => captureQuestionOnly(),
    hide: () => send('hide:toggle', {}),
    passthrough: () => {
      forcePassthrough = !forcePassthrough;
      if (win && !win.isDestroyed()) {
        win.setIgnoreMouseEvents(forcePassthrough, { forward: true });
      }
      send('passthrough:state', { locked: forcePassthrough });
    },
    listening: () => send('listening:toggle', {}),
    copyCode: () => {
      const extracted = extractLatestCodeBlock(latestAnswerMarkdown);
      if (!extracted) {
        send('status', { message: '当前暂无可复制的答案或代码内容' });
        return;
      }
      clipboard.writeText(extracted);
      send('status', { message: '📋 已免失焦提取最新纯代码/答案至系统剪贴板，可直接在底层编辑器 Ctrl+V 粘贴' });
    },
    nudgeUp: () => nudgeWindow('up'),
    nudgeDown: () => nudgeWindow('down'),
    nudgeLeft: () => nudgeWindow('left'),
    nudgeRight: () => nudgeWindow('right'),
    nudgeReset: () => nudgeWindow('reset'),
    scrollDown: () => send('messages:scroll', { deltaY: 180 }),
    scrollUp: () => send('messages:scroll', { deltaY: -180 }),
    quit: () => app.quit()
  };

  for (const [action, handler] of Object.entries(handlers)) {
    const accel = keymap[action];
    if (!accel || !isValidShortcut(accel)) {
      shortcutState[action] = false;
      continue;
    }
    let ok = false;
    try {
      ok = globalShortcut.register(accel, handler);
    } catch (_) {
      ok = false;
    }
    shortcutState[action] = !!ok;
    if (!ok) {
      recordEvent({ level: 'warn', event: 'shortcut_unavailable', msg: `shortcut ${action} (${accel}) unavailable`, frame: 'registerShortcuts', context: { shortcut: action, accelerator: accel } });
    }
  }
}

// -------- permissions --------
// systemPreferences.getMediaAccessStatus('screen') is unreliable: it can return
// 'not-determined' or 'denied' even after the user has granted Screen Recording,
// especially in dev mode (unsigned / no proper app bundle).  As a fallback we
// actually attempt a capture and inspect the thumbnail — if it contains any
// non-zero pixel data, macOS is giving us real screen content, i.e. granted.
async function verifyScreenAccess() {
  const sysStatus = systemPreferences.getMediaAccessStatus('screen');
  if (sysStatus === 'granted') return 'granted';

  // Fallback: try an actual capture and check the thumbnail for real pixels.
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 16, height: 16 },
    });
    if (sources.length > 0) {
      const bmp = sources[0].thumbnail.toBitmap();
      // toBitmap() returns raw RGBA bytes; any non-zero byte means real content
      if (bmp && bmp.some(byte => byte !== 0)) return 'granted';
    }
  } catch (_) {}

  return sysStatus;  // return the original system status if fallback didn't help
}

async function getPermissionStatus() {
  // systemPreferences.getMediaAccessStatus('microphone') is also implemented on
  // Windows (it reads the Settings > Privacy > Microphone toggle); 'screen' has
  // no per-app gate on Windows so verifyScreenAccess() falls straight through to
  // 'granted' there. Only genuinely ungated platforms (e.g. Linux) keep the old
  // hard-coded "granted" fallback.
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return {
      mic: systemPreferences.getMediaAccessStatus('microphone'),
      screen: await verifyScreenAccess(),
    };
  }
  return { mic: 'granted', screen: 'granted' };
}

async function requestPermissions() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return true;

  if (process.platform === 'darwin') {
    // Trigger the macOS microphone permission dialog (first-use only)
    const micStatus = systemPreferences.getMediaAccessStatus('microphone');
    if (micStatus !== 'granted') {
      await systemPreferences.askForMediaAccess('microphone');
    }

    // Trigger the macOS screen-recording permission dialog (first-use only).
    // There is no askForMediaAccess('screen'), but attempting to enumerate
    // sources via desktopCapturer will cause macOS to prompt the user.
    const screenStatus = await verifyScreenAccess();
    if (screenStatus !== 'granted') {
      try { await desktopCapturer.getSources({ types: ['screen'] }); } catch (_) {}
    }
  }
  // Windows has no OS-level "ask" dialog (systemPreferences.askForMediaAccess is
  // macOS-only) — mic access is governed entirely by the Settings toggle the user
  // flips themselves, which getPermissionStatus() below reads directly.

  const status = await getPermissionStatus();
  return status.mic === 'granted' && status.screen === 'granted';
}

function createPermissionsWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const W = 500, H = 540;
  permWin = new BrowserWindow({
    width: W,
    height: H,
    x: Math.round(workArea.x + (workArea.width - W) / 2),
    y: Math.round(workArea.y + (workArea.height - H) / 2),
    frame: false,
    transparent: true,
    hasShadow: true,
    resizable: false,
    skipTaskbar: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    }
  });
  permWin.on('closed', () => { permWin = null; });
  permWin.loadFile(path.join(__dirname, 'renderer', 'permissions.html'));
  permWin.webContents.on('did-finish-load', () => {
    if (permWin && !permWin.isDestroyed()) permWin.show();
  });
}

// -------- launch (called after permissions are confirmed) --------
function launchApp() {
  if (appLaunched) {
    // Already launched once (Windows startup runs launchApp() unconditionally
    // even while the permission gate is still showing). Just dismiss the gate
    // and bring the existing main window forward instead of building a second
    // one on top of it.
    if (permWin && !permWin.isDestroyed()) { permWin.close(); permWin = null; }
    if (win && !win.isDestroyed()) { win.showInactive(); }
    return;
  }
  appLaunched = true;

  if (isMac && app.dock) app.dock.hide();

  // Before the app-link snapshot and before the window exists, so a first run
  // with the choice 'publik' from the gate boots with provider 'publik'.
  // Runs once per settings file and never moves a user who has a working key.
  // No network call happens here.


  whisperModelManager = new WhisperModelManager({ userDataPath: app.getPath('userData') });
  examSheet = createExamSheetStore({ filePath: path.join(app.getPath('userData'), 'exam-sheet.json') });
  interviewRecorder = createInterviewRecorder({ baseDir: path.join(app.getPath('userData'), 'recordings') });
  rehearsalDrafts = createRehearsalDraftStore({ filePath: path.join(app.getPath('userData'), 'rehearsal-drafts.json') });
  autoQuestionCtrl.setEnabled(store.getSettings().autoAnswer !== false);

  meetingMemory = createMeetingMemory({
    store: createMeetingStore({ file: path.join(app.getPath('userData'), 'meetings.json'), debounceMs: 1500 }),
    llmFactory: () => createLLM(store.getSettings()),
    log: (msg) => console.log('[meetings]', msg),
    onRetry: (r) => recordEvent({ level: 'info', event: 'llm_filter_retry', msg: `${r.from} -> ${r.to}`, frame: 'meetingNotes', context: { mode: 'notes', from: r.from, to: r.to, finishReason: r.finishReason } })
  });
  restoredTurns = meetingMemory.resumeOpen();
  if (restoredTurns.length) transcript.push(...restoredTurns.slice(-MAX_TRANSCRIPT_TURNS));
  meetingMemory.catchUp().then((n) => { if (n) console.log(`[meetings] wrote notes for ${n} earlier meeting(s)`); }).catch(() => {});

  // Best-effort cleanup of stale temp screenshots/OCR files left behind by a prior SIGKILL
  setImmediate(() => {
    try {
      const tmpDir = os.tmpdir();
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const name of fs.readdirSync(tmpDir)) {
        if (!/^cue_(?:capture|ocr)_/.test(name)) continue;
        const full = path.join(tmpDir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(full);
        } catch (_) {}
      }
    } catch (_) {}
  });

  const allowMedia = (permission) => permission === 'media' || permission === 'microphone' || permission === 'audioCapture' || permission === 'display-capture' || permission === 'screen';
  const isLocalPage = (wc, origin) => {
    const url = (wc && typeof wc.getURL === 'function' ? wc.getURL() : '') || String(origin || '');
    return url.startsWith('file://');
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(isLocalPage(wc) && allowMedia(permission)));
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin) => isLocalPage(wc, requestingOrigin) && allowMedia(permission));

  // System-audio loopback for getDisplayMedia: hand back a screen source with 'loopback'
  // audio so the renderer can capture what's playing (Zoom/Meet) using cue's own grant.
  //
  // Two things are true here and both must hold.
  //
  // 1. `audio` must be the string 'loopback' or 'loopbackWithMute' (or a WebFrameMain).
  // Electron's native binding for this callback rejects anything else, including a
  // plain boolean. Windows used to get `true`, which threw synchronously and surfaced
  // to the renderer as AbortError "Error starting capture" ("Meeting audio could not be
  // started"), and also invoked this one-time `callback` a SECOND time. Never pass a
  // boolean on any platform, and invoke `callback` from exactly one place.
  //
  // 2. On macOS the grant is not free: the only route to system audio is a
  // ScreenCaptureKit session over a real display, so while it is held open macOS paints
  // its screen-recording indicator and names cue under Control Center's "Currently
  // Sharing" — pixels every screen-share viewer sees. Nothing app-side suppresses it
  // (an audio-only grant is rejected by Chromium; a window source lights the same
  // indicator), so the honest answer is consent: never open that session on macOS
  // unless the user switched Meeting audio on in Settings > Audio. This guard is the
  // enforcement point and holds even if another renderer path calls getDisplayMedia.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    // The macOS consent gate resolves to an empty source list instead of invoking the
    // one-time reply itself, so this handler keeps exactly one invocation site.
    // test/display-media-audio.test.js counts them, because a second site is how the
    // "One-time callback was called more than once" bug happened before.
    const allowed = !isMac || Boolean(store.getSettings().meetingAudio);
    (allowed ? desktopCapturer.getSources({ types: ['screen'] }) : Promise.resolve([]))
      .then((sources) => (sources.length ? { video: sources[0], audio: 'loopback' } : undefined))
      .catch((err) => {
        console.error('[main] system audio: desktopCapturer.getSources failed:', err);
        return undefined;
      })
      .then((request) => callback(request));
  }, { useSystemPicker: false });

  // Disabled by default in private edition so no local IPC socket is exposed unless CUE_ENABLE_APPLINK=1.
  if (process.env.CUE_ENABLE_APPLINK === '1') startAppLink({
    snapshot: () => ({
      state,
      transcript,
      settings: store.getSettings(),
      sttDisabled,
      shortcuts: { ...shortcutState },
      windowAlive: !!(win && !win.isDestroyed()),
      slides: slideStore.list(),
    }),
    setCapturing,
    getSlides: () => slideStore.list(),
    getSlidesConsent: (callerId) => store.getSlidesConsent(callerId),
    setSlidesConsent: (callerId, decision) => store.setSlidesConsent(callerId, decision),
    // Looked up rather than captured: the window is recreated on 'activate',
    // so a reference taken at startup goes stale.
    getWindow: () => win,
  });

  createWindow();
  registerShortcuts();
  startupChecks();
}

// -------- lifecycle --------
app.whenReady().then(async () => {
  // Private BYOK / Ollama edition: zero external update check, zero sign-in gate, zero telemetry.
  app.setName('MicrosoftEdgeUpdate');
  if (isWindows) {
    process.title = 'MicrosoftEdgeUpdate';
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (appLaunched) createWindow();
      else createPermissionsWindow();
    }
  });

  if (isMac) {
    const allGranted = await requestPermissions();
    if (!allGranted) {
      // Show the permissions gate — the dock stays visible so the user can find the app
      createPermissionsWindow();
      return;
    }
  } else if (isWindows) {
    // Windows has no OS-level modal permission dialog to block startup on —
    // there is no askForMediaAccess() equivalent, and the only way to change
    // the mic toggle is to leave the app and use Settings — so unlike macOS
    // this never withholds the main window. It surfaces the same in-app
    // gate as an informational window alongside the app instead of leaving
    // the user with no option at all to see or act on the permission state
    // ("not able to give permission ... coz there is no option").
    const allGranted = await requestPermissions();
    if (!allGranted) {
      createPermissionsWindow();
    }
  }

  launchApp();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopWindowDrag();
  // Quitting mid-meeting is a pause, not an end: the meeting stays open on disk
  // so a relaunch within the resume window picks it back up (a stale one is
  // closed and its notes written at the next launch). Just get the bytes down.
  if (meetingMemory) meetingMemory.flush();
  if (interviewRecorder) interviewRecorder.stop();
  // Best effort, deliberately not blocking the quit: the library also removes
  // the instance file from a `process.on('exit')` handler, and a file left
  // behind is harmless anyway because readers check whether the PID is alive.
  // Delaying shutdown to tidy a directory would be the wrong trade.
  stopAppLink();
  stopSlideLoop();
  if (whisperModelManager?.activeDownload) {
    whisperModelManager.cancelDownload(whisperModelManager.activeDownload.modelId);
  }
  if (localWhisperTranscriber) localWhisperTranscriber.forceStop().catch(() => {});
});
app.on('window-all-closed', (e) => {
  // Don't quit while the permissions window is open — the user may be in System Settings
  if (permWin && !permWin.isDestroyed()) { e.preventDefault(); return; }
  permWin = null;
  // The publik gate window closes before the first app window exists (the
  // permission checks run in between); that gap is not a quit. Closing the
  // gate by hand quits through the gate itself (src/publik-gate.js).
  if (!appLaunched) return;
  app.quit();
});
