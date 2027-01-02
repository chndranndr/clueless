# Meeting Copilot & Knowledge Base Roadmap

This document is the session-spanning implementation roadmap for upgrading Clueless Meeting mode into a real-time **Meeting Copilot** with a local **Knowledge Base**, **Gemini Decisions API** routing, **4 parallel AI lanes**, and a reimagined 2-column overlay UI.

> **Pickup note:** Check the [Status Tracker](#status-tracker) at the bottom to see which phase is next. Run `npm run doctor` before starting any phase to confirm a clean baseline.

---

## 1. Product Goals

1. **Live Translation (→ English):** Automatically translate non-English meeting transcript segments into English inline below the original text, skipping segments that are already in English.
2. **Parallel Question Detection & Answer Recommendation ("Live Assist"):** Detect incoming questions directed at the participant in real time and stream concise, actionable talking points grounded in the user's Knowledge Base and rolling meeting context.
3. **Rolling Summary:** Incrementally maintain a structured live summary (`Key Points`, `Decisions`) throughout the meeting, which also acts as compressed memory for Live Assist.
4. **Rolling Glossary:** Continuously extract and define technical terms, acronyms, and project-specific jargon mentioned during the meeting.
5. **Local Knowledge Base ("Who I Am & What I'm Working On"):** Let the user configure reusable Context Profiles and attach local `.md`/`.txt`/`.json` reference notes so Live Assist answers reflect the user's actual role, projects, metrics, and constraints.
6. **Reimagined 2-Column Meeting Overlay:** Compact obsidian-dark + warm amber (`#d9a35f`) layout showing Live Assist + Bilingual Transcript on the left, Rolling Summary + Rolling Glossary on the right, and quick toggles (`EN Translate`, `Live Assist`, `KB` chip) in the command rail.

---

## 2. Architectural Invariants & Constraints

Every phase must preserve the invariants in [AGENTS.md](../AGENTS.md) and [docs/index.md](index.md):

- **Pi SDK Boundary:** All text generation (translations, suggested answers, rolling summary, glossary definitions, final meeting summary) routes through `@earendil-works/pi-coding-agent` in restricted sessions (`noTools: 'all'`, `noContextFiles: true`).
- **Gemini Decisions API Role:** When the active provider is `gemini`, `gemini-decision-2` may be used as an isolated, zero-output-token routing/classification gatekeeper (authenticated in the main process via `x-goog-api-key` from Pi auth). Non-Gemini providers use a lightweight heuristic + fast Pi classifier fallback.
- **Isolation from Main Overlay Chat:** `PiGateway` (`src/services/pi-gateway.js`) is intentionally single-active and aborts prior runs. Background Meeting Copilot lanes **must not** share `PiGateway.activeRun`; they must run through an independent, concurrency-bounded Pi runner in `MeetingCopilotService` so they never abort user Capture/Ask prompts or each other.
- **Credential Safety:** Raw API keys stay in the main process and never cross preload IPC or enter logs/exports.
- **Lean Implementation:** Prefer Node.js standard library; avoid adding vector databases or heavy dependencies.
- **Memory & Storage Hygiene:** Raw meeting audio remains memory-only. Knowledge Base files live locally under `userData/knowledge/` (outside the repository) using atomic writes.

---

## 3. System Architecture & Data Flow

```mermaid
flowchart LR
  Audio["Audio Stream (System / Mic)"] --> STT["STT Adapter (Gemini Live / OpenAI Realtime / Sherpa)"]
  STT -->|"Final transcript segment"| MS["MeetingService"]
  MS -->|"Emit transcript"| UI["Renderer Overlay"]
  MS -->|"Segment + recent window"| Router["MeetingDecisionRouter"]

  subgraph RouterDetail["Routing Layer (~150ms)"]
    Router -->|"provider === gemini"| DecAPI["Gemini Decisions API (gemini-decision-2, 0 output tokens)"]
    Router -->|"other providers"| Fallback["Heuristic + Fast Pi Classifier"]
  end

  KB["KnowledgeStore (userData/knowledge/)"] -->|"Active Profile + Top-K Chunks"| L2
  KB -->|"Internal terms"| L4

  DecAPI -->|"needs_english_translation"| L1["Lane 1: Live Translation -> EN (Pi SDK)"]
  DecAPI -->|"is_direct_question + category"| L2["Lane 2: Live Assist Answer Recommender (Pi SDK)"]
  DecAPI -->|"topic_shift_or_decision / cadence"| L3["Lane 3: Rolling Summary (Pi SDK)"]
  DecAPI -->|"has_new_jargon_or_acronym"| L4["Lane 4: Rolling Glossary (Pi SDK)"]

  L3 -->|"Compressed memory"| L2
  L4 -->|"Term context"| L2

  L1 -->|"meetingEvent: translation"| UI
  L2 -->|"meetingEvent: assist-*"| UI
  L3 -->|"meetingEvent: rolling-summary"| UI
  L4 -->|"meetingEvent: rolling-glossary"| UI
```

---

## 4. Technical Design & Contracts

### 4.1 Knowledge Base (`src/services/knowledge-store.js`)

Stored under `path.join(userDataPath, 'knowledge')` with atomic temp-file + rename writes (`mode: 0o600`):

- **`index.json` schema:**
  ```json
  {
    "version": 1,
    "activeProfileId": "profile_work_backend",
    "enabled": true,
    "profiles": [
      {
        "id": "profile_work_backend",
        "name": "Work — Backend Lead",
        "role": "Staff Backend Engineer",
        "context": "Leading Redis cache migration before Friday code freeze. Target API p99 < 50ms.",
        "responseStyle": "Concise, direct talking points in English.",
        "documentIds": ["doc_1"],
        "updatedAt": 1766000000000
      }
    ],
    "documents": [
      {
        "id": "doc_1",
        "title": "redis-migration-rfc.md",
        "mimeType": "text/markdown",
        "sizeBytes": 4120,
        "updatedAt": 1766000000000
      }
    ]
  }
  ```
- **Document content:** Stored as plain UTF-8 files under `userData/knowledge/docs/<docId>.txt` (bounded size limit, e.g., max 256 KiB per doc, max 2 MiB total per profile). Supported imports: `.md`, `.txt`, `.json`.
- **Retrieval (`buildContextForQuery(query, options)`):**
  - Always includes the active profile's `name`, `role`, `context`, and `responseStyle`.
  - If total attached document text for the active profile is `<= 10 KiB`, include all document text directly (zero retrieval loss).
  - If `> 10 KiB`, split into ~800-char overlapping paragraphs and select the top 4–5 chunks via pure-JS BM25 / token-overlap scoring against the query (optionally reranked by Decisions API when using Gemini).

### 4.2 Gemini Decisions Router (`src/services/gemini-decisions-router.js`)

Single batch request per finalized segment (with the latest 3–5 transcript segments as context) using `gemini-decision-2` (0 output tokens, calibrated probabilities):

| Question Key | Type | Prompt / Options | Default Threshold | Triggers |
|---|---|---|---|---|
| `needs_english_translation` | `yes_no` | Is the latest segment primarily in a non-English language? | `>= 0.70` | Lane 1 (Live Translation → EN) |
| `is_direct_question` | `yes_no` | Does the latest segment ask a question or request input that the participant should answer? | `>= 0.75` | Lane 2 (Live Assist) |
| `question_category` | `choice` | `technical`, `clarification`, `status`, `decision`, `behavioral`, `none` | top choice | Guides Live Assist prompt style |
| `has_new_jargon_or_acronym` | `yes_no` | Does the latest segment introduce a technical term, acronym, or project-specific jargon? | `>= 0.75` | Lane 4 (Rolling Glossary) |
| `topic_shift_or_decision` | `yes_no` | Does this segment contain a key point, decision, action item, or topic shift? | `>= 0.75` | Lane 3 (Rolling Summary) |

- **Fallback (non-Gemini providers or offline/error):**
  - Translation: lightweight ASCII/script + English stopword heuristic (or fast Pi call when `liveTranslation` toggle is on).
  - Question detection: punctuation/interrogative heuristic (`?`, `apakah`, `gimana`, `berapa`, `bisa`, `can we`, `what`, `how`, `why`, `when`) + fast Pi JSON classifier.
  - Summary & Glossary: periodic cadence fallback (every 6 final segments or 45 seconds).

### 4.3 Parallel Meeting Copilot (`src/services/meeting-copilot-service.js`)

- **Dedicated Pi Runner:** Uses Pi SDK `ModelRuntime` and restricted `createAgentSession` with a dedicated fast model preference (e.g., `gemini-2.5-flash` for `gemini`, `gpt-4o-mini` / provider fast model for `openai`, or user-configured model) without touching `PiGateway.activeRun`.
- **Per-Lane Concurrency & Deduplication:**
  - **Lane 1 (Translation):** Sequential queue per segment (`maxConcurrency: 2`), skips already-English segments, emits `{ meetingId, type: 'translation', segmentId, text }`.
  - **Lane 2 (Live Assist):** Single-active with preemption (newer high-confidence question supersedes an older in-flight suggestion), 8-second cooldown/dedup for repeated questions, streams `{ meetingId, type: 'assist-started' | 'assist-delta' | 'assist-completed', assistId, question, category, confidence, delta, talkingPoints }`.
  - **Lane 3 (Rolling Summary):** Debounced / single-flight (triggered by `topic_shift_or_decision` or every 6 new segments / 45s), incremental update from `(previousSummary + deltaSegments)`, emits `{ meetingId, type: 'rolling-summary', keyPoints, decisions, updatedAt }`.
  - **Lane 4 (Rolling Glossary):** Debounced / single-flight (triggered by `has_new_jargon_or_acronym` or periodic batch), appends/refines deduplicated `{ term, definition, firstSeenMs }`, emits `{ meetingId, type: 'rolling-glossary', entries }`.
- **Lifecycle:** Aborts all in-flight lane runs immediately on `cancelMeeting()` or `cleanup()`. On `stopMeeting()`, stops background lanes cleanly before `MeetingService` runs the final Pi summary.

### 4.4 Settings, IPC & Meeting Record Extensions

- **Settings (`src/services/settings-store.js`):**
  - Add boolean preferences (defaults):
    - `meetingLiveTranslation: false` (or `true` when user toggles `EN Translate`)
    - `meetingLiveAssist: true`
    - `meetingRollingNotes: true`
- **IPC Channels (`src/main/ipc.js`, `src/main/preload.js`):**
  - Knowledge Base: `clueless:kb-get`, `clueless:kb-save-profile`, `clueless:kb-delete-profile`, `clueless:kb-set-active`, `clueless:kb-import-doc`, `clueless:kb-delete-doc` (all overlay-sender validated).
  - Copilot controls: reuse `saveSettings` for live toggles (`meetingLiveTranslation`, `meetingLiveAssist`, `meetingRollingNotes`), plus optional `clueless:meeting-dismiss-assist` if main-process state tracks active assist cards.
- **Meeting Record & Export (`src/services/meeting-store.js`):**
  - Store `translations` (or `segment.translationEn`), `glossary` (`[{ term, definition, firstSeenMs }]`), and `rollingSummary` on the saved meeting record.
  - Include `## Glossary` and inline `[EN]` translations in `formatMeetingMarkdown()`.

### 4.5 UI Design Target

Follow the approved 2-column dark utility overlay design (obsidian `#171717`, surface `#202020`, elevated card `#292929`, border `#3a3a3a`, warm amber `#d9a35f`, sage `#8fc59b`, coral `#e48b83`):

- **Top Command Rail:** `Open`, `Capture`, `Area`, active `Meet` pill, recording dot + elapsed timer + audio level meter, `System Audio` / `Gemini Live` selectors, quick toggle pills (`EN Translate`, `Live Assist`, `KB: <Profile>` chip), `Stop`, `Pin`, `•••`.
- **Left Column (~56%):**
  - Pinned **Live Assist** card (amber left accent border, `QUESTION DETECTED · <conf>%` badge + category tag, detected question, 2–3 concise talking points, Copy + Dismiss).
  - **Live Transcript** list with timestamped original text (muted) and inline `EN` badge + English translation below.
- **Right Column (~44%):**
  - **Rolling Summary** card (`Updated Xs ago`, `Key Points`, `Decisions`).
  - **Rolling Glossary** card (count badge + compact term/definition rows).
- **Footer:** Active pipeline indicator (`Gemini Live (16kHz) · Decisions Router · Pi Summary`) + `Export .md`.
- **Responsive fallback:** Collapse cleanly to single-column tabs when the overlay window is narrow.

---

## 5. Phased Execution Plan

### Phase 1 — Local Knowledge Base
**Goal:** Users can create/select Context Profiles and attach `.md`/`.txt`/`.json` reference notes stored locally under `userData/knowledge/`.

- **Files to create / modify:**
  - `src/services/knowledge-store.js` (new): atomic JSON index + doc storage, validation, size caps, BM25/keyword chunk retrieval.
  - `src/main/app-lifecycle.js`, `src/main/ipc.js`, `src/main/preload.js`: wire `KnowledgeStore` and overlay-scoped IPC handlers + native file picker for `.md`/`.txt`/`.json` import.
  - `renderer/shell.html`, `renderer/shell.js`, `renderer/styles/shell.css`: add `KB` chip in Meeting panel and slide-over/modal KB manager (profile CRUD, active profile switcher, paste note or import file, on/off toggle).
  - `test/knowledge-store.test.js` (new): CRUD, atomic writes, size limits, full-inject vs top-K BM25 retrieval, IPC sender validation.
- **Done when:** `npm run check` and `npm test` pass; active profile + docs persist across restarts and return bounded context via `buildContextForQuery()`.

### Phase 2 — Decisions API Router & Parallel Meeting Copilot
**Goal:** Finalized transcript segments fan out to the 4 parallel lanes using Gemini Decisions API (with non-Gemini fallback) and independent Pi SDK sessions.

- **Files to create / modify:**
  - `src/services/gemini-decisions-router.js` (new): batch `gemini-decision-2` REST client (`x-goog-api-key` header, timeout, calibrated probability parsing) + non-Gemini heuristic fallback.
  - `src/services/meeting-copilot-service.js` (new): independent concurrency-bounded Pi runner implementing Lane 1 (Translation), Lane 2 (Live Assist with KB + Rolling Summary + Glossary), Lane 3 (Rolling Summary), and Lane 4 (Rolling Glossary).
  - `src/services/settings-store.js`: add `meetingLiveTranslation`, `meetingLiveAssist`, `meetingRollingNotes`.
  - `src/services/meeting-service.js`, `src/main/app-lifecycle.js`: hook `MeetingCopilotService` into `receiveTranscript()`, `stopMeeting()`, `cancelMeeting()`, and `cleanup()`.
  - `test/meeting-copilot.test.js` (new): mocked Decisions API batch routing, non-Gemini fallback, all 4 lanes streaming/updating in parallel without aborting `PiGateway.activeRun`, KB injection, cooldown/dedup, and clean cancellation.
- **Done when:** `npm run check` and `npm test` pass; copilot events emit reliably without leaking secrets or interfering with ordinary overlay chat/capture.

### Phase 3 — Reimagined 2-Column Meeting UI & Export
**Goal:** Implement the 2-column Meeting Copilot UI and include translations + glossary in Markdown export.

- **Files to create / modify:**
  - `renderer/shell.html`, `renderer/styles/shell.css`, `renderer/shell.js`: 2-column Meeting layout, top command rail toggles (`EN Translate`, `Live Assist`, `KB` chip), pinned Live Assist card (copy/dismiss), bilingual transcript rows, Rolling Summary card, Rolling Glossary card, responsive narrow-width fallback.
  - `src/services/meeting-store.js`: persist `glossary` and `translationEn` per segment and render them in `formatMeetingMarkdown()`.
  - `test/smoke.test.js`, `test/meeting.test.js`: renderer event handling for all copilot events, toggle persistence, and Markdown export verification.
- **Done when:** `npm run check` and `npm test` pass; all 4 live panels render smoothly and export cleanly to `.md`.

### Phase 4 — Documentation & Full Verification
**Goal:** Keep repository documentation and harness contracts synchronized.

- **Files to update:**
  - `PRD.md`, `README.md`, `docs/index.md`, `AGENTS.md` (if any new boundary/invariant wording is needed).
  - Update the [Status Tracker](#status-tracker) below.
- **Done when:** `npm run doctor` passes with zero warnings or failures.

---

## 6. Status Tracker

- [x] **Phase 1:** Local Knowledge Base (`KnowledgeStore`, IPC, KB UI, blackbox E2E tests, formal spec & model checker)
- [x] **Phase 2:** Gemini Decisions API Router & Parallel Meeting Copilot Engine (4 lanes, detached Pi runner, tests)
- [x] **Phase 3:** Reimagined 2-Column Meeting UI & Markdown Export (renderer, store, tests)
- [ ] **Phase 4:** Documentation & Final `npm run doctor` Verification
