const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROVIDERS = Object.freeze(['openai-codex', 'openai', 'deepseek', 'gemini']);
const API_KEY_PROVIDERS = Object.freeze(['openai', 'deepseek', 'gemini']);
const PI_PROVIDER_IDS = Object.freeze({
  'openai-codex': 'openai-codex',
  openai: 'openai',
  deepseek: 'deepseek',
  gemini: 'google'
});
const MEETING_TRANSCRIPTION_PROVIDERS = Object.freeze(['openai', 'openai-whisper', 'gemini', 'sherpa']);
const MEETING_DECISION_MODES = Object.freeze(['decision', 'llm']);
const REASONING_LEVELS = Object.freeze(['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_SETTINGS = Object.freeze({
  provider: 'openai-codex',
  meetingTranscriptionProvider: 'openai',
  meetingDecisionMode: 'decision',
  model: 'default',
  reasoningLevel: 'default',
  skill: 'general',
  language: 'auto',
  alwaysOnTop: true,
  contentProtection: true,
  displayFollow: true,
  presentationMode: false,
  voiceConfirmation: true,
  meetingLiveTranslation: false,
  meetingLiveAssist: true,
  meetingRollingNotes: true,
  knowledgeBaseGeneral: true
});
const ENV_KEYS = Object.freeze({
  openai: ['OPENAI_API_KEY'],
  'openai-codex': ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
  deepseek: ['DEEPSEEK_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
});

function resolveUserDataPath(explicitPath) {
  if (explicitPath) return path.resolve(explicitPath);

  try {
    const { app } = require('electron');
    if (app.isReady()) return app.getPath('userData');
  } catch {
    // Node-only checks run without Electron.
  }

  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(roaming, 'Clueless');
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Settings patch must be a non-null object');
  }

  for (const key of Object.keys(patch)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
      throw new Error(`Unknown setting: ${key}`);
    }
  }

  if (patch.provider !== undefined && !PROVIDERS.includes(patch.provider)) {
    throw new Error(`Invalid provider: ${patch.provider}`);
  }
  if (patch.meetingTranscriptionProvider !== undefined && !MEETING_TRANSCRIPTION_PROVIDERS.includes(patch.meetingTranscriptionProvider)) {
    throw new Error(`Invalid meeting transcription provider: ${patch.meetingTranscriptionProvider}`);
  }
  if (patch.meetingDecisionMode !== undefined && !MEETING_DECISION_MODES.includes(patch.meetingDecisionMode)) {
    throw new Error(`Invalid meeting decision mode: ${patch.meetingDecisionMode}`);
  }
  if (patch.reasoningLevel !== undefined && !REASONING_LEVELS.includes(patch.reasoningLevel)) {
    throw new Error(`Invalid reasoning level: ${patch.reasoningLevel}`);
  }
  for (const key of ['model', 'skill', 'language']) {
    if (patch[key] !== undefined && (typeof patch[key] !== 'string' || patch[key].trim() === '')) {
      throw new Error(`Setting ${key} must be a non-empty string`);
    }
  }
  for (const key of [
    'alwaysOnTop',
    'contentProtection',
    'displayFollow',
    'presentationMode',
    'voiceConfirmation',
    'meetingLiveTranslation',
    'meetingLiveAssist',
    'meetingRollingNotes',
    'knowledgeBaseGeneral'
  ]) {
    if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
      throw new Error(`Setting ${key} must be boolean`);
    }
  }
  return patch;
}

function readEnvCredential(provider, env) {
  for (const key of ENV_KEYS[provider] || []) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function resolvePiAuthFilePath(piAuthPath) {
  if (typeof piAuthPath === 'string' && /\.json$/i.test(piAuthPath)) {
    return piAuthPath;
  }
  return path.join(piAuthPath, 'auth.json');
}

function readPiAuthEntry(provider, piAuthPath) {
  const piProvider = PI_PROVIDER_IDS[provider];
  if (!piProvider || !piAuthPath) return null;
  try {
    const raw = fs.readFileSync(resolvePiAuthFilePath(piAuthPath), 'utf8');
    const parsed = JSON.parse(raw);
    const entry = parsed?.[piProvider];
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

function getAuthStatus(provider, options = {}) {
  const env = options.env || process.env;
  const piAuthPath = options.piAuthPath || path.join(os.homedir(), '.pi', 'agent');
  const storedEntry = readPiAuthEntry(provider, piAuthPath);
  if (storedEntry?.type === 'api_key' && typeof storedEntry.key === 'string' && storedEntry.key.trim()) {
    return { configured: true, source: 'pi-auth', maskedSuffix: `...${storedEntry.key.trim().slice(-4)}`, stored: true };
  }
  if (storedEntry?.type === 'oauth') {
    return { configured: true, source: 'pi-login', maskedSuffix: '...login', stored: true };
  }
  if (provider === 'openai-codex' && fs.existsSync(piAuthPath)) {
    return { configured: true, source: 'pi-login', maskedSuffix: '...login', stored: false };
  }

  const credential = readEnvCredential(provider, env);
  if (credential) {
    return { configured: true, source: 'env', maskedSuffix: `...${credential.slice(-4)}`, stored: false };
  }

  return { configured: false, source: 'none', maskedSuffix: null, stored: false };
}

class SettingsStore {
  constructor(options = {}) {
    if (typeof options === 'string') options = { userDataPath: options };
    this.userDataPath = resolveUserDataPath(options.userDataPath);
    this.filePath = options.filePath ? path.resolve(options.filePath) : path.join(this.userDataPath, 'settings.json');
    this.authOptions = {
      env: options.env || process.env,
      piAuthPath: options.piAuthPath
    };
    this.settings = { ...DEFAULT_SETTINGS };
    this.load();
  }

  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const patch = {};
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (Object.prototype.hasOwnProperty.call(saved, key)) patch[key] = saved[key];
      }
      validatePatch(patch);
      this.settings = { ...DEFAULT_SETTINGS, ...patch };
    } catch (error) {
      if (error.code !== 'ENOENT') this.settings = { ...DEFAULT_SETTINGS };
    }
    return this.getPublicSettings();
  }

  getPublicSettings() {
    return {
      ...this.settings,
      auth: getAuthStatus(this.settings.provider, this.authOptions)
    };
  }

  getProviderAuth(provider) {
    return getAuthStatus(provider || this.settings.provider, this.authOptions);
  }

  saveSettings(patch) {
    validatePatch(patch);
    const next = { ...this.settings, ...patch };
    const serialized = JSON.stringify(next, null, 2) + '\n';
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tempPath, this.filePath);
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
      fs.rmSync(this.filePath, { force: true });
      fs.renameSync(tempPath, this.filePath);
    }
    this.settings = next;
    return this.getPublicSettings();
  }
}

module.exports = {
  API_KEY_PROVIDERS,
  DEFAULT_SETTINGS,
  ENV_KEYS,
  MEETING_DECISION_MODES,
  MEETING_TRANSCRIPTION_PROVIDERS,
  PI_PROVIDER_IDS,
  PROVIDERS,
  REASONING_LEVELS,
  SettingsStore,
  getAuthStatus,
  resolveUserDataPath,
  validatePatch
};
