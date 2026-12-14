# Cue 私有中文定制版（Windows + macOS 双端防捕获 AI 悬浮助手 · v7 场景双引擎架构版：面试极速模型 + 做题本机离线 OCR 强模型）

本工程基于开源项目 `Blueturboguy07/cue (v0.2.21)` 深度裁剪与架构重构，专为**实时语音面试极速秒答（三态语义截断 + 0ms 预演稿 + 晶圆级极速引擎分流）**与**线上测试抓题速答（系统原生离线 OCR 精确提词 + 旗舰强模型解题 + 后台总答卷）**两大实战场景打造，支持 **100% 自有 API Key（BYOK）与本地离线 Ollama**。

## 一、 核心架构与定制能力清单

1. **场景双引擎自动分流架构（`⚡ 面试极速模型` + `🎯 做题本机离线 OCR + 旗舰大模型`）**：
   - **实时面试通道（极致反应速度优先）**：当检测到面试官语音提问或按 `Ctrl/⌘ + Enter` 时，路由器自动将请求分流至已配置密钥中**首字延迟（TTFT）最低、吐字最快**的极速推理引擎（默认优选顺序：**Cerebras `qwen-3.8-27b` ~1850 tok/s** → **Groq LPU `qwen/qwen3.8-27b` / `openai/gpt-oss-20b` ~1000 tok/s** → 主服务商极速档，并自动强制关闭内部慢思考 `zeroThinking`），配合流式 `stt:interim` 边听边弹 **0ms 预演草稿**，将开口前等待压至极限。
   - **三态语义边界截断 + 连问抢占合并（`src/question-detector.js`）**：面试官念简历背景铺垫时自动进入蓄水池不抢答；句尾命中明确疑问完结词时 **120ms 极速截断**；句尾落在“如果/假设/比如/呃…”等悬空未完词时自动顺延至 **1350ms** 防半句误触；若刚触发回答 2.4 秒内面试官又追补半句（如“另外内存开销怎么控”），自动通过 `AbortController` 毫秒级中断旧流并合并完整连问重发。
   - **推测性预飞生成（Speculative Pre-Flight，`src/speculative-preflight.js`）**：借鉴 LiveKit Agents `preemptive_generation` 与 Deepgram Flux `EagerEndOfTurn` 思路。在 `stt:interim` 阶段检测到完整问句并出现 200ms 短暂停顿时，后台静默启动极速模型（Cerebras/Groq）预生成并缓冲 Token；当 `stt:final` 落盘且语义相似度命中（≥78%）时 **0ms 瞬间吐出已缓冲首段并无缝接管后续流**；若面试官继续补充导致语义偏离，立即 `AbortController` 丢弃废 Token 零污染重跑。
   - **本地离线 Whisper 尾部锚定增量解码（Tail-Anchored Decoding，`src/whisper-tail-decoder.js` + `src/utterance-segmenter.js`）**：借鉴 `RealtimeSTT --preview-input-mode tail` 与 `whisper_streaming LocalAgreement` 机制，专治本地离线 `whisper.cpp` 长句转写延迟随音频长度线性膨胀（`O(N)`）的痛点。说话超过 2.2 秒后，每 2.2 秒仅切片最新尾部窗口（附带 450ms 声学重叠 + 前文 `prompt` 条件提示）进行 **`O(1)` 恒定耗时解码**，并通过中英文重叠词/字无缝拼接实时输出 `stt:interim` 预览，使纯本地离线模式也能享受实时预演草稿与预飞加速。
   - **做题通道（本机原生离线 OCR + Smart 旗舰强模型，准确率优先）**：按 `Ctrl/⌘ + H` 抓题时，先调用零安装包膨胀的操作系统原生离线 OCR（macOS **Apple Vision `VNRecognizeTextRequest`** 坐标排序识别 / Windows 10&11 **WinRT `Windows.Media.Ocr`**，耗时约 90~150ms），精准提取题干数字、符号（杜绝视觉模型看混 `0/O`、`1/l`、`<=`）、选项与编辑器函数签名，再自动切换至主服务商 **Smart 深度旗舰模型**（如 `gemini-3.1-pro-preview`、`claude-sonnet-4-5`、`gpt-4o`、`deepseek-v4-pro`）。不仅大幅提升做题准确率，还让 **DeepSeek / Cerebras / Groq 等纯文本强推理模型也能直接抓屏做题**，并将 OCR 原题文字同步归档进「📋 总答卷」。
2. **彻底摘除第三方门禁、计费墙与后台联网**：
   - 移除启动时的 `Sign in with publik` 强制登录拦截窗、`app_opened`/`active_session` 遥测上报及 `publik-updater.cjs` 自动轮询更新器；默认关闭本地外部进程通信端口（`AppLink`），配置与数据 100% 落盘本机。
3. **全面修复中文/中英混合流式语音识别与截屏防自遮挡**：
   - 修复 Deepgram Nova-3 `language=multi` 不含中文导致普通话变乱码的隐患（非纯英模式下强制走原生兼容中英技术词混说的 `zh-CN`），本地离线 `whisper.cpp` 默认切换为多语言 `base`。
   - 内置 `captureCleanScreen()` 防自遮挡与 4.5 秒扬声器外放串音回声自过滤，多轮面试追问自动携带最近 10 轮上下文消解代词。
4. **线上测试后台「📋 总答卷」+ 面试全程 16kHz WAV 录音归档 + 6 项一键实战自检**：
   - 每次手动抓题第一行即刻显示答案，后台自动汇总截图、本机 OCR 题干、答案摘要与复核标记并支持导出 `.md` 完整答卷；面试监听同步落盘防断电 `.wav` 录音与时间轴问答复盘档案；开场前点击底栏 **「🛡️ 自检」** 一键核验防捕获隐身、热键独占、双引擎连通、中文语音与草稿就绪度。

## 二、 本地快速运行与打包指南（Windows & macOS）

本工程无任何需要 C++ 编译的 Node 原生模块，装有 **Node.js 20 或 22+** 即可直接运行：

```bash
# 1. 进入解压后的项目目录并安装依赖
npm install

# （若在 VS Code 内置终端运行，请先清除可能干扰 Electron 启动的环境变量）
# macOS / Linux:
unset ELECTRON_RUN_AS_NODE
# Windows PowerShell:
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

# 2. 运行全部 64 项自动化单元测试验证环境
npm test

# 3. 直接启动悬浮窗
npm start
```

### 打包为独立桌面安装程序
- **Windows 10 (2004+) / Windows 11**：执行 `npm run dist:win` 生成 `dist/cue-win-x64.exe` 安装包（或 `npm run pack:win` 生成免安装绿色目录）。
- **macOS (Apple Silicon / Intel)**：执行 `npm run dist:mac`（或 `npm run dist:mac:arm64` / `npm run dist:mac:x64`）生成 `.zip` 应用包。
- **可选：启用 100% 本地离线语音转写**：执行一次 `npm run prepare:whisper`，随后在「设置 › 语音与监听」中选择 `Local 本地离线` 并下载 `base` 或 `small` 多语言模型即可。

## 三、 核心全局快捷键速查（全程零焦点抢占）

| 功能动作 | Windows 快捷键 | macOS 快捷键 | 说明 |
| :--- | :--- | :--- | :--- |
| **面试自动检测极速秒答** | 免按键自动触发 | 免按键自动触发 | 开启底栏 `🤖 自动答` 后，三态语义截断 + 0ms 预演稿 + 极速模型秒出提纲话术 |
| **怎么回答（手动极速提词）** | `Ctrl + Enter` | `⌘ + Return` | 走面试极速模型通道，立即输出【1秒提纲 + 直出话术 + 防追问】 |
| **抓题速答（离线OCR+强模型）** | `Ctrl + H` | `⌘ + H` | 本机离线 OCR 提纯题干 + 旗舰模型首行出答案，并归档进后台「📋 答卷」 |
| **读屏 + 语音联合辅助** | `Ctrl + Shift + Enter` | `⌘ + ⇧ + Return` | 同时结合当前屏幕画面与近期语音对话联合推理 |
| **全窗口鼠标强制穿透** | `Ctrl + Shift + I` | `⌘ + ⇧ + I` | 一键让整个面板彻底点击穿透直达底层题库，再按恢复 |
| **免失焦一键复制纯代码** | `Ctrl + Shift + C` | `⌘ + ⇧ + C` | 自动剥离 Markdown 围栏提取最新纯代码写入剪贴板，直接在编辑器粘贴 |
| **免鼠标全局平移悬浮窗** | `Ctrl + Alt + 方向键` | `⌘ + ⌥ + 方向键` | 开启鼠标穿透后挡住选项时，免碰鼠标零失焦移开面板（`+ 0` 归位居中） |
| **免鼠标上下滚动解析区** | `Ctrl + Alt + J / K` | `⌘ + ⌥ + J / K` | 全程不激活悬浮窗焦点，键盘滚动阅读长代码与多题解析 |
| **静默开关语音监听** | `Ctrl + Shift + L` | `⌘ + ⇧ + L` | 免移鼠标一键启动或暂停双声道语音监听与面试录音 |
| **彻底退出程序** | `Ctrl + Shift + X` | `⌘ + ⇧ + X` | 程序默认隐藏任务栏与 Dock 图标，按此键或右上角 `✕` 退出 |

## 四、 实战黄金双引擎密钥搭配建议

- **语音转写（STT）**：优先填 **Deepgram API Key**（Nova-3 `zh-CN` 中英双语流式延迟低于 300ms）。
- **面试极速引擎（反应速度第一）**：强烈建议在「设置 › 模型与密钥」额外填入 **Cerebras API Key**（`qwen-3.8-27b`，~1850 tok/s，首字 ~180ms）或 **Groq API Key**（`qwen/qwen3.8-27b` / `openai/gpt-oss-20b`，首字 ~160ms）；开启「自动优选最快已配密钥」后，所有面试语音回答会自动走该极速通道。
- **做题旗舰主模型（准确率第一）**：主模型服务商选择 **Gemini（`gemini-3.8-flash` / `gemini-3.1-pro-preview`）**、**Anthropic（`claude-sonnet-4-5-20250929`）**、**OpenAI（`gpt-4o`）** 或 **DeepSeek（`deepseek-v4-pro`，配合本机离线 OCR 免视觉直解）**，按 `Ctrl/⌘ + H` 时会自动执行 **「本机离线 OCR 字符校准 + Smart 旗舰模型深度求解」**。
