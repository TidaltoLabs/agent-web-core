import {
  extractChartPlaceholders,
  mergeTaskRecord,
  stripDanglingChartPlaceholders,
  type AsyncTaskCreatedPayload,
  type AsyncTaskRecord,
  type AsyncTaskUpdatedPayload,
  type ChartArtifactPayload,
  type ContentDeltaPayload,
  type ContentResetPayload,
  type ContextCompactedPayload,
  type DonePayload,
  type ErrorPayload,
  type EvidenceMetaPayload,
  type EvidenceTablePayload,
  type HitlRequestEventPayload,
  type HitlRequestPayload,
  type RunStartedPayload,
  type SseEventFrame,
  type StepEndPayload,
  type StepRetryPayload,
  type StepStartPayload,
  type SubagentStepPayload,
  type ThinkingDeltaPayload
} from "@tidaltolabs/agent-protocol";

export type TurnPhaseStatus =
  | "idle"
  | "streaming"
  | "awaiting_hitl"
  | "completed"
  | "cancelled"
  | "refused"
  | "error";

export interface SubagentStepView {
  stepId: string;
  subagentId: string;
  subagentTitle: string;
  title: string;
  status: "running" | "ok" | "error" | "cached" | "blocked";
  summary?: string | null;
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
  stage?: string | null;
  stepIndex?: number | null;
  phase?: string | null;
  category?: string | null;
  argsSummary?: Record<string, unknown> | null;
  resultSummary?: Record<string, unknown> | null;
  masked?: boolean;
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
  spaceCode?: string | null;
  spaceName?: string | null;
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
  lastSeq: number;
  status: TurnPhaseStatus;
  finishReason: DonePayload["finishReason"] | null;
  finishReasonDetail: string | null;
  thinking: ThinkingView;
  steps: StepCardView[];
  content: string;
  cleanContent: string;
  chartPlaceholders: string[];
  chartsById: Record<string, ChartArtifactView>;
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
    chartPlaceholders: [],
    chartsById: {},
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
    error: null
  };
}

/**
 * 纯函数归约器：将单个强类型 SSE v1 事件帧合并到不可变 TurnViewState 中。
 * 若帧序号不大于 lastSeq（且 lastSeq > 0），将安全幂等跳过。
 */
export function reduceTurnFrame(state: TurnViewState, frame: SseEventFrame): TurnViewState {
  if (frame.seq <= state.lastSeq && state.lastSeq > 0) {
    return state;
  }

  const nextBase: TurnViewState = {
    ...state,
    lastSeq: frame.seq
  };

  switch (frame.event) {
    case "run_started": {
      const p = frame.payload as RunStartedPayload;
      return {
        ...nextBase,
        runId: p.runId,
        conversationUid: p.conversationUid,
        mode: p.mode,
        resumedFromSeq: p.resumedFromSeq ?? null,
        status: "streaming",
        error: null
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
          // 流式思考阶段默认保持展开，若收到 done 标志或已自动收起则尊重状态
          collapsed: collapsedByDone ? true : state.thinking.autoCollapsed ? state.thinking.collapsed : false,
          autoCollapsed: collapsedByDone ? true : state.thinking.autoCollapsed,
          elapsedMs: p.elapsedMs ?? state.thinking.elapsedMs ?? 0
        }
      };
    }

    case "content_delta": {
      const p = frame.payload as ContentDeltaPayload;
      const content = state.content + p.delta;
      // 收到正文首个增量字符时自动收起思考面板（仅首次触发，尊重后续用户手动切换）
      const shouldAutoCollapse = state.thinking.text.length > 0 && !state.thinking.autoCollapsed;
      return {
        ...nextBase,
        status: state.status === "idle" ? "streaming" : state.status,
        content,
        cleanContent: content,
        chartPlaceholders: extractChartPlaceholders(content),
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
      const _p = frame.payload as ContentResetPayload;
      return {
        ...nextBase,
        content: "",
        cleanContent: "",
        chartPlaceholders: []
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
        stage: p.stage ?? null,
        stepIndex: p.stepIndex ?? null,
        phase: p.phase ?? null,
        category: p.category ?? null,
        argsSummary: p.argsSummary ?? null,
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
                ? { ...s, ...card, retries: s.retries ?? [], subagentSteps: s.subagentSteps }
                : s
            );
      return { ...nextBase, steps };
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
      const steps = state.steps.map((s) =>
        s.stepId === p.stepId ? { ...s, retries: [...(s.retries ?? []), retryEntry] } : s
      );
      return { ...nextBase, steps };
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
                  resultSummary: p.resultSummary ?? s.resultSummary ?? null,
                  masked: p.masked ?? s.masked ?? false,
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
              status: p.status,
              latencyMs: p.latencyMs,
              ok: p.ok ?? (p.status === "ok" || p.status === "cached"),
              resultSummary: p.resultSummary ?? null,
              masked: p.masked ?? false,
              summary: p.summary ?? null,
              errorCode: p.errorCode ?? null,
              expanded: false,
              retries: [],
              subagentSteps: []
            }
          ];
      return { ...nextBase, steps };
    }

    case "subagent_step": {
      const p = frame.payload as SubagentStepPayload;
      const subItem: SubagentStepView = {
        stepId: p.stepId,
        subagentId: p.subagentId,
        subagentTitle: p.subagentTitle,
        title: p.title,
        status: p.status,
        summary: p.summary ?? null
      };
      const parentExists = state.steps.some((s) => s.stepId === p.parentStepId);
      const steps = parentExists
        ? state.steps.map((s) => {
            if (s.stepId !== p.parentStepId) return s;
            const subIdx = s.subagentSteps.findIndex((sub) => sub.stepId === p.stepId);
            const nextSubs =
              subIdx === -1
                ? [...s.subagentSteps, subItem]
                : s.subagentSteps.map((sub, i) => (i === subIdx ? subItem : sub));
            return {
              ...s,
              // 有子代理执行时自动展开父步骤卡片方便观测进度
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
              subagentSteps: [subItem]
            }
          ];
      return { ...nextBase, steps };
    }

    case "chart": {
      const p = frame.payload as ChartArtifactPayload;
      return {
        ...nextBase,
        chartsById: {
          ...state.chartsById,
          [p.chartId]: {
            chartId: p.chartId,
            chartType: p.chartType,
            title: p.title,
            option: p.option,
            diagramCode: p.diagramCode ?? null
          }
        }
      };
    }

    case "evidence_table": {
      const p = frame.payload as EvidenceTablePayload;
      const resolvedScopeCode = p.scopeCode ?? p.spaceCode ?? null;
      const resolvedScopeName = p.scopeName ?? p.spaceName ?? null;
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
        spaceCode: resolvedScopeCode,
        spaceName: resolvedScopeName,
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
        citations: p.citations ?? state.citations,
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
      const knownIds = Object.keys(state.chartsById);
      const cleaned = stripDanglingChartPlaceholders(state.content, knownIds);
      let nextStatus: TurnPhaseStatus = "completed";
      if (p.finishReason === "cancelled") {
        nextStatus = "cancelled";
      } else if (p.finishReason === "hitl_paused" || p.finishReason === "disambiguation_required") {
        nextStatus = "awaiting_hitl";
      } else if (p.finishReason === "refused") {
        nextStatus = "refused";
      }
      return {
        ...nextBase,
        status: nextStatus,
        finishReason: p.finishReason,
        finishReasonDetail: p.reasonDetail ?? state.finishReasonDetail,
        cleanContent: cleaned,
        chartPlaceholders: extractChartPlaceholders(cleaned),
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
        error: {
          errorCode: p.errorCode,
          message: p.message,
          retryable: p.retryable
        }
      };
    }
  }
}

export interface DeliverableDedupeResult {
  charts: ChartArtifactView[];
  evidenceTables: EvidenceTableView[];
}

/**
 * 对多轮对话历史或报告产物集合中的图表与证据表执行按标识保序去重（后者覆盖同名旧版本）。
 */
export function dedupeTurnDeliverables(
  turns: ReadonlyArray<
    Pick<Partial<TurnViewState>, "chartsById" | "evidenceTables"> & {
      charts?: ReadonlyArray<ChartArtifactView>;
    }
  >
): DeliverableDedupeResult {
  const chartsMap = new Map<string, ChartArtifactView>();
  const tablesMap = new Map<string, EvidenceTableView>();
  for (const turn of turns) {
    if (turn.chartsById) {
      for (const chart of Object.values(turn.chartsById)) {
        chartsMap.set(chart.chartId, chart);
      }
    }
    if (turn.charts) {
      for (const chart of turn.charts) {
        chartsMap.set(chart.chartId, chart);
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
    evidenceTables: Array.from(tablesMap.values())
  };
}
