# Kith

Kith 是一个单一入口、可持续演进的长期个人 AI 伙伴运行时（Single Continuous AI Partner Runtime）。所有搜索、浏览器操作、代码任务、后台流水线与 IM 通知都作为底层能力运行在同一伙伴人格之后，采用 **Chat Lane（快响应只读对话）+ Task Lanes（异步并发后台执行）** 的双轨架构，并严格分离源码（`src/`）与工作区数据（`workspace/`）。

## 核心特性

- **双引擎路由与统一 CLI 注册表**
  - 内置声明式 `CLI_PROVIDERS` 注册表（[src/contracts/cli-providers.ts](src/contracts/cli-providers.ts)），开箱支持 `agy`、`gemini`、`codex`、`claude`、`opencode` 及自定义 ACP CLI，按 preset 最小权限注入 API Key。
  - 通过 `EngineRegistry` + `RouterEngine` 支持 ACP CLI 与直连模型 API（Google / OpenAI / Anthropic / OpenAI-Compatible）按 Chat / Task 轨独立路由，支持新引擎热插拔注册。
- **双轨并发与资源级细粒度锁**
  - **Chat Lane（L0 只读隔离）**：单会话热驻留、四槽位上下文预算、水位线无感轮换、工具物理隔离。
  - **Task Lanes（`fast` / `workspace` / `heavy`）**：默认 `heavy=1` 并发、字典序资源锁与 TTL 续期、人工审批暂停自动释放锁、启动崩溃对账（`needs_human_check`）。
- **可追溯记忆与 Git 时光机**
  - `workspace/memory/` 使用原子写（`tmp -> fsync -> rename`）与独立 Git 仓库管理 `core.md`、`inbox.md`、`projects/*.md`，支持历史查看、Diff 与回滚。
  - SQLite WAL 单写者 + `PRAGMA user_version` 事务迁移（v1→v3）+ FTS5 全文检索 + 4KB 大输出自动卸载至 `workspace/artifacts/` + 90 天热数据归档至月度冷库。
- **长期工作流（Workstreams）与 0-Token 监听**
  - `workstreams` 与 `workstream_runs` 落表持久化，摘要与 60s 监听轮询直接读取 SQLite 索引，避免全量扫描产物目录。
  - 支持多步连续推进熔断（`maxTurnsPerBurst`）、事件去重、定时唤醒（`wake_when`）、以及在受限容器内运行的 0-Token 监听脚本（默认断网，按需显式开启 `monitorNetwork`）。
- **多通道与一站式 Web 控制台**
  - 本地 Web UI（仅监听 `127.0.0.1`），支持实时 SSE 事件流、工作流看板、审批确认条、记忆时光机、诊断体检（Doctor）、备份导出及可选 Langfuse 可观测性对接。
  - 支持官方 QQ Bot（WebSocket / Ed25519 Webhook + 扫码绑定）与微信扫码长轮询通道。
- **三层自演化与 Watchdog 守护**
  - **L1**：`workspace/skills/*.md` 与经验库沉淀（不改 `src/`）。
  - **L2**：`workspace/config/mcp.json` 与 `workspace/tools/` 独立工具脚本（不改 `src/`）。
  - **L3**：隔离 Git Worktree 修改源码 → 自动运行架构/类型/测试门禁 → 人工批准后合并 → `src/watchdog/` 10 秒健康检查异常自动回滚至 `.kith-stable-commit`。

## 快速开始

### 环境要求

- **Node.js**：`>= 22.0.0`（项目使用内置 `node:sqlite`，已在 Node 24 验证）
- **可选 L2 沙箱**：Windows 需 WSL2 + Ubuntu + Docker（默认镜像 `local/debian:13`，可通过环境变量覆盖）；Linux 直接调用本机 `docker`

### 安装与启动

```bash
npm install
npm run build
npm start
```

使用 Watchdog 守护启动（生产/自演化推荐）：

```bash
npm run build
npm run start:supervised
```

启动后在浏览器访问：

```text
http://127.0.0.1:3190
```

> 首次打开页面会自动下发 `HttpOnly; SameSite=Strict` 会话 Cookie，所有 `/api/*` 与 `/api/events` 请求均受会话鉴权、Host 白名单与跨站防护保护。

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run check:arch` | 运行架构分层、依赖方向、行数预算与规范门禁检查 |
| `npm run typecheck` | TypeScript 严格类型检查（`tsc --noEmit`） |
| `npm run build` | 编译输出至 `dist/` |
| `npm test` | 编译并执行全部自动化测试套件（含架构门禁、安全回归、真实 WSL2 容器测试） |
| `npm start` | 直接启动主服务 `dist/main.js` |
| `npm run start:supervised` | 通过 `dist/watchdog/supervisor.js` 托管启动并启用崩溃自动回滚 |

### 关键环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KITH_PORT` | `3190` | Web UI 监听端口（强制绑定 `127.0.0.1`） |
| `KITH_WORKSPACE_DIR` | `./workspace` | 数据工作区路径（与源码目录完全分离） |
| `KITH_WSL_DISTRO` | `Ubuntu` | Windows 下 L2 沙箱使用的 WSL2 发行版 |
| `KITH_SANDBOX_IMAGE` | `local/debian:13` | L2 沙箱默认容器镜像 |
| `KITH_MONITOR_NODE_IMAGE` | `node:24.13.0-bookworm-slim` | Node 监听脚本沙箱镜像 |
| `KITH_MONITOR_PYTHON_IMAGE` | `python:3.12-slim` | Python 监听脚本沙箱镜像 |
| `KITH_ACP_CMD` / `KITH_ACP_ARGS` | （空） | 覆盖默认 ACP CLI 启动命令与参数 |

## 分层架构速览

所有依赖严格向内指向 `src/contracts/`，由 `src/main.ts` 作为唯一组合根装配，并由 `scripts/check-architecture.mjs` 在每次构建与测试时强制校验：

```text
src/
├── contracts/   零外部依赖：纯类型、Port 接口、事件 Schema、CLI_PROVIDERS 注册表
├── kernel/      核心微内核（<= 800 行）：四槽位预算、双向 DLP 脱敏、熔断器、EventBus
├── domain/      高内聚领域层（禁止跨领域互引）：memory/、billing/、evolution/
├── runtime/     调度与策略层（仅依赖 Ports）：chat-lane、task-lane、permission-policy、workstream、proactive、auth-service
├── adapters/    外设与 SDK 适配层（唯一允许第三方 SDK / node:sqlite）：channels/、engines/、capabilities/、sandbox/、storage/、config/、signals/、observability/
├── main.ts      唯一依赖注入组合根
└── watchdog/    独立极简守护进程（<= 80 行，禁止 Kith 自修改）
```

## 延伸文档

- [架构与扩展指南 (docs/ARCHITECTURE.md)](docs/ARCHITECTURE.md) — 分层约束、存储拆分、路由/引擎/信号/CLI 扩展点说明
- [安全与隔离模型 (docs/SECURITY.md)](docs/SECURITY.md) — Web 鉴权与 CSRF 防护、Chat/Task 物理工具隔离、L0/L1/L2 权限边界与 WSL2 Docker 沙箱加固
- [工程与自演化规范 (AGENTS.md)](AGENTS.md) — 面向人类与编码 Agent 的硬性架构约束与预算规范
