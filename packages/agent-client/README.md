# `@tidaltolabs/agent-client`

> 零 UI 框架依赖的 Agent 服务端通信无头客户端：内置 SSE v1 增量帧解析、`?afterSeq=` 断网指数退避自动重连、401 续期重放、一步/两步直连流式、会话 CRUD、页面刷新活跃运行探测及异步任务/审计台账请求封装。

---

## 安装

当前总仓统一预发布基准为 **`1.0.0-beta.8`**（需配合 `@tidaltolabs/agent-protocol@1.0.0-beta.8`）：

```bash
pnpm add @tidaltolabs/agent-protocol@1.0.0-beta.8 @tidaltolabs/agent-client@1.0.0-beta.8
# 或跟随 npm beta dist-tag
pnpm add @tidaltolabs/agent-protocol@beta @tidaltolabs/agent-client@beta
```

## 快速示例

```ts
import { AgentClient, SessionStorageSeqStore } from "@tidaltolabs/agent-client";

const client = new AgentClient({
  baseUrl: "/api/agent",
  credentials: "include",
  seqStore: new SessionStorageSeqStore("my_app:"),
  getHeaders: async () => ({ Authorization: `Bearer ${getAccessToken()}` }),
  onUnauthorized: async () => await refreshToken(),
});

// 1. 两步式：发起对话 -> 消费 SSE（断线自动携带最新 ?afterSeq= 重连）
const { conversationUid, runId } = await client.startTurn({
  message: "帮我分析 Q4 核心指标异常并导出报告",
  mode: "assistant",
});

await client.streamRun(runId, {
  conversationUid,
  onReconnect: (ev) => console.warn("重连:", ev.attempt, ev.afterSeq),
  onFrame: (frame) => {
    console.log(frame.seq, frame.event, frame.payload);
  },
});

// 2. 一步直连流式（POST /runs/stream，支持断流自动无缝切换 streamRun 续流）
await client.streamTurnDirect(
  { message: "给出本周概览", conversationUid, mode: "assistant" },
  {
    autoResumeOnDisconnect: true,
    onFrame: (frame) => console.log("direct:", frame.event),
  }
);

// 3. 页面刷新后自动恢复未结束流，或查询会话详情与台账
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
- `GET /runs/:runId/stream?afterSeq=0` -> `text/event-stream`（`streamRun`）
- `POST /runs/:runId/cancel` -> `{ cancelled }`（`cancelRun`）
- `GET /conversations` / `POST /conversations` -> 会话列表与创建（`listConversations` / `createConversation`）
- `GET /conversations/:conversationUid` -> 会话详情与历史快照（`getConversationDetail`）
- `PATCH /conversations/:conversationUid` / `DELETE /conversations/:conversationUid` -> 更新/删除会话（`updateConversation` / `deleteConversation`）
- `GET /conversations/:conversationUid/active-run` -> `{ activeRunId, lastSeq }`（`getActiveRun` / `resumeConversation`）
- `GET /tasks` / `POST /tasks/:taskUid/cancel` -> 异步任务列表与取消（`listTasks` / `cancelTask`）
- `GET /artifacts/:artifactUid` -> 产物文件流下载（`getArtifactUrl` / `downloadArtifact`）
- `GET /capabilities` -> 服务端公开能力清单（`getCapabilities`）
- `GET /audits/turns` / `GET /audits/tools` -> 回合与工具审计台账（`listTurnAudits` / `listToolAudits`）

完整参数与错误处理请参阅 [使用指南](../../docs/guide.md) 与 [API 参考](../../docs/api-reference.md)。
