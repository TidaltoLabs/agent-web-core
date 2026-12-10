# AGENTS.md — agent-web-core

本仓库属于 `TidaltoLabs/agent-kit` 生态的 **L1 前端无头 SDK 工作区**，包含 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 两个公开 npm 包：

1. **框架无关原则**：严禁引入 Vue、React、Ant Design 等任何 UI 框架或浏览器强绑定 API（DOM 存储必须保留可注入和 Node 回退）。
2. **代码注释与文档规范**：所有 JSDoc、行内注释、提交信息与文档强制使用简体中文。
3. **pnpm v11 配置规范**：`overrides` 与 `allowBuilds` 一律维护在 `pnpm-workspace.yaml` 顶层，禁止写入 `package.json` 的 `pnpm` 字段。
4. **校验命令**：`pnpm run check`（依次执行 `build` -> `typecheck` -> `test:coverage`）。
