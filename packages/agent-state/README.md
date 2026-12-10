# `@tidaltolabs/agent-state`

> 零 UI 框架依赖的前端交互状态机：提供 13 类 SSE 事件纯函数归约器、`TurnController`（含思考自动折叠与 HITL 回执构建）与 `TaskBoardController`（含任务看板自动轮询停启控制）。

---

## 安装

```bash
pnpm add @tidaltolabs/agent-protocol @tidaltolabs/agent-client @tidaltolabs/agent-state
```

## 快速示例

```ts
import { AgentClient } from "@tidaltolabs/agent-client";
import { TaskBoardController, TurnController } from "@tidaltolabs/agent-state";

const client = new AgentClient({ baseUrl: "/api/agent" });
const turnCtrl = new TurnController();
const boardCtrl = new TaskBoardController();

const unsubTurn = turnCtrl.subscribe((state) => {
  // 任意框架（Vue ref / React useState / Svelte writable）直接接入 state
  console.log(state.status, state.cleanContent, state.steps, state.pendingHitl);
});

// 启动异步任务看板智能轮询（activeCount 归零自动停表，收到 async_task_created 自动唤醒）
const stopBoard = boardCtrl.startAutoRefresh(client, { conversationUid: "c1", intervalMs: 2000 });

// 提交 HITL 审批回执
const resolution = turnCtrl.buildHitlResolution("approve");
if (resolution) {
  const { runId } = await client.startTurn({
    message: "已批准",
    conversationUid: "c1",
    hitlResolution: resolution,
  });
  await turnCtrl.runStream(client, runId);
}

stopBoard();
unsubTurn();
```
