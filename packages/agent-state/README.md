# `@tidaltolabs/agent-state`

> ZERO-UI 前端无头交互状态机：提供 **19 类 SSE v1 事件与 12 态 `TurnPhase` 状态机**纯函数归约器（含实时 `phase_changed` 与 `TransitionRecord` 轨迹）、`hydrateTurnState()`、`getVisibleSteps()`、`TurnController`、`TaskBoardController`、`createFrameBatcher()` 与多轮会话编排器 `ConversationSessionController`。

---

## 安装

当前 `latest` 稳定线为 `0.5.0`，`v1.0.0-beta.3` 发布于 npm `beta` dist-tag：

```bash
pnpm add @tidaltolabs/agent-protocol@beta @tidaltolabs/agent-client@beta @tidaltolabs/agent-state@beta
# 或精确锁定版本
pnpm add @tidaltolabs/agent-protocol@1.0.0-beta.3 @tidaltolabs/agent-client@1.0.0-beta.3 @tidaltolabs/agent-state@1.0.0-beta.3
```

## 核心导出与 `v1.0.0-beta.2` 状态机契约

- **纯函数归约与水合**：
  - `createInitialTurnState()`、`reduceTurnFrame(state, frame)`：处理全部 19 类 SSE v1 事件，维护 `TurnViewState.phase: TurnPhase | null`（`run_started` 置为 `"ingress"`，实时消费第 19 类 `phase_changed` 更新 12 态阶段与轨迹，`done` 同步 `telemetry.phase` / `telemetry.transitions`）与 `TurnViewState.transitions: TransitionRecord[]`。
  - `hydrateTurnState(snapshot)` & `normalizeConversationTurns(...)`：从 `agent-runtime` 落盘的 `TurnSnapshot` 无损水合历史卡片、图表、自定义交付物与完整 `phase` / `transitions` 轨迹。
  - `getVisibleSteps(state)` & `dedupeTurnDeliverables(state)`：自动过滤 `StepStartPayload` 透传的 `hidden` / `isMeta` 内部探测步，并清理/去重图表与交付物。
- **有状态控制器与批处理**：
  - `TurnController`：兼容 React `useSyncExternalStore` 与 Vue 响应式订阅；提供 `toggleThinking`、`toggleStep`、`buildHitlResolution`、`buildFormHitlResolution`、`hydrate`、`runStream`、`resumeIfActive`。
  - `ConversationSessionController`：多轮对话加载、历史快照恢复、发消息直连续流与乐观插入统一编排器。
  - `TaskBoardController`：异步后台任务智能轮询与回调监听；`createFrameBatcher()`：高频流式帧微批合并防重绘。

## 快速示例

```ts
import { AgentClient } from "@tidaltolabs/agent-client";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  getVisibleSteps
} from "@tidaltolabs/agent-state";

const client = new AgentClient({ baseUrl: "/api/agent" });
const turnCtrl = new TurnController();
const boardCtrl = new TaskBoardController();

const unsubTurn = turnCtrl.subscribe((state) => {
  // 任意框架（Vue ref / React useState / Svelte writable）直接接入 state
  const visibleSteps = getVisibleSteps(state); // 过滤 hidden/isMeta 内部步骤
  console.log(state.status, state.phase, state.transitions.length, visibleSteps, state.pendingHitl);
});

// 启动异步任务看板智能轮询（activeCount 归零自动停表，收到 async_task_created 自动唤醒）
const stopBoard = boardCtrl.startAutoRefresh(client, { conversationUid: "c1", intervalMs: 2000 });

// 提交普通确认或结构化表单 HITL 回执
const resolution = turnCtrl.buildHitlResolution("approve");
if (resolution) {
  const { runId } = await client.startTurn({
    message: "已批准",
    conversationUid: "c1",
    hitlResolution: resolution,
  });
  await turnCtrl.runStream(client, runId);
}

// 或直接构造多轮会话控制器（一步加载历史 + 流式对话）
const session = new ConversationSessionController({ client });
await session.selectConversation("c1");

stopBoard();
unsubTurn();
```