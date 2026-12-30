/**
 * Checkpoint 版本生命周期状态（对齐 A12 §四参考模型，7 态）。
 */
export type CheckpointStatus =
  | "draft"
  | "eval_passed"
  | "approved"
  | "canary"
  | "active"
  | "rejected"
  | "archived";

/**
 * Checkpoint 版本来源：人工创建或 Harness² 离线演进产出。
 */
export type CheckpointOrigin = "manual" | "harness2_evolve";

/**
 * 单个评测样本的脱敏判定摘要说明（兼容 `camelCase` 与 `snake_case` 线格式）。
 */
export interface EvalSampleNote {
  readonly caseId?: string;
  readonly case_id?: string;
  readonly passed?: boolean;
  readonly stage?: string;
  readonly reason?: string;
  readonly [key: string]: unknown;
}

/**
 * 单个评测集合（`diag` / `regression` / `holdout`）的可观测摘要视图。
 */
export interface EvalSetSummaryView {
  readonly name?: string;
  readonly passRate?: number | null;
  readonly pass_rate?: number | null;
  readonly sampleSize?: number;
  readonly sample_size?: number;
  readonly passedCount?: number | null;
  readonly passed_count?: number | null;
  readonly failureBreakdown?: Readonly<Record<string, number>> | null;
  readonly failure_breakdown?: Readonly<Record<string, number>> | null;
  readonly sampleNotes?: readonly EvalSampleNote[];
  readonly sample_notes?: readonly EvalSampleNote[];
  readonly [key: string]: unknown;
}

/**
 * 离线录播回放命中与样本统计摘要（兼容 `camelCase` 与 `snake_case` 线格式，不含参数或返回值原文）。
 */
export interface EvolveReplayStats {
  readonly hits?: number;
  readonly misses?: number;
  readonly missedTools?: readonly string[];
  readonly missed_tools?: readonly string[];
  readonly realHandlerCalls?: number;
  readonly real_handler_calls?: number;
  readonly fixtureEntries?: number;
  readonly fixture_entries?: number;
  readonly recordedCalls?: number;
  readonly recorded_calls?: number;
  readonly skippedCalls?: number;
  readonly skipped_calls?: number;
  readonly totalCalls?: number;
  readonly total_calls?: number;
  readonly hitRate?: number | null;
  readonly hit_rate?: number | null;
  readonly uniqueTools?: readonly string[];
  readonly unique_tools?: readonly string[];
  readonly offlineOnly?: boolean;
  readonly offline_only?: boolean;
  readonly onMiss?: string;
  readonly on_miss?: string;
  readonly fixtureSha256?: string;
  readonly fixture_sha256?: string;
  readonly [key: string]: unknown;
}

/**
 * 单条演进提案在静态校验、影子 Probe 与三集门禁后的结果摘要。
 */
export interface EvolveOutcomeSummary {
  readonly proposalId?: string;
  readonly proposal_id?: string;
  readonly dimension?: "INV" | "DOM" | string;
  readonly status?: string;
  readonly retriedValidation?: boolean;
  readonly retried_validation?: boolean;
  readonly validationErrors?: readonly string[];
  readonly validation_errors?: readonly string[];
  readonly shadowInterceptions?: number;
  readonly shadow_interceptions?: number;
  readonly gateVerdict?: Readonly<Record<string, unknown>> | null;
  readonly gate_verdict?: Readonly<Record<string, unknown>> | null;
  readonly eval?: Readonly<Record<string, unknown>> | null;
  readonly replayStats?: EvolveReplayStats | null;
  readonly replay_stats?: EvolveReplayStats | null;
  readonly [key: string]: unknown;
}

/**
 * 演进任务 Token 细项累加视图（兼容 `camelCase` 与 `snake_case` 线格式）。
 */
export interface EvolveTokenBreakdown {
  readonly promptTokens?: number;
  readonly prompt_tokens?: number;
  readonly completionTokens?: number;
  readonly completion_tokens?: number;
  readonly cachedTokens?: number;
  readonly cached_tokens?: number;
  readonly reasoningTokens?: number;
  readonly reasoning_tokens?: number;
  readonly [key: string]: unknown;
}

/**
 * 三集评测得分摘要（未评分项严格保持 `null`，禁止伪造为 `0`）。
 * 向后兼容 `v1.3.0`，并在 `v1.3.1` 可选承载 `baseline` / `best_candidate` 对比、
 * `outcomes` 提案结果与 `token_breakdown` 用量细项，在 `v1.3.2` 可选承载
 * `candidate` 与 `replayStats` / `replay_stats`。
 */
export interface CheckpointEvalSummary {
  readonly diagScore?: number | null;
  readonly regressionScore?: number | null;
  readonly holdoutScore?: number | null;
  readonly toolErrorRate?: number | null;
  readonly tool_error_rate?: number | null;
  readonly avgSteps?: number | null;
  readonly avg_steps?: number | null;
  readonly promptChars?: number | null;
  readonly tokensUsed?: number | null;
  readonly tokens_used?: number | null;
  readonly costUsd?: number | null;
  readonly cost_usd?: number | null;
  readonly gatePassed?: boolean | null;
  readonly gateVerdict?: Readonly<Record<string, unknown>> | null;
  readonly gate_verdict?: Readonly<Record<string, unknown>> | null;
  readonly diag?: EvalSetSummaryView | null;
  readonly regression?: EvalSetSummaryView | null;
  readonly holdout?: EvalSetSummaryView | null;
  readonly baseline?: {
    readonly diag?: EvalSetSummaryView | null;
    readonly regression?: EvalSetSummaryView | null;
    readonly holdout?: EvalSetSummaryView | null;
    readonly [key: string]: unknown;
  } | null;
  readonly candidate?: {
    readonly diag?: EvalSetSummaryView | null;
    readonly regression?: EvalSetSummaryView | null;
    readonly holdout?: EvalSetSummaryView | null;
    readonly [key: string]: unknown;
  } | null;
  readonly bestCandidate?: {
    readonly diag?: EvalSetSummaryView | null;
    readonly regression?: EvalSetSummaryView | null;
    readonly holdout?: EvalSetSummaryView | null;
    readonly [key: string]: unknown;
  } | null;
  readonly best_candidate?: {
    readonly diag?: EvalSetSummaryView | null;
    readonly regression?: EvalSetSummaryView | null;
    readonly holdout?: EvalSetSummaryView | null;
    readonly [key: string]: unknown;
  } | null;
  readonly outcomes?: readonly EvolveOutcomeSummary[] | null;
  readonly tokenBreakdown?: EvolveTokenBreakdown | null;
  readonly token_breakdown?: EvolveTokenBreakdown | null;
  readonly replayStats?: EvolveReplayStats | null;
  readonly replay_stats?: EvolveReplayStats | null;
  readonly [key: string]: unknown;
}

/**
 * 不可变 Checkpoint 版本记录。
 */
export interface CheckpointRecord {
  readonly runtimeKey: string;
  readonly tenantScope?: string;
  readonly checkpointId: string;
  readonly parentId?: string | null;
  readonly appVersion: string;
  readonly appBaseCommit: string;
  readonly minCodeVersion?: string | null;
  readonly contentSha256: string;
  readonly status: CheckpointStatus;
  readonly origin: CheckpointOrigin;
  readonly evolveRunId?: string | null;
  readonly evalSummary?: CheckpointEvalSummary | null;
  readonly archiveUri?: string | null;
  readonly archiveSha256?: string | null;
  readonly reviewNote?: string | null;
  readonly reviewedBy?: string | null;
  readonly reviewedByName?: string | null;
  readonly reviewedAt?: string | null;
  readonly epochCompatible?: boolean | null;
  readonly staleEpoch?: boolean | null;
  readonly createdAt?: string | null;
  readonly [key: string]: unknown;
}

/**
 * 列表分页响应泛型基类（配合 `X-Total-Count` / `X-Has-More` 响应头使用）。
 */
export interface CheckpointPageResult<T> {
  readonly items: readonly T[];
  readonly totalCount: number | null;
  readonly hasMore: boolean | null;
}

/**
 * Checkpoint 列表分页结果（配合 `X-Total-Count` / `X-Has-More` 响应头使用）。
 */
export interface CheckpointListResult extends CheckpointPageResult<CheckpointRecord> {}

/**
 * Checkpoint 详情查询参数。
 */
export interface CheckpointDetailParams {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
}

/**
 * Checkpoint 详情响应体（对齐后端 `CheckpointDetailResponse` 嵌套结构）。
 */
export interface CheckpointDetailResponse {
  readonly record: CheckpointRecord;
  readonly archiveAvailable: boolean;
  readonly archiveSha256?: string | null;
  readonly surfaceFileCount: number;
  readonly patchCount: number;
  readonly epochCompatible?: boolean | null;
  readonly staleEpoch?: boolean | null;
  readonly [key: string]: unknown;
}

/**
 * Checkpoint 内容审阅与证据包检查查询参数。
 */
export interface CheckpointInspectionParams {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
  /** 指定需要返回的片段集合（如 `["manifest", "patches", "surfaceDiff"]`）。 */
  readonly sections?: readonly string[] | string;
  /** 限制返回证据/补丁总字节数，超出部分由服务端截断并标记 `truncated=true`。 */
  readonly maxBytes?: number;
}

/**
 * Checkpoint 检查接口返回的补丁条目（对齐后端 `{ path, content }` 线格式）。
 */
export interface CheckpointInspectionPatch {
  readonly path: string;
  readonly content: string;
  readonly size?: number;
  readonly truncated?: boolean;
  readonly [key: string]: unknown;
}

/**
 * Checkpoint 检查接口返回的表面文件预览条目（对齐后端 `{ path, content, size }`）。
 */
export interface CheckpointInspectionSurfaceFile {
  readonly path: string;
  readonly content: string;
  readonly size: number;
  readonly [key: string]: unknown;
}

/**
 * Checkpoint 检查接口返回的声明式表面差异摘要（对齐后端 `surfaceDiff` 对象）。
 */
export interface CheckpointInspectionSurfaceDiff {
  readonly hasParent: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly unifiedDiff: string;
  readonly [key: string]: unknown;
}

/**
 * Checkpoint 内容审阅检查响应体（脱敏预览，含截断标记与完整性摘要）。
 */
export interface CheckpointInspectionResponse {
  readonly checkpointId: string;
  readonly runtimeKey: string;
  readonly manifest?: Readonly<Record<string, unknown>> | null;
  readonly evalReport?: Readonly<Record<string, unknown>> | null;
  readonly evidenceMarkdown?: string | null;
  readonly patches?: readonly CheckpointInspectionPatch[];
  readonly surfaceFiles?: readonly CheckpointInspectionSurfaceFile[];
  readonly surfaceDiff?: CheckpointInspectionSurfaceDiff | null;
  readonly truncated?: boolean;
  readonly truncationReasons?: readonly string[];
  readonly integritySha256?: string | null;
  readonly [key: string]: unknown;
}

/**
 * Checkpoint 列表查询参数。
 */
export interface CheckpointListParams {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
  readonly status?: CheckpointStatus;
  readonly appVersion?: string;
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Checkpoint 人工审阅决策动作。
 */
export type CheckpointReviewDecision = "approve" | "reject";

/**
 * Checkpoint 人工审阅提交请求体（Approve / Reject 附理由）。
 */
export interface CheckpointReviewRequest {
  readonly decision: CheckpointReviewDecision;
  /** 审批或驳回说明；驳回时必填，门禁覆写时亦需填写原因以便回流经验库 R。 */
  readonly reason?: string;
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
  /** 审批通过后的目标状态（默认由后端置为 `"approved"`）。 */
  readonly targetStatus?: "approved" | "canary" | "active";
  /** 当评测门禁未通过时是否显式人工覆写放行（须配合 `reason` 与管理权限）。 */
  readonly forceOverride?: boolean;
  readonly reviewedBy?: string;
  readonly reviewedByName?: string;
}

/**
 * Checkpoint 人工审阅响应体。
 */
export interface CheckpointReviewResponse {
  readonly checkpointId: string;
  readonly status: CheckpointStatus;
  readonly decision: CheckpointReviewDecision;
  readonly archiveSha256?: string | null;
  readonly reviewNote?: string | null;
  readonly reviewedBy?: string | null;
  readonly reviewedByName?: string | null;
  readonly reviewedAt?: string | null;
  readonly [key: string]: unknown;
}

/**
 * 灰度路由规则项（与后端 `agent-runtime` `CanaryRoutingRule` Pydantic 模型 1:1 对齐）。
 */
export interface CanaryRoutingRule {
  readonly checkpointId: string;
  readonly percentage?: number;
  readonly allowUsers?: readonly string[];
  readonly allowRoles?: readonly string[];
  /** 按扩展上下文属性键值对匹配灰度流量（任一键值命中允许列表即匹配）。 */
  readonly allowAttributes?: Readonly<Record<string, readonly string[]>>;
  readonly superadminOnly?: boolean;
  readonly [key: string]: unknown;
}

/**
 * 运行时 Checkpoint 路由与灰度指针策略。
 */
export interface RuntimeRoutingPolicy {
  readonly runtimeKey: string;
  readonly tenantScope?: string;
  readonly activeCheckpointId: string;
  readonly canaryRules?: readonly CanaryRoutingRule[];
  readonly updatedBy?: string | null;
  readonly updatedAt?: string | null;
  readonly epochCompatible?: boolean | null;
  readonly staleEpoch?: boolean | null;
  readonly [key: string]: unknown;
}

/**
 * 查询运行时路由策略参数。
 */
export interface RoutingQueryParams {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
}

/**
 * 切换运行时路由策略请求体。
 */
export interface UpdateRoutingRequest {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
  readonly activeCheckpointId: string;
  readonly canaryRules?: readonly CanaryRoutingRule[];
  readonly updatedBy?: string;
  readonly forceOverride?: boolean;
  readonly reason?: string;
}

/**
 * Harness² 演进任务生命周期阶段（对齐 A12 §四）。
 */
export type EvolveRunStage =
  | "collecting"
  | "diagnosing"
  | "probing"
  | "composing"
  | "eval_gating"
  | "awaiting_review"
  | "promoted"
  | "rejected"
  | "budget_exceeded"
  | "failed";

/**
 * Harness² 演进任务可观测记录（未评分项严格保持 `null`）。
 */
export interface EvolveRunRecord {
  readonly evolveRunId: string;
  readonly runtimeKey: string;
  readonly tenantScope?: string;
  readonly appVersion: string;
  readonly appBaseCommit?: string | null;
  readonly triggerSource?: string | null;
  readonly stage: EvolveRunStage;
  readonly baseCheckpointId?: string | null;
  readonly resultCheckpointId?: string | null;
  readonly datasetSha256?: string | null;
  readonly diagScore?: number | null;
  readonly regressionScore?: number | null;
  readonly holdoutScore?: number | null;
  readonly toolErrorRate?: number | null;
  readonly avgSteps?: number | null;
  readonly promptChars?: number | null;
  readonly tokensUsed?: number;
  readonly promptTokens?: number | null;
  readonly completionTokens?: number | null;
  readonly cachedTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly costUsd?: number;
  readonly overfitSuspected?: boolean | null;
  readonly evalSummary?: CheckpointEvalSummary | null;
  readonly errorMessage?: string | null;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
  readonly [key: string]: unknown;
}

/**
 * Harness² 演进任务列表分页结果（配合 `X-Total-Count` / `X-Has-More` 响应头使用）。
 */
export interface EvolveRunListResult extends CheckpointPageResult<EvolveRunRecord> {}

/**
 * 演进任务列表查询参数。
 */
export interface EvolveRunListParams {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
  readonly appVersion?: string;
  readonly stage?: EvolveRunStage;
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Checkpoint 归档包下载可选查询参数。
 */
export interface CheckpointDownloadParams {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
}

/**
 * Checkpoint 归档包下载元信息结果（含解析后的文件名与 SHA-256 校验头）。
 */
export interface CheckpointArchiveDownloadResult {
  readonly blob: Blob;
  readonly filename: string | null;
  readonly sha256: string | null;
}

/**
 * 手动触发 Harness² 演进任务请求体（对齐后端 `TriggerEvolveRunBody`）。
 */
export interface TriggerEvolveRunRequest {
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
  readonly appVersion?: string;
  readonly baseCheckpointId?: string | null;
  readonly triggerSource?: string;
  readonly reason?: string;
  readonly options?: Readonly<Record<string, unknown>>;
  /** @deprecated 请改用 `reason` / `options`（后端默认忽略 `metadata`）。 */
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

/**
 * 通过 `job_dispatcher` 异步投递触发演进任务时后端返回的派发引用响应体。
 */
export interface TriggerEvolveRunDispatchRef {
  readonly evolveRunId: string;
  readonly jobId: string;
  readonly status: string;
  readonly backend: string;
  readonly message?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly [key: string]: unknown;
}

/**
 * 手动触发 Harness² 演进任务的兼容响应联合类型（同步回调返回 `EvolveRunRecord`，`job_dispatcher` 模式返回 `TriggerEvolveRunDispatchRef`）。
 */
export type TriggerEvolveRunResponse = EvolveRunRecord | TriggerEvolveRunDispatchRef;

/**
 * 取消演进任务响应体（对齐后端 `CancelEvolveRunResponse`）。
 */
export interface CancelEvolveRunResponse {
  readonly evolveRunId?: string;
  readonly cancelled: boolean;
  readonly stage?: EvolveRunStage | string | null;
  readonly message?: string | null;
  readonly [key: string]: unknown;
}

/**
 * 响应头只读映射（兼容原生 `Headers`、普通字典及自定义 `{ get(name) }` 对象；数组头值按 `", "` 拼接）。
 */
export type EvolveAdminHeadersLike =
  | Headers
  | Readonly<Record<string, string | readonly string[] | null | undefined>>
  | { readonly get: (name: string) => string | readonly string[] | null | undefined };

/**
 * 框架无关的原始 HTTP 响应对象（同时 100% 兼容原生 WHATWG `Response` 与 Axios/小程序等适配对象）。
 * 省略 `ok` 时按 HTTP 状态码 `200 <= status < 300` 自动推导。
 */
export interface EvolveAdminRawResponse {
  readonly ok?: boolean;
  readonly status: number;
  readonly headers: EvolveAdminHeadersLike;
  readonly text?: () => Promise<string>;
  readonly json?: () => Promise<unknown>;
  readonly bytes?: () => Promise<Uint8Array>;
  readonly blob?: () => Promise<Blob>;
}

/**
 * 演进管理独立客户端最小传输适配器契约：
 * 便于已有自有 Axios/Fetch 单例与 401 刷新队列的企业宿主零 SSE 依赖一行接入。
 * `requestRaw` 同时兼容原生 WHATWG `Response` 与轻量 `EvolveAdminRawResponse`。
 */
export interface EvolveAdminTransport {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
  requestRaw(path: string, init?: RequestInit): Promise<Response | EvolveAdminRawResponse>;
}
