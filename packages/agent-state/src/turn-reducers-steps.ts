import type {
  StepEndPayload,
  StepRetryPayload,
  StepStartPayload,
  SubagentStepPayload
} from "@tidaltolabs/agent-protocol";
import { deepClone, isPlainRecord } from "./turn-clone.js";
import type { StepCardView, StepRetryView, SubagentStepView, TurnViewState } from "./turn-types.js";

/**
 * 归约 `step_start` 帧：重复帧保留既有关系标识（非空时覆盖）、`expanded`、`retries` 与 `subagentSteps`。
 */
export function applyStepStart(nextBase: TurnViewState, p: StepStartPayload): TurnViewState {
  const existsIdx = nextBase.steps.findIndex((s) => s.stepId === p.stepId);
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
      ? [...nextBase.steps, card]
      : nextBase.steps.map((s, idx) =>
          idx === existsIdx
            ? {
                ...s,
                ...card,
                toolCallId: p.toolCallId != null ? p.toolCallId : (s.toolCallId ?? null),
                parentStepId: p.parentStepId != null ? p.parentStepId : (s.parentStepId ?? null),
                subagentId: p.subagentId != null ? p.subagentId : (s.subagentId ?? null),
                subagentTitle: p.subagentTitle != null ? p.subagentTitle : (s.subagentTitle ?? null),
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

/**
 * 归约 `step_retry` 帧：追加自愈重试记录；若前置 `step_start` 缺失则按占位卡创建。
 */
export function applyStepRetry(nextBase: TurnViewState, p: StepRetryPayload): TurnViewState {
  const retryEntry: StepRetryView = {
    attempt: p.attempt,
    maxAttempts: p.maxAttempts,
    reasonCode: p.reasonCode,
    reasonText: p.reasonText ?? "",
    fixHint: p.fixHint ?? ""
  };
  const exists = nextBase.steps.some((s) => s.stepId === p.stepId);
  const steps: readonly StepCardView[] = exists
    ? nextBase.steps.map((s) =>
        s.stepId === p.stepId ? { ...s, retries: [...(s.retries ?? []), retryEntry] } : s
      )
    : [
        ...nextBase.steps,
        {
          stepId: p.stepId,
          toolName: p.stepId,
          title: p.stepId,
          status: "running",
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

/**
 * 归约 `step_end` 帧：合并执行终态、耗时、结果摘要及关系标识。
 */
export function applyStepEnd(nextBase: TurnViewState, p: StepEndPayload): TurnViewState {
  const exists = nextBase.steps.some((s) => s.stepId === p.stepId);
  const steps: readonly StepCardView[] = exists
    ? nextBase.steps.map((s) =>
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
        ...nextBase.steps,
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

function mergeSubagentStepItem(
  p: SubagentStepPayload,
  prevSub?: SubagentStepView
): SubagentStepView {
  return {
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
}

/**
 * 归约 `subagent_step` 帧：按 `(subagentId, stepId)` 联合键增量合并，防并发子代理局部 stepId 冲突。
 */
export function applySubagentStep(nextBase: TurnViewState, p: SubagentStepPayload): TurnViewState {
  const parentExists = nextBase.steps.some((s) => s.stepId === p.parentStepId);
  const steps: readonly StepCardView[] = parentExists
    ? nextBase.steps.map((s) => {
        if (s.stepId !== p.parentStepId) return s;
        const subIdx = s.subagentSteps.findIndex(
          (sub) => sub.subagentId === p.subagentId && sub.stepId === p.stepId
        );
        const prevSub = subIdx === -1 ? undefined : s.subagentSteps[subIdx];
        const subItem = mergeSubagentStepItem(p, prevSub);
        const nextSubs =
          subIdx === -1
            ? [...s.subagentSteps, subItem]
            : s.subagentSteps.map((sub, i) => (i === subIdx ? subItem : sub));
        return { ...s, expanded: true, subagentSteps: nextSubs };
      })
    : [
        ...nextBase.steps,
        {
          stepId: p.parentStepId,
          toolName: "subagent",
          title: p.subagentTitle,
          status: "running",
          expanded: true,
          subagentSteps: [mergeSubagentStepItem(p)]
        }
      ];
  return {
    ...nextBase,
    status: nextBase.status === "idle" ? "streaming" : nextBase.status,
    steps
  };
}
