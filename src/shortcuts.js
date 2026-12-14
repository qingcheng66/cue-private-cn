// Configurable global shortcuts — single source of truth shared by main.js and preflight-check.js.
// Kept Electron-dependency-free so it is directly unit-testable.

const DEFAULTS = Object.freeze({
  say: 'CommandOrControl+Return',
  assist: 'CommandOrControl+Shift+Return',
  leetcode: 'CommandOrControl+H',
  captureQuestion: 'CommandOrControl+Shift+H',
  hide: 'CommandOrControl+Shift+/',
  passthrough: 'CommandOrControl+Shift+I',
  listening: 'CommandOrControl+Shift+L',
  copyCode: 'CommandOrControl+Shift+C',
  nudgeUp: 'CommandOrControl+Alt+Up',
  nudgeDown: 'CommandOrControl+Alt+Down',
  nudgeLeft: 'CommandOrControl+Alt+Left',
  nudgeRight: 'CommandOrControl+Alt+Right',
  nudgeReset: 'CommandOrControl+Alt+0',
  scrollDown: 'CommandOrControl+Alt+J',
  scrollUp: 'CommandOrControl+Alt+K',
  quit: 'CommandOrControl+Shift+X'
});

const SHORTCUT_LABELS = Object.freeze({
  say: '怎么回答',
  assist: '读屏辅助',
  leetcode: '抓题速答',
  captureQuestion: '抓屏新题',
  hide: '隐身收起/唤出',
  passthrough: '鼠标全穿透',
  listening: '启停语音监听',
  copyCode: '免失焦复制代码',
  nudgeUp: '窗口上移',
  nudgeDown: '窗口下移',
  nudgeLeft: '窗口左移',
  nudgeRight: '窗口右移',
  nudgeReset: '窗口居中归位',
  scrollDown: '回答区下滚',
  scrollUp: '回答区上滚',
  quit: '彻底退出'
});

function formatAcceleratorForDisplay(accel, platform = process.platform) {
  const raw = String(accel || '').trim();
  if (!raw) return '';
  const cmdLabel = platform === 'darwin' ? 'Cmd' : 'Ctrl';
  return raw
    .replace(/\bCommandOrControl\b|\bCmdOrCtrl\b/g, cmdLabel)
    .replace(/\bReturn\b/g, 'Enter');
}

function resolveShortcuts(overrides = {}) {
  const out = {};
  for (const [action, def] of Object.entries(DEFAULTS)) {
    const candidate = overrides && typeof overrides[action] === 'string' ? overrides[action].trim() : '';
    out[action] = (candidate && isValid(candidate)) ? candidate : def;
  }
  return out;
}

function findConflicts(map) {
  const seen = new Map();
  const conflicts = [];
  for (const [action, accel] of Object.entries(map || {})) {
    if (!accel) continue;
    const key = accel.trim().toLowerCase();
    if (seen.has(key)) conflicts.push([seen.get(key), action, accel]);
    else seen.set(key, action);
  }
  return conflicts;
}

function isValid(accel) {
  if (!accel || typeof accel !== 'string') return false;
  const parts = accel.split('+').map((s) => s.trim());
  if (parts.some((p) => !p)) return false;
  const modifiers = new Set(['CommandOrControl', 'CmdOrCtrl', 'Command', 'Cmd', 'Control', 'Ctrl', 'Alt', 'Option', 'AltGr', 'Shift', 'Super', 'Meta']);
  const keys = parts.filter((p) => !modifiers.has(p));
  return keys.length >= 1;
}

module.exports = {
  DEFAULTS,
  SHORTCUT_LABELS,
  formatAcceleratorForDisplay,
  resolveShortcuts,
  findConflicts,
  isValid
};
