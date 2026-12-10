# TidaltoLabs Agent Web Core (`agent-web-core`)

> 零 UI 框架依赖的前端无头交互底座，适用于 Vue、React、Svelte、Electron 或 Node 端测试环境。

## 包含公开包

| 包名 | 目录 | 职责说明 |
| --- | --- | --- |
| `@tidaltolabs/agent-client` | `packages/agent-client` | SSE v1 增量解码、断网自动 `afterSeq` 续流、页面刷新探测续流与任务 API 客户端 |
| `@tidaltolabs/agent-state` | `packages/agent-state` | 不可变 `TurnViewState` 归约器、`TurnController` 状态订阅器与 `TaskBoardController` |

## 校验

```bash
pnpm install
pnpm run check
```
