// screen-ocr.js — 跨平台零体积系统原生离线 OCR + 版面坐标去噪 + 智能图文双轨做题路由模块
// 支持：
// 1. macOS 原生 Apple Vision 框架 (VNRecognizeTextRequest, zh-Hans + en-US 高精度识别 + 坐标框排序，约 90~140ms)
// 2. Windows 10/11 原生 WinRT Windows.Media.Ocr.OcrEngine (离线多语言行识别，约 110~160ms)
// 3. 自动剥离顶部菜单栏与浏览器标签噪音、识别题目是否包含几何/树图/架构图依赖，并构建高精度 OCR 校准提示词。

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 顶部浏览器标签栏/状态栏常见无意义噪音行过滤
const BROWSER_NOISE_RE = /^(?:https?:\/\/\S+|localhost:\S+|file:\/\/\S+|✕|×|\+\s*新建标签页|New Tab|Google Chrome|Microsoft Edge|Safari)[ \t]*$/i;

// 题干明确依赖视觉图形的提示词（命中时若模型支持视觉则保留原图+OCR双保险；纯文本题则可直接走极速文本通道）
const DIAGRAM_DEPENDENCY_RE = /(?:如图所示|如下图|见下图|右图|左图|图中所示|观察下图|二叉树如图|结构如图|流程图如下|拓扑图|示意图|figure\s+below|diagram\s+below|as\s+shown\s+in\s+the\s+(?:figure|diagram|image)|refer\s+to\s+the\s+graph)/i;

const CODE_SIGNATURE_RE = /(?:class\s+[A-Za-z_]\w*\s*[{(:]|struct\s+[A-Za-z_]\w*|def\s+[a-zA-Z_]\w*\s*\(|function\s+[a-zA-Z_]\w*\s*\(|func\s+[a-zA-Z_]\w*\s*\(|public\s+(?:static\s+)?[\w<>[\]]+\s+\w+\s*\(|#include\s*<|SELECT\s+.+\s+FROM\s+)/i;

// macOS Apple Vision 原生离线高精度中英混合 OCR（通过系统内置 osascript JXA 调用 ObjC Vision.framework，
// 零 Xcode/CLT 编译器依赖、开箱即用，按屏幕从上到下、同行从左到右还原版面与代码缩进）
const MAC_VISION_JXA_SCRIPT = `
ObjC.import('Foundation');
ObjC.import('Vision');
ObjC.import('AppKit');

function run(argv) {
  if (!argv || !argv.length) return '';
  var imgPath = argv[0];
  var nsImage = $.NSImage.alloc.initWithContentsOfFile(imgPath);
  if (!nsImage || nsImage.isNil()) return '';
  var tiff = nsImage.TIFFRepresentation;
  if (!tiff || tiff.isNil()) return '';
  var bitmap = $.NSBitmapImageRep.imageRepWithData(tiff);
  if (!bitmap || bitmap.isNil()) return '';
  var cgImage = bitmap.CGImage;
  if (!cgImage) return '';

  var request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
  request.usesLanguageCorrection = true;
  request.recognitionLanguages = $(['zh-Hans', 'en-US']);

  var handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(cgImage, $({}));
  var err = $();
  if (!handler.performRequestsError($([request]), err)) return '';
  var results = request.results;
  var count = results ? results.count : 0;
  var items = [];
  for (var i = 0; i < count; i++) {
    var obs = results.objectAtIndex(i);
    var cands = obs.topCandidates(1);
    if (cands && cands.count > 0) {
      var b = obs.boundingBox;
      var bx = b.origin.x, by = b.origin.y, bh = b.size.height;
      if (by > 0.972) continue;
      items.push({ x: bx, y: by, h: bh, text: ObjC.unwrap(cands.objectAtIndex(0).string) });
    }
  }
  items.sort(function(a, b) {
    var tol = Math.max(a.h, b.h) * 0.6;
    if (Math.abs(a.y - b.y) <= tol) return a.x - b.x;
    return b.y - a.y;
  });
  var lines = [];
  var lastY = -1;
  var lastH = 0.02;
  for (var j = 0; j < items.length; j++) {
    var item = items[j];
    if (lastY >= 0 && Math.abs(lastY - item.y) <= Math.max(lastH, item.h) * 0.6) {
      lines[lines.length - 1] += '   ' + item.text;
    } else {
      lines.push(item.text);
      lastY = item.y;
      lastH = item.h;
    }
  }
  return lines.join('\\n');
}
`.trim();

// Windows 10/11 原生 WinRT Windows.Media.Ocr.OcrEngine 离线识别脚本
const WIN_POWERSHELL_OCR_SCRIPT = `
param([string]$ImagePath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrResult,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime] | Out-Null

$stream = $null
$bitmap = $null
try {
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $zhLang = New-Object Windows.Globalization.Language('zh-Hans-CN')
  if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($zhLang)) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($zhLang)
  } else {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($null -eq $engine) { exit 2 }
  $ocrResult = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  foreach ($line in $ocrResult.Lines) {
    Write-Output ($line.Text)
  }
} finally {
  if ($null -ne $bitmap) { try { $bitmap.Dispose() } catch {} }
  if ($null -ne $stream) { try { $stream.Dispose() } catch {} }
}
`.trim();

/**
 * 对原始 OCR 文本做版面清洗、题型结构识别与图形依赖分析
 */
function analyzeOcrLayout(rawText) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\u0000/g, '').trimEnd())
    .filter((l) => l.trim().length > 0 && !BROWSER_NOISE_RE.test(l.trim()));

  // 合并连续重复噪点行
  const deduped = [];
  for (const line of lines) {
    if (deduped.length === 0 || deduped[deduped.length - 1] !== line) {
      deduped.push(line);
    }
  }
  const cleanText = deduped.join('\n').trim();
  const charCount = cleanText.replace(/\s+/g, '').length;
  const hasDiagramHint = DIAGRAM_DEPENDENCY_RE.test(cleanText) || (charCount > 0 && charCount < 28);
  const hasCodeSignature = CODE_SIGNATURE_RE.test(cleanText);
  const hasOptions = /(?:^|\n|\s)[A-F][.、:：)\s]\s*\S/.test(cleanText);

  return {
    cleanText,
    charCount,
    lineCount: deduped.length,
    hasDiagramHint,
    hasCodeSignature,
    hasOptions,
    usable: charCount >= 12
  };
}

/**
 * 构造注入到大模型用户提示词中的 OCR 精确校准文本块
 */
function buildOcrAugmentedPrompt(baseUserPrompt, ocrInfo, { modelSupportsVision = true } = {}) {
  if (!ocrInfo || !ocrInfo.usable || !ocrInfo.cleanText) {
    return baseUserPrompt;
  }
  const clippedOcr = ocrInfo.cleanText.slice(0, 6500);
  if (modelSupportsVision) {
    return (
      baseUserPrompt +
      '\n\n=== 本机离线高精度 OCR 提取的屏幕精确字符对照（请结合原图排版，严格以此处的数字、运算符、选项编号与代码函数签名为准，杜绝视觉看错相似字符） ===\n' +
      clippedOcr
    );
  }
  return (
    '请直接解答以下由本机高精度离线 OCR 从当前考试屏幕上提取的完整题目与编辑器代码上下文，严格把最终答案或完整可提交代码放在第一行：\n\n' +
    '=== 屏幕题目与编辑器 OCR 原文 ===\n' +
    clippedOcr
  );
}

function execFilePromise(cmd, args, timeoutMs = 4500, execFn = execFile) {
  return new Promise((resolve, reject) => {
    execFn(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(String(stdout || ''));
    });
  });
}

/**
 * 对截屏 DataURL 执行本机原生离线 OCR（失败时静默降级不阻塞视觉大模型答题）
 */
async function recognizeScreenText(imageDataUrl, {
  platform = process.platform,
  execFn = execFile,
  timeoutMs = 6000
} = {}) {
  const started = Date.now();
  const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(String(imageDataUrl || ''));
  if (!m) {
    return { ok: false, cleanText: '', charCount: 0, hasDiagramHint: true, usable: false, elapsedMs: 0, engine: 'none' };
  }

  const ext = m[1].includes('png') ? 'png' : 'jpg';
  const tmpImg = path.join(os.tmpdir(), `cue_ocr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`);
  let tmpPs1 = '';

  try {
    fs.writeFileSync(tmpImg, Buffer.from(m[2], 'base64'), { mode: 0o600 });
    let rawOut = '';
    let engine = 'unsupported';

    if (platform === 'darwin') {
      engine = 'macos-vision';
      rawOut = await execFilePromise('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_VISION_JXA_SCRIPT, tmpImg], timeoutMs, execFn);
    } else if (platform === 'win32') {
      engine = 'windows-winrt-ocr';
      tmpPs1 = tmpImg + '.ps1';
      fs.writeFileSync(tmpPs1, WIN_POWERSHELL_OCR_SCRIPT, { encoding: 'utf8', mode: 0o600 });
      rawOut = await execFilePromise(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1, '-ImagePath', tmpImg],
        timeoutMs,
        execFn
      );
    } else {
      return { ok: false, cleanText: '', charCount: 0, hasDiagramHint: true, usable: false, elapsedMs: Date.now() - started, engine };
    }

    const layout = analyzeOcrLayout(rawOut);
    return {
      ok: layout.usable,
      ...layout,
      elapsedMs: Date.now() - started,
      engine
    };
  } catch (err) {
    return {
      ok: false,
      cleanText: '',
      charCount: 0,
      hasDiagramHint: true,
      usable: false,
      elapsedMs: Date.now() - started,
      engine: platform === 'darwin' ? 'macos-vision' : 'windows-winrt-ocr',
      error: (err && err.message) || String(err)
    };
  } finally {
    fs.unlink(tmpImg, () => {});
    if (tmpPs1) fs.unlink(tmpPs1, () => {});
  }
}

module.exports = {
  analyzeOcrLayout,
  buildOcrAugmentedPrompt,
  recognizeScreenText
};
