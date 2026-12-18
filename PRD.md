# OpenCluely Rewrite — Product Requirements Document

**Status:** Draft v0.1  
**Scope:** From-scratch rewrite of the Electron desktop app  
**Core engine:** `@earendil-works/pi-coding-agent`  
**Primary surface:** Discreet, user-controlled desktop overlay  
**Audience:** Developer or technical worker who needs contextual help while working in another desktop application

---

## 1. Executive decision

OpenCluely should be rewritten as one coherent overlay application, not incrementally patched into the current multi-window implementation.

The rewrite keeps the product substance:

- Full-display and rectangular-area capture.
- Direct multimodal analysis through the Pi SDK.
- Text and optional voice input.
- Streaming model output.
- Provider/model selection through Pi.
- Skill prompts and programming-language constraints.
- In-memory conversation context.
- Always-on-top, click-through, multi-monitor, and content-protection capabilities where the operating system supports them.

The rewrite removes the parts that make the current product fragile or misleading:
- Four persistent windows coordinated by timers and position coupling.
- Two overlapping preload APIs and duplicated IPC channels.
- Duplicate inline/orphaned renderer implementations.
- Unreliable screen-sharing detection presented as a stealth guarantee.
- Unlabeled process-name/icon disguise presented as a security capability; the rewrite must make this an explicit presentation-mode decision.
- Global arrow-key hijacking.
- Raw credentials sent to renderer windows.
- In-memory-only settings with a fake persistence method.
- Marketing/crypto material bundled with the desktop product.
- Documentation claims that contradict the actual cloud/local data flow.

In this PRD, **stealth means discreet and user-controlled**, not bypassing proctoring, monitoring, recording, or workplace controls. The product must disclose that OS capture protection is best-effort and platform-dependent.

---

## 2. Repository analysis

### 2.1 Current architecture

| Layer | Current reality | Consequence for rewrite |
|---|---|---|
| App entry | `main.js` is a 1,478-line `ApplicationController` owning boot, permissions, shortcuts, IPC, capture, speech, LLM orchestration, settings, and shutdown. | Split responsibilities before adding behavior. |
| Windowing | `src/managers/window.manager.js` is 1,662 lines. It creates `main`, `chat`, `llmResponse`, `settings`, and transient area-selection windows. | Replace persistent window choreography with one shell window plus one capture surface. |
| Bridge | `preload.js` exposes both `window.electronAPI` and legacy `window.api`; several channels have duplicate `handle`/`on` paths. | Define one allowlisted IPC contract. |
| Main UI | `index.html` is a compact command bar with capture, area capture, mic, skill, language, info, and interaction controls. | Keep the command-rail idea; make state explicit and reduce controls. |
| Conversation UI | `chat.html` is a detached 500x700 chat/transcription window with a large inline script. | Move conversation and live transcript into the shell. |
| Answer UI | `llm-response.html` is a detached 840x480 response window with another large inline script. | Render streaming answers in the same conversation surface. |
| Settings UI | `settings.html` is a fixed 400x380 scrolling form for provider, speech, skill, language, icon, and window settings. | Make settings a utility drawer with safe secret handling and real persistence. |
| Capture | `capture.service.js` uses `desktopCapturer`, dimension matching, crop, resize, and JPEG conversion. | Preserve the pipeline; fix display identity and high-DPI coordinate conversion. |
| Pi integration | `pi.session.js` creates bounded, in-memory, tool-disabled Pi sessions, streams deltas, retries, times out, cancels, and disposes. The app currently pins `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` to `0.84.1`; a global `omp` CLI update does not change these packages. | Preserve as the single model gateway, document the supported package baseline, and make compatibility tests mandatory. |
| Prompt/context | `prompt-loader.js` loads Markdown skills and injects language rules. `session.manager.js` stores an in-memory event history. | Keep the concepts; simplify the data model and include image context in follow-ups. |
| Speech | `speech.service.js` supports Azure Speech and local Whisper CLI, with large Node DOM/audio polyfills and external recorder dependencies. | Keep both providers behind one interface; isolate native/audio complexity. |
| Packaging/docs | `package.json`, `setup.sh`, README, assets, and license metadata disagree. Build paths reference missing assets/build files. | Treat packaging and claims as product requirements, not cleanup afterthoughts. |

### 2.2 Primary user flows observed

1. Launch app and create all persistent windows.
2. Use the command bar or global shortcut to capture the current screen.
3. Optionally open a full-screen area-selection window and drag a rectangle.
4. Resize/crop the image and send it to the configured provider through Pi.
5. Show streamed image analysis in the response window.
6. Open chat separately for typed messages, transcription, and history.
7. Start voice capture through Azure or local Whisper; transcript is automatically routed to a model response.
8. Choose a skill and, for programming skills, a target language.
9. Toggle click-through, hide/show windows, move bound windows, or open settings.
10. Clear in-memory session history or quit the app.

### 2.3 Current defects that affect product behavior

| Severity | Finding | Evidence |
|---|---|---|
| P0 | Settings are not actually persisted. | `main.js:1236-1309`; `persistSettings()` only logs. |
| P0 | `getSettings()` returns raw provider and speech credential values to the renderer. | `main.js:1206-1233`; `settings-window.js:90-115`. |
| P0 | Settings are logged with their raw payload, so credentials can reach rotating log files. | `main.js:1297`; `src/core/logger.js:13-20,64-70`. |
| P0 | The renderer persists up to 500 chat items in `localStorage`, contradicting the memory-only session promise. | `chat.html:734-763`, key `opencluely_chat_history_v1`. |
| P1 | The current app changes process/app names and icons through Terminal/Activity Monitor/System Settings profiles; removing this is a product-scope decision, not an invisible refactor. | `main.js:42-51`, `main.js:1311-1372`. |
| P0 | Screen-sharing detection reads sources but never derives a new sharing state; the transition condition can never fire. | `window.manager.js:830-848`. |
| P1 | Image requests accept session memory but do not include it in the constructed prompt. | `main.js:908-921`; `llm.service.js:103-167`. |
| P1 | Typed chat is routed through the speech/transcription response path instead of the normal text path. | `main.js:400-420`, `main.js:969-1026`. |
| P1 | Only the screenshot path passes a streaming callback; chat/transcription responses arrive buffered. | `main.js:915-922`; `main.js:1028-1110`. |
| P1 | A process-wide single active Pi run cancels an existing request when another request starts. | `pi.session.js:320-359`. |
| P1 | Persistent windows register repeated always-on-top timers and event cascades. | `window.manager.js:433-582`. |
| P1 | Area selection is a separate window and is not covered by the same content-protection path. | `main.js` area-selection flow; `window.manager.js:519-524`. |
| P2 | Display source selection uses thumbnail dimensions as a heuristic. | `capture.service.js:70-107`. |
| P2 | Area crop uses renderer coordinates without an explicit scale-factor conversion contract. | `capture.service.js:31-47`; `area-select.html`. |
| P2 | `index.html` references `dist/output.css`, but Tailwind is not present as a working build dependency. | `index.html:6`; `package.json:46-49`; `src/input.css`. |
| P2 | `chat.html` and `llm-response.html` contain inline implementations while similarly named controller files remain orphaned. | `chat.html`; `llm-response.html`; `src/ui/chat-window.js`; `src/ui/llm-response-window.js`. |
| P2 | README claims 100% stealth, zero detection, all-local processing, and Gemini-only behavior that the code does not guarantee. | `README.md:38-85`, `README.md:133-155`; `env.example`; Pi provider mapping. |
| P2 | Build metadata points at missing `assets/` and `build/` paths while the repository has `assests/`. | `package.json:50-148`; repository tree. |
| P2 | License declarations disagree between `LICENSE`, `package.json`, and README. | `LICENSE`; `package.json:32`; README license section. |
| P1 | Whisper command discovery interpolates configured executable text into a shell command. | `src/services/speech.service.js:1216-1227`. |

---

## 3. Product definition

### 3.1 Problem statement

A user working in a desktop application needs fast, contextual help without losing focus or copying large amounts of content manually. The current app has the right primitives, but the interaction is split between windows, the state is hard to understand, and privacy/capability claims are not trustworthy.

The rewrite must make the shortest path obvious:

> Invoke overlay → choose capture, type, or speak → see one streaming answer → continue the same session.

### 3.2 Target user

**Primary:** A developer, student learning technical material, researcher, or accessibility user who wants optional contextual assistance while working locally on a desktop.

**Secondary:** A power user who needs quick switching between skills, programming languages, model providers, capture modes, and voice input.

**Not a target:** Users seeking to conceal assistance from proctors, employers, interviewers, recording systems, or monitoring controls. The product must not market itself as a bypass or guarantee invisibility.

### 3.3 Jobs to be done

- “When a problem is visible on my screen, let me ask about it without retyping it.”
- “When I ask a follow-up, retain enough context to avoid starting over.”
- “When I am in another app, stay out of the way until I explicitly invoke you.”
- “When capture protection or click-through is unavailable, tell me instead of pretending it worked.”
- “When I use voice, show what was heard and what the model is doing.”
- “When I configure a provider, keep secrets out of the renderer and keep settings after restart.”

### 3.4 Product promise

**A discreet, keyboard-first desktop assistant that turns screen context, text, and optional voice into a focused Pi-powered answer.**

Do not promise:

- 100% invisibility.
- Zero detection.
- Protection against every recorder or capture method.
- All-local processing when a cloud provider or Azure Speech is selected.
- Automatic screen-share detection on every operating system.

---

## 4. Goals and non-goals

### 4.1 Goals for the rewrite

1. Make capture-to-answer and text-to-answer one consistent flow.
2. Reduce the persistent UI to one overlay shell.
3. Preserve Pi SDK execution as the only model-generation path.
4. Preserve multimodal capture, streaming, skills, language constraints, session context, and optional speech.
5. Make privacy and platform capability state visible and accurate.
6. Persist non-secret preferences and protect credentials.
7. Remove dead code, duplicate bridges, redundant event channels, and timer-driven window synchronization.
8. Make the app testable without launching the full UI for every unit.
9. Ship a build that works on the platforms explicitly listed in release documentation.

### 4.2 Non-goals for v1

- Auto-typing into another application.
- Simulating keyboard/mouse input into third-party apps.
- Browser extensions or DOM scraping.
- Automatic answer submission to interviews, exams, forms, or hiring systems.
- Guaranteed screen-share/proctoring evasion.
- Persistent conversation history by default.
- Team accounts, sync, analytics dashboards, or hosted user accounts.
- A bundled marketing website or cryptocurrency promotion.
- A new local-model runtime unrelated to Pi.

---

## 5. Product flow

### 5.1 First run

1. **Launch** the app and show the compact shell.
2. **Check capabilities**: provider auth, display capture, microphone, content protection, always-on-top, and supported screen-sharing hooks.
3. **Configure provider** through Pi-compatible auth or an API key. The UI receives only status and masked metadata.
4. **Run connection test** with a bounded `OK` request.
5. **Optionally configure voice**: local Whisper or Azure Speech. Voice remains disabled if unavailable.
6. **Explain data handling** before the first request:
   - Captured images and prompts are sent to the selected provider when a request runs.
   - Azure Speech sends microphone audio to Azure.
   - Local Whisper keeps transcription local subject to the installed CLI/runtime.
   - Session context is memory-only by default.
7. **Enter Ready state** with the shell visible and the composer available.

### 5.2 Ready state

The shell has two layers:

- **Command rail:** compact, always available, draggable, keyboard-first.
- **Conversation surface:** hidden until invoked or a request produces output.

Command rail controls, in order:

1. Open/focus composer.
2. Capture full display.
3. Capture area.
4. Voice input, only if available.
5. Current skill.
6. Current language, only when the skill requires it.
7. Capability/status control.
8. More/settings.

The rail must not expose every configuration option at once. Provider and protection details belong in the status/control surface.

### 5.3 Full-display capture

1. User invokes the capture shortcut or rail action.
2. App snapshots the active display identity before capture.
3. App requests the matching desktop source using a verified display mapping, not only dimensions.
4. App captures and optimizes the image.
5. App creates an `AssistantRequest` with source `display`, active skill, language, and relevant session context.
6. Conversation surface opens in `Capturing` then `Generating` state.
7. Pi emits text deltas; the answer renders incrementally.
8. User can stop generation, copy code, continue with a follow-up, or start a new capture.

### 5.4 Area capture

1. User invokes area capture.
2. App records the target display id, bounds, and scale factor.
3. A dedicated capture surface covers only the target display and clearly shows `Drag to capture · Esc to cancel`.
4. Selection rectangle displays logical and pixel dimensions when useful.
5. On confirmation, renderer coordinates are converted to image pixels using the recorded scale factor.
6. App crops, optimizes, and sends the image through the same request pipeline as full-display capture.
7. Cancel returns to the previous state without creating a session event.

### 5.5 Direct text prompt

1. User opens the composer with the shortcut or clicks the rail.
2. User types a prompt.
3. Enter submits; Shift+Enter inserts a newline.
4. The request uses direct text semantics, not the ambient speech filter.
5. Streaming begins in the same answer surface.
6. Follow-up input remains attached to the active session until the user clears it.

### 5.6 Voice input

1. User invokes voice.
2. UI enters `Listening` and shows provider (`Local Whisper` or `Azure Speech`).
3. Interim transcript is visibly distinct from committed transcript.
4. On stop/final result, show the recognized text before submission when confirmation mode is enabled.
5. Submit the transcript using the same request coordinator as typed text.
6. The user can disable confirmation and auto-submit final transcripts in settings.
7. Errors explain missing dependencies, permission denial, or provider failure and leave the rest of the assistant usable.

The voice-composer flow above remains separate from Meeting mode; ordinary voice-composer submission is not wired in the current shell.

### Meeting mode (implemented)

1. The user selects exactly one audio source—Windows system loopback or microphone—and a separate transcription provider: when the configured Pi provider is `gemini`, the selector offers Gemini Live or local Sherpa; otherwise it offers OpenAI Realtime (default) or local Sherpa. Audio-source choice does not select the transcription provider.
2. OpenAI mode requires an OpenAI API key resolved in the main process through Pi authentication; Pi Codex OAuth alone is not sufficient. Gemini Live mode requires a Gemini API key resolved in the main process through Pi authentication (`~/.pi/agent/auth.json`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`). Sherpa requires no cloud transcription credentials. On an explicit “Download local English model” action, the main process downloads only the int8 files and `tokens.txt` for `csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17` at pinned Hugging Face revision `d42f2d9f7ca24806fb667456a18a9f1b60f70d16` (Apache-2.0), verifies file sizes and hashes, and stores them under `userData`; startup and Start never download model files. The model is English-only.
3. The renderer converts captured audio to mono PCM16 at 24 kHz and sends bounded chunks over the allowlisted preload bridge. OpenAI mode streams those chunks to OpenAI Realtime using `gpt-live-transcribe`. Gemini Live mode resamples mono PCM16 24 kHz audio to 16 kHz and streams it over `BidiGenerateContent` with `inputAudioTranscription` enabled using the `x-goog-api-key` header. Sherpa mode keeps audio on-device and runs synchronous `sherpa-onnx@1.13.8` Node WebAssembly inference in a worker thread; the worker converts/resamples input to normalized 16 kHz Float32 samples. API keys remain in the main process.
4. OpenAI and Gemini Live voice activity detection and Sherpa online endpoint snapshots produce upsertable interim/final transcript segments with application-owned segment IDs and timestamps relative to the input sample stream. Sherpa snapshots replace the current segment text rather than being appended as deltas. Stopping commits/finalizes the active segment before summary generation.
5. The finalized transcript is sent to the configured Pi summary provider/model through the existing gateway, after any in-flight screen or chat request becomes idle. This summary boundary applies to all STT providers: local Sherpa keeps raw audio local, but transcript text leaves the device for the configured Pi provider. No provider fallback occurs.
6. The finished meeting JSON records the transcription provider and is atomically saved under `userData/meetings`. Raw audio exists only in memory; neither audio nor meeting transcripts enter ordinary session history. Markdown export uses Electron's native save dialog and includes meeting metadata, provider, transcript timestamps, and summary sections.

Meeting mode is independent of the ordinary voice composer and does not replace the existing screen/chat request flow.


### 5.7 Follow-up and session context

- Every request belongs to a session id.
- Text, voice, and capture requests share one timeline.
- The latest relevant image may be reused for follow-up only when the user explicitly continues that capture thread; otherwise the next prompt is text-only.
- The context builder includes recent user/model turns and a compact image/source reference.
- Context is kept in memory and bounded by event count and estimated size.
- Clear session removes all current context immediately and confirms the state change in the UI.

### 5.8 Visibility and interaction

The overlay exposes separate, clearly named states:

| State | Meaning | User feedback |
|---|---|---|
| `Visible` | Shell is shown and receives pointer input. | `Overlay visible` |
| `Click-through` | Shell is shown but pointer events pass through. | `Click-through on` |
| `Hidden` | Shell and conversation surface are hidden. | No visible UI; global toggle remains available. |
| `Protection active` | OS content-protection request succeeded for the shell. | `Capture protection active` |
| `Protection unavailable` | OS cannot guarantee content protection. | `Capture protection unavailable` |
| `Busy` | A request is capturing or generating. | Progress and Stop action. |
| `Listening` | Speech capture is active. | Mic state, interim text, Stop action. |
| `Error` | A recoverable request/configuration failure occurred. | Cause and one next action. |

Click-through must never be represented only by a red/green dot. Text or accessible labels are required.

### 5.9 Settings

Settings opens as a drawer or utility panel within the shell:

1. **Provider**: Pi provider, model, auth status, test connection.
2. **Voice**: provider, language, model/command, confirmation behavior.
3. **Assistant**: active skill, language, response density, context length.
4. **Overlay**: position, display policy, always-on-top request, click-through shortcut, default visibility.
5. **Shortcuts**: view and edit accelerators; detect conflicts before save.
6. **Privacy**: data routing, session retention, clear session, diagnostics redaction.
7. **Custom skills**: create, edit, delete, validate Markdown prompt.

Settings save explicitly, report success/failure, and survive restart. Credentials are never returned as raw values to a renderer.

---

## 6. UI/UX requirements

### 6.1 Design direction

**Quiet utility / focused technical instrument.** The UI should feel like a precise desktop tool, not a marketing dashboard.

- Neutral charcoal background with high-contrast text.
- Restrained transparency only where it improves overlay context.
- Solid surfaces and subtle borders; no gradient-heavy glass panels.
- Compact spacing and one consistent radius scale.
- Color reserved for state: active, listening, warning, error, and unavailable.
- One compact sans-serif for UI and one monospace face for code/log output.
- No decorative hero copy, KPI cards, fake charts, glowing status dots, or pill-shaped control overload.
- Motion limited to short opacity/height changes and streaming cursor feedback. Respect reduced-motion preferences.

### 6.2 Shell layout

```text
┌──────────────────────────────────────────────────────────────┐
│ [Open] [Capture] [Area] [Voice]   DSA · C++   Ready   [···] │  command rail
├──────────────────────────────────────────────────────────────┤
│                                                              │
│  session timeline                                             │
│  source row: display capture / text / voice                  │
│  answer content with streaming, code copy, stop/retry        │
│                                                              │
├──────────────────────────────────────────────────────────────┤
│  Ask about this…                              [mic] [send]    │  composer
└──────────────────────────────────────────────────────────────┘
```

The response surface can start compact and grow to a bounded maximum. It must not require a second response window or a separate chat window.

### 6.3 Content hierarchy

Every request entry must make these facts visible without opening a detail view:

- Input source: screen, area, text, or voice.
- Current skill and language.
- Request state: capturing, listening, generating, complete, cancelled, failed.
- Answer text and code blocks.
- One primary next action: stop, retry, copy, or continue.

### 6.4 Required UI states

- First run / no provider.
- Ready with empty session.
- Ready with existing session.
- Capture in progress.
- Area selection active.
- Listening with interim transcript.
- Generating with no token yet.
- Streaming partial answer.
- Completed answer.
- Cancelled request.
- Provider timeout.
- Provider auth failure.
- Capture failure.
- Unsupported display/protection capability.
- No microphone provider.
- Session cleared.
- Settings unsaved changes.
- Keyboard shortcut conflict.

### 6.5 Accessibility

- Every icon-only control has an accessible name and tooltip.
- Full keyboard navigation with visible focus.
- Minimum interactive target of 32x32 CSS pixels in the desktop shell.
- Contrast target WCAG AA for text and state indicators.
- Never rely on color alone for state.
- Escape cancels area selection, closes transient panels, and stops generation only when the current focus/state allows it.
- Respect reduced-motion settings.
- Dynamic status updates use an accessible live region without reading every token delta.
- Code blocks support keyboard-accessible copy and horizontal scrolling.

### 6.6 Suggested state copy

| State | Copy |
|---|---|
| Ready | `Ready` |
| No provider | `Connect a provider to start` |
| Capturing | `Capturing display…` |
| Selecting | `Drag to capture · Esc to cancel` |
| Listening | `Listening…` |
| Generating | `Generating…` |
| Protection active | `Capture protection active` |
| Protection unavailable | `Capture protection unavailable on this system` |
| Click-through | `Click-through on` |
| Timeout | `The provider took too long to respond.` |
| Auth failure | `Provider authentication failed. Check connection settings.` |
| Capture failure | `Could not capture this display. Try area capture or another display.` |
| Cleared | `Session cleared` |

---

## 7. Functional requirements

Priority meanings: **P0** required for the first usable rewrite, **P1** required for a complete v1, **P2** follow-up.

### 7.1 Overlay and windowing

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| OVL-001 | P0 | Use one persistent shell window for command rail, timeline, composer, and settings drawer. | No persistent chat/response/settings windows are required for normal use. |
| OVL-002 | P0 | Keep the shell frameless, draggable from a defined region, and bounded to the active display work area. | Shell never opens off-screen after display changes. |
| OVL-003 | P0 | Support show/hide and click-through as independent states. | Toggling one does not silently mutate the other. |
| OVL-004 | P0 | Request always-on-top and content protection once per state reconciliation, not through per-window interval storms. | No repeating 3-second enforcement loop per window. |
| OVL-005 | P1 | Report platform capability for content protection, always-on-top, visible-on-all-workspaces, and screen-share hooks. | UI shows active, unavailable, or unknown; never claims guaranteed invisibility. |
| OVL-006 | P1 | Follow the active display using display events and a debounced cursor/display policy. | Window moves only when configured; no unbounded polling. |
| OVL-007 | P1 | Keep app identity accurate by default. If an optional presentation mode is approved, limit it to clearly labeled window/icon presentation where the platform permits it; never promise process invisibility or monitoring bypass. | The mode is explicit in settings/docs, reports platform effect, and is disabled by default unless product scope approves it. |

### 7.2 Capture

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| CAP-001 | P0 | Capture the active display and return a normalized image payload. | Payload includes request id, display id, logical bounds, pixel dimensions, mime type, and timestamp. |
| CAP-002 | P0 | Capture a user-selected rectangle. | Escape/right-click cancels; invalid or zero-size selection never reaches Pi. |
| CAP-003 | P0 | Resolve desktop source to an explicit display identity where Electron/platform APIs allow it. | Dimension matching is not the only selector. |
| CAP-004 | P0 | Convert logical selection coordinates to image pixels using the target display scale factor. | Area capture is correct on 100%, 125%, 150%, and 200% scaling in the supported test matrix. |
| CAP-005 | P0 | Downscale and JPEG-encode using configurable limits. | Defaults remain equivalent to current 1280 max dimension and quality 82 unless measured otherwise. |
| CAP-006 | P1 | Ensure the transient selection surface follows the same protection/capability policy as the shell. | No unprotected persistent or transient surface is silently treated as secure. |
| CAP-007 | P1 | Prevent concurrent capture requests from corrupting state. | Second capture is rejected with an actionable busy state or explicitly replaces the first. |

### 7.3 Pi SDK and generation

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| PI-001 | P0 | Route text, image, and meeting-summary generation through `@earendil-works/pi-coding-agent`; support meeting speech transcription through an isolated OpenAI Realtime adapter, an isolated Gemini Live adapter authenticated via Pi's provider resolver, or local Sherpa WASM inference. | No generation path bypasses Pi; cloud transcription credentials are resolved by Pi and never exposed to the renderer; local Sherpa does not require cloud STT auth. |
| PI-002 | P0 | Create restricted generation sessions with no tools, no extensions, no skills, no prompt templates, no themes, no context files, and in-memory session management. | A request cannot execute local tools or silently load workspace context. |
| PI-003 | P0 | Support `openai`, `openai-codex`, `deepseek`, and `gemini` provider mappings through one adapter. | Provider/model availability and auth failures are explicit. |
| PI-004 | P0 | Stream text deltas for capture, text, and voice requests. | All sources update the same answer surface incrementally. |
| PI-005 | P0 | Support cancellation, timeout, provider retry, and disposal. | Stop returns the UI to a stable state and no request remains active. |
| PI-006 | P0 | Use request ids and session ids for every event. | Late events from an old request cannot overwrite a newer answer. |
| PI-007 | P0 | Include relevant session context in image requests and text follow-ups. | A follow-up can refer to the prior answer/image when the user continues that thread. |
| PI-008 | P1 | Distinguish direct text semantics from optional ambient voice filtering. | Typed messages are never routed through speech-only heuristics. |
| PI-009 | P1 | Keep the one-active-generation policy unless a measured use case requires parallel runs. | Starting a new run explicitly cancels/replaces the old run and tells the user why. |
| PI-010 | P1 | Redact prompt bodies, images, tokens, and transcripts from ordinary logs. | Debug logs contain ids, sizes, durations, and error classes only. |
| PI-011 | P0 | Pin and document the supported Pi runtime package baseline independently from the global OMP CLI. | The rewrite records `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` `0.84.1` as the current compatibility baseline; the current `omp/18.1.14` harness/CLI version does not update these packages. |
| PI-012 | P0 | Define the provider/auth contract: `openai` uses `OPENAI_API_KEY`; `openai-codex` uses Pi login state or `CODEX_API_KEY`/`CODEX_ACCESS_TOKEN`; `deepseek` uses `DEEPSEEK_API_KEY`; `gemini` uses `GEMINI_API_KEY`. | The UI exposes provider/model/auth status without raw credentials, and every mapping resolves through Pi. |
| PI-013 | P0 | Add a Pi compatibility smoke suite before changing the package baseline. | The suite verifies restricted session creation, no-tools/no-context settings, text streaming, image payload handling where supported, cancellation, timeout, and provider/auth failure behavior. |

### 7.4 Prompt skills and language

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| PRM-001 | P0 | Load built-in Markdown skills from the packaged prompt directory. | Missing prompt directory produces a clear setup error, not a silent empty skill list. |
| PRM-002 | P1 | Load custom skills from the user data directory. | Create/edit/delete validates names, prevents path traversal, and reloads atomically. |
| PRM-003 | P0 | Inject programming-language constraints only for skills that require them. | Language appears in system prompt and output code fences are normalized. |
| PRM-004 | P1 | Expose active skill/language in the request timeline. | A user can tell which prompt contract produced an answer. |

### 7.5 Session memory

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| SES-001 | P0 | Keep session context in memory by default. | Restarting the app does not restore conversation content unless a future explicit export feature is enabled. |
| SES-002 | P0 | Store normalized events for text, voice, capture metadata, model deltas/final response, errors, and skill changes. | All inputs appear in one timeline. |
| SES-003 | P0 | Bound memory by event count and approximate size. | Maintenance never blocks the UI or leaves unbounded image buffers. |
| SES-004 | P0 | Clear the current session immediately and visibly. | The next request has no prior context. |
| SES-005 | P1 | Keep only the minimal image context needed for an explicit follow-up. | Old screenshots are released when their thread is closed or the session is cleared. |
| SES-006 | P0 | Remove renderer-side chat persistence and migrate existing installs away from `opencluely_chat_history_v1`. | Upgrade clears/invalidates the legacy key once; no old chat content is restored into the new memory-only session. |

### 7.6 Speech

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| SPK-001 | P0 | Support optional Azure Speech and local Whisper providers behind one interface. | No voice controls are shown as available when no provider can initialize. |
| SPK-002 | P0 | Stream interim transcription separately from committed text. | Interim text cannot be mistaken for a submitted user message. |
| SPK-003 | P1 | Isolate audio/native dependencies from the main request coordinator. | Speech failures do not crash or disable typed/capture flows. |
| SPK-004 | P1 | Show cloud/local routing clearly. | User can see whether audio leaves the device. |
| SPK-005 | P1 | Provide a configurable confirmation versus auto-submit behavior. | Default behavior is documented and visible. |
| SPK-006 | P1 | Resolve Whisper/SoX executables without shell interpolation and validate configured paths/arguments. | A malicious or malformed command value cannot execute arbitrary shell syntax. |

### 7.7 Settings and credentials

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| CFG-001 | P0 | Persist non-secret preferences in the user data directory. | Provider, model, skill, language, shortcuts, and overlay preferences survive restart. |
| CFG-002 | P0 | Keep secrets in the main process or OS-secured storage. | Renderer receives `configured`, `source`, and masked suffix only. |
| CFG-003 | P0 | Support Pi login/auth state without copying tokens into renderer state. | Login status can be tested without exposing the token. |
| CFG-004 | P0 | Validate provider/model combinations before save. | Invalid configuration is rejected with a field-level message. |
| CFG-005 | P1 | Provide a bounded connection test. | Test cannot hang beyond the configured diagnostic timeout. |
| CFG-006 | P1 | Provide a reset-to-default action. | Reset does not delete session data or credentials unless separately requested. |

### 7.8 IPC and renderer boundary

| ID | Priority | Requirement | Acceptance |
|---|---|---|---|
| IPC-001 | P0 | Expose one context-isolated preload API. | No legacy second bridge exists. |
| IPC-002 | P0 | Use typed request/response/event schemas and one naming convention. | Unknown channels and invalid payloads are rejected. |
| IPC-003 | P0 | Include `requestId` and `sessionId` on all asynchronous generation events. | Renderer ignores stale events safely. |
| IPC-004 | P0 | Serialize errors into safe, user-facing classes. | Renderer does not receive stack traces, tokens, or native objects. |
| IPC-005 | P1 | Remove dead handlers and duplicate `handle`/`on` registrations. | A channel has one owner and one lifecycle. |

---

## 8. Proposed technical architecture

### 8.1 Main process modules

```text
src/
  main/
    app-lifecycle.js       # ready, single instance, shutdown
    shortcuts.js           # registration, conflict reporting
    ipc.js                 # one validated bridge contract
    capabilities.js        # platform feature detection
    overlay-controller.js  # shell visibility, position, interaction
  services/
    pi-gateway.js          # Pi SDK runtime, request ids, stream/cancel
    capture-service.js     # display identity, DPI, crop, optimize
    speech-service.js      # Azure/Whisper adapter
    prompt-catalog.js      # built-in/custom Markdown skills
    session-store.js       # bounded in-memory context
    settings-store.js      # persisted preferences and secret handles
  shared/
    contracts.js           # request/event/state schemas
    errors.js              # safe error taxonomy
    constants.js
```

The exact filenames can change. The ownership boundaries cannot.

### 8.2 Renderer modules

```text
renderer/
  shell.html
  shell.js
  state/
    app-state.js
    reducer.js
  components/
    command-rail.js
    timeline.js
    composer.js
    settings-drawer.js
    capture-surface.js
  styles/
    tokens.css
    shell.css
    markdown.css
```

Use one renderer implementation per surface. Keep the current plain Electron approach unless a framework provides a measurable benefit. Do not add Tailwind merely to satisfy a broken stylesheet reference.

### 8.3 Request contract

```js
{
  requestId: "req_...",
  sessionId: "session_...",
  source: "display" | "area" | "text" | "voice",
  text: "optional user text",
  image: {
    mimeType: "image/jpeg",
    data: "main-process-only payload",
    displayId: "...",
    logicalBounds: { x, y, width, height },
    pixelSize: { width, height }
  },
  skill: "dsa",
  language: "cpp",
  contextPolicy: "recent" | "none" | "continue-image-thread"
}
```

The renderer should not receive the base64 image or provider secret unless a future feature explicitly requires it.

### 8.4 Event contract

```js
{
  requestId: "req_...",
  sessionId: "session_...",
  type: "started" | "capture" | "listening" | "transcript" |
        "delta" | "completed" | "cancelled" | "failed",
  delta: "optional text",
  transcript: "optional committed text",
  error: {
    code: "PROVIDER_AUTH" | "TIMEOUT" | "CAPTURE_FAILED" | "...",
    message: "safe user-facing message",
    retryable: true
  }
}
```

### 8.5 State machine

```text
hidden ──toggle──> ready
ready ──capture──> capturing ──success──> generating ──stream──> complete
ready ──text─────> generating
ready ──voice────> listening ──final───> generating
capturing/generating/listening ──cancel──> ready
any active state ──failure──> error ──dismiss/retry──> ready/generating
ready ──clear──> ready with empty session
```

No state transition should depend on window focus events or a timer that is not part of the request lifecycle.

---

## 9. Data, privacy, and responsible-use requirements

1. **Data routing is explicit.** Provider name, model, and cloud/local status are visible in settings and diagnostics.
2. **Screenshots are sensitive.** Do not write captured images to disk by default. Release buffers after request/thread cleanup.
3. **Credentials are sensitive.** Do not return raw API keys or access tokens to renderer code, logs, telemetry, or error messages.
4. **Session context is ephemeral by default.** No hidden disk history or automatic cloud transcript archive; the rewrite must also remove and invalidate the legacy renderer `localStorage` history key.
5. **Content protection is a capability, not a guarantee.** Explain that platform APIs can return black frames, be unsupported, or be bypassed by other capture paths.
6. **No adversarial concealment.** Do not disguise process identity, claim zero detection, or design specifically to defeat proctoring/monitoring.
7. **No third-party automation.** No auto-typing, click injection, browser scraping, or submission actions in v1.
8. **Diagnostics are redacted.** Persist only non-sensitive event metadata when the user explicitly enables diagnostics.
9. **Permissions are narrow.** Request microphone/display permissions only when the related action is invoked or configured.
10. **Security boundary remains intact.** Keep `nodeIntegration: false`, `contextIsolation: true`, a narrow preload bridge, and safe Markdown/code rendering.

---

## 10. Packaging and documentation requirements

### 10.1 Install and run

- Replace the Bash-only setup path with a Node-based setup/check command that works from Windows PowerShell/cmd, macOS, and Linux.
- Validate all four Pi provider choices, especially `openai-codex`.
- Document the supported Pi package versions and compatibility test separately from the installed/global OMP CLI version.
- Make speech optional; do not make Python, SoX, or Whisper a hard dependency for text/capture use.
- Display actionable missing dependency messages instead of aborting unrelated features.

### 10.2 Build

- Correct `assets/` naming and provide valid platform icon files.
- Provide required macOS entitlements only if macOS packaging is supported.
- Keep platform build targets honest; a Windows host must not claim it can produce signed macOS artifacts.
- Remove `rm -rf` assumptions from cross-platform npm scripts.
- Verify packaged paths for prompts, preload, icons, and native speech dependencies.

### 10.3 Documentation

README must describe:

- Electron + Pi SDK architecture.
- Supported providers and auth paths.
- Which requests can leave the device.
- Optional speech prerequisites.
- Platform differences for overlay, content protection, and always-on-top.
- Actual keyboard shortcuts.
- Data retention defaults.
- Responsible-use boundary.
- One authoritative license.

Remove crypto promotion, “100% stealth,” “zero detection,” “all local,” and Gemini-only claims.

---

## 11. Verification plan

### 11.1 Unit checks

- Provider normalization and model selection.
- Pi settings construction and restricted session options.
- Request id/session id lifecycle.
- Timeout, cancellation, retry, and stale-event rejection.
- Prompt composition with text, image context, skill, and language.
- Session bounds, clear, and image-buffer release.
- Display source mapping and high-DPI rectangle conversion.
- Safe settings serialization and credential masking.
- Shortcut conflict validation.

### 11.2 Integration checks

- Preload bridge accepts valid payloads and rejects invalid channels.
- Full capture emits one request and one ordered event stream.
- Area capture works on multiple scale factors and cancels cleanly.
- Text and voice both stream into the same timeline.
- Starting a new request cancels/replaces the old request visibly.
- Provider auth failure does not break capture UI or future retries.
- Settings persist after restart without exposing secrets.
- Upgrade migration removes the legacy `opencluely_chat_history_v1` key before any renderer history is loaded.
- Unsupported content protection is surfaced as unavailable, not active.

### 11.3 Manual platform matrix

| Platform | Required checks |
|---|---|
| Windows | 100/125/150/200% DPI, multiple monitors, task switch, display capture, click-through, content-protection result, microphone permission. |
| macOS | Retina scaling, Spaces/fullscreen, always-on-top level, screen-recording permission, microphone permission, signed/notarized build if distributed. |
| Linux | X11 and Wayland behavior documented separately; capture/protection limitations visible; no crash when screen-share hooks are unavailable. |

### 11.4 Release gates

A release is blocked when any of these is true:

- A model request bypasses Pi.
- A renderer can read raw credentials.
- A capture request uses an unverified coordinate transform.
- The app claims a capability that the current platform reports unavailable.
- Text/voice/capture do not share the same request/event model.
- The package cannot be built for a listed target.
- Documentation contradicts the shipped provider, license, or privacy behavior.

---

## 12. Success metrics

Measure behavior, not vanity usage:

1. **Time to first useful action:** first-run user reaches capture or composer without opening a secondary window.
2. **Capture reliability:** successful full/area captures across the supported display/DPI matrix.
3. **Request continuity:** follow-ups retain the intended text/image context.
4. **Streaming consistency:** all request sources show first delta and final state through the same surface.
5. **Recovery rate:** auth, capture, speech, and timeout errors expose a successful retry path.
6. **Privacy correctness:** zero raw secrets/images in renderer events and ordinary logs.
7. **Resource stability:** no per-window enforcement interval or unbounded session/image memory.
8. **Documentation accuracy:** provider, local/cloud, platform, protection, and licensing claims match implementation.

Proposed initial targets can be set after a baseline run; do not hard-code network latency promises into product copy.

---

## 13. Delivery plan

### Phase 0 — Contract and foundations

- Freeze request/event/state schemas.
- Build settings store and safe credential status.
- Build Pi gateway with provider mapping, restricted sessions, streaming, timeout, and cancellation.
- Add unit checks before UI work.

### Phase 1 — Unified overlay

- Replace four persistent windows with one shell.
- Implement command rail, composer, timeline, visibility, click-through, and status states.
- Implement full-display and area capture with display/DPI contracts.

### Phase 2 — Context and voice

- Connect skills, language rules, bounded session context, and image follow-ups.
- Add unified streaming for text, capture, and voice.
- Isolate Azure/Whisper behind the speech adapter.

### Phase 3 — Hardening and packaging

- Implement capability detection and platform disclosure.
- Add settings drawer, diagnostics, shortcut conflict handling, and accessibility pass.
- Fix assets, installer scripts, build targets, README, license metadata, and manual platform matrix.

### Phase 4 — Optional follow-ups

Only after v1 proves reliable:

- Explicit session export.
- Additional local model provider through Pi if supported.
- Better native display/source mapping.
- Optional detachable response surface if real workflows require it.

---

## 14. Open decisions

These do not block the PRD, but must be decided before implementation starts:

1. Keep the product name `OpenCluely` or rename it to reflect a general-purpose assistant rather than an interview tool?
2. Is v1 Windows-only, or must macOS/Linux ship simultaneously?
3. Should voice default to confirmation mode or auto-submit final transcripts?
4. Should API keys use Electron `safeStorage`, environment variables only, or Pi’s own login/auth flow wherever possible?
5. Should the overlay follow the cursor’s display automatically, or stay pinned until the user moves it?
6. Which default shortcuts are safe across host applications? The rewrite must not reserve arrow keys for movement/context switching.
7. Should the latest image remain available for follow-up until the user captures a new image, or expire after one response?
8. Which response-density controls are genuinely needed? Avoid adding settings until a real workflow requires them.
9. Should an optional, clearly labeled presentation mode retain limited icon/window-label customization, or should the rewrite remove it entirely? This decision requires explicit product approval before implementation.

### Assumptions used for this draft

- Pi remains the model-generation boundary and no direct provider SDK is introduced.
- The session remains memory-only by default.
- A single shell window is preferable to preserving the current multi-window arrangement.
- Content protection and screen-share handling are capability disclosures, not adversarial stealth promises.
- Text/capture workflows must work even when speech dependencies are absent.
- Process/title/icon presentation is intentionally not silently preserved or silently removed; OVL-007 and open decision 9 gate it.

---

## 15. Definition of done for the rewrite PRD

This PRD is ready to guide implementation when the team agrees that:

- The product flow is one coherent capture/text/voice-to-answer loop.
- The current repository’s preserved capabilities and removed liabilities are explicit.
- Pi SDK restrictions, provider mappings, streaming, cancellation, and context are contractually defined.
- UI states and platform limitations are visible to users.
- Credentials, screenshots, transcripts, and session history have explicit retention rules.
- No requirement depends on “100% invisible,” “zero detection,” or “all local” claims.
- The rewrite can be implemented without carrying over duplicate windows, bridges, scripts, or dead handlers.
