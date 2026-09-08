# Clueless Architecture & Development Guide

This repository contains the Windows-only Clueless desktop overlay, a discreet keyboard-first assistant powered by the Pi SDK (`@earendil-works/pi-coding-agent`).

## Core Documentation

- [Product Requirements Document](../PRD.md): Product requirements, user flows, contracts, and delivery plan.
- [Agent Instructions](../AGENTS.md): Operational boundaries and engineering rules for coding agents.

## Observed State & Architecture

The repository contains a runnable Electron overlay with a secure main/preload/renderer split:

- **Runtime & Language:** CommonJS JavaScript on Electron, with Pi SDK dependencies and native Node tooling.
- **Main Process (`src/main/`):** Single-instance lifecycle, tray menu, overlay positioning, global shortcuts, validated IPC, and area-selection surface.
- **Services (`src/services/`):** Settings persistence with masked auth status, bounded text-only session memory, prompt catalog, platform capabilities, restricted Pi streaming, and Windows display capture.
- **Shared Contracts (`src/shared/contracts.js`):** Validated request/event schemas conforming to PRD §8.3–8.5.
- **Renderer (`renderer/`):** Context-isolated dark utility shell with timeline streaming, composer, settings drawer, and capture controls.
- **Test Suite (`test/smoke.test.js`):** Native `node:test` coverage for contracts, settings, session retention, prompt constraints, capture math, shortcut policy, and Pi gateway streaming.
- **Workspace Tooling (`scripts/`):** Standard-library Node scripts for setup and deterministic verification.

## Development & Verification Commands

All workflow tasks are executed through standard `package.json` scripts:

| Command | Action |
|---|---|
| `npm run setup` | Validates environment and ensures required workspace directories exist |
| `npm start` | Launches the Electron overlay application |
| `npm run dev` | Runs the machine-readable development/health entry point |
| `npm run format` | Executes deterministic formatting verification |
| `npm run check` | Verifies formatting, JavaScript syntax, documentation links, architecture boundaries, and manifest v2 contracts |
| `npm test` | Runs the automated suite using `node:test` |

## Capability Ledger

- **Application Scaffold:** `implemented` (Electron lifecycle in `src/main/app-lifecycle.js`, health entry point, and package scripts).
- **Knowledge Base:** `implemented` (indexed in `AGENTS.md`, `docs/index.md`, and `PRD.md`).
- **Repository Commands:** `implemented` (`package.json`, `scripts/setup.js`).
- **Quality Checks:** `implemented` (`scripts/check.js`, `test/smoke.test.js`).
- **Interactive Legibility:** `implemented` (frameless overlay shell, secure preload bridge, capture selection, and settings drawer).
- **Continuous Integration:** `deferred` (no CI provider is configured or established in the repository).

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
