import {
  isTurnPhase,
  mergeTaskRecord,
  normalizeTaskStatus,
  type ArtifactRef,
  type AsyncTaskRecord,
  type CustomArtifactRecord,
  type HitlFieldType,
  type HitlFormField,
  type HitlKind,
  type HitlOption,
  type HitlRequestPayload,
  type SnapshotStepRecord,
  type SnapshotStepRetryRecord,
  type SnapshotSubagentStepRecord,
  type TurnSnapshot
} from "@tidaltolabs/agent-protocol";
import { deepClone, isPlainRecord } from "./turn-clone.js";
import {
  deriveTurnSnapshotStatus,
  hydrateTurnState,
  isTurnPhaseStatus,
  mergeLegacyMetadata,
  normalizeChartArtifactView,
  normalizeEvidenceTableView,
  normalizeTransitions,
  readDualField,
  type LegacyMetadataKeyOptions
} from "./turn-snapshot.js";
import type { PersistedNormalizeOptions, TurnViewState } from "./turn-types.js";

export type { PersistedNormalizeOptions } from "./turn-types.js";

const CUSTOM_ARTIFACT_CAMEL_KEYS: ReadonlySet<string> = new Set([
  "artifactId",
  "artifactType",
  "title",
  "data",
  "schemaVersion",
  "metadata",
  "mode",
  "seq"
]);

const CUSTOM_ARTIFACT_ALL_KEYS: ReadonlySet<string> = new Set([
  ...CUSTOM_ARTIFACT_CAMEL_KEYS,
  "artifact_id",
  "artifact_type",
  "schema_version"
]);

const USAGE_SNAKE_TO_CAMEL: readonly (readonly [string, string])[] = [
  ["prompt_tokens", "promptTokens"],
  ["completion_tokens", "completionTokens"],
  ["total_tokens", "totalTokens"],
  ["cached_tokens", "cachedTokens"],
  ["reasoning_tokens", "reasoningTokens"],
  ["cache_hit_pct", "cacheHitPct"]
];

const VALID_STEP_STATUSES = new Set(["running", "ok", "error", "cached", "blocked", "warn"]);
const VALID_HITL_KINDS = new Set<HitlKind>(["clarification", "disambiguation", "approval", "form"]);
const VALID_HITL_FIELD_TYPES = new Set<HitlFieldType>([
  "text",
  "textarea",
  "number",
  "select",
  "multiselect",
  "boolean",
  "date"
]);

function toNullableString(val: unknown): string | null {
  return typeof val === "string" ? val : null;
}

function toFiniteNumber(val: unknown, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function toNullableFiniteNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function toNonNegativeInt(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && Number.isInteger(val) && val >= 0
    ? val
    : null;
}

function toStepStatus(val: unknown): SnapshotStepRecord["status"] {
  return typeof val === "string" && VALID_STEP_STATUSES.has(val)
    ? (val as SnapshotStepRecord["status"])
    : "ok";
}

function normalizeRetryRecord(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): SnapshotStepRetryRecord {
  const maxAttempts = readDualField(raw, "maxAttempts", "max_attempts", acceptSnakeCase);
  const reasonCode = readDualField(raw, "reasonCode", "reason_code", acceptSnakeCase);
  const reasonText = readDualField(raw, "reasonText", "reason_text", acceptSnakeCase);
  const fixHint = readDualField(raw, "fixHint", "fix_hint", acceptSnakeCase);
  return {
    attempt: toFiniteNumber(raw.attempt, 1),
    maxAttempts: toFiniteNumber(maxAttempts.value, 1),
    reasonCode: String(reasonCode.value ?? ""),
    reasonText: typeof reasonText.value === "string" ? reasonText.value : "",
    fixHint: typeof fixHint.value === "string" ? fixHint.value : ""
  };
}

function normalizeSubagentStepRecord(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): SnapshotSubagentStepRecord {
  const stepId = readDualField(raw, "stepId", "step_id", acceptSnakeCase);
  const subagentId = readDualField(raw, "subagentId", "subagent_id", acceptSnakeCase);
  const subagentTitle = readDualField(raw, "subagentTitle", "subagent_title", acceptSnakeCase);
  const stepIndex = readDualField(raw, "stepIndex", "step_index", acceptSnakeCase);
  const toolName = readDualField(raw, "toolName", "tool_name", acceptSnakeCase);
  const latencyMs = readDualField(raw, "latencyMs", "latency_ms", acceptSnakeCase);
  const errorCode = readDualField(raw, "errorCode", "error_code", acceptSnakeCase);
  const argsSummary = readDualField(raw, "argsSummary", "args_summary", acceptSnakeCase);
  const resultSummary = readDualField(raw, "resultSummary", "result_summary", acceptSnakeCase);
  return {
    stepId: String(stepId.value ?? ""),
    subagentId: String(subagentId.value ?? ""),
    subagentTitle: String(subagentTitle.value ?? ""),
    title: String(raw.title ?? ""),
    status: toStepStatus(raw.status),
    stepIndex: toNullableFiniteNumber(stepIndex.value),
    phase: toNullableString(raw.phase),
    category: toNullableString(raw.category),
    summary: toNullableString(raw.summary),
    toolName: toNullableString(toolName.value),
    latencyMs: toNullableFiniteNumber(latencyMs.value),
    ok: typeof raw.ok === "boolean" ? raw.ok : null,
    errorCode: toNullableString(errorCode.value),
    argsSummary: isPlainRecord(argsSummary.value) ? deepClone(argsSummary.value) : null,
    resultSummary: isPlainRecord(resultSummary.value) ? deepClone(resultSummary.value) : null
  };
}

function normalizeStepRecord(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): SnapshotStepRecord {
  const stepId = readDualField(raw, "stepId", "step_id", acceptSnakeCase);
  const toolName = readDualField(raw, "toolName", "tool_name", acceptSnakeCase);
  const toolCallId = readDualField(raw, "toolCallId", "tool_call_id", acceptSnakeCase);
  const parentStepId = readDualField(raw, "parentStepId", "parent_step_id", acceptSnakeCase);
  const subagentId = readDualField(raw, "subagentId", "subagent_id", acceptSnakeCase);
  const subagentTitle = readDualField(raw, "subagentTitle", "subagent_title", acceptSnakeCase);
  const stepIndex = readDualField(raw, "stepIndex", "step_index", acceptSnakeCase);
  const argsSummary = readDualField(raw, "argsSummary", "args_summary", acceptSnakeCase);
  const resultSummary = readDualField(raw, "resultSummary", "result_summary", acceptSnakeCase);
  const isMeta = readDualField(raw, "isMeta", "is_meta", acceptSnakeCase);
  const latencyMs = readDualField(raw, "latencyMs", "latency_ms", acceptSnakeCase);
  const errorCode = readDualField(raw, "errorCode", "error_code", acceptSnakeCase);
  const subStepsRaw = readDualField(raw, "subagentSteps", "subagent_steps", acceptSnakeCase);
  const status = toStepStatus(raw.status);
  const hasLatency = typeof latencyMs.value === "number" && Number.isFinite(latencyMs.value);
  return {
    stepId: String(stepId.value ?? ""),
    toolName: String(toolName.value ?? ""),
    title: String(raw.title ?? ""),
    toolCallId: toNullableString(toolCallId.value),
    parentStepId: toNullableString(parentStepId.value),
    subagentId: toNullableString(subagentId.value),
    subagentTitle: toNullableString(subagentTitle.value),
    stage: toNullableString(raw.stage),
    stepIndex: toNullableFiniteNumber(stepIndex.value),
    phase: toNullableString(raw.phase),
    category: toNullableString(raw.category),
    argsSummary: isPlainRecord(argsSummary.value) ? deepClone(argsSummary.value) : null,
    resultSummary: isPlainRecord(resultSummary.value) ? deepClone(resultSummary.value) : null,
    masked: Boolean(raw.masked ?? false),
    hidden: Boolean(raw.hidden ?? false),
    isMeta: Boolean(isMeta.value ?? false),
    ok: typeof raw.ok === "boolean" ? raw.ok : null,
    status,
    ...(hasLatency ? { latencyMs: latencyMs.value as number } : {}),
    summary: toNullableString(raw.summary),
    errorCode: toNullableString(errorCode.value),
    retries: Array.isArray(raw.retries)
      ? raw.retries.filter(isPlainRecord).map((r) => normalizeRetryRecord(r, acceptSnakeCase))
      : [],
    subagentSteps: Array.isArray(subStepsRaw.value)
      ? subStepsRaw.value
          .filter(isPlainRecord)
          .map((sub) => normalizeSubagentStepRecord(sub, acceptSnakeCase))
      : []
  };
}

function normalizeCustomArtifactRecord(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean,
  legacyMetadataFields: "auto" | readonly string[] | false,
  keyOptions?: LegacyMetadataKeyOptions
): CustomArtifactRecord {
  const artifactId = readDualField(raw, "artifactId", "artifact_id", acceptSnakeCase);
  const artifactType = readDualField(raw, "artifactType", "artifact_type", acceptSnakeCase);
  const schemaVersion = readDualField(raw, "schemaVersion", "schema_version", acceptSnakeCase);
  const metadata = mergeLegacyMetadata(
    raw,
    raw.metadata,
    acceptSnakeCase ? CUSTOM_ARTIFACT_ALL_KEYS : CUSTOM_ARTIFACT_CAMEL_KEYS,
    legacyMetadataFields,
    keyOptions
  );
  return {
    artifactId: String(artifactId.value ?? ""),
    artifactType: String(artifactType.value ?? ""),
    title: String(raw.title ?? ""),
    data: isPlainRecord(raw.data) ? deepClone(raw.data) : {},
    schemaVersion: toNullableString(schemaVersion.value),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function normalizeHitlOption(raw: Readonly<Record<string, unknown>>): HitlOption {
  return {
    id: String(raw.id ?? ""),
    label: String(raw.label ?? ""),
    ...(raw.description !== undefined ? { description: toNullableString(raw.description) } : {}),
    ...(isPlainRecord(raw.metadata) ? { metadata: deepClone(raw.metadata) } : {})
  };
}

function normalizeHitlFormField(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): HitlFormField {
  const fieldTypeRaw = readDualField(raw, "fieldType", "field_type", acceptSnakeCase);
  const defaultValue = readDualField(raw, "defaultValue", "default_value", acceptSnakeCase);
  const allowCustom = readDualField(raw, "allowCustom", "allow_custom", acceptSnakeCase);
  const fieldType =
    typeof fieldTypeRaw.value === "string" && VALID_HITL_FIELD_TYPES.has(fieldTypeRaw.value as HitlFieldType)
      ? (fieldTypeRaw.value as HitlFieldType)
      : "text";
  return {
    name: String(raw.name ?? ""),
    label: String(raw.label ?? ""),
    fieldType,
    ...(raw.required !== undefined ? { required: Boolean(raw.required) } : {}),
    ...(raw.placeholder !== undefined ? { placeholder: toNullableString(raw.placeholder) } : {}),
    ...(defaultValue.found ? { defaultValue: deepClone(defaultValue.value) } : {}),
    ...(Array.isArray(raw.options)
      ? { options: raw.options.filter(isPlainRecord).map(normalizeHitlOption) }
      : {}),
    ...(allowCustom.found ? { allowCustom: Boolean(allowCustom.value) } : {}),
    ...(raw.description !== undefined ? { description: toNullableString(raw.description) } : {}),
    ...(isPlainRecord(raw.metadata) ? { metadata: deepClone(raw.metadata) } : {})
  };
}

function normalizeHitlRequest(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): HitlRequestPayload {
  const requestId = readDualField(raw, "requestId", "request_id", acceptSnakeCase);
  const entityType = readDualField(raw, "entityType", "entity_type", acceptSnakeCase);
  const multiSelect = readDualField(raw, "multiSelect", "multi_select", acceptSnakeCase);
  const fields = readDualField(raw, "fields", "fields", acceptSnakeCase);
  const initialValues = readDualField(raw, "initialValues", "initial_values", acceptSnakeCase);
  const submitLabel = readDualField(raw, "submitLabel", "submit_label", acceptSnakeCase);
  const allowCustomInput = readDualField(raw, "allowCustomInput", "allow_custom_input", acceptSnakeCase);
  const customInputLabel = readDualField(raw, "customInputLabel", "custom_input_label", acceptSnakeCase);
  const customInputPlaceholder = readDualField(
    raw,
    "customInputPlaceholder",
    "custom_input_placeholder",
    acceptSnakeCase
  );
  const kindRaw = raw.kind;
  const kind: HitlKind =
    typeof kindRaw === "string" && VALID_HITL_KINDS.has(kindRaw as HitlKind)
      ? (kindRaw as HitlKind)
      : "clarification";
  return {
    requestId: String(requestId.value ?? ""),
    kind,
    prompt: String(raw.prompt ?? ""),
    entityType: entityType.found ? toNullableString(entityType.value) : null,
    options: Array.isArray(raw.options) ? raw.options.filter(isPlainRecord).map(normalizeHitlOption) : [],
    ...(multiSelect.found ? { multiSelect: Boolean(multiSelect.value) } : {}),
    ...(Array.isArray(fields.value)
      ? {
          fields: fields.value
            .filter(isPlainRecord)
            .map((f) => normalizeHitlFormField(f, acceptSnakeCase))
        }
      : {}),
    ...(isPlainRecord(initialValues.value) ? { initialValues: deepClone(initialValues.value) } : {}),
    ...(submitLabel.found ? { submitLabel: toNullableString(submitLabel.value) } : {}),
    allowCustomInput: allowCustomInput.found ? Boolean(allowCustomInput.value) : true,
    customInputLabel: customInputLabel.found ? toNullableString(customInputLabel.value) : null,
    customInputPlaceholder: customInputPlaceholder.found
      ? toNullableString(customInputPlaceholder.value)
      : null,
    ...(isPlainRecord(raw.metadata) ? { metadata: deepClone(raw.metadata) } : {})
  };
}

function normalizeArtifactRef(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): ArtifactRef {
  const artifactUid = readDualField(raw, "artifactUid", "artifact_uid", acceptSnakeCase);
  const mimeType = readDualField(raw, "mimeType", "mime_type", acceptSnakeCase);
  const sizeBytes = readDualField(raw, "sizeBytes", "size_bytes", acceptSnakeCase);
  const storageKey = readDualField(raw, "storageKey", "storage_key", acceptSnakeCase);
  const expiresAt = readDualField(raw, "expiresAt", "expires_at", acceptSnakeCase);
  const downloadUrl = readDualField(raw, "downloadUrl", "download_url", acceptSnakeCase);
  return {
    artifactUid: String(artifactUid.value ?? ""),
    filename: String(raw.filename ?? ""),
    mimeType: String(mimeType.value ?? ""),
    sizeBytes: toFiniteNumber(sizeBytes.value, 0),
    storageKey: String(storageKey.value ?? ""),
    ...(expiresAt.found ? { expiresAt: toNullableString(expiresAt.value) } : {}),
    ...(downloadUrl.found ? { downloadUrl: toNullableString(downloadUrl.value) } : {})
  };
}

function normalizeTaskRecord(
  raw: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): AsyncTaskRecord {
  const taskUid = readDualField(raw, "taskUid", "task_uid", acceptSnakeCase);
  const taskType = readDualField(raw, "taskType", "task_type", acceptSnakeCase);
  const progressPct = readDualField(raw, "progressPct", "progress_pct", acceptSnakeCase);
  const conversationUid = readDualField(raw, "conversationUid", "conversation_uid", acceptSnakeCase);
  const ownerId = readDualField(raw, "ownerId", "owner_id", acceptSnakeCase);
  const workerId = readDualField(raw, "workerId", "worker_id", acceptSnakeCase);
  const summaryPayload = readDualField(raw, "summaryPayload", "summary_payload", acceptSnakeCase);
  const errorMessage = readDualField(raw, "errorMessage", "error_message", acceptSnakeCase);
  const createdAt = readDualField(raw, "createdAt", "created_at", acceptSnakeCase);
  const updatedAt = readDualField(raw, "updatedAt", "updated_at", acceptSnakeCase);
  return mergeTaskRecord(undefined, {
    taskUid: String(taskUid.value ?? ""),
    taskType: String(taskType.value ?? ""),
    title: String(raw.title ?? ""),
    status: normalizeTaskStatus(raw.status),
    ...(raw.stage !== undefined ? { stage: toNullableString(raw.stage) } : {}),
    progressPct: toFiniteNumber(progressPct.value, 0),
    ...(conversationUid.found ? { conversationUid: toNullableString(conversationUid.value) } : {}),
    ...(ownerId.found ? { ownerId: toNullableString(ownerId.value) } : {}),
    ...(workerId.found ? { workerId: toNullableString(workerId.value) } : {}),
    ...(raw.artifact !== undefined
      ? {
          artifact: isPlainRecord(raw.artifact)
            ? normalizeArtifactRef(raw.artifact, acceptSnakeCase)
            : null
        }
      : {}),
    ...(isPlainRecord(summaryPayload.value)
      ? { summaryPayload: deepClone(summaryPayload.value) }
      : {}),
    ...(errorMessage.found ? { errorMessage: toNullableString(errorMessage.value) } : {}),
    ...(createdAt.found ? { createdAt: toNullableString(createdAt.value) } : {}),
    ...(updatedAt.found ? { updatedAt: toNullableString(updatedAt.value) } : {})
  });
}

function normalizeUsage(
  raw: unknown,
  acceptSnakeCase: boolean
): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const cloned = deepClone(raw);
  if (!acceptSnakeCase) {
    return cloned;
  }
  for (const [snakeKey, camelKey] of USAGE_SNAKE_TO_CAMEL) {
    if (Object.hasOwn(cloned, snakeKey)) {
      if (!Object.hasOwn(cloned, camelKey) || cloned[camelKey] === undefined) {
        Object.defineProperty(cloned, camelKey, {
          value: cloned[snakeKey],
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
      delete cloned[snakeKey];
    }
  }
  return cloned;
}

/**
 * 将历史持久化来源的原始快照（兼容 `camelCase` / `snake_case` 及旧版顶层扩展字段）
 * 归一化为标准 `TurnSnapshot`，确保与流式 SSE 协议结构完全对齐。
 *
 * @param raw - 原始快照对象（支持历史 `snake_case` 字典或标准 `TurnSnapshot`）
 * @param options - 归一化选项（默认 `acceptSnakeCase: true`、`legacyMetadataFields: "auto"`）
 * @returns 归一化后的标准 `TurnSnapshot`
 */
export function normalizePersistedTurnSnapshot(
  raw: Readonly<Record<string, unknown>> | TurnSnapshot,
  options?: PersistedNormalizeOptions
): TurnSnapshot {
  const src: Readonly<Record<string, unknown>> = isPlainRecord(raw) ? raw : {};
  const acceptSnakeCase = options?.acceptSnakeCase ?? true;
  const legacyMetadataFields = options?.legacyMetadataFields ?? "auto";
  const keyOptions: LegacyMetadataKeyOptions | undefined =
    options?.camelizeLegacyMetadataKeys !== undefined ||
    options?.legacyMetadataKeyAliases !== undefined
      ? {
          ...(options.camelizeLegacyMetadataKeys !== undefined
            ? { camelizeLegacyMetadataKeys: options.camelizeLegacyMetadataKeys }
            : {}),
          ...(options.legacyMetadataKeyAliases !== undefined
            ? { legacyMetadataKeyAliases: options.legacyMetadataKeyAliases }
            : {})
        }
      : undefined;
  const childOpts: PersistedNormalizeOptions = {
    acceptSnakeCase,
    legacyMetadataFields,
    ...(keyOptions ?? {})
  };

  const runId = readDualField(src, "runId", "run_id", acceptSnakeCase);
  const conversationUid = readDualField(src, "conversationUid", "conversation_uid", acceptSnakeCase);
  const finishReason = readDualField(src, "finishReason", "finish_reason", acceptSnakeCase);
  const reasonDetail = readDualField(src, "reasonDetail", "reason_detail", acceptSnakeCase);
  const thinkingText = readDualField(src, "thinkingText", "thinking_text", acceptSnakeCase);
  const thinkingElapsedMs = readDualField(src, "thinkingElapsedMs", "thinking_elapsed_ms", acceptSnakeCase);
  const cleanContent = readDualField(src, "cleanContent", "clean_content", acceptSnakeCase);
  const customArtifacts = readDualField(src, "customArtifacts", "custom_artifacts", acceptSnakeCase);
  const evidenceTables = readDualField(src, "evidenceTables", "evidence_tables", acceptSnakeCase);
  const evidenceMeta = readDualField(src, "evidenceMeta", "evidence_meta", acceptSnakeCase);
  const contextCompacted = readDualField(src, "contextCompacted", "context_compacted", acceptSnakeCase);
  const pendingHitl = readDualField(src, "pendingHitl", "pending_hitl", acceptSnakeCase);
  const totalMs = readDualField(src, "totalMs", "total_ms", acceptSnakeCase);
  const totalSteps = readDualField(src, "totalSteps", "total_steps", acceptSnakeCase);
  const lastSeqField = readDualField(src, "lastSeq", "last_seq", acceptSnakeCase);

  const rawContent = typeof src.content === "string" ? src.content : "";
  const resolvedCleanContent = typeof cleanContent.value === "string" ? cleanContent.value : rawContent;
  const resolvedPhase = isTurnPhase(src.phase) ? src.phase : null;
  const resolvedFinishReason = toNullableString(finishReason.value);

  const normalizedContextCompacted = isPlainRecord(contextCompacted.value)
    ? {
        beforeTokens: toFiniteNumber(
          readDualField(contextCompacted.value, "beforeTokens", "before_tokens", acceptSnakeCase).value,
          0
        ),
        afterTokens: toFiniteNumber(
          readDualField(contextCompacted.value, "afterTokens", "after_tokens", acceptSnakeCase).value,
          0
        ),
        keptMessages: toFiniteNumber(
          readDualField(contextCompacted.value, "keptMessages", "kept_messages", acceptSnakeCase).value,
          0
        )
      }
    : null;

  const normalizedPendingHitl = isPlainRecord(pendingHitl.value)
    ? normalizeHitlRequest(pendingHitl.value, acceptSnakeCase)
    : null;

  const normalizedError = isPlainRecord(src.error)
    ? {
        errorCode: String(
          readDualField(src.error, "errorCode", "error_code", acceptSnakeCase).value ?? "ERROR"
        ),
        message: String(src.error.message ?? ""),
        retryable: Boolean(src.error.retryable ?? false)
      }
    : null;

  const resolvedStatus = isTurnPhaseStatus(src.status)
    ? src.status
    : deriveTurnSnapshotStatus(
        {
          phase: resolvedPhase,
          error: normalizedError,
          pendingHitl: normalizedPendingHitl,
          finishReason: resolvedFinishReason
        },
        options?.fallbackStatus
      );

  const normalizedTelemetry = isPlainRecord(src.telemetry) ? deepClone(src.telemetry) : null;
  if (normalizedTelemetry && acceptSnakeCase && Object.hasOwn(normalizedTelemetry, "last_seq")) {
    if (normalizedTelemetry.lastSeq === undefined) {
      const telemetrySeq = toNonNegativeInt(normalizedTelemetry.last_seq);
      if (telemetrySeq !== null) {
        normalizedTelemetry.lastSeq = telemetrySeq;
      }
    }
    delete normalizedTelemetry.last_seq;
  }

  const resolvedLastSeq = toNonNegativeInt(lastSeqField.value);
  const snapshot: TurnSnapshot = {
    runId: String(runId.value ?? ""),
    conversationUid: String(conversationUid.value ?? ""),
    mode: typeof src.mode === "string" && src.mode.length > 0 ? src.mode : "default",
    status: resolvedStatus,
    phase: resolvedPhase,
    transitions: normalizeTransitions(src.transitions, acceptSnakeCase),
    finishReason: resolvedFinishReason,
    reasonDetail: toNullableString(reasonDetail.value),
    thinkingText: typeof thinkingText.value === "string" ? thinkingText.value : "",
    thinkingElapsedMs: toFiniteNumber(thinkingElapsedMs.value, 0),
    content: rawContent,
    cleanContent: resolvedCleanContent,
    steps: Array.isArray(src.steps)
      ? src.steps.filter(isPlainRecord).map((s) => normalizeStepRecord(s, acceptSnakeCase))
      : [],
    charts: Array.isArray(src.charts)
      ? src.charts
          .filter(isPlainRecord)
          .map((ch) => normalizeChartArtifactView(ch, childOpts) as unknown as Readonly<Record<string, unknown>>)
      : [],
    customArtifacts: Array.isArray(customArtifacts.value)
      ? customArtifacts.value
          .filter(isPlainRecord)
          .map((art) =>
            normalizeCustomArtifactRecord(art, acceptSnakeCase, legacyMetadataFields, keyOptions)
          )
      : [],
    evidenceTables: Array.isArray(evidenceTables.value)
      ? evidenceTables.value
          .filter(isPlainRecord)
          .map(
            (tbl) =>
              normalizeEvidenceTableView(tbl, childOpts) as unknown as Readonly<Record<string, unknown>>
          )
      : [],
    citations: Array.isArray(src.citations) ? src.citations.filter(isPlainRecord).map((c) => deepClone(c)) : [],
    evidenceMeta: isPlainRecord(evidenceMeta.value) ? deepClone(evidenceMeta.value) : {},
    contextCompacted: normalizedContextCompacted,
    pendingHitl: normalizedPendingHitl,
    tasks: Array.isArray(src.tasks)
      ? src.tasks.filter(isPlainRecord).map((t) => normalizeTaskRecord(t, acceptSnakeCase))
      : [],
    totalMs: toNullableFiniteNumber(totalMs.value),
    totalSteps: toNullableFiniteNumber(totalSteps.value),
    usage: normalizeUsage(src.usage, acceptSnakeCase),
    telemetry: normalizedTelemetry,
    error: normalizedError,
    ...(resolvedLastSeq !== null ? { lastSeq: resolvedLastSeq } : {})
  };
  return snapshot;
}

/**
 * 一步完成历史持久化快照的归一化与水合，直接产出与流式 SSE 归约态同构的 `TurnViewState`。
 *
 * @param raw - 原始历史快照（支持 `camelCase`/`snake_case` 与旧版顶层扩展字段）
 * @param options - 归一化与水合选项
 * @returns 与流式 `reduceTurnFrame` 同构的不可变 `TurnViewState`
 */
export function hydratePersistedTurn(
  raw: Readonly<Record<string, unknown>> | TurnSnapshot,
  options?: PersistedNormalizeOptions
): TurnViewState {
  const normalized = normalizePersistedTurnSnapshot(raw, options);
  return hydrateTurnState(
    normalized,
    options?.lastSeq !== undefined ? { lastSeq: options.lastSeq } : undefined
  );
}
