# `@tidaltolabs/agent-client`

> 零 UI 框架依赖的 Agent 服务端通信无头客户端：内置 SSE v1 增量帧解析、`?afterSeq=` 断网指数退避自动重连、页面刷新活跃运行探测及异步任务台账请求封装。

---

## 安装

```bash
pnpm add @tidaltolabs/agent-protocol @tidaltolabs/agent-client
```

## 快速示例

```ts
import { AgentClient, SessionStorageSeqStore } from "@tidaltolabs/agent-client";

const client = new AgentClient({
  baseUrl: "/api/agent",
  seqStore: new SessionStorageSeqStore("my_app:"),
  getHeaders: async () => ({ Authorization: `Bearer ${token}` }),
});

// 1. 发起对话并流式消费（断线自动携带最新 ?afterSeq= 重连）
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

// 2. 页面刷新后自动恢复未结束流
await client.resumeConversation(conversationUid, {
  onFrame: (frame) => console.log("resumed:", frame),
});
```

## 对齐后端端点

- `POST /runs` -> `{ conversationUid, runId }`
- `GET /conversations/:conversationUid/active-run` -> `{ activeRunId, lastSeq }`
- `GET /runs/:runId/stream?afterSeq=0` -> `text/event-stream`
- `POST /runs/:runId/cancel` -> `{ cancelled }`
- `GET /tasks?conversationUid=...` -> `AsyncTaskRecord[]`
- `POST /tasks/:taskUid/cancel` -> `{ cancelled }`
- `GET /artifacts/:artifactUid` -> 产物文件流下载 URL
