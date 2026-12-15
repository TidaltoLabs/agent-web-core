# `@tidaltolabs/agent-state`

> 零 UI 前端无头交互状态机：提供 **19 类 SSE v1 事件与 12 态 `TurnPhase` 状态机**纯函数归约器（含 `SubagentStepView` 全量 15 字段透传）、`hydrateTurnState()`、`getVisibleSteps()`、`hitl-form` 防修订耗尽死锁助手、`groupSubagentAuditSteps()` 并发子代理归组、`TurnController`、`TaskBoardController`、`createFrameBatcher()` 与多轮会话编排器 `ConversationSessionController`。

---

## 安装

当前总仓统一预发布基准为 **`1.0.0-beta.8`**：

```bash
pnpm add @tidaltolabs/agent-protocol@1.0.0-beta.8 @tidaltolabs/agent-client@1.0.0-beta.8 @tidaltolabs/agent-state@1.0.0-beta.8
```

## 核心导出概览

- **纯函数归约与水合**：
  - `createInitialTurnState()`、`reduceTurnFrame(state, frame)`：处理全部 19 类 SSE v1 事件，维护 `TurnViewState.phase: TurnPhase | null`（`run_started` 置为 `"ingress"`，严格由第 19 类 `phase_changed` 更新 12 态阶段，并在 `done`/`error` 收敛终态）与 `TurnViewState.transitions: TransitionRecord[]`；`SubagentStepView` 与 `StepCardView` 原生透传 `stepIndex`、`phase`、`category`、`resultSummary`。
  - `hydrateTurnState(snapshot)` & `dehydrateTurnState(view)` & `normalizeConversationTurns(...)`：无损水合与脱水持久化快照。
  - `getVisibleSteps(state)` & `dedupeTurnDeliverables(state)`：自动过滤 `hidden`/`isMeta` 内部探测步骤，去重图表与自定义交付物。
- **HITL 多轮表单与反注入工具（`hitl-form.ts`）**：
  - `getHitlRevisionMeta`、`stripProtectedHitlKeys`（防客户端重放/篡改 `draftId`/`roundNum`/`revisionsExhausted` 等服务端键）、`createInitialHitlFormValues`、`validateHitlFormValues`、`hasHitlFormChanges`、`isHitlTurnResolved`、`buildSafeHitlResolution`。
- **并发子代理审计归组（`audit-steps.ts`）**：
  - `groupSubagentAuditSteps(records, options?)`：使用 `claimedRoots` + 最近邻算法将扁平工具审计流精确还原为嵌套主/从步骤，修复并发多个子代理时错误折叠问题。
- **有状态控制器与微批**：
  - `TurnController`、`ConversationSessionController`、`TaskBoardController`、`createFrameBatcher`。

## 快速示例

```ts
import { AgentClient } from "@tidaltolabs/agent-client";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  buildSafeHitlResolution,
  getVisibleSteps
} from "@tidaltolabs/agent-state";

const client = new AgentClient({ baseUrl: "/api/agent" });
const turnCtrl = new TurnController();
const boardCtrl = new TaskBoardController();

const unsubTurn = turnCtrl.subscribe((state) => {
  const visibleSteps = getVisibleSteps(state);
  console.log(state.status, state.phase, state.transitions.length, visibleSteps, state.pendingHitl);
});

// 启动异步任务看板智能轮询（activeCount 归零自动停表，收到 async_task_created 自动唤醒）
const stopBoard = boardCtrl.startAutoRefresh(client, { conversationUid: "c1", intervalMs: 2000 });

// 使用安全 HITL 载荷构建提交多轮确认或修订
const resolution = buildSafeHitlResolution(turnCtrl.getState().pendingHitl!, {
  action: "confirm",
  values: { theme: "formal-feasibility" },
});
await client.startTurn({
  message: "已确认方案",
  conversationUid: "c1",
  hitlResolution: resolution,
});

// 或直接使用一体化多轮编排器
const session = new ConversationSessionController({ client });
await session.selectConversation("c1");

stopBoard();
unsubTurn();
```

详细用法与全量 API 请参阅 [使用指南](../../docs/guide.md) 与 [API 参考](../../docs/api-reference.md)。
