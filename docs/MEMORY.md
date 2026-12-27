# Kith 独立长期记忆系统设计

**已部署并完成 P0–P2 架构收口（SQLite v22 + 独立 Daemon + 实机 Hindsight v1.4.1 侧车 + `mcp-gateway` 路由与 `/mcp/memory/delegated` 透明委派代理）** · 独立核心服务已拆分为独立仓库 [`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service)（本地检出 `../kith-memory-service`，默认监听 `127.0.0.1:3195`），Kith 已移除旧版 `memory_fts`/`memory_docs` 与 `cutoverLegacyCore` 开关，完成本地执行策略收权、`generationId` 代次恢复、短时委派凭据（`MemoryContext`/`MemoryGrant`/`CaptureOwner`）、ACP Managed Home 隔离以及 `memoryService.enabled === true` 下的本地 `core.md` 个人记忆退役。

**用户始终面对一个 Kith。** 在陪伴用户几十年的跨度里，LLM、Agent 框架、Harness、数据库、记忆算法乃至 Kith 自身都会被替换；真正需要跨越产品生命周期保留的，是用户与 AI 共同积累的个人记忆。

本方案的核心决策是把长期记忆的所有权彻底交给独立服务，并消除 Kith 内的双真相源：

- **主库与文件存储**：独立服务独占 **SQLite WAL + 零扩展中文 FTS5 + 内容寻址文件存储**，不依赖 Kith、Hindsight 或 PostgreSQL 即可长期独立读取、检索、校验与迁移。
- **双接入层与网关路由**：**MCP Streamable HTTP** 面向 Agent（检索、溯源、反思与受控变更），支持经 `mcp-gateway`（`agentgateway`）按角色/工位静态路由（`/supervisor`、`/mutator`、`/work/<slug>`）以及短时委派透明代理（`/mcp/memory/delegated`，Bearer 透传 + CEL 硬拒 `memory_forget`）；**HTTP REST API** 直连 `127.0.0.1:3195` 面向受信后台进程（幂等同步、批量写入、流式大文件传输、约束查询、代次校验、委派上下文与管理）。
- **旁挂可替换引擎**：**Hindsight v1.4.1**（`127.0.0.1:8888`，底层 **`pgvector:pg17`** + 本地 **`harrier-oss-v1-0.6b`** 嵌入模型）作为异步旁挂索引与语义召回侧车已实机部署验收，不在主读写关键路径上，可随时停用、重建或替换；可选认知抽取引擎受 `mode`（`rule_only | shadow | active`）与敏感度出口策略（`trustZone` + `allowedSensitivities`）约束。
- **Kith 侧收口**：SQLite v21 已物理删除旧 `memory_fts`/`memory_docs`，v22 新增 Kith 本地权威执行约束表 `local_execution_constraints` 与同步代次列（`dataset_id`/`epoch`/`generation_id`）；`memoryService.enabled === true` 时彻底停用本地 `core.md` 个人记忆读写、Prompt 注入与 Git 跟踪；`projects/*.md` 划归 `WorkstreamService`，保留短期上下文管理（`constraint-compaction`、`scope_contexts`、90 天热库 `messages_fts` 与本地消息展开），`lessons` 完整留在 Kith 作为工位执行策略治理模块并通过单调 `version` 事务原子沉淀生命周期事件。

## 1. 用一次派单说明边界

以下为假设场景。用户在总对话中说「把上周 X 调研里那张图用到 CSDN 草稿里，标出原始出处，先别发」。

| 时刻 | 写进共享时间线的事件 | 当前模型需要看到什么 |
| --- | --- | --- |
| 上周 | X 工位交付报告 `E1`，关联图片 `A1`、来源网址和采集日期 | 当时的 X 工位使用自己的对话窗口 |
| 今天 09:00 | 用户消息 `E2` | 主管看到当前对话，并按「上周、X、图」找回 `E1` 的摘要和引用 |
| 09:01 | 主管派单 `E3`，指向 `E2`，执行工位为 CSDN | CSDN 工位拿到任务目标、限制以及主管显式授出的 `A1` 和来源引用，不加载 X 的聊天记录 |
| 09:05 | CSDN 工位交付草稿 `E4`，引用 `E3` 和 `A1` | 主管收到草稿位置、出处、未发布状态 |
| 09:06 | 主管向用户汇报 `E5`，引用 `E4` | 总对话保留一次汇报，工位过程按需展开 |

一周后用户问「那张图最初哪来的」，沿 `E5 → E4 → A1 → E1` 即可回到原始出处。问「为什么没发」，沿 `E4 → E3 → E2` 找用户原话。若问「现在可以发吗」，必须重新检查当前授权与执行台账。**历史决定没有执行权限。**

这里强调两条边界：CSDN 工位能够使用 `E1`、`A1`，来自主管派单时的**显式授权引用**，而不是任意工位可以自由遍历其他工位的私密历史。同时遵循**短期记忆独立、长期记忆共享**原则：

| 记忆范围 | 短期记忆（会话窗口、摘要、未发约束） | 长期记忆（时间线、事实、决定、成果、教训） |
| --- | --- | --- |
| Main 主管 | 独立 | 共享（按权限可读全量） |
| CSDN 工位 | 独立 | 共享写入；默认仅读本工位 + 全局安全偏好 |
| X 工位 | 独立 | 共享写入；默认仅读本工位 + 全局安全偏好 |
| 其他长期工位 | 独立 | 共享写入；跨工位证据由主管显式授出 |
| `ws:discovery` / `previewOnly` | 独立 | 零私密个人历史召回 |
| 临时 Worker | 独立（一次性） | 零注入、无记忆凭据 |

三个独立概念贯穿全文：

- **时间线**：记录获准保存的事件及显式因果关系。总对话和工位视图都能从中选取相关事件。
- **长期记忆**：包含历史证据，以及基于证据形成的事实、偏好、决定与生命周期历史。工作标识说明来源和适用范围。
- **短期上下文**：一次模型调用实际收到的内容。后台工作量增加时，主对话窗口预算保持固定。

## 2. 系统边界、架构拓扑与旧模块彻底改造

```mermaid
flowchart TB
    K["Kith<br/>短期上下文、约束压缩、工位、策略治理、审批"]
    N["其他 Harness<br/>自己的会话与权限"]
    subgraph S["独立长期记忆服务"]
        A["接入层<br/>MCP Streamable HTTP + HTTP REST API"]
        C["记忆核心服务<br/>鉴权、时间线、版本有效性、纠错、遗忘、基础检索"]
        D[("SQLite WAL + FTS5 + 附件存储<br/>永久数据")]
        A --> C
        C --> D
    end
    H["可选旁挂引擎 · Hindsight<br/>异步索引、语义候选、反思"]
    P[("PostgreSQL · hindsight<br/>可重建的检索数据")]
    K <-->|"MCP (查询/变更) · REST (同步/附件)"| A
    N <-->|"MCP (查询/变更) · REST (同步/附件)"| A
    C <-.->|"异步增量推送、候选回查主库校验"| H
    H --> P
```

记忆服务使用独立仓库与进程（[`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service) / `../kith-memory-service`，TypeScript + Node.js 24，**零外部 npm 依赖**，直接基于 `node:sqlite`）。**旁挂引擎 Hindsight 不在主读写关键路径上**：即使完全停止或删除 Hindsight 及其 PostgreSQL，记忆核心服务依然可以独立读写、中文 FTS5/精确检索、纠错、遗忘、导出和恢复。后台异步作业由主库内的 `jobs` 表承载，Kith 不接触任何底层数据库或引擎凭据。

### 2.1 主库选型：SQLite WAL + 零扩展中文 FTS5 与备份硬约束

本版将主库确定为 **SQLite WAL + FTS5 + 内容寻址文件存储**，PostgreSQL（含 `pgvector`、`PGroonga`）仅封装在 Hindsight 内部作为可随时重建的索引依赖：

- **长期归档友好**：SQLite 是自包含单文件格式，已被美国国会图书馆列为数据集优选保存格式之一（[官方说明](https://www.loc.gov/preservation/resources/rfs/data.html)），避免 PostgreSQL 跨大版本磁盘格式不兼容带来的长期升级链。
- **单写入者约束与实测吞吐**：SQLite [WAL 模式](https://www.sqlite.org/wal.html)同一时刻只有一个写入者，通过单进程批量事务串行分配 `seq`。在 Node.js v24.24.0 + macOS SSD 实测（`synchronous = FULL`）：单条事务写入 **4,701 ev/s**（`21.3 ms / 100`），100 条/批写入 **20,692 ev/s**（`43.5 ms / 900`）。
- **零扩展中文 FTS5 分词（v0.3 新增）**：SQLite 默认 `unicode61` 不切分中文，而 `trigram` 要求查询词至少 3 字符，会导致「上周」「X」「图」全部失效。主库采用 **预切分 CJK 1-gram/2-gram + ASCII 小写词元** 写入标准 `unicode61` FTS5 虚拟表（见独立仓库 `kith-memory-service` 的 `src/tokenizer.ts`），并在召回阶段追加**连续中文短语与 ASCII 词边界精校（`matchesExactQueryTerms`）**，杜绝「调研图」误命中「调研报告，另附研图」这类跨位双字误报。零原生 C 扩展依赖，20 年后任意标准 SQLite 均可查询；实测 1,000 条中英文混合事件下查询 **`p50 = 0.47 ms`、`p95 = 1.12 ms`**。
- **禁止直接拷贝运行中 `.db` 文件**：自动化测试复现了 `wal_autocheckpoint = 0` 下已提交记录仅存在于 `-wal` 中的场景：原库读到 **1 条**，直接拷贝 `.db` 读到 **0 条**，使用 [SQLite Online Backup API](https://www.sqlite.org/backup.html) 导出读到 **1 条**。

### 2.2 Kith 职责边界与旧记忆模块彻底改造

| Kith 现有模块 | 实际职责 | 改造与清理方向 |
| --- | --- | --- |
| `memory/core.md`（[memory-service.ts](../src/domain/memory/memory-service.ts)） | 旧版个人长期共识与静态规则 | **P2 已按单真相源退役**：`memoryService.enabled === true` 时 Supervisor（[chat-turn.ts](../src/runtime/sessions/chat-turn.ts)）与 Workstream（[workstream-context.ts](../src/runtime/workstreams/workstream-context.ts)）不再读取/注入 `core.md`；`PUT /api/memory/core` 返回 `409 CORE_MD_RETIRED`，`GET /api/memory/core` 返回 `{ content: '', retired: true, managedBy: 'kith-memory-service' }`，`MemoryService.writeCore()` 拒绝写入且 `MemoryGit` 停止跟踪 `core.md`；仅离线模式（`memoryService.enabled === false`）保留兼容 |
| `memory/inbox.md` | 临时草稿收集 | 归入待处理信息/通知流管理，确认内容才进入长期记忆 |
| `memory_docs` / `memory_fts` | 旧版 Markdown 全文索引 | **已于 SQLite v21 物理删除**（`drop_legacy_memory_fts_and_docs`） |
| `MemoryGit` | 工作区 Markdown 版本历史 | `memoryService.enabled === true` 时退出 `core.md` 个人记忆跟踪，仅维护 `memory/projects/*.md` 与 `lessons/` 等本地工作文档历史 |
| `memory/projects/*.md` | 工位定义、SOP、调度控制头与进展 | 彻底剥离出记忆模块，归属 `WorkstreamService`；同步进展时剥离高频调度控制头（`waitFor`、`controlRevision` 等） |
| `lessons`（[lesson-governance.ts](../src/domain/memory/lesson-governance.ts)、[lesson-selector.ts](../src/runtime/lesson-selector.ts)） | 工位策略试验、胜率/次数评估、自动淘汰与选择 | **完整留在 Kith 本地**作为执行策略治理模块；新增单调 `version` 列，在单事务内原子沉淀生命周期事件 |
| `constraint-compaction`（[constraint-compaction.ts](../src/runtime/constraint-compaction.ts)） | 活跃话题窗口内的短期约束解析、覆写与压缩 | **保留**，属于短期上下文连续性管理 |
| `scope_contexts`、`messages_fts` 与本地消息展开（[sqlite-chat-store.ts](../src/adapters/storage/sqlite-chat-store.ts)） | 热窗口摘要游标、90 天内离线查找与折叠消息展开（[context-budget.ts](../src/kernel/context-budget.ts)） | **保留**作为短期离线能力，避免记忆服务断线时连当前会话折叠消息都无法展开 |
| `tasks`、`missions`、`approvals`、`resource_locks`、`external_actions`、`pending_task_deliveries` | 任务状态机、审批、锁、外发台账与回执交付 | **保留在 Kith 本地 SQLite**，断线可用，重启以本地台账核对副作用 |

## 3. 主库里保存什么

### 3.1 稳定身份和时间线

- `owner_id` 代表用户本人，换电脑、改工位名、重装应用都不改变。
- `source_id` 标识数据来源（如某个 Kith 安装或另一套 Harness）。恢复同一来源时沿用，独立安装另行登记。
- `work_id` 是持久化 UUID（Kith 在 `workstreams` 表新增 `work_id`），`ws:<slug>` 仅作可变别名。
- `conversation_id` 对应稳定会话范围（如 Kith 的 `scope_id`），跨模型轮换沿用；每轮由运行时生成 `turn_id`，串联输入、派单与回复。

| 逻辑表 | 关键字段 | 约束 |
| --- | --- | --- |
| `events` | `event_id, owner_id, source_id, source_event_id, kind, actor, body, content_hash, occurred_at, occurred_tz, recorded_at, seq, deleted_at, metadata_json` | `(owner_id, source_id, source_event_id)` 唯一；正文只存允许留存的脱敏版本 |
| `event_context` | `event_id, owner_id, conversation_id, turn_id, origin_scope, origin_message_id, work_id, task_id, parent_task_id, mission_id, node_id, attempt` | 随事件按需保存；来源内 ID 带来源命名空间；缺失保持 `NULL` |
| `memories` | `memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, seq, source_event_ids_json, artifact_ids_json` | `status` 取 `active \| superseded \| withdrawn`；`superseded` 版本保留在 `memories_fts` 支持双时间 `as_of` 回溯，`withdrawn`/删除立即移出索引 |
| `relations` | `owner_id, from_kind, from_id, type, to_kind, to_id` | 显式类型避免多态外键歧义；支持派生、引用、证据、替代和镜像关系 |
| `pending_relations` | `owner_id, from_kind, from_id, type, target_source_id, target_source_event_id, expires_at, status` | 目标先于引用到达时按来源键暂存；到期未解出的引用标记 `expired` 并写入归档 `gaps.jsonl` |
| `artifacts` | `artifact_id, owner_id, digest, bytes, media_type, filename, category, status, deleted_at` | `category` 区分 `user_attachment \| deliverable \| ephemeral_ui`；按所有者和 SHA-256 去重并校验字节 |
| `changes` / `tombstones` | `owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash` / `owner_id, key_hash, target_kind, target_id, operation_id` | 独立 `tombstones` 表保存零明文不透明哈希，同时覆盖源事件、级联撤销的派生记忆与已清理附件 |
| `engine_state` | `owner_id, indexed_through, extracted_through, engine_status, updated_at` | 分离记录**索引追平游标**与**结构化抽取游标**（v0.3 新增） |
| `jobs` / `events_fts` / `memories_fts` | 可重建异步队列与 SQLite FTS5 虚拟表 | 归档 `snapshot.db` 时显式剔除，禁止膨胀与污染快照 |

**双时间与连续序号**：`occurred_at` 表示事情发生时间，`recorded_at` 表示主库收到时间；统一以 UTC 存储并保留原始已知时区。历史浏览按 `(occurred_at, event_id)` 排序，因果关系按显式引用判断。增量同步按每所有者的单调 `seq` 读取 `changes`：在 SQLite `BEGIN IMMEDIATE` 事务内递增 `owner_seq` 行，与数据一并提交。

### 3.2 证据、结论、适用范围与策略完整生命周期

- **事实与推断分离**：`basis` 区分 `user_explicit`、`verified_receipt`、`model_inferred`。模型候选默认仅作检索候选，确认或受控采纳后连同原文、来源 ID、适用范围和 `generator_version` 落入 `memories`。
- **范围与双时间修正**：纠错支持 `retroactive`（修订原有效区间）或生效日切换版本；`as_of` 回答「那天适用什么」，叠加 `known_at` 回答「那时我们知道什么」。
- **工位策略完整生命周期原子事件（v0.3 修正）**：Kith 在 `lessons` 表新增单调 `version` 列，把所有状态变更（含 `pickLessonToAutoRetire` 连带淘汰）与 `memory_outbox` 追加包进**同一个 SQLite `BEGIN IMMEDIATE` 事务**。来源键统一为 `playbook:<lesson_id>:v<version>`，单条原子事件携带 `transition_type`（`created | feedback | verified | pinned | revised | retired`）、前后状态、完整正文快照、胜率/试验次数依据及变更原因。
- **活跃 Worker 与历史教训物理隔离（v0.3 修正）**：仅靠 `historical_only: true` 标签不足以消除 LLM 指令串味。因此**活跃 Kith Worker（`work-scoped-reader`）的 `memory_recall`、`memory_timeline` 和 `memory_source`（含关联边过滤）默认全面拒绝 `playbook_*` 生命周期事件**（执行层唯一使用 Kith 本地 `selectScopedLessons` 与 `antipattern`）；`playbook_*` 事件仅在主管显式历史追问（`includePlaybookHistory: true`）或无本地策略表的新 Harness 接管时返回，并强制标注 `historical_only: true` 与 `lifecycleStatus`。

## 4. 写入链路、两段延迟与记忆生效分离

1. **本地事务提交**：Kith 在原业务 SQLite 事务内追加 `memory_outbox`。覆盖范围包括：[sqlite-chat-store.ts](../src/adapters/storage/sqlite-chat-store.ts)（须在 `last_insert_rowid()` 使用完毕后追加）、[sqlite-task-store.ts](../src/adapters/storage/sqlite-task-store.ts) 的 `createTaskInTx` / `finish` / `updateStatus`、[sqlite-mission-store.ts](../src/adapters/storage/sqlite-mission-store.ts) 的 `bindNodeTaskInTx` / `settleNodeAttempt` / `updateMissionStatus` / `cancelMissionAtomic`，以及 `lessons` 单事务生命周期变更。
   - **附件固定与隐私过滤**：入队时固定 `(rel_path, sha256, bytes, category)`（防 [sqlite-artifacts.ts](../src/adapters/storage/sqlite-artifacts.ts) 原地覆写）；**默认仅同步 `user_attachment` 与 `deliverable`**，服务端硬拒绝 `ephemeral_ui`（错误码 `EPHEMERAL_ARTIFACT_REJECTED`），防止登录二维码和临时截图永久归档。
   - **90 天冷归档护栏**：[sqlite-archive.ts](../src/adapters/storage/sqlite-archive.ts) 的 `archiveOlderThan` 在清理 `messages` 与 `tasks` 前必须检查 `NOT EXISTS (SELECT 1 FROM memory_outbox ...)`。
2. **后台 HTTP REST 投递**：先 `PUT /v1/blobs/{sha256}` 流式上传并校验原始字节，再 `POST /v1/sync/events` 批量投递，逐项确认后才清理本地 outbox。
3. **主库 SQLite 确认**：在单个 `BEGIN IMMEDIATE` 事务内写入事件、上下文、关系（或 `pending_relations`）、附件引用、`changes` 与 `jobs`。同键同内容返回 `deduplicated`；同键不同内容返回 `conflict` 且不破坏原记录；命中墓碑返回 `tombstoned` 拦截重放。
4. **两段延迟与生效分离（v0.3 核心补漏）**：用户刚用自然语言说「以后不要自动发布」时，存在两段不同延迟：
   - **第一段：显式修订/删除 → 旁挂索引更新（`indexed_through < committed_seq`）**：靠**主库版本校验门禁**（引擎返回候选一律回主库 SQLite 校验 `status/revision/valid_to/ACL`，立即丢弃旧版本）+ **FTS5 未索引尾部补查**（`seq > indexed_through`）闭环。
   - **第二段：原始事件 → 结构化 `memories` 抽取（`extracted_through < committed_seq`）**：此时旧结论 `M1` 在主库仍是 `active`，且后续无关闲聊可能挤掉近期窗口、任务查询词（如「处理这篇草稿」）也可能零词面重叠。因此主库在入库时为规则/禁令/决策句打上索引标记 `is_directive = 1`（见独立仓库 `kith-memory-service` 的 `src/directives.ts`）；召回时独立查询 `seq > extracted_through` 的未抽取指令事件（不会被任意数量无关闲聊挤出），同时对召回出的旧许可 `memories` 执行极性与主题冲突检测，冲突旧许可直接从 `items` 剔除并写入 `suppressedStaleMemoryIds`。
   - **第三层兜底**：Kith 本地的 `scope_contexts.constraints` 与最近原文窗口优先级始终高于远端召回背景。
5. **失败恢复与因果串联**：来源键采用 `message:<id>`、`task:<id>:created`、`task:<id>:receipt`、`playbook:<lesson_id>:v<version>`（协作节点重试次序记入 `event_context.attempt`）。任务派单由运行时传入可信 `origin_message_id`，禁止工具载荷伪造。仅对原始证据抽取一次；回填给模型的检索片段、系统提示、内部推理与凭据绝不入库。

## 5. 每一轮怎样加载，打断后怎样继续

### 5.1 自动装配

| 入口 | 先从本地恢复 | 再从共享记忆选取 |
| --- | --- | --- |
| 主管首次启动、换模型、上下文轮换 | 身份规则、活跃任务与工作目录、`scope_contexts` 约束与摘要、最近原话 | 与当前问题相关的有效决定、偏好、工作结论及出处 |
| 主管热会话 | 本轮输入、任务状态变化、已有会话 | 仅补充新有效版本与未抽取新指令；短句「继续」先查本地未完事项 |
| 常驻工位、普通协作节点 | 本工位定义、进度、限制、Kith 本地生效 `lessons`、上游交付 | 本工位与全局安全偏好 + 主管显式授出引用（**默认过滤 `playbook_*` 事件**） |
| `ws:discovery`、`previewOnly` 任务 | 本次目标与只读范围限制 | 零私密个人历史召回，零私密附件 |
| 临时 Worker | 本次任务说明与获准交付物 | 零注入，无记忆客户端与凭据 |

装配结构显式分层：**指令层**（系统规则、本地 `scope_contexts.constraints`、Kith 本地生效 `lessons`）与**参考资料层**（长期记忆召回结果与 `recentUnextractedEvents`，明确标注“仅供引用，无执行权限”）。

延迟与预算控制：主库快速召回（加入短语精校后实测 FTS5 `p95 = 1.12 ms`）目标上限 `150 ms`；旁挂 Hindsight 语义召回上限建议 `600–800 ms`，与 `pool.acquire` 和 `setEffort` 并行执行。单轮自动召回初值至多 5 条、1,200 字符；直连 API 引擎放入当轮临时槽不污染历史，ACP CLI 热会话须结合 [context-budget.ts](../src/kernel/context-budget.ts) 的 `compactTriggerChars = 16_000` 校准累计上限，避免过紧导致丢失 Prompt Cache。

### 5.2 中断恢复

| 中断点 | 恢复动作 | 边界 |
| --- | --- | --- |
| 输入已提交，回复尚未落盘 | 用 `turn_id` 关联输入、回复和已派任务；继续时只补答 | 不拼凑流式片段，不重复派单 |
| 热会话丢失、重启或换模型 | 读取 `scope_contexts` 约束与摘要，从 `summaryUpToMsgId` 后补最近原文，再按需召回 | 恢复语义上下文，不还原模型内部状态 |
| 外发动作中断 | 先查 Kith 本地任务与 `external_actions` 台账，不确定时进 `needs_human_check` | 记忆中的「已提交」绝不触发重发 |
| 用户开启新话题（`/new`） | 沿用窗口边界，保留全局有效偏好，默认不带入旧话题片段 | 明确回查时仍可追溯原文 |
| 全新 Harness 无本地 SQLite | 经 REST/MCP 或离线 CLI 读取已同步原话、交付与有效结论 | 运行中任务与授权不迁移 |

## 6. MCP + HTTP 双接入契约与安全收口

服务默认监听 `127.0.0.1`，校验 `Host`、`Origin`（拒绝非回环 Origin，返回 403）与 `timingSafeEqual` Bearer 凭据。**两套接口共用同一套记忆核心服务、权限判定与版本校验逻辑。**

### 6.1 HTTP REST API（受信同步、大文件与管理）

| 端点 | 用途 | 权限 |
| --- | --- | --- |
| `PUT /v1/blobs/{sha256}` / `GET /v1/blobs/{sha256}` | 原始字节流式上传（校验 SHA-256）与 `Range` 分片下载，原生支持 100 MiB 视频，零 Base64 JSON 膨胀 | 写限 `sync-writer`/`admin`；读按范围校验 |
| `POST /v1/sync/events` | 幂等批量写入事件、关系、附件引用（硬拒 `ephemeral_ui`）与策略生命周期事件，逐项确认 | 仅 `sync-writer`/`admin` |
| `GET /v1/sync/changes?after_seq=&limit=` | 按单调 `seq` 增量拉取变更及不透明删除游标 | 仅 `sync-writer`/`admin` |
| `GET /v1/constraints/active` | 查询当前生效的远端记忆动作限制（仅用于记忆侧召回抑制与诊断元数据，不参与 Kith 执行裁决） | `sync-writer`/`admin` |
| `POST /v1/admin/extract` | 手动触发未抽取事件的结构化抽取 | 仅 `admin` |
| `POST /v1/admin/rebuild-sidecar` | 异步并发安全重建旁挂 bank（进行中返回 `409 REBUILD_IN_PROGRESS`） | 仅 `admin` |
| `POST /v1/admin/export` / `POST /v1/admin/verify` | 触发 Online Backup 快照 + JSONL 规范归档与完整性校验 | 仅 `admin` |
| `GET /v1/health` | 返回 `datasetId`、`epoch`、`generationId`、`committedSeq`、`indexedThrough`、`extractedThrough`、`indexLagSeq`、`engineStatus`、`sidecar` 及脱敏 `cognition` 状态（`configured`/`mode`/`model`/`allowedSensitivities`） | 任意有效凭据 |
| `POST /v1/contexts/{open,attach,fork}` / `POST /v1/grants/revoke` | 管理 `MemoryContext`、`CaptureOwner` 声明与短时衰减委派凭据 `MemoryGrant`（`kms_g_*`），受 `generationId` 与父凭据 TTL 约束 | 受信 Host / 有效父凭据 |

### 6.2 无状态 MCP Streamable HTTP（面向 Agent）

仅暴露 Agent 所需工具，**`memory_append` 永不出现在任何 MCP 工具列表中**：

| 工具 | 要点 | 权限 |
| --- | --- | --- |
| `memory_recall` | 问题、工作提示、双时间（`as_of`/`known_at`）、预算与 `include_playbook_history` | 读角色 |
| `memory_timeline` | 仅按时间浏览（变更同步游标留在 REST） | 读角色 |
| `memory_source` | 读取获准原文、上下文、文本分片或附件元数据 | 每次重新校验范围 |
| `memory_reflect` | 融合主库召回与旁挂 `sidecar.recall` 候选生成带引用的推断摘要（`basis: 'model_inferred'`，`saved: false`） | `supervisor-reader`/`mutator`/`admin` |
| `memory_correct` | 目标 ID、预期版本、修订值、生效时间、`retroactive` | `mutator`/`admin` |
| `memory_forget` | 目标、删除范围、操作 ID（幂等） | `mutator`/`admin` |

**正常异步追赶与真实降级严格区分**：仅当旁挂引擎 `offline` / `quarantined` 或 `indexLagSeq > 2000` 超出尾部补查窗口时 `degraded: true`；常规异步延迟标记 `engineStatus: "lagging"`、`tailScanned: true`、`degraded: false`。

### 6.3 Kith 侧安全、网关路由与审批收口

对照 Kith 现有 [permission-policy.ts](../src/runtime/permission-policy.ts) 与 [mcp-manager.ts](../src/adapters/capabilities/mcp-manager.ts)，**禁止直接把记忆服务凭据挂进通用 `mcp.json`**。
- **内部代理工具分轨**：Kith 侧统一通过 [kith-mcp-server.ts](../src/adapters/capabilities/kith-mcp-server.ts)（`kith-core`）物理分轨：`/mcp/chat` 仅暴露只读工具；`/mcp/task` 将 `kith_memory_correct`、`kith_memory_forget` 声明为 `INTERNAL_TOOLS` 的 **`guarded`** 审批项，强制经过 `TaskApprovalGate`。
- **`mcp-gateway` 按角色/工位路由与透明委派代理**：配置 `memoryService.mcpGatewayUrl` 时，[memory-http-client.ts](../src/adapters/memory/memory-http-client.ts) 将静态角色 MCP 调用转发至 `agentgateway` Hub（`127.0.0.1:3000`）的 `/supervisor`、`/mutator`、`/work/<slug>`（使用 `GW_KEY_KITH_MEM_*` 凭据）；运行时短时委派凭据通过透明代理 **`/mcp/memory/delegated`** 透传 `kms_g_*` Bearer Token（未鉴权/伪造/网关 Key 均返回上游 `401`，网关 CEL 硬拒 `memory_forget` 并限制 2 MiB 请求体）；同步、Blob、健康、约束、委派与管理 REST API 继续直连 `127.0.0.1:3195`。模型传入的 `work_hint` 只能缩小、绝不能扩大授权范围。
- **HTTP 严格校验**：服务端对 `/mcp` 与 REST JSON 接口强制校验回环 `Host`/`Origin`（含端口合法性）及请求体为 JSON 对象，畸形或 `null` JSON 统一返回 `400 INVALID_JSON`。

### 6.4 P0–P2 冻结安全与边界设计

- **三级敏感度与隔离舱（Sensitivity + Compartment）**：事件、记忆与摘要统一按 **`public | private | sensitive`** 三级敏感度（兼容旧值 `work -> private`）与 `compartment`（`main` / `work_id` / `ws:<slug>` / `global`）治理。`sensitive` 内容默认不进入跨工位召回或外部云端认知抽取；认知引擎按 `trustZone`（`local | cloud`）与 `allowedSensitivities` 强制过滤出口，且健康检查绝不输出任何 API Key 或 Token。
- **Kith 独占本地执行策略（100% 本地裁决，SQLite v22）**：执行权限收紧与审批裁决的权威真相源 **100% 留在 Kith 本地 SQLite `local_execution_constraints`**（[sqlite-v22-schema.ts](../src/adapters/storage/sqlite-v22-schema.ts)、[local-constraint-store.ts](../src/runtime/memory/local-constraint-store.ts)、[local-tightening-parser.ts](../src/domain/permissions/local-tightening-parser.ts)）。用户原话中的收紧指令在 Chat Lane 同步落盘并立刻清空会话授权缓存（`approvalGate.clearGrants()`），仅人工显式撤销可解除。[memory-constraint-guard.ts](../src/runtime/memory/memory-constraint-guard.ts) 的执行门禁（`checkAction`）**仅评估本地 `local_execution_constraints`**；远端记忆服务中的约束**严格仅用于记忆服务内部抑制过期召回与诊断元数据，绝不改变 Kith 执行裁决（`allow`/`ask`/`deny`）**，外部 Harness 实时同步、历史导入、Worker 笔记、纠错或遗忘均无法翻转 Kith 本地执行判定，且跨远端代次恢复时本地策略始终即时生效。
- **`generationId` 恢复代次与防脑裂**：`kith-memory-service` 在 `/v1/health`、`/v1/sync/*`、`/v1/constraints/active` 与委派凭据中携带 `{ datasetId, epoch, generationId }`。[memory-sync-worker.ts](../src/runtime/memory/memory-sync-worker.ts) 在 `memory_sync_state` 持久化代次信息，同步时发送 `expectedGenerationId` / 查询代次校验，捕获 `409 EPOCH_MISMATCH` 及空代次恢复导致的 `committedSeq` 单调回退，自动清空召回与权限缓存、重置游标并重拉远端诊断快照，消除备份恢复后的静默脑裂，同时保持本地执行约束持续生效。
- **`MemoryContext` / `MemoryGrant` / `CaptureOwner` 委派链路（Fail-Closed）**：[memory-delegation-manager.ts](../src/runtime/memory/memory-delegation-manager.ts) 与 [memory-delegation-policy.ts](../src/runtime/memory/memory-delegation-policy.ts) 在 Chat 会话开启 Host 根上下文（声明 `CaptureOwner` 的 `captureStreamKey`）并挂载只读子凭据；后台任务按 `capabilityCeiling` fork 衰减子凭据（严格剔除 `memory_forget`、`memory_correct` 与 `sensitive`，可写工位仅授读工具 + `memory_record_event` 提议能力，拒绝 `ws:discovery` 与 `ephemeralWorker`，TTL 截断至父凭据剩余有效期，会话结束/异常必然撤销）。带父来源的任务（`parentGrantId`/`parentContextId`/`parentInvocationId` 或 `user_chat`/`subtask`）在父凭据撤销、过期、跨舱不匹配、代次变化或宿主重启丢失缓存时一律 **fail-closed**（`denied: true`，严禁回退调用 `/v1/contexts/open` 或挂载静态记忆 MCP，并同步阻断该任务的自动召回与 Kith 内部记忆读取工具）；仅无父来源的可信调度任务（`workstream_schedule`/`monitor`/`event_router`/`discovery`）可独立开启受限不可再委派上下文（`canDelegate: false, maxDepth: 0`）。非敏感溯源字段（`rootSessionId`/`contextId`/`invocationId`/`captureRole`）透传至任务与 `memory_outbox`（剥离载荷伪造的 `_memoryLineage`，DLP 屏蔽原始 `kms_g_*` 凭据）。
- **Managed Mode vs Strong Isolation（ACP 引擎隔离边界）**：[acp-managed-home.ts](../src/adapters/engines/acp/acp-managed-home.ts) 以 Harness 无关方式为每个 ACP 连接在 `workspace/runtime/acp-homes/<key>` 下构建隔离 `HOME`/`USERPROFILE`/`XDG_*` 目录，仅按预设白名单软链认证文件（不继承宿主 `~/.codex/config.toml`、`AGENTS.md` 或 `~/.gemini/config/mcp_config.json`），并递增 `PERSONAL_MEMORY_DEPTH` 防嵌套冲突。**诚实安全边界**：Managed Mode 防止配置/日志/凭据误继承并实现最小权限衰减；对抗恶意绝对路径读文件的 **Strong Isolation** 仍需依赖 OS 沙箱、容器或独立 OS 用户。
- **`core.md` 个人记忆彻底退役（P2）**：当 `memoryService.enabled === true` 时，`chat-turn.ts` 与 `workstream-context.ts` 不再读取或向 Prompt 注入 `core.md`；`PUT /api/memory/core` 返回 `409 CORE_MD_RETIRED`，`GET /api/memory/core` 返回 `{ content: '', retired: true, managedBy: 'kith-memory-service' }`，`GET /api/memory` 返回 `core: ''` 且标记 `coreRetired: true`；`MemoryService.writeCore()` 抛 `CoreMemoryRetiredError`，`MemoryGit` 停止跟踪 `core.md`（保留 `projects/*.md` 与 `lessons/` 版本管理）。当 `memoryService.enabled === false` 时保持原有独立离线行为。`scripts/stack-doctor.mjs` 同步巡检 `datasetId`/`epoch`/`generationId`/`committedSeq`、脱敏认知引擎状态以及 `/mcp/memory/delegated` 未鉴权 `401` 闭环。

## 7. 旁挂引擎、纠错与遗忘

### 7.1 第一套旁挂引擎：Hindsight v1.4.1（已实机部署验收）

现网旁挂运行 **Hindsight v1.4.1**（`127.0.0.1:8888`），底层使用 **`pgvector:pg17`** 与本地 **`harrier-oss-v1-0.6b`** 嵌入模型（经 `llama-swap` 暴露于 `127.0.0.1:8080`），完全由引擎侧管理，主服务不直接连接引擎库。适配器（独立仓库 `kith-memory-service` 的 `src/sidecar.ts`）对齐 Hindsight v1.4.1 HTTP API（`ingest`、`recall`、`reflect`、`remove`、`verifyRemoval`、`rebuildBank`），并落地以下混合召回与一致性机制：

- **语义阈值门控**：在无 `reranker` / `keyword` 信号时，仅放行 `scores.semantic >= 0.48`（`SIDECAR_MIN_SEMANTIC`）的候选，过滤无关中文查询的低相似噪声。
- **精确 FTS5 优先与正文去重**：SQLite FTS5 精确/尾部命中（`primary` / `tail_fts`）排在旁挂语义候选（`sidecar`）之前，并通过 `dedupRecallItems` 对规范化正文去重（保留较新同源记录），防止重复 `task.created` 挤占预算。
- **`memory_reflect` 旁挂候选**：`reflect()` 在本地合成前先拉取 `sidecar.recall` 候选并与主库召回结果统一做 ACL、双时间与约束校验。
- **多版本遗忘与并发重建安全**：修复多修订 `memory_forget` 删除顺序（级联清理无误报 quarantine）；`POST /v1/admin/rebuild-sidecar` 提供 `409 REBUILD_IN_PROGRESS` 互斥锁，并在重建收尾时保留并发入队的 `remove_event`/`remove_memory` 作业不跳过执行。
- **实测表现（`owner_default`，10 次 live `memory_recall`）**：**P50 `35.8 ms` / P95 `42.6 ms`**（远低于 `semanticTimeoutMs = 700 ms`）；无关查询返回 `0` 噪声；精确词 `"红线"` / `"Transparent"` / `"x-ops"` 均由 `primary` 精确置顶；`memory_forget` 与 `rebuild-sidecar` 端到端通过且 `engineStatus = "ok"`。

**当前诚实边界**：
- Hindsight 内置 BM25 不对 CJK 分词，精确中文术语检索依赖 SQLite 零扩展 CJK FTS5（配合 `matchesExactQueryTerms`）兜底。
- 当前 Hindsight 容器配置 `LLM_PROVIDER=none`，因此 `memory_reflect` 调用 `/reflect` 后会回退到本地证据合成并标注 `degraded: true`（主召回与 `engineStatus` 仍为 `ok`）。

### 7.2 修订、撤回、删除与灾备例外

1. **纠错**：检查 `expectedRevision` 乐观锁，追加新版本并置旧版 `superseded`；保留旧版 FTS 索引仅服务 `as_of` 历史回溯，当前查询立刻屏蔽旧版。
2. **停止引用**：置 `withdrawn` 并立即删除 FTS 索引，原对话保留供用户核查。
3. **删除来源**：沿 `mirrors`/`derived_from` 级联清理事件正文、将无剩余有效证据的派生记忆撤销、删除 FTS 记录、**将事件/派生记忆/已删除附件的不透明哈希全部写入 `tombstones` 表**，并在引用归零后物理删除磁盘 Blob。
4. **重放与旧包免疫**：写入时先查 `tombstones` 返回 `tombstoned` 拦截重放；恢复旧归档时合并独立导出的 `tombstones.jsonl`，阻止已删记录与附件复活。
5. **默认 fail-closed 恢复与 break-glass 灾备**：`importArchive` 与离线 CLI `import` **默认强制要求**独立保管的墓碑日志（缺失时拒绝恢复，错误码 `TOMBSTONE_LOG_REQUIRED`；传入不存在或非法文件严格报错 `TOMBSTONE_LOG_NOT_FOUND` / `TOMBSTONE_LOG_INVALID`）。若整盘灾难导致墓碑日志一并丢失，必须显式传入 `--break-glass-by` 与 `--break-glass-reason`，并写入 `audit_log`（`break_glass_restore`）。

## 8. Kith 改造切面、架构门禁与旧代码清理

Kith 的 [check-architecture.mjs](../scripts/check-architecture.mjs) 强制 `src/` 单文件 `<= 300` 行（独立仓库 `kith-memory-service` 自行维护同等的 `src/` 架构与行数门禁）。现有目标文件——[task-completion-coordinator.ts](../src/runtime/task-completion-coordinator.ts)、[internal-tool-handlers.ts](../src/runtime/internal-tool-handlers.ts)、[sqlite-migrations.ts](../src/adapters/storage/sqlite-migrations.ts)、[permission-policy.ts](../src/runtime/permission-policy.ts)、[memory-service.ts](../src/domain/memory/memory-service.ts)、[task-executors.ts](../src/runtime/task-executors.ts)、[chat-lane.ts](../src/runtime/chat-lane.ts)、[sqlite-mission-store.ts](../src/adapters/storage/sqlite-mission-store.ts)、[task-store-service.ts](../src/runtime/task-store-service.ts)——均已贴近上限，因此新逻辑拆入独立模块，现有文件只留极薄钩子：

| 拟新增/改造模块 | 职责 | 状态 |
| --- | --- | --- |
| [`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service)（`../kith-memory-service`） | 独立零依赖记忆服务：SQLite WAL + 零扩展中文 FTS5 + Blob + REST/MCP + `daemon.ts`（排他租约/外部墓碑备份）+ `auth-store.ts`（SHA-256 哈希 Token）+ `job-worker.ts`（单调游标/死信/旁挂隔离）+ `sidecar.ts`（Hindsight HTTP 适配器）+ 历史工作区导入器 + 离线 CLI | **已拆分并验证** |
| [memory-service-ports.ts](../src/contracts/memory-service-ports.ts) & [ports.ts](../src/contracts/ports.ts) | 最小读写、同步、附件固定、策略生命周期事件与 6 个 MCP 代理工具 Handler 端口（零依赖） | **已实现** |
| [sqlite-v20-schema.ts](../src/adapters/storage/sqlite-v20-schema.ts) + [sqlite-v22-schema.ts](../src/adapters/storage/sqlite-v22-schema.ts) + [sqlite-memory-outbox.ts](../src/adapters/storage/sqlite-memory-outbox.ts) + [sqlite-local-constraints.ts](../src/adapters/storage/sqlite-local-constraints.ts) + [sqlite-migrations.ts](../src/adapters/storage/sqlite-migrations.ts) | `messages.turn_id`、`tasks.origin_message_id`、`workstreams.work_id`、`lessons.version`、`memory_outbox`、`memory_sync_state`（含代次列）、`local_execution_constraints`；v21 删除旧 `memory_fts`/`memory_docs`；[sqlite-archive.ts](../src/adapters/storage/sqlite-archive.ts) 加 `outbox` 护栏 | **已实现** |
| [memory-http-client.ts](../src/adapters/memory/memory-http-client.ts) + [memory-delegation-client.ts](../src/adapters/memory/memory-delegation-client.ts) | REST 直连（同步、流式 Blob、游标、代次校验、约束、健康、委派上下文/凭据）与 MCP 网关按角色/工位路由，凭据走 `SecretsStore` | **已实现** |
| [memory-sync-worker.ts](../src/runtime/memory/memory-sync-worker.ts) + [memory-sync-lineage.ts](../src/runtime/memory/memory-sync-lineage.ts) | 后台批量投递、附件哈希校验、`generationId` 代次漂移与 `committedSeq` 回退检测、变更游标轮询 | **已实现** |
| [memory-recall-bridge.ts](../src/runtime/memory/memory-recall-bridge.ts) + [memory-constraint-guard.ts](../src/runtime/memory/memory-constraint-guard.ts) + [local-constraint-store.ts](../src/runtime/memory/local-constraint-store.ts) | 并行召回、指令/资料分层、100% 本地权威执行约束（远端约束仅用于记忆侧召回抑制与诊断，不参与 Kith 执行裁决） | **已实现** |
| [memory-delegation-manager.ts](../src/runtime/memory/memory-delegation-manager.ts) + [memory-delegation-policy.ts](../src/runtime/memory/memory-delegation-policy.ts) + [acp-managed-home.ts](../src/adapters/engines/acp/acp-managed-home.ts) | `MemoryContext`/`MemoryGrant`/`CaptureOwner` 生命周期与衰减委派、`/mcp/memory/delegated` 挂载、ACP Managed Home 隔离与 `PERSONAL_MEMORY_DEPTH` 嵌套计数 | **已实现** |
| [memory-tool-handlers.ts](../src/runtime/memory/memory-tool-handlers.ts) + [internal-tool-handlers.ts](../src/runtime/internal-tool-handlers.ts) | 6 个代理工具 Handler：按运行时 `ctx` 强制派生权限（`ws:discovery`/`ephemeralWorker`/`previewOnly`/`readOnly` 拒绝），`kith_memory_correct`/`kith_memory_forget` 强制走 `TaskApprovalGate`，透传可信 `originMessageId` 与 `memoryLineage` 并剥离伪造字段 | **已实现** |
| [web-routes-memory-service.ts](../src/adapters/channels/web-routes-memory-service.ts) + [web-routes-knowledge.ts](../src/adapters/channels/web-routes-knowledge.ts) + [memory-wiring.ts](../src/wiring/memory-wiring.ts) | `/api/memory/v2/*` 健康/时间线/原文/同步/纠错/遗忘；`memoryService.enabled === true` 下退役 `/api/memory/core`（`PUT` 返回 `409 CORE_MD_RETIRED`，`GET` 返回 `retired: true`）与 `main.ts` 组合根装配 | **已实现** |

### 旧代码清理清单（保留短期热库能力，仅删旧长期记忆）

- **已移除 / 已退役**：SQLite v21 物理删除 `memory_docs`/`memory_fts`，移除旧 `cutoverLegacyCore` 开关；P2 在 `memoryService.enabled === true` 时彻底停用 `core.md` 的 Prompt 注入、HTTP/工具写入、`MemoryService.writeCore()` 与 `MemoryGit` 跟踪（仅离线模式保留兼容）。
- **已剥离与边界明确**：`projects/*.md` 划归 `WorkstreamService`；`lessons` 保持为 Kith 本地工位策略模块并单事务原子沉淀；`inbox.md` 仅作临时草稿箱；`MemoryGit` 仅维护工作文档（`projects/*.md`、`lessons/`）。
- **保留**：`constraint-compaction`、`scope_contexts`、**90 天热库 `messages_fts` 与本地 `kith_context_expand`**（保障记忆服务断线时当前会话折叠消息仍可展开）。

## 9. 历史迁移、规范归档格式与 20 年独立验收

### 9.1 第一次导入 Kith

现有 [workspace-backup.ts](../src/adapters/storage/workspace-backup.ts) 仅导出部分配置和 Markdown，且冷库 `workspace/archive/YYYY-MM.db` 缺少 `origin_kind`、`parent_task_id`、`human_check_reason`、`stop_generation`、`capability_json`。附件引用分散在三处：`messages.artifact_path`、[chat-attachments.ts](../src/runtime/chat-attachments.ts) 与 [inline-media.ts](../src/adapters/storage/inline-media.ts) 生成的 `/api/artifacts?path=...`，以及 [mission-dispatch.ts](../src/runtime/mission-dispatch.ts) 提取的 `artifacts/missions/...`。导入前先启用 `memory_outbox`、以 Online Backup 冻结快照、只读扫描热库/冷库/正文/策略与附件（排除 `ephemeral_ui` 与越界路径），缺失项记入 `gaps.jsonl`。

### 9.2 规范归档格式与一致性导出顺序（v0.3 修正）

归档导出严格按三步执行，杜绝撕裂与可重建索引污染：
1. 调用 **SQLite Online Backup API**（`backup()`）生成冻结临时库 `frozen.db`（绝不直接拷贝运行中 `.db`）。
2. 从**同一份 `frozen.db`** 导出全部 UTF-8 JSONL 与 `blobs/`（保证相同 `snapshotSeq`）。
3. 在 `frozen.db` 副本上 `DROP TABLE` 剔除 `events_fts`、`memories_fts`、`jobs`，再执行 `VACUUM INTO 'snapshot.db'` 得到干净单文件只读镜像。

`manifest.json` 明确声明 **`canonicalSource: "jsonl"`**，且将 **`snapshot.db` 放入可选 `mirror` 字段而非强制 `files` 列表**：删除 `snapshot.db` 后，仅凭规范 JSONL + `blobs/` 仍可通过 `verifyArchive`（`ok: true, mirrorPresent: false`）并完整恢复；而当 `snapshot.db` 存在时，校验仍严格检查其 SHA-256、字节数、无可重建表以及记录数一致性：

```text
manifest.json        格式版本、canonicalSource="jsonl"、snapshotSeq、各表数量与全量 SHA-256
schema/schema-v1.json 版本与时间语义说明
identities.jsonl     所有者、来源、工作别名映射
events.jsonl         允许保留的原文、上下文与策略完整生命周期快照
memories.jsonl       已采纳结论与全部保留修订
relations.jsonl      显式类型化因果与证据关系
changes.jsonl        变更序号与不透明删除哈希
tombstones.jsonl     零明文墓碑集合（另可独立导出备份）
artifacts.jsonl      附件元数据、分类与摘要
blobs/               实际附件字节，按 SHA-256 寻址
gaps.jsonl           未能恢复的字段与过期未解引用
snapshot.db          已剔除 FTS5/jobs 的干净同 seq 只读镜像
```

### 9.3 最终独立验收（彻底移除 Kith、Hindsight 与 PostgreSQL）

| 替换动作 | 通过条件 |
| --- | --- |
| 换 Harness | 新端以同一 `owner_id`、新 `source_id` 接入 REST/MCP，直接找回 `E1`、`E2`、`E4`、`A1` 并继续读写 |
| 换引擎 | 丢弃 Hindsight/PG 后从主库快照重建，已采纳结论、证据 ID、撤回状态不变 |
| **彻底移除 Kith、Hindsight 与 PostgreSQL** | 仅凭归档包与独立仓库 `kith-memory-service` 的离线 CLI（`dist/cli.js`）执行 `verify`、`import`、`query`、`trace`，无需任何服务端或 LLM 即可校验完整性并读回历史与附件 |

## 10. 实施顺序与当前实测进度

| 阶段 | 状态 | 交付与验收指标 |
| --- | --- | --- |
| **1. 数据可带走** | **已实现并验证 ✅** | 独立仓库 [`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service) 18/18 自动化测试通过：§1 因果追溯、零扩展中文 FTS5（连续短语精校，`p50~0.6ms / p95~1.4ms`）、WAL 写入（单条 ~5k ev/s、批 ~18k ev/s）、100 次幂等重放、乱序 `pending_relations`、WAL 裸拷丢数据实证 vs Online Backup 保全、双往返归档、暂存目录发布防已删 Blob 残留 + 拒接非空非归档目录 + 检出未列出的多余 Blob、`gaps.jsonl` 恢复 `pending_relations`、删除 `snapshot.db` 仍可由 JSONL 恢复、默认 fail-closed 墓碑恢复 + `tombstoneCheckpointPath` 新鲜度校验、修订级/整条级墓碑级联删除、break-glass 审计恢复 |
| **2. Daemon、双接入与 Kith v20 同步** | **已实现并验证 ✅** | `daemon.ts` 排他租约与 `fsync` 外部墓碑备份及伴随 checkpoint、`AuthStore` SHA-256 哈希 Token、`server.ts` 回环 `Origin` 端口校验与后缀 `Range`、`job-worker.ts`（`indexedThrough` 与 `extractedThrough` 解耦、含 `dead` 死信封顶、`rebuildSidecarBank` 按 `snapshotSeq` 封闭）、Kith v20 schema、`memory_outbox`（`main` 与 `global` 隔离、关闭开关即停写停发、ack 后剔除正文避免热库膨胀）、`MemorySyncWorker`（逐项校验附件存在/大小/SHA-256，缺件仅阻塞对应事件并通过 `artifactDigests` 绑定事件-附件关系）、按变更操作选择性失效会话（普通 `event_added` 不重建 `Main` 会话）、`sqlite-archive.ts` 事务内复检、`lessons.version` 单事务原子淘汰、`MemoryHttpClient`（透传 `AbortSignal`）、规范对齐的历史工作区导入器、Web `/api/memory/v2/*` 与 `main.ts` 接线全部落地 |
| **3. 召回受约束、审批门禁与闭环 E2E** | **已实现并验证 ✅** | `constraints` 持久化动作限制表（Main 禁令脱敏传播至对应工位，同时压制过期结构化记忆、原始许可事件与 `recentUnextractedEvents` 尾窗，且索引推进后仍生效）、MCP `memory_recall` 已接入 `sidecar.recall` 候选通道、`MemoryRecallBridge` 优先注入生效动作限制、`kith_memory_correct`/`kith_memory_forget` 强制走 `TaskApprovalGate`、伪造 `_originMessageId` 剥离、跨工位/`main` 私有会话/`playbook_` 与 `playbook.`/`ws:discovery`/`ephemeralWorker` 隔离、第二独立 MCP 客户端与离线 CLI 全链路 E2E（[memory-e2e-closed-loop.test.mjs](../tests/memory-e2e-closed-loop.test.mjs)）通过 |
| **4. 实机 Hindsight v1.4.1 + PG + 本地嵌入验收** | **已实机部署并验证 ✅** | Hindsight v1.4.1（`127.0.0.1:8888`）+ `pgvector:pg17` + 本地 `harrier-oss-v1-0.6b`（`llama-swap` `127.0.0.1:8080`）上线运行；实测混合召回 **P50 `35.8 ms` / P95 `42.6 ms`**；落地 `SIDECAR_MIN_SEMANTIC = 0.48` 阈值门控、精确 FTS5 优先、正文去重、`memory_reflect` 旁挂候选、`POST /v1/admin/rebuild-sidecar`、多修订 `memory_forget` 顺序修复与并发重建防护 |
| **5. 旧表清理、网关路由与 Web v2 接线** | **已实现并验证 ✅** | SQLite v21 物理删除旧版 `memory_fts`/`memory_docs`，移除 `cutoverLegacyCore` 开关；`mcp-gateway` 按角色/工位路由记忆 MCP（REST 直连 `3195`）；Web `/api/memory/v2/*` 提供健康/时间线/原文/同步/纠错/遗忘能力；部署与 `launchd` 配置现由独立仓库 `kith-memory-service` 管理（Kith 本仓已移除历史切换脚本） |
| **6. P0–P2：本地执行策略、代次恢复、委派隔离与 `core.md` 退役** | **已实现并验证 ✅** | SQLite v22 落地 `local_execution_constraints`（Kith 独占 tighten-only 执行策略）与 `generationId` 代次恢复同步；落地 `MemoryContext`/`MemoryGrant`/`CaptureOwner` 衰减委派、`/mcp/memory/delegated` 透明代理与 ACP Managed Home 隔离（明确 Managed Mode vs Strong Isolation 边界）；完成 `memoryService.enabled === true` 下 `core.md` 全链路退役（[p2-core-md-cutover.test.mjs](../tests/p2-core-md-cutover.test.mjs)）并升级 `scripts/stack-doctor.mjs` 巡检代次、认知引擎状态与委派路由未鉴权 `401` |

**历史验证基线（拆仓前）**：在 `master` 提交 `0b75822`（含 `5a66cc8`）终验通过——Kith 核心 **`457/457`**、独立记忆服务 **`30/30`**（`0 P0 / 0 P1`），现网 `com.kith.memory`（`3195`）、`com.kith.agent`（`3190`）与 Hindsight（`8888`）运行健康且 `indexLagSeq = 0`；后续提交 `07dc565` 接入 `mcp-gateway` 并新增 `tests/mcp-gateway-integration.test.mjs`，随后已将记忆服务拆分为独立仓库 [`kith-memory-service`](https://github.com/f12336414-ship-it/kith-memory-service)（`../kith-memory-service`）。

**已知边界与待收口项**：
- Hindsight 容器当前运行 `LLM_PROVIDER=none`，因此 `memory_reflect` 调用 `/reflect` 会回退到本地证据合成并标注 `degraded: true`（不影响主召回或 `engineStatus: "ok"`）。
- Hindsight 内置 BM25 不对 CJK 分词，精确中文术语检索继续由 SQLite 零扩展 CJK FTS5 负责。
- `rebuildSidecarBank` 收尾阶段排除了并发 `remove_event`/`remove_memory` 作业的序号跳过，尚未排除 `regenerate_memory`（低频 P2 边界）。
- 独立恢复若仅传入「旧归档 + 较旧但结构合法的墓碑日志」且未提供伴随的 `tombstoneCheckpointPath` 新鲜度检查点，信息论上无法判定之后是否发生过删除；生产恢复必须同时保管并传入 `tombstones.external.jsonl.checkpoint.json`。
- `auth-store.ts` 当前按请求解析 `tokens.json`，单人本地场景无瓶颈，多并发场景后续可按 `mtime` 缓存。

运行监测指标：最老待同步事件延迟、失败隔离数、缺失附件数、`indexLagSeq`、`committedSeq - extractedThrough`、引擎隔离状态与待清理副本数。诊断日志默认仅记录计数、耗时、错误码与不含正文的追踪 ID。
