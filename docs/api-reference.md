# agent-web-core 完整 API 与参数参考

本文档列出 `@tidaltolabs/agent-client@1.0.0-beta.8` 与 `@tidaltolabs/agent-state@1.0.0-beta.8` 的完整导出接口、方法签名与配置选项。

---

## 1. `@tidaltolabs/agent-client`

### 1.1 `AgentClientOptions` 与端点配置

| 选项 | 类型 | 默认值 / 说明 |
|---|---|---|
| `baseUrl` | `string` | API 前缀（如 `"/api/agent"`） |
| `fetchImpl` | `typeof fetch` | 自定义 fetch 实现 |
| `getHeaders` | `() => Record<string, string> \| Promise<Record<string, string>>` | 每次请求动态注入认证头（SSE 流同样生效） |
| `onUnauthorized` | `() => Promise<void> \| void` | 收到 HTTP 401 时触发续期并自动重放 |
| `credentials` | `RequestCredentials` | 跨域 Cookie 策略（如 `"include"` / `"same-origin"`） |
| `unwrapResponse` | `<T>(raw: unknown, resp: Response) => T` | 自定义宿主统一信封解包钩子 |
| `endpoints` | `Partial<AgentClientEndpoints>` | 覆写任意 13 个端点路径或 URL 生成函数 |
| `seqStore` | `SeqCheckpointStore` | 断点序号存储（提供 `MemorySeqCheckpointStore` 与 `SessionStorageSeqStore(prefix="agent_kit_ckpt:", storage?)`） |
| `maxRetries` | `number` | 断线自动重连最大尝试次数（默认 `3`） |
| `initialBackoffMs` | `number` | 重连初始退避毫秒数（默认 `100`） |

### 1.2 `AgentClient` 方法全表

| 方法 | 返回值 | 说明 |
|---|---|---|
| `startTurn(req: StartTurnRequest)` | `Promise<StartTurnResponse>` | 两步式发起回合 `{ conversationUid, runId }` |
| `streamTurnDirect(req, options?)` / `streamDirect(path, init?, options?)` | `Promise<number>` | 一步流式发起并消费 SSE，返回最后 `seq`；支持 `autoResumeOnDisconnect` |
| `streamRun(runId: string, options?: StreamRunOptions)` | `Promise<number>` | 从指定 `afterSeq` 订阅并断网续流 SSE |
| `resumeConversation(conversationUid: string, options?: StreamRunOptions)` | `Promise<string \| null>` | 先查活跃运行，存在则自动接续订阅并返回 `activeRunId`，否则返回 `null` |
| `cancelRun(runId: string)` | `Promise<{ cancelled: boolean }>` | 取消活跃回合 |
| `listConversations(params?)` / `createConversation(req?)` | `Promise<ConversationSummary[]>` / `ConversationSummary` | 会话列表与新建 |
| `getConversationDetail(uid, params?)` / `updateConversation(uid, patch)` / `deleteConversation(uid)` | — | 获取详情（含历史 `CanonicalMessage`）、改名/摘要、删除 |
| `getActiveRun(conversationUid)` | `Promise<ActiveRunResponse>` | 查询 `{ activeRunId, lastSeq }` |
| `getCapabilities()` | `Promise<CapabilitiesResponse>` | 获取服务端模式、插件与能力特性表 |
| `listTurnAudits(params?)` / `listToolAudits(params?)` | `Promise<TurnAuditRecord[]>` / `ToolAuditRecord[]` | 审计台账查询 |
| `listTasks(params?)` / `cancelTask(taskUid)` | `Promise<AsyncTaskRecord[]>` / `{ cancelled: boolean }` | 异步后台任务查看与取消 |
| `getArtifactUrl(artifactUid)` / `downloadArtifact(artifactUid, init?)` | `string` / `Promise<Response>` | 产物下载链接与带鉴权下载 |

### 1.3 SSE 解析与异常类

- **SSE 增量解析 (`sse-reader.ts`)**：`drainSseBuffer(buffer) -> { frames, rest }`、`parseRawSseFrame(raw) -> SseEventFrame`、`readSseStream(stream, signal?) -> AsyncGenerator<SseEventFrame>`。
- **异常 (`errors.ts`)**：`AgentClientError`（含 `code`, `status`, `retryable`）、`SseStreamInterruptedError`（继承前者，携带 `lastSeq`, `runId`, `conversationUid`）。

---

## 2. `@tidaltolabs/agent-state`

### 2.1 纯函数状态机与水合 (`turn-reducer.ts`)

| 导出符号 | 签名 / 结构 | 说明 |
|---|---|---|
| `createInitialTurnState()` | `() -> TurnViewState` | 创建空回合初始视图状态 |
| `reduceTurnFrame(state, frame)` | `(TurnViewState, SseEventFrame) -> TurnViewState` | 不可变纯函数归约全 19 类事件帧（更新 `phase`, `transitions`, `steps`, `charts`, `customArtifacts`, `evidenceTables`, `pendingHitl`, `tasks` 等） |
| `hydrateTurnState(snapshot)` | `(TurnSnapshot) -> TurnViewState` | 从后端持久化 `TurnSnapshot` 恢复完整 UI 状态（含 `SubagentStepView` 的 `stepIndex`/`phase`/`category`/`resultSummary`） |
| `dehydrateTurnState(view)` | `(TurnViewState) -> TurnSnapshot` | 逆向导出持久化快照 |
| `getVisibleSteps(state)` | `(Pick<TurnViewState, "steps">) -> StepCardView[]` | 过滤 `hidden === true` 或 `isMeta === true` 步骤 |
| `dedupeTurnDeliverables(view)` | `(TurnViewState) -> DeliverableDedupeResult` | 去重正文重复交付物与图表 |
| `getTurnPhaseCategory(phase)` | `(TurnPhase \| null \| undefined) -> TurnPhaseCategory` | 将 12 态阶段分类为前端 6 类 UI 展示分类（`"preparing" \| "thinking" \| "executing" \| "synthesizing" \| "paused" \| "terminal"`） |

### 2.2 状态控制器 (`turn-controller.ts`, `conversation-session.ts`, `task-board.ts`)

- **`TurnController`**：
  - `subscribe(listener, options?: SubscribeOptions) -> () => void`、`getState() -> TurnViewState`
  - `reset()`、`hydrate(snapshot)`、`loadState(view)`、`applyFrame(frame)`、`applyFrames(frames)`
  - `toggleThinking(collapsed?)`、`toggleStep(stepId, expanded?)`、`setAllStepsExpanded(expanded)`、`markCancelled(reasonDetail?)`
  - `buildHitlResolution(...)`、`buildFormHitlResolution(...)`、`runStream(client, runId, options?)`、`resumeIfActive(client, conversationUid, options?)`
- **`ConversationSessionController`**：
  - `constructor(options: ConversationSessionOptions)`、`getState()`、`subscribe(listener)`
  - `setMode(mode)`、`loadConversations(params?)`、`createConversation(req?)`、`selectConversation(uid)`
  - `sendMessage(text, options?)`、`submitHitl(resolution, message?)`、`cancelActiveRun()`、`dispose()`
  - `normalizeConversationTurns(messages: readonly CanonicalMessage[]) -> SessionTurnItem[]`
- **`TaskBoardController`**：
  - `subscribe`、`onTaskCompleted(cb)`、`bindConversation(uid)`、`setFilter(patch)`、`setPagination(page, pageSize?)`
  - `refresh(client, uid?)`、`startAutoRefresh(client, opts)`、`stopAutoRefresh()`、`applyFrame(frame)`、`cancelTask(client, taskUid)`、`setLiveOverride` / `clearLiveOverride`

### 2.3 HITL 表单助手 (`hitl-form.ts`) & 子代理审计归组 (`audit-steps.ts`) & 微批 (`frame-batcher.ts`)

- **`hitl-form.ts`**：
  - `DEFAULT_PROTECTED_HITL_KEYS`（14 个防篡改保留键，含 `draftId`/`roundNum`/`maxRevisions`/`revisionsExhausted`/`protectedKeys` 及其历史映射防重放键）
  - `getHitlRevisionMeta(request)` -> `{ roundNum, maxRevisions, revisionsExhausted, draftId }`
  - `stripProtectedHitlKeys(values, requestOrKeys?, extra?)`
  - `createInitialHitlFormValues(request)`、`validateHitlFormValues(request, values)`、`hasHitlFormChanges(request, values)`
  - `isHitlTurnResolved(turns, turnIndex, options?)`、`buildSafeHitlResolution(request, params)`
- **`audit-steps.ts`**：`groupSubagentAuditSteps(records: ReadonlyArray<AuditStepInput>, options?: GroupSubagentAuditStepsOptions) -> SnapshotStepRecord[]`（`missingParentStrategy?: "synthesize" | "first_substep" | "flatten"`）。
- **`frame-batcher.ts`**：`createFrameBatcher<T>(onFlush: (frames: T[]) => void, options?: FrameBatcherOptions<T>) -> FrameBatcher<T>`（`push` / `flush` / `cancel`）。
