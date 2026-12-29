# Kith

**一个围绕人的目标持续工作的个人 AI 伙伴运行时（Goal-centered Personal AI Harness）。**

从一个连续对话入口接收需求，在后台规划、装配能力、调度 Worker、协作执行、核实结果，并沉淀可追溯的记忆。Kith 不只是大模型或 ACP 客户端的聊天界面，也不要求用户亲自编排每个工具调用和执行步骤。

新版以 **目标、执行、工位和授权各自独立** 为核心。用户关心目标能否真正完成，Harness 负责管理执行过程；不以减少审批为代价放弃安全边界，也不把模型说“完成了”当作外部世界已经完成。

## 核心机制

### 1. 以目标驱动执行，而不是以 Worker 驱动任务

```mermaid
flowchart TD
    U[用户 · 连续对话] --> G[Goal · 目标 / 约束 / 验收标准]
    G --> O[手动 / 定时 / 事件触发]
    O --> P[规划器 · 生成有依赖关系的任务计划]
    P --> R[Run · 一次目标执行]
    R --> T1[Task A]
    R --> T2[Task B]
    T1 --> S[确定性调度器]
    T2 --> S
    S --> W[Worker 能力注册中心]
    K[Skill 池] --> W
    M[MCP 网关与受控工具] --> W
    W --> A[Attempt · 固定版本与执行环境]
    A --> E[产物 / 回执 / 停止证据]
    E --> V[独立验收]
    V --> R
    V --> U
```

| 对象 | 职责 |
| --- | --- |
| **Goal** | 保存目标、验收标准、约束、授权引用以及触发规则；分为一次性和长期目标 |
| **Run** | 目标的一次执行，冻结对应目标版本、触发范围和任务计划，并记录整体结果 |
| **Task** | 最小独立调度单元，描述所需能力、依赖、验收条件和声明的输入/输出 |
| **Attempt** | Worker 的一次尝试，记录模型与能力版本、执行租约、检查点、产物和实际停止证据 |
| **Worker** | 独立可复用的执行资源，注册具体可用能力，不拥有目标权限或最终验收权 |

- **临时任务**：一次性委托，可由一个或多个 Worker 协作完成。
- **长期任务**：支持手动、间隔、每日触发，以及已实现的受控新邮件事件触发。触发实例持久化、去重，并按各自范围执行。
- **确定性调度**：规划和独立验收使用受预算约束的模型调用，调度器按依赖关系、能力注册、可用资源和当前授权派工。Worker 可提出有边界的只读协作请求，由调度器安排接力，而不是自行扩展权限或任意改写任务图。
- **共享工作数据**：同一次 Run 的下游只读取已声明、已验收的上游产物，并保留来源和版本；不是让所有 Worker 任意共享本地文件。

### 2. Worker 注册中心与能力池

Skills 和 MCP 是独立的全局能力资产，Worker 根据角色和任务需要绑定经过核实的能力版本，再向注册中心登记实际可用能力。

- 长期 Worker 可复用；临时协作者按 Run 的需要装配，有数量、租约和生命周期约束。工位退役后停止接单，安全收尾和回收；共享 Skill 文件、MCP 服务与历史不随工位删除。
- 发现能力缺口时首先检查已注册能力、服务健康、依赖和绑定版本；可装配最小临时 Worker，或进入持久化等待与有限发现/复评流程，不因服务离线反复创建 Worker，也不自动安装未经审核的外部工具。
- 工作区能力配置入口包括 `skills/<id>/SKILL.md`、`config/goal-skills.json`、`config/mcp.json` 和 `config/goal-mcp.json`。Skill 本身不授予外部操作权限；MCP 工具必须核实服务版本、声明、输入和目标范围。
- Skill 随模型、Harness、依赖和任务变化复评。固定样例对照结果、成本与边界证据决定候选启用、保留或淘汰；适用于某一模型的冗余判断不直接删除全局 Skill。现有自动评估使用受控样例，并不代替真实业务连接器的审核。

### 3. 目标授权、状态机与可靠执行

授权在 Goal 层建立，向 Run、Task 和实际工具操作逐层收窄。程序独立检查 Worker 能力、目标/对象/参数、授权有效期、风险及执行边界。

- 明确低风险、已授权范围内的读操作无需逐次审批。针对具体授权规则可选择自动执行、提醒、逐次审批或禁止；关键风险仍须明确确认。越界请求只能申请具体范围扩展，不能由模型自行获得权限。
- 审批是正常等待条件，不是任务故障。依赖未满足、能力缺失、授权/审批等待、预算耗尽、执行环境恢复和外部回执待核实等原因有独立记录。
- Run 的运行控制与结果状态分离；Task 采用确定性状态机，区分等待、就绪、执行、验证、成功、失败和取消。Attempt 有独立租约及停止证据；旧执行未确认停止时，不把其资源当成空闲。
- 外部写入先登记持久化操作意图。确认丢失时进入待核实而不是盲目重试，使用可信的只读回执查询核实是否已发生。任务验收和整体目标验收均需引用实际证据。
- 目标预算对模型步数、生成 Token、时限设定上限，并在调用前预留；未知用量保守计算。暂停、取消、撤销权限及持久化急停各有明确语义。
- 故障诊断记录疑似层（模型、Skill、MCP、执行环境、Harness）与脱敏证据、影响范围和恢复状态。独立复现后才确认归因，可生成本地 Issue 草稿；不会擅自向外提交 Issue。

### 4. 短期上下文与独立长期记忆

- Main Session 的近期原文按时间顺序恢复，保留最近连续上下文，包括中途插入的话题；并按预算读取更早的 SQLite FTS 资料，不把全部历史塞进模型上下文。
- 原始对话、目标与执行记录是 Kith 的持久化事实；可选的独立记忆服务负责长期检索、提炼与同步，而不是替代原始数据和业务状态库。
- [kith-memory-service](https://github.com/f12336414-ship-it/kith-memory-service) 是独立部署的长期记忆服务，可按其配置使用 SQLite/FTS、内容存储及 Hindsight 等召回能力。在「模型与设置 → 沙箱与观测 → 长期记忆引擎」配置服务地址、数据源、所有者及可选 MCP 网关。Goal 使用持久化 outbox 和来源/代次核实同步 Main 消息与已验收 Run 证据；服务未启用或数据集待核实时不会盲目写入。已有数据源绑定的变更需单独迁移。
- 「共同记忆」支持原始对话和长期记忆查询，以及对具备可核实版本的提炼记忆进行更正或撤回；不会因此删掉原始对话。旧历史与附件的恢复仍需按迁移审核处理。

### 5. 模型与执行隔离是两个不同的层

模型连接描述用哪个模型，执行后端描述实际如何隔离、限制和恢复执行。运行时以经过核实的后端/配置指纹进行选择，不能用不可用的弱隔离后端偷偷代替已要求的强隔离。

| 执行路径 | 当前边界 |
| --- | --- |
| 直连模型 API | Google、OpenAI、Anthropic 与 OpenAI 兼容接口；仅提供 Host 管控的工具，不启动任意宿主机命令。受控 API 并不等于操作系统容器隔离 |
| Docker + OpenCode ACP | 可选的固定 OpenCode 2.6.7 镜像，适用于 OpenAI 兼容后台 API 路径及使用任务模型的规划/验收；限制网络、文件系统、进程、工具和凭据，模型 API 由受控中继转发 |
| 原生 Codex ACP | 独立的订阅登录适配器与专属凭据卷，要求通过目标机器的内外层隔离自检与授权登录；未核实就停，不借用宿主机登录态或自动改用付费 API |
| Microsoft MXC | **资格评估候选，尚未启用**；当前不作为执行后端，不会在 Kith 启动时安装或加载 MXC |

实际后端、配置、实例以及执行停止证据持久化。重启恢复时按原后端和资源身份对账；无法确认停止或原后端缺失时保留执行隔离栅栏。已建立的最低隔离要求不会因为环境变量、镜像或配置消失而自动降低。

### 6. 正式 Web 工作台

- **对话**：持续的个人伙伴入口，可直接表达目标，让 Kith 理解、登记并推进。
- **Task 任务**：临时任务、长期任务、执行记录三类入口，查看目标授权、计划、进度、阻塞原因、验收及实际回执。
- **Work**：拟人工作站，每个工位对应实际注册的 Worker，查看能力、执行槽、任务及尝试历史；可安全退役并进入回收。
- **共同记忆 / 动态与成长**：记忆查询、Skill 评估、故障及恢复证据。
- **模型与设置**：模型/API 分配、人设、网站配置、邮箱绑定、密钥、MCP、网络、长期记忆服务、主题与基本体检。支持明暗主题和移动端布局。未接入新运行时的旧栏目明确显示限制，保留配置而不伪造成功。

## 快速开始

**环境要求**

- Node.js：22.16 及以上的 22.x，或 24 及以上版本；内置 `node:sqlite` 需要 FTS5。建议使用 Node 24，与 CI 一致。
- macOS（Apple Silicon / Intel）、Linux；Windows 建议在 WSL2 内运行。需要隔离执行时，还需目标机器上可用且通过核实的 Docker 环境（macOS 可使用 Docker Desktop / OrbStack / Colima 等实际满足条件的本地 daemon）。
- 受控浏览器能力需独立浏览器配置和可用的 Chrome/Chromium；不会将个人浏览器直接当作工作浏览器。

### 使用新的 Goal 运行时

以下 Bash 命令使用一个**全新工作区**，不会覆盖既有 `workspace/`。代码仓库根目录执行：

```bash
npm ci
npm run build

export KITH_WORKSPACE_DIR="$PWD/workspace-goal"
export KITH_RUNTIME_MODE=goal
npm start
```

另开一个本机交互终端，在相同代码目录和同一运行用户下：

```bash
export KITH_WORKSPACE_DIR="$PWD/workspace-goal"
npm run pair
```

打开 **http://127.0.0.1:3190**，输入一次性配对码（5 分钟有效）。Web 服务只监听回环地址；浏览器配对会话默认有效 30 天。进入「模型与设置 → 模型与连接」，添加并验证 API 连接，再分别分配主对话和后台任务模型。验证远程 API 会发出一次短请求，可能计费；本机回环 OpenAI 兼容接口可免密。

> 新建数据库时不指定运行时，程序默认仍选择旧版 legacy 路径以兼容既有部署。使用 Goal 请明确设置 `KITH_RUNTIME_MODE=goal`。已有合法 Goal 数据库可自动识别；旧数据库、混合库或未审核的演练库不会被强行当作 Goal 执行。

可选守护启动：在相同工作区、运行时与环境变量配置下运行 `npm run start:supervised`。Watchdog 提供进程健康核实、重启与有条件源码回滚；**源码回滚不是数据迁移回滚**。旧版 macOS 部署脚本 `bash scripts/setup-macos.sh` 仍可用于已有部署的依赖和 launchd 管理，但不是 Goal 模式切换或新 ACP 镜像配置工具，请检查实际启动环境。

### 启用可选 Docker 执行

构建后，从仓库根目录：

```bash
node scripts/build-goal-acp-image.mjs
```

脚本检查固定 OpenCode 包的完整性，并返回本地镜像的 `sha256:…` ID。运行隔离验收、核实目标 Docker 环境后，将该**精确镜像 ID**配置为 `KITH_GOAL_ACP_IMAGE_ID` 再启动。只有该路径兼容的后台 API 连接会使用 OpenCode ACP；不要把可变镜像标签、宿主机 CLI 或订阅凭据当作已验证配置。

如果使用原生 Codex，先执行 `node scripts/build-goal-native-codex-image.mjs`，并用返回的实际 ID 执行 `node scripts/setup-goal-native-codex.mjs --selftest --require-ready IMAGE_ID`。只有通过目标主机真实隔离检查后，才可由本人按 [原生 Codex 配置与隔离说明](docs/GOAL-RUNTIME-REFORM.md) 完成官方登录流程。不应为了运行订阅客户端而关闭隔离。

| 环境变量 | 用途 |
| --- | --- |
| `KITH_WORKSPACE_DIR` | 数据工作区；默认项目下的 `workspace/`，建议使用独立路径 |
| `KITH_RUNTIME_MODE` | `goal` 或 `legacy`；不得强制覆盖数据库运行时身份 |
| `KITH_PORT` | Web 回环监听端口，默认 `3190` |
| `KITH_GOAL_ACP_IMAGE_ID` | 经审核的 OpenCode ACP 精确 Docker 镜像 ID |
| `KITH_GOAL_NATIVE_CODEX_IMAGE_ID` | 经审核的原生 Codex 精确 Docker 镜像 ID |
| `KITH_BROWSER_BIN` / `KITH_BROWSER_MODE` | 工作浏览器可执行路径、运行模式（仍需实际核实） |

已有 macOS 独立工作浏览器还可参考 `bash scripts/browser-container.sh up` 的容器浏览器部署方式（本机 CDP/noVNC，需独立配置登录、代理与实际连接核实）。浏览器启动或登录成功不代表新的 Goal 写操作已经获得授权。

## 现有工作区迁移

**更新代码不等于已迁移真实用户数据。** 旧 Workstream、Mission、Task 和历史对话不会由普通启动命令自动转换或自动重放。先停止旧运行时，备份整个工作区（数据库、原始消息与冷库、附件、配置、技能、凭据和浏览器档案），再在独立位置演练，避免破坏历史。

构建后运行只读来源演练（目标目录必须是独立的新目录）：

```bash
node scripts/rehearse-goal-migration.mjs LEGACY_DB NEW_DESTINATION [PROJECTS_DIR]
```

演练生成独立的暂停候选库、原数据库备份及 `migration-report.json`，审核历史数量、原计划/触发映射、外部正文证据、未结操作以及两份精确摘要。旧 CSDN、X、邮箱等 Work 的目标和可核实历史可被映射；不支持或证据不足的旧语义保留为待核实，不沿用旧授权，也不执行旧任务回放。

核实所有阻断并由所有者明确确认两份摘要后，才允许使用：

```bash
node scripts/activate-goal-migration.mjs activate WORKSPACE REHEARSAL LEGACY_SNAPSHOT_SHA256 REVIEWED_CANDIDATE_SHA256 --confirm-exact-snapshot
```

切换程序检查独占工作区、来源库未变化、候选库内容封印、外部历史以及未结执行；原配置和档案保持原位，备份留存。迁移目标保持暂停、能力和授权待核实，可在 Task 中浏览原有 Work 历史、发起复评并在核实后恢复。没有新业务活动且满足严格回滚条件时，才允许由迁移工具回退；不要用旧版程序直接打开已切换的 Goal 数据库。详细见 [迁移实现与审核记录](docs/GOAL-RUNTIME-REFORM.md)。

## 当前支持范围与限制

| 能力 | 现状 |
| --- | --- |
| 外部网站 | 针对受审核的来源进行受控浏览和截图，记录目标、回执与产物；默认包含 X/CSDN 公开浏览来源，用户也可配置合规公开站点。真实站点登录状态及页面稳定性必须单独核实 |
| 对外写入 | 已实现受控 SMTP 发信与具备精确目标、持久操作 ID、独立 read-back 契约的已审核 HTTP MCP 写入；未知结果只核实不重发。任意网页点击、填表、发布、任意 shell / stdio MCP 不自动获得执行权限 |
| 邮件 | 账号独立配置和连接核实；已授权、身份匹配的邮箱可只读监控并触发长期目标。真实邮箱收发取决于账号配置、核实和授权 |
| 旧设置 | 历史 ACP/OAuth 连接、IM（QQ/微信/飞书/Telegram）、Langfuse、旧工位模型覆盖、余额、备份导出等配置保留；部分功能仍未接入 Goal 控制面，不代表已恢复旧功能或故障自动解决 |
| 自动验证 | 真实 Docker、Chromium、合成模型 API、MCP、外部回执与恢复路径有测试门禁。没有以真实个人账号登录、发布、发信或迁移个人数据作为 CI 的测试手段；订阅登录、具体平台连接器和实际部署环境仍需各自核实 |

## 开发与验证

| 命令 | 说明 |
| --- | --- |
| `npm run check:arch` | 分层、依赖方向与架构约束 |
| `npm run typecheck` | 服务端与前端类型检查 |
| `npm run build` | 编译到 `dist/` |
| `npm test` | 自动化测试；真实容器/浏览器门禁需要对应环境 |
| `npm run verify:sandbox` | 实际 Docker、镜像与 ACP、真实 Chromium及完整测试套件；需要可用 Docker 和浏览器，内存服务交叉测试按 CI 配置准备 |
| `npm run pair` | 本机生成一次性浏览器配对码 |
| `npm run start:supervised` | Watchdog 守护运行 |

真实 Docker 验证流程定义于 [GitHub Actions](.github/workflows/goal-refactor-docker-ci.yml)，另设原生 Codex 隔离防降级自检。没有隔离能力的机器通过“安全拒绝”用例，不等于该机器具备真实订阅执行能力。

### 代码分层

```text
src/
├── contracts/      类型、Ports、目标/权限/能力/沙箱协议
├── kernel/         预算、脱敏、通用基础能力
├── domain/goals/   目标、计划、触发、状态机、验收与领域策略
├── runtime/        Main、Goal 调度/执行、恢复、授权、诊断和复评
├── adapters/       SQLite、模型、ACP、浏览器、MCP、沙箱及记忆服务适配
├── wiring/         Goal 运行时与 Web 控制面的组合装配
├── main.ts         按工作区身份选择运行时；不同时运行新旧调度器
└── watchdog/       独立进程守护
web/                正式工作台与设置界面（Goal: goal-app.html）
```

源码与运行数据分离，工作区内的数据库、配置、成果、日志和凭据不应提交到 Git。代码中的旧版运行路径仅用于兼容尚未迁移的工作区；目标运行时以新的持久化契约为准。

## 延伸文档

- [Goal Runtime 改造与验收记录](docs/GOAL-RUNTIME-REFORM.md)：目标模型、实时能力注册、权限、回执核实、隔离、迁移和各阶段变更（含早期候选阶段，旧 checkpoint 不代表当前状态）
- [工程与架构约束](AGENTS.md) · [架构与扩展指南](docs/ARCHITECTURE.md)
- [独立长期记忆系统](docs/MEMORY.md) · [kith-memory-service 源码](https://github.com/f12336414-ship-it/kith-memory-service)
- 既有设计资料：[目标与授权](docs/GOAL-PERMISSIONS.md)、[Goal / Plan / Task 的原始设计](docs/GOAL-PLAN-TASK.md)、[Worker 工位](docs/WORKER-POOL.md)、[安全与隔离](docs/SECURITY.md)、[邮件委托](docs/MAIL-MANDATES.md)、[执行时间线](docs/TASK-TIMELINE.md)、[前端工作台](docs/FRONTEND-WORKSPACE.md)。部分内容描述 legacy 运行时或早期设计，具体功能支持以当前实现、实际门禁和本 README 为准。
