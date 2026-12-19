# Changelog

所有重要变更都将记录在本文件中。格式遵循 Keep a Changelog。

## [1.0.0] - 2026-12-19

- **正式版 GA 发布**：`@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 基于 `v1.0.0-rc.3` 正式升版至 `1.0.0`（npm `latest: 1.0.0`），内部依赖统一对齐 `^1.0.0` 与 `"sideEffects": false`。

## [1.0.0-rc.3] - 2026-12-19

- `@tidaltolabs/agent-client`：`streamTurnDirect` 改用纯对象大小写不敏感合并请求头，不再经 `new Headers()` 强制小写。
- `@tidaltolabs/agent-state`：`ChartArtifactView` 扩展可选元字段（`caption`/`theme`/`height`/`aspectRatio`/`yamlFence`/`metadata`）并在归约与水合/脱水全链路对称透传。
- 统一内部依赖写法为 `^1.0.0-rc.3`；全 8 仓锁步对齐 `v1.0.0-rc.3`。

## [1.0.0-rc.2] - 2026-12-19

- `@tidaltolabs/agent-state`：`turn-reducer` 在同 `runId` 续流收到 `run_started` 时保留已有 `phase`/`transitions` 并透传 `runStartedExtra`（终态忽略迟到 `run_started`、非终态清零旧 `error`）；`chart` 帧可将 `idle` 推进至 `streaming`；导出 `ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus>` 且 `setLiveOverride`/`clearLiveOverride` 联动自动轮询启停。
- `@tidaltolabs/agent-client`：拆出 `StartTurnBaseRequest` 并开放 `StartTurnRequest` 索引签名（保持 `submitHitl` 具名字段类型安全）；`streamTurnDirect` 支持单次 `headers`/`credentials` 覆写；`resolveHeaders` 改为大小写不敏感去重覆盖且保留最终传入键名大小写。

## [1.0.0-rc.1] - 2026-12-18

- 为 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 补齐 `"sideEffects": false` 声明，并将 `@tidaltolabs/agent-state` 内部 `@tidaltolabs/agent-client` 依赖统一为 `workspace:*` 精确锁步；
- 同步对齐 `@tidaltolabs/agent-protocol@1.0.0-rc.1` 并全生态锁步升版至 `1.0.0-rc.1`（发布至 npm `rc` dist-tag）。

## [1.0.0-beta.12] - 2026-12-18

### 版本同步
- 将 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 随 `TidaltoLabs/agent-kit` 锁步升版至 `1.0.0-beta.12`，同步对齐 `@tidaltolabs/agent-protocol@1.0.0-beta.12`。

## [1.0.0-beta.11] - 2026-12-17

### 版本同步
- 将 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 随 `TidaltoLabs/agent-kit` 锁步升版至 `1.0.0-beta.11`，同步对齐 `@tidaltolabs/agent-protocol@1.0.0-beta.11`。

## [1.0.0-beta.10] - 2026-12-17

### 版本同步
- 将 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 统一升版至 `1.0.0-beta.10`，并同步对齐 `@tidaltolabs/agent-protocol@1.0.0-beta.10` 依赖基线。

## [1.0.0-beta.9] - 2026-12-17

### 版本同步
- 将 `@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 统一升版至 `1.0.0-beta.9`，并同步对齐 `@tidaltolabs/agent-protocol@1.0.0-beta.9` 依赖基线。

## [1.0.0-beta.8] - 2026-12-15

### 新增与同构对齐
- **Depth=0/1 子代理步骤四字段全链路透传（`agent-state`）**：`SubagentStepView`、`reduceTurnFrame`、`hydrateTurnState`、`dehydrateTurnState` 与 `toSubagentStepRecord` 同步支持 `stepIndex`、`phase`、`category`、`resultSummary`，`step_start`/`step_end` 同 ID 多帧增量合并不互覆；
- **`AuditStepInput.pack` 兜底映射（`audit-steps.ts`）**：允许直接传入对齐 `ToolAuditRecord` 的 `pack` 字段，在 `category` 缺省时自动回退至 `pack`；`@tidaltolabs/agent-client` 同步全仓锁步至 `1.0.0-beta.8`。

## [1.0.0-beta.7] - 2026-12-14

### 新增与修复
- **无头 HITL 表单控制与消死锁（`packages/agent-state/src/hitl-form.ts`）**：
  - 导出 `DEFAULT_PROTECTED_HITL_KEYS`、`getHitlRevisionMeta`、`stripProtectedHitlKeys`、`createInitialHitlFormValues`、`validateHitlFormValues`、`hasHitlFormChanges`、`isHitlTurnResolved` 与 `buildSafeHitlResolution`；
  - 严格 `camelCase` 读取无 `0.x` 垫片，修复 `Number(false) === 0` 布尔漏过校验漏洞，并在 `revisionsExhausted && action === "confirm"` 时强制剥离残留 `customInput` 根治修订上限死锁；`TurnController.buildFormHitlResolution` 降为薄封装复用；
- **并发子代理审计步骤同构归组（`packages/agent-state/src/audit-steps.ts`）**：
  - 新增导出 `groupSubagentAuditSteps`（输出与 `hydrateTurnState()` 100% 同构的 `SnapshotStepRecord[]`），维护 `claimedRoots` 按 `maxIdx` 升序绑定，彻底修复并发双子代理折叠到同一根步骤的缺陷，支持 `"synthesize" | "first_substep" | "flatten"` 三种孤立子步骤兜底策略。

## [1.0.0-beta.6] - 2026-12-14

### Removed (Breaking - RC API 预冻结与旧兼容清理)
- **强类型契约唯一化**：
  - `@tidaltolabs/agent-client` 删除本地重复 `HitlResolution` 接口定义，直接从 `@tidaltolabs/agent-protocol` 导入并重导出；
  - `EvidenceTableView`、`evidence_table`、`hydrateTurnState` 与 `dehydrateTurnState` 彻底移除 `spaceCode`/`spaceName` 旧兼容字段与双写（仅保留 `scopeCode`/`scopeName`）；
  - `normalizeTransitions` 移除 `from_phase`/`to_phase`/`timestamp_ms` 等 `snake_case` 兼容；
  - 移除 `reduceTurnFrame` 内 `advancePhaseToActTools` 越权阶段猜测与 `done`/`hydrateTurnState` 对 `telemetry.phase`/`telemetry.transitions` 的兜底读取，统一严格由第 19 类 `phase_changed` 维护 `phase` 与 `transitions`；
  - 移除 `SnapshotStepRecord` 冗余扩展类型断言及 `dedupeTurnDeliverables` 对 `{ charts, snapshot, customArtifactsById }` 的旧形状兼容；
  - `TurnController.buildHitlResolution()` / `buildFormHitlResolution()` 移除正则猜测逻辑，显式输出标准 `HitlAction`；`agent-state` 补齐导出 `TaskBoardControllerOptions`、`HitlAction` 与 `HitlResolution`。

## [1.0.0-beta.4] - 2026-12-13

### Added & Changed
- **客户端韧性与适配扩展（C25）**：`AgentClient` 精确捕获流读取异常包装 `SseStreamInterruptedError` 触发自动续流（不误吞用户回调异常），新增 `credentials`、`unwrapResponse`、`endpoints` 与 401 single-flight 刷新；放宽 `HitlResolution.selectedOptionId` 为可选并支持 `action`/`customInput`；
- **LT 归约器与多轮 HITL 支持**：`reduceTurnFrame` 增加含 `parked_hitl` 的终态锁、终态自动收敛残余 `running` 步骤、修复 `step_start` 重试字段重置、透传 `allowCustomInput`/`customInputLabel`/`customInputPlaceholder`；新增 `dehydrateTurnState`、`getTurnPhaseCategory`、`TurnController.loadState` 与多轮 `buildHitlResolution`/`buildFormHitlResolution`；
- **会话与任务看板竞态修复**：修复 `ConversationSessionController` 的 `activeRunId` 复活与切换会话 `streaming` 残留；`TaskBoardController` 引入按会话隔离的单调 `liveSeq` 并及时回收 `liveOverrides`。

## [1.0.0-beta.3] - 2026-12-13

### Added & Changed
- 升级对齐 `@tidaltolabs/agent-protocol@1.0.0-beta.3`，随 `TidaltoLabs/agent-kit` 全生态统一发布 `v1.0.0-beta.3`（npm `beta` tag），功能与归约逻辑与 `v1.0.0-beta.2` 保持一致。

## [1.0.0-beta.2] - 2026-12-13

### Added & Changed
- 升级对齐 `@tidaltolabs/agent-protocol@1.0.0-beta.2`（19 类 SSE 事件与 12 态真 LT 状态机契约）；
- `@tidaltolabs/agent-state`：
  - `reduceTurnFrame` 实时消费第 19 类 `phase_changed` 事件推进 `TurnViewState.phase` 与 `transitions`（兼容 `done.telemetry` 兜底及 `isTurnPhase` 校验）；支持 `content_reset` 记录 `contentResetReason` 及 `step_retry` 孤儿步骤自建；
  - 修复 `hydrateTurnState(snapshot)` 对合法空 `cleanContent: ""` 使用 `??` 严格保留、对 `tasks` 调用 `normalizeTaskStatus`、深拷贝隔离嵌套 `steps` / `subagentSteps`；
  - 修复 F5 冷启动刷新丢前半段 UI：`ConversationSessionController.selectConversation()` 与 `TurnController.resumeIfActive()` 在内存状态为空时强制以 `afterSeq=0` 回放缓冲帧；
  - 为 `TurnController` 新增 `applyFrames()` 批量归约、`FrameBatcher` RAF 合帧（含首帧零延迟刷出 `leadingImmediate`）、`ConversationSessionOptions.onReconnect` 重连回调透传及 `AbortError` 过滤；
- `@tidaltolabs/agent-client`：
  - 修复 `SessionStorageSeqStore` 写入配额超限降级内存存储后的读写一致性；
  - 修复 `streamRun` 在成功收帧后重置连续重试计数 `attempt`；
  - 改进 `sse-reader.ts` 按规范仅剥离 `data:` 后单个前导空格及原生 `abort` 中断响应、`task-board.ts` 轮询防重入与状态合并保护。

## [1.0.0-beta.1] - 2026-12-13

### Added & Changed
- 升级对齐 `@tidaltolabs/agent-protocol@1.0.0-beta.1`；
- `@tidaltolabs/agent-state`：
  - 重导出 `TurnPhase` 与 `TransitionRecord` 类型；
  - `TurnViewState` 新增 `phase: TurnPhase | null` 与 `transitions: TransitionRecord[]` 字段；
  - `reduceTurnFrame` 在流式推进期间按事件阶段自动维护 `phase` 并在 `done` 时同步提取 `telemetry.phase` 与 `telemetry.transitions`，`hydrateTurnState(snapshot)` 完整还原历史 `phase` 与 `transitions`。

## [0.5.0] - 2026-12-13

### Added & Changed
- 升级对齐 `@tidaltolabs/agent-protocol@^0.5.1`；
- `@tidaltolabs/agent-state`：
  - `StepCardView` 新增 `hidden` 与 `isMeta` 属性并在 `reduceTurnFrame`（`step_start`）与 `hydrateTurnState(snapshot)` 中完整透传与水合；
  - 新增导出 `getVisibleSteps(state)` 辅助函数，一键过滤隐藏/元步骤；
  - `SubagentStepView` 同步补齐并累加透传 `toolName`、`latencyMs`、`ok`、`errorCode` 与 `argsSummary`。

## [0.4.0] - 2026-12-11

### Added & Changed
- 对齐 `@tidaltolabs/agent-protocol@^0.4.0`（支持 **18 类标准 SSE v1 事件**）；
- `@tidaltolabs/agent-client` 新增 `streamTurnDirect()` 一步直连流式调用、`listConversations`/`createConversation`/`getConversationDetail`/`updateConversation`/`deleteConversation`、能力探活 `getCapabilities()` 及标准化审计查询 `listTurnAudits`/`listToolAudits()`；
- `@tidaltolabs/agent-state`：
  - **React 18/19 `useSyncExternalStore` 原生兼容**：`TurnController`、`TaskBoardController` 与新增 `ConversationSessionController` 全部缓存不可变 `this.state` 引用（状态未变时严格满足 `Object.is(getState(), getState())`）、实例箭头绑定 `getState`/`subscribe`，且 `subscribe(listener, options?)` 默认不在注册同步栈内立刻触发回调；
  - 支持第 18 类 `custom_artifact` 事件（`replace`/`merge`/`append`）、`artifactPlaceholders` 悬空清理、`hydrateTurnState(snapshot)` 与 `TurnController.hydrate()` 一键恢复历史轮次、`buildFormHitlResolution()` 动态表单与多选回执构造、`dedupeTurnDeliverables` 扩充 `customArtifacts` 去重；
  - 新增跨框架多轮会话编排器 `ConversationSessionController` 与 `normalizeConversationTurns()`。

## [0.3.0] - 2026-12-11

### Added & Changed
- 升级对齐 `@tidaltolabs/agent-protocol@^0.3.0`；
- `@tidaltolabs/agent-client`：`AgentClient` 改为每次请求动态解析 `fetchImpl ?? globalThis.fetch`（解决测试或运行期覆盖 `globalThis.fetch` 失效问题），并新增 `submitHitl()` 快捷回执提交方法；
- `@tidaltolabs/agent-state`：
  - `createFrameBatcher` 新增 `leadingImmediate`（默认 `true`）冷启动首 Token 零延迟立即刷帧并进入节流周期；
  - `turn-reducer` 将 `EvidenceTableView` 泛化为 `scopeCode`/`scopeName`（保留 `spaceCode`/`spaceName` 兼容），接入 `finishReason: "circuit_breaker"`、`finishReasonDetail` 与 `mergeTaskRecord()` 防回退合并，并新增导出多轮产出物去重函数 `dedupeTurnDeliverables()`；
  - `TaskBoardController` 接入 `mergeTaskRecord()` 并新增 `setFilter()`、`setPagination()`、`setLiveOverride()`/`clearLiveOverride()` 与 `onTaskCompleted` 完成回调。

## [0.2.0] - 2026-12-11

### Added & Changed
- 对齐 `@tidaltolabs/agent-protocol@^0.2.0`，支持 **17 类标准 SSE v1 事件**；
- `@tidaltolabs/agent-client` 新增一步流式方法 `streamDirect()`（自动识别 HTTP 200 JSON 业务信封错误、支持 `autoResumeOnDisconnect` 与 `onUnauthorized` 401 刷新重放）、增量缓冲解析 `drainSseBuffer()`/`parseRawSseFrame()` 与断流异常 `SseStreamInterruptedError`；
- `@tidaltolabs/agent-state` 补齐 `content_reset`、`context_compacted`、`step_retry`、`evidence_meta` 归约与扩展字段映射，新增 RAF 流式合帧调度器 `createFrameBatcher()`，并为 `TaskBoardController.startAutoRefresh()` 增加连续轮询错误熔断 `maxConsecutiveErrors`。

## [0.1.0] - 2026-12-10

### Added
- 发布 `@tidaltolabs/agent-client`：增量 SSE 解析器（支持跨 Chunk 拆分）、按 `afterSeq` 自动退避重连续流、`SeqCheckpointStore`（支持内存与 `sessionStorage`）、页面 F5 刷新续流及异步任务/取消接口。
- 发布 `@tidaltolabs/agent-state`：13 类 SSE v1 事件纯函数归约器 `reduceTurnFrame`、无头订阅控制器 `TurnController`（思考自动收起、工具/Subagent 嵌套卡片展开折叠、悬空图表占位符剔除、HITL 暂停）及异步任务看板控制器 `TaskBoardController`。
