const { Buffer } = require('node:buffer');

const DEFAULT_MAX_EVENTS = 50;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const BINARY_KEYS = new Set([
  'base64',
  'buffer',
  'bytes',
  'data',
  'imageBuffer',
  'rawImage',
  'thumbnail'
]);

function sanitizeValue(value, key = '') {
  if (BINARY_KEYS.has(key)) return undefined;
  if (Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item)).filter((item) => item !== undefined);
  if (!value || typeof value !== 'object') return value;

  const result = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    const sanitized = sanitizeValue(childValue, childKey);
    if (sanitized !== undefined) result[childKey] = sanitized;
  }
  return result;
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('Session event must be a non-null object');
  }
  if (typeof event.sessionId !== 'string' || event.sessionId.trim() === '') {
    throw new Error('Session event requires a non-empty sessionId');
  }
  const normalized = sanitizeValue(event);
  if (!normalized.timestamp) normalized.timestamp = Date.now();
  return normalized;
}

function estimateBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

class SessionStore {
  constructor(options = {}) {
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isInteger(this.maxEvents) || this.maxEvents < 1) throw new Error('maxEvents must be a positive integer');
    if (!Number.isInteger(this.maxBytes) || this.maxBytes < 1) throw new Error('maxBytes must be a positive integer');
    this.sessions = new Map();
  }

  appendEvent(event) {
    const normalized = normalizeEvent(event);
    const bytes = estimateBytes(normalized);
    if (bytes > this.maxBytes) throw new Error('Session event exceeds the configured memory limit');

    const session = this.sessions.get(normalized.sessionId) || { events: [], bytes: 0 };
    session.events.push(normalized);
    session.bytes += bytes;
    while (session.events.length > this.maxEvents || session.bytes > this.maxBytes) {
      session.bytes -= estimateBytes(session.events.shift());
    }
    this.sessions.set(normalized.sessionId, session);
    return { ...normalized };
  }

  getHistory(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return [];
    const session = this.sessions.get(sessionId);
    return session ? session.events.map((event) => sanitizeValue(event)) : [];
  }

  clearSession(sessionId) {
    return this.sessions.delete(sessionId);
  }

  clearAll() {
    this.sessions.clear();
  }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_EVENTS,
  SessionStore,
  estimateBytes,
  normalizeEvent,
  sanitizeValue
};
