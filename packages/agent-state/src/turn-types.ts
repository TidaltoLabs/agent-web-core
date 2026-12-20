import type {
  ArtifactPlaceholder,
  AsyncTaskRecord,
  DonePayload,
  DoneUsage,
  HitlRequestPayload,
  TransitionRecord,
  TurnPhase
} from "@tidaltolabs/agent-protocol";

export type TurnPhaseStatus =
  | "idle"
  | "streaming"
  | "awaiting_hitl"
  | "completed"
  | "cancelled"
  | "refused"
  | "error";

export type TurnPhaseCategory =
  | "preparing"
  | "thinking"
  | "executing"
  | "synthesizing"
  | "paused"
  | "terminal";

export interface SubagentStepView {
  readonly stepId: string;
  readonly subagentId: string;
  readonly subagentTitle: string;
  readonly title: string;
  readonly status: "running" | "ok" | "error" | "cached" | "blocked" | "warn";
  readonly stepIndex?: number | null;
  readonly phase?: string | null;
  readonly category?: string | null;
  readonly summary?: string | null;
  readonly toolName?: string | null;
  readonly latencyMs?: number | null;
  readonly ok?: boolean | null;
  readonly errorCode?: string | null;
  readonly argsSummary?: Readonly<Record<string, unknown>> | null;
  readonly resultSummary?: Readonly<Record<string, unknown>> | null;
}

export interface StepRetryView {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly reasonCode: string;
  readonly reasonText: string;
  readonly fixHint: string;
}

export interface StepCardView {
  readonly stepId: string;
  readonly toolName: string;
  readonly title: string;
  readonly toolCallId?: string | null;
  readonly parentStepId?: string | null;
  readonly subagentId?: string | null;
  readonly subagentTitle?: string | null;
  readonly stage?: string | null;
  readonly stepIndex?: number | null;
  readonly phase?: string | null;
  readonly category?: string | null;
  readonly argsSummary?: Readonly<Record<string, unknown>> | null;
  readonly resultSummary?: Readonly<Record<string, unknown>> | null;
  readonly masked?: boolean;
  readonly hidden?: boolean;
  readonly isMeta?: boolean;
  readonly ok?: boolean | null;
  readonly status: "running" | "ok" | "error" | "cached" | "blocked" | "warn";
  readonly latencyMs?: number;
  readonly summary?: string | null;
  readonly errorCode?: string | null;
  readonly expanded: boolean;
  readonly retries?: readonly StepRetryView[];
  readonly subagentSteps: readonly SubagentStepView[];
}

export interface ThinkingView {
  readonly text: string;
  readonly collapsed: boolean;
  readonly autoCollapsed: boolean;
  readonly elapsedMs?: number;
}

export interface ContextCompactedView {
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly keptMessages: number;
}

export interface ChartArtifactView {
  readonly chartId: string;
  readonly chartType: string;
  readonly title: string;
  readonly option: Readonly<Record<string, unknown>>;
  readonly diagramCode?: string | null;
  readonly caption?: string | null;
  readonly theme?: string | null;
  /** ECharts 主题名称（对齐 `markdown-echarts-py` 透传，避免丢失主题配置）。 */
  readonly echartsTheme?: string | null;
  /** 图表高度：首选 `markdown-echarts-py` CSS 长度字符串（如 `"360px"`），兼容历史数字像素。 */
  readonly height?: string | number | null;
  /** 图表宽高比：首选 `markdown-echarts-py` 正数比例（如 `1.6`），兼容历史 `"16:9"` 字符串。 */
  readonly aspectRatio?: number | string | null;
  readonly yamlFence?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CustomArtifactView {
  readonly artifactId: string;
  readonly artifactType: string;
  readonly title: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly schemaVersion?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * 证据表视图（对齐 `@tidaltolabs/agent-protocol` 的 `EvidenceTablePayload<TMeta>`，支持可选元数据泛型）。
 */
export interface EvidenceTableView<TMeta extends Record<string, unknown> = Record<string, unknown>> {
  readonly tableId: string;
  readonly title: string;
  readonly columns: readonly string[];
  readonly rows: readonly (Readonly<Record<string, unknown>> | readonly unknown[])[];
  readonly totalRows: number;
  readonly truncated: boolean;
  readonly maskedColumns?: readonly string[];
  readonly metadata?: Readonly<TMeta>;
}

export interface TurnErrorView {
  readonly errorCode: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface TurnViewState {
  readonly runId: string | null;
  readonly conversationUid: string | null;
  readonly mode: string | null;
  readonly resumedFromSeq: number | null;
  /** `run_started` 帧携带的宿主扩展字段快照 */
  readonly runStartedExtra?: Readonly<Record<string, unknown>>;
  readonly lastSeq: number;
  readonly status: TurnPhaseStatus;
  readonly phase: TurnPhase | null;
  readonly transitions: readonly TransitionRecord[];
  readonly finishReason: DonePayload["finishReason"] | null;
  readonly finishReasonDetail: string | null;
  readonly thinking: ThinkingView;
  readonly steps: readonly StepCardView[];
  readonly content: string;
  readonly cleanContent: string;
  readonly contentResetReason: string | null;
  readonly chartPlaceholders: readonly string[];
  readonly artifactPlaceholders: readonly ArtifactPlaceholder[];
  readonly chartsById: Readonly<Record<string, ChartArtifactView>>;
  readonly customArtifactsById: Readonly<Record<string, CustomArtifactView>>;
  readonly customArtifacts: readonly CustomArtifactView[];
  readonly contextCompacted: ContextCompactedView | null;
  readonly evidenceTables: readonly EvidenceTableView[];
  readonly citations: readonly Readonly<Record<string, unknown>>[];
  readonly evidenceMeta: Readonly<Record<string, unknown>>;
  readonly pendingHitl: HitlRequestPayload | null;
  readonly tasks: Readonly<Record<string, AsyncTaskRecord>>;
  readonly totalMs: number | null;
  readonly totalSteps: number | null;
  readonly usage: DoneUsage;
  readonly telemetry: Readonly<Record<string, unknown>> | null;
  readonly error: TurnErrorView | null;
  /** 宿主无侵入式扩展状态槽（不被协议归约覆盖，供业务附加展示元数据） */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface DeliverableDedupeResult {
  readonly charts: readonly ChartArtifactView[];
  readonly customArtifacts: readonly CustomArtifactView[];
  readonly evidenceTables: readonly EvidenceTableView[];
}

export interface HydrateTurnStateOptions {
  /** 显式覆盖恢复后的起始 `lastSeq`（非负有限整数）。 */
  lastSeq?: number;
}
