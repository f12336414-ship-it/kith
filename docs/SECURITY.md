# Kith 安全与隔离模型

Kith 面向本机个人运行环境设计，按照「默认最小权限、物理通道隔离、纵深防御、关键侧效应必须人工审批」原则建立多层防护。

## 1. Web API 与本地控制台防护

实现位置：[web-http.ts](../src/adapters/channels/web-http.ts)、[web-channel.ts](../src/adapters/channels/web-channel.ts)、[app.js](../web/app.js)

- **仅绑定回环地址**：HTTP 服务固定监听 `127.0.0.1`。
- **防 DNS Rebinding**：非签名 Webhook 请求必须命中回环 `Host` 白名单（`127.0.0.1` / `localhost` / `[::1]` 且端口匹配），否则返回 `403`。
- **随机会话令牌鉴权**：每次启动生成 24 字节随机 Token；访问 `/` 时下发 `HttpOnly; SameSite=Strict; Path=/` 会话 Cookie，亦支持 `Authorization: Bearer` 与 `X-Kith-Token`，采用 `timingSafeEqual` 恒定时间比对。
  - `GET /api/health` 匿名仅返回 `{ ok: true }`，仅鉴权后返回运行状态。
  - `POST /api/channels/qqbot/webhook` 豁免浏览器 Cookie，强制走 Ed25519 签名验证。
- **跨站与请求体校验**：
  - 变更类请求（`POST`/`PUT`/`PATCH`/`DELETE`）及 SSE（`GET /api/events`）强制检查 `Origin` 与 `Sec-Fetch-Site`（拒绝 `cross-site` 与跨端口 `same-site`）。
  - 非空 JSON 请求强制 `Content-Type: application/json`（否则 `415`），请求体上限 1MB（否则 `413`），非法 JSON 或非法 `%` 路径参数统一返回 `400`。
- **SSE 输出脱敏与裁剪**：`task.completed` 事件在 SSE 推送前剥离 `rawOutput`，仅推送精简 `receipt`。

## 2. Chat / Task 双轨物理工具隔离

实现位置：[kith-mcp-server.ts](../src/adapters/capabilities/kith-mcp-server.ts)、[model-provider-engine.ts](../src/adapters/engines/llm/model-provider-engine.ts)、[chat-lane.ts](../src/runtime/chat-lane.ts)

- **MCP 双端点与分令牌隔离**：
  - Chat Lane 仅获得 `/mcp/chat` 与 `chatToken`，物理上不注册 `kith_sandbox_exec`、`kith_register_l2_tool` 等 Task 专用工具。
  - Task Lane 每个活跃任务在启动时由 `KithMcpServer` 签发独立的**单任务作用域令牌**（绑定 `taskId`），任务结束、取消或销毁时立即吊销，无法重放。
- **ModelProviderEngine 同步收敛**：
  - 严格按 `options.lane` 过滤内置工具集，每次工具调用强制经由 `options.onPermission` 校验。
  - 存在外部 MCP 配置时在系统消息中显式告知模型当前直连引擎未挂载外部 MCP，防止静默假成功。

## 3. 权限策略与审批闸门

实现位置：[permission-policy.ts](../src/runtime/permission-policy.ts)、[shell-danger-rules.ts](../src/runtime/shell-danger-rules.ts)、[task-approval-gate.ts](../src/runtime/task-approval-gate.ts)、[internal-tool-handlers.ts](../src/runtime/internal-tool-handlers.ts)

- **精确工具标识解析**：禁止通过标题或工具名子串（如 `includes('kith_')`）放行，拒绝含空白字符或变更类 `kind` 的伪造请求。
- **L0 Chat 读白名单与凭据黑名单**：
  - Chat Lane 禁止所有 `execute`/`edit`/`delete`/`move`。
  - `read`/`search` 命中敏感路径黑名单（`.env*`、`secrets.env`、`auth-profiles`、`antigravity-oauth-token`、`oauth_creds.json`、`.credentials.json`、`.ssh/*`、`.aws/*`、`.git-credentials`、`.netrc`、`.npmrc`、`.pypirc`、`.docker/config.json`、`gh/hosts.yml`、`.kube/config`、`kith.db*`、`/etc/shadow`、`/etc/sudoers`）一律拒绝，且白名单限定在 `chatRoDir` 与工作区非敏感子目录内。
- **L1 Task 写边界与 `cwd` 约束**：
  - Worker `payload.cwd` 必须通过 `resolveSafeWorkerCwd` 校验，限定在工作区非敏感目录或受控 `.kith-worktrees/` 内。
  - Task Lane 的 `edit`/`move` 若目标路径超出允许写入根目录、命中工作区敏感目录或指向 `src/watchdog/`，强制进入人工审批。
  - Shell 危险命令检测保留对引号包裹敏感路径的检查（阻断 `rg "." "workspace/config/secrets.env"` 类绕过）。
- **无条件沙箱审批（不依赖外部引擎配合）**：
  - 无论任务经由 `payload.sandboxCommand`、`ModelProviderEngine` 还是跳过 `onPermission` 直接调用 MCP `kith_sandbox_exec` 的外部 ACP CLI，均强制经过 `TaskApprovalGate`。
  - 审批通过后仅签发与 `(taskId, canonicalWorkDir, allowNetwork, command)` 精确绑定的一次性短期票据（30s TTL，使用即销毁），避免合法引擎重复弹窗同时防止参数篡改与无任务上下文调用。
- **防伪造审批卡片**：
  - 审批标题忽略智能体自填的 `rawInput.toolSummary`，完全由服务端按危险分类、网络状态（`net=ON/OFF`）、相对工作目录与真实命令/路径构造；前端卡片同步直观展示 `workDir`、`cwd`、`path` 与网络状态。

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

## 5. 凭据与秘密隔离

- 所有密钥存储于 `workspace/config/secrets.env`（被 `.gitignore` 与 `WorkspaceBackup` 排除），接口仅返回脱敏掩码。
- 子进程环境由 `buildMinimalChildEnv` 按当前 ACP preset 的 `apiKeySecrets` 最小权限注入，不会把无关厂商密钥透传给其它 CLI。
- 内核 `redactSecrets` 对用户输入、模型输出、任务回执与审批落库做双向脱敏。
