import type {
  ArtifactPlaceholder,
  AsyncTaskRecord,
  DonePayload,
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
  stepId: string;
  subagentId: string;
  subagentTitle: string;
  title: string;
  status: "running" | "ok" | "error" | "cached" | "blocked" | "warn";
  stepIndex?: number | null;
  phase?: string | null;
  category?: string | null;
  summary?: string | null;
  toolName?: string | null;
  latencyMs?: number | null;
  ok?: boolean | null;
  errorCode?: string | null;
  argsSummary?: Record<string, unknown> | null;
  resultSummary?: Record<string, unknown> | null;
}

export interface StepRetryView {
  attempt: number;
  maxAttempts: number;
  reasonCode: string;
  reasonText: string;
  fixHint: string;
}

export interface StepCardView {
  stepId: string;
  toolName: string;
  title: string;
  toolCallId?: string | null;
  parentStepId?: string | null;
  subagentId?: string | null;
  subagentTitle?: string | null;
  stage?: string | null;
  stepIndex?: number | null;
  phase?: string | null;
  category?: string | null;
  argsSummary?: Record<string, unknown> | null;
  resultSummary?: Record<string, unknown> | null;
  masked?: boolean;
  hidden?: boolean;
  isMeta?: boolean;
  ok?: boolean | null;
  status: "running" | "ok" | "error" | "cached" | "blocked" | "warn";
  latencyMs?: number;
  summary?: string | null;
  errorCode?: string | null;
  expanded: boolean;
  retries?: StepRetryView[];
  subagentSteps: SubagentStepView[];
}

export interface ThinkingView {
  text: string;
  collapsed: boolean;
  autoCollapsed: boolean;
  elapsedMs?: number;
}

export interface ContextCompactedView {
  beforeTokens: number;
  afterTokens: number;
  keptMessages: number;
}

export interface ChartArtifactView {
  chartId: string;
  chartType: string;
  title: string;
  option: Record<string, unknown>;
  diagramCode?: string | null;
  caption?: string | null;
  theme?: string | null;
  height?: number | null;
  aspectRatio?: string | null;
  yamlFence?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CustomArtifactView {
  artifactId: string;
  artifactType: string;
  title: string;
  data: Record<string, unknown>;
  schemaVersion?: string | null;
  metadata?: Record<string, unknown>;
}

export interface EvidenceTableView {
  tableId: string;
  title: string;
  columns: string[];
  rows: Array<Record<string, unknown> | unknown[]>;
  totalRows: number;
  truncated: boolean;
  maskedColumns?: string[];
  metadata?: Record<string, unknown>;
}

export interface TurnErrorView {
  errorCode: string;
  message: string;
  retryable: boolean;
}

export interface TurnViewState {
  runId: string | null;
  conversationUid: string | null;
  mode: string | null;
  resumedFromSeq: number | null;
  /** `run_started` 帧携带的宿主扩展字段快照 */
  runStartedExtra?: Record<string, unknown>;
  lastSeq: number;
  status: TurnPhaseStatus;
  phase: TurnPhase | null;
  transitions: TransitionRecord[];
  finishReason: DonePayload["finishReason"] | null;
  finishReasonDetail: string | null;
  thinking: ThinkingView;
  steps: StepCardView[];
  content: string;
  cleanContent: string;
  contentResetReason: string | null;
  chartPlaceholders: string[];
  artifactPlaceholders: ArtifactPlaceholder[];
  chartsById: Record<string, ChartArtifactView>;
  customArtifactsById: Record<string, CustomArtifactView>;
  customArtifacts: CustomArtifactView[];
  contextCompacted: ContextCompactedView | null;
  evidenceTables: EvidenceTableView[];
  citations: Array<Record<string, unknown>>;
  evidenceMeta: Record<string, unknown>;
  pendingHitl: HitlRequestPayload | null;
  tasks: Record<string, AsyncTaskRecord>;
  totalMs: number | null;
  totalSteps: number | null;
  usage: Record<string, unknown>;
  telemetry: Record<string, unknown> | null;
  error: TurnErrorView | null;
  /** 宿主无侵入式扩展状态槽（不被协议归约覆盖，供业务附加展示元数据） */
  extra?: Record<string, unknown>;
}

export interface DeliverableDedupeResult {
  charts: ChartArtifactView[];
  customArtifacts: CustomArtifactView[];
  evidenceTables: EvidenceTableView[];
}

export interface HydrateTurnStateOptions {
  /** 显式覆盖恢复后的起始 `lastSeq`（非负有限整数）。 */
  lastSeq?: number;
}
