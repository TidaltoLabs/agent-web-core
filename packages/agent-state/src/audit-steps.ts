import type { SnapshotStepRecord, SnapshotSubagentStepRecord } from "@tidaltolabs/agent-protocol";

/**
 * 扁平审计流记录输入形状（严格对齐后端 `ToolAuditRecord` 与协议 `camelCase` 快照字段）。
 */
export interface AuditStepInput {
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
  pack?: string | null;
  argsSummary?: Record<string, unknown> | null;
  resultSummary?: Record<string, unknown> | null;
  masked?: boolean;
  hidden?: boolean;
  isMeta?: boolean;
  ok?: boolean | null;
  status: SnapshotStepRecord["status"];
  latencyMs?: number | null;
  summary?: string | null;
  errorCode?: string | null;
  retries?: SnapshotStepRecord["retries"];
  subagentSteps?: SnapshotSubagentStepRecord[];
}

export interface GroupSubagentAuditStepsOptions {
  /** 当孤立子代理组未匹配到任何根步骤时的兜底策略：默认 `"synthesize"` 合成父级步骤。 */
  missingParentStrategy?: "synthesize" | "first_substep" | "flatten";
}

function toSubagentStepRecord(item: AuditStepInput): SnapshotSubagentStepRecord {
  return {
    stepId: item.stepId,
    subagentId: String(item.subagentId ?? ""),
    subagentTitle: item.subagentTitle || item.title || "子代理调用",
    title: item.title,
    status: item.status,
    stepIndex: item.stepIndex ?? null,
    phase: item.phase ?? null,
    category: item.category ?? item.pack ?? null,
    summary: item.summary ?? null,
    toolName: item.toolName || null,
    latencyMs: item.latencyMs ?? null,
    ok: item.ok ?? null,
    errorCode: item.errorCode ?? null,
    argsSummary: item.argsSummary ? { ...item.argsSummary } : null,
    resultSummary: item.resultSummary ? { ...item.resultSummary } : null
  };
}

function toSnapshotStepRecord(
  item: AuditStepInput,
  subSteps: SnapshotSubagentStepRecord[] = []
): SnapshotStepRecord {
  const mergedSubs =
    subSteps.length > 0 ? subSteps : (item.subagentSteps ?? []).map((s) => ({ ...s }));
  return {
    stepId: item.stepId,
    toolName: item.toolName,
    title: item.title,
    stage: item.stage ?? null,
    stepIndex: item.stepIndex ?? null,
    phase: item.phase ?? null,
    category: item.category ?? item.pack ?? null,
    toolCallId: item.toolCallId ?? null,
    parentStepId: item.parentStepId ?? null,
    subagentId: item.subagentId ?? null,
    subagentTitle: item.subagentTitle ?? null,
    status: item.status,
    latencyMs: item.latencyMs ?? 0,
    ok: item.ok ?? null,
    summary: item.summary ?? null,
    errorCode: item.errorCode ?? null,
    argsSummary: item.argsSummary ? { ...item.argsSummary } : null,
    resultSummary: item.resultSummary ? { ...item.resultSummary } : null,
    masked: item.masked ?? false,
    hidden: Boolean(item.hidden),
    isMeta: Boolean(item.isMeta),
    ...(item.retries ? { retries: item.retries.map((r) => ({ ...r })) } : {}),
    subagentSteps: mergedSubs
  };
}

function computeAggregateStatus(subSteps: ReadonlyArray<SnapshotSubagentStepRecord>): SnapshotStepRecord["status"] {
  if (subSteps.some((s) => s.status === "running")) return "running";
  if (subSteps.some((s) => s.status === "error")) return "error";
  if (subSteps.some((s) => s.status === "blocked")) return "blocked";
  if (subSteps.some((s) => s.status === "warn")) return "warn";
  return "ok";
}

/**
 * 将扁平工具审计步骤按 `parentStepId` 与未占用最近邻算法归组为与 `hydrateTurnState()` 同构的 `SnapshotStepRecord[]`。
 * 维护 `claimedRoots` 并按 `maxIdx` 升序绑定，避免并发多个无显式 `parentStepId` 的子代理组错误折叠到同一父步骤。
 */
export function groupSubagentAuditSteps(
  records: ReadonlyArray<AuditStepInput>,
  options?: GroupSubagentAuditStepsOptions
): SnapshotStepRecord[] {
  if (records.length === 0) {
    return [];
  }
  const strategy = options?.missingParentStrategy ?? "synthesize";

  interface IndexedItem {
    idx: number;
    item: AuditStepInput;
  }

  const rootItems: IndexedItem[] = [];
  const rootByStepId = new Map<string, number>();
  const attachedByRootIdx = new Map<number, SnapshotSubagentStepRecord[]>();
  const unboundBySubagentId = new Map<string, IndexedItem[]>();
  const claimedRoots = new Set<number>();

  records.forEach((item, idx) => {
    if (!item.subagentId) {
      const rPos = rootItems.length;
      rootItems.push({ idx, item });
      if (item.stepId) {
        rootByStepId.set(item.stepId, rPos);
      }
      const existingSubs = (item.subagentSteps ?? []).map((s) => ({ ...s }));
      attachedByRootIdx.set(rPos, existingSubs);
      if (existingSubs.length > 0) {
        claimedRoots.add(rPos);
      }
    }
  });

  records.forEach((item, idx) => {
    if (!item.subagentId) return;
    if (item.parentStepId && rootByStepId.has(item.parentStepId)) {
      const rPos = rootByStepId.get(item.parentStepId)!;
      attachedByRootIdx.get(rPos)!.push(toSubagentStepRecord(item));
      claimedRoots.add(rPos);
      return;
    }
    const list = unboundBySubagentId.get(item.subagentId) ?? [];
    list.push({ idx, item });
    unboundBySubagentId.set(item.subagentId, list);
  });

  interface UnboundGroup {
    subagentId: string;
    minIdx: number;
    maxIdx: number;
    entries: IndexedItem[];
  }

  const unboundGroups: UnboundGroup[] = [];
  for (const [subagentId, entries] of unboundBySubagentId.entries()) {
    unboundGroups.push({
      subagentId,
      minIdx: entries[0]!.idx,
      maxIdx: entries[entries.length - 1]!.idx,
      entries
    });
  }
  unboundGroups.sort((a, b) => a.maxIdx - b.maxIdx);

  const orphanOutputs: Array<{ entries: Array<{ orderIdx: number; step: SnapshotStepRecord }> }> = [];

  for (const group of unboundGroups) {
    let bestRootPos = -1;
    let bestDist = Number.POSITIVE_INFINITY;

    // 1. 优先匹配落在子步骤之后（先执行子代理再收口父步骤）且尚未认领的最近根步骤
    for (let rPos = 0; rPos < rootItems.length; rPos += 1) {
      if (claimedRoots.has(rPos)) continue;
      const rIdx = rootItems[rPos]!.idx;
      if (rIdx > group.maxIdx) {
        const dist = rIdx - group.maxIdx;
        if (dist < bestDist) {
          bestDist = dist;
          bestRootPos = rPos;
        }
      }
    }

    // 2. 兜底匹配落在子步骤之前且尚未认领的最近根步骤
    if (bestRootPos === -1) {
      for (let rPos = 0; rPos < rootItems.length; rPos += 1) {
        if (claimedRoots.has(rPos)) continue;
        const rIdx = rootItems[rPos]!.idx;
        if (rIdx < group.minIdx) {
          const dist = group.minIdx - rIdx;
          if (dist < bestDist) {
            bestDist = dist;
            bestRootPos = rPos;
          }
        }
      }
    }

    if (bestRootPos !== -1) {
      claimedRoots.add(bestRootPos);
      const targetList = attachedByRootIdx.get(bestRootPos)!;
      for (const entry of group.entries) {
        targetList.push(toSubagentStepRecord(entry.item));
      }
      continue;
    }

    const mappedSubs = group.entries.map((e) => toSubagentStepRecord(e.item));
    if (strategy === "flatten") {
      orphanOutputs.push({
        entries: group.entries.map((e) => ({ orderIdx: e.idx, step: toSnapshotStepRecord(e.item) }))
      });
    } else if (strategy === "first_substep") {
      const first = group.entries[0]!.item;
      orphanOutputs.push({
        entries: [{ orderIdx: group.minIdx, step: toSnapshotStepRecord(first, mappedSubs.slice(1)) }]
      });
    } else {
      const first = group.entries[0]!.item;
      const totalLatency = group.entries.reduce((acc, e) => acc + (e.item.latencyMs ?? 0), 0);
      const aggStatus = computeAggregateStatus(mappedSubs);
      orphanOutputs.push({
        entries: [
          {
            orderIdx: group.minIdx,
            step: {
              stepId: `subagent_${group.subagentId}`,
              toolName: "delegate_subtask",
              title: first.subagentTitle || first.title || "子代理执行",
              subagentId: group.subagentId,
              subagentTitle: first.subagentTitle ?? null,
              status: aggStatus,
              ok: aggStatus === "ok" || aggStatus === "cached" ? true : aggStatus === "running" ? null : false,
              latencyMs: totalLatency,
              subagentSteps: mappedSubs
            }
          }
        ]
      });
    }
  }

  const timeline: Array<{ orderIdx: number; step: SnapshotStepRecord }> = [];
  rootItems.forEach(({ idx, item }, rPos) => {
    timeline.push({
      orderIdx: idx,
      step: toSnapshotStepRecord(item, attachedByRootIdx.get(rPos)!)
    });
  });
  for (const orphan of orphanOutputs) {
    for (const item of orphan.entries) {
      timeline.push(item);
    }
  }
  timeline.sort((a, b) => a.orderIdx - b.orderIdx);
  return timeline.map((entry) => entry.step);
}
