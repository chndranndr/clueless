# Clueless

> Why pay $60 for Cluely when you can run an inspectable Windows overlay instead?

Clueless is a source-only Windows desktop assistant for screen-aware technical help. It puts capture, prompts, and streaming answers in one small Electron window, then sends the request through the Pi SDK.

The joke is the invoice. This repository has no billing screen.

Clueless is not affiliated with Cluely.

## What it does

- Keeps a frameless overlay available from the tray and keyboard shortcuts.
- Captures the active display or a selected area.
- Provides Meeting mode with system-audio loopback or microphone live transcription (OpenAI Realtime, Gemini Live when using the Gemini provider, or on-device English Sherpa WASM), Pi-generated summaries, and Markdown export.
- Streams provider responses into one timeline with code-block copy actions.
- Keeps follow-up text in a bounded, in-memory session. Raw capture bytes are not retained there.
- Routes model calls through restricted Pi sessions with tools, extensions, skills, templates, themes, and context files disabled.
- Supports `openai-codex`, `openai`, `deepseek`, and `gemini` provider mappings.
- Shows masked authentication status and persists non-secret preferences in the main process.

## Current limits

This is a development build, not a packaged release.

- Windows is the v1 target.
- Ordinary voice-composer input is not wired in yet; live meeting transcription is available in Meeting mode.
- OCR is not wired into the default capture service. Captured images go to the selected provider for analysis.
- Session memory lives in the running app process and is bounded to 50 events or 1 MiB.
- There is no installer, CI workflow, or release artifact in this repository yet.

## Run it

Requirements: Windows and Node.js 22.19 or newer.

```powershell
npm ci
npm run setup
npm start
```

The machine-readable health check is useful when Electron is not what you meant to debug:

```powershell
npm run dev -- --health
```

## Provider setup

Use Pi's native login state where supported, enter an API key directly in Settings for Gemini, OpenAI, or DeepSeek (saved to Pi's native `~/.pi/agent/auth.json`), or set credentials in the shell that launches the app. The supported environment variable names are:

| Provider | Environment variables |
|---|---|
| OpenAI Codex | `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` |
| OpenAI | `OPENAI_API_KEY` |
| DeepSeek | `DEEPSEEK_API_KEY` |
| Gemini | `GEMINI_API_KEY`, `GOOGLE_API_KEY` |

When a Gemini API key is configured, Clueless queries Google's Gemini API (`generativelanguage.googleapis.com/v1beta/models`) for available `generateContent` chat models and falls back to the bundled Pi catalog when offline or unconfigured. Requests run through Pi's Google Generative AI adapter (`@google/genai`). In Meeting mode, selecting the `gemini` provider offers **Gemini Live** (`BidiGenerateContent` with `inputAudioTranscription`) or **Sherpa · Local EN** for transcription.

Never commit a credential. `.gitignore` covers common secret files, local settings, dumps, databases, logs, and capture folders. The renderer receives authentication status and a masked suffix, not the raw value.

## Data boundary

Prompts and captured images are sent to the selected provider. In Meeting mode, raw audio stays in memory only: OpenAI Realtime and Gemini Live stream audio to their live transcription endpoints, while local Sherpa transcribes on-device; in all modes, the finalized transcript is sent to the configured Pi provider for summary. Clueless does not promise local-only processing. The main process owns credentials; the renderer receives authentication status and a masked suffix. Raw capture bytes are not retained in session memory. Content protection is best-effort and platform-dependent, not invisibility.

## Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl/Cmd+Shift+Space` | Toggle the overlay |
| `Ctrl/Cmd+Shift+C` | Capture the active display |
| `Ctrl/Cmd+Shift+A` | Capture an area |
| `Ctrl/Cmd+Shift+,` | Open Settings |
Arrow keys are intentionally not reserved.

## Verify it

```powershell
npm test
npm run check
npm run format
npm run doctor
npm run gc
```

The checks cover contracts, settings masking, text-only session retention, capture coordinate math, shortcut policy, Pi gateway restrictions, streaming cancellation, and the repository manifest.

## Project shape

```text
src/main/       Electron lifecycle, overlay, IPC, preload, shortcuts
src/services/   Capture, Pi gateway, settings, session memory, capabilities
src/shared/     Request, event, and overlay-state contracts
renderer/       Overlay shell and area-selection surface
prompts/        Built-in skills
scripts/        Setup and deterministic checks
test/           Native node:test smoke suite
```

Read the [product requirements](PRD.md), [architecture guide](docs/index.md), and [agent rules](AGENTS.md) for the longer version.

## The $60 question

If a screen-aware assistant needs a subscription, a pricing page, and a motivational speech about productivity, that is one product choice. Clueless takes the less dramatic route: source code, an Electron window, and your own Pi setup.

It still needs a provider. It does not pretend the invoice is a feature.

## License

No `LICENSE` file has been added yet. Treat this checkout as development source, not a redistribution grant.
