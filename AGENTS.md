# Kith Engineering Rules

Kith is a single, continuous personal AI partner. These rules bind humans, coding agents, and Kith self-evolution runs.

## 1. First Principle
- **高内聚、低耦合、代码整洁干净永远是第一要素**：职责单一、边界清晰、接口最小化；严禁冗余包装层、无用导出、历史迁移/兼容残留和并存重复路径；重构替换后立即清理旧代码、旧配置与旧依赖。
- **Code / Data Separation**: `src/` (root Git + watchdog) and `workspace/` (dedicated memory Git repo, skills, tools, artifacts, archive, SQLite DB) stay strictly separated; code rollback must never erase `workspace/`.
- **3-Tier Triage**: Prefer L1 (`workspace/skills/`, lessons) and L2 (`workspace/config/mcp.json`, `workspace/tools/`) over editing `src/`; touch `src/` (L3) only for general runtime/core capabilities. Keep `package.json` minimal.

## 2. Layered Architecture & Size Budgets (Enforced by `npm run check:arch`)
Dependencies flow strictly inward toward `src/contracts/`; cross-layer wiring lives solely in `src/main.ts`.
- **`src/contracts/`**: Zero external deps (no `node:*`, third-party packages, or other `src/*`). Pure types, Ports, EventBus schemas, and `CLI_PROVIDERS`.
- **`src/kernel/`** (**<= 800 lines total**): Only `contracts/`, itself, and `node:*`. Owns context budgeting, DLP redaction, circuit breakers, effort router, and EventBus.
- **`src/domain/`**: Only `contracts/`, `kernel/`, own submodule, `node:*`, and `zod`. No cross-domain imports (`memory/`, `billing/`, `evolution/`).
- **`src/runtime/`**: Only `contracts/`, `kernel/`, `domain/`, itself, `node:*`, and `zod`. No `adapters/`, `watchdog/`, `node:child_process`, or `node:fs` (except `doctor.ts`).
- **`src/adapters/`**: Sole layer for third-party SDKs. No `domain/`, `runtime/`, or `watchdog/`.
  - Only `adapters/storage/` may import `node:sqlite` and execute SQL.
  - `adapters/engines/acp/` must never import `adapters/sandbox/`.
  - `adapters/capabilities/internal-tools.ts` stays thin schema/forwarding wrappers only.
- **`src/watchdog/`** (**<= 80 lines total**): Only `node:*`; strictly off-limits to Kith self-modification.
- **File Limit**: Single file under `src/` **<= 300 lines**; max 2 sibling statements per line.

## 3. Runtime & Security Invariants
- **Single Partner & Dual Lanes**: Present one continuous partner. Chat Lane is L0 read-only (non-blocking, `/mcp/chat` physically excludes task-only tools, read whitelist inside `chatRoDir` / non-sensitive workspace). Heavy/side-effecting work runs in Task Lanes (`fast`/`workspace`/`heavy`, `heavy=1`) with lexicographical resource locks, approval pause/lock-release, and startup reconciliation (`needs_human_check` for interrupted side effects).
- **Mandatory Approvals & L2 Sandbox**: Task writes outside workspace/worktree, sensitive credential paths, dangerous shell ops, and all sandbox executions (`payload.sandboxCommand` or per-task-token MCP `kith_sandbox_exec`) must pass `TaskApprovalGate`. L2 `WslDockerSandbox` passes scripts via `stdin` using `wsl --exec` (`--read-only`, `--cap-drop=ALL`, `no-new-privileges`, default `--network=none`).
- **Local Web & Secret Isolation**: Bind Web UI to `127.0.0.1` with session token/cookie (`HttpOnly; SameSite=Strict`), loopback `Host` allowlist, `Origin`/`Sec-Fetch-Site` checks, and JSON `Content-Type` validation. Never commit or leak `.env`/tokens/credentials; inject secrets by least privilege.
- **Durable Storage & Memory**: SQLite WAL (`auto_vacuum = INCREMENTAL`) with `PRAGMA user_version` migrations, `>4KB` artifact offload, 90-day cold archive, and atomic Markdown + dedicated `workspace/` Git history.

## 4. Verification, Self-Evolution & Git Sync
- **L3 Self-Evolution**: Never edit live `src/` directly; modify in an isolated Git Worktree, pass all gates, require explicit human approval before merge/restart, and rely on `watchdog` 10s auto-rollback.
- **Verification & Honesty**: After edits, run `npm run check:arch`, `npm run typecheck`, and `npm test`; report exact verified results vs. unverified items.
- **Dual-Remote Git Sync**: 每次代码或文档修改并在本地验证通过后，必须及时提交并同步推送至 `gitee`（`git push gitee master`）与 GitHub `origin`（`git push origin master`），保持双端一致且工作区干净。
