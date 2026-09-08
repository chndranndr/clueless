# AGENTS.md

Repository instructions and architectural map for AI coding agents.

## Source of Truth

- [PRD.md](PRD.md): Product requirements, core contracts, and feature specifications.
- [docs/index.md](docs/index.md): Architecture map, development workflow, authoritative decision log, and capability ledger.

## Product Intent

**Clueless** is a discreet, keyboard-first desktop assistant that turns screen context, text, and optional voice into a focused Pi-powered answer using `@earendil-works/pi-coding-agent`.

## Observed State

The repository contains a runnable Windows Electron overlay backed by the Pi SDK, with bounded text-only session memory, display/area capture, secure preload IPC, and a native Node smoke suite. CI and release packaging remain deferred.

## Command Surface

| Command | Purpose |
|---|---|
| `npm run setup` | Verify environment, Node version, and workspace directories |
| `npm start` | Launch the Electron overlay application |
| `npm run dev` | Emit the machine-readable development/health entry point |
| `npm run format` | Run deterministic formatting check (whitespace and EOF newlines) |
| `npm run check` | Mechanical verification (formatting, JS syntax, doc links, architecture boundaries, and manifest v2 contracts) |
| `npm test` | Run native test suite (`node:test`) |

## Architecture Boundaries

- `src/main/`: Main process lifecycle, overlay, capture selection, preload, IPC, and shortcuts.
- `src/services/`: Settings, bounded session memory, prompt catalog, capabilities, Pi gateway, and capture services.
- `src/shared/`: Core contracts (`contracts.js` matching PRD §8.3–8.5) and structured logging (`logger.js`).
- `renderer/`: Context-isolated overlay shell and selection surface.
- `test/`: Automated checks using native `node:test` and `node:assert`.
- `scripts/`: Cross-platform Node maintenance scripts without external dependencies.

## Key Architectural Decisions (Authoritative Log)

These decisions take explicit precedence over draft `PRD.md §14` and govern the implemented Windows overlay:

1. **Target Platform:** Windows Only for v1.
2. **Authentication:** Pi's native authentication store (platform-resolved); never expose credentials to renderer processes.
3. **Display Tracking:** Automatically follow the active cursor's monitor.
4. **Context Retention:** Retain scanned context text only; release raw image buffers immediately after extraction (takes precedence over draft PRD §5.7).
5. **Speech:** Require explicit confirmation before submission.
6. **Shortcuts:** Global shortcuts must not hijack reserved host arrow keys.
7. **Presentation Mode:** Retain optional, clearly labeled presentation mode for window/taskbar labels.

## Invariants

1. **Pi SDK Boundary:** All model interactions route through Pi SDK; no raw provider SDKs.
2. **Credential Safety:** Never expose raw API keys or tokens to renderer processes.
3. **Discreet Utility:** No false stealth or detection-bypass claims; capabilities are disclosed honestly.
4. **Lean Implementation:** Prefer Node.js standard library; avoid unrequested dependencies and boilerplate.
5. **Deterministic Verification:** Every non-trivial change must be accompanied by an executable check.
