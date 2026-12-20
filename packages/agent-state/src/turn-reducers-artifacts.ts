import {
  mergeCitations,
  mergeTaskRecord,
  type AsyncTaskCreatedPayload,
  type AsyncTaskUpdatedPayload,
  type ChartArtifactPayload,
  type CustomArtifactPayload,
  type EvidenceMetaPayload,
  type EvidenceTablePayload,
  type HitlRequestEventPayload
} from "@tidaltolabs/agent-protocol";
import { deepClone, isPlainRecord } from "./turn-clone.js";
import { mergeCustomArtifactView } from "./turn-reducers-helpers.js";
import { normalizeChartArtifactView, normalizeEvidenceTableView } from "./turn-snapshot.js";
import type { CustomArtifactView, TurnViewState } from "./turn-types.js";

/**
 * 归约 `chart` 交付物帧。
 */
export function applyChart(nextBase: TurnViewState, p: ChartArtifactPayload): TurnViewState {
  return {
    ...nextBase,
    status: nextBase.status === "idle" ? "streaming" : nextBase.status,
    chartsById: {
      ...nextBase.chartsById,
      [p.chartId]: normalizeChartArtifactView(p)
    }
  };
}

/**
 * 归约 `custom_artifact` 帧（支持 replace / merge / append 语义）。
 */
export function applyCustomArtifact(
  nextBase: TurnViewState,
  p: CustomArtifactPayload
): TurnViewState {
  const nextArtifact = mergeCustomArtifactView(nextBase.customArtifactsById[p.artifactId], p);
  const nextMap: Record<string, CustomArtifactView> = {
    ...nextBase.customArtifactsById,
    [p.artifactId]: nextArtifact
  };
  return {
    ...nextBase,
    customArtifactsById: nextMap,
    customArtifacts: Object.values(nextMap)
  };
}

/**
 * 归约 `evidence_table` 帧（同名 tableId 覆盖更新）。
 */
export function applyEvidenceTable(
  nextBase: TurnViewState,
  p: EvidenceTablePayload
): TurnViewState {
  const view = normalizeEvidenceTableView(p);
  const existsIdx = nextBase.evidenceTables.findIndex((t) => t.tableId === p.tableId);
  const evidenceTables =
    existsIdx === -1
      ? [...nextBase.evidenceTables, view]
      : nextBase.evidenceTables.map((t, i) => (i === existsIdx ? view : t));
  return { ...nextBase, evidenceTables };
}

/**
 * 归约 `evidence_meta` 帧：直接复用协议层 `mergeCitations` 与 Python 端保持字节级去重追加一致。
 */
export function applyEvidenceMeta(
  nextBase: TurnViewState,
  p: EvidenceMetaPayload
): TurnViewState {
  return {
    ...nextBase,
    citations:
      p.citations && p.citations.length > 0
        ? deepClone(mergeCitations(nextBase.citations, p.citations))
        : nextBase.citations,
    evidenceMeta: isPlainRecord(p.metadata)
      ? { ...nextBase.evidenceMeta, ...deepClone(p.metadata) }
      : nextBase.evidenceMeta
  };
}

/**
 * 归约 `hitl_request` 帧（挂起人工确认并深拷贝表单与选项定义）。
 */
export function applyHitlRequest(
  nextBase: TurnViewState,
  p: HitlRequestEventPayload
): TurnViewState {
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

/**
 * 归约 `async_task_created` 帧（终态轮次后依然允许异步任务账本继续推进）。
 */
export function applyAsyncTaskCreated(
  nextBase: TurnViewState,
  p: AsyncTaskCreatedPayload
): TurnViewState {
  const payloadConv =
    typeof p.conversationUid === "string" && p.conversationUid.length > 0
      ? p.conversationUid
      : undefined;
  const rec = deepClone(
    mergeTaskRecord(nextBase.tasks[p.taskUid], {
      taskUid: p.taskUid,
      taskType: p.taskType,
      title: p.title,
      status: p.status,
      conversationUid: payloadConv ?? nextBase.conversationUid,
      summaryPayload: isPlainRecord(p.summaryPayload) ? deepClone(p.summaryPayload) : undefined
    })
  );
  return {
    ...nextBase,
    tasks: {
      ...nextBase.tasks,
      [p.taskUid]: rec
    }
  };
}

/**
 * 归约 `async_task_updated` 帧（复用协议层 `mergeTaskRecord` 终态单调保护）。
 */
export function applyAsyncTaskUpdated(
  nextBase: TurnViewState,
  p: AsyncTaskUpdatedPayload
): TurnViewState {
  const prev = nextBase.tasks[p.taskUid];
  const nextRec = deepClone(
    mergeTaskRecord(prev, {
      taskUid: p.taskUid,
      status: p.status,
      stage: p.stage,
      progressPct: p.progressPct ?? undefined,
      conversationUid: prev?.conversationUid ?? nextBase.conversationUid,
      artifact: p.artifact ? deepClone(p.artifact) : p.artifact,
      errorMessage: p.errorMessage
    })
  );
  return {
    ...nextBase,
    tasks: {
      ...nextBase.tasks,
      [p.taskUid]: nextRec
    }
  };
}
