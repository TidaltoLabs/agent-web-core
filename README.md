# TidaltoLabs Agent Web Core (`agent-web-core`)

> 零 UI 框架依赖的前端无头交互底座，适用于 Vue、React、Svelte、Electron 或 Node 端无头测试。

---

## 包含公开包

| 包名 | 目录 | 职责说明 |
| --- | --- | --- |
| [`@tidaltolabs/agent-client`](packages/agent-client/README.md) | `packages/agent-client` | SSE v1 增量解码、断网自动 `?afterSeq=` 指数退避续流、页面刷新探测与异步任务接口客户端 |
| [`@tidaltolabs/agent-state`](packages/agent-state/README.md) | `packages/agent-state` | 不可变 `TurnViewState` **17 类 SSE v1 事件**归约器、`TurnController`（含 `buildHitlResolution`、`dedupeTurnDeliverables`）与 `TaskBoardController`（含筛选、分页、外部覆盖状态与 `onTaskCompleted`） |

## 本地开发与校验

```bash
pnpm install
pnpm run check
```

## 打包自检

```bash
node .github/scripts/release-check.mjs v0.3.0 /tmp/notes.md
node .github/scripts/pack-verify.mjs
```
