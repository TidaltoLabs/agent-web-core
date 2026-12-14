# TidaltoLabs Agent Web Core (`agent-web-core`)

> 零 UI 框架依赖的前端无头交互底座，适用于 Vue、React、Svelte、Electron 或 Node 端无头测试。

---

## 包含公开包与版本频道

| 包名 | 目录 | 当前预发布版 (`beta`) | 稳定频道 (`latest`) | 职责说明 |
| --- | --- | --- | --- | --- |
| [`@tidaltolabs/agent-client`](packages/agent-client/README.md) | `packages/agent-client` | `1.0.0-beta.6` | `0.5.0` | SSE v1 增量解码、一步/两步断网自动 `?afterSeq=` 指数退避续流、会话 CRUD、能力探活与审计查询客户端 |
| [`@tidaltolabs/agent-state`](packages/agent-state/README.md) | `packages/agent-state` | `1.0.0-beta.6` | `0.5.0` | 不可变 `TurnViewState` **19 类 SSE v1 事件**与 **12 态 `TurnPhase` 状态机**归约器、实时 `phase_changed` 与 `TransitionRecord` 轨迹追踪、`getVisibleSteps()`、`hydrateTurnState()`、`TurnController`、`TaskBoardController` 与多轮编排器 `ConversationSessionController` |

> 安装预发布版本需使用 `@beta` 或 `@1.0.0-beta.6`（需配合 `@tidaltolabs/agent-protocol@1.0.0-beta.6`）。

## 跨包接缝契约

- **`agent-protocol@1.0.0-beta.6`**：解析标准 19 类 SSE v1 帧（含第 19 类 `phase_changed`），消费 12 态 `TurnPhase`（含第 12 态 `synthesis`） / `TransitionRecord` / `TurnSnapshot` 与 `StepStartPayload.hidden` / `isMeta`。
- **`agent-runtime@1.0.0b6`**：`AgentClient` 全套端点与 `tidaltolabs.agent_runtime.fastapi` 路由器严格对称；`hydrateTurnState()` 无损水合后端落盘的 `TurnSnapshot`（含 `phase` 与 `transitions`）。

## 本地开发与校验

```bash
pnpm install
pnpm run check
```

## 打包自检

```bash
node .github/scripts/release-check.mjs v1.0.0-beta.3 /tmp/notes.md
node .github/scripts/pack-verify.mjs
```