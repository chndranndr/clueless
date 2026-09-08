// OpenCluely Core Contracts (PRD §8.3, §8.4, §8.5)

const REQUEST_SOURCES = Object.freeze(['display', 'area', 'text', 'voice']);
const CONTEXT_POLICIES = Object.freeze(['recent', 'none', 'continue-image-thread']);

const EVENT_TYPES = Object.freeze([
  'started',
  'capture',
  'listening',
  'transcript',
  'delta',
  'completed',
  'cancelled',
  'failed'
]);

const OVERLAY_STATES = Object.freeze([
  'hidden',
  'ready',
  'capturing',
  'listening',
  'generating',
  'complete',
  'error'
]);

// Executable state machine transition table (PRD §8.5)
const STATE_TRANSITIONS = Object.freeze({
  hidden: Object.freeze({
    toggle: 'ready'
  }),
  ready: Object.freeze({
    toggle: 'hidden',
    capture: 'capturing',
    text: 'generating',
    voice: 'listening',
    clear: 'ready'
  }),
  capturing: Object.freeze({
    success: 'generating',
    cancel: 'ready',
    failure: 'error'
  }),
  listening: Object.freeze({
    final: 'generating',
    cancel: 'ready',
    failure: 'error'
  }),
  generating: Object.freeze({
    stream: 'complete',
    cancel: 'ready',
    failure: 'error'
  }),
  complete: Object.freeze({
    ready: 'ready',
    capture: 'capturing',
    text: 'generating',
    voice: 'listening',
    toggle: 'hidden',
    clear: 'ready'
  }),
  error: Object.freeze({
    dismiss: 'ready',
    retry: 'generating',
    toggle: 'hidden'
  })
});

function transitionOverlayState(currentState, action) {
  const allowed = STATE_TRANSITIONS[currentState];
  if (!allowed) {
    throw new Error(`Invalid current state: ${currentState}`);
  }
  const next = allowed[action];
  if (!next) {
    throw new Error(`Invalid transition action "${action}" from state "${currentState}"`);
  }
  return next;
}

function validateRequest(req) {
  if (!req || typeof req !== 'object') {
    throw new Error('Request must be a non-null object');
  }
  if (!req.requestId || typeof req.requestId !== 'string') {
    throw new Error('Request requires a valid string requestId');
  }
  if (!req.sessionId || typeof req.sessionId !== 'string') {
    throw new Error('Request requires a valid string sessionId');
  }
  if (!REQUEST_SOURCES.includes(req.source)) {
    throw new Error(`Invalid request source: ${req.source}. Expected one of: ${REQUEST_SOURCES.join(', ')}`);
  }
  if (req.text !== undefined && typeof req.text !== 'string') {
    throw new Error('Request text must be a string if provided');
  }
  if (req.skill !== undefined && typeof req.skill !== 'string') {
    throw new Error('Request skill must be a string if provided');
  }
  if (req.language !== undefined && typeof req.language !== 'string') {
    throw new Error('Request language must be a string if provided');
  }
  if (req.contextPolicy !== undefined && !CONTEXT_POLICIES.includes(req.contextPolicy)) {
    throw new Error(`Invalid contextPolicy: ${req.contextPolicy}. Expected one of: ${CONTEXT_POLICIES.join(', ')}`);
  }

  // When image is present, enforce the PRD §8.3 image structure
  if (req.image !== undefined) {
    if (!req.image || typeof req.image !== 'object') {
      throw new Error('Request image must be a non-null object');
    }
    if (typeof req.image.mimeType !== 'string' || !req.image.mimeType) {
      throw new Error('Request image requires a non-empty string mimeType');
    }
    if (typeof req.image.displayId !== 'string' || !req.image.displayId) {
      throw new Error('Request image requires a non-empty string displayId');
    }
    if (!req.image.logicalBounds || typeof req.image.logicalBounds !== 'object') {
      throw new Error('Request image requires logicalBounds object');
    }
    const b = req.image.logicalBounds;
    if (typeof b.x !== 'number' || typeof b.y !== 'number' || typeof b.width !== 'number' || typeof b.height !== 'number') {
      throw new Error('Request image logicalBounds must contain numeric x, y, width, height');
    }
    if (!req.image.pixelSize || typeof req.image.pixelSize !== 'object') {
      throw new Error('Request image requires pixelSize object');
    }
    const p = req.image.pixelSize;
    if (typeof p.width !== 'number' || typeof p.height !== 'number') {
      throw new Error('Request image pixelSize must contain numeric width and height');
    }
    // data is optional payload (omitted across renderer IPC per PRD §8.3 note)
    if (req.image.data !== undefined && typeof req.image.data !== 'string') {
      throw new Error('Request image data must be a string if provided');
    }
  }

  return true;
}

function validateEvent(evt) {
  if (!evt || typeof evt !== 'object') {
    throw new Error('Event must be a non-null object');
  }
  if (!evt.requestId || typeof evt.requestId !== 'string') {
    throw new Error('Event requires a valid string requestId');
  }
  if (!evt.sessionId || typeof evt.sessionId !== 'string') {
    throw new Error('Event requires a valid string sessionId');
  }
  if (!EVENT_TYPES.includes(evt.type)) {
    throw new Error(`Invalid event type: ${evt.type}. Expected one of: ${EVENT_TYPES.join(', ')}`);
  }
  if (evt.delta !== undefined && typeof evt.delta !== 'string') {
    throw new Error('Event delta must be a string if provided');
  }
  if (evt.transcript !== undefined && typeof evt.transcript !== 'string') {
    throw new Error('Event transcript must be a string if provided');
  }

  // When error is present, enforce the PRD §8.4 error structure
  if (evt.error !== undefined) {
    if (!evt.error || typeof evt.error !== 'object') {
      throw new Error('Event error must be a non-null object');
    }
    if (typeof evt.error.code !== 'string' || !evt.error.code) {
      throw new Error('Event error requires a non-empty string code');
    }
    if (typeof evt.error.message !== 'string') {
      throw new Error('Event error requires a string message');
    }
    if (typeof evt.error.retryable !== 'boolean') {
      throw new Error('Event error requires a boolean retryable field');
    }
  }

  return true;
}

module.exports = {
  REQUEST_SOURCES,
  CONTEXT_POLICIES,
  EVENT_TYPES,
  OVERLAY_STATES,
  STATE_TRANSITIONS,
  transitionOverlayState,
  validateRequest,
  validateEvent
};
