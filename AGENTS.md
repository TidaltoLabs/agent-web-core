# AGENTS.md — agent-web-core

本仓库属于 `TidaltoLabs/agent-kit` 生态的 **L1 前端无头 SDK 工作区**，包含 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 两个公开 npm 包：

1. **框架无关原则**：严禁引入 Vue、React、Ant Design 等任何 UI 框架或浏览器强绑定 API（DOM 存储必须保留可注入和 Node 回退）。
2. **代码注释与文档规范**：所有 JSDoc、行内注释、提交信息与文档强制使用简体中文。
3. **跨端契约对齐**：
   - `TurnViewState.phase` / `TurnViewState.transitions` 与 `TurnSnapshot.phase` / `TurnSnapshot.transitions` 保持双向同构；
   - `StepCardView.hidden` / `isMeta` 透传自 `StepStartPayload` 与 `TurnSnapshot`，UI 过滤内部元步骤统一经 `getVisibleSteps(state)`。
4. **预发布版本号映射**：Git Tag `vX.Y.Z-beta.N` 对应各子包 `package.json` 的标准 SemVer `X.Y.Z-beta.N`（发布至 npm `beta` dist-tag）。
5. **pnpm v11 配置规范**：`overrides` 与 `allowBuilds` 一律维护在 `pnpm-workspace.yaml` 顶层，禁止写入 `package.json` 的 `pnpm` 字段。
6. **校验命令**：`pnpm run check`（依次执行 `build` -> `typecheck` -> `test:coverage`）。