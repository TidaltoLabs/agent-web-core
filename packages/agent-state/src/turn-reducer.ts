import {
  TERMINAL_TURN_PHASES,
  extractArtifactPlaceholders,
  extractChartPlaceholders,
  isTurnPhase,
  mergeTaskRecord,
  stripDanglingArtifactPlaceholders,
  stripDanglingChartPlaceholders,
  type ArtifactPlaceholder,
  type AsyncTaskCreatedPayload,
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
  type PhaseChangedPayload,
  type RunStartedPayload,
  type SseEventFrame,
  type StepEndPayload,
  type StepRetryPayload,
  type StepStartPayload,
  type SubagentStepPayload,
  type ThinkingDeltaPayload,
  type TransitionRecord,
  type TurnPhase
} from "@tidaltolabs/agent-protocol";
import { deepClone, isPlainRecord } from "./turn-clone.js";
import { normalizeChartArtifactView, normalizeEvidenceTableView } from "./turn-snapshot.js";
import type {
  ChartArtifactView,
  CustomArtifactView,
  StepCardView,
  StepRetryView,
  SubagentStepView,
  ThinkingView,
  TurnPhaseCategory,
  TurnPhaseStatus,
  TurnViewState
} from "./turn-types.js";

// 保持原有公开导入路径 100% 兼容
export {
  dedupeTurnDeliverables,
  dehydrateTurnState,
  getVisibleSteps,
  hydrateTurnState
} from "./turn-snapshot.js";
export type {
  ChartArtifactView,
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

function defineOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function mergeCustomArtifactView(
  existing: CustomArtifactView | undefined,
  payload: CustomArtifactPayload
): CustomArtifactView {
  const incomingData = isPlainRecord(payload.data) ? deepClone(payload.data) : {};
  const incomingMeta = isPlainRecord(payload.metadata) ? deepClone(payload.metadata) : {};
  const baseMeta = existing?.metadata ? deepClone(existing.metadata) : {};
  if (!existing || payload.mode === "replace") {
    return {
      artifactId: payload.artifactId,
      artifactType: payload.artifactType,
      title: payload.title || existing?.title || "",
      data: incomingData,
      schemaVersion: payload.schemaVersion ?? existing?.schemaVersion ?? null,
      metadata: { ...baseMeta, ...incomingMeta }
    };
  }

  const nextData: Record<string, unknown> = deepClone(existing.data);
  if (payload.mode === "merge") {
    // 逐键使用 defineProperty 写入，防止 "__proto__" 等键引发原型污染
    for (const [k, v] of Object.entries(incomingData)) {
      defineOwnProperty(nextData, k, v);
    }
  } else if (payload.mode === "append") {
    for (const [k, v] of Object.entries(incomingData)) {
      const hasOwn = Object.prototype.hasOwnProperty.call(nextData, k);
      const prevVal = hasOwn ? nextData[k] : undefined;
      if (Array.isArray(prevVal) && Array.isArray(v)) {
        defineOwnProperty(nextData, k, [...prevVal, ...v]);
      } else if (typeof prevVal === "string" && typeof v === "string") {
        defineOwnProperty(nextData, k, prevVal + v);
      } else {
        defineOwnProperty(nextData, k, v);
      }
    }
  }

  return {
    artifactId: payload.artifactId,
    artifactType: payload.artifactType || existing.artifactType,
    title: payload.title || existing.title,
    data: nextData,
    schemaVersion: payload.schemaVersion ?? existing.schemaVersion ?? null,
    metadata: { ...baseMeta, ...incomingMeta }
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

/**
 * 清理正文中的悬空图表与自定义交付物占位符，并重新提取有效占位符清单（供内部与 TurnController 共用）。
 */
export function cleanDanglingContent(
  content: string,
  chartsById: Record<string, ChartArtifactView>,
  customArtifactsById: Record<string, CustomArtifactView>
): {
  cleanContent: string;
  chartPlaceholders: string[];
  artifactPlaceholders: ArtifactPlaceholder[];
} {
  const knownChartIds = Object.keys(chartsById);
  const validArtifactKeys = collectValidArtifactKeys(customArtifactsById);
  const withoutDeadCharts = stripDanglingChartPlaceholders(content, knownChartIds);
  const cleanContent = stripDanglingArtifactPlaceholders(withoutDeadCharts, validArtifactKeys);
  return {
    cleanContent,
    chartPlaceholders: extractChartPlaceholders(cleanContent),
    artifactPlaceholders: extractArtifactPlaceholders(cleanContent)
  };
}

/**
 * 若存在尚未自动收起的思考内容，将其置为已折叠终态（供内部与 TurnController 共用）。
 */
export function autoCollapseThinking(thinking: ThinkingView): ThinkingView {
  return thinking.text.length > 0 && !thinking.autoCollapsed
    ? { ...thinking, collapsed: true, autoCollapsed: true }
    : thinking;
}

/**
 * 将仍处于 `running` 态的主/子步骤统一收敛为指定终态并将 `ok` 置为 `false`（供内部与 TurnController 共用）。
 */
export function finalizeRunningSteps(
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
      const clonedExtra = hasExtraPayload ? deepClone(extraPayload) : undefined;
      return {
        ...baseState,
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
        ...(isPlainRecord(p.metadata) && Object.keys(p.metadata).length > 0
          ? { metadata: deepClone(p.metadata) }
          : {})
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
        argsSummary: isPlainRecord(p.argsSummary) ? deepClone(p.argsSummary) : null,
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
                  resultSummary: isPlainRecord(p.resultSummary)
                    ? deepClone(p.resultSummary)
                    : (s.resultSummary ?? null),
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
              resultSummary: isPlainRecord(p.resultSummary) ? deepClone(p.resultSummary) : null,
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
            // 按 (subagentId, stepId) 联合键匹配，避免并发子代理使用相同局部 stepId 时互相覆盖
            const subIdx = s.subagentSteps.findIndex(
              (sub) => sub.subagentId === p.subagentId && sub.stepId === p.stepId
            );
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
              argsSummary: isPlainRecord(p.argsSummary)
                ? deepClone(p.argsSummary)
                : prevSub?.argsSummary
                  ? deepClone(prevSub.argsSummary)
                  : null,
              resultSummary: isPlainRecord(p.resultSummary)
                ? deepClone(p.resultSummary)
                : prevSub?.resultSummary
                  ? deepClone(prevSub.resultSummary)
                  : null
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
                  argsSummary: isPlainRecord(p.argsSummary) ? deepClone(p.argsSummary) : null,
                  resultSummary: isPlainRecord(p.resultSummary) ? deepClone(p.resultSummary) : null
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
      const view = normalizeEvidenceTableView(p as unknown as Record<string, unknown>);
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
        citations: p.citations && p.citations.length > 0 ? deepClone(p.citations) : state.citations,
        evidenceMeta: isPlainRecord(p.metadata)
          ? { ...state.evidenceMeta, ...deepClone(p.metadata) }
          : state.evidenceMeta
      };
    }

    case "hitl_request": {
      const p = frame.payload as HitlRequestEventPayload;
      return {
        ...nextBase,
        status: "awaiting_hitl",
        pendingHitl: deepClone({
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
        })
      };
    }

    case "async_task_created": {
      const p = frame.payload as AsyncTaskCreatedPayload;
      const rec = deepClone(
        mergeTaskRecord(state.tasks[p.taskUid], {
          taskUid: p.taskUid,
          taskType: p.taskType,
          title: p.title,
          status: p.status,
          conversationUid: state.conversationUid,
          summaryPayload: isPlainRecord(p.summaryPayload) ? deepClone(p.summaryPayload) : undefined
        })
      );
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
      const nextRec = deepClone(
        mergeTaskRecord(prev, {
          taskUid: p.taskUid,
          status: p.status,
          stage: p.stage,
          progressPct: p.progressPct ?? undefined,
          conversationUid: prev?.conversationUid ?? state.conversationUid,
          artifact: p.artifact ? deepClone(p.artifact) : p.artifact,
          errorMessage: p.errorMessage
        })
      );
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
      const cleaned = cleanDanglingContent(state.content, state.chartsById, state.customArtifactsById);
      const isCircuitBreaker = p.finishReason === "circuit_breaker";
      let nextStatus: TurnPhaseStatus = "completed";
      if (p.finishReason === "cancelled") {
        nextStatus = "cancelled";
      } else if (p.finishReason === "hitl_paused" || p.finishReason === "disambiguation_required") {
        nextStatus = "awaiting_hitl";
      } else if (p.finishReason === "refused") {
        nextStatus = "refused";
      } else if (isCircuitBreaker) {
        nextStatus = "error";
      }
      const fallbackPhase: TurnPhase =
        p.finishReason === "cancelled"
          ? "cancelled"
          : p.finishReason === "hitl_paused" || p.finishReason === "disambiguation_required"
            ? "parked_hitl"
            : isCircuitBreaker
              ? "failed"
              : "done";
      // circuit_breaker 与 error 终态对称，强制将 phase 收敛为 "failed"
      const resolvedDonePhase: TurnPhase = isCircuitBreaker
        ? "failed"
        : state.phase !== null && TERMINAL_TURN_PHASES.has(state.phase)
          ? state.phase
          : fallbackPhase;
      const finalizedSteps = finalizeRunningSteps(state.steps, isCircuitBreaker ? "error" : "warn");
      return {
        ...nextBase,
        status: nextStatus,
        phase: resolvedDonePhase,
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

    case "error": {
      const p = frame.payload as ErrorPayload;
      const cleaned = cleanDanglingContent(state.content, state.chartsById, state.customArtifactsById);
      return {
        ...nextBase,
        status: "error",
        phase: "failed",
        steps: finalizeRunningSteps(state.steps, "error"),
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
  }
}
