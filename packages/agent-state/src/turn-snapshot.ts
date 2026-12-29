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
import { pickCheckpointProvenance } from "./turn-reducers-helpers.js";
import type {
  ChartArtifactView,
  CustomArtifactView,
  DeliverableDedupeResult,
  EvidenceTableView,
  HydrateTurnStateOptions,
  PersistedNormalizeOptions,
  StepCardView,
  TurnPhaseStatus,
  TurnViewState
} from "./turn-types.js";

const VALID_TURN_PHASE_STATUSES: ReadonlySet<string> = new Set<TurnPhaseStatus>([
  "idle",
  "streaming",
  "awaiting_hitl",
  "completed",
  "cancelled",
  "refused",
  "error"
]);

const CHART_CAMEL_KEYS: ReadonlySet<string> = new Set([
  "chartId",
  "chartType",
  "title",
  "option",
  "diagramCode",
  "caption",
  "theme",
  "echartsTheme",
  "height",
  "aspectRatio",
  "yamlFence",
  "metadata",
  "seq"
]);

const CHART_ALL_KEYS: ReadonlySet<string> = new Set([
  ...CHART_CAMEL_KEYS,
  "chart_id",
  "chart_type",
  "diagram_code",
  "echarts_theme",
  "aspect_ratio",
  "yaml_fence"
]);

export const CUSTOM_ARTIFACT_CAMEL_KEYS: ReadonlySet<string> = new Set([
  "artifactId",
  "artifactType",
  "title",
  "data",
  "schemaVersion",
  "metadata",
  "mode",
  "seq"
]);

export const CUSTOM_ARTIFACT_ALL_KEYS: ReadonlySet<string> = new Set([
  ...CUSTOM_ARTIFACT_CAMEL_KEYS,
  "artifact_id",
  "artifact_type",
  "schema_version"
]);

const EVIDENCE_TABLE_CAMEL_KEYS: ReadonlySet<string> = new Set([
  "tableId",
  "title",
  "columns",
  "rows",
  "totalRows",
  "truncated",
  "maskedColumns",
  "metadata",
  "seq"
]);

const EVIDENCE_TABLE_ALL_KEYS: ReadonlySet<string> = new Set([
  ...EVIDENCE_TABLE_CAMEL_KEYS,
  "table_id",
  "total_rows",
  "masked_columns"
]);

/**
 * 内部辅助：判断输入值是否为合法 `TurnPhaseStatus` 枚举。
 */
export function isTurnPhaseStatus(value: unknown): value is TurnPhaseStatus {
  return typeof value === "string" && VALID_TURN_PHASE_STATUSES.has(value);
}

/**
 * 内部辅助：从对象中读取 `camelCase` 或可选 `snake_case` 键，显式 `camelCase`（值非 `undefined`）始终优先。
 */
export function readDualField(
  src: Readonly<Record<string, unknown>>,
  camelKey: string,
  snakeKey: string,
  acceptSnakeCase: boolean
): { found: boolean; value: unknown } {
  if (Object.hasOwn(src, camelKey) && src[camelKey] !== undefined) {
    return { found: true, value: src[camelKey] };
  }
  if (acceptSnakeCase && Object.hasOwn(src, snakeKey) && src[snakeKey] !== undefined) {
    return { found: true, value: src[snakeKey] };
  }
  return { found: false, value: undefined };
}

const DANGEROUS_METADATA_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype"
]);

/**
 * `mergeLegacyMetadata` 的可选键名转换配置。
 */
export interface LegacyMetadataKeyOptions {
  /** 是否将归并进 `metadata` 的旧版顶层 `snake_case` 键名转为 `camelCase`（默认 `false`）。 */
  camelizeLegacyMetadataKeys?: boolean;
  /** 可选显式重命名映射表，优先级高于通用驼峰化。 */
  legacyMetadataKeyAliases?: Readonly<Record<string, string>>;
}

/**
 * 将常规 `snake_case` 键名转换为 `camelCase`（例如 `export_ticket` -> `exportTicket`）。
 * 安全保留无下划线键、前导下划线与尾随下划线，避免误改内部约定键名。
 */
export function snakeToCamelKey(key: string): string {
  if (!key.includes("_")) {
    return key;
  }
  const leading = /^_+/.exec(key)?.[0] ?? "";
  const trailing = /_+$/.exec(key)?.[0] ?? "";
  if (leading.length + trailing.length >= key.length) {
    return key;
  }
  const middle = key.slice(leading.length, key.length - trailing.length);
  if (!middle.includes("_")) {
    return key;
  }
  const camelMiddle = middle.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return `${leading}${camelMiddle}${trailing}`;
}

/**
 * 内部辅助：将旧版顶层扩展字段安全归并进 `metadata`。
 * - 跳过源键或目标键命中原型污染危险键集（`__proto__` / `constructor` / `prototype`）的项；
 * - 确定性三档优先级：第 1 轮 原键（`targetKey === key`）> 第 2 轮 显式 `legacyMetadataKeyAliases` > 第 3 轮 通用 `camelizeLegacyMetadataKeys`；
 * - 绝不覆盖 `out` 中已存在的目标键（`Object.hasOwn(out, targetKey)`），且保留 4 参调用向后兼容。
 */
export function mergeLegacyMetadata(
  src: Readonly<Record<string, unknown>>,
  baseMeta: unknown,
  standardKeys: ReadonlySet<string>,
  legacyMode: "auto" | readonly string[] | false,
  keyOptions?: LegacyMetadataKeyOptions
): Record<string, unknown> | undefined {
  const hasBase = isPlainRecord(baseMeta);
  const out: Record<string, unknown> = hasBase ? deepClone(baseMeta) : {};
  let mergedAny = hasBase;

  if (legacyMode !== false) {
    const allowSet = legacyMode === "auto" ? null : new Set(legacyMode);
    const camelize = Boolean(keyOptions?.camelizeLegacyMetadataKeys);
    const aliases = keyOptions?.legacyMetadataKeyAliases;
    const entries: Array<{ targetKey: string; val: unknown; priority: 1 | 2 | 3 }> = [];

    for (const key of Object.keys(src)) {
      if (DANGEROUS_METADATA_KEYS.has(key) || standardKeys.has(key)) {
        continue;
      }
      if (allowSet !== null && !allowSet.has(key)) {
        continue;
      }
      const val = src[key];
      if (val === undefined) {
        continue;
      }
      let targetKey = key;
      let isAlias = false;
      if (aliases !== undefined && Object.hasOwn(aliases, key)) {
        const mapped = aliases[key];
        if (typeof mapped !== "string" || mapped.length === 0) {
          continue;
        }
        targetKey = mapped;
        isAlias = true;
      } else if (camelize) {
        targetKey = snakeToCamelKey(key);
      }
      if (DANGEROUS_METADATA_KEYS.has(targetKey)) {
        continue;
      }
      const priority: 1 | 2 | 3 = targetKey === key ? 1 : isAlias ? 2 : 3;
      entries.push({ targetKey, val, priority });
    }

    // 按三档优先级确定性写入：原键 > 显式别名 > 通用驼峰化，且绝不覆写已存在键
    const writeEntry = (entry: { targetKey: string; val: unknown }): void => {
      if (Object.hasOwn(out, entry.targetKey)) {
        return;
      }
      Object.defineProperty(out, entry.targetKey, {
        value: deepClone(entry.val),
        enumerable: true,
        writable: true,
        configurable: true
      });
      mergedAny = true;
    };

    for (const targetPriority of [1, 2, 3] as const) {
      for (const entry of entries) {
        if (entry.priority === targetPriority) {
          writeEntry(entry);
        }
      }
    }
  }

  return mergedAny ? out : undefined;
}

/**
 * 内部辅助：在快照缺失合法 `status` 时依据 `phase`/`error`/`pendingHitl`/`finishReason` 安全推导，
 * 无法判断时回退至 `fallbackStatus ?? "completed"`。
 */
export function deriveTurnSnapshotStatus(
  raw: {
    phase?: unknown;
    error?: unknown;
    pendingHitl?: unknown;
    finishReason?: unknown;
  },
  fallbackStatus?: TurnPhaseStatus
): TurnPhaseStatus {
  if (raw.phase && isTurnPhase(raw.phase)) {
    if (raw.phase === "failed") return "error";
    if (raw.phase === "cancelled") return "cancelled";
    if (raw.phase === "parked_hitl") return "awaiting_hitl";
    if (raw.phase === "done") {
      return raw.finishReason === "refused" ? "refused" : "completed";
    }
  }
  if (isPlainRecord(raw.error)) {
    return "error";
  }
  if (isPlainRecord(raw.pendingHitl)) {
    return "awaiting_hitl";
  }
  if (typeof raw.finishReason === "string") {
    if (raw.finishReason === "cancelled") return "cancelled";
    if (raw.finishReason === "circuit_breaker") return "error";
    if (raw.finishReason === "refused") return "refused";
    if (raw.finishReason === "hitl_paused" || raw.finishReason === "disambiguation_required") {
      return "awaiting_hitl";
    }
    if (raw.finishReason === "stop" || raw.finishReason === "max_steps") {
      return "completed";
    }
  }
  if (raw.phase && isTurnPhase(raw.phase)) {
    return "streaming";
  }
  return fallbackStatus ?? "completed";
}

function resolveNormalizeMode(options?: PersistedNormalizeOptions): {
  acceptSnakeCase: boolean;
  legacyMetadataFields: "auto" | readonly string[] | false;
  keyOptions?: LegacyMetadataKeyOptions;
} {
  // 无额外选项时 100% 保持 v1.1 严格行为；显式传入选项对象时遵循 PersistedNormalizeOptions 默认值
  if (options === undefined) {
    return { acceptSnakeCase: false, legacyMetadataFields: false };
  }
  const keyOptions =
    options.camelizeLegacyMetadataKeys !== undefined ||
    options.legacyMetadataKeyAliases !== undefined
      ? {
          ...(options.camelizeLegacyMetadataKeys !== undefined
            ? { camelizeLegacyMetadataKeys: options.camelizeLegacyMetadataKeys }
            : {}),
          ...(options.legacyMetadataKeyAliases !== undefined
            ? { legacyMetadataKeyAliases: options.legacyMetadataKeyAliases }
            : {})
        }
      : undefined;
  return {
    acceptSnakeCase: options.acceptSnakeCase ?? true,
    legacyMetadataFields: options.legacyMetadataFields ?? "auto",
    keyOptions
  };
}

/**
 * 归一化图表交付物视图，并对 `option` 与 `metadata` 执行深拷贝与非普通对象过滤。
 * 无额外 `options` 时 100% 保持 `v1.1` 行为；传入 `options` 时支持 `snake_case` 容错与旧顶层扩展字段归并。
 */
export function normalizeChartArtifactView(
  raw: Readonly<Record<string, unknown>> | ChartArtifactPayload,
  options?: PersistedNormalizeOptions
): ChartArtifactView {
  const src: Readonly<Record<string, unknown>> = raw;
  const { acceptSnakeCase, legacyMetadataFields, keyOptions } = resolveNormalizeMode(options);
  const chartId = readDualField(src, "chartId", "chart_id", acceptSnakeCase);
  const chartType = readDualField(src, "chartType", "chart_type", acceptSnakeCase);
  const diagramCode = readDualField(src, "diagramCode", "diagram_code", acceptSnakeCase);
  const echartsTheme = readDualField(src, "echartsTheme", "echarts_theme", acceptSnakeCase);
  const aspectRatio = readDualField(src, "aspectRatio", "aspect_ratio", acceptSnakeCase);
  const yamlFence = readDualField(src, "yamlFence", "yaml_fence", acceptSnakeCase);
  const metadata = mergeLegacyMetadata(
    src,
    src.metadata,
    acceptSnakeCase ? CHART_ALL_KEYS : CHART_CAMEL_KEYS,
    legacyMetadataFields,
    keyOptions
  );
  const view = {
    chartId: String(chartId.value ?? ""),
    chartType: String(chartType.value ?? "bar"),
    title: String(src.title ?? ""),
    option: isPlainRecord(src.option) ? deepClone(src.option) : {},
    diagramCode: typeof diagramCode.value === "string" ? diagramCode.value : null,
    ...(src.caption !== undefined ? { caption: typeof src.caption === "string" ? src.caption : null } : {}),
    ...(src.theme !== undefined ? { theme: typeof src.theme === "string" ? src.theme : null } : {}),
    ...(echartsTheme.found
      ? { echartsTheme: typeof echartsTheme.value === "string" ? echartsTheme.value : null }
      : {}),
    ...(src.height !== undefined
      ? { height: typeof src.height === "string" || typeof src.height === "number" ? src.height : null }
      : {}),
    ...(aspectRatio.found
      ? {
          aspectRatio:
            typeof aspectRatio.value === "number" || typeof aspectRatio.value === "string"
              ? aspectRatio.value
              : null
        }
      : {}),
    ...(yamlFence.found
      ? { yamlFence: typeof yamlFence.value === "string" ? yamlFence.value : null }
      : {}),
    ...(metadata !== undefined ? { metadata } : {})
  } satisfies ChartArtifactView;
  return view;
}

/**
 * 归一化证据表视图（对齐 M29a 与 `EvidenceTablePayload<TMeta>`：支持可选 `TMeta` 泛型）。
 * 无额外 `options` 时 100% 保持 `v1.1` 行为；传入 `options` 时支持 `snake_case` 容错与旧顶层扩展字段归并。
 */
export function normalizeEvidenceTableView<
  TMeta extends Record<string, unknown> = Record<string, unknown>
>(
  raw: Readonly<Record<string, unknown>> | EvidenceTablePayload<TMeta>,
  options?: PersistedNormalizeOptions
): EvidenceTableView<TMeta> {
  const src = raw as Readonly<Record<string, unknown>>;
  const { acceptSnakeCase, legacyMetadataFields, keyOptions } = resolveNormalizeMode(options);
  const tableId = readDualField(src, "tableId", "table_id", acceptSnakeCase);
  const totalRows = readDualField(src, "totalRows", "total_rows", acceptSnakeCase);
  const maskedColumns = readDualField(src, "maskedColumns", "masked_columns", acceptSnakeCase);
  const metadata = mergeLegacyMetadata(
    src,
    src.metadata,
    acceptSnakeCase ? EVIDENCE_TABLE_ALL_KEYS : EVIDENCE_TABLE_CAMEL_KEYS,
    legacyMetadataFields,
    keyOptions
  );
  const rows = Array.isArray(src.rows)
    ? src.rows.map((row) => (Array.isArray(row) || isPlainRecord(row) ? deepClone(row) : row))
    : [];
  return {
    tableId: String(tableId.value ?? ""),
    title: String(src.title ?? ""),
    columns: Array.isArray(src.columns) ? src.columns.map(String) : [],
    rows,
    totalRows: Number(totalRows.value ?? 0),
    truncated: Boolean(src.truncated ?? false),
    maskedColumns: Array.isArray(maskedColumns.value) ? maskedColumns.value.map(String) : [],
    ...(metadata !== undefined ? { metadata: metadata as Readonly<TMeta> } : {})
  };
}

/**
 * 归一化状态机跃迁轨迹列表；默认仅接收 `camelCase`，`acceptSnakeCase=true` 时兼容 `from_phase`/`to_phase`/`timestamp_ms`。
 */
export function normalizeTransitions(raw: unknown, acceptSnakeCase = false): TransitionRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: TransitionRecord[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const fromPhase = readDualField(item, "fromPhase", "from_phase", acceptSnakeCase).value;
    const toPhase = readDualField(item, "toPhase", "to_phase", acceptSnakeCase).value;
    if (!isTurnPhase(fromPhase) || !isTurnPhase(toPhase)) {
      continue;
    }
    const rawStep = item.step;
    const step = typeof rawStep === "number" && Number.isFinite(rawStep) ? rawStep : 0;
    const rawTs = readDualField(item, "timestampMs", "timestamp_ms", acceptSnakeCase).value;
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
  const optObj = typeof options === "object" && options !== null ? options : undefined;
  const itemOptions =
    optObj !== undefined &&
    (optObj.acceptSnakeCase !== undefined ||
      optObj.legacyMetadataFields !== undefined ||
      optObj.camelizeLegacyMetadataKeys !== undefined ||
      optObj.legacyMetadataKeyAliases !== undefined)
      ? optObj
      : undefined;
  const acceptSnakeTransitions = Boolean(optObj?.acceptSnakeCase);

  const chartsById: Record<string, ChartArtifactView> = {};
  for (const ch of snapshot.charts ?? []) {
    const normalizedChart = normalizeChartArtifactView(ch, itemOptions);
    if (!normalizedChart.chartId) continue;
    chartsById[normalizedChart.chartId] = normalizedChart;
  }

  const customArtifactsById: Record<string, CustomArtifactView> = {};
  const customArtifacts: CustomArtifactView[] = [];
  const {
    acceptSnakeCase: artAcceptSnake,
    legacyMetadataFields: artLegacyMode,
    keyOptions: artKeyOptions
  } = resolveNormalizeMode(itemOptions);
  const artStandardKeys = artAcceptSnake ? CUSTOM_ARTIFACT_ALL_KEYS : CUSTOM_ARTIFACT_CAMEL_KEYS;
  for (const art of snapshot.customArtifacts ?? []) {
    if (!isPlainRecord(art)) continue;
    const artifactId = readDualField(art, "artifactId", "artifact_id", artAcceptSnake);
    const effArtifactId = String(artifactId.value ?? "");
    if (!effArtifactId) continue;
    const artifactType = readDualField(art, "artifactType", "artifact_type", artAcceptSnake);
    const schemaVersion = readDualField(art, "schemaVersion", "schema_version", artAcceptSnake);
    const metadata = mergeLegacyMetadata(
      art,
      art.metadata,
      artStandardKeys,
      artLegacyMode,
      artKeyOptions
    );
    const item: CustomArtifactView = {
      artifactId: effArtifactId,
      artifactType: String(artifactType.value ?? ""),
      title: typeof art.title === "string" ? art.title : "",
      data: isPlainRecord(art.data) ? deepClone(art.data) : {},
      schemaVersion: typeof schemaVersion.value === "string" ? schemaVersion.value : null,
      ...(metadata !== undefined ? { metadata } : {})
    };
    customArtifactsById[effArtifactId] = item;
    customArtifacts.push(item);
  }

  const evidenceTables: EvidenceTableView[] = (snapshot.evidenceTables ?? []).map((tbl) =>
    normalizeEvidenceTableView(tbl, itemOptions)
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
  const resolvedStatus = isTurnPhaseStatus(snapshot.status)
    ? snapshot.status
    : deriveTurnSnapshotStatus(
        {
          phase: resolvedPhase,
          error: errObj,
          pendingHitl: snapshot.pendingHitl,
          finishReason: snapshot.finishReason
        },
        optObj?.fallbackStatus
      );

  const provenancePatch = pickCheckpointProvenance(
    [
      snapshot as unknown as Readonly<Record<string, unknown>>,
      isPlainRecord(snapshot.telemetry) ? snapshot.telemetry : undefined
    ],
    acceptSnakeTransitions
  );

  return {
    runId: snapshot.runId || null,
    ...provenancePatch,
    conversationUid: snapshot.conversationUid || null,
    mode: snapshot.mode || null,
    resumedFromSeq: null,
    lastSeq: resolveHydratedLastSeq(snapshot, options),
    status: resolvedStatus,
    phase: resolvedPhase,
    transitions: normalizeTransitions(snapshot.transitions, acceptSnakeTransitions),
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
  const provenancePatch = pickCheckpointProvenance([view]);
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
    error: view.error ? { ...view.error } : null,
    ...provenancePatch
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
