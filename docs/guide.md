# agent-web-core 使用指南

本指南说明如何在实际 Vue / React 企业前端项目中落地 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state`。

---

## 1. 一体化接入 vs 底层组合接入

- **方式 A（推荐，多轮完整对话页面）：`ConversationSessionController`**
  - 一站式封装 `client.listConversations` / `getConversationDetail` / `startTurn` / `streamTurnDirect` / 刷新自动 `resumeConversation` / `submitHitl` / `cancelActiveRun`，自带微批刷帧避免高频 `content_delta` 导致 Vue/React 重渲染卡顿。
- **方式 B（精细自定义单轮流/嵌入卡片）：`AgentClient` + `TurnController` + `createFrameBatcher`**
  - 通过 `TurnController.subscribe(listener)` 与 `TurnController.getState()`（配合 `subscribe` 的默认订阅语义）对接任何响应式容器（React `useSyncExternalStore(ctrl.subscribe, ctrl.getState)` 或 Vue 3 `shallowRef`）。

---

## 2. SSE 断点续传与 401 无感刷新机制

1. **检查点持久化（`SessionStorageSeqStore`）**：
   - 每收到一帧 `seq > cursor` 的事件，`AgentClient` 自动把 `{ conversationUid, runId, lastSeq, updatedAt }` 存入 `sessionStorage`；收到 `done` 或 `error` 终态时自动清理检查点。
2. **断网重连与跨步长退避**：
   - 网络中断（`SseStreamInterruptedError`）时按 `initialBackoffMs`（默认 `100ms`）指数退避（最多 `maxRetries`，默认 `3` 次）自动向 `GET /runs/:runId/stream?afterSeq=<lastSeq>` 续传，去重跳过 `frame.seq <= state.cursor`。
   - 浏览器 F5 刷新后调用 `client.resumeConversation(uid, options)`（或直接使用 `ConversationSessionController.selectConversation`），自动先探测 `GET /conversations/:uid/active-run` 并回放缺失事件。
3. **企业认证与统一 JSON 信封解包**：
   - `onUnauthorized` 在 HTTP 401 时异步刷新 Token 后重放同一请求一次；
   - 若服务端业务接口把结果包在 `{ code: 0, data: T }`，传入 `unwrapResponse: (raw) => (raw as any).data ?? raw`；同时若 SSE 端点返回 `200 application/json` 业务报错信封，客户端会自动拦截并抛出 `AgentClientError`。

---

## 3. HITL 多轮修订与防“耗尽死锁”

针对报告大纲审批/表单修订等多轮 HITL 场景（最多允许 N 次修订），直接使用 `hitl-form.ts` 助手：

1. **解析修订轮次上限**：`const meta = getHitlRevisionMeta(pendingHitl)` 读取 `roundNum`、`maxRevisions`、`revisionsExhausted`、`draftId`。当 `revisionsExhausted === true` 时禁用「继续修订」按钮，仅保留「确认执行」或「取消」。
2. **创建初始值与校验**：`createInitialHitlFormValues(pendingHitl)` 自动从 `initialValues` 与 `fields[].defaultValue` 回填，并通过 `validateHitlFormValues` 校验必填与枚举。
3. **安全提交与反注入（`buildSafeHitlResolution`）**：自动剥离 `DEFAULT_PROTECTED_HITL_KEYS` 与请求 `metadata.protectedKeys`，防止服务端状态机私有计数被客户端修改或重放。
4. **判断历史轮是否已消解 HITL（`isHitlTurnResolved`）**：准确识别用户恢复对话、取消或后续产出交付物状态，防止历史暂停卡反复弹窗死锁。

---

## 4. 高频流式微批与历史审计还原

- **`createFrameBatcher`**：将短时间（如 16ms/animationFrame）内涌入的几十条 `content_delta` / `thinking_delta` 合并刷新 UI，减少主线程掉帧。
- **`groupSubagentAuditSteps`**：当从审计接口（`/audits/tools`）拉取历史执行详情而不是读取 `TurnSnapshot` 时，调用该函数即可按与 `hydrateTurnState` 完全对齐的算法还原父/子步骤折叠树。
- **`dedupeTurnDeliverables`**：统一清理正文与附件区的重复表格或悬空占位符。
