'use strict';

const GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const GEMINI_DECISION_MODEL = 'gemini-decision-2';
const OPENAI_DECISIONS_URL = 'https://api.openai.com/v1/decisions';
const OPENAI_DECISION_MODEL = 'gpt-6-luna';
const DEFAULT_SCREEN_DECISION_TIMEOUT_MS = 4500;
const MAX_INDEXED_PAGES = 25;

const SCREEN_RELATIONS = Object.freeze(['same_content', 'continuation_of_current', 'new_content']);
const CONTENT_TYPES = Object.freeze(['manga', 'paper', 'coding_test', 'docs', 'other']);

const DEFAULT_SCREEN_THRESHOLDS = Object.freeze({
  hasReadableContent: 0.55,
  isIncrementalTypingOnly: 0.65,
  hasNewErrorOrTestFailure: 0.7
});

function readNoulScore(answer) {
  if (!answer || typeof answer !== 'object') return 0;
  const raw = answer.noul ?? answer.probability ?? answer.score;
  if (raw !== undefined && raw !== null) {
    const value = Number(raw);
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  }
  if (typeof answer.value === 'boolean') return answer.value ? 1 : 0;
  return 0;
}

function readChoiceValue(answer, allowed, fallback) {
  if (!answer || typeof answer !== 'object') return fallback;
  const raw = answer.choice ?? answer.selected ?? answer.selected_option ?? answer.value;
  if (typeof raw !== 'string') return fallback;
  const normalized = raw.trim();
  if (allowed.includes(normalized)) return normalized;
  const lower = normalized.toLowerCase();
  const match = allowed.find((item) => item.toLowerCase() === lower);
  return match || fallback;
}

function sanitizeIndexEntries(cachedEntries = []) {
  return cachedEntries
    .filter((entry) => entry && typeof entry.pageId === 'string' && entry.pageId.trim())
    .slice(-MAX_INDEXED_PAGES);
}

function buildScreenDecisionPrompt({ preset = 'auto', currentEntry = null, cachedEntries = [] }) {
  const recent = sanitizeIndexEntries(cachedEntries);
  const indexLines = recent.length
    ? recent.map((entry) => `- ${entry.pageId}: ${String(entry.shortSummary || '').slice(0, 140)}`).join('\n')
    : '(none yet)';
  const currentText = currentEntry?.shortSummary
    ? `Current active entry: ${currentEntry.pageId} — ${String(currentEntry.shortSummary).slice(0, 180)}`
    : 'Current active entry: (none yet)';
  return [
    `Active reading preset: ${preset}`,
    currentText,
    `Recently read pages/sections:\n${indexLines}`,
    'Classify the attached screenshot relative to the current active entry and recently read pages/sections.'
  ].join('\n\n');
}

function buildGeminiScreenQuestions(validPageIds) {
  const matchedCriteria = { none: 'Does not match any previously read page or section.' };
  for (const pageId of validPageIds) {
    matchedCriteria[pageId] = `Matches previously read entry ${pageId}.`;
  }
  return {
    has_readable_content: {
      type: 'noul',
      instructions: 'Determine whether the screenshot displays readable content such as manga, a paper, documentation, or a coding problem (not an empty desktop, loading screen, or transition).'
    },
    screen_relation: {
      type: 'choice',
      instructions: 'Classify how this screenshot relates to the previously read entries and current active entry.',
      criteria: {
        same_content: 'The main visible content matches a previously read page or section (even if scrolled slightly or window size changed).',
        continuation_of_current: 'Same problem, paper, or document as the current active entry, showing a newly visible section not yet read — either after scrolling down (examples, constraints, follow-up, next paragraph) or scrolling slightly back up to reveal a previously skipped or cut-off section/criterion.',
        new_content: 'A new manga page, new problem, different paper section, or unrelated readable content not yet read.'
      }
    },
    matched_page_id: {
      type: 'choice',
      instructions: 'Select which previously read entry matches this screenshot when screen_relation is same_content; otherwise choose none.',
      criteria: matchedCriteria
    },
    is_incremental_typing_only: {
      type: 'noul',
      instructions: 'Determine whether the change is only incremental code typing/editing in an editor while the problem statement or main reading content is unchanged.'
    },
    has_new_error_or_test_failure: {
      type: 'noul',
      instructions: 'Determine whether the screenshot shows a new compiler error, runtime error, or failed test case.'
    },
    content_type: {
      type: 'choice',
      instructions: 'Classify the dominant type of readable content in the screenshot.',
      criteria: {
        manga: 'Manga, comic, or illustrated dialogue panels.',
        paper: 'Scientific paper, academic PDF, or equation-heavy article.',
        coding_test: 'Coding problem, LeetCode/HackerRank/CoderPad split-screen, or algorithm prompt with editor.',
        docs: 'Technical documentation, API reference, blog, or prose.',
        other: 'Other readable content or unclear.'
      }
    }
  };
}

function buildOpenAiScreenQuestions(validPageIds) {
  const matchedChoices = [{ value: 'none', description: 'Does not match any previously read page or section.' }];
  for (const pageId of validPageIds) {
    matchedChoices.push({ value: pageId, description: `Matches previously read entry ${pageId}.` });
  }
  return [
    {
      type: 'predicate',
      name: 'has_readable_content',
      instructions: 'Determine whether the screenshot displays readable content such as manga, a paper, documentation, or a coding problem (not an empty desktop, loading screen, or transition).'
    },
    {
      type: 'choice',
      name: 'screen_relation',
      instructions: 'Classify how this screenshot relates to the previously read entries and current active entry.',
      choices: [
        { value: 'same_content', description: 'The main visible content matches a previously read page or section.' },
        { value: 'continuation_of_current', description: 'Same problem, paper, or document as the current active entry, showing a newly visible section (scrolling down or slightly back up to reveal a previously skipped or cut-off section/criterion).' },
        { value: 'new_content', description: 'A new manga page, new problem, or unrelated readable content not yet read.' }
      ]
    },
    {
      type: 'choice',
      name: 'matched_page_id',
      instructions: 'Select which previously read entry matches this screenshot when screen_relation is same_content; otherwise choose none.',
      choices: matchedChoices
    },
    {
      type: 'predicate',
      name: 'is_incremental_typing_only',
      instructions: 'Determine whether the change is only incremental code typing/editing in an editor while the problem statement or main reading content is unchanged.'
    },
    {
      type: 'predicate',
      name: 'has_new_error_or_test_failure',
      instructions: 'Determine whether the screenshot shows a new compiler error, runtime error, or failed test case.'
    },
    {
      type: 'choice',
      name: 'content_type',
      instructions: 'Classify the dominant type of readable content in the screenshot.',
      choices: [
        { value: 'manga', description: 'Manga, comic, or illustrated dialogue panels.' },
        { value: 'paper', description: 'Scientific paper, academic PDF, or equation-heavy article.' },
        { value: 'coding_test', description: 'Coding problem or split-screen coding test with editor.' },
        { value: 'docs', description: 'Technical documentation, API reference, or prose.' },
        { value: 'other', description: 'Other readable content or unclear.' }
      ]
    }
  ];
}

function parseScreenDecisionsPayload(payload, validPageIds = [], thresholds = DEFAULT_SCREEN_THRESHOLDS, source = 'gemini-decisions') {
  let answers = {};
  if (Array.isArray(payload?.answers)) {
    for (const item of payload.answers) {
      if (item && typeof item === 'object' && typeof item.name === 'string' && item.name) {
        answers[item.name] = item;
      }
    }
  } else if (payload?.answers && typeof payload.answers === 'object') {
    answers = payload.answers;
  } else {
    return null;
  }

  const allowedPages = ['none', ...validPageIds];
  const readableProb = readNoulScore(answers.has_readable_content);
  const typingProb = readNoulScore(answers.is_incremental_typing_only);
  const errorProb = readNoulScore(answers.has_new_error_or_test_failure);
  const screenRelation = readChoiceValue(answers.screen_relation, SCREEN_RELATIONS, 'new_content');
  const rawMatch = readChoiceValue(answers.matched_page_id, allowedPages, 'none');
  const matchedPageId = rawMatch === 'none' ? null : rawMatch;
  const contentType = readChoiceValue(answers.content_type, CONTENT_TYPES, 'other');

  return {
    source,
    hasReadableContent: readableProb >= thresholds.hasReadableContent,
    readableProbability: readableProb,
    screenRelation,
    matchedPageId,
    isIncrementalTypingOnly: typingProb >= thresholds.isIncrementalTypingOnly,
    typingProbability: typingProb,
    hasNewErrorOrTestFailure: errorProb >= thresholds.hasNewErrorOrTestFailure,
    errorProbability: errorProb,
    contentType
  };
}

class ScreenDecisionsRouter {
  constructor(options = {}) {
    this.resolveGeminiApiKey = options.resolveGeminiApiKey || options.resolveApiKey || (async () => null);
    this.resolveOpenAiApiKey = options.resolveOpenAiApiKey || (async () => null);
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.geminiUrl = options.geminiUrl || options.url || GEMINI_DECISIONS_URL;
    this.geminiModel = options.geminiModel || options.model || GEMINI_DECISION_MODEL;
    this.openaiUrl = options.openaiUrl || OPENAI_DECISIONS_URL;
    this.openaiModel = options.openaiModel || OPENAI_DECISION_MODEL;
    this.timeoutMs = options.timeoutMs || DEFAULT_SCREEN_DECISION_TIMEOUT_MS;
    this.thresholds = { ...DEFAULT_SCREEN_THRESHOLDS, ...(options.thresholds || {}) };
  }

  async resolveTrimmedKey(resolver) {
    try {
      const value = await resolver();
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    } catch {
      return null;
    }
  }

  createTimeoutSignal(signal) {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
  }

  async evaluateWithGemini({ text, imageBase64, mimeType, validPageIds, signal }) {
    const apiKey = await this.resolveTrimmedKey(this.resolveGeminiApiKey);
    if (!apiKey) return null;
    const response = await this.fetchImpl(this.geminiUrl, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({
        model: this.geminiModel,
        input: [
          { text },
          { inlineData: { mimeType, data: imageBase64 } }
        ],
        questions: buildGeminiScreenQuestions(validPageIds)
      }),
      signal: this.createTimeoutSignal(signal)
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    return parseScreenDecisionsPayload(payload, validPageIds, this.thresholds, 'gemini-decisions');
  }

  async evaluateWithOpenAi({ text, imageBase64, mimeType, validPageIds, signal }) {
    const apiKey = await this.resolveTrimmedKey(this.resolveOpenAiApiKey);
    if (!apiKey) return null;
    const response = await this.fetchImpl(this.openaiUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({
        model: this.openaiModel,
        input: [
          { type: 'input_text', text },
          { type: 'input_image', image_url: `data:${mimeType};base64,${imageBase64}` }
        ],
        questions: buildOpenAiScreenQuestions(validPageIds)
      }),
      signal: this.createTimeoutSignal(signal)
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    return parseScreenDecisionsPayload(payload, validPageIds, this.thresholds, 'openai-decisions');
  }

  async evaluate({ provider, imageBase64, mimeType = 'image/jpeg', preset = 'auto', currentEntry = null, cachedEntries = [], signal } = {}) {
    if (!imageBase64 || typeof imageBase64 !== 'string') return null;
    if (typeof this.fetchImpl !== 'function') return null;
    if (provider !== 'gemini' && provider !== 'openai') return null;

    const recent = sanitizeIndexEntries(cachedEntries);
    const validPageIds = recent.map((entry) => entry.pageId);
    const text = buildScreenDecisionPrompt({ preset, currentEntry, cachedEntries: recent });
    try {
      if (provider === 'gemini') {
        return await this.evaluateWithGemini({ text, imageBase64, mimeType, validPageIds, signal });
      }
      if (provider === 'openai') {
        return await this.evaluateWithOpenAi({ text, imageBase64, mimeType, validPageIds, signal });
      }
    } catch {
      return null;
    }
    return null;
  }
}

module.exports = {
  CONTENT_TYPES,
  DEFAULT_SCREEN_DECISION_TIMEOUT_MS,
  DEFAULT_SCREEN_THRESHOLDS,
  GEMINI_DECISIONS_URL,
  GEMINI_DECISION_MODEL,
  MAX_INDEXED_PAGES,
  OPENAI_DECISIONS_URL,
  OPENAI_DECISION_MODEL,
  SCREEN_RELATIONS,
  ScreenDecisionsRouter,
  buildGeminiScreenQuestions,
  buildOpenAiScreenQuestions,
  buildScreenDecisionPrompt,
  parseScreenDecisionsPayload
};
