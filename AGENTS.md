# Kith Engineering & Self-Evolution Rules

Kith is a single, continuous, long-term AI partner—not a multi-bot router or an obedient mirror. These rules bind humans, coding agents, ACP agents, and Kith's own future self-evolution runs.

## 1. Product Invariants
- **Single Partner Entry**: Always present one continuous partner. Capabilities (search, browser, video pipeline, GitHub, email, sandbox) are tools/skills behind it, never separate user-facing bots.
- **Short Execution Paths**:
  - Light read-only/internal operations run in **Chat Lane** (1 hop).
  - Long-running, stateful, or side-effecting work runs in **Task Lanes** (2 hops: main dispatches, worker delivers directly to user + writes a 0-Token `TaskReceipt` to shared memory).
- **Non-Blocking Concurrency**: Chat Lane never blocks on heavy work (uses a warm ACP session in an L0 read-only sandbox with only 5 fixed internal tools). Parallelism uses Task Lanes (`fast` / `workspace` / `heavy` queue profiles; `heavy` default concurrency = 1) + resource-level fine-grained locks (lexicographical acquisition, TTL, release on approval pause, stage checkpoints).
- **Code/Data Separation**: `src/` (code under root Git + watchdog) and `workspace/` (dedicated memory/lessons Git repo, skills, tools, artifacts, archive, SQLite DB) are strictly separated. Code rollback must never erase `workspace/`.

## 2. High Cohesion & Low Coupling (Strict Layer Rules)
Dependencies flow strictly inward toward `src/contracts/`. All cross-layer interaction uses Port interfaces in `contracts/` and the typed `EventBus`, wired solely in `src/main.ts`.

- **`src/contracts/`**: Zero external dependencies (no `node:*`, no third-party packages, no other `src/*` layers). Holds pure TypeScript types, Port interfaces (`AgentEnginePort`, `SandboxPort`, `ChannelPort`, `CapabilityServerPort`, storage repositories), and `EventBus` event schemas.
- **`src/kernel/`**: Frozen minimal core (**<= 800 total lines**). May only import `src/contracts/`, itself, and `node:*`. Owns 4-slot context budgeting, bidirectional DLP redaction, loop/script/quota circuit breakers.
- **`src/domain/`**: High-cohesion domain modules (`memory/`, `billing/`, `evolution/`). Each domain exclusively owns its tables/files. May only import `src/contracts/`, `src/kernel/`, its own submodule, `node:*`, and `zod`. **Forbidden**: cross-domain direct imports (`domain/a` -> `domain/b`), `runtime/`, `adapters/`, `watchdog/`.
- **`src/runtime/`**: Concurrency, scheduling & recovery (`chat-lane`, `task-lane`, `resource-lock`, `recovery`, `proactive`). May only import `src/contracts/`, `src/kernel/`, `domain/`, itself, `node:*`, and `zod`. Interacts with external systems strictly via Ports and EventBus. **Forbidden**: `adapters/`, `watchdog/`.
- **`src/adapters/`**: Sole layer allowed to import third-party SDKs (`@agentclientprotocol/sdk`, `@modelcontextprotocol/sdk`, future Vercel AI SDK). May import `src/contracts/`, its own adapter category, `node:*`, and third-party packages. **Forbidden**: `src/domain/`, `src/runtime/`, `src/watchdog/`.
  - `src/adapters/storage/` is the **sole** module allowed to import `node:sqlite` (or `better-sqlite3`) and execute SQL.
  - `src/adapters/engines/acp/` must **never** directly import `src/adapters/sandbox/` or `opensandbox` (must go through `SandboxPort` / capability ports).
  - `src/adapters/capabilities/internal-tools.ts` stays thin forwarding wrappers wired via `src/main.ts` (one definition shared by ACP via `kith-mcp-server.ts` and future Model Providers), with zero business logic.
- **`src/main.ts`**: Sole composition root for dependency injection.
- **`src/watchdog/`**: Standalone minimal supervisor (**<= 80 total lines**). May only import `node:*` and itself. **Strictly off-limits to Kith self-modification.**

## 3. Anti-Bloat & Reuse Rules
- **3-Tier Feature Triage (90% Never Touches `src/`)**:
  - **L1 (Workflows & Experience)** -> `workspace/skills/*.md` or `workspace/lessons/` (`src/` 0 lines).
  - **L2 (Platforms, Tools & Vertical Pipelines)** -> `workspace/config/mcp.json` or isolated `workspace/tools/` (e.g. deterministic video pipelines; `src/` 0 lines).
  - **L3 (Core Engine/Kernel/Scheduling)** -> `src/` only when general infrastructure truly needs changes.
- **Hard Size Budgets**: Single file under `src/` **<= 300 lines**; `src/kernel/` total **<= 800 lines**; `src/watchdog/` total **<= 80 lines**.
- **YAGNI & Delete-on-Replace**: Do not add unused speculative adapters or parallel v1/v2 code paths; when replacing an implementation, delete obsolete code, config, and dependencies immediately.
- **Minimal Dependencies & GC**: Keep `package.json` minimal (no heavy web/ORM/agent frameworks). Track tool/lesson usage in `usage_ledger` and surface 30–60d unused items for archival/removal.

## 4. Storage, Context, Proactive & Sandbox Guardrails
- **10k-Task Durability & SQLite Anti-Bloat (`adapters/storage/`)**: Single-writer `node:sqlite` WAL mode (`auto_vacuum = INCREMENTAL`). Outputs `> 4KB` offload to `workspace/artifacts/`; 90-day hot window + monthly cold archive (`workspace/archive/YYYY-MM.db`) + daily `wal_checkpoint(TRUNCATE)`, `incremental_vacuum`, `optimize`, and FTS5 `optimize`. Deduplicate tasks via unique `idempotency_key` and external triggers via `seen_signals`.
- **Exact & Recoverable Memory (`domain/memory/`)**: Atomic writes (`tmp -> fsync -> rename`) + dedicated `workspace/` Git history; provenance (`source_task_id`) + `superseded` markers + lesson upsert (`hit_count + 1`) + explicit `forget()`.
- **Context Budget**: 4 fixed slots (identity ~500t, `core.md` + active task index <= 1.5kt, scoped lessons/capability directory <= 2kt, active window with `>4KB` offloaded). ACP sessions rotate via watermark-triggered Seamless Handoff.
- **Natural Proactive Engine (`runtime/proactive`)**: No rigid cron; combine 0-Token signal watchers, post-chat reflection, self-scheduled `wake_when` notes, salience accumulator, Quiet-by-Default 4-gate filter, and opportunistic delivery.
- **3-Tier Sandbox & Resilience**: L0 read-only Chat isolation (`0` external secrets); L1 workspace whitelist + Git Worktree + locks + approvals; L2 **`WslDockerSandbox`** (reusing local WSL2 Ubuntu Docker via `SandboxPort`, OpenSandbox reserved for future cloud/cluster). Startup reconciliation marks orphaned side-effect tasks `needs_human_check`; global stop runs `ACP cancel` + `taskkill /T /F`. Local Web UI binds `127.0.0.1` only.

## 5. Self-Evolution & Verification Gates
- **L3 Self-Modification Pipeline**: Never edit live running `src/`. Work in an isolated Git Worktree, pass `npm run check:arch`, `npm run typecheck`, and `npm test`, present the diff for explicit human approval before merge/restart, and rely on `watchdog` 10s health-check auto-rollback.
- **Security & Honesty**: Never commit or expose `.env`, tokens, or credentials; enforce least-privilege secret injection per tool/MCP. Always run verification commands after edits and report exact verified results vs. unverified items.
