'use strict';

const GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const GEMINI_DECISION_MODEL = 'gemini-decision-2';
const OPENAI_DECISIONS_URL = 'https://api.openai.com/v1/decisions';
const OPENAI_DECISION_MODEL = 'gpt-6-luna';
const DEFAULT_DECISION_TIMEOUT_MS = 3500;

const DEFAULT_THRESHOLDS = Object.freeze({
  needsEnglishTranslation: 0.7,
  isDirectQuestion: 0.75,
  hasNewJargonOrAcronym: 0.75,
  topicShiftOrDecision: 0.75
});

const QUESTION_CATEGORIES = Object.freeze([
  'technical',
  'clarification',
  'status',
  'decision',
  'behavioral',
  'none'
]);

const ENGLISH_STOPWORDS = new Set([
  'the', 'is', 'are', 'was', 'were', 'be', 'been', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'can', 'could', 'should', 'we',
  'you', 'they', 'this', 'that', 'with', 'for', 'from', 'about', 'before',
  'after', 'need', 'ship', 'release', 'today', 'friday', 'what', 'how', 'when'
]);

const NON_ENGLISH_HINTS = /\b(?:apakah|bagaimana|gimana|kenapa|mengapa|kapan|berapa|siapa|dimana|kemana|bisa|kita|kami|saya|gue|kamu|untuk|dengan|yang|tidak|belum|sudah|udah|nanti|sebelum|setelah|tolong|menurut|jadi|karena|jelasin|jelaskan|kendala|masalah)\b/i;
const QUESTION_HINTS = new RegExp(
  [
    '[?\\uff1f\\u061f]',
    '(?:ますか|ですか|でしょうか|できますか|ありますか|いますか|ませんか|どうですか|いかがですか|教えてください|教えていただけますか|聞かせてください|お願いできますか)',
    '\\b(?:apakah|bagaimana|gimana|kenapa|mengapa|kapan|berapa|siapa|dimana|di\\s+mana|kemana|ke\\s+mana|ngapain)\\b',
    '\\bapa\\s+(?:itu|aja|saja|sih|bedanya|maksudnya|kabar|penyebabnya|alasannya|solusinya|langkah|rencana|dampaknya|efeknya|perbedaannya|masalahnya|kendalanya|hasilnya|statusnya|yang)\\b',
    '\\bada\\s+(?:apa|pertanyaan|kendala|blocker|masalah|update|saran|masukan)\\b',
    '\\bbisa\\s+(?:gak|nggak|ga|enggak|tidak|kita|kamu|lu|lo|anda|kalian|jelasin|jelaskan|bantu|tolong|kasih\\s+tahu|diceritain|dijelasin|dijelaskan)\\b',
    '\\b(?:menurut\\s+(?:kamu|lu|lo|anda|kalian|kita)|kira-kira|boleh\\s+(?:tanya|nanya|tau|tahu)|mau\\s+(?:tanya|nanya)|coba\\s+(?:jelasin|jelaskan|ceritain|ceritakan)|jelasin\\s+dong|jelaskan\\s+dong|yang\\s+mana|mana\\s+yang|kok\\s+bisa|(?:udah|sudah)\\s+\\S+(?:\\s+\\S+)?\\s+belum|(?:bener|betul)\\s+(?:gak|ga|nggak|tidak))\\b',
    '\\b(?:can|could|would|should|will|shall|may|might)\\s+(?:you|we|i|they|he|she|it|this|that|there)\\b',
    '\\bwhat(?:\'s|\\s+(?:is|are|was|were|do|does|did|will|would|should|can|could|have|has|about))\\b',
    '\\bhow(?:\'s|\\s+(?:is|are|was|were|do|does|did|can|could|will|would|should|long|much|many|about|come))\\b',
    '\\bwhen(?:\'s|\\s+(?:is|are|was|were|can|could|will|would|do|does|did|should))\\b',
    '\\bwhere(?:\'s|\\s+(?:is|are|was|were|do|does|did|can|could|will|should))\\b',
    '\\bwhy(?:\'s|\\s+(?:is|are|was|were|do|does|did|can|could|would|should|not|don\'t|didn\'t|can\'t|won\'t|haven\'t|isn\'t|aren\'t))\\b',
    '\\bwho(?:\'s|\\s+(?:is|are|was|were|will|would|can|could|do|does|did|should))\\b',
    '\\bwhich\\s+(?:one|is|are|do|does|did|should|would|can|way|option)\\b',
    '\\b(?:do|does|did)\\s+(?:you|we|they|it|this|that)\\b',
    '\\b(?:have|has|had)\\s+(?:you|we|they)\\b',
    '\\b(?:is|are|was|were)\\s+(?:there|it|this|that|we|you|they)\\b',
    '\\b(?:tell\\s+me\\s+about|walk\\s+me\\s+through|explain\\s+(?:how|why|what|the)|any\\s+(?:questions|thoughts|updates|blockers|concerns|feedback)|thoughts\\s+on|status\\s+on)\\b'
  ].join('|'),
  'i'
);
const STATUS_QUESTION_HINTS = /\b(?:status|timeline|progress|blocker|eta|deadline|on\s+track|ready|selesai|sampai\s+mana|kendala|udah\s+\S+\s+belum|sudah\s+\S+\s+belum|kapan)\b|進捗|状況|スケジュール|納期/i;
const DECISION_QUESTION_HINTS = /\b(?:decide|decision|approve|approval|trade-?off|go\/no-go|should\s+we|option|pilih|keputusan|sepakat|setuju|mana\s+yang|yang\s+mana)\b|決定|承認|どちら/i;
const BEHAVIORAL_QUESTION_HINTS = /\b(?:tell\s+me\s+about|experience|past\s+work|conflict|leadership|pengalaman|ceritain|ceritakan|introduce\s+yourself)\b|自己\s*紹介|経験|経歴/i;
const CLARIFICATION_QUESTION_HINTS = /\b(?:clarify|mean\s+by|maksudnya|scope|requirement|example|contoh)\b|意味|詳しく|具体的/i;
const DECISION_HINTS = /\b(?:decided|decision|agreed|approve|approved|action\s+item|let's\s+go\s+with|we\s+will|sepakat|keputusan|setuju|jadi\s+kita|target|deadline|freeze)\b/i;
const ACRONYM_HINTS = /\b[A-Z]{2,6}\b/;

function buildDecisionQuestions() {
  return {
    needs_english_translation: {
      type: 'noul',
      instructions: 'Determine whether the latest transcript segment is primarily in a non-English language and needs English translation.',
      criteria: {
        true_description: 'The latest segment is primarily written/spoken in a language other than English (for example Indonesian, Japanese, Spanish, etc.).',
        false_description: 'The latest segment is already in English or has no meaningful translatable words.'
      }
    },
    is_direct_question: {
      type: 'noul',
      instructions: 'Determine whether the latest transcript segment asks a question or requests input/confirmation from the meeting participant.',
      criteria: {
        true_description: 'The speaker asks a direct or implicit question that expects an answer, status update, technical explanation, or decision.',
        false_description: 'The speaker is making a statement, small talk, or rhetorical remark that does not require an answer.'
      }
    },
    question_category: {
      type: 'choice',
      instructions: 'Classify the type of question in the latest segment.',
      criteria: {
        technical: 'Architecture, code, performance, debugging, infrastructure, or technical design question.',
        clarification: 'Asking to clarify requirements, scope, or what someone meant.',
        status: 'Asking about timeline, progress, blockers, or delivery readiness.',
        decision: 'Asking for a trade-off call, approval, or go/no-go decision.',
        behavioral: 'Interview or experience question about past work, leadership, or collaboration.',
        none: 'Not a question.'
      }
    },
    has_new_jargon_or_acronym: {
      type: 'noul',
      instructions: 'Determine whether the latest transcript segment introduces a technical term, acronym, or domain-specific jargon worth defining in a meeting glossary.',
      criteria: {
        true_description: 'Contains a specific technical term, acronym, system name, or domain jargon (for example TTL, write-through, code freeze, p99, RFC, Envoy).',
        false_description: 'Uses only everyday conversational language.'
      }
    },
    topic_shift_or_decision: {
      type: 'noul',
      instructions: 'Determine whether the latest transcript segment introduces a meaningful key point, decision, commitment, or topic shift worth updating the rolling meeting summary.',
      criteria: {
        true_description: 'Contains a concrete key point, agreement, decision, deadline, risk, or shift to a new agenda item.',
        false_description: 'Filler, acknowledgement, or minor continuation with no new summary-worthy facts.'
      }
    }
  };
}

function buildOpenAiDecisionQuestions() {
  return [
    {
      type: 'predicate',
      name: 'needs_english_translation',
      instructions: 'Determine whether the latest transcript segment is primarily in a non-English language and needs English translation.'
    },
    {
      type: 'predicate',
      name: 'is_direct_question',
      instructions: 'Determine whether the latest transcript segment asks a direct or implicit question or requests input/confirmation from the meeting participant.'
    },
    {
      type: 'choice',
      name: 'question_category',
      instructions: 'Classify the type of question in the latest segment.',
      choices: [
        { value: 'technical', description: 'Architecture, code, performance, debugging, infrastructure, or technical design question.' },
        { value: 'clarification', description: 'Asking to clarify requirements, scope, or what someone meant.' },
        { value: 'status', description: 'Asking about timeline, progress, blockers, or delivery readiness.' },
        { value: 'decision', description: 'Asking for a trade-off call, approval, or go/no-go decision.' },
        { value: 'behavioral', description: 'Interview or experience question about past work, self-introduction, leadership, or collaboration.' },
        { value: 'none', description: 'Not a question.' }
      ]
    },
    {
      type: 'predicate',
      name: 'has_new_jargon_or_acronym',
      instructions: 'Determine whether the latest transcript segment introduces a technical term, acronym, or domain-specific jargon worth defining in a meeting glossary.'
    },
    {
      type: 'predicate',
      name: 'topic_shift_or_decision',
      instructions: 'Determine whether the latest transcript segment introduces a meaningful key point, decision, commitment, or topic shift worth updating the rolling meeting summary.'
    }
  ];
}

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

function readChoice(answer) {
  if (!answer || typeof answer !== 'object') return 'none';
  const raw = answer.choice ?? answer.selected ?? answer.selected_option ?? answer.value;
  const choice = typeof raw === 'string' ? raw.trim().toLowerCase() : 'none';
  return QUESTION_CATEGORIES.includes(choice) ? choice : 'none';
}

function parseDecisionsPayload(payload, thresholds = DEFAULT_THRESHOLDS, source = 'gemini-decisions') {
  let answers = {};
  if (Array.isArray(payload?.answers)) {
    for (const item of payload.answers) {
      if (item && typeof item === 'object' && typeof item.name === 'string' && item.name) {
        answers[item.name] = item;
      }
    }
  } else if (payload?.answers && typeof payload.answers === 'object') {
    answers = payload.answers;
  }
  const translationProb = readNoulScore(answers.needs_english_translation);
  const questionProb = readNoulScore(answers.is_direct_question);
  const jargonProb = readNoulScore(answers.has_new_jargon_or_acronym);
  const summaryProb = readNoulScore(answers.topic_shift_or_decision);
  const category = readChoice(answers.question_category);
  const questionConfidence = Number.isFinite(Number(answers.is_direct_question?.confidence))
    ? Math.max(0, Math.min(1, Number(answers.is_direct_question.confidence)))
    : questionProb;

  return {
    source,
    needsEnglishTranslation: translationProb >= thresholds.needsEnglishTranslation,
    translationProbability: translationProb,
    isDirectQuestion: questionProb >= thresholds.isDirectQuestion,
    questionProbability: questionProb,
    questionConfidence,
    questionCategory: questionProb >= thresholds.isDirectQuestion ? category : 'none',
    hasNewJargonOrAcronym: jargonProb >= thresholds.hasNewJargonOrAcronym,
    jargonProbability: jargonProb,
    topicShiftOrDecision: summaryProb >= thresholds.topicShiftOrDecision,
    summaryProbability: summaryProb
  };
}

function parseOpenAiDecisionsPayload(payload, thresholds = DEFAULT_THRESHOLDS) {
  return parseDecisionsPayload(payload, thresholds, 'openai-decisions');
}

function parseLlmDecisionResponse(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = (fenced ? fenced[1] : raw).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const needsEnglishTranslation = Boolean(parsed.needsEnglishTranslation ?? parsed.needs_english_translation);
  const isDirectQuestion = Boolean(parsed.isDirectQuestion ?? parsed.is_direct_question);
  const rawCategory = String(parsed.questionCategory ?? parsed.question_category ?? 'none').trim().toLowerCase();
  const questionCategory = isDirectQuestion
    ? (QUESTION_CATEGORIES.includes(rawCategory) && rawCategory !== 'none' ? rawCategory : 'technical')
    : 'none';
  const hasNewJargonOrAcronym = Boolean(parsed.hasNewJargonOrAcronym ?? parsed.has_new_jargon_or_acronym);
  const topicShiftOrDecision = Boolean(parsed.topicShiftOrDecision ?? parsed.topic_shift_or_decision);
  const rawConfidence = Number(parsed.questionConfidence ?? parsed.question_confidence);
  const questionConfidence = Number.isFinite(rawConfidence)
    ? Math.max(0, Math.min(1, rawConfidence))
    : (isDirectQuestion ? 0.85 : 0.15);

  return {
    source: 'llm',
    needsEnglishTranslation,
    translationProbability: needsEnglishTranslation ? 0.9 : 0.1,
    isDirectQuestion,
    questionProbability: isDirectQuestion ? questionConfidence : 0.1,
    questionConfidence,
    questionCategory,
    hasNewJargonOrAcronym,
    jargonProbability: hasNewJargonOrAcronym ? 0.85 : 0.1,
    topicShiftOrDecision,
    summaryProbability: topicShiftOrDecision ? 0.85 : 0.15
  };
}

function classifyHeuristicQuestionCategory(text) {
  if (STATUS_QUESTION_HINTS.test(text)) return 'status';
  if (DECISION_QUESTION_HINTS.test(text)) return 'decision';
  if (BEHAVIORAL_QUESTION_HINTS.test(text)) return 'behavioral';
  if (CLARIFICATION_QUESTION_HINTS.test(text)) return 'clarification';
  return 'technical';
}

function evaluateHeuristic(latestText) {
  const text = String(latestText || '').trim();
  const words = text.toLowerCase().match(/[a-z]+/g) || [];
  const englishHits = words.filter((word) => ENGLISH_STOPWORDS.has(word)).length;
  const hasNonLatin = /[^\u0000-\u007f]/.test(text);
  const looksNonEnglish = Boolean(text) && (
    hasNonLatin
    || NON_ENGLISH_HINTS.test(text)
    || (words.length >= 4 && englishHits === 0)
  );
  const isQuestion = QUESTION_HINTS.test(text);
  const hasJargon = ACRONYM_HINTS.test(text);
  const isDecision = DECISION_HINTS.test(text);

  return {
    source: 'heuristic',
    needsEnglishTranslation: looksNonEnglish,
    translationProbability: looksNonEnglish ? 0.85 : 0.1,
    isDirectQuestion: isQuestion,
    questionProbability: isQuestion ? 0.8 : 0.1,
    questionConfidence: isQuestion ? 0.8 : 0.9,
    questionCategory: isQuestion ? classifyHeuristicQuestionCategory(text) : 'none',
    hasNewJargonOrAcronym: hasJargon,
    jargonProbability: hasJargon ? 0.8 : 0.1,
    topicShiftOrDecision: isDecision,
    summaryProbability: isDecision ? 0.8 : 0.2
  };
}

function buildDecisionInput(segment, recentSegments = []) {
  const history = recentSegments
    .slice(-5)
    .map((item) => `[${item.timestampMs} ms] ${item.text}`)
    .join('\n');
  return [
    history ? `Recent meeting transcript:\n${history}` : '',
    `Latest transcript segment:\n[${segment.timestampMs} ms] ${segment.text}`
  ].filter(Boolean).join('\n\n');
}

class GeminiDecisionsRouter {
  constructor(options = {}) {
    this.resolveApiKey = options.resolveApiKey || (async () => null);
    this.resolveOpenAiApiKey = options.resolveOpenAiApiKey || (async () => null);
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.url = options.url || GEMINI_DECISIONS_URL;
    this.model = options.model || GEMINI_DECISION_MODEL;
    this.openaiUrl = options.openaiUrl || OPENAI_DECISIONS_URL;
    this.openaiModel = options.openaiModel || OPENAI_DECISION_MODEL;
    this.timeoutMs = options.timeoutMs || DEFAULT_DECISION_TIMEOUT_MS;
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) };
  }

  async resolveTrimmedKey(resolver) {
    try {
      const resolved = await resolver();
      return typeof resolved === 'string' && resolved.trim() ? resolved.trim() : null;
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

  async evaluateWithGemini(segment, recentSegments, signal) {
    const apiKey = await this.resolveTrimmedKey(this.resolveApiKey);
    if (!apiKey) return null;
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({
        model: this.model,
        input: buildDecisionInput(segment, recentSegments),
        questions: buildDecisionQuestions()
      }),
      signal: this.createTimeoutSignal(signal)
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    return parseDecisionsPayload(payload, this.thresholds, 'gemini-decisions');
  }

  async evaluateWithOpenAi(segment, recentSegments, signal) {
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
        input: buildDecisionInput(segment, recentSegments),
        questions: buildOpenAiDecisionQuestions()
      }),
      signal: this.createTimeoutSignal(signal)
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    return parseOpenAiDecisionsPayload(payload, this.thresholds);
  }

  async evaluate({ provider, decisionMode = 'decision', segment, recentSegments = [], signal, runLlm } = {}) {
    const text = typeof segment?.text === 'string' ? segment.text.trim() : '';
    if (!text) {
      return {
        source: 'empty',
        needsEnglishTranslation: false,
        translationProbability: 0,
        isDirectQuestion: false,
        questionProbability: 0,
        questionConfidence: 0,
        questionCategory: 'none',
        hasNewJargonOrAcronym: false,
        jargonProbability: 0,
        topicShiftOrDecision: false,
        summaryProbability: 0
      };
    }

    if (decisionMode === 'llm') {
      if (typeof runLlm === 'function') {
        try {
          const llmText = await runLlm(buildDecisionInput(segment, recentSegments), signal);
          const parsed = parseLlmDecisionResponse(llmText);
          if (parsed) return parsed;
        } catch {
          // Fall back to local heuristic when LLM routing fails.
        }
      }
      return evaluateHeuristic(text);
    }

    if (typeof this.fetchImpl !== 'function') {
      return evaluateHeuristic(text);
    }

    try {
      if (provider === 'gemini') {
        const result = await this.evaluateWithGemini(segment, recentSegments, signal);
        if (result) return result;
      } else if (provider === 'openai') {
        const result = await this.evaluateWithOpenAi(segment, recentSegments, signal);
        if (result) return result;
      }
    } catch {
      // Fall back to local heuristic on network/timeout/JSON errors.
    }
    return evaluateHeuristic(text);
  }
}

module.exports = {
  DEFAULT_DECISION_TIMEOUT_MS,
  DEFAULT_THRESHOLDS,
  GEMINI_DECISIONS_URL,
  GEMINI_DECISION_MODEL,
  OPENAI_DECISIONS_URL,
  OPENAI_DECISION_MODEL,
  QUESTION_CATEGORIES,
  GeminiDecisionsRouter,
  buildDecisionInput,
  buildDecisionQuestions,
  buildOpenAiDecisionQuestions,
  evaluateHeuristic,
  parseDecisionsPayload,
  parseLlmDecisionResponse,
  parseOpenAiDecisionsPayload
};
