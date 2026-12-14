import type { HitlAction, HitlRequestPayload, HitlResolution } from "@tidaltolabs/agent-protocol";
import type { TurnViewState } from "./turn-reducer.js";

/**
 * HITL 表单安全清理的通用服务端/协议保护字段集合（业务专属字段应通过 `extraProtectedKeys` 追加）。
 *
 * 注：保留历史 `snake_case` 字段名仅为纯安全反注入剥离列表，防止客户端携带旧版或恶意伪造键重放，并非 `0.x` 线缆兼容读取。
 */
export const DEFAULT_PROTECTED_HITL_KEYS: readonly string[] = [
  "draftId",
  "draft_id",
  "toolName",
  "tool_name",
  "roundNum",
  "round_num",
  "maxRevisions",
  "max_revisions",
  "selfCorrectionCount",
  "self_correction_count",
  "revisionsExhausted",
  "revisions_exhausted",
  "protectedKeys",
  "protected_keys"
];

export interface HitlRevisionMeta {
  roundNum: number;
  maxRevisions: number;
  revisionsExhausted: boolean;
  draftId: string | null;
}

export interface HitlTurnResolutionCheckInput {
  status?: TurnViewState["status"] | string;
  pendingHitl?: HitlRequestPayload | null;
  tasks?: Record<string, unknown>;
  role?: string;
  cleanContent?: string;
  content?: string;
  metadata?: Record<string, unknown> | null;
}

export interface IsHitlTurnResolvedOptions {
  /** 可选业务回复正则（匹配命中时表示系统正请求用户重试/补正而非正常结束）。 */
  retryableReplyPattern?: RegExp;
  /** 可选回调：判断 `turnIndex` 之后是否已经产出新的有效交付物或后续内容。 */
  hasFollowupDeliverable?: (turns: ReadonlyArray<HitlTurnResolutionCheckInput>, turnIndex: number) => boolean;
}

export interface BuildSafeHitlResolutionParams {
  values?: Record<string, unknown>;
  selectedOptionIds?: string[];
  selectedOptionId?: string;
  approved?: boolean;
  action?: HitlAction;
  customInput?: string | null;
  extraProtectedKeys?: ReadonlyArray<string>;
}

function resolveProtectedKeySet(
  requestOrKeys?: HitlRequestPayload | ReadonlyArray<string>,
  extraProtectedKeys?: ReadonlyArray<string>
): Set<string> {
  const keys = new Set<string>(DEFAULT_PROTECTED_HITL_KEYS);
  if (Array.isArray(requestOrKeys)) {
    for (const k of requestOrKeys) {
      if (k) keys.add(String(k));
    }
  } else if (requestOrKeys && typeof requestOrKeys === "object") {
    const req = requestOrKeys as HitlRequestPayload;
    const rawList = req.metadata?.protectedKeys;
    if (Array.isArray(rawList)) {
      for (const k of rawList) {
        if (typeof k === "string" && k.trim()) {
          keys.add(k.trim());
        }
      }
    }
  }
  if (extraProtectedKeys) {
    for (const k of extraProtectedKeys) {
      if (k) keys.add(String(k));
    }
  }
  return keys;
}

function parseFiniteNumeric(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 从 HITL 请求 `metadata` 中严格读取 camelCase 轮次与修订上限元数据。
 */
export function getHitlRevisionMeta(request: HitlRequestPayload | null | undefined): HitlRevisionMeta {
  const meta = (request?.metadata ?? {}) as Record<string, unknown>;
  const rawRound = parseFiniteNumeric(meta.roundNum ?? meta.round);
  const roundNum = rawRound !== null && rawRound >= 1 ? Math.floor(rawRound) : 1;
  const rawMax = parseFiniteNumeric(meta.maxRevisions);
  const maxRevisions = rawMax !== null && rawMax >= 0 ? Math.floor(rawMax) : 2;
  const exhausted =
    typeof meta.revisionsExhausted === "boolean"
      ? meta.revisionsExhausted
      : maxRevisions > 0 && roundNum >= maxRevisions;
  const draftId = typeof meta.draftId === "string" && meta.draftId.trim() ? meta.draftId.trim() : null;
  return {
    roundNum,
    maxRevisions,
    revisionsExhausted: exhausted,
    draftId
  };
}

/**
 * 依据 `C18` 从用户输入或初始回显字典中剔除全部受保护的内部服务端键，返回干净浅拷贝。
 */
export function stripProtectedHitlKeys(
  record: Record<string, unknown> | null | undefined,
  requestOrKeys?: HitlRequestPayload | ReadonlyArray<string>,
  extraProtectedKeys?: ReadonlyArray<string>
): Record<string, unknown> {
  if (!record || typeof record !== "object") {
    return {};
  }
  const protectedSet = resolveProtectedKeySet(requestOrKeys, extraProtectedKeys);
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!protectedSet.has(k)) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

/**
 * 按 7 种 `HitlFieldType` 规范初始化表单默认值（`number` 字段缺失时置 `null`，禁止误填 `0`）。
 */
export function createInitialHitlFormValues(
  request: HitlRequestPayload,
  extraProtectedKeys?: ReadonlyArray<string>
): Record<string, unknown> {
  const baseInit = stripProtectedHitlKeys(request.initialValues ?? {}, request, extraProtectedKeys);
  const result: Record<string, unknown> = { ...baseInit };
  for (const field of request.fields ?? []) {
    const rawVal = baseInit[field.name] !== undefined ? baseInit[field.name] : field.defaultValue;
    switch (field.fieldType) {
      case "multiselect":
        result[field.name] = Array.isArray(rawVal) ? rawVal.map(String) : [];
        break;
      case "boolean":
        if (typeof rawVal === "boolean") {
          result[field.name] = rawVal;
        } else if (typeof rawVal === "string") {
          const low = rawVal.trim().toLowerCase();
          result[field.name] = low !== "" && low !== "false" && low !== "0" && low !== "no";
        } else {
          result[field.name] = Boolean(rawVal);
        }
        break;
      case "number":
        result[field.name] = parseFiniteNumeric(rawVal);
        break;
      case "text":
      case "textarea":
      case "select":
      case "date":
      default:
        result[field.name] = rawVal !== undefined && rawVal !== null ? String(rawVal) : "";
        break;
    }
  }
  return result;
}

/**
 * 校验表单字段合法性，返回字段错误映射；明确拒收 `boolean` 以免 `Number(false) === 0` 漏过数值校验。
 */
export function validateHitlFormValues(
  request: HitlRequestPayload,
  values: Record<string, unknown>
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of request.fields ?? []) {
    const val = values[field.name];
    if (field.fieldType === "multiselect") {
      if (field.required && (!Array.isArray(val) || val.length === 0)) {
        errors[field.name] = `${field.label}至少选择一项`;
      }
      continue;
    }
    if (field.fieldType === "number") {
      const isBlank =
        val === null || val === undefined || (typeof val === "string" && val.trim() === "");
      if (isBlank) {
        if (field.required) {
          errors[field.name] = `请输入${field.label}`;
        }
        continue;
      }
      if (parseFiniteNumeric(val) === null) {
        errors[field.name] = `请输入有效的${field.label}（数字）`;
      }
      continue;
    }
    if (field.fieldType === "boolean") {
      if (field.required && typeof val !== "boolean") {
        errors[field.name] = `请确认${field.label}`;
      }
      continue;
    }
    const textVal = typeof val === "string" ? val.trim() : val === null || val === undefined ? "" : String(val).trim();
    if (field.required && textVal === "") {
      errors[field.name] = `请填写${field.label}`;
    }
  }
  return errors;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((v, idx) => String(v) === String(b[idx]));
  }
  if (typeof a === "number" || typeof b === "number") {
    if (a === null || a === undefined || a === "") return b === null || b === undefined || b === "";
    if (b === null || b === undefined || b === "") return false;
    if (typeof a === "boolean" || typeof b === "boolean") return false;
    return Number(a) === Number(b);
  }
  return (a ?? "") === (b ?? "");
}

/**
 * 判断用户当前填写值相对初始默认值是否发生实际变更。
 */
export function hasHitlFormChanges(
  request: HitlRequestPayload,
  values: Record<string, unknown>,
  extraProtectedKeys?: ReadonlyArray<string>
): boolean {
  const initial = createInitialHitlFormValues(request, extraProtectedKeys);
  const fields = request.fields ?? [];
  if (fields.length > 0) {
    return fields.some((f) => !valuesEqual(values[f.name], initial[f.name]));
  }
  const cleanCurrent = stripProtectedHitlKeys(values, request, extraProtectedKeys);
  const allKeys = new Set([...Object.keys(initial), ...Object.keys(cleanCurrent)]);
  for (const key of allKeys) {
    if (!valuesEqual(cleanCurrent[key], initial[key])) {
      return true;
    }
  }
  return false;
}

/**
 * 基于结构化状态判断历史轮次中的 HITL 请求是否已完结（支持结构化元数据与回调扩展，零业务词硬编码）。
 */
export function isHitlTurnResolved(
  turns: ReadonlyArray<HitlTurnResolutionCheckInput>,
  turnIndex: number,
  options?: IsHitlTurnResolvedOptions
): boolean {
  const turn = turns[turnIndex];
  if (!turn || !turn.pendingHitl) {
    return true;
  }
  const tasks = turn.tasks ?? {};
  if (Object.keys(tasks).length > 0) {
    return true;
  }

  let hasSubsequentUser = false;
  let hasRetrySignal = false;
  let hasDeliverableAfterRetry = false;
  for (let i = turnIndex + 1; i < turns.length; i += 1) {
    const later = turns[i];
    if (!later) continue;
    if (later.role === "user") {
      hasSubsequentUser = true;
      continue;
    }
    const meta = later.metadata ?? {};
    const flaggedRetry = meta.hitlRetryable === true || meta.hitlRejected === true;
    const text = later.cleanContent ?? later.content ?? "";
    const matchedPattern = Boolean(options?.retryableReplyPattern && text && options.retryableReplyPattern.test(text));
    if (flaggedRetry || matchedPattern) {
      hasRetrySignal = true;
      hasDeliverableAfterRetry = false;
    } else if (hasRetrySignal && (text.trim().length > 0 || Object.keys(later.tasks ?? {}).length > 0)) {
      hasDeliverableAfterRetry = true;
    }
  }

  if (options?.hasFollowupDeliverable?.(turns, turnIndex)) {
    return true;
  }
  if (hasSubsequentUser) {
    if (hasRetrySignal && !hasDeliverableAfterRetry) {
      return false;
    }
    return true;
  }
  return turn.status !== "awaiting_hitl" && turn.status !== "streaming";
}

/**
 * 构造符合 C17/C18 规范的安全 `HitlResolution`（修订上限耗尽时强制忽略残留 `customInput` 消除死锁）。
 */
export function buildSafeHitlResolution(
  request: HitlRequestPayload,
  params: BuildSafeHitlResolutionParams
): HitlResolution {
  const rev = getHitlRevisionMeta(request);
  const resolvedAction: HitlAction = params.action ?? (params.approved === false ? "cancel" : "confirm");
  const resolvedApproved = resolvedAction === "cancel" ? false : (params.approved ?? true);
  const trimmedCustom =
    typeof params.customInput === "string" && params.customInput.trim() ? params.customInput.trim() : undefined;
  const safeCustomInput = rev.revisionsExhausted && resolvedAction === "confirm" ? undefined : trimmedCustom;

  const selectedIds = params.selectedOptionIds ? [...params.selectedOptionIds] : undefined;
  let primaryOptionId: string;
  if (params.selectedOptionId !== undefined) {
    primaryOptionId = params.selectedOptionId;
  } else if (resolvedAction === "cancel") {
    primaryOptionId = selectedIds?.[0] ?? "cancel";
  } else if (selectedIds && selectedIds.length === 0) {
    primaryOptionId = safeCustomInput ? "custom" : "";
  } else {
    primaryOptionId = selectedIds?.[0] ?? request.options[0]?.id ?? "submit";
  }

  const sanitizedValues =
    params.values !== undefined ? stripProtectedHitlKeys(params.values, request, params.extraProtectedKeys) : undefined;

  const payload =
    sanitizedValues !== undefined || selectedIds !== undefined
      ? {
          ...(sanitizedValues !== undefined ? { values: sanitizedValues } : {}),
          ...(selectedIds !== undefined ? { selectedOptionIds: selectedIds } : {})
        }
      : undefined;

  return {
    requestId: request.requestId,
    selectedOptionId: primaryOptionId,
    ...(selectedIds && selectedIds.length > 0 ? { selectedOptionIds: selectedIds } : {}),
    approved: resolvedApproved,
    action: resolvedAction,
    ...(safeCustomInput !== undefined ? { customInput: safeCustomInput } : {}),
    ...(payload !== undefined ? { payload } : {})
  };
}
