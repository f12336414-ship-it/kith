# Canonical Memory Specification v1.0

- **Status:** Normative (v1.0.0)
- **Format Version:** `1.0.0` (SemVer; major version `1`)
- **Primary Goal:** 30-year data sovereignty, lossless portability, and engine independence (the **2056 Survival Criterion**).

This specification defines the vendor-neutral canonical data model, bitemporal semantics, privacy and oblivion invariants, Portable Canonical Bundle format, and Engine Port contract for personal memory systems. It is intentionally independent of Kith, Node.js, SQLite, Hindsight, vector databases, and any specific LLM or embedding model.

---

## 1. Three Data Tiers & the 2056 Survival Criterion

Every memory system conforming to this specification strictly separates data into three tiers:

| Tier | Name | Mutability | Authoritative? | Examples |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | **Raw Evidence** | Append-only (except cryptographic oblivion/forget) | **Yes** | `Event`, `Artifact` blobs, `Tombstone`, `Change` |
| **Tier 2** | **Authoritative Claims** | Bitemporal append-only revisions (never overwrite in place) | **Yes** | `Claim` (exported as `memories.jsonl`), `Identity`, `Relation` |
| **Tier 3** | **Rebuildable Projections** | Ephemeral / derived; safe to drop and reconstruct | **No** | `snapshot.db`, FTS indexes, embeddings, vector stores, LLM digests, Hindsight banks, Kith `constraints` |

### 1.1 The 2056 Survival Acceptance Criterion

A conformant Portable Canonical Bundle v1.0.0 MUST pass the following acceptance test with zero runtime dependencies on its originating application:

> On a clean machine 30 years in the future (2056) with **no Kith, no Node.js, no SQLite, no Hindsight, no network access, and no LLM API**, an independent reader written using only a general-purpose standard library (demonstrated by `services/memory/reference-reader/reference_reader.py` in pure Python 3 stdlib) MUST be able to:
> 1. Reject incompatible format major versions and unknown `critical_extensions` (fail-closed).
> 2. Verify SHA-256 checksums, byte lengths, blob completeness, and absence of stray/unlisted blobs.
> 3. Verify that no deleted `Event` or forgotten `Claim` leaks `body`, `value`, `metadata`, `extensions`, or `critical_extensions`.
> 4. Reconstruct chronological timelines with `Identity` merge redirect resolution.
> 5. Answer all three Martin Fowler bitemporal queries identically for both claims and events.
> 6. Trace provenance across `Relation` edges, `source_event_ids`, `artifact_ids`, and `Identity` merge chains.

---

## 2. Seven Canonical Primitives

Canonical v1.0 defines exactly **seven** core primitives. All timestamps MUST be UTC ISO-8601 strings ending in `Z` (e.g., `2026-02-01T09:00:00Z` or with fractional seconds `2026-02-01T09:00:00.123Z`).

| Primitive | File in Bundle | Primary Key | Tier | Summary |
| :--- | :--- | :--- | :--- | :--- |
| `Identity` | `identities.jsonl` | `identity_id` | Tier 2 | Unified entity for people, orgs, projects, works, accounts, devices, sources. |
| `Event` | `events.jsonl` | `event_id` | Tier 1 | Immutable occurrence recorded from a source, deduplicated by `(owner_id, source_id, source_event_id)`. |
| `Artifact` | `artifacts.jsonl` + `blobs/` | `artifact_id` | Tier 1 | Content-addressed binary/text attachment metadata paired with an immutable blob. |
| `Claim` | `memories.jsonl` | `(memory_id, revision)` | Tier 2 | Bitemporal assertion derived from evidence or explicit user input. |
| `Relation` | `relations.jsonl` | `(owner_id, from_kind, from_id, type, to_kind, to_id)` | Tier 2 | Directed typed edge connecting primitives. |
| `Tombstone` | `tombstones.jsonl` | `(owner_id, key_hash)` | Tier 1 | Permanent non-resurrection marker for forgotten entities/keys. |
| `Change` | `changes.jsonl` | `(owner_id, dataset_id, epoch, seq)` | Tier 1 | Ordered CDC log entry driving multi-consumer incremental sync. |

### 2.1 Stable IDs & Digest Normalization

- **Stable IDs:** Opaque, ASCII-safe identifiers (`^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$`), never derived solely from mutable display names. Recommended prefixes: `idn_`, `evt_`, `art_`, `mem_`, `chg_`.
- **SHA-256 Digests:**
  - Logical APIs and canonical spec fields accept either bare 64-character lowercase hex (`[0-9a-f]{64}`) or prefixed form (`sha256:[0-9a-f]{64}`).
  - Bundle filesystem paths under `blobs/` MUST strip the `sha256:` prefix and store lowercase hex at `blobs/<first-2-hex>/<64-hex>` for cross-platform filesystem safety (no `:` in filenames).
  - `manifest.files[].sha256` and `tombstones.key_hash` MUST use 64-character lowercase hex.
  - Content hashes (`events.content_hash`) SHOULD use `sha256:<64-hex>` or bare `<64-hex>`; readers normalize by stripping an optional `sha256:` prefix and lowercasing before comparison.
- **Tombstone Key Hash Preimages** (matching Kith `services/memory` v1):
  - Event: `sha256(f"{owner_id}|{source_id}|{source_event_id}")`
  - Claim (whole entity): `sha256(f"{owner_id}|memory|{memory_id}")`
  - Claim (single revision): `sha256(f"{owner_id}|memory|{memory_id}|r{revision}")`
  - Artifact: `sha256(f"{owner_id}|artifact|{bare_digest_hex}")`

### 2.2 Unified `Identity` Primitive

Instead of maintaining disconnected `owners`, `sources`, and `works` tables with ad-hoc alias rewrites, Canonical v1.0 models all addressable actors and scopes through one `Identity` primitive:

- `kind`: `"person" | "org" | "project" | "work" | "account" | "device" | "source"`
- `status`: `"active" | "merged" | "retired"`
- `merged_into_id`: `string | null` — **immutable redirect**. When `status == "merged"`, `merged_into_id` MUST reference another `Identity` in the same `owner_id`.
- `aliases`: `string[]` — optional alternative lookup names.

**Invariants:**
1. **Never Rewrite Historical Events:** Merging identity `A` into `B` sets `A.status = "merged"` and `A.merged_into_id = "B"` (and SHOULD record a `Relation` edge `A --merged_into--> B`). Historical `events.jsonl` and `memories.jsonl` rows referencing `A` remain byte-for-byte immutable.
2. **Redirect Resolution:** Readers resolve any identity ID by following `merged_into_id` until reaching an identity with `merged_into_id == null` (or `status != "merged"`). Readers MUST detect cycles and reject cyclic merge chains.
3. **Splits:** Splitting an identity creates a new `Identity` `C` with a `Relation` edge `C --split_from--> B`. Historical events stay attributed to their original identity unless an explicit new claim/relation supersedes interpretation.

*Legacy compatibility note:* Kith `services/memory` v0 archives emit `identities.jsonl` rows shaped as `{"table": "owners"|"sources"|"works", "data": {...}}`. Exporters targeting Canonical v1.0 map `owners` -> `kind: "person"`, `sources` -> `kind: "source"`, and `works` -> `kind: "work"`.

---

## 3. Bitemporal Semantics

Canonical v1.0 tracks **two orthogonal timelines** (Martin Fowler's bitemporal model):

1. **Valid Time (world time):** When a fact was true in reality (`valid_from`, `valid_to` for claims; `occurred_at` for events).
2. **Transaction Time (knowledge time):** When the system learned and believed that record (`recorded_at`, `recorded_to` for claims; `recorded_at` for events).

Intervals are **half-open**: `[start, end)`. A `null` end means unbounded (`+∞`).

### 3.1 Exact Query Predicates

Given query parameters `as_of` (valid time) and `known_at` (transaction time):

- **Claims (`memories.jsonl`):** A claim revision `(memory_id, revision)` is visible if and only if:
  - `valid_from <= as_of` AND (`valid_to IS NULL` OR `as_of < valid_to`)
  - `recorded_at <= known_at` AND (`recorded_to IS NULL` OR `known_at < recorded_to`)
  - It is not withdrawn/forgotten as of `known_at` (i.e., `status != "withdrawn"` and not suppressed by a tombstone).
  - *Note:* Do NOT conflate `valid_to` with `recorded_to`. A retroactive correction closes `recorded_to` on the superseded revision and leaves `valid_from` / `valid_to` intact on the original revision so historical knowledge remains intact.

- **Events (`events.jsonl`):** An event is visible if and only if:
  - `deleted_at IS NULL` (or if deleted after `known_at`, still redacted: **Oblivion Overrides Time Travel** — deleted payloads are permanently erased).
  - `occurred_at <= as_of`
  - `recorded_at <= known_at`

### 3.2 The Three Martin Fowler Queries (Canonical Acceptance Scenario)

Suppose at `T0 = 2026-02-01T09:00:00Z`, Alice states her favorite color is **blue** (`evt_color_blue`, recorded at `T1 = 2026-02-01T09:05:00Z`), producing `mem_fav_color@r1` (`value: "blue"`, `valid_from: T0`, `valid_to: null`, `recorded_at: T1`, `recorded_to: T2`, `status: "superseded"`).

At `T2 = 2026-03-01T14:00:00Z`, Alice corrects this retroactively (`evt_color_green`, `occurred_at: T2`, `recorded_at: T2`): *"my favorite color has been green all along since February 1"*. This produces `mem_fav_color@r2` (`value: "green"`, `valid_from: T0`, `valid_to: null`, `recorded_at: T2`, `recorded_to: null`, `status: "active"`).

| # | Query Name | `as_of` | `known_at` | Authoritative Claim | Events Visible |
| :- | :--- | :--- | :--- | :--- | :--- |
| 1 | **Before correction** | `2026-02-15T00:00:00Z` | `2026-02-15T00:00:00Z` | `mem_fav_color@r1` (`blue`) | `evt_color_blue` only |
| 2 | **After correction, knowing before** | `2026-03-10T00:00:00Z` | `2026-02-15T00:00:00Z` | `mem_fav_color@r1` (`blue`) | `evt_color_blue` only (`evt_color_green` **excluded**) |
| 3 | **Current knowledge of past** | `2026-02-15T00:00:00Z` | `2026-03-10T00:00:00Z` | `mem_fav_color@r2` (`green`) | `evt_color_blue` (raw evidence; `evt_color_green` occurred after `as_of` and is linked via `source_event_ids`) |

*Implementation note:* The current Kith `services/memory` SQLite `memories` table does not yet store `recorded_to`. Canonical v1.0 mandates `recorded_to` on every claim revision so conformant readers never lose retroactive history.

---

## 4. Sensitivity Classes & Privacy Defaults

Every `Identity`, `Event`, `Artifact`, and `Claim` carries a `sensitivity` field with one of four ordered levels (lowest to highest privilege required):

1. `public` — Safe for external sharing and unrestricted indexing.
2. `work` — Scoped to a specific work/project identity; visible to authorized workers for that scope and supervisors.
3. `private` — Personal/owner-private data; NEVER exposed to work-scoped or restricted readers.
4. `sensitive` — Credentials, health, legal, financial, or intimate records; requires explicit elevated grant and MUST NOT be sent to third-party sidecars/LLMs without explicit policy opt-in.

### 4.1 Conservative Defaults

When an ingestion source omits `sensitivity`:
- Records originating in `main` / global personal scope default to **`private`**.
- Records scoped to a specific `work_id` (non-`main`) default to **`work`**.
- Unknown or ambiguous scope MUST fail closed to **`private`**.
- A derived `Claim` inherits at least the maximum `sensitivity` of its `source_event_ids` and `artifact_ids` unless explicitly downgraded by the owner.

---

## 5. History Lineage: `dataset_id` & Monotonic `epoch`

Every bundle `manifest.json` and every `Change` log entry carries:
- `dataset_id`: stable identifier of the canonical dataset lineage (e.g., `ds_alice_canonical`).
- `epoch`: strictly positive integer (`>= 1`) identifying the monotonic history generation.

**Rules:**
1. Normal appends increment `seq` monotonically within `(owner_id, dataset_id, epoch)`.
2. Any **restore from backup**, **rollback**, **rewriting compaction**, or **dataset fork** MUST increment `epoch` by at least `+1` (and for forks, assign a new `dataset_id` or increment `epoch` as declared in lineage metadata).
3. Consumer sync cursors MUST bind `(dataset_id, epoch, seq)`. If a consumer presents a cursor whose `dataset_id` or `epoch` does not match the current store, the store MUST reject incremental catch-up with a cursor-invalidated error (`EPOCH_MISMATCH`), forcing the consumer to reconcile from a snapshot/full catch-up and preventing silent gaps or resurrections.

---

## 6. Extensions & Oblivion Overrides Extensions

Canonical primitives reserve two isolated extension containers (serialized as `extensions_json` and `critical_extensions_json` in JSONL rows, or `null` when absent):

- **`extensions` (optional):** Namespaced JSON object (e.g., `{"voice.v1": {...}}`). Readers that do not recognize a namespace in `extensions` MUST ignore it during interpretation and MUST **preserve it losslessly** on round-trip export/import.
- **`critical_extensions` (mandatory):** Namespaced JSON object declaring semantics that a reader **cannot safely ignore** (e.g., novel encryption envelopes, access-control predicates, or new temporal models). A reader encountering any namespace key in `critical_extensions` that is NOT in its supported set MUST **fail closed** (non-zero exit / reject import).

### 6.1 Oblivion Overrides Extensions (Hard Security Invariant)

1. **Unconditional Wipe:** Executing a `forget` operation on an `Event`, `Claim`, or `Artifact` MUST unconditionally nullify:
   - `body` (on `Event`) or replace `value` with `"[deleted]"` (on `Claim`)
   - `metadata_json` -> `null`
   - `extensions_json` -> `null`
   - `critical_extensions_json` -> `null`
   - On `Artifact`, remove the blob file from `blobs/` and set `deleted_at` + `status: "deleted"`.
2. **No Hidden Artifact References:** All references to `Artifact` blobs MUST reside in top-level standard fields (`artifact_ids_json`) or `Relation` rows (`to_kind: "artifact"`). Storing sole artifact references inside `extensions` or `critical_extensions` is forbidden, ensuring garbage collection and oblivion cascades are 100% deterministic without understanding any extension.
3. **Permanent Non-Resurrection:** Every forget appends a `Tombstone` record. Restoring an older archive MUST merge current tombstones and suppress any matching event, claim, or artifact.

---

## 7. Portable Canonical Bundle v1.0.0

A Portable Canonical Bundle is a self-contained directory:

```text
<bundle_dir>/
├── manifest.json            # Integrity index, formatVersion, dataset_id, epoch, counts, files[]
├── schema/
│   └── schema-v1.json       # Snapshot schema metadata (schemaVersion, canonicalSource, timeZone, snapshotSeq)
├── identities.jsonl         # Canonical Identity records
├── events.jsonl             # Raw Evidence Event records (ordered by seq ASC)
├── memories.jsonl           # Bitemporal Claim records (ordered by memory_id, revision)
├── relations.jsonl          # Directed Relation edges
├── artifacts.jsonl          # Artifact metadata records
├── changes.jsonl            # Monotonic CDC Change log
├── tombstones.jsonl         # Non-resurrection Tombstone records
├── gaps.jsonl               # Unresolved pending relations / import gaps
├── constraints.jsonl        # OPTIONAL Harness projection (see §7.2)
├── blobs/
│   └── <2-hex>/<64-hex>     # Content-addressed blobs for non-deleted artifacts ONLY
└── snapshot.db              # OPTIONAL rebuildable SQLite mirror (never authoritative)
```

### 7.1 SemVer Major-Version Hard Reject

`manifest.formatVersion` MUST be a valid SemVer string (`MAJOR.MINOR.PATCH`).
- A v1 reader accepts `1.x.y` (ignoring unknown `extensions` namespaces, rejecting unknown `critical_extensions` namespaces).
- A v1 reader **MUST hard-reject** any `formatVersion` where `MAJOR != 1` (e.g., `0.9.0`, `2.0.0`, `99.0.0`) before reading or mutating any data.

### 7.2 Classification of Kith `constraints`

Kith's `constraints.jsonl` / `constraints` SQLite table is explicitly classified as a **Harness projection / runtime policy extension**, **NOT** one of the 7 core 30-year canonical primitives.
- A canonical reader MUST validate checksums of `constraints.jsonl` if listed in `manifest.files`, and MAY safely ignore its semantics for archival verification and querying.
- Long-lived user instructions and rules that matter in 2056 MUST be recorded as Tier 1 `Event` rows and/or Tier 2 `Claim` rows; `constraints` is purely a fast runtime enforcement projection compiled from those events.

---

## 8. Engine Port Contract

Any sidecar search, extraction, embedding, or synthesis engine (e.g., Hindsight, SQLite FTS5, a local vector store, or a future 2040 engine) plugs into the canonical core via a strict **Engine Port** boundary.

### 8.1 Capability Declarations

Each engine adapter MUST declare a static capability manifest:
- `engineId` & `engineVersion`
- `supportsSemanticRecall: boolean`
- `supportsReflect: boolean`
- `supportsHardDelete: boolean`
- `supportsVerifyRemoval: boolean` (required for autonomous forget certification; engines returning `false` must be quarantined or rebuilt on forget)
- `maxSensitivityAllowed: "public" | "work" | "private" | "sensitive"`
- `supportsBitemporalFilter: boolean`

### 8.2 Dual Privacy & Verification Gates

1. **Pre-Egress Privacy Gate (before sending to engine):** Strip or exclude any record whose `sensitivity` exceeds the engine's `maxSensitivityAllowed`, any tombstoned/deleted record, and any record disallowed by the active caller's scope (`AuthContext`).
2. **Post-Recall Kernel Gate (after receiving candidates from engine):** Sidecar outputs are strictly untrusted **candidates**. Before returning any item to a caller, the canonical kernel MUST re-fetch the authoritative record by ID, verify it is not deleted/tombstoned, verify bitemporal visibility (`as_of`, `known_at`), and enforce ACL + `sensitivity` filtering.

### 8.3 Multi-Consumer CDC Streaming Catch-Up

Each engine or downstream consumer tracks an independent cursor `(consumer_id, dataset_id, epoch, last_seq)`:
- Consumers advance `last_seq` **strictly monotonically** — never skipping over a lower-seq pending, failed, or dead-lettered change.
- If the store's `(dataset_id, epoch)` diverges from the consumer's cursor, the consumer halts incremental streaming, clears/rebuilds its derived projection from the current canonical snapshot, and resets its cursor to the snapshot's `(dataset_id, epoch, snapshot_seq)`.
- On `remove` / `forget`, if `verifyRemoval` detects any residual derived observation, the engine MUST be marked `quarantined` until a full rebuild completes.

### 8.4 Shadow Compare, Cutover & Rollback

Migrating from Engine A to Engine B follows four deterministic steps:
1. **Shadow Catch-Up:** Engine B replays canonical `Change` log from `seq = 0` at the current `(dataset_id, epoch)` in read-only shadow mode while Engine A serves traffic.
2. **Shadow Compare:** Dual-run representative queries (including the 3 bitemporal queries, sensitivity filters, and tombstoned probes) and measure recall agreement, latency, and zero-leak compliance.
3. **Cutover:** Atomically switch read routing to Engine B once `B.last_seq` is within configured lag threshold and `verifyRemoval` / privacy checks pass.
4. **Rollback:** Keep Engine A warm or rebuildable from Tier 1/Tier 2 canonical data. Because no engine holds authoritative state, rolling back simply switches read routing back to Engine A (or triggers a fresh rebuild from canonical JSONL).
