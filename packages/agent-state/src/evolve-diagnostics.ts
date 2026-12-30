import {
  DEFAULT_OVERFIT_GAP_THRESHOLD,
  isOverfitGapReached,
  readDual,
  toNullableBoolean,
  toNullableNonNegativeFinite,
  toNullableNonNegativeInt,
  toNullableString,
  toNullableUnitInterval,
  type EvolveRunRecord
} from "./checkpoint-series.js";
import { isPlainRecord } from "./turn-clone.js";

/**
 * 演进诊断解析器通用选项（零 DOM、零 UI 框架依赖）。
 */
export interface EvolveDiagnosticsParseOptions {
  /** 是否兼容 `snake_case` 字段命名（默认 `true`；显式 `camelCase` 优先）。 */
  readonly acceptSnakeCase?: boolean;
  /** 仅在缺少显式 `overfitSuspected` 标志时使用的单点 `diag - holdout` 过拟合阈值（默认 `0.15`）。 */
  readonly overfitGapThreshold?: number;
  /** 可选互补回落摘要对象（如 DB 汇总 `evalSummary`）；按字段级非空优先合并。 */
  readonly fallbackSummary?: unknown;
  /** 可选表面文件列表；当合并后 `promptChars` 仍为 `null` 时累加合法字符串 `content.length`。 */
  readonly surfaceFiles?: readonly { readonly path?: string; readonly content?: string }[] | null;
}

/**
 * 归一化后的 4 项演进 Token 细项视图（缺失或非法项严格保持 `null`，禁止补 `0`）。
 */
export interface EvolveTokenBreakdownView {
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly cachedTokens: number | null;
  readonly reasoningTokens: number | null;
}

/**
 * 归一化后的离线录播回放命中与证明视图（缺失或非法项严格保持 `null`）。
 */
export interface EvolveReplayStatsView {
  readonly hits: number | null;
  readonly misses: number | null;
  readonly hitRate: number | null;
  readonly missedTools: readonly string[] | null;
  readonly realHandlerCalls: number | null;
  readonly fixtureEntries: number | null;
  readonly fixtureSha256: string | null;
  readonly offlineOnly: boolean | null;
  readonly onMiss: string | null;
  readonly recordedCalls: number | null;
  readonly skippedCalls: number | null;
  readonly totalCalls: number | null;
  readonly uniqueTools: readonly string[] | null;
}

/**
 * 三集名称标识。
 */
export type EvalSetName = "diag" | "regression" | "holdout";

/**
 * 单个评测样本的脱敏判定说明视图（缺失或非法项严格为 `null`）。
 */
export interface EvalSampleNoteView {
  readonly caseId: string | null;
  readonly passed: boolean | null;
  readonly stage: string | null;
  readonly reason: string | null;
}

/**
 * 单个评测集合（`diag` / `regression` / `holdout`）的归一化诊断视图。
 */
export interface EvalSetDiagnosticsView {
  readonly setName: EvalSetName;
  readonly name: string;
  readonly passRate: number | null;
  readonly sampleSize: number | null;
  readonly passedCount: number | null;
  readonly failureBreakdown: Readonly<Record<string, number>>;
  readonly sampleNotes: readonly EvalSampleNoteView[];
}

/**
 * 三集对比快照视图（用于 `baseline` 与候选摘要）。
 */
export interface EvalSnapshotDiagnosticsView {
  readonly diag: EvalSetDiagnosticsView | null;
  readonly regression: EvalSetDiagnosticsView | null;
  readonly holdout: EvalSetDiagnosticsView | null;
  readonly toolErrorRate: number | null;
  readonly avgSteps: number | null;
  readonly costUsd: number | null;
}

/**
 * 单条演进提案在静态校验、影子 Probe 与三集门禁后的归一化结果视图。
 */
export interface EvolveOutcomeDiagnosticsView {
  readonly proposalId: string | null;
  readonly dimension: string | null;
  readonly status: string | null;
  readonly retriedValidation: boolean | null;
  readonly validationErrors: readonly string[];
  readonly shadowInterceptions: number | null;
  readonly gatePassed: boolean | null;
  readonly gateVerdict: Readonly<Record<string, unknown>> | null;
  readonly replayStats: EvolveReplayStatsView | null;
}

/**
 * 候选摘要命中的来源键标识（优先级：`bestCandidate` -> `best_candidate` -> `candidate`）。
 */
export type EvalCandidateSource = "bestCandidate" | "best_candidate" | "candidate" | null;

/**
 * 统一解析后的 `eval_report.json` / `evalSummary` 诊断视图模型（零 UI 文案/颜色）。
 */
export interface EvalReportDiagnosticsView {
  readonly decision?: string | null;
  readonly diagScore: number | null;
  readonly regressionScore: number | null;
  readonly holdoutScore: number | null;
  readonly toolErrorRate: number | null;
  readonly avgSteps: number | null;
  readonly promptChars: number | null;
  readonly tokensUsed: number | null;
  readonly costUsd: number | null;
  readonly gatePassed: boolean | null;
  readonly gateVerdict: Readonly<Record<string, unknown>> | null;
  readonly overfitSuspected: boolean | null;
  readonly baseline: EvalSnapshotDiagnosticsView | null;
  readonly candidate: EvalSnapshotDiagnosticsView | null;
  readonly candidateSource: EvalCandidateSource;
  readonly diag: EvalSetDiagnosticsView | null;
  readonly regression: EvalSetDiagnosticsView | null;
  readonly holdout: EvalSetDiagnosticsView | null;
  readonly outcomes: readonly EvolveOutcomeDiagnosticsView[];
  readonly tokenBreakdown: EvolveTokenBreakdownView;
  readonly replayStats: EvolveReplayStatsView | null;
}

/**
 * 失败原因聚合条目（按次数降序、错误码 ASCII 升序稳定排序，零 UI 文案/颜色）。
 */
export interface EvolveFailureSummaryItem {
  readonly code: string;
  readonly count: number;
  readonly sets: readonly EvalSetName[];
}

/**
 * 面向 `EvolveRunRecord` 的一站式诊断视图模型（零 DOM / 零 UI 文案与颜色）。
 */
export interface EvolveRunDiagnosticsView {
  readonly evolveRunId: string;
  readonly runtimeKey: string | null;
  readonly tenantScope: string | null;
  readonly appVersion: string | null;
  readonly stage: string;
  readonly baseCheckpointId: string | null;
  readonly resultCheckpointId: string | null;
  readonly datasetSha256: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly scores: {
    readonly diag: number | null;
    readonly regression: number | null;
    readonly holdout: number | null;
    readonly toolErrorRate: number | null;
    readonly avgSteps: number | null;
    readonly promptChars: number | null;
  };
  readonly tokensUsed: number | null;
  readonly costUsd: number | null;
  readonly tokenBreakdown: EvolveTokenBreakdownView;
  readonly replayStats: EvolveReplayStatsView | null;
  readonly gatePassed: boolean | null;
  readonly overfitSuspected: boolean | null;
  readonly evalDiagnostics: EvalReportDiagnosticsView | null;
  readonly failures: readonly EvolveFailureSummaryItem[];
  readonly errorMessage: string | null;
}

/**
 * `flattenThreeSetDiagnostics` 可选参数。
 */
export interface FlattenThreeSetDiagnosticsOptions {
  /** 是否保留 `count <= 0` 的失败码聚合行（默认 `false`，过滤零计数行）。 */
  readonly includeZeroCounts?: boolean;
}

/**
 * 三集拍平后的诊断表格行（区分失败分布聚合行与样本判定明细行）。
 */
export type ThreeSetDiagnosticRow =
  | {
      readonly kind: "failure_breakdown";
      readonly setName: EvalSetName;
      readonly code: string;
      readonly count: number;
    }
  | {
      readonly kind: "sample_note";
      readonly setName: EvalSetName;
      readonly caseId: string | null;
      readonly passed: boolean | null;
      readonly stage: string | null;
      readonly reason: string | null;
    };

const EVAL_SET_NAMES: readonly EvalSetName[] = ["diag", "regression", "holdout"];
const FORBIDDEN_FAILURE_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty"
]);

function toNullableStringArray(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: string[] = [];
  for (const item of raw) {
    const str = toNullableString(item);
    if (str !== null) {
      out.push(str.trim());
    }
  }
  if (raw.length > 0 && out.length === 0) {
    return null;
  }
  return out;
}

function toTrimmedNullableString(raw: unknown): string | null {
  const str = toNullableString(raw);
  return str !== null ? str.trim() : null;
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 从对象自身读取嵌套 `tokenBreakdown` / `token_breakdown`（支持直接传入 `evalSummary` 或 `EvolveRunRecord`）。
 */
function findTokenBreakdownFallback(
  src: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): Readonly<Record<string, unknown>> | null {
  const direct = readDual(src, "tokenBreakdown", "token_breakdown", acceptSnakeCase);
  if (isPlainRecord(direct)) {
    return direct;
  }
  const evalSummary = readDual(src, "evalSummary", "eval_summary", acceptSnakeCase);
  if (!isPlainRecord(evalSummary)) {
    return null;
  }
  const nested = readDual(evalSummary, "tokenBreakdown", "token_breakdown", acceptSnakeCase);
  return isPlainRecord(nested) ? nested : null;
}

/**
 * 读取单项 Token 计数：顶层（含显式 `null` 与非法非空值）优先，仅当顶层为 `undefined` 时回落 `token_breakdown`。
 */
function readTokenField(
  src: Readonly<Record<string, unknown>>,
  fallback: Readonly<Record<string, unknown>> | null,
  camelKey: string,
  snakeKey: string,
  acceptSnakeCase: boolean
): number | null {
  const topLevel = readDual(src, camelKey, snakeKey, acceptSnakeCase);
  if (topLevel !== undefined) {
    return toNullableNonNegativeInt(topLevel);
  }
  if (!fallback) {
    return null;
  }
  return toNullableNonNegativeInt(readDual(fallback, camelKey, snakeKey, acceptSnakeCase));
}

/**
 * 解析并归一化 4 项演进 Token 细项（兼容 `camelCase`/`snake_case` 与零 DDL `evalSummary.token_breakdown` 回落）。
 * 缺失、布尔值、`NaN`、`Infinity`、负数与非法字符串一律归一为 `null`，严禁伪造为 `0`。
 */
export function parseEvolveTokenBreakdown(
  raw: unknown,
  options?: EvolveDiagnosticsParseOptions
): EvolveTokenBreakdownView {
  const acceptSnakeCase = options?.acceptSnakeCase ?? true;
  if (!isPlainRecord(raw)) {
    return {
      promptTokens: null,
      completionTokens: null,
      cachedTokens: null,
      reasoningTokens: null
    };
  }
  const fallback = findTokenBreakdownFallback(raw, acceptSnakeCase);
  return {
    promptTokens: readTokenField(raw, fallback, "promptTokens", "prompt_tokens", acceptSnakeCase),
    completionTokens: readTokenField(
      raw,
      fallback,
      "completionTokens",
      "completion_tokens",
      acceptSnakeCase
    ),
    cachedTokens: readTokenField(raw, fallback, "cachedTokens", "cached_tokens", acceptSnakeCase),
    reasoningTokens: readTokenField(
      raw,
      fallback,
      "reasoningTokens",
      "reasoning_tokens",
      acceptSnakeCase
    )
  };
}

/**
 * 解析并归一化离线录播回放统计证明对象。
 * - 入参非普通对象时返回 `null`；
 * - `hitRate` 经 `toNullableUnitInterval` 强制校验 `0 <= hitRate <= 1`（越界、`NaN`、`Infinity` 归为 `null`）；
 * - 至少需有 1 个受识别字段有效（有效数值/布尔/字符串，或显式传入数组形态的 `missedTools`/`missed_tools`/`uniqueTools`/`unique_tools`），
 *   全空 `{}` 或全非法对象返回 `null`；部分有效时未传或非法字段严格保持 `null`，不伪造 `0` 或 `hitRate`。
 */
export function parseEvolveReplayStats(
  raw: unknown,
  options?: EvolveDiagnosticsParseOptions
): EvolveReplayStatsView | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const acceptSnakeCase = options?.acceptSnakeCase ?? true;
  const parsed: EvolveReplayStatsView = {
    hits: toNullableNonNegativeInt(readDual(raw, "hits", "hits", acceptSnakeCase)),
    misses: toNullableNonNegativeInt(readDual(raw, "misses", "misses", acceptSnakeCase)),
    hitRate: toNullableUnitInterval(readDual(raw, "hitRate", "hit_rate", acceptSnakeCase)),
    missedTools: toNullableStringArray(
      readDual(raw, "missedTools", "missed_tools", acceptSnakeCase)
    ),
    realHandlerCalls: toNullableNonNegativeInt(
      readDual(raw, "realHandlerCalls", "real_handler_calls", acceptSnakeCase)
    ),
    fixtureEntries: toNullableNonNegativeInt(
      readDual(raw, "fixtureEntries", "fixture_entries", acceptSnakeCase)
    ),
    fixtureSha256: toTrimmedNullableString(
      readDual(raw, "fixtureSha256", "fixture_sha256", acceptSnakeCase)
    ),
    offlineOnly: toNullableBoolean(readDual(raw, "offlineOnly", "offline_only", acceptSnakeCase)),
    onMiss: toTrimmedNullableString(readDual(raw, "onMiss", "on_miss", acceptSnakeCase)),
    recordedCalls: toNullableNonNegativeInt(
      readDual(raw, "recordedCalls", "recorded_calls", acceptSnakeCase)
    ),
    skippedCalls: toNullableNonNegativeInt(
      readDual(raw, "skippedCalls", "skipped_calls", acceptSnakeCase)
    ),
    totalCalls: toNullableNonNegativeInt(
      readDual(raw, "totalCalls", "total_calls", acceptSnakeCase)
    ),
    uniqueTools: toNullableStringArray(readDual(raw, "uniqueTools", "unique_tools", acceptSnakeCase))
  };
  const hasAnyValidField = Object.values(parsed).some((value) => value !== null);
  return hasAnyValidField ? parsed : null;
}

function parseFailureBreakdown(raw: unknown): Readonly<Record<string, number>> {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  if (!isPlainRecord(raw)) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    const code = key.trim();
    if (!code || FORBIDDEN_FAILURE_KEYS.has(code)) {
      continue;
    }
    const count = toNullableNonNegativeInt(value);
    if (count !== null) {
      out[code] = (Object.hasOwn(out, code) ? (out[code] ?? 0) : 0) + count;
    }
  }
  return out;
}

function parseSampleNotes(raw: unknown, acceptSnakeCase: boolean): readonly EvalSampleNoteView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const notes: EvalSampleNoteView[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    notes.push({
      caseId: toTrimmedNullableString(readDual(item, "caseId", "case_id", acceptSnakeCase)),
      passed: toNullableBoolean(item.passed),
      stage: toTrimmedNullableString(item.stage),
      reason: toTrimmedNullableString(item.reason)
    });
  }
  return notes;
}

function parseEvalSet(
  raw: unknown,
  setName: EvalSetName,
  acceptSnakeCase: boolean
): EvalSetDiagnosticsView | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  return {
    setName,
    name: toTrimmedNullableString(raw.name) ?? setName,
    passRate: toNullableNonNegativeFinite(readDual(raw, "passRate", "pass_rate", acceptSnakeCase)),
    sampleSize: toNullableNonNegativeInt(
      readDual(raw, "sampleSize", "sample_size", acceptSnakeCase)
    ),
    passedCount: toNullableNonNegativeInt(
      readDual(raw, "passedCount", "passed_count", acceptSnakeCase)
    ),
    failureBreakdown: parseFailureBreakdown(
      readDual(raw, "failureBreakdown", "failure_breakdown", acceptSnakeCase)
    ),
    sampleNotes: parseSampleNotes(
      readDual(raw, "sampleNotes", "sample_notes", acceptSnakeCase),
      acceptSnakeCase
    )
  };
}

function parseEvalSnapshot(
  raw: unknown,
  acceptSnakeCase: boolean
): EvalSnapshotDiagnosticsView | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  return {
    diag: parseEvalSet(raw.diag, "diag", acceptSnakeCase),
    regression: parseEvalSet(raw.regression, "regression", acceptSnakeCase),
    holdout: parseEvalSet(raw.holdout, "holdout", acceptSnakeCase),
    toolErrorRate: toNullableNonNegativeFinite(
      readDual(raw, "toolErrorRate", "tool_error_rate", acceptSnakeCase)
    ),
    avgSteps: toNullableNonNegativeFinite(readDual(raw, "avgSteps", "avg_steps", acceptSnakeCase)),
    costUsd: toNullableNonNegativeFinite(readDual(raw, "costUsd", "cost_usd", acceptSnakeCase))
  };
}

const CANDIDATE_CAMEL_KEYS = [
  "diag",
  "regression",
  "holdout",
  "toolErrorRate",
  "avgSteps",
  "costUsd",
  "replayStats"
] as const;
const CANDIDATE_DUAL_KEYS = [
  ...CANDIDATE_CAMEL_KEYS,
  "tool_error_rate",
  "avg_steps",
  "cost_usd",
  "replay_stats"
] as const;

function hasEffectiveCandidateFields(
  value: unknown,
  acceptSnakeCase: boolean
): value is Readonly<Record<string, unknown>> {
  if (!isPlainRecord(value)) {
    return false;
  }
  const keys = acceptSnakeCase ? CANDIDATE_DUAL_KEYS : CANDIDATE_CAMEL_KEYS;
  return keys.some((key) => Object.hasOwn(value, key) && value[key] !== undefined);
}

/**
 * 按优先级链解析候选摘要：`bestCandidate` -> `best_candidate` -> `candidate`。
 * 若前项为空对象 `{}` 或不含任何有效候选字段，则继续向后回落。
 */
function pickCandidateRaw(
  src: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): { source: EvalCandidateSource; value: Readonly<Record<string, unknown>> | null } {
  if (
    Object.hasOwn(src, "bestCandidate") &&
    hasEffectiveCandidateFields(src.bestCandidate, acceptSnakeCase)
  ) {
    return { source: "bestCandidate", value: src.bestCandidate };
  }
  if (
    acceptSnakeCase &&
    Object.hasOwn(src, "best_candidate") &&
    hasEffectiveCandidateFields(src.best_candidate, acceptSnakeCase)
  ) {
    return { source: "best_candidate", value: src.best_candidate };
  }
  if (
    Object.hasOwn(src, "candidate") &&
    hasEffectiveCandidateFields(src.candidate, acceptSnakeCase)
  ) {
    return { source: "candidate", value: src.candidate };
  }
  return { source: null, value: null };
}

function parseOutcomes(
  raw: unknown,
  options: EvolveDiagnosticsParseOptions
): readonly EvolveOutcomeDiagnosticsView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const acceptSnakeCase = options.acceptSnakeCase ?? true;
  const out: EvolveOutcomeDiagnosticsView[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const verdictRaw = readDual(item, "gateVerdict", "gate_verdict", acceptSnakeCase);
    const gateVerdict = isPlainRecord(verdictRaw) ? verdictRaw : null;
    const validationErrors =
      toNullableStringArray(
        readDual(item, "validationErrors", "validation_errors", acceptSnakeCase)
      ) ?? [];
    out.push({
      proposalId: toTrimmedNullableString(
        readDual(item, "proposalId", "proposal_id", acceptSnakeCase)
      ),
      dimension: toTrimmedNullableString(item.dimension),
      status: toTrimmedNullableString(item.status),
      retriedValidation: toNullableBoolean(
        readDual(item, "retriedValidation", "retried_validation", acceptSnakeCase)
      ),
      validationErrors,
      shadowInterceptions: toNullableNonNegativeInt(
        readDual(item, "shadowInterceptions", "shadow_interceptions", acceptSnakeCase)
      ),
      gatePassed: gateVerdict ? toNullableBoolean(gateVerdict.passed) : null,
      gateVerdict,
      replayStats: parseEvolveReplayStats(
        readDual(item, "replayStats", "replay_stats", acceptSnakeCase),
        options
      )
    });
  }
  return out;
}

function resolveWithFallback<T>(
  topLevel: unknown,
  parser: (v: unknown) => T | null,
  fallback: T | null
): T | null {
  if (topLevel !== undefined && topLevel !== null) {
    return parser(topLevel);
  }
  return fallback;
}

function createEmptyEvalReportDiagnostics(
  options: EvolveDiagnosticsParseOptions
): EvalReportDiagnosticsView {
  return {
    diagScore: null,
    regressionScore: null,
    holdoutScore: null,
    toolErrorRate: null,
    avgSteps: null,
    promptChars: null,
    tokensUsed: null,
    costUsd: null,
    gatePassed: null,
    gateVerdict: null,
    overfitSuspected: null,
    baseline: null,
    candidate: null,
    candidateSource: null,
    diag: null,
    regression: null,
    holdout: null,
    outcomes: [],
    tokenBreakdown: parseEvolveTokenBreakdown(null, options),
    replayStats: null
  };
}

function parseSingleEvalReportDiagnostics(
  raw: Readonly<Record<string, unknown>>,
  options: EvolveDiagnosticsParseOptions
): EvalReportDiagnosticsView {
  const acceptSnakeCase = options.acceptSnakeCase ?? true;
  const baseline = parseEvalSnapshot(raw.baseline, acceptSnakeCase);
  const pickedCandidate = pickCandidateRaw(raw, acceptSnakeCase);
  const candidate = parseEvalSnapshot(pickedCandidate.value, acceptSnakeCase);

  const diag = parseEvalSet(raw.diag, "diag", acceptSnakeCase) ?? candidate?.diag ?? null;
  const regression =
    parseEvalSet(raw.regression, "regression", acceptSnakeCase) ?? candidate?.regression ?? null;
  const holdout =
    parseEvalSet(raw.holdout, "holdout", acceptSnakeCase) ?? candidate?.holdout ?? null;

  const verdictRaw = readDual(raw, "gateVerdict", "gate_verdict", acceptSnakeCase);
  const gateVerdict = isPlainRecord(verdictRaw) ? verdictRaw : null;

  const topReplay = readDual(raw, "replayStats", "replay_stats", acceptSnakeCase);
  const candidateReplay = pickedCandidate.value
    ? parseEvolveReplayStats(
        readDual(pickedCandidate.value, "replayStats", "replay_stats", acceptSnakeCase),
        options
      )
    : null;

  return {
    decision: toTrimmedNullableString(raw.decision),
    diagScore: resolveWithFallback(
      readDual(raw, "diagScore", "diag_score", acceptSnakeCase),
      toNullableNonNegativeFinite,
      diag?.passRate ?? null
    ),
    regressionScore: resolveWithFallback(
      readDual(raw, "regressionScore", "regression_score", acceptSnakeCase),
      toNullableNonNegativeFinite,
      regression?.passRate ?? null
    ),
    holdoutScore: resolveWithFallback(
      readDual(raw, "holdoutScore", "holdout_score", acceptSnakeCase),
      toNullableNonNegativeFinite,
      holdout?.passRate ?? null
    ),
    toolErrorRate: resolveWithFallback(
      readDual(raw, "toolErrorRate", "tool_error_rate", acceptSnakeCase),
      toNullableNonNegativeFinite,
      candidate?.toolErrorRate ?? null
    ),
    avgSteps: resolveWithFallback(
      readDual(raw, "avgSteps", "avg_steps", acceptSnakeCase),
      toNullableNonNegativeFinite,
      candidate?.avgSteps ?? null
    ),
    promptChars: toNullableNonNegativeInt(
      readDual(raw, "promptChars", "prompt_chars", acceptSnakeCase)
    ),
    tokensUsed: toNullableNonNegativeInt(
      readDual(raw, "tokensUsed", "tokens_used", acceptSnakeCase)
    ),
    costUsd: resolveWithFallback(
      readDual(raw, "costUsd", "cost_usd", acceptSnakeCase),
      toNullableNonNegativeFinite,
      candidate?.costUsd ?? null
    ),
    gatePassed: resolveWithFallback(
      readDual(raw, "gatePassed", "gate_passed", acceptSnakeCase),
      toNullableBoolean,
      gateVerdict ? toNullableBoolean(gateVerdict.passed) : null
    ),
    gateVerdict,
    overfitSuspected: resolveWithFallback(
      readDual(raw, "overfitSuspected", "overfit_suspected", acceptSnakeCase),
      toNullableBoolean,
      gateVerdict
        ? toNullableBoolean(
            readDual(gateVerdict, "overfitSuspected", "overfit_suspected", acceptSnakeCase)
          )
        : null
    ),
    baseline,
    candidate,
    candidateSource: pickedCandidate.source,
    diag,
    regression,
    holdout,
    outcomes: parseOutcomes(raw.outcomes, options),
    tokenBreakdown: parseEvolveTokenBreakdown(raw, options),
    replayStats: resolveWithFallback(
      topReplay,
      (v) => parseEvolveReplayStats(v, options),
      candidateReplay
    )
  };
}

function mergeEvalSet(
  primary: EvalSetDiagnosticsView | null,
  fallback: EvalSetDiagnosticsView | null
): EvalSetDiagnosticsView | null {
  if (!primary) return fallback;
  if (!fallback) return primary;
  return {
    setName: primary.setName,
    name: primary.name || fallback.name,
    passRate: primary.passRate ?? fallback.passRate,
    sampleSize: primary.sampleSize ?? fallback.sampleSize,
    passedCount: primary.passedCount ?? fallback.passedCount,
    failureBreakdown:
      Object.keys(primary.failureBreakdown).length > 0
        ? primary.failureBreakdown
        : fallback.failureBreakdown,
    sampleNotes: primary.sampleNotes.length > 0 ? primary.sampleNotes : fallback.sampleNotes
  };
}

function mergeReplayStats(
  primary: EvolveReplayStatsView | null,
  fallback: EvolveReplayStatsView | null
): EvolveReplayStatsView | null {
  if (!primary) return fallback;
  if (!fallback) return primary;
  return {
    hits: primary.hits ?? fallback.hits,
    misses: primary.misses ?? fallback.misses,
    hitRate: primary.hitRate ?? fallback.hitRate,
    missedTools: primary.missedTools ?? fallback.missedTools,
    realHandlerCalls: primary.realHandlerCalls ?? fallback.realHandlerCalls,
    fixtureEntries: primary.fixtureEntries ?? fallback.fixtureEntries,
    fixtureSha256: primary.fixtureSha256 ?? fallback.fixtureSha256,
    offlineOnly: primary.offlineOnly ?? fallback.offlineOnly,
    onMiss: primary.onMiss ?? fallback.onMiss,
    recordedCalls: primary.recordedCalls ?? fallback.recordedCalls,
    skippedCalls: primary.skippedCalls ?? fallback.skippedCalls,
    totalCalls: primary.totalCalls ?? fallback.totalCalls,
    uniqueTools: primary.uniqueTools ?? fallback.uniqueTools
  };
}

function mergeEvalSnapshot(
  primary: EvalSnapshotDiagnosticsView | null,
  fallback: EvalSnapshotDiagnosticsView | null
): EvalSnapshotDiagnosticsView | null {
  if (!primary) return fallback;
  if (!fallback) return primary;
  return {
    diag: mergeEvalSet(primary.diag, fallback.diag),
    regression: mergeEvalSet(primary.regression, fallback.regression),
    holdout: mergeEvalSet(primary.holdout, fallback.holdout),
    toolErrorRate: primary.toolErrorRate ?? fallback.toolErrorRate,
    avgSteps: primary.avgSteps ?? fallback.avgSteps,
    costUsd: primary.costUsd ?? fallback.costUsd
  };
}

function mergeEvalViews(
  primary: EvalReportDiagnosticsView,
  fallback: EvalReportDiagnosticsView
): EvalReportDiagnosticsView {
  return {
    decision: primary.decision ?? fallback.decision ?? null,
    diagScore: primary.diagScore ?? fallback.diagScore,
    regressionScore: primary.regressionScore ?? fallback.regressionScore,
    holdoutScore: primary.holdoutScore ?? fallback.holdoutScore,
    toolErrorRate: primary.toolErrorRate ?? fallback.toolErrorRate,
    avgSteps: primary.avgSteps ?? fallback.avgSteps,
    promptChars: primary.promptChars ?? fallback.promptChars,
    tokensUsed: primary.tokensUsed ?? fallback.tokensUsed,
    costUsd: primary.costUsd ?? fallback.costUsd,
    gatePassed: primary.gatePassed ?? fallback.gatePassed,
    gateVerdict: primary.gateVerdict ?? fallback.gateVerdict,
    overfitSuspected: primary.overfitSuspected ?? fallback.overfitSuspected,
    baseline: mergeEvalSnapshot(primary.baseline, fallback.baseline),
    candidate: mergeEvalSnapshot(primary.candidate, fallback.candidate),
    candidateSource: primary.candidateSource ?? fallback.candidateSource,
    diag: mergeEvalSet(primary.diag, fallback.diag),
    regression: mergeEvalSet(primary.regression, fallback.regression),
    holdout: mergeEvalSet(primary.holdout, fallback.holdout),
    outcomes: primary.outcomes.length > 0 ? primary.outcomes : fallback.outcomes,
    tokenBreakdown: {
      promptTokens: primary.tokenBreakdown.promptTokens ?? fallback.tokenBreakdown.promptTokens,
      completionTokens:
        primary.tokenBreakdown.completionTokens ?? fallback.tokenBreakdown.completionTokens,
      cachedTokens: primary.tokenBreakdown.cachedTokens ?? fallback.tokenBreakdown.cachedTokens,
      reasoningTokens:
        primary.tokenBreakdown.reasoningTokens ?? fallback.tokenBreakdown.reasoningTokens
    },
    replayStats: mergeReplayStats(primary.replayStats, fallback.replayStats)
  };
}

function computeSurfaceFilesPromptChars(
  surfaceFiles: EvolveDiagnosticsParseOptions["surfaceFiles"]
): number | null {
  if (!Array.isArray(surfaceFiles)) {
    return null;
  }
  const byPath = new Map<string, number>();
  let unkeyedTotal = 0;
  let hasValid = false;
  for (const item of surfaceFiles) {
    if (!item || typeof item !== "object" || typeof item.content !== "string") {
      continue;
    }
    hasValid = true;
    const rawPath = typeof item.path === "string" ? item.path.trim() : "";
    if (rawPath.length > 0) {
      if (!byPath.has(rawPath)) {
        byPath.set(rawPath, item.content.length);
      }
    } else {
      unkeyedTotal += item.content.length;
    }
  }
  if (!hasValid) {
    return null;
  }
  let total = unkeyedTotal;
  for (const len of byPath.values()) {
    total += len;
  }
  return total;
}

/**
 * 统一解析 `eval_report.json` / `evalSummary`：
 * 涵盖 `baseline`、候选摘要（严格按 `bestCandidate` -> `best_candidate` -> `candidate` 优先级）、
 * `outcomes`、`tokenBreakdown`、`replayStats` 与各集 `failureBreakdown` / `sampleNotes`。
 * 支持可选 `options.fallbackSummary` 字段级互补合并与 `options.surfaceFiles` 回落计算 `promptChars`。
 */
export function parseEvalReportDiagnostics(
  raw: unknown,
  options: EvolveDiagnosticsParseOptions = {}
): EvalReportDiagnosticsView {
  const baseOptions: EvolveDiagnosticsParseOptions = {
    acceptSnakeCase: options.acceptSnakeCase,
    overfitGapThreshold: options.overfitGapThreshold
  };
  const hasPrimary = isPlainRecord(raw);
  const hasFallback = isPlainRecord(options.fallbackSummary);

  let merged: EvalReportDiagnosticsView;
  if (hasPrimary && hasFallback) {
    merged = mergeEvalViews(
      parseSingleEvalReportDiagnostics(raw, baseOptions),
      parseSingleEvalReportDiagnostics(
        options.fallbackSummary as Readonly<Record<string, unknown>>,
        baseOptions
      )
    );
  } else if (hasPrimary) {
    merged = parseSingleEvalReportDiagnostics(raw, baseOptions);
  } else if (hasFallback) {
    merged = parseSingleEvalReportDiagnostics(
      options.fallbackSummary as Readonly<Record<string, unknown>>,
      baseOptions
    );
  } else {
    merged = createEmptyEvalReportDiagnostics(baseOptions);
  }

  if (merged.promptChars === null && options.surfaceFiles) {
    const computedPromptChars = computeSurfaceFilesPromptChars(options.surfaceFiles);
    if (computedPromptChars !== null) {
      merged = { ...merged, promptChars: computedPromptChars };
    }
  }
  return merged;
}

/**
 * 便捷函数：对 `evalReport` 与可选 `fallbackSummary` 执行字段级互补合并解析。
 */
export function mergeEvalReportDiagnostics(
  evalReport: unknown,
  fallbackSummary?: unknown,
  options?: Omit<EvolveDiagnosticsParseOptions, "fallbackSummary">
): EvalReportDiagnosticsView {
  return parseEvalReportDiagnostics(evalReport, {
    ...options,
    fallbackSummary
  });
}

/**
 * 汇总三集 `failureBreakdown` 为精简失败列表（按次数降序、错误码 ASCII 升序稳定排序）。
 */
function aggregateFailures(
  evalView: EvalReportDiagnosticsView | null
): readonly EvolveFailureSummaryItem[] {
  if (!evalView) {
    return [];
  }
  const bucket = new Map<string, { count: number; sets: EvalSetName[] }>();
  for (const setName of EVAL_SET_NAMES) {
    const setView = evalView[setName];
    if (!setView) {
      continue;
    }
    for (const [code, count] of Object.entries(setView.failureBreakdown)) {
      const existing = bucket.get(code);
      if (existing) {
        existing.count += count;
        if (!existing.sets.includes(setName)) {
          existing.sets.push(setName);
        }
      } else {
        bucket.set(code, { count, sets: [setName] });
      }
    }
  }
  return Array.from(bucket.entries())
    .map(([code, entry]) => ({
      code,
      count: entry.count,
      sets: entry.sets
    }))
    .sort((a, b) => b.count - a.count || compareAscii(a.code, b.code));
}

/**
 * 面向 `EvolveRunRecord` 的一站式诊断视图模型构建纯函数：
 * 汇总三线收敛得分、Token 细项（含零 DDL 回落）、离线回放证明、过拟合标志与精简失败列表，
 * 严禁包含任何 UI 文案或颜色定义。
 */
export function parseEvolveRunDiagnostics(
  run: EvolveRunRecord | Readonly<Record<string, unknown>> | null | undefined,
  options: EvolveDiagnosticsParseOptions = {}
): EvolveRunDiagnosticsView {
  const acceptSnakeCase = options.acceptSnakeCase ?? true;
  const overfitThreshold = options.overfitGapThreshold ?? DEFAULT_OVERFIT_GAP_THRESHOLD;
  const src: Readonly<Record<string, unknown>> = isPlainRecord(run) ? run : {};

  const evalSummaryRaw = readDual(src, "evalSummary", "eval_summary", acceptSnakeCase);
  const evalDiagnostics = isPlainRecord(evalSummaryRaw)
    ? parseEvalReportDiagnostics(evalSummaryRaw, options)
    : null;

  const diagScore = resolveWithFallback(
    readDual(src, "diagScore", "diag_score", acceptSnakeCase),
    toNullableNonNegativeFinite,
    evalDiagnostics?.diagScore ?? null
  );
  const regressionScore = resolveWithFallback(
    readDual(src, "regressionScore", "regression_score", acceptSnakeCase),
    toNullableNonNegativeFinite,
    evalDiagnostics?.regressionScore ?? null
  );
  const holdoutScore = resolveWithFallback(
    readDual(src, "holdoutScore", "holdout_score", acceptSnakeCase),
    toNullableNonNegativeFinite,
    evalDiagnostics?.holdoutScore ?? null
  );

  const explicitOverfit = resolveWithFallback(
    readDual(src, "overfitSuspected", "overfit_suspected", acceptSnakeCase),
    toNullableBoolean,
    evalDiagnostics?.overfitSuspected ?? null
  );
  const inferredOverfit =
    explicitOverfit !== null
      ? explicitOverfit
      : isOverfitGapReached(diagScore, holdoutScore, overfitThreshold)
        ? true
        : null;

  return {
    evolveRunId:
      toTrimmedNullableString(readDual(src, "evolveRunId", "evolve_run_id", acceptSnakeCase)) ?? "",
    runtimeKey: toTrimmedNullableString(
      readDual(src, "runtimeKey", "runtime_key", acceptSnakeCase)
    ),
    tenantScope: toTrimmedNullableString(
      readDual(src, "tenantScope", "tenant_scope", acceptSnakeCase)
    ),
    appVersion: toTrimmedNullableString(
      readDual(src, "appVersion", "app_version", acceptSnakeCase)
    ),
    stage: toTrimmedNullableString(src.stage) ?? "collecting",
    baseCheckpointId: toTrimmedNullableString(
      readDual(src, "baseCheckpointId", "base_checkpoint_id", acceptSnakeCase)
    ),
    resultCheckpointId: toTrimmedNullableString(
      readDual(src, "resultCheckpointId", "result_checkpoint_id", acceptSnakeCase)
    ),
    datasetSha256: toTrimmedNullableString(
      readDual(src, "datasetSha256", "dataset_sha256", acceptSnakeCase)
    ),
    startedAt: toTrimmedNullableString(readDual(src, "startedAt", "started_at", acceptSnakeCase)),
    finishedAt: toTrimmedNullableString(
      readDual(src, "finishedAt", "finished_at", acceptSnakeCase)
    ),
    scores: {
      diag: diagScore,
      regression: regressionScore,
      holdout: holdoutScore,
      toolErrorRate: resolveWithFallback(
        readDual(src, "toolErrorRate", "tool_error_rate", acceptSnakeCase),
        toNullableNonNegativeFinite,
        evalDiagnostics?.toolErrorRate ?? null
      ),
      avgSteps: resolveWithFallback(
        readDual(src, "avgSteps", "avg_steps", acceptSnakeCase),
        toNullableNonNegativeFinite,
        evalDiagnostics?.avgSteps ?? null
      ),
      promptChars: resolveWithFallback(
        readDual(src, "promptChars", "prompt_chars", acceptSnakeCase),
        toNullableNonNegativeInt,
        evalDiagnostics?.promptChars ?? null
      )
    },
    tokensUsed: resolveWithFallback(
      readDual(src, "tokensUsed", "tokens_used", acceptSnakeCase),
      toNullableNonNegativeInt,
      evalDiagnostics?.tokensUsed ?? null
    ),
    costUsd: resolveWithFallback(
      readDual(src, "costUsd", "cost_usd", acceptSnakeCase),
      toNullableNonNegativeFinite,
      evalDiagnostics?.costUsd ?? null
    ),
    tokenBreakdown: parseEvolveTokenBreakdown(src, options),
    replayStats: resolveWithFallback(
      readDual(src, "replayStats", "replay_stats", acceptSnakeCase),
      (v) => parseEvolveReplayStats(v, options),
      evalDiagnostics?.replayStats ?? null
    ),
    gatePassed: resolveWithFallback(
      readDual(src, "gatePassed", "gate_passed", acceptSnakeCase),
      toNullableBoolean,
      evalDiagnostics?.gatePassed ?? null
    ),
    overfitSuspected: inferredOverfit,
    evalDiagnostics,
    failures: aggregateFailures(evalDiagnostics),
    errorMessage: toTrimmedNullableString(
      readDual(src, "errorMessage", "error_message", acceptSnakeCase)
    )
  };
}

/**
 * 将 `diag` / `regression` / `holdout` 三集的 `failureBreakdown` 与 `sampleNotes`
 * 拍平为带 `setName` 标记的表格行数组，直接适配任意 UI 表格组件（零 UI 文案/颜色）。
 * 默认过滤 `count <= 0` 的失败码聚合行，可通过 `options.includeZeroCounts = true` 显式保留。
 */
export function flattenThreeSetDiagnostics(
  evalView: EvalReportDiagnosticsView | null | undefined,
  options?: FlattenThreeSetDiagnosticsOptions
): ThreeSetDiagnosticRow[] {
  if (!evalView) {
    return [];
  }
  const includeZeroCounts = options?.includeZeroCounts ?? false;
  const rows: ThreeSetDiagnosticRow[] = [];
  for (const setName of EVAL_SET_NAMES) {
    const setView = evalView[setName];
    if (!setView) {
      continue;
    }
    const breakdownEntries = Object.entries(setView.failureBreakdown)
      .flatMap(([code, rawCount]): Array<[string, number]> => {
        if (typeof rawCount !== "number" || !Number.isSafeInteger(rawCount) || rawCount < 0) {
          return [];
        }
        if (!includeZeroCounts && rawCount <= 0) {
          return [];
        }
        return [[code, rawCount]];
      })
      .sort((a, b) => b[1] - a[1] || compareAscii(a[0], b[0]));
    for (const [code, count] of breakdownEntries) {
      rows.push({
        kind: "failure_breakdown",
        setName,
        code,
        count
      });
    }
    for (const note of setView.sampleNotes) {
      rows.push({
        kind: "sample_note",
        setName,
        caseId: note.caseId,
        passed: note.passed,
        stage: note.stage,
        reason: note.reason
      });
    }
  }
  return rows;
}
