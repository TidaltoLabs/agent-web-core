# `@tidaltolabs/agent-client`

> 零 UI 框架依赖的 Agent 服务端通信无头客户端：内置 SSE v1 增量帧解析、`?afterSeq=` 断网指数退避自动重连、一步/两步直连流式、会话 CRUD、页面刷新活跃运行探测及异步任务/审计台账请求封装。

---

## 安装

当前 `latest` 稳定线为 `0.5.0`，`v1.0.0-beta.6` 发布于 npm `beta` dist-tag（需配合 `@tidaltolabs/agent-protocol@1.0.0-beta.6`）：

```bash
pnpm add @tidaltolabs/agent-protocol@beta @tidaltolabs/agent-client@beta
# 或精确锁定版本
pnpm add @tidaltolabs/agent-protocol@1.0.0-beta.6 @tidaltolabs/agent-client@1.0.0-beta.6
```

## 快速示例

```ts
import { AgentClient, SessionStorageSeqStore } from "@tidaltolabs/agent-client";

const authToken = "your-access-token";

const client = new AgentClient({
  baseUrl: "/api/agent",
  seqStore: new SessionStorageSeqStore("my_app:"),
  getHeaders: async () => ({ Authorization: `Bearer ${authToken}` }),
});

// 1. 两步式：发起对话 -> 消费 SSE（断线自动携带最新 ?afterSeq= 重连）
const { conversationUid, runId } = await client.startTurn({
  message: "帮我分析 Q4 核心指标异常并导出报告",
  mode: "assistant",
});

await client.streamRun(runId, {
  conversationUid,
  onFrame: (frame) => {
    console.log(frame.seq, frame.event, frame.payload);
  },
});

// 2. 一步直连流式（POST /runs/stream）
await client.streamTurnDirect(
  { message: "给出本周概览", conversationUid, mode: "assistant" },
  { onFrame: (frame) => console.log("direct:", frame.event) }
);

// 3. 页面刷新后自动恢复未结束流，或查询会话详情（含历史 turnSnapshot）
await client.resumeConversation(conversationUid, {
  onFrame: (frame) => console.log("resumed:", frame),
});
const detail = await client.getConversationDetail(conversationUid);
const capabilities = await client.getCapabilities();
const turnAudits = await client.listTurnAudits({ conversationUid });
```

## 对齐后端端点（`agent-runtime` FastAPI 路由）

- `POST /runs` -> `{ conversationUid, runId }`（`startTurn`）
- `POST /runs/stream` -> `text/event-stream` 一步直连流式（`streamTurnDirect` / `streamDirect`）
- `GET /conversations` / `POST /conversations` -> 会话列表与创建（`listConversations` / `createConversation`）
- `GET /conversations/:conversationUid` -> 会话详情与历史快照（`getConversationDetail`）
- `PATCH /conversations/:conversationUid` / `DELETE /conversations/:conversationUid` -> 更新/删除会话（`updateConversation` / `deleteConversation`）
- `GET /conversations/:conversationUid/active-run` -> `{ activeRunId, lastSeq }`（`getActiveRun` / `resumeConversation`）
- `GET /runs/:runId/stream?afterSeq=0` -> `text/event-stream`（`streamRun`）
- `POST /runs/:runId/cancel` -> `{ cancelled }`（`cancelRun`）
- `GET /tasks` / `POST /tasks/:taskUid/cancel` -> 异步任务列表与取消（`listTasks` / `cancelTask`）
- `GET /artifacts/:artifactUid` -> 产物文件流下载 URL（`getArtifactUrl`）
- `GET /capabilities` -> 服务端公开能力清单（`getCapabilities`）
- `GET /audits/turns` / `GET /audits/tools` -> 回合与工具审计台账（`listTurnAudits` / `listToolAudits`）