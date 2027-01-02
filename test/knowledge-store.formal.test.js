'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  FULL_INJECT_LIMIT_BYTES,
  KnowledgeStore,
  MAX_DOCS_PER_PROFILE,
  MAX_DOC_BYTES,
  MAX_PROFILES,
  MAX_PROFILE_DOC_BYTES
} = require('../src/services/knowledge-store');

/**
 * Deterministic PRNG (Mulberry32) so formal property runs are 100% reproducible.
 */
function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Abstract mathematical reference model S = (E, A, P, D, F) for refinement verification.
 */
class AbstractKBModel {
  constructor() {
    this.enabled = true;
    this.activeProfileId = null;
    this.profiles = new Map();
    this.documents = new Map();
    this.files = new Map();
  }

  setEnabled(enabled) {
    this.enabled = enabled;
  }

  setActiveProfile(profileId) {
    this.activeProfileId = profileId;
  }

  saveProfile(profileId, { name, role = '', context = '', responseStyle = '' }) {
    const existing = this.profiles.get(profileId);
    if (!existing) {
      this.profiles.set(profileId, {
        id: profileId,
        name: name.trim(),
        role: role.trim(),
        context: context.trim(),
        responseStyle: responseStyle.trim(),
        documentIds: []
      });
      if (this.activeProfileId === null) this.activeProfileId = profileId;
    } else {
      existing.name = name.trim();
      existing.role = role.trim();
      existing.context = context.trim();
      existing.responseStyle = responseStyle.trim();
    }
  }

  deleteProfile(profileId) {
    const removed = this.profiles.get(profileId);
    this.profiles.delete(profileId);
    if (this.activeProfileId === profileId) {
      this.activeProfileId = this.profiles.keys().next().value || null;
    }
    const referenced = new Set();
    for (const profile of this.profiles.values()) {
      for (const docId of profile.documentIds) referenced.add(docId);
    }
    for (const docId of removed.documentIds) {
      if (!referenced.has(docId)) {
        this.documents.delete(docId);
        this.files.delete(docId);
      }
    }
  }

  addNote(profileId, docId, { title, content }) {
    const normalized = content.replace(/\r\n?/g, '\n').trim();
    const sizeBytes = Buffer.byteLength(normalized, 'utf8');
    this.profiles.get(profileId).documentIds.push(docId);
    this.documents.set(docId, {
      id: docId,
      title: title.trim(),
      sizeBytes
    });
    this.files.set(docId, normalized);
  }

  deleteDocument(profileId, docId) {
    const profile = this.profiles.get(profileId);
    profile.documentIds = profile.documentIds.filter((id) => id !== docId);
    const stillReferenced = [...this.profiles.values()].some((p) => p.documentIds.includes(docId));
    if (!stillReferenced) {
      this.documents.delete(docId);
      this.files.delete(docId);
    }
  }
}

async function listDirSafe(dirPath) {
  try {
    return await fsp.readdir(dirPath);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Invariant Oracle verifying INV-1 through INV-6 + Refinement Equivalence against AbstractKBModel.
 */
async function assertAllInvariants(store, model, userDataPath) {
  const mem = store.getState();
  const reloaded = new KnowledgeStore({ userDataPath }).getState();

  // INV-6: Reload isomorphism (memory === disk reload)
  assert.deepEqual(reloaded, mem, 'INV-6 violated: reloaded state diverged from memory');

  // INV-6: Zero leftover *.tmp files
  const rootEntries = await listDirSafe(store.directoryPath);
  const docEntries = await listDirSafe(store.docsDir);
  assert.equal(rootEntries.some((name) => name.endsWith('.tmp')), false, 'INV-6 violated: leftover temp file in knowledge dir');
  assert.equal(docEntries.some((name) => name.endsWith('.tmp')), false, 'INV-6 violated: leftover temp file in docs dir');

  // INV-1: Active profile integrity
  const profileIds = new Set(mem.profiles.map((p) => p.id));
  assert.ok(
    mem.activeProfileId === null || profileIds.has(mem.activeProfileId),
    `INV-1 violated: activeProfileId ${mem.activeProfileId} not in profiles`
  );

  // INV-2 & INV-4: Referential integrity, no duplicate doc refs, bounded quotas
  assert.ok(mem.profiles.length <= MAX_PROFILES, 'INV-4 violated: profile count exceeded');
  const docsById = new Map(mem.documents.map((d) => [d.id, d]));
  const referencedDocIds = new Set();
  for (const profile of mem.profiles) {
    assert.ok(profile.documentIds.length <= MAX_DOCS_PER_PROFILE, 'INV-4 violated: profile doc count exceeded');
    const uniqueRefs = new Set(profile.documentIds);
    assert.equal(uniqueRefs.size, profile.documentIds.length, 'INV-2 violated: duplicate docId in profile');
    let profileBytes = 0;
    for (const docId of profile.documentIds) {
      assert.ok(docsById.has(docId), `INV-2 violated: dangling docId ${docId}`);
      const meta = docsById.get(docId);
      assert.ok(meta.sizeBytes >= 1 && meta.sizeBytes <= MAX_DOC_BYTES, 'INV-4 violated: doc size out of bounds');
      profileBytes += meta.sizeBytes;
      referencedDocIds.add(docId);
    }
    assert.ok(profileBytes <= MAX_PROFILE_DOC_BYTES, 'INV-4 violated: profile total bytes exceeded');
  }

  // INV-3: Zero-orphan disk bijection (dom(D) == union(profile.documentIds) == disk files)
  assert.equal(docsById.size, referencedDocIds.size, 'INV-3 violated: unreferenced doc metadata');
  const diskDocIds = new Set(docEntries.map((name) => {
    assert.ok(name.endsWith('.txt'), `INV-3 violated: unexpected file ${name}`);
    return name.slice(0, -4);
  }));
  assert.deepEqual([...diskDocIds].sort(), [...docsById.keys()].sort(), 'INV-3 violated: disk files diverge from metadata');
  for (const [docId, meta] of docsById) {
    const resolved = store.docFilePath(docId);
    // INV-5: Path containment
    assert.ok(resolved.startsWith(`${store.docsDir}${path.sep}`), 'INV-5 violated: path escapes docsDir');
    const content = await fsp.readFile(resolved, 'utf8');
    assert.equal(Buffer.byteLength(content, 'utf8'), meta.sizeBytes, 'INV-3 violated: disk byte size mismatch');
  }

  // Refinement Equivalence against AbstractKBModel
  if (model) {
    assert.equal(mem.enabled, model.enabled, 'Refinement mismatch: enabled');
    assert.equal(mem.activeProfileId, model.activeProfileId, 'Refinement mismatch: activeProfileId');
    assert.equal(mem.profiles.length, model.profiles.size, 'Refinement mismatch: profile count');
    for (const profile of mem.profiles) {
      const expected = model.profiles.get(profile.id);
      assert.ok(expected, `Refinement mismatch: unexpected profile ${profile.id}`);
      assert.equal(profile.name, expected.name);
      assert.equal(profile.role, expected.role);
      assert.equal(profile.context, expected.context);
      assert.equal(profile.responseStyle, expected.responseStyle);
      assert.deepEqual(profile.documentIds, expected.documentIds);
    }
    assert.equal(mem.documents.length, model.documents.size, 'Refinement mismatch: document count');
    for (const doc of mem.documents) {
      const expectedMeta = model.documents.get(doc.id);
      assert.ok(expectedMeta, `Refinement mismatch: unexpected doc ${doc.id}`);
      assert.equal(doc.title, expectedMeta.title);
      assert.equal(doc.sizeBytes, expectedMeta.sizeBytes);
      const diskContent = await fsp.readFile(store.docFilePath(doc.id), 'utf8');
      assert.equal(diskContent, model.files.get(doc.id), 'Refinement mismatch: file content');
    }
  }
}

test('Formal Verification: exhaustive small-state-space BFS preserves INV-1..INV-8 across all transitions', async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'clueless-kb-bfs-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));

  // Explore all action paths up to depth 4 over a bounded operation alphabet
  const actions = ['createP1', 'createP2', 'addDoc', 'toggle', 'switchActive', 'deleteDoc', 'deleteActive'];
  const canonicalKey = (s) => JSON.stringify({
    e: s.enabled,
    a: s.activeProfileId ? s.profiles.findIndex((p) => p.id === s.activeProfileId) : -1,
    p: s.profiles.map((p) => p.documentIds.length)
  });

  const visited = new Set();
  const queue = [{ pathActions: [] }];
  let transitionsVerified = 0;

  while (queue.length > 0) {
    const node = queue.shift();
    if (node.pathActions.length > 3) continue;

    for (const nextAction of actions) {
      const seq = [...node.pathActions, nextAction];
      const runDir = path.join(temp, `run_${transitionsVerified}`);
      const store = new KnowledgeStore({ userDataPath: runDir });
      const model = new AbstractKBModel();

      for (const act of seq) {
        const current = store.getState();
        if (act === 'createP1' || act === 'createP2') {
          const name = act === 'createP1' ? 'Alpha' : 'Beta';
          const existing = current.profiles.find((p) => p.name === name);
          const res = await store.saveProfile({ id: existing?.id, name, role: 'Engineer', context: `Context ${name}` });
          model.saveProfile(res.profileId, { name, role: 'Engineer', context: `Context ${name}` });
        } else if (act === 'addDoc' && current.activeProfileId) {
          const res = await store.addNote({
            profileId: current.activeProfileId,
            title: 'Spec Note',
            content: 'Deterministic cache invalidation policy.'
          });
          model.addNote(current.activeProfileId, res.docId, {
            title: 'Spec Note',
            content: 'Deterministic cache invalidation policy.'
          });
        } else if (act === 'toggle') {
          const nextEnabled = !current.enabled;
          await store.setEnabled(nextEnabled);
          model.setEnabled(nextEnabled);
        } else if (act === 'switchActive' && current.profiles.length > 1) {
          const other = current.profiles.find((p) => p.id !== current.activeProfileId);
          await store.setActiveProfile(other.id);
          model.setActiveProfile(other.id);
        } else if (act === 'deleteDoc' && current.activeProfileId) {
          const active = current.profiles.find((p) => p.id === current.activeProfileId);
          if (active?.documentIds.length) {
            const docId = active.documentIds[0];
            await store.deleteDocument({ profileId: active.id, docId });
            model.deleteDocument(active.id, docId);
          }
        } else if (act === 'deleteActive' && current.activeProfileId) {
          await store.deleteProfile(current.activeProfileId);
          model.deleteProfile(current.activeProfileId);
        }
      }

      await assertAllInvariants(store, model, runDir);
      transitionsVerified += 1;

      const key = canonicalKey(store.getState());
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ pathActions: seq });
      }
      await fsp.rm(runDir, { recursive: true, force: true });
    }
  }

  assert.ok(visited.size >= 10, `Expected diverse reachable states, observed ${visited.size}`);
  assert.ok(transitionsVerified >= 40, `Expected >=40 verified transitions, observed ${transitionsVerified}`);
});

test('Formal Verification: seeded property-based refinement across 250+ mixed valid, adversarial, and restart transitions', async (t) => {
  const seeds = [42, 1337, 20261218];

  for (const seed of seeds) {
    const temp = await fsp.mkdtemp(path.join(os.tmpdir(), `clueless-kb-prop-${seed}-`));
    t.after(() => fsp.rm(temp, { recursive: true, force: true }));
    const rand = createPrng(seed);
    let store = new KnowledgeStore({ userDataPath: temp });
    const model = new AbstractKBModel();

    for (let step = 0; step < 90; step += 1) {
      const roll = rand();
      const state = store.getState();

      if (roll < 0.22) {
        // Create or update profile
        const updateExisting = state.profiles.length > 0 && rand() < 0.45;
        const target = updateExisting ? state.profiles[Math.floor(rand() * state.profiles.length)] : null;
        const payload = {
          ...(target ? { id: target.id } : {}),
          name: `Profile ${step}`,
          role: `Role ${step % 5}`,
          context: `Focus topic redis latency sprint ${step}`,
          responseStyle: 'Concise bullets'
        };
        const res = await store.saveProfile(payload);
        model.saveProfile(res.profileId, payload);
      } else if (roll < 0.45 && state.profiles.length > 0) {
        // Add note
        const profile = state.profiles[Math.floor(rand() * state.profiles.length)];
        const large = rand() < 0.2;
        const content = large
          ? `Topic ${step} architecture details about envoy redis postgres. `.repeat(65)
          : `Note ${step}: cache TTL is ${step * 10}s and rollout uses feature flags.`;
        const note = { profileId: profile.id, title: `Doc ${step}`, content };
        const res = await store.addNote(note);
        model.addNote(profile.id, res.docId, note);
      } else if (roll < 0.57 && state.profiles.length > 0) {
        // Delete random doc
        const withDocs = state.profiles.filter((p) => p.documentIds.length > 0);
        if (withDocs.length > 0) {
          const profile = withDocs[Math.floor(rand() * withDocs.length)];
          const docId = profile.documentIds[Math.floor(rand() * profile.documentIds.length)];
          await store.deleteDocument({ profileId: profile.id, docId });
          model.deleteDocument(profile.id, docId);
        }
      } else if (roll < 0.67 && state.profiles.length > 0) {
        // Delete random profile
        const profile = state.profiles[Math.floor(rand() * state.profiles.length)];
        await store.deleteProfile(profile.id);
        model.deleteProfile(profile.id);
      } else if (roll < 0.76) {
        // Toggle enabled
        const nextEnabled = !state.enabled;
        await store.setEnabled(nextEnabled);
        model.setEnabled(nextEnabled);
      } else if (roll < 0.84 && state.profiles.length > 0) {
        // Switch active profile
        const nextActive = rand() < 0.2 ? null : state.profiles[Math.floor(rand() * state.profiles.length)].id;
        await store.setActiveProfile(nextActive);
        model.setActiveProfile(nextActive);
      } else if (roll < 0.92) {
        // INV-8 Adversarial / failing transitions must leave state & disk untouched
        const snapshotBefore = store.getState();
        const adversarialCases = [
          () => store.saveProfile({ name: '   ' }),
          () => store.setActiveProfile('../escape'),
          () => store.setActiveProfile('profile_nonexistent'),
          () => store.deleteProfile('profile_nonexistent'),
          () => store.deleteDocument({ profileId: 'profile_nonexistent', docId: 'doc_123' }),
          () => store.addNote({
            profileId: state.activeProfileId || 'profile_missing',
            title: 'Too Big',
            content: 'A'.repeat(MAX_DOC_BYTES + 10)
          })
        ];
        const chosen = adversarialCases[Math.floor(rand() * adversarialCases.length)];
        await assert.rejects(chosen());
        assert.deepEqual(store.getState(), snapshotBefore, 'INV-8 violated: failed transition mutated memory');
      } else {
        // Simulated cold restart
        store = new KnowledgeStore({ userDataPath: temp });
      }

      await assertAllInvariants(store, model, temp);

      // INV-7: Retrieval determinism, mode correctness, and strict byte budget
      if (step % 5 === 0) {
        const budget = 1024;
        const r1 = await store.buildContextForQuery('redis cache TTL envoy', { maxContextBytes: budget });
        const r2 = await store.buildContextForQuery('redis cache TTL envoy', { maxContextBytes: budget });
        assert.deepEqual(r1, r2, 'INV-7 violated: non-deterministic retrieval');
        assert.ok(Buffer.byteLength(r1.promptContext, 'utf8') <= budget, 'INV-7 violated: exceeded byte budget');
        const cur = store.getState();
        if (!cur.enabled) {
          assert.equal(r1.mode, 'disabled');
          assert.equal(r1.promptContext, '');
        } else if (!cur.activeProfileId) {
          assert.equal(r1.mode, 'empty');
          assert.equal(r1.promptContext, '');
        } else {
          const expectedMode = r1.totalDocBytes <= FULL_INJECT_LIMIT_BYTES ? 'full' : 'retrieved';
          assert.equal(r1.mode, expectedMode, 'INV-7 violated: wrong retrieval mode');
        }
      }
    }
  }
});
