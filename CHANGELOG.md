# Changelog

所有重要变更都将记录在本文件中。格式遵循 Keep a Changelog。

## [1.5.1] - 2026-12-30

### 修复与加固
- 同步锁步升级根工作区、`@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 至 `1.5.1`，并对齐 `@tidaltolabs/agent-protocol` 依赖边界至 `^1.5.1`。
- **流取消 `body.cancel` 安全守卫与幂等一次性取消**：
  - `transport-port.ts`：新增 `safeCancelReadableBody` 守卫 `body.cancel` 存在性并隔离同步/异步异常；在 `wrapFetchResponse` 与 `createCustomTransport` 中增加一次性 `cancelled` 幂等标志并隔离 `raw.cancel` 异常。
  - `sse-stream.ts`：`consumeSseResponse` 区分 `usesReadableBody`，进入 `readSseStream` 前若已 `aborted` 则安全单次取消 `resp`；`usesReadableBody=true` 时交由 `readSseStream` 内部 `reader.cancel` 取消而不重复调用 `resp.cancel`，纯 `AsyncIterable` 路径通过 `respCancelled` 保证单次取消。
- **`readSseStream` 防双次 cancel 与同步抛错隔离（`R15-WEB P1-1/P1-2`）**：
  - `sse-reader.ts`：新增 `sourceCancelled` 一次性幂等标志，确保运行中 `abort()`、预取消与正常退出下 `reader.cancel()` / `asyncIter.return()` 最多仅调用 1 次；为所有取消调用增加存在性检查与 `try/catch` + `Promise.resolve().catch` 隔离同步与异步抛错，保证预取消与 `finally` 分支必执行 `reader.releaseLock()`。
- **401 重放前裸 port 异常隔离（`R15-WEB P2-1`）**：
  - `http-transport.ts` / `transport-port.ts`：为 401 重放前 `resp.cancel?.()` 包裹 `try/catch`，隔离裸 `AgentTransportPort` 同步抛错。
- **`getHeaders` 放宽 `string | undefined`**：
  - `endpoints.ts` / `http-transport.ts` / `transport-port.ts`：将 `getHeaders` 返回类型放宽为支持 `undefined` 值键（`Record<string, string | undefined>`），同步放宽 `mergeHeadersCaseInsensitive` 参数类型并保持跳过 `undefined` 与原型污染防护。
- **回归测试**：新增 `v151_cancel_and_headers.test.ts` 覆盖缺失 `body.cancel`、同步/异步抛错隔离、分离计数器单次取消、锁释放、裸端口 401 单飞刷新及 `getHeaders` 类型与运行时过滤。

## [1.5.0] - 2026-12-30

### 新增与加固
- 同步锁步升级根工作区、`@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 至 `1.5.0`，并对齐 `@tidaltolabs/agent-protocol` 依赖边界至 `^1.5.0`。
- **`@tidaltolabs/agent-client`（B-P0 平台无关传输端口与异步断点存储）**：
  - 新增 `transport-port.ts` 并根导出 `AgentTransportPort`、`AgentTransportRequest`/`AgentTransportResponse`、`CustomTransportAdapter`、`UnauthorizedMiddlewareOptions`、`FetchAgentTransport`、`createCustomTransport`（兼容 Axios `arraybuffer`/JSON/`Blob` 与大小写不敏感头归一化）、`withUnauthorizedSingleFlight`（并发 401 单飞刷新重放 + `refreshEpoch` 防陈旧二次刷新 + 可外置 `isUnauthorized`/`parseError`）及 `adaptTransportPortToEvolveAdmin`。
  - 接入 `AgentHttpTransport`、`AgentClient`（新增 `transport`/`isUnauthorized`/`parseError` 选项，注入 `transport` 时不再依赖全局 `fetch`）、`SseStreamRunner` 与 `readSseStream`（兼容 `AsyncIterable<Uint8Array | string>` 与原生 `ReadableStream`）以及 `CheckpointAdminClient`（支持共享 `AgentTransportPort`）。
  - 放宽 `SeqCheckpointStore` 返回类型为 `T | Promise<T>`，并在 `AgentClient`、`SseStreamRunner` 与 `ConversationSessionController` 中安全 `await` 异步存储调用。
- **`@tidaltolabs/agent-state`（最小结构端口与合帧透传）**：
  - 新增并导出 `TurnClientPort`、`ConversationSessionClientPort`、`TaskBoardClientPort` 最小结构化客户端接口（与 `AgentClient` 100% 兼容）。
  - 新增 `ConversationSessionOptions.frameBatcherOptions` 透传支持。
- **G1 / G2 / G4 前端契约适配**：
  - **G1**：在 `CheckpointRecord`、`CheckpointDetailResponse`、`RuntimeRoutingPolicy` 补齐 `epochCompatible`/`staleEpoch`，在 `UpdateRoutingRequest` 补齐 `forceOverride`/`reason`。
  - **G2**：保留 `parseEvalReportDiagnostics` 现有 2 参签名兼容性，支持 `fallbackSummary` 字段级互补合并、`surfaceFiles` 回落累加 `promptChars`、严守嵌套 `passRate` `null !== 0`，并新增导出 `mergeEvalReportDiagnostics`。
  - **G4**：在 `EvolveNarrativeFacts` 新增 `durationMs`（仅有效 ISO 时间戳且 `finishedMs >= startedMs` 时返回 `Math.round(diff)`，否则 `null`）。
- **修复（`R14-WEB` 红队审计全量闭环）**：
  - **静默 SSE abort**：`consumeSseResponse` 优先消费 `resp.body ?? resp.stream?.()`；`readSseStream` 对纯 `AsyncIterable` 路径以 `Promise.race` 响应 abort 并配合 `resp.cancel()`；`readableStreamToAsyncIterable` 在 `finally` 补齐 `reader.releaseLock()`。
  - **严格 ISO `durationMs`**：`computeDurationMs` 改用严格 ISO 8601 正则（强制完整日期时间与显式 `Z`/`[+-]HH:MM` 时区），回读校验 UTC 日历分量以拒绝 V8 进位、垃圾串及非法偏移。
  - **异步 `resume` 竞态**：`executeResumeIfActive` 将异步 `getConversationRun` 纳入 `try/catch` 与 `epoch` 门控，并在 `getConversationRun` 与 `clearConversationRun` 后复查 `isDisposed()`/`isStale(epoch, ac)`。
  - **防双层 401 刷新**：`withUnauthorizedSingleFlight` 返回对象挂内部 Symbol 标记，`AgentHttpTransport` 构造期检测到与 `onUnauthorized` 叠用时抛出 `DUPLICATE_UNAUTHORIZED_MIDDLEWARE`。
  - **异步 `seqStore` 异常隔离**：`startTurn` 与 `consumeSseResponse` 隔离本地 `seqStore` 的 `save`/`clear`/`flush` 异常防终态后误重连或丢弃已创建 Turn；`streamRunInternal` 读取断点异常包裹为不可重试 `SEQ_STORE_ERROR`。
  - **`TriggerEvolveRunResponse`**：新增并导出 `TriggerEvolveRunDispatchRef` / `TriggerEvolveRunResponse` 覆盖 `job_dispatcher` 响应形态；`triggerEvolveRun` 支持泛型且默认保持 `EvolveRunRecord` 兼容。
  - **`304` 语义统一**：`wrapFetchResponse` 与 `createCustomTransport` 均置 `ok: true`，`AgentHttpTransport.requestJson` 对 `204`/`205`/`304` 均返回 `undefined`。
  - **`surfaceFiles` 去重与字段级互补合并**：`computeSurfaceFilesPromptChars` 按非空 `path` 去重；`mergeEvalViews` 对 `diag`/`regression`/`holdout`/`replayStats` 改为字段级互补合并。
  - **无 `TextDecoder` UTF-8 兜底**：`sse-reader` 复用 `transport-port` 的 `decodeUtf8Bytes`/`encodeUtf8Bytes`，提供宿主缺失 `TextDecoder`/`TextEncoder` 时的跨 chunk 纯 JS UTF-8 流式兜底解码。

## [1.4.1] - 2026-12-30

### 新增与加固
- 同步锁步升级根工作区、`@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 至 `1.4.1`，并对齐 `@tidaltolabs/agent-protocol` 依赖边界至 `^1.4.1`。
- **`@tidaltolabs/agent-state`（F1 契约收紧）**：
  - `parseEvolveReplayStats`：新增 `toNullableUnitInterval` 强制校验 `hitRate` 落在 `[0, 1]` 闭区间（越界/`NaN`/`Infinity` 归为 `null`）；要求至少 1 个受识别字段有效（含显式数组 `missedTools`/`missed_tools`），全空或全非法返回 `null`，部分有效时未传字段保持 `null` 不伪造 `0`。
  - `flattenThreeSetDiagnostics`：新增 `options.includeZeroCounts`（默认 `false`），默认过滤 `count <= 0` 的失败码行。
  - `formatShortSha`：新增第 3 参数 `fallback = "unknown"`，保持 1/2 参调用向后兼容。
- **`@tidaltolabs/agent-state`（F6 纯结构化摘要构建器）**：
  - 新增 `evolve-narrative.ts` 并从包入口导出 `buildEvolveNarrativeFacts` 及配套只读类型，兼容 `EvolveRunDiagnosticsView` 与 `EvalReportDiagnosticsView`，输出零硬编码 UI 文案的 `outcomeCategory`、`deltas`（严守 `null !== 0`）、`outcomeDimensions`、`topFailures`/`totalFailureCount`（聚合 `candidate ?? baseline`）、`replaySafety`（Fail-Closed）与 `tokenUsage`。
  - 顶层缺失 `replayStats` 时支持从 `outcomes[*].replayStats` 执行 Fail-Closed 保守聚合；`stage` 为空且 `gatePassed=true` 或 `decision=PROMOTE_CANDIDATE` 时归类为 `awaiting_review`。
- **修复（`R13` 红队审查全量核销，3 项 P1 + 3 项 P2）**：
  - **P1-1**：`aggregateOutcomeReplayStats` 对缺失 `replayStats`、混合缺失 `hits`/`misses` 与矛盾显式低 `hitRate` 严格执行 Fail-Closed 并兼容原始 `snake_case`。
  - **P1-2**：`buildEvolveNarrativeFacts` 的 `deltas` 锁定已存在的 `candidate`/`eval` 集合快照，显式 `null` 不再穿透回落。
  - **P1-3**：`EvalReportDiagnosticsView` / `parseEvalReportDiagnostics` 透传 `decision`，消除分类死路径。
  - **P2-4/5/6**：`flattenThreeSetDiagnostics` 严格校验 `number` 非负安全整数；`buildDeltaItem` 校验 `[0, 1]` 区间；`highReasoningRatioThreshold` 显式 `null` 不回退；`parseEvolveReplayStats` 全非法数组返回 `null`。

## [1.4.0] - 2026-12-30

### 新增与加固
- 同步锁步升级根工作区、`@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 至 `1.4.0`，并对齐 `@tidaltolabs/agent-protocol` 依赖边界至 `^1.4.0`。
- **`@tidaltolabs/agent-state`**：
  - 新增 `evolve-diagnostics.ts` 并导出 5 个零 DOM/零 UI 纯函数诊断解析器（`parseEvolveTokenBreakdown`、`parseEvolveReplayStats`、`parseEvalReportDiagnostics`、`parseEvolveRunDiagnostics`、`flattenThreeSetDiagnostics`）及配套强类型，严守 `null` 保真、双命名兼容、零 DDL `reasoning_tokens` 回落与 `bestCandidate -> best_candidate -> candidate` 优先级链。
  - `checkpoint-series.ts` 下沉并导出 `DEFAULT_OVERFIT_GAP_THRESHOLD`、`detectOverfitWarnings`、`formatShortSha` 及 `OverfitWarningItem`。
- **`@tidaltolabs/agent-client`**：
  - 新增导出框架无关响应契约 `EvolveAdminRawResponse` 与 `EvolveAdminHeadersLike`，升级 `EvolveAdminTransport` 兼容原生 WHATWG `Response` 及 `Headers`/`Record`/`{get}` 响应头与多种响应体读取。
  - 跨环境传输层加固：修复 `resolveFetch` 绑定 `globalThis`、`Headers`/`URLSearchParams` 全局守卫与 `SessionStorageSeqStore` 构造期 `SecurityError` 安全降级。
- **修复（`R12` 审查全量闭环，5 项 P1 + 4 项 P2）**：
  - 收紧负分/非负安全整数与严格十进制字符串校验，过拟合阈值比较增加 `1e-9` IEEE 754 容差；
  - `parseFailureBreakdown` 使用 `null` 原型过滤原型链危险键，trim 撞键改为累加计数；
  - `mergeHeadersCaseInsensitive` 拦截原型污染键、跳过 `undefined`、跨 realm `Headers` 鸭子类型识别并统一多值逗号拼接；
  - `CheckpointAdminClient` 增加纯 JS UTF-8 `decodeUtf8Bytes` 兜底，修补 `readHeader`/`readErrorBodyText`/304/空体 200 与 `appendQuery` fragment/数组展开/RFC 3986 编码；
  - 阻止顶层显式 `null` 穿透回落、`pickCandidateRaw` 跳过空对象、`SessionStorageSeqStore` 增加删除 tombstone 防配额失败后旧值复活。

## [1.3.2] - 2026-12-30

### 新增
- `@tidaltolabs/agent-client` 新增并根导出 `EvolveReplayStats`（兼容 `camelCase` 与 `snake_case` 可选字段）。
- `EvolveOutcomeSummary` 与 `CheckpointEvalSummary` 补齐可选 `replayStats`/`replay_stats`，`CheckpointEvalSummary` 补齐可选 `candidate` 对齐 `eval_report.json`。
- 同步锁步升级 `@tidaltolabs/agent-protocol` 依赖边界至 `^1.3.2`。

## [1.3.1] - 2026-12-30

### 新增与修复
- 依 `TidaltoLabs/agent-kit` 全仓严格锁步纪律，根工作区、`@tidaltolabs/agent-client` 与 `@tidaltolabs/agent-state` 统一升版至 **`1.3.1`**（npm `latest=1.3.1`），依赖 `@tidaltolabs/agent-protocol` 对齐至 `^1.3.1`。
- **`@tidaltolabs/agent-client`**：
  - 新增并导出 `EvalSampleNote`、`EvalSetSummaryView`、`EvolveOutcomeSummary` 与 `EvolveTokenBreakdown` 强类型；
  - 向后兼容扩展 `CheckpointEvalSummary`（补充 `diag`/`regression`/`holdout`、`baseline`、`bestCandidate`/`best_candidate`、`outcomes`、`tokenBreakdown`/`token_breakdown`，以及 `tool_error_rate`、`avg_steps`、`tokensUsed`/`tokens_used`、`costUsd`/`cost_usd`、`gateVerdict`/`gate_verdict` 可选只读字段）；
  - 在 `EvolveRunRecord` 显式补充 `promptTokens`/`completionTokens`/`cachedTokens`/`reasoningTokens` 可选只读字段。
- **`@tidaltolabs/agent-state`**：
  - 在 `CheckpointConvergencePoint` 与 `normalizeCheckpointConvergencePoint` 支持可选透传 `reasoningTokens`/`reasoning_tokens`；新增零 DDL 回落读取逻辑，当顶层缺失或为 `null`/`undefined` 时回落读取 `evalSummary.token_breakdown.reasoning_tokens`（按 `acceptSnakeCase` 兼容 `eval_summary`、`tokenBreakdown` 与 `reasoningTokens`），并严格保持顶层优先及非负整数校验。

## [1.3.0] - 2026-12-29

### 正式版切正说明（GA）
- 汇总 `v1.3.0-rc.1 ~ rc.2` 及 GA 收口修复，正式锁步切正发布 **`1.3.0`**（npm `latest=1.3.0`），依赖 `@tidaltolabs/agent-protocol` 对齐至 `^1.3.0`。
- **`@tidaltolabs/agent-client`**：
  - 新增独立轻量 `CheckpointAdminClient`（覆盖全部管理端点、`assertValidCheckpointId` 与 401 single-flight）及 `parseContentDispositionFilename`；
  - 新增泛型分页接口 `CheckpointPageResult<T>` 与 `EvolveRunListResult`（保留 `CheckpointListResult` 继承兼容），在 `CheckpointAdminClient` 与 `AgentClient` 提供 `listCheckpointsPage` / `listEvolveRunsPage`（大小写无关解析 `X-Total-Count` / `X-Has-More`），支持 `unwrapResponse` 企业信封单次解包（含 `AgentClient` 委托透传）；
  - 新增 `downloadCheckpointArchiveWithMeta`（解析 `filename*` 与 `X-Checkpoint-Sha256`）；
  - `CheckpointStatus` 扩为 7 态（新增 `approved`）；`CanaryRoutingRule` 增补 `superadminOnly` 与 `allowAttributes`；
  - 对齐嵌套详情与检视契约（`CheckpointDetailResponse` / `CheckpointInspectionResponse` / `CheckpointInspectionSurfaceFile` / `CheckpointInspectionSurfaceDiff`）及 `TriggerEvolveRunRequest` / `CancelEvolveRunResponse`，并在 `EvolveRunRecord` 显式补充 `overfitSuspected` 与 `evalSummary`。
- **`@tidaltolabs/agent-state`**：
  - 增强 `normalizeCheckpointSeriesState`（支持 `tenantScope` 过滤、`triggerSource` 透传、严格保留未评项 `null` 不转 `0`），在 `CheckpointConvergencePoint` 与 `normalizeCheckpointConvergencePoint` 补充 `overfitSuspected` / `overfit_suspected` 布尔透传，并提供 `detectOverfitSuspected` 纯函数过拟合嫌疑检测；
  - 新增 `pickCheckpointProvenance` Pin-on-Ingress（拒空串/防撕裂元组），并完成 `conversation-session.ts` 模块化拆分（闭环 **O2**，零破坏性导出变更）。

## [1.3.0-rc.2] - 2026-12-29

### 新增与对齐
- **`@tidaltolabs/agent-client`**：新增独立轻量 `CheckpointAdminClient`（覆盖全部 11 个管理方法）与 `parseContentDispositionFilename`，支持 `downloadCheckpointArchiveWithMeta`（解析 `filename*` 与 `X-Checkpoint-Sha256`）、`unwrapResponse` 企业信封解包（兼容 `(raw, response) => unknown`）；`CheckpointStatus` 扩为 7 态（新增 `approved`）；`CanaryRoutingRule` 增补 `allowAttributes`；对齐嵌套 `CheckpointDetailResponse` / `CheckpointInspectionResponse`（新增导出 `CheckpointInspectionSurfaceFile` / `CheckpointInspectionSurfaceDiff`）及 `TriggerEvolveRunRequest` / `CancelEvolveRunResponse` 契约，并增补默认详情/检视/演进触发取消端点。
- **`@tidaltolabs/agent-state`**：增强 `normalizeCheckpointSeriesState` 支持 `tenantScope` 过滤与 `triggerSource` 透传，新增纯判定函数 `detectOverfitSuspected` 过拟合嫌疑检测，严格保持未评项 `null` 不转 `0`。
- 依 `TidaltoLabs/agent-kit` 全仓严格锁步纪律，双包与根工作区统一升版至 `1.3.0-rc.2`，依赖 `@tidaltolabs/agent-protocol` 升至 `^1.3.0-rc.2`。

## [1.3.0-rc.1] - 2026-12-29

### 新增与修复
- **`@tidaltolabs/agent-client`**：新增 5 个 Checkpoint / Evolve 管理端点（401 single-flight + Blob 下载 + `assertValidCheckpointId`），并在 `CanaryRoutingRule` 补齐 `superadminOnly` 与后端 1:1 对齐；收紧 `assertValidCheckpointId` 正则并覆盖 `updateRouting`。
- **`@tidaltolabs/agent-state`**：新增 `CheckpointSeriesState`（严格保留 `null` 未评语义）与 `pickCheckpointProvenance` Pin-on-Ingress（拒空串/防撕裂元组）；完成 `conversation-session.ts` 模块化拆分（闭环 **O2**，零破坏性导出变更）。
- 依 `TidaltoLabs/agent-kit` 全 9 仓 / 13 包严格锁步纪律，双包与根工作区统一升版至 `1.3.0-rc.1`，依赖 `@tidaltolabs/agent-protocol` 升至 `^1.3.0-rc.1`。

## [1.2.0] - 2026-12-21

### 正式版切正说明（GA）
- 经两大生产业务宿主（`huanxi-menagement` 与 `big-data-project`）基于 `v1.2.0-rc.3` 联合复验并签字 **`Go for v1.2.0 GA`**，且通过 `agent-kit` `R07` 终局深度自审与三轮双路红队复审（**`PASS · 0 P0 / 0 P1`**），与 `v1.2.0-rc.3` **零业务逻辑差异**锁步切正发布正式版 `1.2.0`（npm `latest=1.2.0`）。
- 汇总 `v1.2.0-rc.1 ~ rc.3` 核心演进：`hydratePersistedTurn` / `normalizePersistedTurnSnapshot`、`cloneMutable`、`camelizeLegacyMetadataKeys` 与 `legacyMetadataKeyAliases`（三档确定性优先级 `原键 > alias > camelize`、防原型污染）、`hydrateTurnState` `customArtifacts` 贯通 `itemOptions`、无表态零 404、`sse-reader` 零分配熔断与 `maxTotalReconnects`、发布校验精确边界正则。

## [1.2.0-rc.3] - 2026-12-21

### 修复与加固
- **`@tidaltolabs/agent-state`【P1-10】`mergeLegacyMetadata` 确定性三档优先级（`turn-snapshot.ts`）**：写入顺序拆分为第 1 轮原键（`targetKey === key`）> 第 2 轮显式 `legacyMetadataKeyAliases` > 第 3 轮通用 `camelizeLegacyMetadataKeys`，彻底消除键序相关行为，并保持原型污染键拦截与绝不覆写已存在键语义。
- **`@tidaltolabs/agent-state`【P1-11】`hydrateTurnState` 的 `customArtifacts` 贯通 `itemOptions`（`turn-snapshot.ts` / `persisted-hydrate.ts`）**：复刻 `normalizePersistedTurnSnapshot` 的 `readDualField` + `mergeLegacyMetadata(..., itemOptions)` 处理并跳过空 `artifactId`，复用共享 `CUSTOM_ARTIFACT_CAMEL_KEYS` / `CUSTOM_ARTIFACT_ALL_KEYS` 常量，确保直调 `hydrateTurnState` 时 `acceptSnakeCase` / `legacyMetadataFields` / `camelizeLegacyMetadataKeys` / `legacyMetadataKeyAliases` 一致生效。
- **发布校验【P1-9】（`.github/scripts/release-check.mjs`）**：收紧 CHANGELOG 节标题正则边界，杜绝正式版 `1.2.0` 误匹配预发布节 `## [1.2.0-rc.2]`。
- **预发布版本对齐 `v1.2.0-rc.3`**：`@tidaltolabs/agent-client`、`@tidaltolabs/agent-state` 与工作区根包统一升版至 `1.2.0-rc.3`（外部 `@tidaltolabs/agent-protocol` 依赖暂维持 `^1.2.0-rc.2`）。

## [1.2.0-rc.2] - 2026-12-20

### 新增与安全加固
- **`@tidaltolabs/agent-state` 旧版顶层扩展字段键名规范化（`turn-types.ts` / `turn-snapshot.ts` / `persisted-hydrate.ts`）**：
  - `PersistedNormalizeOptions` 新增可选 `camelizeLegacyMetadataKeys?: boolean`（默认 `false`）与 `legacyMetadataKeyAliases?: Readonly<Record<string, string>>`（显式重命名表，优先级高于通用驼峰化，零业务硬编码）；
  - `turn-snapshot.ts` 新增纯函数 `snakeToCamelKey(key)`（安全保留无下划线键、前导/尾随下划线）与 `LegacyMetadataKeyOptions`，扩展 `mergeLegacyMetadata(src, baseMeta, standardKeys, legacyMode, keyOptions?)`（保持 4 参向后兼容）；
  - 目标键优先级：`Object.hasOwn(aliases, key)` → `camelize ? snakeToCamelKey(key) : key` → 原 `key`；严格拦截源键或目标键命中 `__proto__` / `constructor` / `prototype` 的项以防原型污染，同层显式键优先且绝不覆盖 `metadata` 中已存在的目标键；
  - 贯通 `normalizeEvidenceTableView`、`normalizeChartArtifactView`、`hydrateTurnState`、`normalizePersistedTurnSnapshot`（含 `charts`、`customArtifacts`、`evidenceTables`）、`hydratePersistedTurn` 与 `normalizeConversationTurns` 等全部归一化入口。
- **预发布版本对齐 `v1.2.0-rc.2`**：`@tidaltolabs/agent-client`、`@tidaltolabs/agent-state` 与工作区根包统一升版至 `1.2.0-rc.2`（本阶段 `@tidaltolabs/agent-protocol` 依赖暂维持 `^1.2.0-rc.1`）。

## [1.2.0-rc.1] - 2026-12-20

### 新增
- **`@tidaltolabs/agent-state` 统一历史 Hydrator（`persisted-hydrate.ts`）**：
  - 新增并导出 `PersistedNormalizeOptions`、`normalizePersistedTurnSnapshot(raw, options?)` 与 `hydratePersistedTurn(raw, options?)`，容错解析历史 `snake_case`/`camelCase`（显式 `camelCase` 始终优先），自动将旧版顶层扩展字段（如 `scopeCode`/`scope_code`/`exportTicket`/`export_ticket`/`space_code`/`sql`）安全归并进 `metadata`（不覆盖已有同名键），产出与流式 SSE 归约态同构的 `TurnViewState`；
  - 平滑增强 `normalizeEvidenceTableView<TMeta>(raw, options?)`、`normalizeChartArtifactView(raw, options?)`（无额外参数时 100% 保持 `v1.1` 行为）、`normalizeConversationTurns(messages, options?)`（同时识别 `msg.metadata?.turnSnapshot ?? msg.metadata?.turn_snapshot`）与 `hydrateTurnState(snapshot, options?)`（缺失 `status` 时按 `phase`/`error`/`pendingHitl`/`finishReason` 安全推导，最终回退 `fallbackStatus ?? "completed"`）。
- **`@tidaltolabs/agent-state` `readonly` 消费友好辅助（`turn-clone.ts`）**：
  - 新增并导出 `DeepMutable<T>`、`cloneMutable<T>(value)`、`toMutableChartOption(chart)` 与 `toMutableEvidenceTable<TMeta>(table)`（Vue 3 `Proxy` 安全、防循环引用与 `__proto__` 原型污染）。
- **多语言默认文案覆盖（P2-5）**：
  - `ConversationSessionOptions` 新增可选 `messages`（`cancelReason`、`hitlFallbackMessage`、`conversationsDisabledError`），`resolveHitlFallbackMessage` 支持可选第二参数 `defaultLabel`，`AgentClientOptions` 新增可选 `defaultHitlSubmitMessage`（默认均保持简体中文向后兼容）。

### 修复与韧性加固
- **P1-2（`conversation-session.ts`）**：无表模式/404 结束流时（`finishStreamWithoutDetail`）将已完成且非空的 `activeTurn` 追加至 `turns`（按 `runId` 防重复），避免下一轮 `sendMessage()` 重置蒸发上一轮助手回答；`selectConversation` 与 `resumeIfActive` 补齐 `conversationsEnabled` 守卫与 404 降级，无表模式下零 `GET /conversations/` 请求。
- **P1-4（`seq-store.ts`）**：`saveRunCheckpoint` 节流 pending 阶段不再逐帧调用同步 `sessionStorage.getItem` + `JSON.parse`，仅复用当前节流窗候选版本号（避免虚增 `localVer` 误绕过同毫秒跨 Tab tombstone），延迟至真正 `commit()` 时读取最新远端版本。
- **P2-1（`sse-reader.ts` / `sse-stream.ts`）**：`readSseStream` 新增可选 `maxBufferBytes`（默认 4 MiB，超限抛出不可重试 `SSE_BUFFER_OVERFLOW`）；`SseStreamRunner` 与 `AgentClientOptions` 新增可选 `maxTotalReconnects` 全局累计重连预算（默认 20），防止每吐 1 帧就断流的故障代理无限重连。
- **P2-2（`turn-reducers-artifacts.ts`）**：`applyAsyncTaskCreated` 优先采纳载荷自带 `conversationUid`（对齐 `task-board.ts`）。
- **安全加固（`turn-clone.ts`）**：`deepClone` 跳过 `__proto__` 键，防止下游朴素浅拷贝意外触发原型链污染。

## [1.1.0] - 2026-12-20

### 正式版发布（GA）
- 经两大真实业务宿主（`huanxi-menagement` 与 `big-data-project`）基于 `v1.1.0-rc.3` 联合验收并签字确认 **`Go for v1.1.0 GA`**，正式由 `1.1.0-rc.3` 切正发布稳定版 `1.1.0`（npm `latest=1.1.0`），`@tidaltolabs/agent-protocol` 依赖收敛为 `^1.1.0`。
- 完整能力与破坏性变更汇总见下方 `1.1.0-rc.1`、`1.1.0-rc.2` 与 `1.1.0-rc.3` 条目；本切正提交零业务逻辑改动。

## [1.1.0-rc.3] - 2026-12-20

### 修复与对齐
- **`@tidaltolabs/agent-state`**：在根入口 `packages/agent-state/src/index.ts` 补齐 `normalizeEvidenceTableView` 与 `normalizeChartArtifactView` 顶层导出，支持消费端直接从 `@tidaltolabs/agent-state` 导入调用，并补充根入口泛型类型与深拷贝隔离单测。
- **版本锁步与契约对齐**：`@tidaltolabs/agent-client`、`@tidaltolabs/agent-state` 与工作区根包锁步升版至 `1.1.0-rc.3`，`@tidaltolabs/agent-protocol` 依赖边界统一升级为 `^1.1.0-rc.3`。

## [1.1.0-rc.2] - 2026-12-20

### 新增与对齐
- **`@tidaltolabs/agent-state`**：`EvidenceTableView` 与 `normalizeEvidenceTableView` 增加可选默认泛型 `<TMeta extends Record<string, unknown> = Record<string, unknown>>`（`metadata?: Readonly<TMeta>`），对齐 `@tidaltolabs/agent-protocol@1.1.0-rc.2` 的 `EvidenceTablePayload<TMeta>` 并保持无泛型消费 100% 兼容。
- **版本锁步与契约验证**：`@tidaltolabs/agent-client`、`@tidaltolabs/agent-state` 与工作区根包锁步升版至 `1.1.0-rc.2`，`@tidaltolabs/agent-protocol` 依赖边界统一升级为 `^1.1.0-rc.2`；补充 `EvidenceTableView<TMeta>` 泛型与默认消费及 `HitlResolution` 对称性测试。

## [1.1.0-rc.1] - 2026-12-19

### 破坏性变更
- **`@tidaltolabs/agent-state` 对齐 M29a 协议精简与 D35 语义**：
  - `EvidenceTableView` 移除 `scopeCode`、`scopeName`、`exportTicket`，新增 `metadata?: Record<string, unknown>`；
  - `TurnViewState` 与 `dehydrateTurnState` 移除 `sqlTrace`；
  - `done` 帧 `finishReason: "circuit_breaker"` 归约语义改为 `status: "error"`、`phase: "failed"`，并将 `running` 主/子步骤收敛为 `"error"`。
- **`@tidaltolabs/agent-state` HITL 默认修订上限对齐后端**：`getHitlRevisionMeta` 的 `maxRevisions` 缺省值由 `2` 调整为 `3`，且 `maxRevisions === 0` 时判定 `revisionsExhausted: true`。

### 新增
- **`@tidaltolabs/agent-client`**：
  - `AgentClientOptions` 新增 `maxBackoffMs`（默认 `30_000`）与 `jitter`（默认 `true`，Equal jitter `[0.5*exp, exp]`）；
  - 公开通用受鉴权方法 `request()`、`requestJson<T>()`（兼容 HTTP `204`/`205` 与空体直接返回 `undefined`，JSON 解析失败抛出 `INVALID_JSON_RESPONSE`）与 `requestBlob()`；
  - `SeqCheckpointStore` 扩展可选 `flush()` / `dispose()`，导出 `StorageLike`、`MemorySeqStoreOptions`、`SessionStorageSeqStoreOptions`；`MemorySeqCheckpointStore` 与 `SessionStorageSeqStore` 支持容量淘汰、内部 `_savedAt` TTL、Leading+Trailing 按 `runId` 节流、同会话旧 `runId` 孤儿清理及 `${prefix}__index__` 索引。
- **`@tidaltolabs/agent-state`**：
  - 对齐 `markdown-echarts-py` 规范：`ChartArtifactView` 新增 `echartsTheme?: string | null`，并将 `height` / `aspectRatio` 扩展兼容为 `string | number | null` / `number | string | null`（`turn-snapshot.ts` 往返无损保留）；
  - `turn-reducer.ts` 拆分为 `turn-types.ts`、`turn-clone.ts`（Vue 3 `Proxy` 安全深拷贝，防循环引用与 `__proto__` 污染）、`turn-snapshot.ts` 与 `turn-reducer.ts`（保持原导入路径 100% 兼容）；
  - `hydrateTurnState` 与 `TurnController.hydrate` 新增可选 `HydrateTurnStateOptions | number` 参数，按显式值 > `snapshot.lastSeq` > `snapshot.telemetry?.lastSeq` > `0` 保留真实 `lastSeq`；
  - `TaskBoardController` 新增 `ghostGraceRefreshes`（默认 `1`）与 `dispose()`；
  - `ConversationSessionController` 新增 `deleteConversation()` 与 `resumeIfActive()`。

### 修复
- **`@tidaltolabs/agent-client`**：
  - **P0-8**：以私有 `UserCallbackError` 隔离 `onFrame` 异常（原样抛出且绝不触发重连），幂等去重提前至 `run_started` 改写之前，仅在 `onFrame` 成功后推进游标与写入检查点，非终态退出统一调用 `seqStore.flush?.()`；
  - `streamDirect` 切换 `streamRun` 前补齐首次重连退避等待与 `signal.aborted` 复查；
  - 401 Single-Flight 引入 `refreshEpoch` 防止陈旧并发请求二次刷新，并用 `Promise.resolve().then(...)` 捕获同步抛错且失败不递增 `refreshEpoch`，刷新失败统一包装为不可重试的 `UNAUTHORIZED_REFRESH_FAILED`（`status: 401`）；
  - `SessionStorageSeqStore` 对 `QuotaExceededError` 逐批淘汰旧条目重试，彻底写满时保留内存镜像且不永久置 `storageUnavailable = true`；
  - `sse-reader` 正确处理跨 chunk 孤立末尾 `\r`、纯 `\r` 行尾及预中止 `await reader.cancel()`；
  - `deleteConversation` 兼容 HTTP 204 回退 `{ deleted: true }`；`downloadArtifact` 复用 `request()`；修正 `getArtifactUrl` JSDoc 明确不携带自定义请求头。
- **`@tidaltolabs/agent-state`**：
  - 并发子代理步骤按 `(subagentId, stepId)` 联合键匹配；`error` 终态与 `TurnController.markCancelled` 统一清理悬空占位符、更新占位符列表并自动折叠思考（`markCancelled` 同时将 running 主/子步骤置 `ok: false`）；`custom_artifact` `merge`/`append` 使用自有属性安全赋值防 `__proto__` 原型污染；归约与水合/脱水全链路深拷贝易变嵌套字段；
  - `TaskBoardController` 回收持续缺失幽灵任务与跨会话任务，刷新归零即停表，`startAutoRefresh` 引入 `autoRefreshToken` 代际隔离与 `disposed` 守卫；
  - `hitl-form` 修复 `isHitlTurnResolved` 正则 `/g`/`/y` `lastIndex` 污染、`createInitialHitlFormValues` 显式 `null` 回落默认值并保留假值，补齐 `select`/`multiselect` 与公历/闰年 `date` 校验；
  - `frame-batcher` 新增 `hasEmittedLeading` 消除单帧/慢速流空转 RAF；
  - `ConversationSessionController` 新增 `syncingTurnController` 消除双广播、`selectConversation` 同步历史最后助手轮次且有 `activeRunId` 时直接调用 `streamRun`、`resumeIfActive` 非热续流默认强制冷重置 `afterSeq=0`（显式 `afterSeq > 0` 跳过重置）、`loadConversations` 独立 `listEpoch` 不打断在途流、覆盖全部会话生命周期自动 `taskBoard.bindConversation`、`cancelActiveRun` 先冲刷批处理器再读 `runId` 并捕获远端取消异常、`handleIncomingFrame` 顺序收敛且 `batcher` 回调加 `disposed` 守卫（失败路径即时取消待刷批次）；
  - `packages/agent-state/package.json` 的 `prepare` 脚本移除跨目录耦合。
- **M35b 重构、协议对齐与韧性加固**：
  - **P0-B HITL `revise`/`cancel` 防 HTTP 422 冲突**：`hitl-form.ts`（`buildSafeHitlResolution`）与 `turn-controller.ts`（`buildHitlResolution`）对齐后端 `schemas.py`，统一收敛 `resolvedApproved = resolvedAction === "confirm"`（`revise`/`cancel` 默认且强制 `approved: false`，`confirm` 强制 `approved: true`），严禁矛盾组合；
  - **P0-C 前后端脱敏键集合对齐**：`DEFAULT_PROTECTED_HITL_KEYS` 补齐 `sql`、`export_ticket`、`exportTicket`、`ticket_id`、`ticketId`、`space_code`、`spaceCode`、`datasource_id`、`datasourceId`（仅剥离用户可编辑 `values`，保留顶层审批元信息）；
  - **M34a 协议 19 联判别联合与归约对齐**：消费 `@tidaltolabs/agent-protocol` 新版 19 联判别联合 `SseEventFrame`，消除 `turn-reducer.ts` 全部业务 `as XxxPayload` 类型断言；公共视图类型补齐 `readonly`/`readonly T[]` 与 `DoneUsage`（camelCase `reasoningTokens`）；`evidence_meta.citations` 切换复用协议层 `mergeCitations()`；补齐终态守卫、非 `failed` 终态收到 `error`/`circuit_breaker` 保护、`phase_changed` 合法邻接与连续性校验、重复 `step_start` 保留关系标识/`retries`/`subagentSteps`；
  - **上帝文件重写与拆分（总源码 6,250 → 6,094 LOC）**：`seq-store.ts`（897 → 471 LOC）废除 3-key + 5 内存 Map + 伪事务回滚，重写为单 key `${prefix}state` 原子 JSON 读写 + 版本号/时间戳/短 TTL `tombstones` 写前合并防双 Tab 覆盖与节流删除复活（配合 `unpersistedIds` 杜绝 `fallback` 幽灵读，同会话覆盖同步清理旧 `pending`，超配额时仍保留删除操作）；`client.ts`（1,043 → 413 LOC）拆分为 `endpoints.ts`（235）、`http-transport.ts`（254）、`sse-stream.ts`（306）、`client.ts`（413）；`turn-reducer.ts`（842 → 440 LOC）拆分为 `turn-reducers-helpers.ts`（206）、`turn-reducers-steps.ts`（222）、`turn-reducers-artifacts.ts`（165）、`turn-reducer.ts`（440）；`conversation-session.ts`（844 → 597 LOC）拆出 `conversation-hydrate.ts`（131）并预留 `beforeSeq`/`afterSeq`/`limit` 长会话游标分页参数；
  - **控制器韧性加固与红队复审修复**：`buildSafeHitlResolution`（`kind="approval"` 且 `confirm`）与 `TurnController.buildHitlResolution` 自动透传受信顶层 `toolName`/`argumentsHash` 并剥离 `payload` 及 `payload.values` 中的全部敏感/受保护键；`turn-reducer` 在终态收到迟到 `done` 帧时保留既有 `finishReason`/`finishReasonDetail`/`totalMs`/`totalSteps`/`usage`/`telemetry` 不被覆写；`AgentClient` 全部 REST 方法透传可选 `signal?: AbortSignal`；`cancelActiveRun` 改用 `pendingCancelEpochs: Set<number>` 支持连续「取消 → 再发」不丢取消，在 `startTurn` 返回 `runId` 后自动补发 `cancelRun`；`sendMessage` 正常流结束回刷后同步 `activeTurn`；`TaskBoardController.bindConversation` 切会话时保留轮询上下文不再永久杀死轮询；`resumeIfActive` 在 Run 刚结束瞬间自动回刷最新会话详情；`batchFrames: true` 下维护影子最新归约状态，确保 `onFrame(frame, state)` 始终收到最新状态。
- **M37-Fix（R04 盲审 P0/P1 全量收口）**：
  - **P0-C HITL 断链与脱敏对称**：`hitl-form.ts` 与 `turn-controller.ts` 在 `kind === "approval"` 时无论 `confirm`/`cancel`/`revise` 均从受信 `request.metadata` 注入顶层 `toolName`（**仅 `confirm` 注入 `argumentsHash`**）；`stripProtectedHitlKeys` 升级为大小写不敏感、自动双向展开 `snake_case ↔ camelCase` 并递归深清理嵌套对象/数组（含 `WeakSet` 循环引用防爆栈与最大深度截断，与后端 `_sanitize.py` 100% 安全对称）；
  - **REPRO6 `TaskBoardController`**：`cancelTask` 经 `mergeTaskRecord` 坚守终态单调保护并检查 `disposed`；`bindConversation` 切换会话清空旧任务映射与 `activeCount` 并清理失效在途引用；`refresh(client, undefined)` 保留既有 `boundConversationUid`，引入 `refreshInFlightEpoch` 防止快切 `A->B->A` 复用失效 Promise；
  - **REPRO7c + P0-G `ConversationSessionController`**：`FrameBatcher` 新增可选 `hasPending()`，`batchFrames: true` 挂起窗口内 `unsubTurn` 仅增量同步 UI 折叠字段（`thinking.collapsed`/`autoCollapsed` 与各 `step.expanded`）至 `latestReducedTurn`，不覆写领先影子状态；新增 `conversationsEnabled?: boolean` 与 `setConversationsEnabled(enabled)`，流结束后若关闭会话持久化或 `getConversationDetail` 返回 HTTP 404 则优雅保留流式归约结果与 `activeTurn`；
  - **REPRO8 `turn-reducer.ts`**：`applyDone` 与 `applyError` 终态守卫改用 `isTerminalTurnState(state)`，完整覆盖 `phase === null` 时的 `"error"`/`"completed"`/`"cancelled"`/`"refused"` 终态保护；
  - **P1 `endpoints.ts` 与 `seq-store.ts`**：`endpoints.ts` 全部公开请求/响应/配置接口补齐 `readonly`/`readonly T[]`，`CapabilitiesResponse.features` 显式补强 `readonly conversations?: boolean`；`SessionStorageSeqStore` 在 `getRunCheckpoint`/`getConversationRun` 命中 `pending` 时回查远端 `tombstones`/`convTombstones`，并新增 `tombstoneVersions`/`convTombstoneVersions` 防止同毫秒「先删后重建」误杀合法新记录。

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
