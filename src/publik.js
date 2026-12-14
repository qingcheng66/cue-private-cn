// publik.js — Offline no-op stub for private BYOK / Local Ollama customization.
// All sign-in gates, remote wallet checks, and usage telemetry (app_opened / active_session)
// have been permanently removed so zero network requests are ever made to third-party gateways.

const DEFAULT_BASE_URL = '';
const MODELS = { fast: '', balanced: '', smart: '' };

function appToken() { return ''; }
function bakedAppToken() { return null; }
function hasAppToken() { return false; }
function publikDir() { return ''; }
function credentialPath() { return ''; }
function readCredential() { return null; }
function writeCredential() {}
function setChoice() {}

function resolveProvider(userKey) {
  return userKey && userKey.apiKey ? { kind: 'own', ...userKey } : { kind: 'needs_own_key' };
}

async function provision() {
  throw new Error('第三方网关已在此私有定制版中禁用，请在设置中配置自有 API Key 或本地 Ollama。');
}

async function readWallet() {
  return { status: 401, wallet: null, message: 'disabled' };
}

async function insideUrlFor() {
  return null;
}

async function ensureSignedIn(ui) {
  if (ui && typeof ui.close === 'function') ui.close();
  return { key: '', choice: 'own_key', wallet: null };
}

function gateScreen(id) {
  return { id, title: '', body: '', note: null, buttons: [] };
}

function embedUrlOf() {
  return null;
}

module.exports = {
  APP_SLUG: 'cue-custom',
  APP_VERSION: '0.2.21-cn',
  USES_AI: true,
  ORIGIN: '',
  DEFAULT_BASE_URL,
  MODELS,
  appToken,
  bakedAppToken,
  hasAppToken,
  publikDir,
  credentialPath,
  readCredential,
  writeCredential,
  setChoice,
  resolveProvider,
  provision,
  readWallet,
  insideUrlFor,
  ensureSignedIn,
  gateScreen,
  embedUrlOf
};
