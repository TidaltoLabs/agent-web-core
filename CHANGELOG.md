# Changelog

所有重要变更都将记录在本文件中。格式遵循 Keep a Changelog。

## [0.2.0] - 2026-12-11

### Added & Changed
- 对齐 `@tidaltolabs/agent-protocol@^0.2.0`，支持 **17 类标准 SSE v1 事件**；
- `@tidaltolabs/agent-client` 新增一步流式方法 `streamDirect()`（自动识别 HTTP 200 JSON 业务信封错误、支持 `autoResumeOnDisconnect` 与 `onUnauthorized` 401 刷新重放）、增量缓冲解析 `drainSseBuffer()`/`parseRawSseFrame()` 与断流异常 `SseStreamInterruptedError`；
- `@tidaltolabs/agent-state` 补齐 `content_reset`、`context_compacted`、`step_retry`、`evidence_meta` 归约与扩展字段映射，新增 RAF 流式合帧调度器 `createFrameBatcher()`，并为 `TaskBoardController.startAutoRefresh()` 增加连续轮询错误熔断 `maxConsecutiveErrors`。

## [0.1.0] - 2026-12-10

### Added
- 发布 `@tidaltolabs/agent-client`：增量 SSE 解析器（支持跨 Chunk 拆分）、按 `afterSeq` 自动退避重连续流、`SeqCheckpointStore`（支持内存与 `sessionStorage`）、页面 F5 刷新续流及异步任务/取消接口。
- 发布 `@tidaltolabs/agent-state`：13 类 SSE v1 事件纯函数归约器 `reduceTurnFrame`、无头订阅控制器 `TurnController`（思考自动收起、工具/Subagent 嵌套卡片展开折叠、悬空图表占位符剔除、HITL 暂停）及异步任务看板控制器 `TaskBoardController`。
