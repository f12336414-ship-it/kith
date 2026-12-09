# Kith Architecture Blueprint

## 1. Layered Overview

```text
[src/watchdog/] Standalone Supervisor (<=80 lines, node:* only, immutable to Kith; 10s rollback)
       | spawns & health-checks
       v
+-------------------------------------------------------------------------------+
| 1. Channels: src/adapters/channels/ (ChannelPort, bound to 127.0.0.1 only)    |
|    Phase 1: Local Web UI + SSE | Phase 3: Windows Toast / Feishu / Telegram   |
+-------------------------------------------------------------------------------+
| 2. Runtime & Concurrency: src/runtime/ (Ports + Typed EventBus only)          |
|    chat-lane.ts | task-lane.ts (fast/workspace/heavy) | resource-lock.ts      |
|    recovery.ts (startup reconcile, taskkill /T /F)    | proactive.ts          |
+-------------------------------------------------------------------------------+
| 3. Kernel & Domain: src/kernel/ & src/domain/ (zero 3rd-party SDKs)           |
|    kernel/ (<=800 lines): 4-slot context-budget, bidirectional DLP, breakers  |
|    domain/: memory (atomic MD + workspace Git + FTS5 + upsert lessons),       |
|             billing (token/ACP ledger + GC), evolution (L1/L2/L3 pipeline)    |
+-------------------------------------------------------------------------------+
| 4. Adapters: src/adapters/ (all external SDKs & OS specifics isolated here)   |
│    engines/acp/ (@agentclientprotocol/sdk -> gemini --acp) | engines/llm/     │
│    capabilities/ (internal-tools, kith-mcp-server, mcp-manager, skill-loader) │
│    sandbox/ (SandboxPort -> WslDockerSandbox via WSL2 Docker; OpenSandbox fut)│
│    secrets/ (least-privilege per-MCP injection) | storage/ (sole node:sqlite) │
+-------------------------------------------------------------------------------+
| 5. Contracts: src/contracts/ (pure TS types, Ports, EventBus schemas)         |
+-------------------------------------------------------------------------------+
       | physically separated (src/ rollback never touches workspace/ data)
       v
[workspace/] (dedicated Git repo for memory/ & lessons/ audit/rollback)
  memory/*.md | lessons/*.md | skills/*.md | tools/ | config/ | artifacts/ | archive/ | kith.db
```

## 2. Directory Layout

```text
kith/
├── AGENTS.md                   # Engineering, anti-bloat, and self-evolution rules
├── package.json                # Minimal ESM package (zod, @agentclientprotocol/sdk, @modelcontextprotocol/sdk)
├── tsconfig.json               # Strict NodeNext TypeScript configuration
├── docs/ARCHITECTURE.md        # This architectural reference
├── scripts/
│   └── check-architecture.mjs  # Executable dependency-direction, sqlite & line-budget guardrail
├── tests/
│   ├── architecture-guard.test.mjs
│   └── phase1-core.test.mjs
├── web/                        # Lightweight 127.0.0.1 Web UI (zero build step)
├── src/
│   ├── contracts/              # Pure TS types, Port interfaces, Typed EventBus events
│   ├── kernel/                 # <=800 lines total: EventBus, 4-slot budget, DLP, circuit breakers
│   ├── domain/
│   │   ├── memory/             # Atomic Markdown + workspace Git + FTS5 + upsert lessons + forget()
│   │   ├── billing/            # Dual-mode usage ledger (API tokens & ACP steps/duration) + GC
│   │   └── evolution/          # L1 skills / L2 sandboxed tools / L3 worktree upgrade pipeline
│   ├── runtime/                # chat-lane, task-lane, resource-lock, recovery, proactive
│   ├── adapters/
│   │   ├── engines/
│   │   │   ├── acp/            # Phase 1 engine (@agentclientprotocol/sdk -> gemini --acp)
│   │   │   └── llm/            # Reserved for Model Provider (Vercel AI SDK)
│   │   ├── capabilities/       # internal-tools (5 fixed tools), kith-mcp-server, mcp-manager, skill-loader
│   │   ├── sandbox/            # SandboxPort -> WslDockerSandbox (Phase 2)
│   │   ├── secrets/            # Least-privilege credential isolation
│   │   ├── channels/           # ChannelPort -> 127.0.0.1 Web UI (Phase 1), IM adapters (Phase 3)
│   │   └── storage/            # Sole node:sqlite WAL + FTS5 + archival/vacuum owner
│   ├── watchdog/               # <=80 lines total: process launcher & 10s rollback guard
│   └── main.ts                 # Sole composition root (wires adapters -> domain/runtime)
└── workspace/
    ├── config/                 # mcp.json (external MCPs) | radar.json (signal sources)
    ├── memory/                 # core.md (<=1.5kt), projects/*.md, inbox.md (drafts)
    ├── lessons/                # Scoped pitfalls (upsert + hit_count + provenance)
    ├── skills/                 # Hot-loaded SKILL.md workflows (L1 evolution)
    ├── tools/                  # Isolated deterministic tools/pipelines (L2 evolution, e.g. video)
    ├── artifacts/              # >4KB outputs, diffs, screenshots, traces (YYYY-MM/task_id)
    ├── archive/                # Monthly cold SQLite archives (YYYY-MM.db)
    └── kith.db                 # Hot SQLite WAL database (<=90 days detailed logs)
```

## 3. Core Data Ownership (8 SQLite Tables)

| Owner Module | Table(s) | Responsibility & Constraints |
| :--- | :--- | :--- |
| `runtime/chat-lane` | `messages` | Main chat timeline (rolls to monthly cold archive after 90 days) |
| `runtime/task-lane` | `tasks`, `approvals` | State machine (`queued -> running -> waiting_approval -> needs_human_check -> done/failed/cancelled`), queue profile (`fast/workspace/heavy`), stage checkpoints, **unique `idempotency_key` dedupe**, `side_effect` flag, 0-Token `TaskReceipt` |
| `runtime/resource-lock` | `resource_locks` | Fine-grained mutexes (lexicographical acquisition, TTL, released on approval pause) |
| `runtime/proactive` | `seen_signals` | Deduplicated signal cursors (folders/RSS/GitHub/email), topic salience score, self-scheduled `wake_when` |
| `domain/memory` | `memory_fts`, `lessons` | FTS5 search index over `workspace/memory/*.md` + scoped lessons (`source_task_id`, `superseded`, `hit_count` upsert) |
| `domain/billing` | `usage_ledger` | Token/cost & ACP turns/duration ledger + tool/skill usage metrics for 30–60d GC |
| `domain/evolution` | `evolution_runs` | L3 upgrade worktree branch, test/arch gate results, human approval, stable commit pointer |

## 4. Key Operational Guarantees
- **Chat Lane Constant Context**: Chat Lane mounts only 5 fixed internal tools (`kith_memory_search`, `kith_memory_save`, `kith_dispatch_task`, `kith_inspect_task`, `kith_cancel_task`) + 1-line capability directory. Heavy task outputs go to `workspace/artifacts/`; ACP sessions rotate cleanly via watermark-triggered Seamless Handoff.
- **Natural Proactive Loop**: Driven by 0-Token external change signals, 15–20m post-chat reflection, and self-scheduled `wake_when` notes; gated by Salience threshold + Quiet-by-Default 4-gate filter + opportunistic delivery windows.
- **10k-Task Anti-Bloat & Resilience**: Startup reconciliation never auto-replays orphaned `side_effect` tasks (`needs_human_check`); cancel/emergency stop invokes `ACP cancel` + `taskkill /T /F` and releases locks; daily SQLite maintenance runs `wal_checkpoint(TRUNCATE)`, `incremental_vacuum`, `optimize`, and FTS5 `optimize`.

## 5. Delivery Roadmap
1. **Phase 1 — Minimal Controllable Soul**: `contracts`, `node:sqlite` WAL + anti-bloat maintenance + 8 tables, `memory` (atomic MD + workspace Git + FTS5 + upsert lessons), `AcpEngine` (`gemini --acp`) + `kith-mcp-server`, `kernel` guardrails, `ChatLane` (warm ACP + Handoff), `127.0.0.1` Web UI.
2. **Phase 2 — True Concurrency, Approvals, Sandbox & Heavy Pipelines**: `TaskLaneManager` (`fast/workspace/heavy` + checkpoints + startup recovery), `ResourceLock`, approval pause/release/resume, `WslDockerSandbox`, external MCP pool, `SKILL.md` loader.
3. **Phase 3 — Natural Proactive Co-Creation & L3 Self-Evolution**: `ProactiveScheduler`, Windows Toast / Feishu / Telegram channels, `evolution` L1/L2/L3 + `watchdog` 10s rollback, optional `Vercel AI SDK` Model Provider.
