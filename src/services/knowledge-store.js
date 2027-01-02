'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveUserDataPath } = require('./settings-store');

const SCHEMA_VERSION = 1;
const PROFILE_ID_REGEX = /^profile_[a-z0-9_-]{1,48}$/;
const DOC_ID_REGEX = /^doc_[a-z0-9_-]{1,48}$/;
const ALLOWED_IMPORT_EXTENSIONS = Object.freeze(['.md', '.txt', '.json']);
const EXTENSION_MIME_TYPES = Object.freeze({
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json'
});

const MAX_PROFILES = 20;
const MAX_DOCS_PER_PROFILE = 20;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_PROFILE_DOC_BYTES = 2 * 1024 * 1024;
const FULL_INJECT_LIMIT_BYTES = 10 * 1024;
const DEFAULT_MAX_CONTEXT_BYTES = 48 * 1024;
const CHUNK_TARGET_CHARS = 800;
const CHUNK_OVERLAP_CHARS = 120;
const DEFAULT_TOP_K = 5;

const MAX_NAME_LEN = 80;
const MAX_ROLE_LEN = 120;
const MAX_CONTEXT_LEN = 32000;
const MAX_STYLE_LEN = 2000;
const MAX_TITLE_LEN = 120;

function kbError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.retryable = false;
  return error;
}

function validateProfileId(id) {
  if (typeof id !== 'string' || !PROFILE_ID_REGEX.test(id)) {
    throw kbError('KB_INVALID_PROFILE_ID', 'Invalid knowledge profile ID.');
  }
  return id;
}

function validateDocId(id) {
  if (typeof id !== 'string' || !DOC_ID_REGEX.test(id)) {
    throw kbError('KB_INVALID_DOC_ID', 'Invalid knowledge document ID.');
  }
  return id;
}

function createProfileId() {
  return `profile_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function createDocId() {
  return `doc_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function sanitizeTextField(value, fieldName, maxLen, required = false) {
  if (value === undefined || value === null) {
    if (required) throw kbError('KB_INVALID_INPUT', `${fieldName} is required.`);
    return '';
  }
  if (typeof value !== 'string') {
    throw kbError('KB_INVALID_INPUT', `${fieldName} must be a string.`);
  }
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  if (required && !trimmed) {
    throw kbError('KB_INVALID_INPUT', `${fieldName} must be non-empty.`);
  }
  if (trimmed.length > maxLen) {
    throw kbError('KB_INVALID_INPUT', `${fieldName} exceeds maximum length of ${maxLen} characters.`);
  }
  return trimmed;
}

function emptyState() {
  return {
    version: SCHEMA_VERSION,
    enabled: true,
    activeProfileId: null,
    profiles: [],
    documents: []
  };
}

function cloneState(state) {
  return {
    version: state.version,
    enabled: state.enabled,
    activeProfileId: state.activeProfileId,
    profiles: state.profiles.map((profile) => ({
      ...profile,
      documentIds: [...profile.documentIds]
    })),
    documents: state.documents.map((doc) => ({ ...doc }))
  };
}

function tokenize(text) {
  const matches = String(text || '').toLowerCase().match(/[a-z0-9_]+/g);
  return matches || [];
}

function splitIntoChunks(text, targetChars = CHUNK_TARGET_CHARS, overlapChars = CHUNK_OVERLAP_CHARS) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= targetChars) return [normalized];

  const chunks = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + targetChars);
    if (end < normalized.length) {
      const breakPoint = normalized.lastIndexOf('\n', end);
      if (breakPoint > start + Math.floor(targetChars * 0.5)) {
        end = breakPoint;
      } else {
        const spacePoint = normalized.lastIndexOf(' ', end);
        if (spacePoint > start + Math.floor(targetChars * 0.6)) {
          end = spacePoint;
        }
      }
    }
    const piece = normalized.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= normalized.length) break;
    const nextStart = Math.max(start + 1, end - overlapChars);
    start = nextStart;
  }
  return chunks;
}

function rankChunksBm25(chunks, query, topK = DEFAULT_TOP_K) {
  if (!chunks.length) return [];
  const queryTerms = Array.from(new Set(tokenize(query)));
  const k1 = 1.5;
  const b = 0.75;
  const tokenized = chunks.map((chunk) => {
    const tokens = tokenize(`${chunk.title} ${chunk.text}`);
    const freq = new Map();
    for (const token of tokens) {
      freq.set(token, (freq.get(token) || 0) + 1);
    }
    return { chunk, length: tokens.length, freq };
  });
  const totalDocs = tokenized.length;
  const avgLen = tokenized.reduce((sum, item) => sum + item.length, 0) / Math.max(1, totalDocs);

  const docFreq = new Map();
  for (const term of queryTerms) {
    let count = 0;
    for (const item of tokenized) {
      if (item.freq.has(term)) count += 1;
    }
    docFreq.set(term, count);
  }

  const scored = tokenized.map(({ chunk, length, freq }) => {
    let score = 0;
    for (const term of queryTerms) {
      const tf = freq.get(term) || 0;
      if (!tf) continue;
      const df = docFreq.get(term) || 0;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const denom = tf + k1 * (1 - b + b * (length / Math.max(1, avgLen)));
      score += idf * ((tf * (k1 + 1)) / denom);
    }
    return {
      docId: chunk.docId,
      title: chunk.title,
      chunkIndex: chunk.chunkIndex,
      text: chunk.text,
      score: Math.round(score * 1e6) / 1e6
    };
  });

  scored.sort((left, right) => (
    (right.score - left.score)
    || left.docId.localeCompare(right.docId)
    || (left.chunkIndex - right.chunkIndex)
  ));
  return scored.slice(0, Math.max(1, topK));
}

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8').subarray(0, Math.max(0, maxBytes));
  let result = buf.toString('utf8');
  while (result.length > 0 && result.charCodeAt(result.length - 1) === 0xfffd) {
    result = result.slice(0, -1);
  }
  return result;
}

async function atomicWriteUtf8(filePath, content) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      await fsp.rename(tempPath, filePath);
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
      await fsp.rm(filePath, { force: true });
      await fsp.rename(tempPath, filePath);
    }
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

class KnowledgeStore {
  constructor(options = {}) {
    if (typeof options === 'string') options = { userDataPath: options };
    this.userDataPath = resolveUserDataPath(options.userDataPath);
    this.directoryPath = path.resolve(options.directoryPath || path.join(this.userDataPath, 'knowledge'));
    this.docsDir = path.resolve(path.join(this.directoryPath, 'docs'));
    this.indexPath = path.resolve(path.join(this.directoryPath, 'index.json'));
    this.state = emptyState();
    this.loadSync();
  }

  docFilePath(docId) {
    const validId = validateDocId(docId);
    const resolved = path.resolve(this.docsDir, `${validId}.txt`);
    const prefix = this.docsDir.endsWith(path.sep) ? this.docsDir : `${this.docsDir}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      throw kbError('KB_PATH_VIOLATION', 'Document path escapes knowledge directory.');
    }
    return resolved;
  }

  loadSync() {
    try {
      const raw = fs.readFileSync(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = this.normalizeLoadedState(parsed);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.state = emptyState();
      }
    }
    return this.getState();
  }

  normalizeLoadedState(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyState();
    }
    const docsById = new Map();
    for (const rawDoc of Array.isArray(parsed.documents) ? parsed.documents : []) {
      if (!rawDoc || typeof rawDoc !== 'object') continue;
      if (typeof rawDoc.id !== 'string' || !DOC_ID_REGEX.test(rawDoc.id)) continue;
      const docPath = this.docFilePath(rawDoc.id);
      if (!fs.existsSync(docPath)) continue;
      const stat = fs.statSync(docPath);
      if (stat.size > MAX_DOC_BYTES) continue;
      docsById.set(rawDoc.id, {
        id: rawDoc.id,
        title: typeof rawDoc.title === 'string' && rawDoc.title.trim() ? rawDoc.title.trim().slice(0, MAX_TITLE_LEN) : rawDoc.id,
        mimeType: typeof rawDoc.mimeType === 'string' ? rawDoc.mimeType : 'text/plain',
        sizeBytes: stat.size,
        updatedAt: Number.isFinite(Number(rawDoc.updatedAt)) ? Number(rawDoc.updatedAt) : Date.now()
      });
    }

    const profiles = [];
    const seenProfileIds = new Set();
    const referencedDocIds = new Set();
    for (const rawProfile of Array.isArray(parsed.profiles) ? parsed.profiles : []) {
      if (profiles.length >= MAX_PROFILES) break;
      if (!rawProfile || typeof rawProfile !== 'object') continue;
      if (typeof rawProfile.id !== 'string' || !PROFILE_ID_REGEX.test(rawProfile.id) || seenProfileIds.has(rawProfile.id)) continue;
      const name = typeof rawProfile.name === 'string' ? rawProfile.name.trim().slice(0, MAX_NAME_LEN) : '';
      if (!name) continue;
      const docIds = [];
      const seenDocIds = new Set();
      let totalDocBytes = 0;
      for (const docId of Array.isArray(rawProfile.documentIds) ? rawProfile.documentIds : []) {
        if (docIds.length >= MAX_DOCS_PER_PROFILE) break;
        if (typeof docId !== 'string' || seenDocIds.has(docId) || !docsById.has(docId)) continue;
        const sizeBytes = docsById.get(docId).sizeBytes;
        if (totalDocBytes + sizeBytes > MAX_PROFILE_DOC_BYTES) continue;
        seenDocIds.add(docId);
        docIds.push(docId);
        referencedDocIds.add(docId);
        totalDocBytes += sizeBytes;
      }
      seenProfileIds.add(rawProfile.id);
      profiles.push({
        id: rawProfile.id,
        name,
        role: typeof rawProfile.role === 'string' ? rawProfile.role.trim().slice(0, MAX_ROLE_LEN) : '',
        context: typeof rawProfile.context === 'string' ? rawProfile.context.trim().slice(0, MAX_CONTEXT_LEN) : '',
        responseStyle: typeof rawProfile.responseStyle === 'string' ? rawProfile.responseStyle.trim().slice(0, MAX_STYLE_LEN) : '',
        documentIds: docIds,
        updatedAt: Number.isFinite(Number(rawProfile.updatedAt)) ? Number(rawProfile.updatedAt) : Date.now()
      });
    }

    const documents = [];
    for (const [docId, doc] of docsById) {
      if (referencedDocIds.has(docId)) documents.push(doc);
    }

    const activeProfileId = parsed.activeProfileId === null
      ? null
      : typeof parsed.activeProfileId === 'string' && seenProfileIds.has(parsed.activeProfileId)
        ? parsed.activeProfileId
        : (profiles[0]?.id || null);

    return {
      version: SCHEMA_VERSION,
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      activeProfileId,
      profiles,
      documents
    };
  }

  getState() {
    return cloneState(this.state);
  }

  async persist(nextState) {
    await atomicWriteUtf8(this.indexPath, `${JSON.stringify(nextState, null, 2)}\n`);
    this.state = nextState;
    return this.getState();
  }

  async setEnabled(enabled) {
    if (typeof enabled !== 'boolean') {
      throw kbError('KB_INVALID_INPUT', 'enabled must be a boolean.');
    }
    const next = cloneState(this.state);
    next.enabled = enabled;
    return this.persist(next);
  }

  async setActiveProfile(profileId) {
    if (profileId !== null) {
      validateProfileId(profileId);
      if (!this.state.profiles.some((profile) => profile.id === profileId)) {
        throw kbError('KB_PROFILE_NOT_FOUND', 'Knowledge profile was not found.');
      }
    }
    const next = cloneState(this.state);
    next.activeProfileId = profileId;
    return this.persist(next);
  }

  async saveProfile(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw kbError('KB_INVALID_INPUT', 'Profile payload must be an object.');
    }
    const name = sanitizeTextField(input.name, 'name', MAX_NAME_LEN, true);
    const role = sanitizeTextField(input.role, 'role', MAX_ROLE_LEN, false);
    const context = sanitizeTextField(input.context, 'context', MAX_CONTEXT_LEN, false);
    const responseStyle = sanitizeTextField(input.responseStyle, 'responseStyle', MAX_STYLE_LEN, false);
    const hasId = input.id !== undefined && input.id !== null && input.id !== '';
    const profileId = hasId ? validateProfileId(input.id) : createProfileId();

    const next = cloneState(this.state);
    const existingIndex = next.profiles.findIndex((profile) => profile.id === profileId);
    const now = Date.now();
    if (existingIndex === -1) {
      if (next.profiles.length >= MAX_PROFILES) {
        throw kbError('KB_QUOTA_EXCEEDED', `Maximum of ${MAX_PROFILES} knowledge profiles reached.`);
      }
      next.profiles.push({
        id: profileId,
        name,
        role,
        context,
        responseStyle,
        documentIds: [],
        updatedAt: now
      });
      if (next.activeProfileId === null) {
        next.activeProfileId = profileId;
      }
    } else {
      next.profiles[existingIndex] = {
        ...next.profiles[existingIndex],
        name,
        role,
        context,
        responseStyle,
        updatedAt: now
      };
    }

    const state = await this.persist(next);
    return { profileId, state };
  }

  async deleteProfile(profileId) {
    validateProfileId(profileId);
    const next = cloneState(this.state);
    const index = next.profiles.findIndex((profile) => profile.id === profileId);
    if (index === -1) {
      throw kbError('KB_PROFILE_NOT_FOUND', 'Knowledge profile was not found.');
    }
    const [removed] = next.profiles.splice(index, 1);
    if (next.activeProfileId === profileId) {
      next.activeProfileId = next.profiles[0]?.id || null;
    }

    const stillReferenced = new Set();
    for (const profile of next.profiles) {
      for (const docId of profile.documentIds) stillReferenced.add(docId);
    }
    const orphanDocIds = removed.documentIds.filter((docId) => !stillReferenced.has(docId));
    if (orphanDocIds.length > 0) {
      const orphanSet = new Set(orphanDocIds);
      next.documents = next.documents.filter((doc) => !orphanSet.has(doc.id));
    }

    const state = await this.persist(next);
    for (const docId of orphanDocIds) {
      await fsp.rm(this.docFilePath(docId), { force: true }).catch(() => {});
    }
    return state;
  }

  async addDocumentInternal({ profileId, title, content, mimeType }) {
    validateProfileId(profileId);
    const cleanTitle = sanitizeTextField(title, 'title', MAX_TITLE_LEN, true);
    if (typeof content !== 'string') {
      throw kbError('KB_INVALID_INPUT', 'Document content must be a string.');
    }
    const normalized = content.replace(/\r\n?/g, '\n').trim();
    if (!normalized) {
      throw kbError('KB_INVALID_INPUT', 'Document content must be non-empty.');
    }
    const sizeBytes = Buffer.byteLength(normalized, 'utf8');
    if (sizeBytes > MAX_DOC_BYTES) {
      throw kbError('KB_DOC_TOO_LARGE', `Document exceeds maximum size of ${MAX_DOC_BYTES} bytes.`);
    }

    const next = cloneState(this.state);
    const profile = next.profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      throw kbError('KB_PROFILE_NOT_FOUND', 'Knowledge profile was not found.');
    }
    if (profile.documentIds.length >= MAX_DOCS_PER_PROFILE) {
      throw kbError('KB_QUOTA_EXCEEDED', `Maximum of ${MAX_DOCS_PER_PROFILE} documents per profile reached.`);
    }
    const docsById = new Map(next.documents.map((doc) => [doc.id, doc]));
    const existingBytes = profile.documentIds.reduce((sum, id) => sum + (docsById.get(id)?.sizeBytes || 0), 0);
    if (existingBytes + sizeBytes > MAX_PROFILE_DOC_BYTES) {
      throw kbError('KB_QUOTA_EXCEEDED', `Profile exceeds maximum total document size of ${MAX_PROFILE_DOC_BYTES} bytes.`);
    }

    const docId = createDocId();
    const docPath = this.docFilePath(docId);
    const now = Date.now();
    await atomicWriteUtf8(docPath, normalized);

    profile.documentIds.push(docId);
    profile.updatedAt = now;
    next.documents.push({
      id: docId,
      title: cleanTitle,
      mimeType: mimeType || 'text/plain',
      sizeBytes,
      updatedAt: now
    });

    try {
      const state = await this.persist(next);
      return { docId, state };
    } catch (error) {
      await fsp.rm(docPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async addNote({ profileId, title, content } = {}) {
    return this.addDocumentInternal({
      profileId,
      title,
      content,
      mimeType: 'text/plain'
    });
  }

  async importDocumentFile({ profileId, filePath } = {}) {
    validateProfileId(profileId);
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw kbError('KB_INVALID_INPUT', 'A valid file path is required.');
    }
    const resolved = path.resolve(filePath);
    const ext = path.extname(resolved).toLowerCase();
    if (!ALLOWED_IMPORT_EXTENSIONS.includes(ext)) {
      throw kbError('KB_UNSUPPORTED_FILE', `Unsupported file type "${ext || '(none)'}". Allowed: ${ALLOWED_IMPORT_EXTENSIONS.join(', ')}.`);
    }
    let stat;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      throw kbError('KB_FILE_NOT_FOUND', 'Selected file could not be read.');
    }
    if (!stat.isFile()) {
      throw kbError('KB_INVALID_INPUT', 'Selected path must be a regular file.');
    }
    if (stat.size > MAX_DOC_BYTES) {
      throw kbError('KB_DOC_TOO_LARGE', `File exceeds maximum size of ${MAX_DOC_BYTES} bytes.`);
    }
    const content = await fsp.readFile(resolved, 'utf8');
    const title = path.basename(resolved).slice(0, MAX_TITLE_LEN);
    return this.addDocumentInternal({
      profileId,
      title,
      content,
      mimeType: EXTENSION_MIME_TYPES[ext] || 'text/plain'
    });
  }

  async deleteDocument({ profileId, docId } = {}) {
    validateProfileId(profileId);
    validateDocId(docId);
    const next = cloneState(this.state);
    const profile = next.profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      throw kbError('KB_PROFILE_NOT_FOUND', 'Knowledge profile was not found.');
    }
    const docIndex = profile.documentIds.indexOf(docId);
    if (docIndex === -1) {
      throw kbError('KB_DOC_NOT_FOUND', 'Knowledge document was not found in this profile.');
    }
    profile.documentIds.splice(docIndex, 1);
    profile.updatedAt = Date.now();

    const stillReferenced = next.profiles.some((candidate) => candidate.documentIds.includes(docId));
    if (!stillReferenced) {
      next.documents = next.documents.filter((doc) => doc.id !== docId);
    }

    const state = await this.persist(next);
    if (!stillReferenced) {
      await fsp.rm(this.docFilePath(docId), { force: true }).catch(() => {});
    }
    return state;
  }

  async readProfileDocuments(profile) {
    const docsById = new Map(this.state.documents.map((doc) => [doc.id, doc]));
    const loaded = [];
    for (const docId of profile.documentIds) {
      const meta = docsById.get(docId);
      if (!meta) continue;
      try {
        const text = await fsp.readFile(this.docFilePath(docId), 'utf8');
        loaded.push({
          docId: meta.id,
          title: meta.title,
          sizeBytes: Buffer.byteLength(text, 'utf8'),
          text
        });
      } catch {
        // Missing disk file is ignored cleanly.
      }
    }
    return loaded;
  }

  async buildContextForQuery(query = '', options = {}) {
    const maxContextBytes = Math.max(256, Number(options.maxContextBytes) || DEFAULT_MAX_CONTEXT_BYTES);
    const topK = Math.max(1, Number(options.topK) || DEFAULT_TOP_K);
    if (!this.state.enabled) {
      return { enabled: false, profile: null, mode: 'disabled', totalDocBytes: 0, chunks: [], promptContext: '' };
    }
    const profile = this.state.profiles.find((candidate) => candidate.id === this.state.activeProfileId) || null;
    if (!profile) {
      return { enabled: true, profile: null, mode: 'empty', totalDocBytes: 0, chunks: [], promptContext: '' };
    }

    const docs = await this.readProfileDocuments(profile);
    const totalDocBytes = docs.reduce((sum, doc) => sum + doc.sizeBytes, 0);
    const profilePublic = {
      id: profile.id,
      name: profile.name,
      role: profile.role,
      context: profile.context,
      responseStyle: profile.responseStyle
    };

    let mode = 'full';
    let selectedChunks = [];
    if (totalDocBytes <= FULL_INJECT_LIMIT_BYTES) {
      mode = 'full';
      selectedChunks = docs.map((doc) => ({
        docId: doc.docId,
        title: doc.title,
        chunkIndex: 0,
        text: doc.text,
        score: 1
      }));
    } else {
      mode = 'retrieved';
      const allChunks = [];
      for (const doc of docs) {
        const parts = splitIntoChunks(doc.text);
        parts.forEach((text, chunkIndex) => {
          allChunks.push({ docId: doc.docId, title: doc.title, chunkIndex, text });
        });
      }
      selectedChunks = rankChunksBm25(allChunks, query, topK);
    }

    const sections = [
      `Active Profile: ${profile.name}`,
      profile.role ? `Role: ${profile.role}` : '',
      profile.context ? `Context: ${profile.context}` : '',
      profile.responseStyle ? `Preferred Response Style: ${profile.responseStyle}` : ''
    ].filter(Boolean);

    if (selectedChunks.length > 0) {
      sections.push('Reference Knowledge:');
      for (const chunk of selectedChunks) {
        sections.push(`[${chunk.title}]\n${chunk.text}`);
      }
    }

    const promptContext = truncateUtf8(sections.join('\n\n'), maxContextBytes);
    return {
      enabled: true,
      profile: profilePublic,
      mode,
      totalDocBytes,
      chunks: selectedChunks,
      promptContext
    };
  }
}

module.exports = {
  ALLOWED_IMPORT_EXTENSIONS,
  DEFAULT_MAX_CONTEXT_BYTES,
  FULL_INJECT_LIMIT_BYTES,
  MAX_CONTEXT_LEN,
  MAX_DOCS_PER_PROFILE,
  MAX_DOC_BYTES,
  MAX_PROFILES,
  MAX_PROFILE_DOC_BYTES,
  MAX_STYLE_LEN,
  SCHEMA_VERSION,
  KnowledgeStore,
  kbError,
  rankChunksBm25,
  splitIntoChunks,
  validateDocId,
  validateProfileId
};
