import {
  extractArtifactPlaceholders,
  extractChartPlaceholders,
  isAllowedTransition,
  type DonePayload,
  type ErrorPayload,
  type PhaseChangedPayload,
  type RunStartedPayload,
  type SseEventFrame,
  type TransitionRecord,
  type TurnPhase
} from "@tidaltolabs/agent-protocol";
import { deepClone, isPlainRecord } from "./turn-clone.js";
import {
  applyAsyncTaskCreated,
  applyAsyncTaskUpdated,
  applyChart,
  applyCustomArtifact,
  applyEvidenceMeta,
  applyEvidenceTable,
  applyHitlRequest
} from "./turn-reducers-artifacts.js";
import {
  alignStatusWithTerminalPhase,
  autoCollapseThinking,
  cleanDanglingContent,
  finalizeRunningSteps,
  isTerminalPhase,
  isTerminalTurnState,
  pickCheckpointProvenance,
  shouldRescanPlaceholders
} from "./turn-reducers-helpers.js";
import {
  applyStepEnd,
  applyStepRetry,
  applyStepStart,
  applySubagentStep
} from "./turn-reducers-steps.js";
import type { TurnPhaseCategory, TurnPhaseStatus, TurnViewState } from "./turn-types.js";

// 保持原有公开导入路径 100% 兼容
export {
  autoCollapseThinking,
  cleanDanglingContent,
  finalizeRunningSteps
} from "./turn-reducers-helpers.js";
export {
  dedupeTurnDeliverables,
  dehydrateTurnState,
  getVisibleSteps,
  hydrateTurnState
} from "./turn-snapshot.js";
export type {
  ChartArtifactView,
  CheckpointProvenanceFields,
  ContextCompactedView,
  CustomArtifactView,
  DeliverableDedupeResult,
  EvidenceTableView,
  HydrateTurnStateOptions,
  StepCardView,
  StepRetryView,
  SubagentStepView,
  ThinkingView,
  TurnErrorView,
  TurnPhaseCategory,
  TurnPhaseStatus,
  TurnViewState
} from "./turn-types.js";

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

function applyRunStarted(
  state: TurnViewState,
  nextBase: TurnViewState,
  seq: number,
  p: RunStartedPayload
): TurnViewState {
  if (state.runId === p.runId && seq <= state.lastSeq && state.lastSeq > 0) {
    return state;
  }
  const isNewRun = state.runId !== null && state.runId !== p.runId;
  const isSameRunResume = state.runId === p.runId;
  // 同 runId 已落定终态后忽略迟到 run_started，防止 status 回退为 streaming
  if (isSameRunResume && isTerminalTurnState(state)) {
    return nextBase;
  }
  const baseState: TurnViewState = isNewRun
    ? {
        ...createInitialTurnState(),
        ...(state.extra !== undefined ? { extra: state.extra } : {}),
        lastSeq: seq
      }
    : nextBase;
  const {
    seq: _seq,
    runId: _r,
    conversationUid: _c,
    mode: _m,
    resumedFromSeq: _rf,
    runtimeKey: _rk,
    checkpointId: _cid,
    checkpointSha: _csha,
    ...extraPayload
  } = p as RunStartedPayload & Readonly<Record<string, unknown>>;
  const provenancePatch = pickCheckpointProvenance([
    isSameRunResume ? state : undefined,
    p as Readonly<Record<string, unknown>>
  ]);
  const clonedExtra = Object.keys(extraPayload).length > 0 ? deepClone(extraPayload) : undefined;
  return {
    ...baseState,
    ...provenancePatch,
    runId: p.runId,
    conversationUid: p.conversationUid,
    mode: p.mode,
    resumedFromSeq: p.resumedFromSeq ?? (isSameRunResume ? state.resumedFromSeq : null),
    ...(clonedExtra
      ? {
          runStartedExtra: {
            ...(isSameRunResume && state.runStartedExtra ? deepClone(state.runStartedExtra) : undefined),
            ...clonedExtra
          }
        }
      : isSameRunResume && state.runStartedExtra
        ? { runStartedExtra: deepClone(state.runStartedExtra) }
        : {}),
    status: "streaming",
    phase: isSameRunResume && state.phase !== null ? state.phase : "ingress",
    transitions: isSameRunResume ? state.transitions : [],
    contentResetReason: isSameRunResume ? state.contentResetReason : null,
    error: null
  };
}

function applyPhaseChanged(
  state: TurnViewState,
  nextBase: TurnViewState,
  p: PhaseChangedPayload
): TurnViewState {
  if (p.isSubagent || isTerminalPhase(state.phase)) {
    return nextBase;
  }
  // 校验跃迁邻接白名单与来源阶段连续性（与 Python TurnFrameAccumulator 严格对齐）
  if (!isAllowedTransition(p.fromPhase, p.toPhase)) {
    return nextBase;
  }
  if (state.phase !== null && p.fromPhase !== state.phase) {
    return nextBase;
  }
  const rec: TransitionRecord = {
    fromPhase: p.fromPhase,
    toPhase: p.toPhase,
    reason: p.reason ?? "",
    step: p.step ?? 0,
    timestampMs: p.timestampMs ?? null,
    ...(isPlainRecord(p.metadata) && Object.keys(p.metadata).length > 0
      ? { metadata: deepClone(p.metadata) }
      : {})
  };
  const nextStatus: TurnPhaseStatus = state.status === "idle" ? "streaming" : state.status;
  return {
    ...nextBase,
    status: nextStatus,
    phase: p.toPhase,
    transitions: [...state.transitions, rec]
  };
}

function inferTerminalPhaseFromStatus(status: TurnPhaseStatus): TurnPhase {
  if (status === "error") {
    return "failed";
  }
  if (status === "cancelled") {
    return "cancelled";
  }
  return "done";
}

function applyDone(
  state: TurnViewState,
  nextBase: TurnViewState,
  p: DonePayload
): TurnViewState {
  const cleaned = cleanDanglingContent(state.content, state.chartsById, state.customArtifactsById);
  const isCircuitBreaker = p.finishReason === "circuit_breaker";
  const nextTelemetry = state.telemetry ?? (isPlainRecord(p.telemetry) ? deepClone(p.telemetry) : null);
  // Pin-on-Ingress：既有已锁定值绝不被后续 done 帧覆写，仅按 state -> done -> done.telemetry 补空
  const provenancePatch = pickCheckpointProvenance([
    state,
    p as unknown as Readonly<Record<string, unknown>>,
    isPlainRecord(p.telemetry) ? p.telemetry : undefined,
    state.telemetry
  ]);
  let resolvedPhase: TurnPhase;
  let nextStatus: TurnPhaseStatus;
  if (isTerminalTurnState(state)) {
    // 坚守终态单调保护：已进入终态 phase 或终态 status（含 phase === null && status === "error" 等）后不覆写既有终态与元信息，仅按需补空
    resolvedPhase = isTerminalPhase(state.phase)
      ? state.phase
      : inferTerminalPhaseFromStatus(state.status);
    nextStatus = alignStatusWithTerminalPhase(
      resolvedPhase,
      state.status,
      state.finishReason ?? p.finishReason
    );
    const finalizedSteps = finalizeRunningSteps(state.steps, resolvedPhase === "failed" ? "error" : "warn");
    const hasUsage = Object.keys(state.usage).length > 0;
    return {
      ...nextBase,
      ...provenancePatch,
      status: nextStatus,
      phase: resolvedPhase,
      transitions: state.transitions,
      steps: finalizedSteps,
      finishReason: state.finishReason ?? p.finishReason,
      finishReasonDetail: state.finishReasonDetail ?? p.reasonDetail ?? null,
      cleanContent: cleaned.cleanContent,
      chartPlaceholders: cleaned.chartPlaceholders,
      artifactPlaceholders: cleaned.artifactPlaceholders,
      totalMs: state.totalMs ?? p.totalMs ?? null,
      totalSteps: state.totalSteps ?? p.totalSteps ?? null,
      usage: hasUsage ? state.usage : (isPlainRecord(p.usage) ? deepClone(p.usage) : {}),
      telemetry: nextTelemetry,
      thinking: autoCollapseThinking(state.thinking)
    };
  }
  if (isCircuitBreaker) {
    resolvedPhase = "failed";
    nextStatus = "error";
  } else if (p.finishReason === "cancelled") {
    resolvedPhase = "cancelled";
    nextStatus = "cancelled";
  } else if (p.finishReason === "hitl_paused" || p.finishReason === "disambiguation_required") {
    resolvedPhase = "parked_hitl";
    nextStatus = "awaiting_hitl";
  } else if (p.finishReason === "refused") {
    resolvedPhase = "done";
    nextStatus = "refused";
  } else {
    resolvedPhase = "done";
    nextStatus = "completed";
  }
  const finalizedSteps = finalizeRunningSteps(state.steps, resolvedPhase === "failed" ? "error" : "warn");
  return {
    ...nextBase,
    ...provenancePatch,
    status: nextStatus,
    phase: resolvedPhase,
    transitions: state.transitions,
    steps: finalizedSteps,
    finishReason: p.finishReason,
    finishReasonDetail: p.reasonDetail ?? state.finishReasonDetail,
    cleanContent: cleaned.cleanContent,
    chartPlaceholders: cleaned.chartPlaceholders,
    artifactPlaceholders: cleaned.artifactPlaceholders,
    totalMs: p.totalMs ?? state.totalMs,
    totalSteps: p.totalSteps ?? state.totalSteps,
    usage: isPlainRecord(p.usage) ? deepClone(p.usage) : {},
    telemetry: isPlainRecord(p.telemetry) ? deepClone(p.telemetry) : state.telemetry,
    thinking: autoCollapseThinking(state.thinking)
  };
}

function applyError(
  state: TurnViewState,
  nextBase: TurnViewState,
  p: ErrorPayload
): TurnViewState {
  const cleaned = cleanDanglingContent(state.content, state.chartsById, state.customArtifactsById);
  const finalizedSteps = finalizeRunningSteps(state.steps, "error");
  // 若已处于非 failed/error 终态（含 phase === null 且 status 为 completed/refused/cancelled），保持原终态与错误字段不被覆写
  if (isTerminalTurnState(state) && state.phase !== "failed" && state.status !== "error") {
    const resolvedPhase = isTerminalPhase(state.phase)
      ? state.phase
      : inferTerminalPhaseFromStatus(state.status);
    return {
      ...nextBase,
      phase: resolvedPhase,
      status: alignStatusWithTerminalPhase(resolvedPhase, state.status),
      steps: finalizedSteps,
      cleanContent: cleaned.cleanContent,
      chartPlaceholders: cleaned.chartPlaceholders,
      artifactPlaceholders: cleaned.artifactPlaceholders,
      thinking: autoCollapseThinking(state.thinking)
    };
  }
  return {
    ...nextBase,
    status: "error",
    phase: "failed",
    steps: finalizedSteps,
    cleanContent: cleaned.cleanContent,
    chartPlaceholders: cleaned.chartPlaceholders,
    artifactPlaceholders: cleaned.artifactPlaceholders,
    thinking: autoCollapseThinking(state.thinking),
    error: {
      errorCode: p.errorCode,
      message: p.message,
      retryable: p.retryable
    }
  };
}

/**
 * 纯函数归约器：消费 19 联判别联合 `SseEventFrame` 并合并至不可变 `TurnViewState`。
 * 1. 若帧序号不大于 `lastSeq`（且 `lastSeq > 0`），安全幂等跳过；
 * 2. 一旦落定终态，阻断所有迟到非终态帧（仅放行 `done`/`error` 收敛、`async_task_*` 更新与不同 `runId` 的 `run_started`）。
 */
export function reduceTurnFrame(state: TurnViewState, frame: SseEventFrame): TurnViewState {
  if (frame.event !== "run_started" && frame.seq <= state.lastSeq && state.lastSeq > 0) {
    return state;
  }

  const nextBase: TurnViewState = { ...state, lastSeq: frame.seq };

  if (
    isTerminalTurnState(state) &&
    frame.event !== "done" &&
    frame.event !== "error" &&
    frame.event !== "async_task_created" &&
    frame.event !== "async_task_updated" &&
    frame.event !== "run_started"
  ) {
    return nextBase;
  }

  switch (frame.event) {
    case "run_started":
      return applyRunStarted(state, nextBase, frame.seq, frame.payload);
    case "phase_changed":
      return applyPhaseChanged(state, nextBase, frame.payload);
    case "thinking_delta": {
      const p = frame.payload;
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
      const p = frame.payload;
      const content = state.content + p.delta;
      const rescan = shouldRescanPlaceholders(content, p.delta);
      return {
        ...nextBase,
        status: state.status === "idle" ? "streaming" : state.status,
        content,
        cleanContent: content,
        chartPlaceholders: rescan ? extractChartPlaceholders(content) : state.chartPlaceholders,
        artifactPlaceholders: rescan ? extractArtifactPlaceholders(content) : state.artifactPlaceholders,
        thinking: autoCollapseThinking(state.thinking)
      };
    }
    case "content_reset":
      return {
        ...nextBase,
        content: "",
        cleanContent: "",
        contentResetReason: frame.payload.reason ?? null,
        chartPlaceholders: [],
        artifactPlaceholders: []
      };
    case "context_compacted":
      return {
        ...nextBase,
        contextCompacted: {
          beforeTokens: frame.payload.beforeTokens,
          afterTokens: frame.payload.afterTokens,
          keptMessages: frame.payload.keptMessages ?? 0
        }
      };
    case "step_start":
      return applyStepStart(nextBase, frame.payload);
    case "step_retry":
      return applyStepRetry(nextBase, frame.payload);
    case "step_end":
      return applyStepEnd(nextBase, frame.payload);
    case "subagent_step":
      return applySubagentStep(nextBase, frame.payload);
    case "chart":
      return applyChart(nextBase, frame.payload);
    case "custom_artifact":
      return applyCustomArtifact(nextBase, frame.payload);
    case "evidence_table":
      return applyEvidenceTable(nextBase, frame.payload);
    case "evidence_meta":
      return applyEvidenceMeta(nextBase, frame.payload);
    case "hitl_request":
      return applyHitlRequest(nextBase, frame.payload);
    case "async_task_created":
      return applyAsyncTaskCreated(nextBase, frame.payload);
    case "async_task_updated":
      return applyAsyncTaskUpdated(nextBase, frame.payload);
    case "done":
      return applyDone(state, nextBase, frame.payload);
    case "error":
      return applyError(state, nextBase, frame.payload);
  }
}
