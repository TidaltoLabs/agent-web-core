/**
 * Checkpoint 版本生命周期状态（对齐 A12 §四参考模型）。
 */
export type CheckpointStatus =
  | "draft"
  | "eval_passed"
  | "canary"
  | "active"
  | "rejected"
  | "archived";

/**
 * Checkpoint 版本来源：人工创建或 Harness² 离线演进产出。
 */
export type CheckpointOrigin = "manual" | "harness2_evolve";

/**
 * 三集评测得分摘要（未评分项严格保持 `null`，禁止伪造为 `0`）。
 */
export interface CheckpointEvalSummary {
  readonly diagScore?: number | null;
  readonly regressionScore?: number | null;
  readonly holdoutScore?: number | null;
  readonly toolErrorRate?: number | null;
  readonly avgSteps?: number | null;
  readonly promptChars?: number | null;
  readonly gatePassed?: boolean | null;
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
  readonly reviewNote?: string | null;
  readonly reviewedBy?: string | null;
  readonly reviewedAt?: string | null;
  readonly createdAt?: string | null;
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
  /** 审批或驳回说明；驳回时建议填写原因以便回流经验库 R。 */
  readonly reason?: string;
  readonly runtimeKey?: string;
  readonly tenantScope?: string;
  readonly reviewedBy?: string;
}

/**
 * Checkpoint 人工审阅响应体。
 */
export interface CheckpointReviewResponse {
  readonly checkpointId: string;
  readonly status: CheckpointStatus;
  readonly decision: CheckpointReviewDecision;
  readonly reviewNote?: string | null;
  readonly reviewedBy?: string | null;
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
  readonly costUsd?: number;
  readonly errorMessage?: string | null;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
  readonly [key: string]: unknown;
}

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
