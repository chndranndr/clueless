'use strict';

const DEFAULT_SHORTCUTS = Object.freeze({
  toggle: 'CommandOrControl+Shift+Space',
  captureDisplay: 'CommandOrControl+Shift+C',
  captureArea: 'CommandOrControl+Shift+A',
  openSettings: 'CommandOrControl+Shift+,'
});

const ARROW_KEYS = /^(?:arrow)?(?:up|down|left|right)$/i;
const NOOP = () => {};

function normalizeAccelerator(accelerator) {
  if (typeof accelerator !== 'string' || !accelerator.trim()) {
    throw new TypeError('Shortcut accelerators must be non-empty strings');
  }

  const parts = accelerator.split('+').map((part) => part.trim());
  if (parts.some((part) => !part || ARROW_KEYS.test(part.replace(/\s+/g, '')))) {
    throw new Error(`Arrow-key accelerators are not allowed: ${accelerator}`);
  }

  return parts.join('+');
}

function canonicalAccelerator(accelerator) {
  return accelerator.toLowerCase();
}

/**
 * Validate and normalize an action-to-accelerator map without touching Electron.
 */
function validateShortcutMap(shortcutMap) {
  if (!shortcutMap || typeof shortcutMap !== 'object' || Array.isArray(shortcutMap)) {
    throw new TypeError('Shortcut map must be a non-null object');
  }

  const normalized = {};
  const owners = new Map();
  for (const action of Object.keys(shortcutMap)) {
    if (!action.trim()) throw new Error('Shortcut action names must be non-empty strings');
    const accelerator = normalizeAccelerator(shortcutMap[action]);
    const canonical = canonicalAccelerator(accelerator);
    const previous = owners.get(canonical);
    if (previous) {
      const error = new Error(`Shortcut accelerator conflict between ${previous} and ${action}`);
      error.conflicts = [previous, action];
      throw error;
    }
    owners.set(canonical, action);
    normalized[action] = accelerator;
  }

  return Object.freeze(normalized);
}

function isOptionsObject(value) {
  return value && typeof value === 'object' && value.globalShortcut;
}

function resolveArgs(globalShortcutOrOptions, shortcutMap, handlers) {
  if (isOptionsObject(globalShortcutOrOptions)) {
    const options = globalShortcutOrOptions;
    return {
      globalShortcut: options.globalShortcut,
      shortcutMap: options.shortcuts || options.shortcutMap || DEFAULT_SHORTCUTS,
      handlers: options.handlers || options.callbacks || options
    };
  }

  // A handler-only second argument is a useful shorthand for the defaults.
  if (
    shortcutMap &&
    typeof shortcutMap === 'object' &&
    Object.keys(shortcutMap).length > 0 &&
    Object.values(shortcutMap).every((value) => typeof value === 'function')
  ) {
    return { globalShortcut: globalShortcutOrOptions, shortcutMap: DEFAULT_SHORTCUTS, handlers: shortcutMap };
  }

  return {
    globalShortcut: globalShortcutOrOptions,
    shortcutMap: shortcutMap || DEFAULT_SHORTCUTS,
    handlers: handlers || {}
  };
}

function safeNormalizedMap(shortcutMap) {
  const normalized = {};
  if (!shortcutMap || typeof shortcutMap !== 'object' || Array.isArray(shortcutMap)) return normalized;
  for (const action of Object.keys(shortcutMap)) {
    try {
      normalized[action] = normalizeAccelerator(shortcutMap[action]);
    } catch {
      // Invalid entries are deliberately omitted: never expose or reserve arrows.
    }
  }
  return normalized;
}

function validationConflicts(shortcutMap, error) {
  if (Array.isArray(error && error.conflicts)) return error.conflicts;
  const conflicts = [];
  if (shortcutMap && typeof shortcutMap === 'object' && !Array.isArray(shortcutMap)) {
    for (const action of Object.keys(shortcutMap)) {
      try {
        normalizeAccelerator(shortcutMap[action]);
      } catch {
        conflicts.push(action);
      }
    }
  }
  return conflicts.length ? conflicts : ['shortcut-map'];
}

function handlerFor(handlers, action) {
  if (handlers && typeof handlers[action] === 'function') return handlers[action];
  const eventName = `on${action.charAt(0).toUpperCase()}${action.slice(1)}`;
  return handlers && typeof handlers[eventName] === 'function' ? handlers[eventName] : NOOP;
}

function registerShortcuts(globalShortcutOrOptions, shortcutMap, handlers) {
  const args = resolveArgs(globalShortcutOrOptions, shortcutMap, handlers);
  let normalized;
  try {
    normalized = validateShortcutMap(args.shortcutMap);
  } catch (error) {
    return {
      registered: false,
      conflicts: validationConflicts(args.shortcutMap, error),
      shortcuts: safeNormalizedMap(args.shortcutMap)
    };
  }

  const conflicts = [];
  if (!args.globalShortcut || typeof args.globalShortcut.register !== 'function') {
    return { registered: false, conflicts: Object.keys(normalized), shortcuts: normalized };
  }

  for (const action of Object.keys(normalized)) {
    try {
      if (!args.globalShortcut.register(normalized[action], handlerFor(args.handlers, action))) {
        conflicts.push(action);
      }
    } catch {
      conflicts.push(action);
    }
  }

  return {
    registered: conflicts.length === 0,
    conflicts,
    shortcuts: normalized
  };
}

function unregisterShortcuts(globalShortcutOrOptions, shortcutMap) {
  const args = resolveArgs(globalShortcutOrOptions, shortcutMap, {});
  let normalized;
  try {
    normalized = validateShortcutMap(args.shortcutMap);
  } catch (error) {
    return {
      unregistered: false,
      conflicts: validationConflicts(args.shortcutMap, error),
      shortcuts: safeNormalizedMap(args.shortcutMap)
    };
  }

  const conflicts = [];
  if (!args.globalShortcut || typeof args.globalShortcut.unregister !== 'function') {
    return { unregistered: false, conflicts: Object.keys(normalized), shortcuts: normalized };
  }

  for (const action of Object.keys(normalized)) {
    try {
      args.globalShortcut.unregister(normalized[action]);
    } catch {
      conflicts.push(action);
    }
  }

  return { unregistered: conflicts.length === 0, conflicts, shortcuts: normalized };
}

module.exports = {
  DEFAULT_SHORTCUTS,
  validateShortcutMap,
  registerShortcuts,
  unregisterShortcuts
};
