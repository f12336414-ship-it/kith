# Kith

Kith 是一个单一入口、可持续演进的长期个人 AI 伙伴运行时（Single Continuous AI Partner Runtime）。所有搜索、浏览器操作、代码任务、后台流水线与 IM 通知都作为底层能力运行在同一伙伴人格之后，采用 **Chat Lane（快响应只读对话）+ Task Lanes（异步并发后台执行）** 的双轨架构，并严格分离源码（`src/`）与工作区数据（`workspace/`）。

## 核心特性

- **多账号连接与工位分配**
  - 「模型与设置 → 模型与连接 → 我的连接」可同时保存多个 ACP 档案和多个 API 接口。支持本机 CLI、独立 OAuth 档案、Google、OpenAI、Anthropic 和 OpenAI 兼容接口。一个连接可添加多个模型。
  - 「工位分配」分别控制对话和后台执行。主对话与普通任务各有一项全局默认。工位可以按列跟随全局或指定连接与模型。切换在下轮对话和新任务生效，保留原工位的历史与发布账号。
- **双轨并发与资源级细粒度锁**
  - **Chat Lane（L0 只读隔离）**：总对话和各项工作分别保存上下文，按预算轮换热会话，隔离任务专用工具。
  - **Task Lanes（`fast` / `workspace` / `heavy`）**：默认 `heavy=1` 并发、字典序资源锁与 TTL 续期、人工审批暂停自动释放锁、启动崩溃对账（`needs_human_check`）。
- **可追溯记忆与独立长期记忆服务**
  - `workspace/memory/` 使用原子写（`tmp -> fsync -> rename`）与独立 Git 仓库管理工作文档、`projects/*.md` 等本地资料，支持历史查看、Diff 与回滚。
  - SQLite WAL 单写者 + `PRAGMA user_version` 事务迁移（当前 `v22`，已移除旧 `memory_fts`/`memory_docs` 并新增 Kith 本地执行约束与同步代次元数据）+ 会话 `messages_fts` + 4KB 大输出自动卸载至 `workspace/artifacts/` + 90 天热数据归档至月度冷库。
  - 独立长期记忆守护进程（已拆分为独立仓库 [`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service) / `../kith-memory-service`，`127.0.0.1:3195`）独占 SQLite WAL + 零扩展中文 FTS5 与内容寻址附件库，支持三级敏感度（`public`/`private`/`sensitive`）+ 隔离舱、`generationId` 代次恢复与短时委派凭据（`MemoryContext`/`MemoryGrant`/`CaptureOwner`），旁挂 **Hindsight v1.4.1 + `pgvector:pg17` + 本地 `harrier-oss-v1-0.6b` 向量模型** 提供异步混合召回，并通过 Web `/api/memory/v2/*` 暴露健康、时间线、原文与同步管理；启用独立记忆服务（`memoryService.enabled === true`）后，本地 `core.md` 个人记忆读写、Prompt 注入与 Git 跟踪自动退役。
- **MCP 网关与多引擎工具桥接**
  - 支持通过 `agentgateway` Hub（`127.0.0.1:3000`）+ 原生 macOS Spoke Edge（`127.0.0.1:3101`）+ `lock-wrapper` 统一收敛外部 MCP、按角色/按工位隔离的记忆 MCP 路由（`/supervisor`、`/mutator`、`/work/<slug>`）以及短时委派透明代理（`/mcp/memory/delegated`）；REST 同步、委派与管理接口保留在 `127.0.0.1:3195`。ACP 引擎在隔离的 Managed Home 下运行（仅软链白名单认证文件，防配置与凭据误继承）。
  - 非 HTTP ACP 客户端自动经由 [`mcp-stdio-shim.ts`](src/adapters/capabilities/mcp-stdio-shim.ts) 桥接回环 HTTP；直连 API 引擎（`ModelProviderEngine`）通过 [`mcp-tool-bridge.ts`](src/adapters/engines/llm/mcp-tool-bridge.ts) 接入 `stdio` / Streamable HTTP 外部 MCP 工具并统一受 `onPermission` 审批约束。
- **长期工作流（Workstreams）与 0-Token 监听**
  - `workstreams` 与 `workstream_runs` 落表持久化，摘要与 60s 监听轮询直接读取 SQLite 索引，避免全量扫描产物目录。
  - 编辑工位时，正文和配置一次保存。若后台任务已更新进度，刷新后核对最新内容再提交。任务只可保存所属工位正文。
  - 浏览器档案留空会共用登录并串行使用。填写独立名称（如 `writer`）后，通过已配置的 browser-use 连接单独的 Chrome 数据目录，首次需要自行登录。填 `none` 禁用工位浏览器。
  - 在工位编辑中设置下一次唤醒，按浏览器本地时间显示，清空可取消。工位只维护一个时间，工作会话的 `kith_schedule_wakeup` 会更新它。总对话的提醒不会按关键词启动工位。
  - 巡检通知区分仅本地、待送达、通道已受理与送达待确认。明确失败的通道单独重试，受理不代表用户已读。
  - `workstream_actions` 持久化后续步骤、重试与匹配的外部信号。任务入队、关联工作和消费待办在同一事务内完成。重启后按工作恢复，暂停期间保留待办，恢复时取入队授权与当前授权中更严格的限制。
  - `workstream_circuits` 记录触发熔断的任务与原因。尚未开始外部操作的临时连接故障最多重试两次，随后可由新 Webhook 唤醒。已开始外部操作的失败或达到连续推进上限时，需要人工确认后重新触发。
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

- **操作系统**：支持 **macOS**（Apple Silicon / Intel）、Linux 与 Windows（WSL2）。
- **Node.js**：使用 22.16 及以上的 22.x 或 24 及以上版本，内置 `node:sqlite` 需支持 FTS5 全文检索。
- **可选 L2 沙箱**：Windows 需 WSL2 + Ubuntu + Docker（默认镜像 `local/debian:13`，可通过 `KITH_SANDBOX_IMAGE` 覆盖）；Linux 直接调用本机 `docker`；macOS 需 Docker Desktop / OrbStack / Colima（首次可运行 `docker pull debian:13-slim && docker tag debian:13-slim local/debian:13` 或设置 `KITH_SANDBOX_IMAGE`）。
- **macOS 专项能力**：自动发现 `/Applications` 与 Playwright 缓存目录中的 Chrome/Chromium，也会在已挂载卷的 Applications 目录中查找并验证 Google Chrome 的签名（也可选配 `KITH_BROWSER_BIN` 或 `KITH_BROWSER_MODE=desktop` 打开独立桌面登录窗口）；通过 `python3` PTY 桥接支持 `agy` 网页 OAuth 授权、Homebrew `rclone` 支持 Google Drive 授权，以及系统通知中心弹窗（`osascript`，可设 `KITH_DISABLE_TOAST=1` 关闭）。
- **零打扰容器浏览器（macOS 推荐）**：执行 `bash scripts/browser-container.sh up` 可在 OrbStack/Docker 内运行独立的 `Xvfb + openbox + Chromium + noVNC` 容器（配合 `KITH_BROWSER_MODE=xvfb`），仅将 CDP（`127.0.0.1:9222`）和可视化图形桌面（`http://127.0.0.1:6080/vnc.html?autoconnect=true&resize=scale`）暴露在本机回环；Kith 自动接入且不弹窗口、不占 Dock、不抢焦点，登录态持久化于 `workspace/browser-profiles/container`（可通过 `KITH_CONTAINER_BROWSER_PROXY` 指定代理、`KITH_BROWSER_VNC_PASSWORD` 可选设置 VNC 密码）。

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

macOS 可直接使用一键部署与自检脚本（自动校验 Node、构建、配置 OrbStack 沙箱并注册 `launchd` 开机自启；支持 `--no-sandbox` / `--no-launchd`）：

```bash
bash scripts/setup-macos.sh
```

启动后在浏览器访问：

```text
http://127.0.0.1:3190
```

首次使用请在运行服务的同一用户和代码目录下执行 `npm run pair`，在个人浏览器中输入一次性配对码。配对码 5 分钟有效，生成新码会取消旧码。浏览器记住登录 30 天，重启无需重新配对。建议用个人浏览器管理 Kith，与工位使用的浏览器分开。

### 会话与首次连接

- 总对话使用 `main`，每项工作使用独立的 `ws:<slug>`。切换工作时，当前页面分别保留草稿和附件。后台任务的回执会回到派发时确定的会话。
- `/new` 在当前会话开启新话题，旧消息仍可查看。`/compact` 整理较早的对话，保留近期原文、结构化约束条款和工作状态。普通停止只影响当前回复；持久化急停（`/api/emergency-stop` / `/api/emergency-resume`）会阻止新入队并在显式恢复前保持只读。
- QQ 与微信的普通消息默认进入总对话。QQ 扫码后，如果还没有授权用户，请在本地设置页点击“生成私聊配对码”，在 5 分钟内向机器人私聊发送 `/pair 配对码`。
- 每个工作区同时只允许一个服务实例。首次用新版启动会自动升级 SQLite 至当前版本（见 [sqlite-migrations.ts](src/adapters/storage/sqlite-migrations.ts)，当前为 `v22`，已移除旧 `memory_fts`/`memory_docs` 并新增本地执行约束与代次同步元数据），建议升级前在服务停止时备份整个 `workspace/`（高版本数据库不会被旧版本程序强行打开）。控制台的导出只包括记忆、技能、工具和部分配置，不含数据库、附件或凭据。

### 后端配置与会话

- 沙箱参数在保存前校验，下一次执行使用新配置。启动时发现无效沙箱参数会禁用执行并保留其他设置。
- 邮箱绑定统一通过 `/api/emails` 管理。变更已配置凭据的账号或收发服务器时需重新提供密码或授权码。重启后按已发布的账号配置回收未引用的凭据版本。
- 添加连接时先验证再保存。ACP 只建立测试会话，直连 API 会做一次短推理，可能计费。使用本地免密接口时选择 OpenAI 兼容服务并填写回环地址。网络代理放在「我的连接」底部。
- 后台浏览器任务需选择可挂载浏览器 MCP 的 ACP 连接。直连 API 可使用 Kith 内置工具。已入队任务固定连接、版本和所选模型，等待审批期间仍占用连接的并发名额。系统不会自动换账号或改用付费接口。
- 在「设置 → 目标与授权」用你要交给 Kith 的事作为授权入口，管理持续目标、待确认操作、暂停和真实回执。受控邮件是首个可自动执行的业务能力；经过验证的读取和工作区日常产物可安全执行，其它高风险动作只支持逐次确认。旧通用权限矩阵、全部放行和任务/范围泛授权已退役，旧限制安全迁移，系统硬边界始终生效。
- 已验证只读命令、受控公开查询和一般工作区写入默认自动执行。无法验证的脚本默认拦截并尝试换方案。保存技能默认确认。全授权工位的发布和回复在明确平台与账号后默认放行，用户可以单独收紧。核实已发布默认放行，解除未决防重锁必须确认。
- 在「决策记录」查看命中规则、来源和原因。调整草稿时会回放历史决定并估算影响，不执行工具。保存后从下一次操作生效。可撤销草稿、恢复继承，或在本次设置页中恢复上次保存前的规则后重新保存。
- 受控发邮件仅在已签发的业务委托和当次任务范围内可自动执行；未覆盖的可审批发信仍需逐封确认。真实登录、沙箱执行、越界写入和高风险操作仍受各自审批与隔离策略约束。禁止直接访问受保护凭据。全授权工位同样遵守这些边界。
- 工作会话只加载当前工作的目标、进展与最近回执。上下文超出预算时保留消息首尾和原文引用。核心记忆变化后，下一轮会重新载入。直连模型任务在同一会话中固定模型和地址，凭据变更时停止使用该会话。
- 「共同记忆」展示本地文档、经验与技能，并接入 `/api/memory/v2/*` 查看独立长期记忆状态、时间线、原文与手动同步。按 `/` 搜索文档、经验或技能，可按范围筛选经验，展开后阅读详情。点击「修改历史」查看最近 30 次变更，撤销会对所选提交生成反向修改。
- 编辑时可按 `Ctrl+S` 或 `⌘+S` 保存。切换文档会保留当前页面内的草稿，刷新或关闭页面会丢失草稿。项目笔记按版本保存，核心共识在提交前会重新读取原文进行比对。
- 「动态与成长」展示累计用量和近 7 个自然日的趋势，可切换 Token、调用次数和工具调用次数，按通道或模型查看分布。点击「查看明细」对照计费来源、通道和用量最高的 8 个模型。
- 「最近动态」优先显示待处理的提醒和升级申请，可按类型筛选。反馈只确认选中的提醒，「减少提醒」会降低该主题后续提醒的优先级。点击「新增技能」可编辑并保存技能。

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run check:arch` | 检查 `src/` 分层、依赖方向、循环依赖（含类型导入）和行数预算 |
| `npm run typecheck` | TypeScript 严格类型检查（`tsc --noEmit`） |
| `npm run build` | 编译输出至 `dist/` |
| `npm test` | 编译并执行全部自动化测试套件（含架构门禁、安全回归、真实 WSL2 容器测试） |
| `npm run start` | 直接启动主服务 `dist/main.js` |
| `npm run pair` | 在交互式终端生成一次性配对码 |
| `npm run start:supervised` | 通过 `dist/watchdog/supervisor.js` 托管启动并启用崩溃自动回滚 |

### 关键环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KITH_PORT` | `3190` | Web UI 监听端口（强制绑定 `127.0.0.1`） |
| `KITH_WORKSPACE_DIR` | `./workspace` | 数据工作区路径（与源码目录完全分离） |
| `KITH_MAX_WARM_SESSIONS` | `1` | 可同时驻留的聊天会话数，范围 1 至 4，空闲约 15 分钟后释放 |
| `KITH_WSL_DISTRO` | `Ubuntu` | Windows 下 L2 沙箱使用的 WSL2 发行版 |
| `KITH_SANDBOX_IMAGE` | `local/debian:13` | L2 沙箱默认容器镜像 |
| `KITH_MONITOR_NODE_IMAGE` | `node:24.13.0-bookworm-slim` | Node 监听脚本沙箱镜像 |
| `KITH_MONITOR_PYTHON_IMAGE` | `python:3.12-slim` | Python 监听脚本沙箱镜像 |

## 分层架构速览

所有依赖严格向内指向 `src/contracts/`，由 `src/main.ts` 作为唯一组合根装配，并由 `scripts/check-architecture.mjs` 在 `npm run check:arch` 和 `npm test` 中校验：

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
- [独立长期记忆系统 (docs/MEMORY.md)](docs/MEMORY.md) — 共享时间线、SQLite v21 移除旧表、独立 Daemon + 零扩展中文 FTS5、Hindsight v1.4.1 + `pgvector:pg17` + `harrier-oss-v1-0.6b` 实机混合召回、`mcp-gateway` 路由与离线可移植验收
- [邮件委托：签发、派单、撤销与人工核验](docs/MAIL-MANDATES.md)
- [安全与隔离模型 (docs/SECURITY.md)](docs/SECURITY.md) — Web 鉴权与 CSRF 防护、Chat/Task 物理工具隔离、L0/L1/L2 权限边界与 WSL2 Docker 沙箱加固
- [工程与自演化规范 (AGENTS.md)](AGENTS.md) — 面向人类与编码 Agent 的硬性架构约束与预算规范

目标、计划和执行任务的边界：见 [Goal → Plan → Task](docs/GOAL-PLAN-TASK.md)。
- [独立 Worker 执行资源与长期目标](docs/WORKER-POOL.md)
