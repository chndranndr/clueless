'use strict';

const { randomUUID } = require('node:crypto');
const { logger } = require('../shared/logger');
const { GeminiDecisionsRouter } = require('./gemini-decisions-router');

const DEFAULT_ASSIST_COOLDOWN_MS = 8000;
const DEFAULT_ROLLING_CADENCE_SEGMENTS = 6;
const MAX_TRANSLATION_CONCURRENCY = 2;
const MAX_GLOSSARY_ENTRIES = 40;
const FAST_MODELS = Object.freeze({
  gemini: 'gemini-2.5-flash'
});

function normalizeKey(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function parseBulletList(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim().replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/, '').trim())
    .filter(Boolean);
}

function parseAssistDraft(text) {
  const input = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!input) return { talkingPoints: [], translations: [] };
  const headingMatch = /^##\s*(?:English\s+Translation|Translation(?:\s*\(EN\))?)\s*$/im.exec(input);
  if (!headingMatch) {
    return {
      talkingPoints: parseBulletList(input).slice(0, 4),
      translations: []
    };
  }
  const primaryRaw = input
    .slice(0, headingMatch.index)
    .replace(/^##\s*(?:Talking\s+Points|Draft(?:\s+Answer)?|Suggested\s+Response)\s*$/gim, '')
    .trim();
  const translationRaw = input.slice(headingMatch.index + headingMatch[0].length).trim();
  return {
    talkingPoints: parseBulletList(primaryRaw).slice(0, 4),
    translations: parseBulletList(translationRaw).slice(0, 4)
  };
}

function parseRollingSummary(text) {
  const input = String(text || '').replace(/\r\n?/g, '\n').trim();
  const matches = [...input.matchAll(/^##\s*(Key Points|Decisions)\s*$/gim)];
  let keyPoints = [];
  let decisions = [];
  for (let i = 0; i < matches.length; i += 1) {
    const heading = matches[i][1].toLowerCase();
    const start = matches[i].index + matches[i][0].length;
    const end = matches[i + 1]?.index ?? input.length;
    const items = parseBulletList(input.slice(start, end)).slice(0, 6);
    if (heading === 'key points') keyPoints = items;
    else if (heading === 'decisions') decisions = items;
  }
  return { keyPoints, decisions };
}

function parseGlossaryEntries(text, timestampMs) {
  const entries = [];
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/, '').trim();
    if (!line) continue;
    const match = /^\*{0,2}([^:*—–-]{2,48})\*{0,2}\s*(?::|—|–|-)\s*(.{6,240})$/.exec(line);
    if (!match) continue;
    const term = match[1].trim();
    const definition = match[2].trim();
    if (term && definition) {
      entries.push({ term, definition, firstSeenMs: Math.max(0, Math.round(Number(timestampMs) || 0)) });
    }
  }
  return entries;
}

class MeetingCopilotService {
  constructor(options = {}) {
    this.gateway = options.gateway;
    this.settingsStore = options.settingsStore;
    this.knowledgeStore = options.knowledgeStore || null;
    this.router = options.router || new GeminiDecisionsRouter({
      resolveApiKey: () => this.gateway?.getGeminiApiKey?.(),
      resolveOpenAiApiKey: () => this.gateway?.getOpenAiApiKey?.()
    });
    this.emit = typeof options.emit === 'function' ? options.emit : (() => {});
    this.assistCooldownMs = options.assistCooldownMs ?? DEFAULT_ASSIST_COOLDOWN_MS;
    this.rollingCadenceSegments = options.rollingCadenceSegments ?? DEFAULT_ROLLING_CADENCE_SEGMENTS;
    this.sessions = new Map();
  }

  startSession(meetingId) {
    this.cancelSession(meetingId);
    const session = {
      meetingId,
      abortController: new AbortController(),
      stopped: false,
      translations: new Map(),
      recentSegments: [],
      rollingSummary: { keyPoints: [], decisions: [], updatedAt: null },
      glossary: new Map(),
      lastSummarySegmentCount: 0,
      summaryInFlight: false,
      lastGlossarySegmentCount: 0,
      glossaryInFlight: false,
      activeAssistController: null,
      lastAssistAt: 0,
      lastAssistQuestionKey: '',
      inFlight: new Set(),
      translationQueue: [],
      activeTranslations: 0
    };
    this.sessions.set(meetingId, session);
    return session;
  }

  getSnapshot(meetingId) {
    const session = this.sessions.get(meetingId);
    if (!session) {
      return {
        translations: new Map(),
        rollingSummary: null,
        glossary: []
      };
    }
    return {
      translations: new Map(session.translations),
      rollingSummary: session.rollingSummary.updatedAt ? {
        keyPoints: [...session.rollingSummary.keyPoints],
        decisions: [...session.rollingSummary.decisions],
        updatedAt: session.rollingSummary.updatedAt
      } : null,
      glossary: [...session.glossary.values()].map((entry) => ({ ...entry }))
    };
  }

  stopSession(meetingId) {
    const snapshot = this.getSnapshot(meetingId);
    this.cancelSession(meetingId);
    return snapshot;
  }

  cancelSession(meetingId) {
    const session = this.sessions.get(meetingId);
    if (!session) return;
    session.stopped = true;
    session.translationQueue.length = 0;
    try { session.activeAssistController?.abort(); } catch {}
    try { session.abortController.abort(); } catch {}
    this.sessions.delete(meetingId);
  }

  cleanup() {
    for (const meetingId of [...this.sessions.keys()]) {
      this.cancelSession(meetingId);
    }
  }

  track(session, promise) {
    session.inFlight.add(promise);
    promise.finally(() => session.inFlight.delete(promise));
    return promise;
  }

  async flush(meetingId) {
    const session = this.sessions.get(meetingId);
    if (!session) return;
    while (session.inFlight.size > 0) {
      await Promise.allSettled([...session.inFlight]);
    }
  }

  resolveModelForCopilot(settings) {
    if (settings.model && settings.model !== 'default') return settings.model;
    return FAST_MODELS[settings.provider] || 'default';
  }

  async runPi(session, { requestId, text, contextText, systemPrompt, signal }, onDelta) {
    if (!this.gateway || session.stopped || signal?.aborted) return null;
    const settings = this.settingsStore.getPublicSettings();
    const request = {
      requestId,
      sessionId: session.meetingId,
      source: 'text',
      text,
      contextText,
      contextPolicy: 'none',
      provider: settings.provider,
      model: this.resolveModelForCopilot(settings),
      skill: 'general',
      language: 'auto',
      systemPrompt
    };
    const runner = typeof this.gateway.runDetachedRequest === 'function'
      ? (req, cb, sig) => this.gateway.runDetachedRequest(req, cb, sig)
      : async (req, cb) => {
          let collected = '';
          const events = await this.gateway.executeRequest(req, (event) => {
            if (event.type === 'delta') {
              collected += event.delta || '';
              cb?.(event);
            }
          });
          const terminal = events?.[events.length - 1];
          return { status: terminal?.type === 'completed' ? 'completed' : 'failed', text: collected };
        };
    return runner(request, (event) => {
      if (event?.type === 'delta' && event.delta && !session.stopped && !signal?.aborted) {
        onDelta?.(event.delta);
      }
    }, signal);
  }

  onTranscriptSegment(meetingId, segment, emitOverride) {
    const session = this.sessions.get(meetingId);
    if (!session || session.stopped || !segment?.final) return null;
    const text = typeof segment.text === 'string' ? segment.text.trim() : '';
    if (!text) return null;

    const emit = typeof emitOverride === 'function' ? emitOverride : this.emit;
    const recentBefore = session.recentSegments.slice(-5);
    session.recentSegments.push({
      segmentId: segment.segmentId,
      timestampMs: segment.timestampMs,
      text
    });

    const settings = this.settingsStore.getPublicSettings();
    const decisionMode = settings.meetingDecisionMode === 'llm' ? 'llm' : 'decision';
    const task = (async () => {
      const decision = await this.router.evaluate({
        provider: settings.provider,
        decisionMode,
        segment: { segmentId: segment.segmentId, timestampMs: segment.timestampMs, text },
        recentSegments: recentBefore,
        signal: session.abortController.signal,
        runLlm: decisionMode === 'llm'
          ? async (decisionInput, sig) => {
              const result = await this.runPi(session, {
                requestId: `decide_${session.meetingId}_${segment.segmentId}`,
                text: 'Classify the latest meeting transcript segment. Return ONLY a compact JSON object with keys: needsEnglishTranslation (boolean), isDirectQuestion (boolean), questionCategory ("technical"|"clarification"|"status"|"decision"|"behavioral"|"none"), questionConfidence (0..1), hasNewJargonOrAcronym (boolean), topicShiftOrDecision (boolean).',
                contextText: decisionInput,
                systemPrompt: 'You are a fast meeting event classifier. Output valid JSON only with no markdown or commentary.',
                signal: sig
              });
              return result?.status === 'completed' ? result.text : '';
            }
          : undefined
      });
      if (session.stopped || session.abortController.signal.aborted) return;

      // Lane 1: Live Translation -> EN
      if (settings.meetingLiveTranslation === true && decision.needsEnglishTranslation) {
        this.enqueueTranslation(session, segment, emit);
      }

      // Lane 2: Live Assist (Question Detector + Answer Recommender)
      if (settings.meetingLiveAssist !== false && decision.isDirectQuestion) {
        this.triggerLiveAssist(session, segment, decision, emit);
      }

      // Lane 3: Rolling Summary
      const sinceSummary = session.recentSegments.length - session.lastSummarySegmentCount;
      if (
        settings.meetingRollingNotes !== false
        && !session.summaryInFlight
        && (decision.topicShiftOrDecision || sinceSummary >= this.rollingCadenceSegments)
      ) {
        this.triggerRollingSummary(session, emit);
      }

      // Lane 4: Rolling Glossary
      const sinceGlossary = session.recentSegments.length - session.lastGlossarySegmentCount;
      if (
        settings.meetingRollingNotes !== false
        && !session.glossaryInFlight
        && (decision.hasNewJargonOrAcronym || sinceGlossary >= this.rollingCadenceSegments)
      ) {
        this.triggerRollingGlossary(session, segment, emit);
      }
    })().catch(() => {
      // Background copilot failures never interrupt recording.
    });

    return this.track(session, task);
  }

  enqueueTranslation(session, segment, emit) {
    session.translationQueue.push({ segment, emit });
    this.drainTranslationQueue(session);
  }

  drainTranslationQueue(session) {
    while (!session.stopped && session.activeTranslations < MAX_TRANSLATION_CONCURRENCY && session.translationQueue.length > 0) {
      const next = session.translationQueue.shift();
      session.activeTranslations += 1;
      const promise = (async () => {
        try {
          const result = await this.runPi(session, {
            requestId: `translate_${session.meetingId}_${next.segment.segmentId}`,
            text: `Translate the following meeting utterance into clear, natural English. Return ONLY the English translation with no commentary.\n\nUtterance: ${next.segment.text}`,
            contextText: '',
            systemPrompt: 'You are a precise real-time meeting translator. Output only the English translation.',
            signal: session.abortController.signal
          });
          const translated = result?.status === 'completed' ? result.text.trim() : '';
          if (translated && !session.stopped) {
            session.translations.set(next.segment.segmentId, translated);
            next.emit({
              meetingId: session.meetingId,
              type: 'translation',
              segmentId: next.segment.segmentId,
              text: translated
            });
          }
        } finally {
          session.activeTranslations = Math.max(0, session.activeTranslations - 1);
          this.drainTranslationQueue(session);
        }
      })();
      this.track(session, promise);
    }
  }

  triggerLiveAssist(session, segment, decision, emit) {
    const now = Date.now();
    const questionKey = normalizeKey(segment.text);
    if (!questionKey) return;
    if (questionKey === session.lastAssistQuestionKey && (now - session.lastAssistAt) < this.assistCooldownMs) {
      return;
    }
    session.lastAssistAt = now;
    session.lastAssistQuestionKey = questionKey;

    // Preempt any older in-flight assist suggestion
    try { session.activeAssistController?.abort(); } catch {}
    const assistController = new AbortController();
    session.activeAssistController = assistController;
    const combinedSignal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([session.abortController.signal, assistController.signal])
      : assistController.signal;

    const assistId = `assist_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const category = decision.questionCategory && decision.questionCategory !== 'none'
      ? decision.questionCategory
      : 'technical';
    const confidence = Math.round((decision.questionConfidence || decision.questionProbability || 0.8) * 100);

    emit({
      meetingId: session.meetingId,
      type: 'assist-started',
      assistId,
      segmentId: segment.segmentId,
      question: segment.text,
      category,
      confidence
    });

    const promise = (async () => {
      const kbContext = this.knowledgeStore
        ? await this.knowledgeStore.buildContextForQuery(segment.text).catch(() => null)
        : null;
      if (session.stopped || combinedSignal.aborted) return;

      const rollingSummaryText = session.rollingSummary.updatedAt
        ? [
            session.rollingSummary.keyPoints.length ? `Key Points:\n- ${session.rollingSummary.keyPoints.join('\n- ')}` : '',
            session.rollingSummary.decisions.length ? `Decisions:\n- ${session.rollingSummary.decisions.join('\n- ')}` : ''
          ].filter(Boolean).join('\n')
        : '';
      const glossaryText = session.glossary.size
        ? [...session.glossary.values()].slice(-10).map((g) => `- ${g.term}: ${g.definition}`).join('\n')
        : '';
      const recentWindow = session.recentSegments
        .slice(-6)
        .map((item) => `[${item.timestampMs} ms] ${item.text}`)
        .join('\n');

      const contextParts = [
        kbContext?.promptContext ? `User Knowledge Base:\n${kbContext.promptContext}` : '',
        rollingSummaryText ? `Rolling Meeting Summary:\n${rollingSummaryText}` : '',
        glossaryText ? `Meeting Glossary:\n${glossaryText}` : '',
        `Recent Transcript:\n${recentWindow}`
      ].filter(Boolean).join('\n\n');

      const settings = this.settingsStore.getPublicSettings();
      const includeTranslation = settings.meetingLiveTranslation === true && decision.needsEnglishTranslation === true;
      const assistPrompt = includeTranslation
        ? `The speaker just asked (${category}): "${segment.text}"\nProvide 2-3 ultra-concise bullet talking points the user can say right now in the same language as the speaker, grounded in the provided Knowledge Base and meeting context.\nThen add a "## English Translation" section with matching concise English bullet translations for each talking point.`
        : `The speaker just asked (${category}): "${segment.text}"\nProvide 2-3 ultra-concise bullet talking points the user can say right now, grounded in the provided Knowledge Base and meeting context.`;

      const result = await this.runPi(
        session,
        {
          requestId: `assist_${session.meetingId}_${assistId}`,
          text: assistPrompt,
          contextText: contextParts,
          systemPrompt: 'You are a discreet real-time meeting copilot. Give 2-3 concise, concrete bullet talking points grounded strictly in the user knowledge base and transcript. Never invent metrics or commitments.',
          signal: combinedSignal
        },
        (delta) => {
          emit({
            meetingId: session.meetingId,
            type: 'assist-delta',
            assistId,
            delta
          });
        }
      );

      if (session.stopped || combinedSignal.aborted) return;
      if (result?.status === 'completed' && result.text.trim()) {
        const parsed = parseAssistDraft(result.text);
        emit({
          meetingId: session.meetingId,
          type: 'assist-completed',
          assistId,
          segmentId: segment.segmentId,
          question: segment.text,
          category,
          confidence,
          talkingPoints: parsed.talkingPoints,
          talkingPointTranslations: parsed.translations,
          text: result.text.trim()
        });
      } else {
        logger.warn('meeting_assist_failed', {
          status: result?.status || 'empty',
          code: result?.error?.code || 'ASSIST_FAILED'
        });
        emit({
          meetingId: session.meetingId,
          type: 'assist-failed',
          assistId,
          segmentId: segment.segmentId,
          question: segment.text,
          category,
          confidence,
          message: result?.error?.message || 'Could not generate talking points for this question.'
        });
      }
    })();

    this.track(session, promise);
  }

  triggerRollingSummary(session, emit) {
    session.summaryInFlight = true;
    const startIndex = session.lastSummarySegmentCount;
    const endIndex = session.recentSegments.length;
    const deltaSegments = session.recentSegments.slice(startIndex, endIndex);
    if (!deltaSegments.length) {
      session.summaryInFlight = false;
      return;
    }

    const promise = (async () => {
      try {
        const previous = session.rollingSummary.updatedAt
          ? [
              '## Key Points',
              ...session.rollingSummary.keyPoints.map((item) => `- ${item}`),
              '## Decisions',
              ...session.rollingSummary.decisions.map((item) => `- ${item}`)
            ].join('\n')
          : '(None yet)';
        const deltaText = deltaSegments.map((s) => `[${s.timestampMs} ms] ${s.text}`).join('\n');
        const result = await this.runPi(session, {
          requestId: `rolling_summary_${session.meetingId}_${endIndex}`,
          text: 'Update the rolling meeting summary with the new transcript lines. Return ONLY two Markdown sections: ## Key Points (max 5 concise bullets) and ## Decisions (max 5 concise bullets). Preserve prior valid points.',
          contextText: `Previous Rolling Summary:\n${previous}\n\nNew Transcript Segments:\n${deltaText}`,
          systemPrompt: 'You maintain a concise, factual rolling meeting summary. Never invent decisions or details.',
          signal: session.abortController.signal
        });
        if (session.stopped || session.abortController.signal.aborted) return;
        if (result?.status === 'completed' && result.text.trim()) {
          const parsed = parseRollingSummary(result.text);
          if (parsed.keyPoints.length || parsed.decisions.length) {
            session.rollingSummary = {
              keyPoints: parsed.keyPoints,
              decisions: parsed.decisions,
              updatedAt: Date.now()
            };
            session.lastSummarySegmentCount = endIndex;
            emit({
              meetingId: session.meetingId,
              type: 'rolling-summary',
              keyPoints: [...parsed.keyPoints],
              decisions: [...parsed.decisions],
              updatedAt: session.rollingSummary.updatedAt
            });
          }
        }
      } finally {
        session.summaryInFlight = false;
      }
    })();

    this.track(session, promise);
  }

  triggerRollingGlossary(session, segment, emit) {
    session.glossaryInFlight = true;
    const startIndex = session.lastGlossarySegmentCount;
    const endIndex = session.recentSegments.length;
    const deltaSegments = session.recentSegments.slice(startIndex, endIndex);
    if (!deltaSegments.length) {
      session.glossaryInFlight = false;
      return;
    }

    const promise = (async () => {
      try {
        const existingTerms = [...session.glossary.values()].map((e) => e.term).join(', ');
        const deltaText = deltaSegments.map((s) => `[${s.timestampMs} ms] ${s.text}`).join('\n');
        const result = await this.runPi(session, {
          requestId: `rolling_glossary_${session.meetingId}_${endIndex}`,
          text: 'Extract any new technical terms, acronyms, or domain jargon from the new transcript segments. Return one line per term formatted as "Term: concise 1-line definition". Return nothing if no notable terms appear.',
          contextText: `${existingTerms ? `Already defined terms: ${existingTerms}\n\n` : ''}New Transcript Segments:\n${deltaText}`,
          systemPrompt: 'You extract concise, accurate technical glossary entries from meeting transcripts.',
          signal: session.abortController.signal
        });
        if (session.stopped || session.abortController.signal.aborted) return;
        session.lastGlossarySegmentCount = endIndex;
        if (result?.status === 'completed' && result.text.trim()) {
          const extracted = parseGlossaryEntries(result.text, segment.timestampMs);
          let changed = false;
          for (const entry of extracted) {
            if (session.glossary.size >= MAX_GLOSSARY_ENTRIES) break;
            const key = normalizeKey(entry.term);
            if (!key) continue;
            if (!session.glossary.has(key)) {
              session.glossary.set(key, entry);
              changed = true;
            }
          }
          if (changed) {
            emit({
              meetingId: session.meetingId,
              type: 'rolling-glossary',
              entries: [...session.glossary.values()].map((entry) => ({ ...entry }))
            });
          }
        }
      } finally {
        session.glossaryInFlight = false;
      }
    })();

    this.track(session, promise);
  }
}

module.exports = {
  DEFAULT_ASSIST_COOLDOWN_MS,
  DEFAULT_ROLLING_CADENCE_SEGMENTS,
  MeetingCopilotService,
  parseAssistDraft,
  parseBulletList,
  parseGlossaryEntries,
  parseRollingSummary
};
