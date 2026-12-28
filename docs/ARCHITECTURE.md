# Kith 架构与扩展指南

本文档描述 Kith 的分层边界、关键运行机制及后续持续扩展的标准接入口。所有架构边界均由 [scripts/check-architecture.mjs](../scripts/check-architecture.mjs) 自动校验（`npm run check:arch`）。

## 1. 分层与依赖方向

```mermaid
flowchart LR
  watchdog["src/watchdog (<=80行)"]
  main["src/main.ts (组合根)"]
  adapters["src/adapters/* (SDK/IO/SQLite)"]
  runtime["src/runtime/* (调度/策略)"]
  domain["src/domain/* (领域模型)"]
  kernel["src/kernel/* (<=800行)"]
  contracts["src/contracts/* (零依赖)"]

  main --> adapters
  main --> runtime
  main --> domain
  main --> kernel
  adapters --> contracts
  runtime --> domain
  runtime --> kernel
  runtime --> contracts
  domain --> kernel
  domain --> contracts
  kernel --> contracts
```

### 硬性约束（由 `check:arch` 强制执行）
- `src/contracts/`：禁止导入 `node:*`、第三方包或任何其他 `src/*` 层。
- `src/kernel/`：总行数 `<= 800`，仅允许导入 `contracts/`、`node:*` 与自身。
- `src/domain/`：禁止跨领域直接导入（如 `domain/memory` 不可导入 `domain/billing`），禁止依赖 `runtime/`、`adapters/`、`watchdog/`。
- `src/runtime/`：禁止导入 `adapters/`、`watchdog/`、`node:child_process` 以及 `node:fs`（`doctor.ts` 诊断模块除外），所有外部交互必须通过 Port 与 `EventBus`。
- `src/adapters/`：唯一允许引入第三方 SDK 的层；`node:sqlite` 仅允许在 `src/adapters/storage/` 使用；`adapters/engines/acp/` 禁止直接导入 `adapters/sandbox/`。
- `src/watchdog/`：总行数 `<= 80`，仅允许导入 `node:*`，且严禁 Kith L3 自演化修改。
- **体积与可读性门禁**：`src/` 单文件 `<= 300` 行，单行同级语句 `<= 2`。独立长期记忆服务已拆分为独立仓库 [`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service)（`../kith-memory-service`），自行维护其零外部依赖与体积门禁。

## 2. 核心子系统设计

### 2.1 存储层单职责拆分与版本化迁移 (`src/adapters/storage/`)
- 入口工厂 [sqlite-database.ts](../src/adapters/storage/sqlite-database.ts) 创建单一 WAL 连接（`auto_vacuum = INCREMENTAL`、`foreign_keys = ON`），不暴露 `getRawDb()`，对外返回按仓储职责拆分的独立实例：
  - `SqliteChatStore`（消息）
  - `SqliteTaskStore`（任务与批量 ID 查询）
  - `SqliteMemoryStore`（经验库 `lessons`，含单调 `version` 与单事务自动淘汰）
  - `SqliteMemoryOutbox`（`memory_outbox` 与 `memory_sync_state`，事务内追加待同步事件与附件摘要）
  - `SqliteUsageStore`（用量账本）
  - `SqliteRuntimeStore`（待审批请求、人工处理结果与资源锁）
  - `SqlitePermissionJournal`（独立的 `workspace/kith.db.permissions`，SQLite WAL，独立版本管理。只保存匹配所需的结构化事实和决定，不保存命令、正文与凭据。启动时及每 250 次写入清理超过 90 天或最近 2 万条以外的记录。）
  - `SqliteProactiveStore`（主动触发状态与信号去重）
  - `SqliteEvolutionStore`（演化记录）
  - `SqliteWorkstreamStore`（`workstreams` 与 `workstream_runs` 关联表）
  - `SqliteArtifactStore` / `SqliteArchive`（产物读写与 90 天冷归档）
- Schema 演进由 [sqlite-migrations.ts](../src/adapters/storage/sqlite-migrations.ts) 基于 `PRAGMA user_version` 在事务（`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`）内顺序执行，当前版本为 `LATEST_SCHEMA_VERSION`（`v21`）。v15–v17 补充持久化调度急停与恢复（`scheduler_control`）、外发动作与事件逐条核销归因、监控计划与订阅、持久通知去重台账与自主探索审核表；v18–v19 引入协作任务与临时角色去重；v20（[sqlite-v20-schema.ts](../src/adapters/storage/sqlite-v20-schema.ts)）新增 `messages.turn_id`、`tasks.origin_message_id`、`workstreams.work_id`、`lessons.version`、`memory_outbox` 与 `memory_sync_state`；v21（`drop_legacy_memory_fts_and_docs`）物理删除旧版 `memory_fts` 与 `memory_docs`。
- 权限契约：[sqlite-migrations.ts](../src/adapters/storage/sqlite-migrations.ts) 严格拒绝打开高于 `LATEST_SCHEMA_VERSION` 的数据库。
- 每条业务写入归属明确：仅 `TaskStoreService` 写入任务；仅 `SqliteMonitorStore` / `MonitorCoordinator` 推进 `monitor_plans`；仅 `SqliteEventStore` + `event-settlement` 依据 `external_actions` 逐条核销事件；仅 `SqliteDiscoveryStore` / `DiscoveryService` 写入 `discovery_*`；`TaskApprovalGate` 统一裁决高风险或沙箱/外发操作。

### 数据表归属（单职责表所有权）

| 归属模块 | 表名 | 职责与约束 |
| --- | --- | --- |
| `runtime/chat-lane` | `messages`、`messages_fts`、`scope_contexts` | 对话时间线（超过 90 天归档至月度冷库 `workspace/archive/YYYY-MM.db`） |
| `runtime/task-lane` | `tasks`、`approvals`、`pending_task_deliveries`、`archived_task_keys` | 任务状态机（`queued/running/waiting_approval/needs_human_check/done/failed/cancelled`）、幂等键去重、检查点、人工审批记录、回执待投递记录与冷归档去重 |
| `runtime/resource-lock` | `resource_locks` | 字典序细粒度互斥锁（TTL 自动过期、审批暂停自动释放） |
| `runtime/proactive` | `seen_signals`、`notice_deliveries`、`notice_dedupe_ledger` | 外部信号游标去重、主题显著性评分、`wake_when` 定时唤醒、静默窗口投递与永久去重台账 |
| `runtime/workstream-*` | `workstreams`、`workstream_runs`、`monitor_plans`、`event_inbox`、`event_subscriptions` | 长期工作流结构化元数据索引、结构化巡检计划游标（单调时钟 + `planRevision`）、外部事件去重队列与跨工位订阅路由 |
| `runtime/task-lane` | `scheduler_control` | 持久化急停/恢复开关及代数 `stop_generation`（急停仅由人工恢复解除，任务入口全链路继承收敛） |
| `runtime/discovery-*` | `discovery_source_cursors`、`discovery_records`、`discovery_items`、`discovery_deliveries`、`discovery_feedback`、`discovery_rounds` | 探索采集源游标/缺口、发现记录、多源条目标识（含 `source_key`）、创作预览审核状态、用户/AI 分离偏好及每日研究预算轮次 |
| `domain/memory` | `lessons` | 经验库与工位策略治理（含溯源 `source_task_id`、`superseded`、`hit_count` 与单调 `version` 事务淘汰）；旧版 `memory_fts`/`memory_docs` 已于 v21 删除 |
| `adapters/storage` / `runtime/memory-sync-worker` | `memory_outbox`、`memory_sync_state` | 独立记忆服务事务发件箱、附件固定引用与远程变更拉取游标 |
| `domain/billing` | `usage_ledger` | API Token 与 ACP 步数/耗时双模账本 |
| `domain/evolution` | `evolution_runs` | L1/L2/L3 演化记录、Worktree 门禁校验与人工批准记录 |

### 2.2 长期工作流持久化与低开销查询 (`src/runtime/workstream-*`)
- `workspace/memory/projects/*.md` 是人工可编辑的真相源，启动与变更时同步至 SQLite `workstreams` 表；[task-store-service.ts](../src/runtime/task-store-service.ts) 在派发时确定 `scope_id`，任务和唯一的 `workstream_runs` 归属在同一个 SQLite 事务中写入。
- **读路径无写入副作用**：`getWorkstream(slug)` 与 `listWorkstreams()` 不再触发数据库写入；`getWorkstream(slug)` 仅读取单项项目文件与已关联任务。
- **零磁盘风暴摘要与监听**：`formatActiveSummary()` 与 `listMonitorTargets()` 直接从 SQLite `workstreams` 表读取，60 秒定时巡检不再全量扫描 `artifacts/` 目录。

- 工位编辑与项目笔记共用 `PATCH /api/workstreams/:slug`，需要携带读取时的 `revision`。冲突返回 HTTP 409。正文中的文档头不改变控制字段，只有显式恢复才触发恢复派单。旧档案缺失或错误的状态和权限分别按暂停和手动处理。
- [平台目录](../src/runtime/platform-catalog.ts) 统一中英文平台名与域名。工位的 `browserProfile` 留空时使用共享浏览器和 `browser:default` 锁。设置 `none` 可禁用浏览器。具名档案优先选择专门配置的 `browser:<name>` MCP。标准 browser-use 配置可在持锁后按档案分配 CDP 地址、独立 Chrome 目录、守护进程名和运行目录。直连 API 任务仅使用内置工具。

#### 工具预算、工作授权和平台进度

- 后台任务每批默认 90 次工具调用，显式 `maxToolSteps` 限定在 10 至 160。相同调用 ID 的权限申请和状态变化只计一次。下一次超额调用需要独立的 `task_budget` 审批。等待时释放资源锁，同意后重新取得锁并追加一批，拒绝则取消任务。预算批准不授予任何其他权限。
- 可在调用前请求权限的工具等待原请求。只有通知的 ACP 工具超额时取消本轮生成，待其结束并获批后在同一会话提示核对已有产出并继续。通知可能晚于工具启动，不能代替外部操作的幂等校验。审批中重启仍按中断任务转人工核实。
- 目标与授权：目标文本和业务委托是面向用户的一级授权，受控邮件是首个可验证能力。内部动作分类和固定安全默认由 `contracts/permissions` 声明，不再暴露通用开关；`permission-policy` 提取可信操作事实，`permission-session` 核对每个操作组件的本地显式限制及业务委托，`TaskApprovalGate` 只签发精确一次确认、释放/复取锁并记录真实裁决。未实现受控业务适配器的开放工具不会因目标自动放宽。迁移及边界见 [目标授权安全约束](GOAL-PERMISSIONS.md)。
- `POST /api/approval-policy/preview` 验证策略草稿及原版本，由 `permission-review` 使用同一匹配逻辑回放最近 500 条决策，另以最多 100 条历史审批补充估算。旧记录缺少操作类型和工作目录，无法解析的单列统计。同范围同目标同类操作至少明确同意三次且没有拒绝时，可建议用户修改草稿。旧记录不产生建议。回放和建议不执行工具、不写策略。
- `full` 工作仅放行可验证的环境变量名称查询。外部发信、沙箱、敏感路径和危险命令仍走原审批规则。手动触发可传 `autonomyLimit` 限制单次权限，不能提高工作本身的授权。
- 任务工具 `kith_read_public_page` 默认免审批匿名读取掘金公开主页和文章、CSDN 和博客园文章，仅接受固定 HTTPS 路径。禁止跳转和自定义请求，限时 12 秒，解压后最多 2 MiB。页面文本仅作不可信资料，证据缺失时用浏览器只读核验。工作任务尝试用可识别的 Python、curl、wget 读取这些页面时，门禁拒绝脚本，任务指令要求改用专用工具。
- 作业聊天按工位保存用户可见的回复正文，任务摘要只用作列表与附件预览。超过 4 KiB 的正文通过附件查看，搜索索引保留脱敏正文。旧摘要不回填。
- 多平台工作通过任务专用 `kith_platform_step` 报告平台、操作和状态。回执保存未解决的平台问题，故障或预算提醒结合本任务的外部操作台账。缺少可靠线索时显示平台未定位，单个平台受阻不会直接关闭整项工作。

#### 巡检故障与恢复

- 调度器以进程单调时钟计算巡检间隔和执行耗时，活动记录仍使用系统时间。系统校时不会跳过到期的巡检或提前触发下一次巡检。
- [邮箱适配器](../src/adapters/email/email-inbox.ts) 只读打开收件箱。服务器未提供有效的 `UIDNEXT` 时，仅查询最新邮件的 UID。首次连接或 `UIDVALIDITY` 改变时建立基线，不把历史邮件重发。删信不回退同步位置。邮箱标识不可信、分页不完整或读取失败时保留原进度。
- 内置邮箱巡检遇到暂时性连接错误，会从同一进度重新连接一次。认证错误直接告警。每个邮箱独立读取，其他邮箱有新邮件时仍报告失败账号。脚本巡检按原计划和审批规则重查，不在同一轮重复执行。
- [监控协调器](../src/runtime/monitor-coordinator.ts) 用 `seen_signals` 的 `monitor-health:<slug>` 记录故障对象的摘要，独立于业务游标。首次故障和新增故障触发告警，故障持续期间不重复发送，全部恢复后通知一次。告警无需创建模型任务，经 [工作通知模块](../src/runtime/workstream-notices.ts) 写入主对话并推送到已启用的通知渠道。主对话暂时写入失败时，本进程下一轮只补写缺失记录。
- [通知投递](../src/runtime/notice-delivery.ts) 按接收端指纹持久化投递进度。缺少凭据、永久拒绝或达到 6 次尝试时转为本地展示，429 和暂时性错误指数退避。已成功的通道不会重发。超时或中途重启造成的未知结果保留待确认。静默时段的待发项持久化，投递入队时同时保存 24 小时冷却和 UTC 每日普通信号配额。
- 工位定时以 `monitor_plans` 与 `seen_signals` 的 `topic:ws:<slug>` 记录为准。显式时区转换为 UTC，按毫秒判断到期。暂停或手动模式保留定时，完成或归档取消定时。未在 `monitor_plans` 登记的旧 Markdown `wakeAt` 只做未登记提示，不自动补跑历史操作。

### 2.3 任务执行与工具契约
- 内部工具参数采用强类型 `ToolParamField`（[src/contracts/runtime-ports.ts](../src/contracts/runtime-ports.ts)），在 `adapters/capabilities/internal-tools.ts` 转为 Zod Schema 供 MCP 使用（含 [action-tools.ts](../src/adapters/capabilities/action-tools.ts) 显式参数提取，零 `as unknown as` 强转），在 `adapters/engines/llm/model-provider-engine.ts` 转为 `jsonSchema()` 供 Vercel AI SDK 使用，零跨层泄漏。
- `TaskLaneManager` 通过对象注入 Port 组合 `TaskApprovalGate` 与 `task-executors.ts`；取消或急停时对会话关闭做异常隔离，确保终态保护、锁释放与剩余任务取消不被单点异常打断。
- 直连 API 引擎（`ModelProviderEngine`）通过 [mcp-tool-bridge.ts](../src/adapters/engines/llm/mcp-tool-bridge.ts) 接入 `stdio` 与 Streamable HTTP 外部 MCP 工具（默认跳过 `kith-core`），每次远端工具调用均经由 `options.onPermission` 审批门禁。

### 2.5 独立长期记忆守护进程 (`kith-memory-service`)
- **独立主库**：独立仓库 [`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service)（本地检出 `../kith-memory-service`）提供零外部 npm 依赖的 Node.js 24 守护进程（默认监听 `127.0.0.1:3195`），独占 SQLite WAL + 零扩展中文 FTS5（CJK 1-gram/2-gram + 短语精校）与内容寻址附件库；`daemon.ts` 持有独占数据库租约与原子外部墓碑备份，`auth-store.ts` 持久化 SHA-256 哈希 Bearer Token，`job-worker.ts` 单调推进索引与抽取游标。
- **可替换旁挂侧车**：默认对接实机部署的 **Hindsight v1.4.1**（`127.0.0.1:8888`），底层使用 **`pgvector:pg17`** 与本地 **`harrier-oss-v1-0.6b`** 嵌入模型（`llama-swap`，`127.0.0.1:8080`）。旁挂引擎始终位于异步非关键路径，提供语义候选、阈值门控 + 精确 FTS5 优先融合、`POST /v1/admin/rebuild-sidecar` 并发安全重建与侧车离线自动降级。
- **Kith 侧接线**：由 [memory-wiring.ts](../src/wiring/memory-wiring.ts) 装配 `MemoryHttpClient`、`MemorySyncWorker`、`MemoryRecallBridge`、`MemoryConstraintGuard`，并经 [web-routes-memory-service.ts](../src/adapters/channels/web-routes-memory-service.ts) 暴露 `/api/memory/v2/{health,timeline,recall,source,correct,forget,sync-now}`（完整设计见 [docs/MEMORY.md](MEMORY.md)）。

### 2.6 MCP 网关路由与传输桥接 (`mcp-gateway`)
- **Hub + Spoke 拓扑**：本机部署 `mcp-gateway`（`agentgateway` Hub 监听 `127.0.0.1:3000`，原生 macOS Spoke Edge 监听 `127.0.0.1:3101`，配合 `lock-wrapper` 串行化本机共享工具进程），统一汇聚外部 MCP 与记忆 MCP 入口。
- **记忆服务双路径**：配置 `memoryService.mcpGatewayUrl` 后，[memory-http-client.ts](../src/adapters/memory/memory-http-client.ts) 将 MCP 工具调用按角色/工位路由至网关（`/supervisor`、`/mutator`、`/work/<slug>`，凭据取自 `GW_KEY_KITH_MEM_*`），同步、Blob、健康、约束与管理 REST API 继续直连 `127.0.0.1:3195`。
- **ACP 传输兼容**：[acp-engine.ts](../src/adapters/engines/acp/acp-engine.ts) 根据握手声明的 `mcpCapabilities.http` 决定直传 Streamable HTTP，或由 `bridgeHttpMcpServers`（[acp-launch.ts](../src/adapters/engines/acp/acp-launch.ts)）拉起 [mcp-stdio-shim.ts](../src/adapters/capabilities/mcp-stdio-shim.ts) 将 `stdio` JSON-RPC 转发至网关 HTTP/SSE 端点。

### 2.4 会话恢复与任务交付

- `main` 和 `ws:<slug>` 分别保存消息、摘要、压缩位置和话题起点。冷启动按范围从已整理位置向后分页，按轮次和字符预算整理，通过结构化约束解析（对象/属性归属与版本替代）保留有效约束；主对话探索提示函数保持严格只读，模型工具反馈固定记录为 `kith` 作用域。热会话按最近使用时间淘汰，切换或回收进程不会清零整理进度。工作状态、有效经验和任务回执独立于对话摘要。
- 检索默认限定当前会话。三个字符及以上使用 FTS5 trigram，短词只过滤时间游标之前最近的 512 条候选。长回复按消息 ID 读取原文，可分段展开。
- 派发按会话去重。只有调度器的 `workstream-step` 能推进工作状态。等待审批或人工核实期间，监控和定时唤醒保留待处理事件。
- 完成或失败与待投递记录一起提交。写入对应会话后才确认投递。进程内退避重试和重启补投都按任务 ID 去重。历史回执可补录聊天，只有当前工位最新且尚未应用的工作步骤可推进状态。
- 模型返回后核对拒绝记录、替代操作、已启动平台的结果和外发台账。终态提交失败时先检查数据库是否已提交，只重试本地写入。持续写入失败时告警，可写后保存结果或转人工核实。未交付的任务暂缓归档，已归档的成功任务仍参与去重。
- 启动顺序为绑定本地端口、获取工作区独占锁、恢复数据和任务、开放请求。就绪前返回 HTTP 503。重复启动退出码为 78，守护程序不会因此回滚现有代码。
- 微信将收件、游标和待回复状态保存在本地，已生成的回复按消息标识复用。对外发送遇到网络中断时，最终去重仍取决于接收方能否识别重复消息。邮箱巡检使用账户、邮箱文件夹、UIDVALIDITY 和 UID 区分新邮件。

## 3. 持续扩展接入口

| 扩展需求 | 标准扩展方式 | 涉及位置 |
| --- | --- | --- |
| 新增业务流程 / 经验规范（L1） | 在 `workspace/skills/<id>/SKILL.md` 添加技能文档（不改 `src/`） | `workspace/skills/` |
| 新增外部工具 / 独立脚本（L2） | 在 `workspace/config/mcp.json` 注册 MCP 或在 `workspace/tools/` 添加脚本 | `workspace/config/`、`workspace/tools/` |
| 新增 Web API 路由模块 | 实现 `WebRouteModule` 接口并在 `src/main.ts` 传入 `WebChannel` 路由列表 | [web-http.ts](../src/adapters/channels/web-http.ts)、`web-routes-*.ts` |
| 新增 ACP CLI 预设 | 在 `CLI_PROVIDERS` 追加一条声明式配置（命令、参数、密钥白名单、OAuth 规则） | [cli-providers.ts](../src/contracts/cli-providers.ts) |
| 新增推理引擎实现 | 实现 `AgentEnginePort` 并在连接工厂中根据目标创建实例 | [engine-factory.ts](../src/adapters/engines/engine-factory.ts) |
| 新增外部雷达信号源 | 实现 `SignalSource` 接口并调用 `SignalWatcher.registerSource(source)` | [signal-sources.ts](../src/adapters/signals/signal-sources.ts)、[signal-watcher.ts](../src/adapters/signals/signal-watcher.ts) |
| 新增数据库表或列 | 在 `MIGRATIONS` 数组追加新版本号事务迁移脚本 | [sqlite-migrations.ts](../src/adapters/storage/sqlite-migrations.ts) |
| 新增可观测性 UI 登录适配 | 实现 `ObservabilityUiPort` 并注入 `createOpsRoutes` | [web-ports.ts](../src/contracts/web-ports.ts)、[langfuse-ui-auth.ts](../src/adapters/observability/langfuse-ui-auth.ts) |

## 模型连接与分配

- [连接服务](../src/runtime/model-service.ts) 管理账号与模型清单、验证和版本。Web 只通过 `GET /api/models` 获取页面数据。`POST /api/models/probe` 验证候选连接，成功后返回五分钟有效的单次凭据。`POST /api/models/connections` 确认保存，`PATCH` 只改名称和并发，`DELETE` 拒绝移除仍被分配或有未结束任务的连接。
- `PUT /api/models/routes` 按配置修订号一次提交两项默认和稀疏的工位分配。一般设置接口不能改写分配。登录完成只创建独立档案。连接验证、改名和后台分配不会清空其他工位的对话。
- [运行时路由](../src/runtime/model-routing.ts) 解析单次指定、工位指定和全局默认。仅受信的 Web 任务入口可在顶层提交 `modelChoice`。工具载荷里的 `_model` 由服务端剔除。去重后才生成任务快照并随原任务事务持久化。队列在取得资源锁前检查凭据版本和连接并发，版本失效转为 `needs_human_check`。纯沙箱任务跳过模型分配。
- 热会话按工位隔离，复用时核对连接、凭据版本、模型和代理。对话仍保持单轮串行。聊天和后台会话各自在关闭时回收引擎。任务回执记录连接名、模型与选择来源。按平台推导的浏览器要求与 MCP 实际传输能力同时满足后才允许执行。

## WSL 运行与发布

默认浏览器在 WSL 的 9222 端口接收请求，转交给 Windows 本机的 9223 端口。[用户服务单元](../scripts/wsl-cdp-bridge.service) 使用主机已安装的 `~/.local/bin/wsl_proxy_bridge.py`。在 windows-host 模式下，具名浏览器首次使用时通过相同的主机组件建立一对回环端口（19100–21099）。档案目录与默认目录分开，端口冲突或 Chrome 返回的实际目录不匹配时会停止接入。首次使用需要单独登录。

发布前检查服务空闲、无待审批和未提交回执，并在私有目录保存数据库快照。生产目录使用完整的 Git 检出，保留独立的 `workspace/`。部署必须以已验证的上一版本为新提交第一父提交。每个待部署提交先在独立检出完成构建和回归。

1. 记下旧进程 `GET /api/health` 的 `X-Kith-Boot-Id`。核对运行版本和 `.kith-stable-commit`，确认它们都指向上个稳定提交。
2. 空闲停服后从已验证提交更新 Git 检出和构建产物，稳定标记保持原值。执行 `node scripts/verify-release.mjs check "$candidate" "$stable"`。参数均为完整提交哈希。
3. 启动系统托管的 watchdog。启动失败时它会检查第一父提交和受跟踪文件，在满足条件时回滚并重新编译。涉及不兼容数据库或依赖变更的版本需另行规划恢复，代码回滚不操作工作区。
4. 就绪后执行 `node scripts/verify-release.mjs promote "$candidate" "$stable" "$previousBoot"`。脚本确认启动标识变化、连续 11 秒健康、版本与干净状态未变，随后原子更新稳定标记。回滚或中途重启时保留旧标记。
