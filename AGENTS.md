# Kith 项目规范

- **分层与架构红线**：严格遵守 `scripts/check-architecture.mjs`（普通文件 ≤ 600 行、`kernel/` ≤ 800 行、`watchdog/` ≤ 80 行、单行 ≤ 2 条同级语句、禁止循环依赖与跨层越权导入）；SQL 与数据库结构变更只允许放在 `src/adapters/storage/`，不得在 `runtime/` 或 `wiring/` 直接执行 SQL。
- **契约对齐与通用设计**：提示词、工具契约与运行时硬门禁必须全局对齐；禁止用单一平台特例硬编码绕过通用能力与授权模型。
- **执行真实性与运行态边界**：外部副作用操作必须走确定性授权边界、幂等键、限额与写后回读核验，不得以模型输出或无报错替代真实结果证明；排查运行态问题时对 `workspace/kith.db` 仅限只读查询，不得手工篡改运行态记录。
- **凭据与隐私安全**：严禁在代码、日志、测试输出或提交中暴露真实 Token、OAuth 凭据，或 `workspace/config/secrets.env`、`workspace/auth-profiles/`、`workspace/browser-profile/` 中的敏感内容。
- **验收与安全提交**：
  - 修改代码后依次运行 `npm run check:arch`、`npm run typecheck`、`npm test` 验证通过；纯文档或规则修改核对 diff 即可。
  - 验证通过后及时执行 `git commit` 并 `git push` 到远端 GitHub（用户明确说明暂不提交或仅本地实验时除外）。
  - 仅 `git add` 本次任务明确修改的文件，严禁 `git add -A` / `git add .` 带入未跟踪草稿或敏感文件；严禁 `--force` 或 `--no-verify`。
