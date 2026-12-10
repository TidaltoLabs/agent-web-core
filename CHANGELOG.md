# Changelog

所有重要变更都将记录在本文件中。格式遵循 Keep a Changelog。

## [0.1.0] - 2026-12-10

### Added
- 发布 `@tidaltolabs/agent-client`：增量 SSE 解析器（支持跨 Chunk 拆分）、按 `afterSeq` 自动退避重连续流、`SeqCheckpointStore`（支持内存与 `sessionStorage`）、页面 F5 刷新续流及异步任务/取消接口。
- 发布 `@tidaltolabs/agent-state`：13 类 SSE v1 事件纯函数归约器 `reduceTurnFrame`、无头订阅控制器 `TurnController`（思考自动收起、工具/Subagent 嵌套卡片展开折叠、悬空图表占位符剔除、HITL 暂停）及异步任务看板控制器 `TaskBoardController`。
