import {
  extractArtifactPlaceholders,
  extractChartPlaceholders,
  isTurnPhase,
  normalizeTaskStatus,
  type AsyncTaskRecord,
  type ChartArtifactPayload,
  type DonePayload,
  type DoneUsage,
  type EvidenceTablePayload,
  type SnapshotStepRecord,
  type TransitionRecord,
  type TurnSnapshot
} from "@tidaltolabs/agent-protocol";
import { deepClone, isPlainRecord } from "./turn-clone.js";
import type {
  ChartArtifactView,
  CustomArtifactView,
  DeliverableDedupeResult,
  EvidenceTableView,
  HydrateTurnStateOptions,
  StepCardView,
  TurnViewState
} from "./turn-types.js";

/**
 * 归一化图表交付物视图，并对 `option` 与 `metadata` 执行深拷贝与非普通对象过滤。
 */
export function normalizeChartArtifactView(
  raw: Readonly<Record<string, unknown>> | ChartArtifactPayload
): ChartArtifactView {
  const src: Readonly<Record<string, unknown>> = raw;
  const view = {
    chartId: String(src.chartId ?? ""),
    chartType: String(src.chartType ?? "bar"),
    title: String(src.title ?? ""),
    option: isPlainRecord(src.option) ? deepClone(src.option) : {},
    diagramCode: typeof src.diagramCode === "string" ? src.diagramCode : null,
    ...(src.caption !== undefined ? { caption: typeof src.caption === "string" ? src.caption : null } : {}),
    ...(src.theme !== undefined ? { theme: typeof src.theme === "string" ? src.theme : null } : {}),
    ...(src.echartsTheme !== undefined
      ? { echartsTheme: typeof src.echartsTheme === "string" ? src.echartsTheme : null }
      : {}),
    ...(src.height !== undefined
      ? { height: typeof src.height === "string" || typeof src.height === "number" ? src.height : null }
      : {}),
    ...(src.aspectRatio !== undefined
      ? {
          aspectRatio:
            typeof src.aspectRatio === "number" || typeof src.aspectRatio === "string"
              ? src.aspectRatio
              : null
        }
      : {}),
    ...(src.yamlFence !== undefined
      ? { yamlFence: typeof src.yamlFence === "string" ? src.yamlFence : null }
      : {}),
    ...(isPlainRecord(src.metadata) ? { metadata: deepClone(src.metadata) } : {})
  } satisfies ChartArtifactView;
  return view;
}

/**
 * 归一化证据表视图（对齐 M29a 与 `EvidenceTablePayload<TMeta>`：移除 `scopeCode`/`scopeName`/`exportTicket`，支持可选 `TMeta` 泛型）。
 */
export function normalizeEvidenceTableView<
  TMeta extends Record<string, unknown> = Record<string, unknown>
>(
  raw: Readonly<Record<string, unknown>> | EvidenceTablePayload<TMeta>
): EvidenceTableView<TMeta> {
  const src = raw as Readonly<Record<string, unknown>>;
  const rows = Array.isArray(src.rows)
    ? src.rows.map((row) => (Array.isArray(row) || isPlainRecord(row) ? deepClone(row) : row))
    : [];
  return {
    tableId: String(src.tableId ?? ""),
    title: String(src.title ?? ""),
    columns: Array.isArray(src.columns) ? src.columns.map(String) : [],
    rows,
    totalRows: Number(src.totalRows ?? 0),
    truncated: Boolean(src.truncated ?? false),
    maskedColumns: Array.isArray(src.maskedColumns) ? src.maskedColumns.map(String) : [],
    ...(isPlainRecord(src.metadata) ? { metadata: deepClone(src.metadata) as Readonly<TMeta> } : {})
  };
}

/**
 * 归一化状态机跃迁轨迹列表（仅接收 camelCase 字段与合法 `TurnPhase`）。
 */
export function normalizeTransitions(raw: unknown): TransitionRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: TransitionRecord[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const fromPhase = item.fromPhase;
    const toPhase = item.toPhase;
    if (!isTurnPhase(fromPhase) || !isTurnPhase(toPhase)) {
      continue;
    }
    const rawStep = item.step;
    const step = typeof rawStep === "number" && Number.isFinite(rawStep) ? rawStep : 0;
    const rawTs = item.timestampMs;
    const timestampMs = typeof rawTs === "number" && Number.isFinite(rawTs) ? rawTs : null;
    const meta =
      isPlainRecord(item.metadata) && Object.keys(item.metadata).length > 0
        ? deepClone(item.metadata)
        : undefined;
    out.push({
      fromPhase,
      toPhase,
      reason: typeof item.reason === "string" ? item.reason : "",
      step,
      timestampMs,
      ...(meta ? { metadata: meta } : {})
    });
  }
  return out;
}

function toNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

function resolveHydratedLastSeq(
  snapshot: TurnSnapshot,
  options?: HydrateTurnStateOptions | number
): number {
  const explicitRaw = typeof options === "number" ? options : options?.lastSeq;
  const explicit = toNonNegativeInt(explicitRaw);
  if (explicit !== null) {
    return explicit;
  }
  const snapRecord = snapshot as unknown as Readonly<Record<string, unknown>>;
  const snapSeq = toNonNegativeInt(snapRecord.lastSeq);
  if (snapSeq !== null) {
    return snapSeq;
  }
  if (isPlainRecord(snapshot.telemetry)) {
    const telemetrySeq = toNonNegativeInt(snapshot.telemetry.lastSeq);
    if (telemetrySeq !== null) {
      return telemetrySeq;
    }
  }
  return 0;
}

/**
 * 将持久化历史中的 `TurnSnapshot` 1:1 完整水合还原为前端可读可交互的 `TurnViewState`。
 * `lastSeq` 解析优先级：显式参数 > `snapshot.lastSeq` > `snapshot.telemetry?.lastSeq` > `0`。
 */
export function hydrateTurnState(
  snapshot: TurnSnapshot,
  options?: HydrateTurnStateOptions | number
): TurnViewState {
  const chartsById: Record<string, ChartArtifactView> = {};
  for (const ch of snapshot.charts ?? []) {
    const cid = String(ch.chartId ?? "");
    if (!cid) continue;
    chartsById[cid] = normalizeChartArtifactView(ch);
  }

  const customArtifactsById: Record<string, CustomArtifactView> = {};
  const customArtifacts: CustomArtifactView[] = [];
  for (const art of snapshot.customArtifacts ?? []) {
    const item: CustomArtifactView = {
      artifactId: art.artifactId,
      artifactType: art.artifactType,
      title: art.title ?? "",
      data: isPlainRecord(art.data) ? deepClone(art.data) : {},
      schemaVersion: art.schemaVersion ?? null,
      ...(isPlainRecord(art.metadata) ? { metadata: deepClone(art.metadata) } : {})
    };
    customArtifactsById[art.artifactId] = item;
    customArtifacts.push(item);
  }

  const evidenceTables: EvidenceTableView[] = (snapshot.evidenceTables ?? []).map((tbl) =>
    normalizeEvidenceTableView(tbl)
  );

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
      argsSummary: isPlainRecord(sub.argsSummary) ? deepClone(sub.argsSummary) : null,
      resultSummary: isPlainRecord(sub.resultSummary) ? deepClone(sub.resultSummary) : null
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
      argsSummary: isPlainRecord(s.argsSummary) ? deepClone(s.argsSummary) : null,
      resultSummary: isPlainRecord(s.resultSummary) ? deepClone(s.resultSummary) : null,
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
    const clonedTask = deepClone(t);
    tasks[t.taskUid] = {
      ...clonedTask,
      status: normalizeTaskStatus(t.status)
    };
  }

  const rawContent = snapshot.content ?? "";
  const cleanContent = snapshot.cleanContent ?? rawContent;
  const errObj = snapshot.error;
  const ctxCmp = snapshot.contextCompacted;
  const resolvedPhase =
    snapshot.phase && isTurnPhase(snapshot.phase) ? snapshot.phase : null;

  return {
    runId: snapshot.runId || null,
    conversationUid: snapshot.conversationUid || null,
    mode: snapshot.mode || null,
    resumedFromSeq: null,
    lastSeq: resolveHydratedLastSeq(snapshot, options),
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
    contextCompacted: isPlainRecord(ctxCmp)
      ? {
          beforeTokens: Number(ctxCmp.beforeTokens ?? 0),
          afterTokens: Number(ctxCmp.afterTokens ?? 0),
          keptMessages: Number(ctxCmp.keptMessages ?? 0)
        }
      : null,
    evidenceTables,
    citations: Array.isArray(snapshot.citations) ? deepClone(snapshot.citations) : [],
    evidenceMeta: isPlainRecord(snapshot.evidenceMeta) ? deepClone(snapshot.evidenceMeta) : {},
    pendingHitl: snapshot.pendingHitl ? deepClone(snapshot.pendingHitl) : null,
    tasks,
    totalMs: snapshot.totalMs ?? null,
    totalSteps: snapshot.totalSteps ?? null,
    usage: isPlainRecord(snapshot.usage) ? (deepClone(snapshot.usage) as DoneUsage) : {},
    telemetry: isPlainRecord(snapshot.telemetry) ? deepClone(snapshot.telemetry) : null,
    error: isPlainRecord(errObj)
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
    transitions: view.transitions.map(({ metadata, ...rest }) => ({
      ...rest,
      ...(isPlainRecord(metadata) && Object.keys(metadata).length > 0
        ? { metadata: deepClone(metadata) }
        : {})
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
        argsSummary: isPlainRecord(s.argsSummary) ? deepClone(s.argsSummary) : null,
        resultSummary: isPlainRecord(s.resultSummary) ? deepClone(s.resultSummary) : null,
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
          argsSummary: isPlainRecord(sub.argsSummary) ? deepClone(sub.argsSummary) : null,
          resultSummary: isPlainRecord(sub.resultSummary) ? deepClone(sub.resultSummary) : null
        }))
      };
      return stepRec;
    }),
    charts: Object.values(view.chartsById).map((c) => ({
      chartId: c.chartId,
      chartType: c.chartType,
      title: c.title,
      option: isPlainRecord(c.option) ? deepClone(c.option) : {},
      ...(c.diagramCode !== undefined ? { diagramCode: c.diagramCode } : {}),
      ...(c.caption !== undefined ? { caption: c.caption } : {}),
      ...(c.theme !== undefined ? { theme: c.theme } : {}),
      ...(c.echartsTheme !== undefined ? { echartsTheme: c.echartsTheme } : {}),
      ...(c.height !== undefined ? { height: c.height } : {}),
      ...(c.aspectRatio !== undefined ? { aspectRatio: c.aspectRatio } : {}),
      ...(c.yamlFence !== undefined ? { yamlFence: c.yamlFence } : {}),
      ...(isPlainRecord(c.metadata) ? { metadata: deepClone(c.metadata) } : {})
    })),
    customArtifacts: view.customArtifacts.map((a) => ({
      artifactId: a.artifactId,
      artifactType: a.artifactType,
      title: a.title,
      data: isPlainRecord(a.data) ? deepClone(a.data) : {},
      schemaVersion: a.schemaVersion ?? null,
      ...(isPlainRecord(a.metadata) ? { metadata: deepClone(a.metadata) } : {})
    })),
    evidenceTables: view.evidenceTables.map((t) => ({
      tableId: t.tableId,
      title: t.title,
      columns: deepClone(t.columns),
      rows: deepClone(t.rows),
      totalRows: t.totalRows,
      truncated: t.truncated,
      maskedColumns: deepClone(t.maskedColumns ?? []),
      ...(isPlainRecord(t.metadata) ? { metadata: deepClone(t.metadata) } : {})
    })),
    citations: deepClone(view.citations),
    evidenceMeta: deepClone(view.evidenceMeta),
    contextCompacted: view.contextCompacted ? { ...view.contextCompacted } : null,
    pendingHitl: view.pendingHitl ? deepClone(view.pendingHitl) : null,
    tasks: Object.values(view.tasks).map((t) => deepClone(t)),
    totalMs: view.totalMs ?? null,
    totalSteps: view.totalSteps ?? null,
    usage: deepClone(view.usage),
    telemetry: view.telemetry ? deepClone(view.telemetry) : null,
    error: view.error ? { ...view.error } : null
  };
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
