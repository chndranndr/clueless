# Clueless Architecture & Development Guide

This repository contains the Windows-only Clueless desktop overlay, a discreet keyboard-first assistant powered by the Pi SDK (`@earendil-works/pi-coding-agent`).

## Core Documentation

- [Product Requirements Document](../PRD.md): Product requirements, user flows, contracts, and delivery plan.
- [Agent Instructions](../AGENTS.md): Operational boundaries and engineering rules for coding agents.
- [Meeting Copilot & Knowledge Base Roadmap](meeting-copilot-roadmap.md): Session-spanning plan for Live Translation, Gemini Decisions API routing, Live Assist, Rolling Summary/Glossary, local Knowledge Base, and 2-column Meeting UI.

## Observed State & Architecture

The repository contains a runnable Electron overlay with a secure main/preload/renderer split:

- **Runtime & Language:** CommonJS JavaScript on Electron, with Pi SDK dependencies and native Node tooling.
- **Main Process (`src/main/`):** Single-instance lifecycle, tray menu, overlay positioning, global shortcuts, validated IPC, and area-selection surface.
- **Services (`src/services/`):** Settings persistence with masked auth status, live provider model catalog with cached refresh and live Gemini API model discovery, Pi-backed API key storage (`~/.pi/agent/auth.json`), bounded text-only session memory, prompt catalog, platform capabilities, restricted Pi streaming, Windows display capture, atomic meeting records, OpenAI Realtime transcription, Gemini Live transcription, and Sherpa local WASM transcription.
- **Shared Contracts (`src/shared/contracts.js`):** Validated request/event schemas conforming to PRD §8.3–8.5.
- **Renderer (`renderer/`):** Context-isolated dark utility shell with timeline streaming, composer, settings drawer, and capture controls.
- **Test Suite (`test/`):** Native `node:test` coverage for contracts, settings, session retention, prompt constraints, capture math, shortcut policy, Pi gateway streaming, meeting lifecycle, Gemini Live transcription/routing, Sherpa readiness/routing, and local segment upsert/finalization through an injected worker seam.
- **Workspace Tooling (`scripts/`):** Standard-library Node scripts for setup and deterministic verification.

## Meeting mode data routing

Meeting mode has independent audio-source and transcription-provider selectors. When the configured Pi provider is Gemini, the transcription selector offers Gemini Live (`gemini`) and Sherpa local English (`sherpa`); otherwise it offers OpenAI Realtime (`openai`) and Sherpa (`sherpa`). OpenAI Realtime streams mono PCM16 24 kHz audio to `gpt-live-transcribe` using an OpenAI API key resolved through Pi auth (Pi Codex OAuth alone is insufficient). Gemini Live resamples mono PCM16 24 kHz audio to 16 kHz and streams it over `BidiGenerateContent` with `inputAudioTranscription` enabled using the Gemini API key resolved through Pi auth (`x-goog-api-key` header). Sherpa is an English-only local option using `sherpa-onnx@1.13.8` Node WebAssembly inference in a worker thread. Its Apache-2.0 Zipformer model is downloaded only after the user selects Sherpa and clicks “Download local English model (~44 MB)”; the app pins Hugging Face revision `d42f2d9f7ca24806fb667456a18a9f1b60f70d16`, verifies each file before marking it installed, and stores it under `userData` outside the repository. No provider fallback or automatic download occurs.

All modes summarize the finalized timestamped transcript through the configured Pi provider/model after the Pi gateway is idle. With Sherpa, raw audio remains on-device, but the transcript is sent to Pi for summary; with OpenAI or Gemini Live, raw audio is streamed to that provider's live transcription endpoint. Audio is memory-only and meeting records stay separate from ordinary session history.
Electron grants audio-only media permission to the overlay main frame; display-capture permission is likewise limited to that frame. System loopback additionally requires a user gesture and returns the overlay frame plus loopback audio only.


## Development and verification commands

All workflow tasks are executed through standard `package.json` scripts:

| Command | Action |
|---|---|
| `npm run setup` | Validates environment and ensures required workspace directories exist |
| `npm start` | Launches the Electron overlay application |
| `npm run dev` | Runs the machine-readable development and health entry point |
| `npm run format` | Executes deterministic formatting verification |
| `npm run check` | Verifies formatting, JavaScript syntax, documentation links, architecture boundaries, and manifest v2 contracts |
| `npm test` | Runs the automated suite using `node:test` |
| `npm run doctor` | Validates manifest command resolution, runs safe checks/tests and a GC dry-run, and reports skipped mutating commands |
| `npm run gc` | Reports known generated paths without deleting them; use `npm run gc -- --apply` only for explicit cleanup |

## Capability ledger

- **Application Scaffold:** `implemented` (Electron lifecycle in `src/main/app-lifecycle.js`, health entry point, and package scripts).
- **Knowledge Base:** `implemented` (product requirements, architecture, decisions, quality, reliability, security, and debt are indexed here and in `AGENTS.md`).
- **Repository Commands:** `implemented` (`package.json`, `scripts/setup.js`, `scripts/doctor.js`, and `scripts/gc.js`).
- **Quality Checks:** `implemented` (`scripts/check.js`, `test/smoke.test.js`).
- **Evaluation:** `implemented` (representative capture, follow-up context, prompt timeline, cancellation, and Pi gateway smoke paths in `test/smoke.test.js`).
- **Architecture Boundaries:** `implemented` (IPC validation, preload allowlist, Pi gateway boundary, and `scripts/check.js` enforcement).
- **Observability:** `implemented` (structured startup logs and machine-readable health output).
- **Review Loop:** `implemented` (implementation, deterministic verification, review, feedback resolution, and final verification are recorded in the agent workflow and maintenance guidance).
- **Workspace Cleanup:** `implemented` (`scripts/gc.js` only targets known generated paths and defaults to dry-run).
- **Entropy Control:** `partial` (current docs record known debt; no recurring semantic-drift detector exists yet).
- **Interactive Legibility:** `implemented` (frameless overlay shell, secure preload bridge, capture selection, and settings drawer).
- **Continuous Integration:** `deferred` (no CI provider is configured or established in the repository).

## Quality, reliability, and security

- **Quality:** `npm test` covers contracts, settings masking, session retention, capture math, prompt constraints, IPC context, renderer prompt display, shortcuts, Pi streaming, and meeting lifecycle.
- **Reliability:** Pi runs are single-active, cancellable, time-bounded, and disposed after terminal events. The selected provider/model must exist in that provider's catalog: an unknown model fails with `MODEL_UNAVAILABLE` instead of silently running another model, and the settings picker lists only text chat models. Catalogs come from the Pi model service for providers with resolved credentials (refreshed per provider at most once per process, cached for four hours under `userData/pi`, disabled by `PI_OFFLINE`) and, for Gemini with a configured API key, from Google's Gemini API (`generativelanguage.googleapis.com/v1beta/models`), otherwise falling back to the pinned SDK snapshot. Meeting summaries wait for Pi gateway idle; session memory is bounded to 50 events or 1 MiB; meeting JSON writes are atomic.
- **Security:** Credentials stay in the main process and reach the renderer only as masked status. Captured image bytes are request-time data and are not retained in session memory. Meeting audio is memory-only: OpenAI and Gemini Live modes stream it to their respective live transcription endpoints, while Sherpa mode processes it locally; in all modes, the finalized transcript is sent to the configured Pi summary provider and never saved to ordinary session history.

## Known debt and deferred work

- CI and release packaging are not configured.
- Ordinary voice-composer submission is not wired in; Meeting mode provides separate live transcription for meeting capture.
- The default capture service has no OCR provider wired in.
- Entropy control is manual. Run `kuskus reconcile` after a material architecture or command change until a recurring drift pattern justifies a deterministic check.

## Review loop

For non-trivial changes, use this order: implementation, deterministic verification, independent or primary-agent review, feedback resolution, and final verification. Keep plans outside the repository for isolated work. Add a repository-local plan only when a change spans sessions or needs explicit migration tracking.

## Authoritative Decision Log (Precedence Over Draft PRD §14)

These decisions take explicit precedence over the draft open questions in `PRD.md §14` and govern the implemented product:

1. **Naming:** Rebrand to **Clueless** as a general-purpose technical assistant (takes precedence over draft "OpenCluely" references).
2. **Platform Scope:** **Windows Only** for v1 release (streamlining display capture, shortcuts, and capability hooks to `win32`).
3. **Voice Submission:** **Explicit confirmation** required before request dispatch; automatic submission upon speech completion is rejected.
4. **Credential Storage:** **Pi's native authentication store (platform-resolved)**; application code avoids custom storage or environment variable shims and never exposes credentials to renderer processes.
5. **Display Tracking:** **Automatically follow the active cursor's monitor** when toggled.
6. **Keyboard Shortcuts:** Global shortcuts selected to avoid host IDE/editor conflicts (strictly avoiding reserved arrow keys).
7. **Context Retention:** **Scanned text only**; raw image buffers are released immediately after OCR/text extraction to minimize memory usage (explicitly supersedes draft PRD §5.7 and §14 item 7 regarding retaining recent images).
8. **Response Density:** Establish necessary UI density modes strictly from real user workflows before introducing speculative settings.
9. **Presentation Mode:** **Retain an optional, clearly labeled presentation mode** for window and taskbar labels; disguise capabilities are preserved rather than eliminated.
