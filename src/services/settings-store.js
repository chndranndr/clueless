const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROVIDERS = Object.freeze(['openai-codex', 'openai', 'deepseek', 'gemini']);
const DEFAULT_SETTINGS = Object.freeze({
  provider: 'openai-codex',
  model: 'default',
  skill: 'general',
  language: 'auto',
  alwaysOnTop: true,
  contentProtection: true,
  displayFollow: true,
  presentationMode: false,
  voiceConfirmation: true
});
const ENV_KEYS = Object.freeze({
  openai: ['OPENAI_API_KEY'],
  'openai-codex': ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
  deepseek: ['DEEPSEEK_API_KEY'],
  gemini: ['GEMINI_API_KEY']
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
  for (const key of ['model', 'skill', 'language']) {
    if (patch[key] !== undefined && (typeof patch[key] !== 'string' || patch[key].trim() === '')) {
      throw new Error(`Setting ${key} must be a non-empty string`);
    }
  }
  for (const key of ['alwaysOnTop', 'contentProtection', 'displayFollow', 'presentationMode', 'voiceConfirmation']) {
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

function getAuthStatus(provider, options = {}) {
  const env = options.env || process.env;
  const piAuthPath = options.piAuthPath || path.join(os.homedir(), '.pi', 'agent');
  if (provider === 'openai-codex' && fs.existsSync(piAuthPath)) {
    return { configured: true, source: 'pi-login', maskedSuffix: '...login' };
  }

  const credential = readEnvCredential(provider, env);
  if (credential) {
    return { configured: true, source: 'env', maskedSuffix: `...${credential.slice(-4)}` };
  }

  return { configured: false, source: 'none', maskedSuffix: null };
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
  DEFAULT_SETTINGS,
  ENV_KEYS,
  PROVIDERS,
  SettingsStore,
  getAuthStatus,
  resolveUserDataPath,
  validatePatch
};
