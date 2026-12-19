import {
  TERMINAL_TURN_PHASES,
  extractArtifactPlaceholders,
  extractChartPlaceholders,
  isTurnPhase,
  mergeTaskRecord,
  normalizeTaskStatus,
  stripDanglingArtifactPlaceholders,
  stripDanglingChartPlaceholders,
  type ArtifactPlaceholder,
  type AsyncTaskCreatedPayload,
  type AsyncTaskRecord,
  type AsyncTaskUpdatedPayload,
  type ChartArtifactPayload,
  type ContentDeltaPayload,
  type ContentResetPayload,
  type ContextCompactedPayload,
  type CustomArtifactPayload,
  type DonePayload,
  type ErrorPayload,
  type EvidenceMetaPayload,
  type EvidenceTablePayload,
  type HitlRequestEventPayload,
  type HitlRequestPayload,
  type PhaseChangedPayload,
  type RunStartedPayload,
  type SnapshotStepRecord,
  type SseEventFrame,
  type StepEndPayload,
  type StepRetryPayload,
  type StepStartPayload,
  type SubagentStepPayload,
  type ThinkingDeltaPayload,
  type TransitionRecord,
  type TurnPhase,
  type TurnSnapshot
} from "@tidaltolabs/agent-protocol";

export type TurnPhaseStatus =
  | "idle"
  | "streaming"
  | "awaiting_hitl"
  | "completed"
  | "cancelled"
  | "refused"
  | "error";

type TurnPhaseCategory =
  | "preparing"
  | "thinking"
  | "executing"
  | "synthesizing"
  | "paused"
  | "terminal";

export type { TurnPhaseCategory };

/**
 * 将 12 态 LT 阶段归类为 6 组面向终端展示的语义分类（准备/思考/执行/汇总/等待确认/终态）。
 */
export function getTurnPhaseCategory(phase: TurnPhase | null | undefined): TurnPhaseCategory {
  switch (phase) {
    case "call_llm":
      return "thinking";
    case "act_tools":
      return "executing";
    case "exit_gate":
    case "synthesis":
    case "finalize":
      return "synthesizing";
    case "parked_hitl":
      return "paused";
    case "done":
    case "cancelled":
    case "failed":
      return "terminal";
    case "ingress":
    case "route":
    case "reconcile":
    default:
      return "preparing";
  }
}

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

function normalizeChartArtifactView(raw: Record<string, unknown>): ChartArtifactView {
  const view: ChartArtifactView = {
    chartId: String(raw.chartId ?? ""),
    chartType: String(raw.chartType ?? "bar"),
    title: String(raw.title ?? ""),
    option: (raw.option as Record<string, unknown>) ?? {},
    diagramCode: (raw.diagramCode as string | null | undefined) ?? null
  };
  if (raw.caption !== undefined) view.caption = raw.caption as string | null;
  if (raw.theme !== undefined) view.theme = raw.theme as string | null;
  if (raw.height !== undefined) view.height = raw.height as number | null;
  if (raw.aspectRatio !== undefined) view.aspectRatio = raw.aspectRatio as string | null;
  if (raw.yamlFence !== undefined) view.yamlFence = raw.yamlFence as string | null;
  // metadata 仅做一层浅拷贝，且对称拒绝 null 与数组，避免将数组畸变为 { "0": ... }
  if (raw.metadata !== undefined && raw.metadata !== null && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)) {
    view.metadata = { ...(raw.metadata as Record<string, unknown>) };
  }
  return view;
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
  exportTicket?: string | null;
  scopeCode?: string | null;
  scopeName?: string | null;
  maskedColumns?: string[];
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
  sqlTrace: Record<string, unknown> | null;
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

/**
 * 构造初始空单轮对话视图状态。
 */
export function createInitialTurnState(): TurnViewState {
  return {
    runId: null,
    conversationUid: null,
    mode: null,
    resumedFromSeq: null,
    lastSeq: 0,
    status: "idle",
    phase: null,
    transitions: [],
    finishReason: null,
    finishReasonDetail: null,
    thinking: {
      text: "",
      collapsed: false,
      autoCollapsed: false,
      elapsedMs: 0
    },
    steps: [],
    content: "",
    cleanContent: "",
    contentResetReason: null,
    chartPlaceholders: [],
    artifactPlaceholders: [],
    chartsById: {},
    customArtifactsById: {},
    customArtifacts: [],
    contextCompacted: null,
    evidenceTables: [],
    citations: [],
    sqlTrace: null,
    evidenceMeta: {},
    pendingHitl: null,
    tasks: {},
    totalMs: null,
    totalSteps: null,
    usage: {},
    telemetry: null,
    error: null,
    extra: {}
  };
}

function mergeCustomArtifactView(
  existing: CustomArtifactView | undefined,
  payload: CustomArtifactPayload
): CustomArtifactView {
  const incomingData = { ...(payload.data ?? {}) };
  if (!existing || payload.mode === "replace") {
    return {
      artifactId: payload.artifactId,
      artifactType: payload.artifactType,
      title: payload.title || existing?.title || "",
      data: incomingData,
      schemaVersion: payload.schemaVersion ?? existing?.schemaVersion ?? null,
      metadata: { ...(existing?.metadata ?? {}), ...(payload.metadata ?? {}) }
    };
  }

  const nextData: Record<string, unknown> = { ...existing.data };
  if (payload.mode === "merge") {
    Object.assign(nextData, incomingData);
  } else if (payload.mode === "append") {
    for (const [k, v] of Object.entries(incomingData)) {
      const prevVal = nextData[k];
      if (Array.isArray(prevVal) && Array.isArray(v)) {
        nextData[k] = [...prevVal, ...v];
      } else if (typeof prevVal === "string" && typeof v === "string") {
        nextData[k] = prevVal + v;
      } else {
        nextData[k] = v;
      }
    }
  }

  return {
    artifactId: payload.artifactId,
    artifactType: payload.artifactType || existing.artifactType,
    title: payload.title || existing.title,
    data: nextData,
    schemaVersion: payload.schemaVersion ?? existing.schemaVersion ?? null,
    metadata: { ...(existing.metadata ?? {}), ...(payload.metadata ?? {}) }
  };
}

function collectValidArtifactKeys(byId: Record<string, CustomArtifactView>): Set<string> {
  const keys = new Set<string>();
  for (const art of Object.values(byId)) {
    keys.add(art.artifactId);
    keys.add(`${art.artifactType}:${art.artifactId}`);
  }
  return keys;
}

function finalizeRunningSteps(
  steps: readonly StepCardView[],
  terminalStatus: "warn" | "error"
): StepCardView[] {
  let changed = false;
  const next = steps.map((step) => {
    let subChanged = false;
    const nextSubs = step.subagentSteps.map((sub) => {
      if (sub.status !== "running") {
        return sub;
      }
      subChanged = true;
      return {
        ...sub,
        status: terminalStatus,
        ok: false
      };
    });
    if (step.status !== "running" && !subChanged) {
      return step;
    }
    changed = true;
    return {
      ...step,
      status: step.status === "running" ? terminalStatus : step.status,
      ok: step.status === "running" ? false : step.ok,
      subagentSteps: subChanged ? nextSubs : step.subagentSteps
    };
  });
  return changed ? next : (steps as StepCardView[]);
}

function normalizeTransitions(raw: unknown): TransitionRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: TransitionRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const fromPhase = rec.fromPhase;
    const toPhase = rec.toPhase;
    if (!isTurnPhase(fromPhase) || !isTurnPhase(toPhase)) {
      continue;
    }
    const rawStep = rec.step;
    const step = typeof rawStep === "number" && Number.isFinite(rawStep) ? rawStep : 0;
    const rawTs = rec.timestampMs;
    const timestampMs = typeof rawTs === "number" && Number.isFinite(rawTs) ? rawTs : null;
    const meta = rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
      ? { ...(rec.metadata as Record<string, unknown>) }
      : undefined;
    out.push({
      fromPhase,
      toPhase,
      reason: typeof rec.reason === "string" ? rec.reason : "",
      step,
      timestampMs,
      ...(meta ? { metadata: meta } : {})
    });
  }
  return out;
}

function shouldRescanPlaceholders(content: string, delta: string): boolean {
  // 只有当正文含占位符起始标记且新增量含闭合 `]` 时才可能闭合新 `[[...]]` 占位符
  return content.includes("[[") && delta.includes("]");
}

/**
 * 纯函数归约器：将单个强类型 SSE v1 事件帧合并到不可变 TurnViewState 中。
 * 若帧序号不大于 lastSeq（且 lastSeq > 0），将安全幂等跳过。
 */
export function reduceTurnFrame(state: TurnViewState, frame: SseEventFrame): TurnViewState {
  if (frame.event !== "run_started" && frame.seq <= state.lastSeq && state.lastSeq > 0) {
    return state;
  }

  const nextBase: TurnViewState = {
    ...state,
    lastSeq: frame.seq
  };

  switch (frame.event) {
    case "run_started": {
      const p = frame.payload as RunStartedPayload;
      if (state.runId === p.runId && frame.seq <= state.lastSeq && state.lastSeq > 0) {
        return state;
      }
      const isNewRun = state.runId !== null && state.runId !== p.runId;
      const isSameRunResume = state.runId === p.runId;
      // 同 runId 已落定终态后忽略迟到 run_started，防止 status 回退为 streaming 而 phase 仍停留在终态
      if (isSameRunResume && state.phase !== null && TERMINAL_TURN_PHASES.has(state.phase)) {
        return nextBase;
      }
      const baseState: TurnViewState = isNewRun
        ? {
            ...createInitialTurnState(),
            ...(state.extra !== undefined ? { extra: state.extra } : {}),
            lastSeq: frame.seq
          }
        : nextBase;
      const { seq: _seq, runId: _r, conversationUid: _c, mode: _m, resumedFromSeq: _rf, ...extraPayload } = p as Record<
        string,
        unknown
      >;
      const hasExtraPayload = Object.keys(extraPayload).length > 0;
      return {
        ...baseState,
        runId: p.runId,
        conversationUid: p.conversationUid,
        mode: p.mode,
        resumedFromSeq: p.resumedFromSeq ?? (isSameRunResume ? state.resumedFromSeq : null),
        ...(hasExtraPayload
          ? { runStartedExtra: { ...(isSameRunResume ? state.runStartedExtra : undefined), ...extraPayload } }
          : isSameRunResume && state.runStartedExtra
            ? { runStartedExtra: state.runStartedExtra }
            : {}),
        status: "streaming",
        // 同 runId 续流时保留已累积的阶段与跃迁历史，并清理旧错误标记
        phase: isSameRunResume && state.phase !== null ? state.phase : "ingress",
        transitions: isSameRunResume ? state.transitions : [],
        contentResetReason: isSameRunResume ? state.contentResetReason : null,
        error: null
      };
    }

    case "phase_changed": {
      const p = frame.payload as PhaseChangedPayload;
      if (p.isSubagent) {
        return nextBase;
      }
      // 已落定终态（含 parked_hitl）后忽略迟到跃迁，与 Python TurnFrameAccumulator 严格对齐
      if (state.phase !== null && TERMINAL_TURN_PHASES.has(state.phase)) {
        return nextBase;
      }
      const rec: TransitionRecord = {
        fromPhase: p.fromPhase,
        toPhase: p.toPhase,
        reason: p.reason ?? "",
        step: p.step ?? 0,
        timestampMs: p.timestampMs ?? null,
        ...(p.metadata ? { metadata: { ...p.metadata } } : {})
      };
      const nextPhase = isTurnPhase(p.toPhase) ? p.toPhase : state.phase;
      // phase_changed 仅负责迁移 phase/transitions，不抢先翻转终态 status（交由 done/error/hitl_request 帧精确落定）
      const nextStatus: TurnPhaseStatus = state.status === "idle" ? "streaming" : state.status;
      return {
        ...nextBase,
        status: nextStatus,
        phase: nextPhase,
        transitions: [...state.transitions, rec]
      };
    }

    case "thinking_delta": {
      const p = frame.payload as ThinkingDeltaPayload;
      const collapsedByDone = Boolean(p.done);
      return {
        ...nextBase,
        status: state.status === "idle" ? "streaming" : state.status,
        thinking: {
          text: state.thinking.text + p.delta,
          collapsed: collapsedByDone ? true : state.thinking.autoCollapsed ? state.thinking.collapsed : false,
          autoCollapsed: collapsedByDone ? true : state.thinking.autoCollapsed,
          elapsedMs: p.elapsedMs ?? state.thinking.elapsedMs ?? 0
        }
      };
    }

    case "content_delta": {
      const p = frame.payload as ContentDeltaPayload;
      const content = state.content + p.delta;
      const shouldAutoCollapse = state.thinking.text.length > 0 && !state.thinking.autoCollapsed;
      // 仅当文本包含占位符前缀且当前增量可能闭合/更新占位符时才执行正则扫描，避免长文本 O(N^2)
      const rescan = shouldRescanPlaceholders(content, p.delta);
      return {
        ...nextBase,
        status: state.status === "idle" ? "streaming" : state.status,
        content,
        cleanContent: content,
        chartPlaceholders: rescan ? extractChartPlaceholders(content) : state.chartPlaceholders,
        artifactPlaceholders: rescan ? extractArtifactPlaceholders(content) : state.artifactPlaceholders,
        thinking: shouldAutoCollapse
          ? {
              ...state.thinking,
              collapsed: true,
              autoCollapsed: true
            }
          : state.thinking
      };
    }

    case "content_reset": {
      const p = frame.payload as ContentResetPayload;
      return {
        ...nextBase,
        content: "",
        cleanContent: "",
        contentResetReason: p.reason ?? null,
        chartPlaceholders: [],
        artifactPlaceholders: []
      };
    }

    case "context_compacted": {
      const p = frame.payload as ContextCompactedPayload;
      return {
        ...nextBase,
        contextCompacted: {
          beforeTokens: p.beforeTokens,
          afterTokens: p.afterTokens,
          keptMessages: p.keptMessages ?? 0
        }
      };
    }

    case "step_start": {
      const p = frame.payload as StepStartPayload;
      const existsIdx = state.steps.findIndex((s) => s.stepId === p.stepId);
      const card: StepCardView = {
        stepId: p.stepId,
        toolName: p.toolName,
        title: p.title,
        toolCallId: p.toolCallId ?? null,
        parentStepId: p.parentStepId ?? null,
        subagentId: p.subagentId ?? null,
        subagentTitle: p.subagentTitle ?? null,
        stage: p.stage ?? null,
        stepIndex: p.stepIndex ?? null,
        phase: p.phase ?? null,
        category: p.category ?? null,
        argsSummary: p.argsSummary ?? null,
        resultSummary: null,
        masked: false,
        ok: null,
        latencyMs: undefined,
        summary: null,
        errorCode: null,
        hidden: Boolean(p.hidden),
        isMeta: Boolean(p.isMeta),
        status: "running",
        expanded: false,
        retries: [],
        subagentSteps: []
      };
      const steps =
        existsIdx === -1
          ? [...state.steps, card]
          : state.steps.map((s, idx) =>
              idx === existsIdx
                ? {
                    ...s,
                    ...card,
                    toolCallId: p.toolCallId !== undefined ? p.toolCallId : (s.toolCallId ?? null),
                    parentStepId: p.parentStepId !== undefined ? p.parentStepId : (s.parentStepId ?? null),
                    subagentId: p.subagentId !== undefined ? p.subagentId : (s.subagentId ?? null),
                    subagentTitle: p.subagentTitle !== undefined ? p.subagentTitle : (s.subagentTitle ?? null),
                    expanded: s.expanded,
                    retries: s.retries ?? [],
                    subagentSteps: s.subagentSteps
                  }
                : s
            );
      return {
        ...nextBase,
        status: nextBase.status === "idle" ? "streaming" : nextBase.status,
        steps
      };
    }

    case "step_retry": {
      const p = frame.payload as StepRetryPayload;
      const retryEntry: StepRetryView = {
        attempt: p.attempt,
        maxAttempts: p.maxAttempts,
        reasonCode: p.reasonCode,
        reasonText: p.reasonText ?? "",
        fixHint: p.fixHint ?? ""
      };
      const exists = state.steps.some((s) => s.stepId === p.stepId);
      const steps = exists
        ? state.steps.map((s) =>
            s.stepId === p.stepId ? { ...s, retries: [...(s.retries ?? []), retryEntry] } : s
          )
        : [
            ...state.steps,
            {
              stepId: p.stepId,
              toolName: p.stepId,
              title: p.stepId,
              status: "running" as const,
              expanded: false,
              retries: [retryEntry],
              subagentSteps: []
            }
          ];
      return {
        ...nextBase,
        status: nextBase.status === "idle" ? "streaming" : nextBase.status,
        steps
      };
    }

    case "step_end": {
      const p = frame.payload as StepEndPayload;
      const exists = state.steps.some((s) => s.stepId === p.stepId);
      const steps = exists
        ? state.steps.map((s) =>
            s.stepId === p.stepId
              ? {
                  ...s,
                  status: p.status,
                  latencyMs: p.latencyMs,
                  ok: p.ok ?? (p.status === "ok" || p.status === "cached"),
                  toolCallId: p.toolCallId ?? s.toolCallId ?? null,
                  parentStepId: p.parentStepId ?? s.parentStepId ?? null,
                  subagentId: p.subagentId ?? s.subagentId ?? null,
                  subagentTitle: p.subagentTitle ?? s.subagentTitle ?? null,
                  resultSummary: p.resultSummary ?? s.resultSummary ?? null,
                  masked: Boolean(s.masked) || Boolean(p.masked),
                  summary: p.summary ?? s.summary ?? null,
                  errorCode: p.errorCode ?? null
                }
              : s
          )
        : [
            ...state.steps,
            {
              stepId: p.stepId,
              toolName: p.stepId,
              title: p.stepId,
              toolCallId: p.toolCallId ?? null,
              parentStepId: p.parentStepId ?? null,
              subagentId: p.subagentId ?? null,
              subagentTitle: p.subagentTitle ?? null,
              status: p.status,
              latencyMs: p.latencyMs,
              ok: p.ok ?? (p.status === "ok" || p.status === "cached"),
              resultSummary: p.resultSummary ?? null,
              masked: Boolean(p.masked),
              summary: p.summary ?? null,
              errorCode: p.errorCode ?? null,
              expanded: false,
              retries: [],
              subagentSteps: []
            }
          ];
      return {
        ...nextBase,
        status: nextBase.status === "idle" ? "streaming" : nextBase.status,
        steps
      };
    }

    case "subagent_step": {
      const p = frame.payload as SubagentStepPayload;
      const parentExists = state.steps.some((s) => s.stepId === p.parentStepId);
      const steps = parentExists
        ? state.steps.map((s) => {
            if (s.stepId !== p.parentStepId) return s;
            const subIdx = s.subagentSteps.findIndex((sub) => sub.stepId === p.stepId);
            const prevSub = subIdx === -1 ? undefined : s.subagentSteps[subIdx];
            const subItem: SubagentStepView = {
              stepId: p.stepId,
              subagentId: p.subagentId,
              subagentTitle: p.subagentTitle,
              title: p.title,
              status: p.status,
              stepIndex: p.stepIndex != null ? p.stepIndex : (prevSub?.stepIndex ?? null),
              phase: p.phase != null ? p.phase : (prevSub?.phase ?? null),
              category: p.category != null ? p.category : (prevSub?.category ?? null),
              summary: p.summary != null ? p.summary : (prevSub?.summary ?? null),
              toolName: p.toolName != null ? p.toolName : (prevSub?.toolName ?? null),
              latencyMs: p.latencyMs != null ? p.latencyMs : (prevSub?.latencyMs ?? null),
              ok: p.ok != null ? p.ok : (prevSub?.ok ?? null),
              errorCode: p.errorCode != null ? p.errorCode : (prevSub?.errorCode ?? null),
              argsSummary: p.argsSummary != null ? { ...p.argsSummary } : (prevSub?.argsSummary ? { ...prevSub.argsSummary } : null),
              resultSummary: p.resultSummary != null ? { ...p.resultSummary } : (prevSub?.resultSummary ? { ...prevSub.resultSummary } : null)
            };
            const nextSubs =
              subIdx === -1
                ? [...s.subagentSteps, subItem]
                : s.subagentSteps.map((sub, i) => (i === subIdx ? subItem : sub));
            return {
              ...s,
              expanded: true,
              subagentSteps: nextSubs
            };
          })
        : [
            ...state.steps,
            {
              stepId: p.parentStepId,
              toolName: "subagent",
              title: p.subagentTitle,
              status: "running" as const,
              expanded: true,
              subagentSteps: [
                {
                  stepId: p.stepId,
                  subagentId: p.subagentId,
                  subagentTitle: p.subagentTitle,
                  title: p.title,
                  status: p.status,
                  stepIndex: p.stepIndex ?? null,
                  phase: p.phase ?? null,
                  category: p.category ?? null,
                  summary: p.summary ?? null,
                  toolName: p.toolName ?? null,
                  latencyMs: p.latencyMs ?? null,
                  ok: p.ok ?? null,
                  errorCode: p.errorCode ?? null,
                  argsSummary: p.argsSummary ? { ...p.argsSummary } : null,
                  resultSummary: p.resultSummary ? { ...p.resultSummary } : null
                }
              ]
            }
          ];
      return {
        ...nextBase,
        status: nextBase.status === "idle" ? "streaming" : nextBase.status,
        steps
      };
    }

    case "chart": {
      const p = frame.payload as ChartArtifactPayload;
      return {
        ...nextBase,
        status: nextBase.status === "idle" ? "streaming" : nextBase.status,
        chartsById: {
          ...state.chartsById,
          [p.chartId]: normalizeChartArtifactView(p as unknown as Record<string, unknown>)
        }
      };
    }

    case "custom_artifact": {
      const p = frame.payload as CustomArtifactPayload;
      const nextArtifact = mergeCustomArtifactView(state.customArtifactsById[p.artifactId], p);
      const nextMap: Record<string, CustomArtifactView> = {
        ...state.customArtifactsById,
        [p.artifactId]: nextArtifact
      };
      return {
        ...nextBase,
        customArtifactsById: nextMap,
        customArtifacts: Object.values(nextMap)
      };
    }

    case "evidence_table": {
      const p = frame.payload as EvidenceTablePayload;
      const resolvedScopeCode = p.scopeCode ?? null;
      const resolvedScopeName = p.scopeName ?? null;
      const view: EvidenceTableView = {
        tableId: p.tableId,
        title: p.title,
        columns: p.columns,
        rows: p.rows,
        totalRows: p.totalRows,
        truncated: p.truncated ?? false,
        exportTicket: p.exportTicket ?? null,
        scopeCode: resolvedScopeCode,
        scopeName: resolvedScopeName,
        maskedColumns: p.maskedColumns ?? []
      };
      const existsIdx = state.evidenceTables.findIndex((t) => t.tableId === p.tableId);
      const evidenceTables =
        existsIdx === -1
          ? [...state.evidenceTables, view]
          : state.evidenceTables.map((t, i) => (i === existsIdx ? view : t));
      return { ...nextBase, evidenceTables };
    }

    case "evidence_meta": {
      const p = frame.payload as EvidenceMetaPayload;
      return {
        ...nextBase,
        citations: p.citations && p.citations.length > 0 ? p.citations : state.citations,
        sqlTrace: p.sqlTrace !== undefined ? p.sqlTrace : state.sqlTrace,
        evidenceMeta: p.metadata ? { ...state.evidenceMeta, ...p.metadata } : state.evidenceMeta
      };
    }

    case "hitl_request": {
      const p = frame.payload as HitlRequestEventPayload;
      return {
        ...nextBase,
        status: "awaiting_hitl",
        pendingHitl: {
          requestId: p.requestId,
          kind: p.kind,
          prompt: p.prompt,
          entityType: p.entityType ?? null,
          options: p.options,
          multiSelect: p.multiSelect,
          fields: p.fields,
          initialValues: p.initialValues,
          submitLabel: p.submitLabel,
          allowCustomInput: p.allowCustomInput ?? true,
          customInputLabel: p.customInputLabel ?? null,
          customInputPlaceholder: p.customInputPlaceholder ?? null,
          metadata: p.metadata
        }
      };
    }

    case "async_task_created": {
      const p = frame.payload as AsyncTaskCreatedPayload;
      const rec = mergeTaskRecord(state.tasks[p.taskUid], {
        taskUid: p.taskUid,
        taskType: p.taskType,
        title: p.title,
        status: p.status,
        conversationUid: state.conversationUid,
        summaryPayload: p.summaryPayload
      });
      return {
        ...nextBase,
        tasks: {
          ...state.tasks,
          [p.taskUid]: rec
        }
      };
    }

    case "async_task_updated": {
      const p = frame.payload as AsyncTaskUpdatedPayload;
      const prev = state.tasks[p.taskUid];
      const nextRec = mergeTaskRecord(prev, {
        taskUid: p.taskUid,
        status: p.status,
        stage: p.stage,
        progressPct: p.progressPct ?? undefined,
        conversationUid: prev?.conversationUid ?? state.conversationUid,
        artifact: p.artifact,
        errorMessage: p.errorMessage
      });
      return {
        ...nextBase,
        tasks: {
          ...state.tasks,
          [p.taskUid]: nextRec
        }
      };
    }

    case "done": {
      const p = frame.payload as DonePayload;
      const knownChartIds = Object.keys(state.chartsById);
      const validArtifactKeys = collectValidArtifactKeys(state.customArtifactsById);
      const withoutDeadCharts = stripDanglingChartPlaceholders(state.content, knownChartIds);
      const cleaned = stripDanglingArtifactPlaceholders(withoutDeadCharts, validArtifactKeys);
      let nextStatus: TurnPhaseStatus = "completed";
      if (p.finishReason === "cancelled") {
        nextStatus = "cancelled";
      } else if (p.finishReason === "hitl_paused" || p.finishReason === "disambiguation_required") {
        nextStatus = "awaiting_hitl";
      } else if (p.finishReason === "refused") {
        nextStatus = "refused";
      }
      const fallbackPhase: TurnPhase =
        p.finishReason === "cancelled"
          ? "cancelled"
          : p.finishReason === "hitl_paused" || p.finishReason === "disambiguation_required"
            ? "parked_hitl"
            : "done";
      const resolvedDonePhase: TurnPhase =
        state.phase !== null && TERMINAL_TURN_PHASES.has(state.phase)
          ? state.phase
          : fallbackPhase;
      const finalizedSteps = finalizeRunningSteps(state.steps, "warn");
      return {
        ...nextBase,
        status: nextStatus,
        phase: resolvedDonePhase,
        transitions: state.transitions,
        steps: finalizedSteps,
        finishReason: p.finishReason,
        finishReasonDetail: p.reasonDetail ?? state.finishReasonDetail,
        cleanContent: cleaned,
        chartPlaceholders: extractChartPlaceholders(cleaned),
        artifactPlaceholders: extractArtifactPlaceholders(cleaned),
        totalMs: p.totalMs ?? state.totalMs,
        totalSteps: p.totalSteps ?? state.totalSteps,
        usage: p.usage,
        telemetry: p.telemetry ?? state.telemetry,
        thinking:
          state.thinking.text.length > 0 && !state.thinking.autoCollapsed
            ? { ...state.thinking, collapsed: true, autoCollapsed: true }
            : state.thinking
      };
    }

    case "error": {
      const p = frame.payload as ErrorPayload;
      return {
        ...nextBase,
        status: "error",
        phase: "failed",
        steps: finalizeRunningSteps(state.steps, "error"),
        error: {
          errorCode: p.errorCode,
          message: p.message,
          retryable: p.retryable
        }
      };
    }
  }
}

/**
 * 将持久化历史中的 `TurnSnapshot` 1:1 完整水合还原为前端可读可交互的 `TurnViewState`。
 */
export function hydrateTurnState(snapshot: TurnSnapshot): TurnViewState {
  const chartsById: Record<string, ChartArtifactView> = {};
  for (const ch of snapshot.charts ?? []) {
    const cid = String(ch.chartId ?? "");
    if (!cid) continue;
    chartsById[cid] = normalizeChartArtifactView(ch as Record<string, unknown>);
  }

  const customArtifactsById: Record<string, CustomArtifactView> = {};
  const customArtifacts: CustomArtifactView[] = [];
  for (const art of snapshot.customArtifacts ?? []) {
    const item: CustomArtifactView = {
      artifactId: art.artifactId,
      artifactType: art.artifactType,
      title: art.title ?? "",
      data: { ...(art.data ?? {}) },
      schemaVersion: art.schemaVersion ?? null,
      metadata: art.metadata ? { ...art.metadata } : undefined
    };
    customArtifactsById[art.artifactId] = item;
    customArtifacts.push(item);
  }

  const evidenceTables: EvidenceTableView[] = (snapshot.evidenceTables ?? []).map((tbl) => ({
    tableId: String(tbl.tableId ?? ""),
    title: String(tbl.title ?? ""),
    columns: Array.isArray(tbl.columns) ? tbl.columns.map(String) : [],
    rows: Array.isArray(tbl.rows) ? (tbl.rows as Array<Record<string, unknown> | unknown[]>) : [],
    totalRows: Number(tbl.totalRows ?? 0),
    truncated: Boolean(tbl.truncated ?? false),
    exportTicket: (tbl.exportTicket as string | null | undefined) ?? null,
    scopeCode: (tbl.scopeCode as string | null | undefined) ?? null,
    scopeName: (tbl.scopeName as string | null | undefined) ?? null,
    maskedColumns: Array.isArray(tbl.maskedColumns) ? tbl.maskedColumns.map(String) : []
  }));

  const steps: StepCardView[] = (snapshot.steps ?? []).map((s) => {
    const subs = (s.subagentSteps ?? []).map((sub) => ({
      stepId: sub.stepId,
      subagentId: sub.subagentId,
      subagentTitle: sub.subagentTitle,
      title: sub.title,
      status: sub.status,
      stepIndex: sub.stepIndex ?? null,
      phase: sub.phase ?? null,
      category: sub.category ?? null,
      summary: sub.summary ?? null,
      toolName: sub.toolName ?? null,
      latencyMs: sub.latencyMs ?? null,
      ok: sub.ok ?? null,
      errorCode: sub.errorCode ?? null,
      argsSummary: sub.argsSummary ? { ...sub.argsSummary } : null,
      resultSummary: sub.resultSummary ? { ...sub.resultSummary } : null
    }));
    return {
      stepId: s.stepId,
      toolName: s.toolName,
      title: s.title,
      toolCallId: s.toolCallId ?? null,
      parentStepId: s.parentStepId ?? null,
      subagentId: s.subagentId ?? null,
      subagentTitle: s.subagentTitle ?? null,
      stage: s.stage ?? null,
      stepIndex: s.stepIndex ?? null,
      phase: s.phase ?? null,
      category: s.category ?? null,
      argsSummary: s.argsSummary ? { ...s.argsSummary } : null,
      resultSummary: s.resultSummary ? { ...s.resultSummary } : null,
      masked: s.masked ?? false,
      hidden: Boolean(s.hidden),
      isMeta: Boolean(s.isMeta),
      ok: s.ok ?? (s.status === "running" ? null : s.status === "ok" || s.status === "cached"),
      status: s.status,
      latencyMs: s.latencyMs,
      summary: s.summary ?? null,
      errorCode: s.errorCode ?? null,
      expanded: subs.length > 0,
      retries: (s.retries ?? []).map((r) => ({
        attempt: r.attempt,
        maxAttempts: r.maxAttempts,
        reasonCode: r.reasonCode,
        reasonText: r.reasonText ?? "",
        fixHint: r.fixHint ?? ""
      })),
      subagentSteps: subs
    };
  });

  const tasks: Record<string, AsyncTaskRecord> = {};
  for (const t of snapshot.tasks ?? []) {
    tasks[t.taskUid] = {
      ...t,
      status: normalizeTaskStatus(t.status),
      ...(t.artifact ? { artifact: { ...t.artifact } } : {}),
      ...(t.summaryPayload ? { summaryPayload: { ...t.summaryPayload } } : {})
    };
  }

  const rawContent = snapshot.content ?? "";
  const cleanContent = snapshot.cleanContent ?? rawContent;
  const errObj = snapshot.error as Record<string, unknown> | null | undefined;
  const ctxCmp = snapshot.contextCompacted as Record<string, unknown> | null | undefined;
  const resolvedPhase =
    snapshot.phase && isTurnPhase(snapshot.phase) ? snapshot.phase : null;

  return {
    runId: snapshot.runId || null,
    conversationUid: snapshot.conversationUid || null,
    mode: snapshot.mode || null,
    resumedFromSeq: null,
    lastSeq: 0,
    status: snapshot.status,
    phase: resolvedPhase,
    transitions: normalizeTransitions(snapshot.transitions),
    finishReason: (snapshot.finishReason as DonePayload["finishReason"] | null) ?? null,
    finishReasonDetail: snapshot.reasonDetail ?? null,
    thinking: {
      text: snapshot.thinkingText ?? "",
      collapsed: (snapshot.thinkingText ?? "").length > 0,
      autoCollapsed: (snapshot.thinkingText ?? "").length > 0,
      elapsedMs: snapshot.thinkingElapsedMs ?? 0
    },
    steps,
    content: rawContent,
    cleanContent,
    contentResetReason: null,
    chartPlaceholders: extractChartPlaceholders(cleanContent),
    artifactPlaceholders: extractArtifactPlaceholders(cleanContent),
    chartsById,
    customArtifactsById,
    customArtifacts,
    contextCompacted: ctxCmp
      ? {
          beforeTokens: Number(ctxCmp.beforeTokens ?? 0),
          afterTokens: Number(ctxCmp.afterTokens ?? 0),
          keptMessages: Number(ctxCmp.keptMessages ?? 0)
        }
      : null,
    evidenceTables,
    citations: snapshot.citations ?? [],
    sqlTrace: snapshot.sqlTrace ?? null,
    evidenceMeta: snapshot.evidenceMeta ?? {},
    pendingHitl: snapshot.pendingHitl ?? null,
    tasks,
    totalMs: snapshot.totalMs ?? null,
    totalSteps: snapshot.totalSteps ?? null,
    usage: snapshot.usage ?? {},
    telemetry: snapshot.telemetry ?? null,
    error: errObj
      ? {
          errorCode: String(errObj.errorCode ?? "ERROR"),
          message: String(errObj.message ?? ""),
          retryable: Boolean(errObj.retryable ?? false)
        }
      : null,
    extra: {}
  };
}

/**
 * 将前端 `TurnViewState` 反向脱水为可持久化的标准 `TurnSnapshot`（与 `hydrateTurnState` 对称）。
 */
export function dehydrateTurnState(view: TurnViewState): TurnSnapshot {
  return {
    runId: view.runId ?? "",
    conversationUid: view.conversationUid ?? "",
    mode: view.mode ?? "default",
    status: view.status,
    phase: view.phase ?? null,
    transitions: view.transitions.map((tr) => ({
      ...tr,
      ...(tr.metadata ? { metadata: { ...tr.metadata } } : {})
    })),
    finishReason: view.finishReason ?? null,
    reasonDetail: view.finishReasonDetail ?? null,
    thinkingText: view.thinking.text,
    thinkingElapsedMs: view.thinking.elapsedMs ?? 0,
    content: view.content,
    cleanContent: view.cleanContent,
    steps: view.steps.map((s) => {
      const stepRec: SnapshotStepRecord = {
        stepId: s.stepId,
        toolName: s.toolName,
        title: s.title,
        ...(s.toolCallId !== undefined ? { toolCallId: s.toolCallId } : {}),
        ...(s.parentStepId !== undefined ? { parentStepId: s.parentStepId } : {}),
        ...(s.subagentId !== undefined ? { subagentId: s.subagentId } : {}),
        ...(s.subagentTitle !== undefined ? { subagentTitle: s.subagentTitle } : {}),
        stage: s.stage ?? null,
        stepIndex: s.stepIndex ?? null,
        phase: s.phase ?? null,
        category: s.category ?? null,
        argsSummary: s.argsSummary ? { ...s.argsSummary } : null,
        resultSummary: s.resultSummary ? { ...s.resultSummary } : null,
        masked: s.masked ?? false,
        hidden: Boolean(s.hidden),
        isMeta: Boolean(s.isMeta),
        ok: s.ok ?? null,
        status: s.status,
        latencyMs: s.latencyMs ?? 0,
        summary: s.summary ?? null,
        errorCode: s.errorCode ?? null,
        retries: (s.retries ?? []).map((r) => ({ ...r })),
        subagentSteps: s.subagentSteps.map((sub) => ({
          stepId: sub.stepId,
          subagentId: sub.subagentId,
          subagentTitle: sub.subagentTitle,
          title: sub.title,
          status: sub.status,
          stepIndex: sub.stepIndex ?? null,
          phase: sub.phase ?? null,
          category: sub.category ?? null,
          summary: sub.summary ?? null,
          toolName: sub.toolName ?? null,
          latencyMs: sub.latencyMs ?? null,
          ok: sub.ok ?? null,
          errorCode: sub.errorCode ?? null,
          argsSummary: sub.argsSummary ? { ...sub.argsSummary } : null,
          resultSummary: sub.resultSummary ? { ...sub.resultSummary } : null
        }))
      };
      return stepRec;
    }),
    charts: Object.values(view.chartsById).map((c) => ({
      chartId: c.chartId,
      chartType: c.chartType,
      title: c.title,
      option: c.option,
      ...(c.diagramCode !== undefined ? { diagramCode: c.diagramCode } : {}),
      ...(c.caption !== undefined ? { caption: c.caption } : {}),
      ...(c.theme !== undefined ? { theme: c.theme } : {}),
      ...(c.height !== undefined ? { height: c.height } : {}),
      ...(c.aspectRatio !== undefined ? { aspectRatio: c.aspectRatio } : {}),
      ...(c.yamlFence !== undefined ? { yamlFence: c.yamlFence } : {}),
      ...(c.metadata !== undefined && c.metadata !== null && typeof c.metadata === "object" && !Array.isArray(c.metadata)
        ? { metadata: { ...c.metadata } }
        : {})
    })),
    customArtifacts: view.customArtifacts.map((a) => ({
      artifactId: a.artifactId,
      artifactType: a.artifactType,
      title: a.title,
      data: { ...a.data },
      schemaVersion: a.schemaVersion ?? null,
      ...(a.metadata ? { metadata: { ...a.metadata } } : {})
    })),
    evidenceTables: view.evidenceTables.map((t) => ({
      tableId: t.tableId,
      title: t.title,
      columns: [...t.columns],
      rows: t.rows,
      totalRows: t.totalRows,
      truncated: t.truncated,
      exportTicket: t.exportTicket ?? null,
      scopeCode: t.scopeCode ?? null,
      scopeName: t.scopeName ?? null,
      maskedColumns: [...(t.maskedColumns ?? [])]
    })),
    citations: [...view.citations],
    sqlTrace: view.sqlTrace ? { ...view.sqlTrace } : null,
    evidenceMeta: { ...view.evidenceMeta },
    contextCompacted: view.contextCompacted ? { ...view.contextCompacted } : null,
    pendingHitl: view.pendingHitl
      ? {
          ...view.pendingHitl,
          options: (view.pendingHitl.options ?? []).map((opt) => ({
            ...opt,
            ...(opt.metadata ? { metadata: { ...opt.metadata } } : {})
          })),
          ...(view.pendingHitl.fields
            ? {
                fields: view.pendingHitl.fields.map((f) => ({
                  ...f,
                  ...(f.options ? { options: f.options.map((o) => ({ ...o })) } : {})
                }))
              }
            : {}),
          ...(view.pendingHitl.initialValues ? { initialValues: { ...view.pendingHitl.initialValues } } : {}),
          ...(view.pendingHitl.metadata ? { metadata: { ...view.pendingHitl.metadata } } : {})
        }
      : null,
    tasks: Object.values(view.tasks).map((t) => ({ ...t })),
    totalMs: view.totalMs ?? null,
    totalSteps: view.totalSteps ?? null,
    usage: { ...view.usage },
    telemetry: view.telemetry ? { ...view.telemetry } : null,
    error: view.error ? { ...view.error } : null
  };
}

export interface DeliverableDedupeResult {
  charts: ChartArtifactView[];
  customArtifacts: CustomArtifactView[];
  evidenceTables: EvidenceTableView[];
}

/**
 * 对多轮对话历史或报告产物集合中的图表、自定义交付物与证据表执行按标识保序去重（后者覆盖同名旧版本）。
 */
export function dedupeTurnDeliverables(
  turns: ReadonlyArray<
    Pick<Partial<TurnViewState>, "chartsById" | "customArtifacts" | "evidenceTables">
  >
): DeliverableDedupeResult {
  const chartsMap = new Map<string, ChartArtifactView>();
  const customMap = new Map<string, CustomArtifactView>();
  const tablesMap = new Map<string, EvidenceTableView>();
  for (const turn of turns) {
    if (turn.chartsById) {
      for (const chart of Object.values(turn.chartsById)) {
        chartsMap.set(chart.chartId, chart);
      }
    }
    if (turn.customArtifacts) {
      for (const art of turn.customArtifacts) {
        customMap.set(art.artifactId, art);
      }
    }
    if (turn.evidenceTables) {
      for (const tbl of turn.evidenceTables) {
        tablesMap.set(tbl.tableId, tbl);
      }
    }
  }
  return {
    charts: Array.from(chartsMap.values()),
    customArtifacts: Array.from(customMap.values()),
    evidenceTables: Array.from(tablesMap.values())
  };
}

/**
 * 过滤掉标记了 `hidden` 或 `isMeta` 的内部元步骤卡片，供终端过程时间线直接渲染。
 */
export function getVisibleSteps(state: Pick<TurnViewState, "steps">): StepCardView[] {
  return state.steps.filter((s) => !s.hidden && !s.isMeta);
}
