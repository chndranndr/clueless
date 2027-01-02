# Formal State-Machine Specification: `KnowledgeStore`

This specification defines the mathematical state space, transitions, and safety/liveness invariants of [knowledge-store.js](../../src/services/knowledge-store.js). Every invariant below is continuously checked by the executable model checker in [knowledge-store.formal.test.js](../../test/knowledge-store.formal.test.js).

---

## 1. State Space

A `KnowledgeStore` instance rooted at directory $R = \text{resolve}(\text{userDataPath}, \text{"knowledge"})$ models the state tuple:

$$
S = (E, A, P, D, F)
$$

where:
- $E \in \mathbb{B}$ (`enabled`)
- $A \in \text{ProfileId} \cup \{\bot\}$ (`activeProfileId`)
- $P : \text{ProfileId} \rightharpoonup \text{Profile}$, where each profile $p = (\text{id}, \text{name}, \text{role}, \text{context}, \text{responseStyle}, \text{documentIds})$
- $D : \text{DocId} \rightharpoonup \text{DocMeta}$, where each metadata record $m = (\text{id}, \text{title}, \text{mimeType}, \text{sizeBytes})$
- $F : \text{DocId} \rightharpoonup \text{UTF8Bytes}$, representing the regular files `<docId>.txt` on disk under $R/\text{docs}$

### Identifier Domains
- $\text{ProfileId} = \{ s \mid s \text{ matches } \texttt{\^{}profile\_[a-z0-9\_-]\{1,48\}\$} \}$
- $\text{DocId} = \{ s \mid s \text{ matches } \texttt{\^{}doc\_[a-z0-9\_-]\{1,48\}\$} \}$

### Quota Constants
- $N_{\text{profiles}} = 20$
- $N_{\text{docs}} = 20$ per profile
- $B_{\text{doc}} = 262{,}144$ bytes ($256\text{ KiB}$)
- $B_{\text{profile}} = 2{,}097{,}152$ bytes ($2\text{ MiB}$)
- $B_{\text{full}} = 10{,}240$ bytes ($10\text{ KiB}$)

---

## 2. Formal Invariants

Every reachable state $S = (E, A, P, D, F)$ after initialization or any transition $S \xrightarrow{\text{op}} S'$ MUST satisfy all 8 invariants:

1. **INV-1 (Active Profile Integrity):**
   $$A = \bot \;\lor\; A \in \text{dom}(P)$$

2. **INV-2 (Profile-to-Document Referential Integrity):**
   $$\forall p \in \text{ran}(P),\; \forall d \in p.\text{documentIds}:\; d \in \text{dom}(D)$$
   and each $p.\text{documentIds}$ contains no duplicate document IDs.

3. **INV-3 (Zero-Orphan Disk Bijection):**
   $$\text{dom}(D) = \bigcup_{p \in \text{ran}(P)} p.\text{documentIds} = \text{dom}(F)$$
   and $\forall d \in \text{dom}(D): D(d).\text{sizeBytes} = \text{byteLength}(F(d))$.

4. **INV-4 (Bounded Storage & Quotas):**
   $$|\text{dom}(P)| \le N_{\text{profiles}}$$
   $$\forall p \in \text{ran}(P):\; |p.\text{documentIds}| \le N_{\text{docs}} \;\land\; \sum_{d \in p.\text{documentIds}} D(d).\text{sizeBytes} \le B_{\text{profile}}$$
   $$\forall d \in \text{dom}(D):\; 1 \le D(d).\text{sizeBytes} \le B_{\text{doc}}$$

5. **INV-5 (Strict Path Containment):**
   For every `docId` accepted by `docFilePath(docId)`, the resolved filesystem path $r$ satisfies:
   $$r \text{ startsWith } \text{resolve}(R, \text{"docs"}) + \text{path.sep}$$
   No relative segments or path separators can escape $R$.

6. **INV-6 (Atomic Persistence & Reload Isomorphism):**
   After every transition (whether accepted or rejected):
   - Zero temporary files (`*.tmp`) exist in $R$ or $R/\text{docs}$.
   - Reloading `new KnowledgeStore({ userDataPath })` from disk yields a state $S_{\text{reloaded}}$ isomorphic to the in-memory state $S_{\text{memory}}$.

7. **INV-7 (Retrieval Determinism, Purity & Budget Compliance):**
   For any query $q$ and budget $M \ge 256$:
   - Calling `buildContextForQuery(q, { maxContextBytes: M })` twice on the same state produces byte-identical output and does not mutate $S$.
   - $\text{byteLength}(\text{promptContext}) \le M$.
   - If $E = \text{false}$, then $\text{mode} = \text{"disabled"} \land \text{promptContext} = \text{""}$.
   - If $E = \text{true} \land A = \bot$, then $\text{mode} = \text{"empty"} \land \text{promptContext} = \text{""}$.
   - If $E = \text{true} \land A \in \text{dom}(P)$, then $\text{mode} = \text{"full"}$ iff total attached doc bytes $\le B_{\text{full}}$, else $\text{"retrieved"}$.

8. **INV-8 (Failure Atomicity / Rejection Isolation):**
   If any transition `op` rejects with an error (invalid ID, path traversal, quota exceeded, unknown profile/doc, oversized file, invalid type), then both memory and disk remain bit-for-bit unchanged:
   $$S' = S \;\land\; F' = F$$

---

## 3. Transition Summary

| Operation | Preconditions | Postconditions |
|---|---|---|
| `setEnabled(b)` | $b \in \mathbb{B}$ | $E' = b$; other components unchanged |
| `setActiveProfile(id)` | $id = \bot \lor id \in \text{dom}(P)$ | $A' = id$; other components unchanged |
| `saveProfile(input)` | Valid `name` ($\le 80$); if new, $|\text{dom}(P)| < N_{\text{profiles}}$ | Upserts $P(id)$; if $A = \bot$, sets $A' = id$ |
| `deleteProfile(id)` | $id \in \text{dom}(P)$ | Removes $id$ from $P$; if $A = id$, sets $A'$ to first remaining profile or $\bot$; garbage-collects unreferenced docs from $D$ and $F$ |
| `addNote(pId, title, content)` | $pId \in \text{dom}(P)$, non-empty content, quotas satisfied | Writes $F'(d)$, links $d$ to $P'(pId)$, adds $D'(d)$ |
| `deleteDocument(pId, dId)` | $pId \in \text{dom}(P)$, $dId \in P(pId).\text{documentIds}$ | Unlinks $dId$; if unreferenced by all profiles, removes from $D'$ and deletes $F'(dId)$ |

---

## 4. Verification Methods

Executed automatically via `npm test` in `test/knowledge-store.formal.test.js`:
1. **Exhaustive Small-State-Space BFS:** Explores all reachable transitions over bounded profile/doc configurations and asserts `INV-1`–`INV-8` on every edge.
2. **Seeded Property-Based Refinement Checking:** Runs 250+ deterministic pseudo-random transitions across multiple seeds (mixing valid mutations, boundary quotas, adversarial inputs, and mid-run cold restarts) and verifies exact state refinement between `KnowledgeStore` and `AbstractKBModel` plus `INV-1`–`INV-8` after every step.
