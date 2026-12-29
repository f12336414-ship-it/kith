# Kith 项目规范

- **分层与存储边界**：严格遵守 `scripts/check-architecture.mjs` 的分层依赖与行数门禁；SQL 与数据库结构变更只允许放在 `src/adapters/storage/`，不得在 `runtime/` 或 `wiring/` 直接执行 SQL。
- **执行真实性**：外部副作用操作必须走确定性授权边界、幂等键、限额与写后回读核验，不得以模型输出或无报错替代真实结果证明。
- **凭据安全**：严禁在代码、日志、测试输出或提交中暴露真实 Token、OAuth 凭据或 `workspace/config/secrets.env` 内容。
- **验收与提交**：修改代码后依次运行 `npm run check:arch`、`npm run typecheck`、`npm test` 验证通过，再及时执行 `git commit` 并 `git push` 到远端 GitHub。
