'use strict';

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { test } = require('node:test');

const {
  GRID_BITMAP_HEIGHT,
  GRID_BITMAP_WIDTH,
  compareSignatures,
  computeDHashFromBitmap,
  computeGridSignatureFromBitmap,
  hammingDistance
} = require('../src/services/screen-hash');
const {
  GEMINI_DECISIONS_URL,
  OPENAI_DECISIONS_URL,
  ScreenDecisionsRouter,
  buildGeminiScreenQuestions,
  buildOpenAiScreenQuestions,
  parseScreenDecisionsPayload
} = require('../src/services/screen-decisions-router');
const { ScreenWatchService, buildWatchSystemPrompt } = require('../src/services/screen-watch-service');
const { PiGateway } = require('../src/services/pi-gateway');

function makeBitmap(width, height, fillFn) {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [b, g, r, a = 255] = fillFn(x, y);
      const i = (y * width + x) * 4;
      buf[i] = b;
      buf[i + 1] = g;
      buf[i + 2] = r;
      buf[i + 3] = a;
    }
  }
  return buf;
}

function makeSig(fullHash, tileHashes = null) {
  const tiles = tileHashes || Array(16).fill(fullHash);
  return { fullHash: BigInt(fullHash), tiles: tiles.map((h) => BigInt(h)) };
}

function makeFakeImage(id) {
  return {
    id,
    getSize: () => ({ width: 1280, height: 720 })
  };
}

test('screen-hash computes 64-bit dHash, 4x4 tile grid, and classifies unchanged/minor/major motion', () => {
  const gradLeft = makeBitmap(9, 8, (x) => [x * 28, x * 28, x * 28]);
  const gradRight = makeBitmap(9, 8, (x) => [(8 - x) * 28, (8 - x) * 28, (8 - x) * 28]);

  const h1 = computeDHashFromBitmap(gradLeft, 9, 8, 'bgra');
  const h1Again = computeDHashFromBitmap(gradLeft, 9, 8, 'bgra');
  const h2 = computeDHashFromBitmap(gradRight, 9, 8, 'bgra');

  assert.equal(typeof h1, 'bigint');
  assert.equal(hammingDistance(h1, h1Again), 0);
  assert.equal(hammingDistance(h1, h2), 64);

  const gridA = computeGridSignatureFromBitmap(
    makeBitmap(GRID_BITMAP_WIDTH, GRID_BITMAP_HEIGHT, (x) => [x * 6, x * 6, x * 6])
  );
  assert.equal(gridA.tiles.length, 16);
  assert.equal(compareSignatures(gridA, gridA).kind, 'unchanged');

  const minorSig = makeSig(gridA.fullHash, gridA.tiles.map((t, i) => (i === 15 ? (t ^ 0xffffn) : t)));
  const minorResult = compareSignatures(gridA, minorSig);
  assert.equal(minorResult.changedTiles, 1);
  assert.equal(minorResult.kind, 'minor');

  const majorSig = makeSig(gridA.fullHash ^ 0xffffffffn, gridA.tiles.map((t, i) => (i < 6 ? (t ^ 0xffffn) : t)));
  const majorResult = compareSignatures(gridA, majorSig);
  assert.equal(majorResult.kind, 'major');
});

test('ScreenDecisionsRouter sends multimodal Gemini/OpenAI payloads with header auth and falls back to null', async () => {
  const calls = [];
  const router = new ScreenDecisionsRouter({
    resolveGeminiApiKey: async () => 'gemini-secret-key',
    resolveOpenAiApiKey: async () => 'openai-secret-key',
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (url === GEMINI_DECISIONS_URL) {
        return {
          ok: true,
          json: async () => ({
            answers: {
              has_readable_content: { noul: 0.95 },
              screen_relation: { choice: 'same_content' },
              matched_page_id: { choice: 'page_1' },
              is_incremental_typing_only: { noul: 0.1 },
              has_new_error_or_test_failure: { noul: 0.05 },
              content_type: { choice: 'manga' }
            }
          })
        };
      }
      return {
        ok: true,
        json: async () => ({
          answers: [
            { name: 'has_readable_content', value: true },
            { name: 'screen_relation', value: 'continuation_of_current' },
            { name: 'matched_page_id', value: 'none' },
            { name: 'is_incremental_typing_only', value: false },
            { name: 'has_new_error_or_test_failure', value: true },
            { name: 'content_type', value: 'coding_test' }
          ]
        })
      };
    }
  });

  const cached = [{ pageId: 'page_1', shortSummary: 'Chapter 1 page 1 dialogue' }];
  const gemResult = await router.evaluate({
    provider: 'gemini',
    imageBase64: 'AAA',
    preset: 'auto',
    currentEntry: cached[0],
    cachedEntries: cached
  });
  assert.equal(calls[0].url, GEMINI_DECISIONS_URL);
  assert.equal(calls[0].headers['x-goog-api-key'], 'gemini-secret-key');
  assert.equal(calls[0].body.input[1].inlineData.data, 'AAA');
  assert.equal(gemResult.hasReadableContent, true);
  assert.equal(gemResult.screenRelation, 'same_content');
  assert.equal(gemResult.matchedPageId, 'page_1');
  assert.equal(gemResult.contentType, 'manga');

  const oaiResult = await router.evaluate({
    provider: 'openai',
    imageBase64: 'BBB',
    preset: 'coding-test',
    currentEntry: cached[0],
    cachedEntries: cached
  });
  assert.equal(calls[1].url, OPENAI_DECISIONS_URL);
  assert.equal(calls[1].headers.authorization, 'Bearer openai-secret-key');
  assert.match(calls[1].body.input[1].image_url, /^data:image\/jpeg;base64,BBB$/);
  assert.equal(oaiResult.screenRelation, 'continuation_of_current');
  assert.equal(oaiResult.hasNewErrorOrTestFailure, true);
  assert.equal(oaiResult.contentType, 'coding_test');

  assert.equal(await router.evaluate({ provider: 'deepseek', imageBase64: 'CCC', cachedEntries: cached }), null);
  assert.equal(parseScreenDecisionsPayload({}, ['page_1']), null);

  const failingRouter = new ScreenDecisionsRouter({
    resolveGeminiApiKey: async () => 'gemini-key',
    fetch: async () => ({ ok: false, status: 500 })
  });
  assert.equal(await failingRouter.evaluate({ provider: 'gemini', imageBase64: 'AAA' }), null);
});

test('ScreenWatchService handles idle skip, adaptive debounce, same_content cache hit, continuation, and coding-test typing/error rules', async () => {
  let clock = 1000;
  let frameIndex = 0;
  const frames = [];
  const sigById = new Map();
  const decisionsQueue = [];
  const piRequests = [];
  const events = [];
  const clearedIntervals = [];

  const service = new ScreenWatchService({
    captureService: {
      captureWatchFrame: async () => ({
        nativeImage: frames[frameIndex],
        display: { id: '1', bounds: { x: 0, y: 0, width: 1280, height: 720 } },
        logicalBounds: { x: 0, y: 0, width: 1280, height: 720 }
      })
    },
    settingsStore: { getPublicSettings: () => ({ provider: 'gemini', model: 'gemini-2.5-flash' }) },
    decisionsRouter: { evaluate: async () => decisionsQueue.shift() || null },
    hashImage: (img) => sigById.get(img.id),
    encodeImage: (img) => ({ buffer: Buffer.from(`img_${img.id}`), pixelSize: { width: 1280, height: 720 } }),
    gateway: {
      async runDetachedRequest(req, onEvent) {
        piRequests.push(req);
        const text = `Explanation #${piRequests.length} (${req.contextText ? 'cont' : 'new'})`;
        onEvent?.({ type: 'delta', delta: text });
        return { status: 'completed', text };
      }
    },
    setInterval: () => 42,
    clearInterval: (id) => clearedIntervals.push(id),
    setTimeout: (fn) => { fn(); return 99; },
    clearTimeout: () => {},
    now: () => clock,
    majorStableFrames: 2,
    minorStableFrames: 4,
    cooldownMs: 100,
    errorHintCooldownMs: 5000,
    sessionCap: 3,
    maxCacheSize: 5
  });

  service.onEvent((evt) => events.push(evt));
  await service.start({ mode: 'display', preset: 'auto', router: 'decisions' });

  const pushFrame = (id, sig) => {
    frames.push(makeFakeImage(id));
    sigById.set(id, sig);
    frameIndex = frames.length - 1;
  };

  // Page 1 (major change, 2 stable frames required)
  const sigP1 = makeSig(0x0001n);
  pushFrame('p1', sigP1);
  decisionsQueue.push({
    source: 'gemini-decisions',
    hasReadableContent: true,
    screenRelation: 'new_content',
    matchedPageId: null,
    isIncrementalTypingOnly: false,
    hasNewErrorOrTestFailure: false,
    contentType: 'coding_test'
  });
  await service.tick(); // stable 1
  assert.equal(piRequests.length, 0);
  await service.tick(); // stable 2 -> triggers Tier 2 + Tier 3
  assert.equal(piRequests.length, 1);

  // Idle screen -> 0 extra API calls
  await service.tick();
  await service.tick();
  assert.equal(piRequests.length, 1);

  // Continuation (scroll down to constraints)
  clock += 1000;
  const sigP1Cont = makeSig(0xfff0n);
  pushFrame('p1c', sigP1Cont);
  decisionsQueue.push({
    source: 'gemini-decisions',
    hasReadableContent: true,
    screenRelation: 'continuation_of_current',
    matchedPageId: null,
    isIncrementalTypingOnly: false,
    hasNewErrorOrTestFailure: false,
    contentType: 'coding_test'
  });
  await service.tick();
  await service.tick();
  await service.tick();
  assert.equal(piRequests.length, 2);
  assert.match(piRequests[1].contextText, /Explanation #1/);

  // Minor local edit (typing in 1 tile) requires minorStableFrames=4 and skips when typing-only
  clock += 1000;
  const sigTyping = makeSig(sigP1Cont.fullHash, sigP1Cont.tiles.map((t, i) => (i === 15 ? t ^ 0xffffn : t)));
  pushFrame('type1', sigTyping);
  decisionsQueue.push({
    source: 'gemini-decisions',
    hasReadableContent: true,
    screenRelation: 'same_content',
    matchedPageId: 'page_2',
    isIncrementalTypingOnly: true,
    hasNewErrorOrTestFailure: false,
    contentType: 'coding_test'
  });
  await service.tick(); // 1
  await service.tick(); // 2
  await service.tick(); // 3
  assert.equal(piRequests.length, 2);
  await service.tick(); // 4 -> skipped typing
  assert.equal(piRequests.length, 2);

  // Scroll back to Page 1 -> same_content cache hit (0 AI calls)
  clock += 1000;
  pushFrame('p1_back', sigP1);
  decisionsQueue.push({
    source: 'gemini-decisions',
    hasReadableContent: true,
    screenRelation: 'same_content',
    matchedPageId: 'page_1',
    isIncrementalTypingOnly: false,
    hasNewErrorOrTestFailure: false,
    contentType: 'coding_test'
  });
  await service.tick();
  await service.tick();
  await service.tick();
  assert.equal(piRequests.length, 2);
  assert.ok(events.some((e) => e.type === 'cache-hit' && e.pageId === 'page_1'));

  // Coding error hint -> triggers Tier 3 and hits sessionCap=3 -> auto-pauses
  clock += 6000;
  const sigErr = makeSig(0xabcd1234n);
  pushFrame('err', sigErr);
  decisionsQueue.push({
    source: 'gemini-decisions',
    hasReadableContent: true,
    screenRelation: 'continuation_of_current',
    matchedPageId: null,
    isIncrementalTypingOnly: true,
    hasNewErrorOrTestFailure: true,
    contentType: 'coding_test'
  });
  await service.tick();
  await service.tick();
  await service.tick();
  assert.equal(piRequests.length, 3);
  assert.equal(service.getStatus().state, 'paused');
  assert.ok(events.some((e) => e.type === 'cap-reached'));

  // Cleanup clears timers and cache
  service.stop();
  assert.equal(service.getStatus().state, 'idle');
  assert.equal(service.getStatus().cacheSize, 0);
  assert.ok(clearedIntervals.includes(42));
});

test('ScreenWatchService falls back to dHash LRU cache, evicts oldest entries, and coalesces latest-wins frames', async () => {
  let clock = 5000;
  const pendingResolvers = [];
  const analyzedIds = [];
  const analyzedContexts = [];
  let currentId = 'a';
  const sigs = {
    a: makeSig(0x0001n),
    b: makeSig(0x0f0fn),
    c: makeSig(0xffff0000n)
  };

  const service = new ScreenWatchService({
    captureService: {
      captureWatchFrame: async () => ({
        nativeImage: makeFakeImage(currentId),
        display: { id: '1', bounds: { x: 0, y: 0, width: 800, height: 600 } },
        logicalBounds: { x: 0, y: 0, width: 800, height: 600 }
      })
    },
    settingsStore: { getPublicSettings: () => ({ provider: 'deepseek', model: 'deepseek-v4-pro' }) },
    hashImage: (img) => sigs[img.id],
    encodeImage: (img) => ({ buffer: Buffer.from(img.id), pixelSize: { width: 800, height: 600 } }),
    gateway: {
      runDetachedRequest(req) {
        analyzedIds.push(Buffer.from(req.image.data, 'base64').toString('utf8'));
        analyzedContexts.push(req.contextText);
        return new Promise((resolve) => pendingResolvers.push(resolve));
      }
    },
    setInterval: () => 7,
    clearInterval: () => {},
    setTimeout: (fn) => { fn(); return 8; },
    clearTimeout: () => {},
    now: () => clock,
    majorStableFrames: 2,
    cooldownMs: 0,
    sessionCap: 10,
    maxCacheSize: 2
  });

  await service.start({ mode: 'display', preset: 'manga-translator', router: 'dhash' });

  // Frame A starts analysis and stays in-flight
  currentId = 'a';
  await service.tick();
  await service.tick();
  assert.deepEqual(analyzedIds, ['a']);

  // While A is in-flight, settle on B then C -> latest-wins keeps only C
  currentId = 'b';
  await service.tick();
  await service.tick();
  await service.tick();
  currentId = 'c';
  await service.tick();
  await service.tick();
  await service.tick();

  // Finish A -> C should run next (skipping B), carrying A's text context for continuity
  pendingResolvers.shift()({ status: 'completed', text: 'Read A' });
  await new Promise(setImmediate);
  assert.deepEqual(analyzedIds, ['a', 'c']);
  assert.match(analyzedContexts[1], /Read A/);

  // Verify cache stores only text/hash metadata (no raw images)
  const entryA = service.session.cache.get('page_1');
  assert.equal(entryA.explanationText, 'Read A');
  assert.equal('imageData' in entryA, false);
  assert.equal('buffer' in entryA, false);

  pendingResolvers.shift()({ status: 'completed', text: 'Read C' });
  await new Promise(setImmediate);
  assert.equal(service.session.cache.size, 2);

  // Adding a 3rd cached entry evicts oldest (page_1)
  service.storeCacheEntry(service.session, {
    hash: 0x1234567890abcdefn,
    topicId: null,
    contentType: 'manga',
    explanationText: 'Read D'
  });
  assert.equal(service.session.cache.size, 2);
  assert.equal(service.session.cache.has('page_1'), false);

  service.cleanup();
});

test('PiGateway.runDetachedRequest forwards request.image to session.prompt', async () => {
  const promptCalls = [];
  const gateway = new PiGateway({
    sdk: {
      SessionManager: { inMemory: () => ({}) },
      SettingsManager: { inMemory: () => ({}) },
      createAgentSession: async () => ({
        session: {
          subscribe: () => () => {},
          prompt: async (prompt, opts) => {
            promptCalls.push({ prompt, opts });
          },
          dispose: () => {}
        }
      })
    },
    runtimeFactory: async () => ({
      authStorage: { hasAuth: () => true, getApiKey: () => 'k' },
      modelRegistry: {
        find: () => ({ id: 'gpt-5.5', provider: 'openai', api: 'openai-responses' }),
        getAll: () => [{ id: 'gpt-5.5', provider: 'openai', api: 'openai-responses' }],
        getAvailable: () => [{ id: 'gpt-5.5', provider: 'openai', api: 'openai-responses' }]
      },
      getModels: () => [{ id: 'gpt-5.5', name: 'GPT-5.5', provider: 'openai', api: 'openai-responses' }]
    }),
    provider: 'openai'
  });

  const result = await gateway.runDetachedRequest({
    requestId: 'watch_test_1',
    sessionId: 'watch_sess_1',
    source: 'display',
    text: 'Explain',
    provider: 'openai',
    model: 'gpt-5.5',
    systemPrompt: 'sys',
    image: {
      mimeType: 'image/jpeg',
      data: 'QUJD',
      displayId: '1',
      logicalBounds: { x: 0, y: 0, width: 100, height: 100 },
      pixelSize: { width: 100, height: 100 }
    }
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(promptCalls[0].opts, {
    images: [{ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }]
  });
});

test('Watch Mode prompt and Decisions API criteria handle cut-off viewports and skipped-section scroll-back', () => {
  for (const mode of ['new', 'continuation']) {
    const prompt = buildWatchSystemPrompt({ preset: 'coding-test', mode });
    assert.match(prompt, /cut off/i);
    assert.match(prompt, /scroll down/i);
    assert.match(prompt, /skipped gaps/i);
    assert.match(prompt, /scroll slightly back up/i);
  }
  const errorHintPrompt = buildWatchSystemPrompt({ preset: 'coding-test', mode: 'error-hint' });
  assert.doesNotMatch(errorHintPrompt, /Viewport completeness check/i);

  const geminiQuestions = buildGeminiScreenQuestions(['page_1']);
  assert.match(geminiQuestions.screen_relation.criteria.continuation_of_current, /skipped or cut-off/i);

  const openaiQuestions = buildOpenAiScreenQuestions(['page_1']);
  const relation = openaiQuestions.find((q) => q.name === 'screen_relation');
  const contChoice = relation.choices.find((c) => c.value === 'continuation_of_current');
  assert.match(contChoice.description, /skipped or cut-off/i);
});
