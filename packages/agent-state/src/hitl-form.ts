import type { HitlAction, HitlRequestPayload, HitlResolution } from "@tidaltolabs/agent-protocol";
import { isPlainRecord } from "./turn-clone.js";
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
  "protected_keys",
  // 与后端 agent_plugins/_sanitize.py DEFAULT_PROTECTED_ARG_KEYS 严格对齐
  "argumentsHash",
  "arguments_hash",
  "sql",
  "export_ticket",
  "exportTicket",
  "ticket_id",
  "ticketId",
  "space_code",
  "spaceCode",
  "datasource_id",
  "datasourceId"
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

const MAX_SANITIZE_DEPTH = 64;

function snakeToCamel(key: string): string {
  const parts = key.split("_");
  if (parts.length <= 1) {
    return key;
  }
  return (
    parts[0]! +
    parts
      .slice(1)
      .filter((p) => p.length > 0)
      .map((p) => p[0]!.toUpperCase() + p.slice(1))
      .join("")
  );
}

function camelToSnake(key: string): string {
  return key.replace(/([A-Z])/g, "_$1").toLowerCase().replace(/^_+/, "");
}

function defineOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

/**
 * 双向展开 `snake_case ↔ camelCase` 保护键并统一 `toLowerCase()` 归一化（与后端 `_sanitize.py` 对称）。
 */
function resolveProtectedKeySet(
  requestOrKeys?: HitlRequestPayload | ReadonlyArray<string>,
  extraProtectedKeys?: ReadonlyArray<string>
): Set<string> {
  const rawKeys: string[] = [...DEFAULT_PROTECTED_HITL_KEYS];
  if (Array.isArray(requestOrKeys)) {
    for (const k of requestOrKeys) {
      if (k) rawKeys.push(String(k));
    }
  } else if (requestOrKeys && typeof requestOrKeys === "object" && "metadata" in requestOrKeys) {
    const rawList = requestOrKeys.metadata?.protectedKeys;
    if (Array.isArray(rawList)) {
      for (const k of rawList) {
        if (typeof k === "string" && k.trim()) {
          rawKeys.push(k.trim());
        }
      }
    }
  }
  if (extraProtectedKeys) {
    for (const k of extraProtectedKeys) {
      if (k) rawKeys.push(String(k));
    }
  }
  const expanded = new Set<string>();
  for (const raw of rawKeys) {
    const k = raw.trim();
    if (!k) continue;
    const low = k.toLowerCase();
    expanded.add(low);
    expanded.add(snakeToCamel(k).toLowerCase());
    expanded.add(snakeToCamel(low).toLowerCase());
    expanded.add(camelToSnake(k).toLowerCase());
  }
  return expanded;
}

function stripValueRecursive(
  value: unknown,
  blocked: ReadonlySet<string>,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (depth > MAX_SANITIZE_DEPTH) {
    return "[REDACTED_DEPTH]";
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return "[REDACTED_CYCLE]";
    }
    seen.add(value);
    try {
      return value.map((item) => stripValueRecursive(item, blocked, depth + 1, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) {
      return "[REDACTED_CYCLE]";
    }
    seen.add(value);
    try {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (!blocked.has(k.toLowerCase())) {
          defineOwnProp(cleaned, k, stripValueRecursive(v, blocked, depth + 1, seen));
        }
      }
      return cleaned;
    } finally {
      seen.delete(value);
    }
  }
  return value;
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
  // maxRevisions 默认对齐后端 3；当显式设置为 0 时表示禁止修订，revisionsExhausted 必须为 true
  const maxRevisions = rawMax !== null && rawMax >= 0 ? Math.floor(rawMax) : 3;
  const exhausted =
    typeof meta.revisionsExhausted === "boolean"
      ? meta.revisionsExhausted
      : maxRevisions === 0 || roundNum >= maxRevisions;
  const draftId = typeof meta.draftId === "string" && meta.draftId.trim() ? meta.draftId.trim() : null;
  return {
    roundNum,
    maxRevisions,
    revisionsExhausted: exhausted,
    draftId
  };
}

/**
 * 依据 `C18` 从用户输入或初始回显字典中递归深清理全部受保护的内部服务端键：
 * 大小写不敏感、自动双向展开 `snake_case ↔ camelCase`、支持嵌套对象/数组及循环引用安全截断（与后端 `_sanitize.py` 100% 对称）。
 */
export function stripProtectedHitlKeys(
  record: Readonly<Record<string, unknown>> | null | undefined,
  requestOrKeys?: HitlRequestPayload | ReadonlyArray<string>,
  extraProtectedKeys?: ReadonlyArray<string>
): Record<string, unknown> {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return {};
  }
  const protectedSet = resolveProtectedKeySet(requestOrKeys, extraProtectedKeys);
  const res = stripValueRecursive(record, protectedSet, 0, new WeakSet<object>());
  return isPlainRecord(res) ? res : {};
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
    const rawInit = baseInit[field.name];
    // 显式 null 与 undefined 均回落至 defaultValue，同时严格保留合法假值 false / 0 / "" / []
    const rawVal = rawInit !== undefined && rawInit !== null ? rawInit : field.defaultValue;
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

function isValidCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  // 使用 setUTCFullYear 避免 year < 100 时 Date.UTC 自动映射到 1900+year
  const dt = new Date(Date.UTC(0, 0, 1));
  dt.setUTCFullYear(year, month - 1, day);
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * 校验表单字段合法性，返回字段错误映射；明确拒收 `boolean` 伪数字，并完整校验 `select`/`multiselect`/`date`。
 */
export function validateHitlFormValues(
  request: HitlRequestPayload,
  values: Record<string, unknown>
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of request.fields ?? []) {
    const val = values[field.name];
    const allowedOptionIds =
      !field.allowCustom && field.options && field.options.length > 0
        ? new Set(field.options.map((opt) => opt.id.trim()))
        : null;
    if (field.fieldType === "multiselect") {
      if (val !== undefined && val !== null && !Array.isArray(val)) {
        errors[field.name] = `${field.label}须为选项列表`;
        continue;
      }
      const items = Array.isArray(val) ? val.map((item) => String(item).trim()) : [];
      if (field.required && items.length === 0) {
        errors[field.name] = `${field.label}至少选择一项`;
        continue;
      }
      if (allowedOptionIds && items.some((item) => !allowedOptionIds.has(item))) {
        errors[field.name] = `${field.label}包含无效选项`;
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
    if (textVal === "") {
      if (field.required) {
        errors[field.name] = `请填写${field.label}`;
      }
      continue;
    }
    if (field.fieldType === "select" && allowedOptionIds && !allowedOptionIds.has(textVal)) {
      errors[field.name] = `${field.label}选项无效`;
      continue;
    }
    if (field.fieldType === "date" && !isValidCalendarDate(textVal)) {
      errors[field.name] = `请输入有效的${field.label}（YYYY-MM-DD）`;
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

  // 克隆正则避免 /g 或 /y 修饰符污染调用方传入对象的 lastIndex
  const retryPattern = options?.retryableReplyPattern
    ? new RegExp(options.retryableReplyPattern.source, options.retryableReplyPattern.flags)
    : null;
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
    let matchedPattern = false;
    if (retryPattern && text) {
      retryPattern.lastIndex = 0;
      matchedPattern = retryPattern.test(text);
    }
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
 * 从受信 `approval` 请求 `metadata` 提取顶层审批闭环元信息：
 * 无论 `confirm`/`cancel`/`revise` 均可提取 `toolName`；`argumentsHash` 仅在 `includeArgumentsHash !== false`（即 `confirm` 放行）时提取。
 */
export function extractTrustedApprovalMeta(
  request: HitlRequestPayload,
  options?: { includeArgumentsHash?: boolean }
): { toolName?: string; argumentsHash?: string } {
  if (request.kind !== "approval") {
    return {};
  }
  const includeArgumentsHash = options?.includeArgumentsHash ?? true;
  const meta = request.metadata;
  const out: { toolName?: string; argumentsHash?: string } = {};
  if (meta && typeof meta.toolName === "string" && meta.toolName.trim()) {
    out.toolName = meta.toolName.trim();
  }
  if (includeArgumentsHash && meta && typeof meta.argumentsHash === "string" && meta.argumentsHash.trim()) {
    out.argumentsHash = meta.argumentsHash.trim();
  }
  return out;
}

/**
 * 构造符合 C17/C18 规范的安全 `HitlResolution`（修订上限耗尽时强制忽略残留 `customInput` 消除死锁）。
 * 当 `request.kind === "approval"` 时，无论 `confirm`/`cancel`/`revise` 均从受信 `request.metadata` 透传顶层 `toolName`；
 * **仅 `action === "confirm"`** 时透传 `argumentsHash` 放行凭证，绝不回退读取调用方不可信入参。
 */
export function buildSafeHitlResolution(
  request: HitlRequestPayload,
  params: BuildSafeHitlResolutionParams
): HitlResolution {
  const rev = getHitlRevisionMeta(request);
  const resolvedAction: HitlAction = params.action ?? (params.approved === false ? "cancel" : "confirm");
  // 与后端 schemas.py 100% 对齐：cancel/revise 必须为 approved: false，confirm 必须为 approved: true，严禁矛盾组合
  const resolvedApproved = resolvedAction === "confirm";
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
  const approvalMeta = extractTrustedApprovalMeta(request, {
    includeArgumentsHash: resolvedAction === "confirm"
  });
  const hasApprovalMeta = Object.keys(approvalMeta).length > 0;

  const payload =
    sanitizedValues !== undefined || selectedIds !== undefined || hasApprovalMeta
      ? {
          ...(sanitizedValues !== undefined ? { values: sanitizedValues } : {}),
          ...(selectedIds !== undefined ? { selectedOptionIds: selectedIds } : {}),
          ...approvalMeta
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
