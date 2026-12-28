# Kith 安全与隔离模型

Kith 面向本机个人运行环境设计，按照「默认最小权限、物理通道隔离、纵深防御、关键副作用仅按明确授权执行」原则建立多层防护。

## 1. Web API 与本地控制台防护

实现位置：[web-http.ts](../src/adapters/channels/web-http.ts)、[web-channel.ts](../src/adapters/channels/web-channel.ts)、[app.js](../web/app.js)

- **仅绑定回环地址**：HTTP 服务固定监听 `127.0.0.1`。
- **防 DNS Rebinding**：非签名 Webhook 请求必须命中回环 `Host` 白名单（`127.0.0.1` / `localhost` / `[::1]` 且端口匹配），否则返回 `403`。
- 本机终端执行 `npm run pair`，一次性随机码 5 分钟过期。访问首页只会返回配对页或已登录页面。配对成功设置独立的 `HttpOnly; SameSite=Strict; Path=/` Cookie，固定有效期 30 天。用户目录 `~/.local/state/kith/web-admin` 按工作区隔离，仅保存摘要和到期时间。删除相应 session 文件可注销浏览器。
- 程序调用使用单独的启动令牌，通过 `Authorization: Bearer` 或 `X-Kith-Token` 提交。浏览器 Cookie 与此令牌不能混用。
  - `GET /api/health` 匿名仅返回 `{ ok: true }`，仅鉴权后返回运行状态。
  - `POST /api/channels/qqbot/webhook` 豁免浏览器 Cookie，强制走 Ed25519 签名验证。
- **跨站与请求体校验**：
  - 配对和使用 Cookie 的变更请求必须携带匹配的 Origin。SSE 与其他 API 校验请求提供的 Origin 和 Sec-Fetch-Site，拒绝跨站和跨端口同站访问。
  - Shell 与外部工具请求会拦截指向本机管理端、CDP 和受管档案端口的直接地址。配对目录、浏览器数据与桥接脚本属于受保护路径。这些规则用于工具授权，同一操作系统账户下的任意程序仍需单独的进程或系统级隔离。
  - 非空 JSON 请求强制 `Content-Type: application/json`（否则 `415`），普通请求体上限为 1 MiB，`/api/chat/send` 为 16 MiB（最多 4 个附件，单个 6 MiB，合计 11 MiB），超限返回 `413`，非法 JSON 或非法 `%` 路径参数统一返回 `400`。
- **SSE 输出脱敏与裁剪**：`task.completed` 事件在 SSE 推送前剥离 `rawOutput`，仅推送精简 `receipt`。

## 2. Chat / Task 双轨物理工具隔离

实现位置：[kith-mcp-server.ts](../src/adapters/capabilities/kith-mcp-server.ts)、[model-provider-engine.ts](../src/adapters/engines/llm/model-provider-engine.ts)、[chat-lane.ts](../src/runtime/chat-lane.ts)

- **MCP 双端点与分令牌隔离**：
  - Chat Lane 仅获得 `/mcp/chat` 与 `chatToken`，物理上不注册 `kith_sandbox_exec`、`kith_register_l2_tool`、`kith_send_email` 等 Task 专用工具。
  - Task Lane 每个活跃任务在启动时由 `KithMcpServer` 签发独立的**单任务作用域令牌**（绑定 `taskId`），任务结束、取消或销毁时立即吊销，无法重放。
- **ModelProviderEngine 同步收敛**：
  - 严格按 `options.lane` 过滤内置工具集，每次工具调用强制经由 `options.onPermission` 校验。
  - 存在外部 MCP 配置时在系统消息中显式告知模型当前直连引擎未挂载外部 MCP，防止静默假成功。

## 3. 权限策略与审批闸门

实现位置：[permission-policy.ts](../src/runtime/permission-policy.ts)、[shell-danger-rules.ts](../src/runtime/shell-danger-rules.ts)、[task-approval-gate.ts](../src/runtime/task-approval-gate.ts)、[internal-tool-handlers.ts](../src/runtime/internal-tool-handlers.ts)

- **精确工具标识解析**：禁止通过标题或工具名子串（如 `includes('kith_')`）放行，拒绝含空白字符或变更类 `kind` 的伪造请求。
- **L0 Chat 读白名单与凭据黑名单**：
  - `kith_memory_save`、`kith_save_skill` 仅由带任务令牌的后台通道提供。权限检查与保存操作都核对工位归属。可识别的文件写入不能直接修改 `memory/projects/`，需要更新进度时使用工位正文接口。
  - Chat Lane 禁止所有 `execute`/`edit`/`delete`/`move`。
  - `read`/`search` 命中敏感路径黑名单（`.env*`、`secrets.env`、`auth-profiles`、`antigravity-oauth-token`、`oauth_creds.json`、`.credentials.json`、`.ssh/*`、`.aws/*`、`.git-credentials`、`.netrc`、`.npmrc`、`.pypirc`、`.docker/config.json`、`gh/hosts.yml`、`.kube/config`、`kith.db*`、`/etc/shadow`、`/etc/sudoers`）一律拒绝，且白名单限定在 `chatRoDir` 与工作区非敏感子目录内。
- **L1 Task 写边界与 `cwd` 约束**：
  - Worker `payload.cwd` 必须通过 `resolveSafeWorkerCwd` 校验，限定在工作区非敏感目录或受控 `.kith-worktrees/` 内。
  - 工作区外的写入和删除操作需要审批。涉及敏感凭据或修改 `src/watchdog/` 的受保护操作直接拒绝。路径校验同时检查实际文件位置。
  - Shell 危险命令检测保留对引号包裹敏感路径的检查（阻断 `rg "." "workspace/config/secrets.env"` 类绕过）。
- **后台查询与登录**
  - 工具的通道和操作类型统一由 [permissions.ts](../src/contracts/permissions.ts) 声明。提供方预检、任务工具实际执行、沙箱任务和额度申请在 [TaskApprovalGate](../src/runtime/task-approval-gate.ts) 内调用同一个决策函数。聊天通道不执行主机命令，不等待后台审批。
  - 强制规则限制可选权限。其余规则按范围内的精确平台账号、平台、任务范围、全局设置、系统默认依次匹配。主对话派单使用 `main`，各工位使用 `ws:<slug>`。通知方式独立继承。多段命令逐段检查，任一禁止都阻止执行。无法验证的脚本只能换方案、每次确认或拒绝。
  - [受控发送邮件](MAIL-MANDATES.md)必须绑定实际发件身份；旧 allow / allowAll / scope 不是授权，旧的显式 ask / deny 仍为上限。单次确认不能添加永久委托；有关邮件的历史只展示当时真实裁决，不由现行策略模拟。旧回执从台账取得平台和账号。公开查询使用受控网址或工具类型，发布前占位依据结构化平台和账号。任务标题、最近一次浏览的平台、模型对命令的描述不授予权限。全授权工位的发布和回复在已知账号时默认允许，显式自动执行必须绑定范围内的具体平台账号。草稿或手动工位仍需确认，只读核验模式不能获得外发权限。
  - 管理入口为「设置 → 权限中心」。业务委托目前仅支持受控邮件；其他工具的旧权限策略及邮件审批通知均在「高级安全设置」，待确认操作、显式禁令及执行/审计记录独立展示。本地鉴权后的 `GET /api/approval-policy` 返回当前策略及选项，`PUT` 提交 `previous` 和 `policy`。过期写入返回 409。等待用户确认后重新检查当前规则。工具调用的单次授权绑定任务、工具和完整参数，30 秒内只能消费一次。不会选择提供方的永久放行选项。
  - 审批卡片默认只批准一次。对于可以自动执行的单一类别，用户可授权当前任务，或将当前范围和目标写入策略。服务端从待审项解析授权对象，限制类型和作用域，策略变化会使任务内授权失效。即时消息回复一律仅本次。仅留待办不推送，汇总提醒每 5 分钟合并仍未解决的请求。
  - 换方案时拒绝原指令，记录策略分类和决定。模型在同一会话尝试专用工具。普通结束但回执为空或仍在请求权限时最多追加一轮，复用原预算。没有替代办法时可能无法完成任务，不能把拦截当作成功。
  - `kith_task_environment` 只返回工具名、工作区可用空间、几类配置是否存在以及固定回调端口的状态。配置存在不能证明登录有效。`kith_hf_files` 仅请求固定 HTTPS 站点的公开模型元数据，不携带登录凭据、不跟随重定向，最多读取 8 MiB。文件名和网页内容均视为不可信数据。
  - `kith_drive_connect` 限 Linux 后台任务使用。它以固定参数启动本地 rclone，只接受回环地址上的授权入口，由本人在浏览器中确认 `drive.file` 授权。授权链接和凭据不传给模型或通知渠道。每个任务最多启动一次。端口已占用时返回状态，取消或超时只终止自己启动的子进程。
  - 授权成功后，Kith 将独立配置保存到受保护的 `workspace/auth-profiles/drive/rclone.conf`，不覆盖已有文件，也不改用户默认远端。Colab 登录仍走浏览器。以上工具仅向有活动任务令牌的任务通道开放。
- **无条件沙箱审批（不依赖外部引擎配合）**：
  - 无论任务经由 `payload.sandboxCommand`、`ModelProviderEngine` 还是跳过 `onPermission` 直接调用 MCP `kith_sandbox_exec` 的外部 ACP CLI，均强制经过 `TaskApprovalGate`。
  - 沙箱执行、L2 工具安装和对外发信在实际调用前检查任务状态及审批。引擎预先申请的许可绑定任务、工具及规范化后的完整参数，30 秒有效且只能使用一次。更改收件人、正文、工作目录或网络选项后须重新审批。
  - 诊断和脚本监控也通过受控任务申请执行。中断的审批和可能已经执行外部操作的任务需人工核实，避免重启后重复执行。
- **防伪造审批卡片**：
  - 审批标题忽略智能体自填的 `rawInput.toolSummary`，完全由服务端按危险分类、网络状态（`net=ON/OFF`）、相对工作目录与真实命令/路径构造；审批卡片可展开查看脱敏后的操作参数。

### 外发记录与审批

- 任务只能结束自身在当前范围预留的动作。台账在更新时匹配原状态、任务、范围与记录版本。已确认的结果只能重复确认相同回执。核验不确定结果须在原范围调用 `kith_action_reconcile` 并提供依据。核实已发布默认自动执行，标记 `failed_safe` 将解除防重锁，只能确认或拒绝。
- 邮件先解析实际发件身份，审批返回后再次核对，随后按固定账号发送。去重按发件地址、收件人分组、回复地址和正文等计算。密送地址不写入台账或即时通知。部分拒收和无法确认的 SMTP 错误进入待核实状态。
- 浏览器 MCP 的资源锁覆盖实际挂载的档案，审批暂停期间会释放。恢复后仍需复核当前账号、页面和平台回执。通用浏览器工具无法证明每一次外部点击都经过台账。

## 4. L2 WSL2 Docker 沙箱加固

实现位置：[wsl-docker-sandbox.ts](../src/adapters/sandbox/wsl-docker-sandbox.ts)、[workstream-monitor.ts](../src/runtime/workstream-monitor.ts)

- **零宿主机 Shell 解释**：
  - Windows 下统一使用 `wsl -d <distro> --exec docker ...`（直接 `execve` 传递 argv，不经 `/bin/bash -c`）。
  - 执行脚本通过 `docker run -i ... sh -s` 经由 `stdin` 送入容器内部解释，宿主机不接触脚本内容。
- **严格参数白名单**：
  - 宿主机挂载路径禁止控制字符、Shell 元字符、前导 `-`、路径穿越 `..` 及 Windows 盘符外的冒号 `:`（防止 `-v host:container` 参数注入）。
  - 镜像名与发行版名禁止前导 `-`（防止 `--privileged` 类选项注入）；`cpus`、`memory`、`pidsLimit` 均做格式与范围校验。
  - `resolveSafeSandboxWorkDir` 禁止挂载工作区根目录及 `config`、`auth-profiles`、`.git`、`archive`、`channels`、`secrets.env`、`kith.db*`。
- **容器最小特权**：固定启用 `--read-only`、`--cap-drop=ALL`、`--security-opt no-new-privileges`、`--tmpfs /tmp:rw,noexec,nosuid,size=128m`、`--cpus`、`--memory`、`--pids-limit`，默认 `--network=none`（Workstream monitor 同样默认断网，需显式配置 `monitorNetwork: true`）。

### 演化验证

L2 脚本先在暂存目录验证，检查通过且脚本内容未变后才发布。L3 记录通过验证的提交，审批合并前重新检查主分支、工作树和已验证提交。看门狗按本次启动标识和超时判断健康状态，仅在受跟踪文件干净且已记录的稳定提交为当前提交的第一父提交时回滚。

## 5. 凭据与秘密隔离

- QQ 首次绑定需要在本机生成一次性配对码并在私聊中确认，群消息不能认领账号。邮箱关闭直连 TLS 时强制通过 STARTTLS 升级后再认证。
- 服务密钥存放在 `workspace/config/secrets.env`，工作区导出不包含该文件。登录状态、微信收件记录和数据库仍可能含个人信息，应限制整个 `workspace/` 的访问权限。
- 每个模型密钥使用独立的 `KITH_MODEL_` 引用。普通密钥接口、MCP 和其他服务无法读取或覆盖这些引用。ACP 子进程仅接收该连接选择的密钥，登录档案不继承进程中的厂商密钥。
- 已保存 API 的厂商和地址固定。新地址需新建连接并提供凭据，验证和推理均禁止自动跟随重定向。仅本地回环兼容接口支持 HTTP 和免密调用，本地地址跳过模型代理。
- OAuth 授权会创建新档案。更新连接前需验证，存在未完任务时不能换凭据。删除连接保留独立登录档案，并移除该连接独占的密钥。
- 内核 `redactSecrets` 对用户输入、模型输出、任务回执与审批落库做双向脱敏。
