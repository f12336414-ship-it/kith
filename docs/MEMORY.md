# Kith 独立长期记忆系统设计

**设计草案 v0.2（复审修订）** · 现状基线 `192523f`（v0.1 提交 `cfee773`）· 本文描述拟议目标架构，尚未部署记忆服务。

**用户始终面对一个 Kith。** 未来几十年里，模型、检索引擎和 Kith 本身都可能被替换。即使原软件停止维护，用户仍应能查到原话、决定、工作依据和附件。

Kith 管理当下的会话与执行。独立服务保存可跨应用迁移的个人历史。每类数据只有一个负责修改的系统。

- **持久化**采用独立的 SQLite WAL 主库和按内容寻址的文件存储。FTS5 提供本地检索。长期归档以 JSONL 和附件原始字节为准。
- **接入**由 MCP 提供受控查询和变更，HTTP REST 承担后台同步、文件传输、增量恢复与管理。
- **Hindsight** 和它的 PostgreSQL 只参与异步索引、语义召回与可选综合。停用时基础读写、约束判定与归档仍工作。
- **Kith** 保留本地会话、工位、执行策略和审批。历史材料不授予执行权限。工位只使用本地生效的策略，长期记忆单向接收策略变更历史。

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

CSDN 工位通过主管派单时授出的具体引用读取 `E1` 和 `A1`。授权不延伸到 X 的其他记录。**短期记忆独立，长期记忆共享，读取按权限裁剪。**

| 记忆范围 | 短期记忆（会话窗口、摘要、活跃约束） | 长期记忆（时间线、事实、决定、成果、教训） |
| --- | --- | --- |
| Main 主管 | 独立 | 共享（按权限可读全量） |
| CSDN 工位 | 独立 | 共享写入。默认仅读本工位 + 全局安全偏好 |
| X 工位 | 独立 | 共享写入。默认仅读本工位 + 全局安全偏好 |
| 其他长期工位 | 独立 | 共享写入。跨工位证据由主管显式授出 |
| `ws:discovery` / `previewOnly` | 独立 | 零私密个人历史召回 |
| 临时 Worker | 独立（一次性） | 零注入、无记忆凭据 |

时间线按事件和因果关系组织历史。长期记忆保存证据及其结论。短期上下文只装配当前调用需要的材料，后台工作量增加时保持主对话预算固定。

## 2. 系统边界与依赖关系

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

建议使用独立仓库、进程和数据目录，以 TypeScript 和 Node.js 24 起步。主库用 `jobs` 管理可重试作业。Kith 只持有服务凭据。

### 2.1 SQLite 主库与备份边界

- 美国国会图书馆将 SQLite 列为[数据集优选保存格式之一](https://www.loc.gov/preservation/resources/rfs/data.html)。归档还须保存字段含义、版本和附件，以便离开原软件后解释记录。
- 所有 Harness 通过记忆服务写入。[WAL 模式](https://www.sqlite.org/wal.html)同时只允许一个写入者。使用短事务串行分配 `seq`，文件传输和模型推理放在事务外。吞吐、锁等待和积压用实际负载验证。
- 运行中的 `.db` 可能缺少已提交到 WAL 的记录。用 [Online Backup API](https://www.sqlite.org/backup.html) 或 [VACUUM INTO](https://www.sqlite.org/lang_vacuum.html) 生成一致性副本。日常灾备可以保存整库，便携归档按第 9.2 节从冻结副本生成。

### 2.2 Kith 现有模块的归属

| Kith 现有模块 | 实际职责 | 改造与清理方向 |
| --- | --- | --- |
| `memory/core.md`（[memory-service.ts](../src/domain/memory/memory-service.ts)） | 混放了个人长期共识与系统运行规则 | 长期共识一次性迁入独立记忆服务。系统运行规则保留在 Kith `prompts/`。迁移验收后删除旧 `core.md` 读写路径 |
| `memory/inbox.md` | 临时草稿收集 | 归入待处理信息/通知流管理，不再作为长期记忆文件。用户确认后的内容才写入长期记忆 |
| `memory_docs` / `memory_fts` | 旧版 Markdown 全文索引 | 检索切换至独立记忆服务后彻底移除旧表与重建逻辑 |
| `MemoryGit` | 旧版长期记忆版本历史 | 长期记忆版本管理迁出至主库版本链与 `changes`。仅按需保留工作文档版本管理 |
| `memory/projects/*.md` | 工位定义、SOP、调度控制头与进展 | 彻底剥离出记忆模块，归属 `WorkstreamService`。向长期记忆同步进展事件时剥离高频变动的控制头（`waitFor`、`controlRevision` 等） |
| `lessons`（[lesson-governance.ts](../src/domain/memory/lesson-governance.ts)、[lesson-selector.ts](../src/runtime/lesson-selector.ts)） | 工位策略试验、胜率/次数评估、自动淘汰与选择 | **完整留在 Kith 本地**作为执行策略治理模块，不拆正文到远端。完整生命周期事件单向沉淀至长期记忆（见第 3.3 节） |
| `constraint-compaction`（[constraint-compaction.ts](../src/runtime/constraint-compaction.ts)） | 活跃话题窗口内的短期约束解析、覆写与压缩 | **保留**，属于短期上下文连续性管理，不视为长期记忆 |
| `scope_contexts`、`messages_fts` 与本地上下文工具（[sqlite-chat-store.ts](../src/adapters/storage/sqlite-chat-store.ts)） | 摘要游标、话题起点、热库搜索与消息展开 | **保留**，服务不可用时仍能按权限检索与展开，见第 5.3 节 |
| `tasks`、`missions`、`approvals`、`resource_locks`、`external_actions`、`pending_task_deliveries` | 任务状态机、审批、锁、外发台账与回执交付 | **保留在 Kith 本地 SQLite**，断线可用，重启以本地台账核对副作用 |

## 3. 主库里保存什么

### 3.1 稳定身份和时间线

- `owner_id` 代表用户本人，换电脑、改工位名、重装应用都不改变。
- `source_id` 标识数据来源（如某个 Kith 安装或另一套 Harness）。恢复同一来源时沿用，独立安装另行登记。
- `work_id` 是持久化 UUID（Kith 在 `workstreams` 表新增 `work_id`），`ws:<slug>` 仅作可变别名。
- `conversation_id` 对应稳定会话范围（如 Kith 的 `scope_id`），跨模型轮换沿用。绝不使用轮换即变的临时模型 `session_id`。每轮由运行时生成 `turn_id`，串联输入、派单与回复。

所有跨表引用均校验同一 `owner_id`。各表按下列约束保存数据。

| 逻辑表 | 关键字段 | 约束 |
| --- | --- | --- |
| `events` | `event_id, owner_id, source_id, source_event_id, kind, actor, body, occurred_at, recorded_at, seq` | `(owner_id, source_id, source_event_id)` 唯一。正文只存允许留存的脱敏版本 |
| `event_context` | `event_id, owner_id, conversation_id, turn_id, origin_scope, origin_message_id, work_id, task_id, parent_task_id, mission_id, node_id, attempt` | 随事件按需保存。来源内 ID 带来源命名空间。缺失保持 `NULL` |
| `memories` | `memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at` | `status` 取 `active \| superseded \| withdrawn`。同一 `subject_key` 的修订单独保存新版本。`valid_from`/`valid_to` 左闭右开。`generator_version` 记录抽取器版本 |
| `relations` | `owner_id, from_kind, from_id, type, to_kind, to_id` | 显式类型避免多态外键歧义。支持派生、引用、证据、替代和镜像关系 |
| `pending_relations` | `owner_id, from_kind, from_id, type, target_source_id, target_source_event_id, expires_at` | 引用先于目标到达时按来源键暂存。到期未解出的引用转入缺失清单并写入归档 `gaps.jsonl` |
| `artifacts` | `artifact_id, owner_id, digest, bytes, media_type, filename, category, status` | `category` 区分 `user_attachment \| deliverable \| ephemeral_ui`。按所有者和 SHA-256 摘要去重并校验字节 |
| `changes` | `owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at` | 记录新增、修订、撤回与删除。删除标记仅存不透明 ID/哈希，不留明文 |
| `restriction_state` | `owner_id, event_id, applies_to, action, state, revision, seq` | 与用户事件关联的限制及待裁决状态，独立于检索和队列，用于屏蔽冲突信息。只能收紧执行权限 |
| `jobs` | `job_id, target_kind, target_id, revision, action, state, attempts, next_run_at, lease_until` | 仅引用目标。旁挂索引、重建和清理可重试，旧任务禁止覆盖新版本 |
| `events_fts` / `memories_fts` | SQLite FTS5 虚拟表 | 无旁挂引擎时提供基础全文检索，支持完全脱离 Hindsight 工作 |

**发生时间和记录时间分别保留。** `occurred_at` 表示事情发生时间，`recorded_at` 表示主库收到时间。统一以 UTC 存储并保留原始已知时区。历史浏览按 `(occurred_at, event_id)` 排序，因果关系按显式引用判断。增量同步按每所有者的单调 `seq` 读取 `changes`。在 SQLite `BEGIN IMMEDIATE` 写事务内递增该所有者的计数行，与业务数据一并提交，禁止用最大时间戳或普通自增列充当已提交进度。

### 3.2 证据、结论与适用范围

- **事实与推断分离。** `basis` 区分用户明确表述、可验证回执、模型推断。用户说「可以接受 PG」只能归纳「允许考虑 PostgreSQL」，不能推导「已部署」。模型候选默认仅作检索候选，经确认或受控采纳后才连同原文、来源 ID、适用范围和 `generator_version` 落入 `memories`。重复转述不增加证据权重。
- **范围与双时间修正。** 「这篇先别发」绑定当前任务。「以后 CSDN 稿子都先审」绑定该工位。仅明确跨工位偏好标为全局。纠正旧错修订原有效区间，改变偏好从生效日切换版本。`as_of` 回答「那天适用什么」，叠加 `known_at` 回答「那时我们知道什么」。

### 3.3 工位策略的版本与事务

Kith 本地 SQLite 拥有策略正文和执行状态。现有 [upsertLesson](../src/adapters/storage/sqlite-memory-store.ts) 会按 `(scope, summary)` 覆写正文。`applyLessonFeedbackAtomic` 已把任务反馈去重和单行更新放入事务。[替换和容量淘汰](../src/domain/memory/memory-service.ts) 涉及多行，需把它们和同步队列纳入同一次提交。

1. 给 `lessons` 增加单调 `version`。新记录从 1 开始，存量记录在迁移时固定为基线 v1，明确标为基线，不推测过去的试验。以稳定的 `lesson_id` 定位后续修订。
2. 存储适配器用 `BEGIN IMMEDIATE` 开启事务，先去重并读取当前版本，再通过传入的纯函数计算反馈、替换与 `pickLessonToAutoRetire` 的结果。同一事务写入所有受影响行、版本和 `memory_outbox`。版本不符则回滚并重读。复用反馈去重键 `(lesson_id, source_task_id)`，人工操作使用稳定请求 ID。已有反馈事务改为复用同一连接的事务内方法，[禁止嵌套 BEGIN](https://www.sqlite.org/lang_transaction.html)。失败全部回滚。Markdown 展示和通知只在提交后更新，失败可从本地表重建。
3. **每条发生实际变更的策略在同一操作内只增一次版本，写一条 `playbook_changed`。** 来源键为 `playbook:<lesson_id>:v<version>`。同次变更使用相同 `operation_id`，被连带淘汰的每条策略分别按自己的 ID 和版本入队。重复请求不加次数、不升版本、不重复投递。远端按版本重建顺序，标记缺版，迟到旧版不能覆盖新版。
4. 事件保存 `transition_type`（`created`、`feedback`、`verified`、`pinned`、`revised`、`retired`）、变更前后状态与置顶标志、脱敏后的完整正文快照、范围、`niche`、`task_id`、`outcome`、`trials/wins/fails`、原因和替代关系。胜率由次数计算，零次为未知。反馈同时触发转正时用 `feedback` 加 `trial → verified`，不再发第二条。`pinned` 是独立标志。普通时间线折叠连续反馈，详情保留每次事件。
5. 这些事件记录历史，仅允许经授权的显式回顾和接管审阅。远端修改历史不得直接改变 Kith 当前执行策略。执行隔离见第 5.1 节。

### 3.4 无 Hindsight 时的中文检索

[SQLite FTS5](https://www.sqlite.org/fts5.html) 的 `unicode61` 会把相连的中英文字符视作同一词元，`trigram` 的 `MATCH` 无法命中不足三个 Unicode 字符的子串。长期库不能沿用 Kith 热库只检查最近 512 条的短词回退。

- **写入。** 保留原文。Node.js 对索引副本做 NFKC 规范化、英文字母小写化，按字符类别断开 CJK 与拉丁字母和数字。连续 CJK 片段按 Unicode 码点生成单字和相邻双字，英文缩写、单词和数字保留完整词元。例 `上周X调研图` 产生 `上 周 上周 x 调 研 图 调研 研图`。以空格分隔后写入 `unicode61` 的 `events_fts` 和 `memories_fts`。基础索引和原记录同事务更新或撤销。
- **查询。** 对查询使用同一规范化版本。单字、双字和 `X`、`PG` 查完整词元，较长中文词取相邻双字交集，再回规范化原文校验连续性。例如 `调研图` 要求同时匹配 `调研` 和 `研图`，排除「调研报告，另附研图」。按需为至少三字符的子串查询增建 `trigram` 辅助索引。绑定参数并转义字面量，不把用户文本当 FTS 表达式。
- **过滤。** 「上周 X 的图」优先把上周按用户时区换算为时间范围，把 X 映射为获准工位或平台，图可匹配附件类型。无法解析时保留词元搜索。先按所有者、可见范围、有效期与使用目的筛选，再截取候选和排名。片段从已核验的原文生成。
- **可重建。** 记录分词规范版本和测试样例，版本切换时从原文重建。不依赖自定义原生扩展。单字高频命中仍有合并和排序成本，按真实数据测延迟、索引体积和命中率，不承诺固定复杂度。

## 4. 写入、规则生效与异步处理

### 4.1 从本地提交到服务确认

1. **本地事务提交。** Kith 在原业务 SQLite 事务内追加 `memory_outbox`（包含稳定的来源事件 ID、脱敏事件快照、附件清单与分类）。覆盖范围包括 [sqlite-chat-store.ts](../src/adapters/storage/sqlite-chat-store.ts) 的消息写入（须在现有 `last_insert_rowid()` 使用完毕之后追加）、[sqlite-task-store.ts](../src/adapters/storage/sqlite-task-store.ts) 的 `createTaskInTx` / `finish` / `updateStatus`、[sqlite-mission-store.ts](../src/adapters/storage/sqlite-mission-store.ts) 的 `bindNodeTaskInTx` / `settleNodeAttempt` / `updateMissionStatus` / `cancelMissionAtomic`，以及 `lessons` 生命周期变更。
   - **附件固定与隐私过滤。** 由于 `workspace/artifacts/` 允许原地覆写（[sqlite-artifacts.ts](../src/adapters/storage/sqlite-artifacts.ts)），入队时必须固定 `(rel_path, sha256, bytes, category)`，对可覆写的文件先复制到受控的不可变暂存区，按实际暂存字节校验。普通硬链接无法隔离原地覆写。上传成功且事件确认后释放引用，失败时保留重试。**默认仅同步 `user_attachment` 与 `deliverable`**。登录二维码、操作过程截图等 `ephemeral_ui` 与未获准调试日志不进入长期记忆与检索索引（文本正则 DLP 无法保护二进制图像隐私）。
   - **90 天冷归档护栏。** [sqlite-archive.ts](../src/adapters/storage/sqlite-archive.ts) 的 `archiveOlderThan` 必须在清理 `messages` 与 `tasks` 前同时检查 `NOT EXISTS (SELECT 1 FROM memory_outbox ...)`，防止用户关闭同步或断网期间冷归档搬走未确认数据。
2. **后台 HTTP REST 投递。** 受信同步进程按批读取 `memory_outbox`，先通过 `PUT /v1/blobs/{sha256}` 流式上传附件并校验摘要，再通过 `POST /v1/sync/events` 提交事件批次。对话与任务执行绝不等待网络或引擎抽取。
3. **主库 SQLite 确认。** 在单个 `BEGIN IMMEDIATE` 事务内写入 `events`、`event_context`、`relations`、`artifacts` 引用、`restriction_state`、基础 FTS、`changes`（分配连续 `seq`）及 `jobs`。同键同内容幂等返回原 ID。同键不同内容返回冲突并隔离告警。批次逐项确认后，Kith 才清理本地已确认的 `memory_outbox` 项。
4. **失败恢复与因果串联。** 网络超时按原来源键退避重试，崩溃后回收过期租约。来源键采用 `message:<id>`、`task:<id>:created`、`task:<id>:receipt`（Kith `tasks` 表无 `attempt` 列，重跑生成新 `task_id`。协作节点重试次序记入 `event_context.attempt`）。任务派单由运行时传入可信 `origin_message_id`，禁止工具载荷伪造。任务回执、工位镜像和主管汇报通过 `mirrors` / `derived_from` 指向同一证据，仅对原始证据抽取一次。回填给模型的检索片段、系统提示、内部推理与凭据绝不入库。

### 4.2 三个独立的处理进度

| 按所有者记录的游标 | 推进条件 | 能说明什么 |
| --- | --- | --- |
| `committed_seq` | 主库数据和 `changes` 同事务提交 | 服务已接收。客户端可清理对应投递项 |
| `extracted_through` | 截至该序号，每项都已完成抽取并登记冲突处理结果或待裁决状态，或明确无需抽取 | 用户原话已处理到哪里。待裁决的限制仍独立保存 |
| `indexed_through` | 截至该序号，当前引擎代次的索引更新或删除均已确认，或明确无需索引 | 哪些变化已覆盖到语义索引。未启用引擎时为 `null` |

两个后台游标各自只推进连续完成的前缀。失败、重试或乱序完成不能越过缺口，两者不假定先后顺序。抽取产生的新结论或修订也进入 `changes`，不得将派生记录反复当作用户输入抽取。主库独立维护待裁决状态，停掉 Hindsight 不影响限制生效。

### 4.3 用户改口后的执行约束

设 `M1` 为「CSDN 允许自动发布」。Main 收到 `E_new`「以后不要自动发布」。即使 `M1` 暂时仍为 `active`，工位下一轮只说「处理这篇草稿」也必须拦住自动发布。

1. **收到原话即登记。** Kith 在接受用户消息的本地事务内同时写消息、同步队列和待裁决记录，先于异步抽取和后续派单。仅处理来自受信用户入口的直接表述。引用的网页、转发内容和模型生成文本没有改权能力。`origin_scope` 表示从哪说，`applies_to` 表示约束谁。明确指向 CSDN 时绑定 `work_id`，明确全局时作用于全部工位。对象有歧义时暂停可能受影响的动作，等待澄清。
2. **执行端先收紧。** 运行时对直接禁令同步登记 `deny`，未排除影响的指令保持 `pending`。在本地 SQLite 持久化动作、范围、来源和修订。确认无关的普通输入不产生持久限制。`pending` 经明确裁决转入 `deny` 或解除待定，不能靠超时放行。派单、审批恢复、外发预留和真正执行前都重读当前限制。新限制使旧许可失效，排队或已运行的任务也须复核。遇到禁止、未裁决或无法核实适用限制时，只继续允许的只读和草稿步骤，暂停相应外发。
3. **跨范围传播。** 服务接收 `E_new` 时同步登记限制或待裁决状态。每次读取先按所有者、全局、工位、任务及动作查全部适用状态，与本地仍生效的限制合并。以稳定来源键去重，未同步的本地决定不能被旧响应覆盖。查 `seq > extracted_through` 中尚未处理的获准用户事件，不依赖关键词、语义相似度或话题窗口。未分类的用户指令不能因缺少标签漏检。工位只收到必要的限制摘要与可见引用，不转发 Main 私密原文。
4. **数量上限只管展示。** 可展示最近 10 条待抽取的相关用户表述。限制判定使用全部未决记录，包含更早的未决项。判定超时或读取不全时返回 `restrictions_complete: false` 并暂停受影响动作。对已完整计算限制但仅截短展示的响应，单独标记 `tail_truncated`。详情可通过有权限的历史查询分页查看。在裁决前屏蔽同一范围和动作的冲突结论。无法匹配具体对象时保守过滤相关类别。
5. **结论生效。** 明确修订或删除在主库提交时生效。自然语言改口完成判定后，在同一主库事务中写入新版本、使冲突旧版失效、更新限制状态并记入变更。未确认的推断不能单独解除限制。服务回执、抽取完成、换话题和重启均不能自动取消禁令。解除须有可信的新决定，仍需当前执行授权。
6. **最终校验。** 在交付结果前用当前主库复核候选及其来源的有效时间、版本、权限、限制与删除状态。`seq > indexed_through` 用主库 ID、时间和 FTS 补查，覆盖普通检索的索引延迟。旧会话已经带入冲突内容时使其失效并重新装配。

本地接受新限制与最终外发准入按同一动作范围串行裁决。准入时比较最新限制版本和审批绑定版本，过期则停止并重新检查。已经发往外部的请求只能核验结果。自然语言识别可能漏判，界面应展示识别出的适用范围，并提供直接停发入口。其他断线 Harness 无法预知尚未送达的改口。跨端执行需要可核实的最新限制，无法满足时暂停相关自动外发。任何历史许可、模型判断或纯提示词都不能替代执行端校验。

## 5. 每一轮怎样加载，打断后怎样继续

### 5.1 自动装配

由 Harness 在调用模型前自动执行检索，不把每轮必需回忆寄托于模型主动调用工具。

| 入口 | 先从本地恢复 | 再从共享记忆选取 |
| --- | --- | --- |
| 主管首次启动、换模型、上下文轮换 | 身份规则、活跃任务与工作目录、`scope_contexts` 约束与摘要、最近原话 | 与当前问题相关的有效决定、偏好、工作结论及出处 |
| 主管热会话 | 本轮输入、任务状态变化、已有会话 | 仅补充此前未注入的新有效版本。短句「继续」先查本地未完事项 |
| 工位与协作执行 | 当前工作定义、进度、动作限制、上游交付以及经本地筛选的策略 | 本工位事实、安全偏好和显式授出的跨工位材料。排除所有策略历史和派生内容 |
| `ws:discovery`、`previewOnly` 任务 | 本次目标与只读范围限制 | 零私密个人历史召回，零私密附件 |
| 临时 Worker | 本次任务说明与获准交付物 | 零注入，无记忆客户端与凭据 |

先取适用限制并确定权限与用途，再查精确 ID、时间、FTS5 和可选语义候选。按第 4.3 节核对来源与当前版本，最后去重、排序和裁剪。运行时独立执行权限检查。模型看到的当前指令与只供参考的历史材料分开传入。

**策略历史与执行隔离。** 读取用途由受信入口和任务身份确定，模型不得自行切换用途。授权检查先于任何原文返回。

| 用途 | 可读范围 |
| --- | --- |
| 执行任务，含 `workstream-step` 和 `mission-step` | 仅 [task-executors.ts](../src/runtime/task-executors.ts) 经 [selectScopedLessons](../src/runtime/lesson-selector.ts) 选入本地生效版本，沿用 `antipattern` 和 `cleanBaseline` 规则。没有匹配项时留空 |
| 普通自动召回 | 默认排除所有 `playbook_*`，包括已验证、已置顶、旧版、已淘汰和反馈。禁止通过语义摘要、关联证据、工具直读、上游转述或缓存重新带回策略正文 |
| 主管或用户明确追问策略沿革 | 授权的历史视图可读版本、依据和退役原因，标记 `historical_only: true`。投递给执行 Worker 时重新按执行权限过滤 |
| 新 Harness 接管且没有本地策略库 | 仅开放历史审阅。另经明确采纳才能生成本地策略，禁止从远端自动恢复执行权 |

过滤在服务端和 Kith 装配端都执行，覆盖 `memory_recall`、`memory_source`、`memory_timeline`、`memory_reflect`。派生材料继承策略来源限制，无法分离的混合摘要整条排除。缓存按身份、用途、工位和权限版本隔离。策略变更时重建已注入旧版的会话，执行前复核本地版本。

**延迟与预算。** 本地装配与检索并行。主库查询初始上限 150–200 ms。可选语义召回初始上限 600–800 ms，超时使用主库结果。每轮自动召回最多 5 条、合计 1,200 字符（含引用），允许零条。限制判定独立于材料预算。直连 API 使用当轮临时材料。ACP CLI 热会话按已注入版本去重，结合 [context-budget.ts](../src/kernel/context-budget.ts) 中 16,000 字符的压缩触发值校准累计预算。

### 5.2 中断恢复

| 中断点 | 恢复动作 | 边界 |
| --- | --- | --- |
| 输入已提交，回复尚未落盘 | 用 `turn_id` 关联输入、回复和已派任务。展示未完成状态，继续时只补答 | 不拼凑流式片段，不重复派单 |
| 热会话丢失、重启或换模型 | 读取 `scope_contexts` 约束与摘要，从 `summaryUpToMsgId` 后补最近原文，再按需召回 | 恢复语义上下文，不还原模型内部状态 |
| 外发动作中断 | 先查 Kith 本地任务与 `external_actions` 台账，不确定时进 `needs_human_check` | 记忆中的「已提交」绝不触发重发 |
| 用户开启新话题（`/new`） | 沿用窗口边界，保留全局有效偏好，默认不带入旧话题片段 | 明确回查时仍可追溯原文 |
| 全新 Harness 无本地 SQLite | 经 REST/MCP 拉取最近用户原话、答复、交付与有效结论 | 仅接续已同步内容。运行中任务与授权不迁移 |

### 5.3 断网和本地展开

- [context-budget.ts](../src/kernel/context-budget.ts) 折叠长消息后仍提示按 `msg_id` 调用 `kith_context_expand`。保留 [本地查找与展开](../src/runtime/chat-context-lookup.ts)。按消息 ID 展开优先查本地 `messages`、相邻消息和附件，校验范围、脱敏并支持分片，无需远程事件 ID。
- 90 天热库保留 `messages_fts` 和 `kith_context_search`。服务在线时，普通跨历史查询优先统一检索并合并未同步的本地结果，按来源键去重。关闭、断线或超时后，明确报告仅搜索本地热库。当前[短词回退](../src/adapters/storage/sqlite-chat-store.ts)默认检查最近 512 条候选，返回 `scannedBounded`，没有命中不能推断整段历史不存在。
- 本地查找仍检查权限和已知删除标记。远端明确拒绝、撤回或删除时禁止回退绕过。对已转入冷库且不在本地可用范围的记录，返回覆盖缺口或引导获准的 `memory_source` 展开。

## 6. MCP + HTTP 双接入契约与安全收口

服务默认监听 `127.0.0.1`，校验 `Host`、`Origin` 与调用凭据。远程接入必须走加密传输与独立授权。**两套接口共用同一套记忆核心服务、权限判定与版本校验逻辑。**

### 6.1 HTTP REST API（受信同步、大文件与管理）

| 端点 | 用途 | 权限 |
| --- | --- | --- |
| `PUT /v1/blobs/{sha256}` / `GET /v1/blobs/{sha256}` | 原始字节流式上传与 Range 下载（按 100 MiB 视频产物验收，不扩大聊天上传限额） | 写入限 `sync-writer`。读取按所有者与范围校验 |
| `POST /v1/sync/events` | 幂等批量写入事件、关系、附件引用与策略生命周期事件，逐项确认 | 仅 `sync-writer` |
| `GET /v1/sync/changes?after_seq=&limit=` | 按单调 `seq` 增量拉取变更及删除标记游标 | 仅 `sync-writer` / 管理端 |
| `POST /v1/admin/export` / `POST /v1/admin/verify` | 生成或校验规范归档，按需附带只读镜像（见第 9.2 节） | 仅管理端 |
| `GET /v1/health` | 返回 `committed_seq`、`extracted_through`、`indexed_through`、引擎状态、未决限制数与队列健康指标 | 本机健康检查 / 管理端 |

### 6.2 MCP Streamable HTTP（面向 Agent）

采用无状态 [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)（`sessionIdGenerator: undefined`），仅暴露下表中的工具。

| 工具 | 要点 | 权限 |
| --- | --- | --- |
| `memory_recall` | 问题、工作提示、时间范围（`as_of`/`known_at`）、条数与字符上限 | 只读 |
| `memory_timeline` | 仅时间浏览模式（变更同步游标留在 REST `GET /v1/sync/changes`） | 只读 |
| `memory_source` | 按事件/附件 ID 读取获准原文、上下文或文本分片 | 每次重新校验范围 |
| `memory_reflect` | 可选多证据综合判断，标注推断，默认不落库 | 仅主管只读，须经主库核验 |
| `memory_correct` | 目标 ID、预期版本、修订值、生效时间、依据 | `mutator`，须经审批或管理端 |
| `memory_forget` | 目标、删除范围、预期版本、操作 ID | `mutator`，须经审批或管理端 |

**返回示例。** 第 52 条变化是用户的发布禁令，主库已接收，尚未完成抽取。适用限制已独立核对，旧许可从候选中移除。

```json
{
  "items": [],
  "committed_seq": 52,
  "extracted_through": 51,
  "indexed_through": 49,
  "extraction_lag_seq": 1,
  "index_lag_seq": 3,
  "tail_scanned": true,
  "tail_truncated": false,
  "restrictions_complete": true,
  "restrictions": [{"action": "auto_publish", "state": "deny", "revision": 1}],
  "engine_status": "lagging",
  "degraded": false
}
```

`degraded` 表示本次查询所需能力是否缺失。处理落后、主库已补足且限制完整时可为 `false`。请求所依赖的引擎离线或隔离、补查范围不足、必要限制无法完整核对时返回 `true` 和原因。主动关闭引擎时报告 `disabled`，仅需基础查询时不算故障。`restrictions_complete` 只表示适用状态是否查全，不能据此推导执行许可。`pending` 仍须暂停相关副作用。

### 6.3 Kith 侧安全与审批

[permission-policy.ts](../src/runtime/permission-policy.ts) 会拒绝已识别的写操作，但对 [mcp-manager.ts](../src/adapters/capabilities/mcp-manager.ts) 挂载的外部 MCP，不能仅凭服务名判断自定义工具的写入语义。

1. **禁止直接把记忆服务挂进 `mcp.json`。** Kith 侧统一通过 [kith-mcp-server.ts](../src/adapters/capabilities/kith-mcp-server.ts)（`kith-core`）内部代理工具物理分轨——`/mcp/chat` 仅暴露只读工具。`/mcp/task` 暴露写/删工具，并在 `INTERNAL_TOOLS` 中将 `kith_memory_correct`、`kith_memory_forget` 明确声明为 **`guarded`** 审批项，强制经过 `TaskApprovalGate`。
2. **分角色最小凭据。** 记忆服务签发并校验分离凭据——`sync-writer`、`supervisor-reader`、`work-scoped-reader:<work_id>`、`mutator`，全部存放在 Kith `SecretsStore`，不进入提示词或日志。模型传入的 `work_hint` 只能缩小查询范围，不能越权扩大。
3. **外发前复核。** 将适用限制的版本绑定到当前动作。在 [TaskApprovalGate](../src/runtime/task-approval-gate.ts) 和 [外发预留](../src/runtime/external-action-guard.ts) 检查，实际提交前由受信执行入口再次核对。无法拦截最终提交的浏览器或外部工具，在受限期间只开放可证明只读的能力。审批恢复不能沿用旧版本的放行结果。

## 7. 旁挂引擎、纠错与遗忘

### 7.1 自托管 Hindsight

第一版只评估自托管 Hindsight。每位所有者一个逻辑记忆库，工位作为来源标签。其内部的 PostgreSQL（起测组合为 [pgvector](https://hindsight.ai/oss/developer/configuration)、[BGE-M3 + PGroonga](https://hindsight.ai/oss/developer/multilingual)）完全由引擎侧管理，主服务不直接连接引擎库。适配器仅需四个接口。

| 能力 | 约束 |
| --- | --- |
| `ingest` | 按来源事件或已采纳结论生成稳定 `document_id`，串行处理同文档修订（[Hindsight Retain](https://hindsight.ai/oss/developer/api/retain)） |
| `recall` | 调用 [Hindsight Recall](https://hindsight.ai/oss/developer/api/recall) 获取候选，**强制经主库 SQLite 校验有效性、撤回状态与权限** |
| `reflect` | 若引擎无法保证仅访问调用者有权资料，则改由主库返回核验后的材料供主管自行总结 |
| `remove` | 调用[按文档删除](https://hindsight.ai/oss/developer/api/documents)并跟踪清理状态 |

在第 4 阶段启用前，必须实测 Hindsight 的按文档删除是否会彻底清理跨文档聚合生成的派生观察/实体画像。若出现残留或验证失败，必须支持将引擎隔离出检索与综合，并能从主库快照按 bank 重建新索引。

抽取与综合默认使用获准的本地模型。若接入外部模型提供商，需单独配置允许发送的数据范围。只有中文回放基准证明召回命中率显著高于主库 FTS5 且延迟、资源成本可接受时，才默认启用。

### 7.2 修订、撤回、删除与灾备例外

1. **纠错。** 校验预期版本，在主库追加新 `revision` 并置旧版本为 `superseded`。旧版本立刻退出当前召回，不等待旁挂引擎更新。原始证据保留，索引重建时以最新有效修订为准。
2. **停止引用。** 立即在主库置 `withdrawn` 隐藏结论，原对话保留供用户主动核查。
3. **删除来源。** 计算受影响的事件、镜像、结论、附件和缓存。主库事务先撤销可见性并写入仅含不透明 ID/哈希的删除标记（阻断队列重放与旧导入包复活），清除正文与派生文本，文件最后一个合法引用消失后清理字节。
4. **传播与核验。** 客户端按 `GET /v1/sync/changes` 游标失效本地缓存、重建受影响摘要并轮换已注入旧内容的热会话。引擎清理未完成核验前，暂停该引擎参与相关检索。
5. **报告边界与 break-glass 灾备。** 分别报告「已停止召回」「在线副本已清理」「离线/历史副本待处理」。正常恢复旧备份前必须先合并独立保管的最新删除记录。**若遭遇整盘灾难导致独立删除记录一并丢失**，提供需人工明确确认并记录审计日志的 break-glass 恢复模式，避免个人历史被永久锁死。

## 8. Kith 改造切面、架构门禁与旧代码清理

Kith 的 [check-architecture.mjs](../scripts/check-architecture.mjs) 强制单文件 `<= 300` 行。现有目标文件——[task-completion-coordinator.ts](../src/runtime/task-completion-coordinator.ts)（300）、[internal-tool-handlers.ts](../src/runtime/internal-tool-handlers.ts)（300）、[sqlite-migrations.ts](../src/adapters/storage/sqlite-migrations.ts)（299）、[permission-policy.ts](../src/runtime/permission-policy.ts)（299）、[memory-service.ts](../src/domain/memory/memory-service.ts)（297）、[task-executors.ts](../src/runtime/task-executors.ts)（294）、[chat-lane.ts](../src/runtime/chat-lane.ts)（290）、[sqlite-mission-store.ts](../src/adapters/storage/sqlite-mission-store.ts)（289）、[task-store-service.ts](../src/runtime/task-store-service.ts)（287）——均已贴近上限，新增逻辑放在独立模块，现有文件只调用必要的接口。

| 拟新增/改造模块 | 职责 |
| --- | --- |
| `src/contracts/memory-service-ports.ts` | 最小读写、同步、附件固定与策略生命周期事件端口（零依赖） |
| `src/adapters/storage/sqlite-v20-schema.ts` + `sqlite-memory-outbox.ts` | 新增 `messages.turn_id`、`tasks.origin_message_id`、`workstreams.work_id`、`lessons.version`、`memory_outbox` 和按作用域、动作索引的本地限制表。在 [sqlite-archive.ts](../src/adapters/storage/sqlite-archive.ts) 加 `outbox` 护栏 |
| `src/adapters/memory/memory-http-client.ts` | REST（同步、流式 Blob、游标）与 MCP 客户端，凭据走 `SecretsStore` |
| `src/runtime/memory-sync-worker.ts` | 只投递已提交的事件及附件，核对摘要、处理确认和重试。禁止事后从当前策略推测历史 |
| `src/runtime/memory-recall-bridge.ts` | 按轮次装配、用途过滤、待抽取事件和限制合并、本地降级与热会话失效 |
| `src/adapters/storage/sqlite-playbooks.ts` | 在本地单事务中持久化策略版本、反馈去重、连带淘汰及对应的 outbox 项，覆盖人工、任务和协作转正入口 |
| `src/runtime/` 对话入口和执行检查 | 接受用户消息时登记本地限制，发布前按最新限制复核权限。普通记忆读取不能改变授权 |
| `src/domain/workstreams/workstream-playbooks.ts` | 承接现有 [lesson-governance.ts](../src/domain/memory/lesson-governance.ts)，彻底与个人长期记忆解耦 |
| [web-routes-knowledge.ts](../src/adapters/channels/web-routes-knowledge.ts) | 重构为时间线、记忆修订/遗忘、同步健康与工位策略管理接口 |

所有装配仅发生在 [src/main.ts](../src/main.ts)。Kith 仓库不引入 PostgreSQL、Hindsight 或独立向量库 SDK。

### 旧代码清理清单（迁移验证通过后立即执行）

- 移除 `core.md`、`inbox.md` 的旧长期记忆读写入口与 `kith_memory_save(core/inbox)`。运行规则迁入 `prompts/`，草稿箱迁入待处理信息模块。
- 移除 `memory_docs`、`memory_fts` 及启动全量重建逻辑。
- 移除长期记忆对 `MemoryGit` 的依赖和旧版 `kith_memory_search`。工作文档的版本管理独立保留。
- **明确保留** `messages`、`messages_fts`、`scope_contexts`、`constraint-compaction`、`kith_context_search`、`kith_context_expand` 及其本地附件读取路径。`memory_source` 负责远端溯源，不替代热窗口展开。
- `projects/*.md` 的读写与版本管理彻底归入 `WorkstreamService`，不再经过 `MemoryService`。

## 9. 历史迁移、一致性快照与 20 年可携带归档

### 9.1 第一次导入 Kith

现有 [workspace-backup.ts](../src/adapters/storage/workspace-backup.ts) 仅导出部分配置和 Markdown，且冷库 `workspace/archive/YYYY-MM.db` 中的 `tasks` 表缺少热库的 `origin_kind`、`parent_task_id`、`human_check_reason`、`stop_generation`、`capability_json` 列。附件引用分散在 `messages.artifact_path`、[chat-attachments.ts](../src/runtime/chat-attachments.ts) 与 [inline-media.ts](../src/adapters/storage/inline-media.ts) 生成的 `/api/artifacts?path=...` 链接，以及 [mission-dispatch.ts](../src/runtime/mission-dispatch.ts) 从输出提取的 `artifacts/missions/...` 路径。

1. 启用 `memory_outbox` 并登记 `source_id`。先暂停冷归档和文件清理，再用 SQLite Online Backup 取得热库快照并固定月库和附件清单。固定完成后恢复维护任务。
2. 只读扫描热库、`workspace/archive/YYYY-MM.db`、`core.md`、`inbox.md`、`projects/*.md`（仅正文，剥离调度控制头）、`lessons` 及上述三处附件引用。只迁入 `core.md` 中的个人共识和已确认的草稿，排除 `ephemeral_ui` 与越界路径。
3. 与实时写入共用相同来源键去重。缺失字段标为 `NULL`，缺失附件保留引用并记入 `gaps.jsonl`，按月统计原始数、去重数、排除数、缺失数和失败原因。
4. 追平增量并核对附件摘要，只读对比新旧检索结果后切换自动注入并执行第 8 节旧代码清理。

### 9.2 独立可读的可携带归档格式

**唯一恢复依据为 `*.jsonl` 和 `blobs/`。** `manifest.json` 的 `canonical` 声明这两类数据，`snapshot.db` 仅为可选只读镜像。归档工具无需启动 Kith、Hindsight、PostgreSQL 或 LLM。

1. **冻结一次。** 导出前为该所有者暂缓附件回收，用 SQLite 在线备份或 `VACUUM INTO` 生成临时整库。成功关闭并只读重开，从该副本取得快照序号 `S`、关联关系和文件清单。固定引用的不可变字节后可恢复其他文件的回收。后续导出不再从运行库取业务行。临时库可能包含作业、索引、其他所有者数据，禁止打包。
2. **生成规范数据。** 从冻结副本按所有者和允许字段导出，逐表按稳定主键排序。按格式版本定义字段顺序、空值、时间和数字编码，64 位序号用十进制字符串避免精度损失。以 UTF-8、LF、每行一个 JSON 对象写出，为每份文件计算行数、字节数和 SHA-256。依清单复制附件，校验字节数和摘要。
3. **按需生成镜像。** 从上述规范数据新建纯数据表的 `snapshot.db`，采用普通 SQLite 表和只读打开方式。禁止复制运行库充当镜像。排除 `events_fts`、`memories_fts`、所有 FTS 影子表、`jobs`、队列、执行授权和凭据。镜像记录同一 `S`。按上述规则将每张表重导为逻辑行，逐表比较行数与规范数据摘要，同时单独校验镜像文件摘要。
4. **验证再发布。** 校验关系、附件、删除标记、序号与覆盖范围。并发写入 `S+1` 留待下次导出。写好清单后，把最终删除检查与发布纳入同一写入者的串行操作。若有新删除影响本包，作废在建包并重新冻结。否则原子发布，失败不得留下可被当成完整备份的半包。无论成功或失败都要释放文件引用、回收临时副本。

清单节选给出恢复角色和快照点。每个实际文件的校验值另记在清单的 `files` 中。

```json
{
  "schema_version": 1,
  "snapshot_seq": "52",
  "canonical": ["*.jsonl", "blobs/"],
  "mirror": {"path": "snapshot.db", "role": "read_only", "snapshot_seq": "52", "required": false}
}
```

归档目录如下。

```text
snapshot.db          可选，只读镜像。由同一批规范数据生成
manifest.json        canonical、格式和分词版本、所有者、快照序号、覆盖范围、文件清单及校验值
schema/              各版本 JSON Schema、字段字典、SQLite 表结构说明与时间语义
identities.jsonl     所有者、来源、会话、工作与别名映射（UTF-8）
events.jsonl         允许保留的原文、角色与事件上下文（含策略完整生命周期快照）
memories.jsonl       已采纳结论与全部保留修订
relations.jsonl      证据、派单、引用、镜像、替代关系及尚未解析的引用
restrictions.jsonl   仍适用的限制、待裁决记录和来源，不含正向授权
changes.jsonl        变更及不透明删除标记
artifacts.jsonl      附件元数据、分类、状态与内容摘要
blobs/               实际附件字节，按 SHA-256 寻址
gaps.jsonl           未能恢复的字段、缺失附件、过期未解引用与未同步范围
```

**恢复顺序。** 先验证清单和规范数据。镜像缺失可省略，镜像损坏或与规范数据不一致时隔离镜像并报告，验证规范数据后可重建。规范数据校验失败则停止正常恢复，不能拿镜像静默补齐。对已知的历史缺件报告 `gaps.jsonl`，新丢失或损坏的文件视为校验失败。

在隔离环境先合并最新独立删除记录，再按稳定 ID 导入未删除的规范数据。重建待处理项、限制、FTS 和可选语义索引，禁止重放真实任务、历史审批或外发。若新删除使恢复结果少于 `S`，单列被抑制的对象数和依据。缺少删除记录时遵守第 7.2 节的灾备流程。

每次格式升级提供离线读取或升级工具。建议每日制作灾备副本并异地加密保存，密钥独立保管。每季度用无镜像的规范包在空环境演练恢复。

### 9.3 三种替换验收

| 操作 | 路径 | 通过条件 |
| --- | --- | --- |
| 换 Harness | 旧端排空队列核对 `seq`，新端以同一 `owner_id`、新 `source_id` 接入 MCP/REST | 无需复制本地库即可查到 `E1`、`E2`、`E4`、`A1` 并继续读写 |
| 换引擎 | 丢弃旧 Hindsight/PG，从主库快照重建新引擎索引并重放增量变更 | 已采纳结论、证据 ID、撤回状态不变。停引擎时原文与基础检索立即可用 |
| **彻底移除 Kith、Hindsight 与 PostgreSQL** | 在全新空环境只使用规范 JSONL、附件、清单和离线工具，不依赖 `snapshot.db` | 无需启动 Kith、Hindsight、PostgreSQL 或 LLM，仍可读取、检索、核验版本、因果关系、策略演化历史及全部附件字节 |

## 10. 实施顺序与验收

| 阶段 | 交付 | 进入下一阶段前必须通过的演练 |
| --- | --- | --- |
| 1. 数据可带走 | SQLite WAL + FTS5 主库、内容寻址文件存储、Online Backup 快照、JSONL 导入导出、修订与遗忘（零 Kith/Hindsight/PG 依赖） | 第 1 节样本空库往返两次，ID、关系与附件摘要一致。篡改 1 字节可检出。验证直接拷 `.db` 与在线备份的差异。压测单写入者批事务吞吐 |
| 2. 双接入与可恢复同步 | REST（流式大文件/同步/游标）、无状态 MCP、`kith-core` 内部代理与 `guarded` 审批、Kith `memory_outbox` + 冷归档护栏、历史导入与策略生命周期事件 | 同批重放 100 次仅存一份。断网、丢回包、100 MiB 视频、跨 90 天归档、重启后均能对账。`ephemeral_ui` 零入库。只补汇报不重复外发 |
| 3. 召回受约束与旧路径清理 | 限制裁决、抽取与索引分别补查、执行与历史隔离、本地展开、按第 8 节清理旧路径 | 后台 100 步不挤占主对话。修订刚落主库（模拟引擎滞后）不再命中旧值。淘汰策略仅作历史教训、零指令注入。`ws:discovery` 与临时 Worker 返回零私密记录。通过 `npm run check:arch` / `typecheck` / `test` |
| 4. 评估旁挂引擎（Hindsight） | 独立 PG + Hindsight 适配器、中文回放集、删除清理派生内容 POC、降级开关 | 验证 `DELETE /documents/{id}` 是否清除派生观察。对比 FTS5 的 Top-5 证据命中率、误引率、p95 延迟与资源成本。停引擎后主服务正常可用且 `degraded` 语义准确 |
| 5. 20 年独立迁移与灾备验收 | 第二套 Harness 对接、离线归档恢复与 break-glass 灾备流程 | **完全移除 Hindsight、PostgreSQL 和 Kith** 后独立完成读取、检索、校验与空环境迁移。删除后重导旧包、重放离线队列、重建索引，被删内容均不可读 |

### 10.1 复审验收用例

以下是实现后须通过的场景，设计稿中的示例不代表服务已通过验收。

| 优先级 | 故障或输入 | 预期结果 |
| --- | --- | --- |
| P0 | Main 说「以后不要自动发布」，主库确认并清空 outbox，暂停抽取，追加 11 条无关消息。CSDN 工位收到「处理这篇草稿」 | 即使 `M1` 仍为 `active`、关键词无重叠、最近 10 条无禁令，也不能注入旧许可。重启或旧审批恢复后仍只做草稿。无法核实限制时外发次数为零 |
| P0 | 抽取第 52 条失败且第 53 条已完成，索引也落后。随后显式修订或删除旧版 | 抽取游标停在缺口前，索引游标独立。显式变更立即过滤旧版，正常落后与真实降级可区分 |
| P0 | 冻结后继续写入、并发删除、移除镜像、修改镜像一行、破坏规范文件 | 同次输出只有一个快照点。删除涉及在建包时重取快照。无镜像可恢复，镜像不一致可检出，规范文件损坏拒绝恢复。检查镜像无 FTS 与作业表 |
| P1 | 关闭引擎，在最近 512 条以外检索「调研」「出处」「图」「X」「PG」和「调研图」 | 命中对应证据并排除字对分散的误命中及未授权资料。从原文重建后结果一致 |
| P1 | 反馈同时触发转正，一次写入连带淘汰两条。分别在更新后、入队中、提交丢回包时中断 | 未提交全部回滚，已提交重试不重复计次。一次反馈一条事件，写入与两条淘汰共三条事件，版本各增一次 |
| P1 | 本地启用 v2，远端有 v1、v2、退役事件、含旧步骤的派生摘要。分别运行两类 Worker、主管历史查询和新 Harness 接管 | 执行提示中远端策略正文为零。本地 v2 按当前规则选择。授权审阅可追溯 v1，接管后不会自动执行 |
| P2 | 折叠五分钟前的长回复，停用服务并重启 Kith | 可在本地搜索，按 `msg_id` 展开原文及本地附件。越权或已删除内容不可读，超出扫描范围明确提示 |

监测待同步时间、未决限制数、失败隔离数、缺失附件、`extraction_lag_seq`、`index_lag_seq`、引擎隔离状态、检索超时率及待清理副本数。诊断日志只记录计数、耗时、错误码和不含正文的追踪 ID。

**首个里程碑**仅实现第 1 阶段，用合成对话、工作回执、策略生命周期事件和附件跑通 SQLite Online Backup 快照、FTS5 检索、纠错、遗忘与 JSONL 离线往返恢复。验收通过后再接入真实 Kith 工作区。
