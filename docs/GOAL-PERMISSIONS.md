# 目标与授权：以委托为边界

用户不再配置底层操作开关。**想交给 Kith 做什么**是一级入口。明确的邮件目标可形成结构化、可撤销的业务委托；其他目标可以交给主对话准备计划或派单，但不能凭目标名称得到自动发送、浏览器提交、任意脚本执行等能力。目标文本只是描述；模型无法确定性判定的语义要求必须列为逐封确认条件。当前唯一自动执行的外部业务能力是经过真实适配器约束的 SMTP 邮件，而非通用代理的全部工具。

## 裁决与一次确认

1. 系统保护、生命周期/急停、任务范围、只读/外包隔离不能被同意覆盖；
2. 可信本地显式禁止优先于任何委托或批准；复合操作每个组件分别验证。活动策略缺失或读取失败时拒绝受策略约束的操作；
3. 确切业务委托经任务衰减，只在真实适配器证明条件时静默执行；邮件发送见 [完整链路](MAIL-POLICY-INVARIANTS.md)；
4. 经过验证的只读查询、授权工作区内的日常生成/修改、新增记忆等为固定安全默认，其余可执行的高风险操作由配对本人核对完整参数后只同意本次。删除、安装、修订记忆、追加预算、桌面/凭据挂载、发布/草稿/回复的占位、手工回执、开放工具按此处理。不可靠的主机脚本仍引导换受控方案。外包无网络沙箱维持原隔离执行上限；工位“全自治”不产生任何额外外发授权。
   
所有肯定审批均需真实配对会话，普通 API token 和 IM 摘要不能批准；IM 可以拒绝。无法完整展示（含必须脱敏的参数）的高风险操作不允许盲批。旧任务/范围泛授权和通用 `GET/PUT /api/approval-policy`、反事实权限重放及提权建议已删除。旧用户设置中的提醒方式独立保留。

## 升级与限制

- 启动时在工作区租约内验证旧配置。SQLite v29 将旧显式 deny/ask 导入已存在的本地执行策略表，记录真实精确工位、平台、账号和原继承优先级。较具体旧配置产生的例外只说明旧限制不适用，绝非新授权；原工作区→记忆/进度/技能的继承也保留。若旧全部放行掩盖了明确限制，删除此覆盖开关后限制重新生效，以保护原用户约束。旧 allow 与全部放行不转换成委托。
- 邮件 v28 禁令原样保留；历史旧配置来源使用确定性 ID，迁移中断先保留旧文件、恢复幂等，不因重启复活已撤销限制。先持久化限制再原子替换 JSON；失败不启动调度器。先停止旧程序并完整备份 SQLite（含 WAL 状态）及配置。
- 真实通知偏好迁移为独立 `approvalNotices`（没有授权力）。当前授权界面只管理目标和真实用户限制；执行记录为观察历史，不作为今后的权限。旧已登记巡检脚本的 hash 不能证明行为无副作用，所以移除无人确认的脚本免批权限；目标程序的安全限界仍在。已签真实邮件委托和未知 SMTP 回执原样保留。
- 在有相关硬禁止时，未验证的开放外部工具、浏览器点击和联网脚本如果不能证明实际操作不触犯限制，会保守拒绝。能验证的受控操作仍用原精确范围与旧例外，不把模型报告、站点标题或台账当作证明。

## 不作超出实现的安全保证

内置浏览器的读取自动化要求来自真实主机设置的已知脚本和受限参数；任意外部 MCP 的自报 `read` 不可信，Chat 不直接挂载任意外部 MCP，仅使用受控内置能力和实际签发的记忆访问租约。浏览器点击和第三方 MCP 没有可信业务适配器时，不能通过邮件委托或目标自动执行。调用层一次批准只授权本次所见请求；外部 ACP 进程是否诚实执行回调、第三方 stdio MCP 连接过程和任意脚本的隔离仍属于外部进程信任边界（配置写入需要配对本人）。不能把提供方回调或 `kith_action_reserve` 占位当成统一 OS 硬隔离或真实发布回执。

邮件拥有独立实际发送适配器、事务配额/预留和回执恢复。其他外部业务未来必须新增这种真实能力适配器后才能签发自动目标。

MCP namespaces are unique after case-folding and the model bridge's normalization.
`kith-core` and `kith-memory-delegated` are reserved for the host; external
server names cannot contain the qualified-name separator `__`. Configuration
saving, persisted snapshots before mounting, and final engine mounts check
these boundaries. Existing conflicting settings remain visible so the owner
can repair them; affected tasks pause before mounting any conflicting tool.
Different remote tools that normalize to the same name are not exposed.
