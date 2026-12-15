# agent-web-core 跨仓对接契约

`agent-web-core` 位于前端消费边界，直接镜像对接 Python 后端 `agent-runtime`、`agent-protocol` 与 `agent-plugins`。

---

## 1. 全链路数据流

```mermaid
flowchart LR
    BE["agent-runtime (16 个 HTTP/SSE 端点)"] -- "camelCase SSE v1 帧" --> CL["@tidaltolabs/agent-client"]
    CL -- "SseEventFrame + seq 检查点" --> ST["@tidaltolabs/agent-state"]
    ST -- "TurnViewState / SessionState / TaskBoardState" --> UI["宿主前端 / agent-web-demo"]
    PG["PostgreSQL TurnSnapshot JSONB"] -- "GET /conversations/:uid -> hydrateTurnState" --> ST
```

---

## 2. 重点跨仓对接约束

### 2.1 与 `agent-protocol` 对接

- `@tidaltolabs/agent-client` 内部 `parseRawSseFrame` 直接委托给 `@tidaltolabs/agent-protocol` 的 `parseSseFrame`，线缆严禁出现未迁移的 `snake_case`（例如后端若仍发送 `step_id` 会在解析瞬间抛出 `ProtocolValidationError`）。
- `@tidaltolabs/agent-state` 严格遵循 **`SubagentStepView` 原生 4 字段**（`stepIndex`、`phase`、`category`、`resultSummary`）与 `phase_changed` 单一阶段真相源，宿主 UI 可直接读取，无需在业务层再额外维护 `substepExtras` 临时映射表。

### 2.2 与 `agent-plugins` 对接（HITL / Report / Excel）

- **HITL 多轮修订闭环**：当后端 `agent-plugins.hitl_confirm.MultiRoundHitlConfirmHook` 发出带 `metadata.round` / `metadata.maxRevisions` / `metadata.revisionsExhausted` 等元数据（或业务追加的 `draftId` / `protectedKeys` / `roundNum`）的表单卡时，前端必须用 `getHitlRevisionMeta`（自动兼容读取 `roundNum ?? round`）控制修订按钮可用状态，用 `buildSafeHitlResolution` 封装上送载荷并调用 `session.submitHitl(resolution)`。
- **异步导出任务与文件下载**：收到 `async_task_created` / `async_task_updated` 后，`TaskBoardController.applyFrame` 立即唤醒轮询，任务进入 `succeeded` 时使用 `client.getArtifactUrl(task.artifact.artifactUid)` 或 `downloadArtifact` 获取带服务端权限校验的文件流。

### 2.3 与 `agent-web-demo` 对接

- `agent-web-demo` 是基于 Vue 3 + Vite 的官方参考实现，完整展示了如何将 `ConversationSessionController`、`TurnController`、`TaskBoardController` 与 `markdown-kit` 工具（`@tidaltolabs/markdown-stream` 的 `parseRichStreamSegments` 锚点拆解、`@tidaltolabs/markdown-mermaid` 的 `validateMermaidSource` 安全校验与 `@tidaltolabs/table-export` 的 CSV/XLSX 导出）集成联动，供各类企业门户直接参照或按需挂载独立图表渲染组件。
