## 变更摘要

<!-- 简要说明本 PR 的改动目标与关联里程碑/议题 -->

## 强制门禁自检（PR Checklist）

- [ ] **无头纯洁性与 `"sideEffects": false`**：不引入 UI 框架依赖，保持 `"sideEffects": false` 与 `TurnViewState` 只读安全。
- [ ] **跨端协议对齐**：涉及 SSE 帧、快照或 `metadata` 变更已与 `@tidaltolabs/agent-protocol` Golden Fixtures 对齐。
- [ ] **向后兼容与语种覆盖**：遵守 `1.x` 向后兼容纪律，新增默认文案支持配置覆盖。
- [ ] **文档与测试同步**：已更新 `CHANGELOG.md` 并通过 `pnpm run check`。

## 验证证据

<!-- 粘贴 pnpm run check 命令与结果 -->
