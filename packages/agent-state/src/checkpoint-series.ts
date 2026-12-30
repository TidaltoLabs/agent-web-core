import type { EvolveRunRecord, EvolveRunStage } from "@tidaltolabs/agent-client";
import { isPlainRecord } from "./turn-clone.js";

export type { EvolveRunRecord, EvolveRunStage };

/**
 * 单个演进运行点在三线收敛曲线中的归一化表示（未评分项严格保持 `null`，禁止伪造为 `0`）。
 */
export interface CheckpointConvergencePoint {
  readonly index: number;
  readonly evolveRunId: string;
  readonly label: string;
  readonly stage: EvolveRunStage | string;
  readonly triggerSource?: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly baseCheckpointId: string | null;
  readonly resultCheckpointId: string | null;
  readonly diagScore: number | null;
  readonly regressionScore: number | null;
  readonly holdoutScore: number | null;
  readonly toolErrorRate: number | null;
  readonly avgSteps: number | null;
  readonly promptChars: number | null;
  readonly tokensUsed: number;
  readonly reasoningTokens?: number | null;
  readonly costUsd: number;
  readonly overfitSuspected?: boolean | null;
}

/**
 * 单个数值指标在演进序列上的统计摘要（仅基于非 `null` 已评分点计算）。
 */
export interface ConvergenceMetricSummary {
  /** 有效（非 `null`）样本数。 */
  readonly count: number;
  /** 最新有效样本值（无有效样本时为 `null`）。 */
  readonly latest: number | null;
  /** 最小有效样本值（无有效样本时为 `null`）。 */
  readonly min: number | null;
  /** 最大有效样本值（无有效样本时为 `null`）。 */
  readonly max: number | null;
  /** 末值减首值的变化量（少于 2 个有效样本时为 `null`）。 */
  readonly delta: number | null;
}

/**
 * Checkpoint 演进序列与三线收敛摘要状态。
 */
export interface CheckpointSeriesState {
  readonly runtimeKey: string | null;
  readonly tenantScope?: string | null;
  readonly appVersion: string | null;
  readonly points: readonly CheckpointConvergencePoint[];
  readonly summary: {
    readonly diagScore: ConvergenceMetricSummary;
    readonly regressionScore: ConvergenceMetricSummary;
    readonly holdoutScore: ConvergenceMetricSummary;
    readonly toolErrorRate: ConvergenceMetricSummary;
    readonly avgSteps: ConvergenceMetricSummary;
    readonly promptChars: ConvergenceMetricSummary;
    readonly totalTokensUsed: number;
    readonly totalCostUsd: number;
  };
}

/**
 * 适合直接喂给图表层的三线及辅助指标折线数据（保留 `null` 断点，严禁补 `0`）。
 */
export interface ConvergenceSeriesLines {
  readonly labels: readonly string[];
  readonly diagScore: readonly (number | null)[];
  readonly regressionScore: readonly (number | null)[];
  readonly holdoutScore: readonly (number | null)[];
  readonly toolErrorRate: readonly (number | null)[];
  readonly avgSteps: readonly (number | null)[];
  readonly promptChars: readonly (number | null)[];
  readonly gradedCounts: {
    readonly diagScore: number;
    readonly regressionScore: number;
    readonly holdoutScore: number;
    readonly toolErrorRate: number;
    readonly avgSteps: number;
    readonly promptChars: number;
  };
}

/**
 * 三线收敛序列归一化可选参数。
 */
export interface NormalizeCheckpointSeriesOptions {
  /** 过滤指定运行时标识（传入时仅保留匹配的运行记录）。 */
  readonly runtimeKey?: string;
  /** 过滤指定租户隔离域（传入时仅保留匹配的运行记录）。 */
  readonly tenantScope?: string;
  /** 过滤指定业务世代版本（传入时仅保留匹配的运行记录）。 */
  readonly appVersion?: string;
  /** 是否兼容 `snake_case` 原始字段（默认 `true`；显式 `camelCase` 优先）。 */
  readonly acceptSnakeCase?: boolean;
  /** 是否按 `startedAt` 升序排列（默认 `true`；无时间戳记录保持原始相对顺序）。 */
  readonly sortByTime?: boolean;
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const STRICT_NON_NEGATIVE_INT_RE = /^\d+$/;
/** 过拟合差距比较的浮点容差（规避如 `0.95 - 0.80 = 0.1499999999999999` 的 IEEE 754 漏报）。 */
export const OVERFIT_GAP_EPSILON = 1e-9;

/**
 * 严格将候选值转换为有限数字或 `null`：
 * - `null`、`undefined`、空/纯空白字符串、布尔值、`NaN`、`Infinity` 一律返回 `null`（严禁伪造为 `0`）；
 * - 字符串仅接受严格十进制数字（拒绝 `0x10`/`0b10`/`0o10`/科学计数法及夹杂字符）；
 * - 合法数字 `0`（含 `-0` 归一）或十进制数字字符串（如 PG `NUMERIC` 序列化的 `"0.8500"` / `"0"`）准确还原为对应数字。
 */
export function toNullableFiniteScore(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return null;
    }
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || !STRICT_DECIMAL_RE.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return null;
    }
    return parsed === 0 ? 0 : parsed;
  }
  return null;
}

/**
 * 严格将候选值转换为非负有限数字或 `null`（拒绝负数、进制串与非法值）。
 */
export function toNullableNonNegativeFinite(raw: unknown): number | null {
  const num = toNullableFiniteScore(raw);
  return num !== null && num >= 0 ? num : null;
}

/**
 * 严格将候选值转换为 `[0, 1]` 闭区间内的有限数字或 `null`（越界、`NaN`、`Infinity` 与非法值归为 `null`）。
 */
export function toNullableUnitInterval(raw: unknown): number | null {
  const num = toNullableFiniteScore(raw);
  return num !== null && num >= 0 && num <= 1 ? num : null;
}

/**
 * 判定过拟合差距是否达到阈值（校验双侧为非负有限数且阈值非负有限，并附带 `1e-9` IEEE 754 容差）。
 */
export function isOverfitGapReached(
  diagScore: number | null,
  holdoutScore: number | null,
  threshold: number
): boolean {
  if (
    diagScore === null ||
    holdoutScore === null ||
    !Number.isFinite(diagScore) ||
    !Number.isFinite(holdoutScore) ||
    diagScore < 0 ||
    holdoutScore < 0 ||
    !Number.isFinite(threshold) ||
    threshold < 0
  ) {
    return false;
  }
  return diagScore - holdoutScore + OVERFIT_GAP_EPSILON >= threshold;
}

export function readDual(
  src: Readonly<Record<string, unknown>>,
  camelKey: string,
  snakeKey: string,
  acceptSnakeCase: boolean
): unknown {
  if (Object.hasOwn(src, camelKey) && src[camelKey] !== undefined) {
    return src[camelKey];
  }
  if (acceptSnakeCase && Object.hasOwn(src, snakeKey) && src[snakeKey] !== undefined) {
    return src[snakeKey];
  }
  return undefined;
}

export function toNullableString(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw : null;
}

export function toNullableBoolean(raw: unknown): boolean | null {
  return typeof raw === "boolean" ? raw : null;
}

function toNonNegativeCounter(raw: unknown): number {
  const num = toNullableFiniteScore(raw);
  return num !== null && num >= 0 ? num : 0;
}

/**
 * 归一化可选严格非负安全整数计数（拒绝布尔值、负数、小数、进制串、科学计数法、`NaN`、`Infinity` 与超界整数）。
 */
export function toNullableNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return null;
    }
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!STRICT_NON_NEGATIVE_INT_RE.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * 读取推理 Token 计数候选值：顶层 `reasoningTokens` / `reasoning_tokens` 优先；
 * 仅当顶层缺失（`undefined`）时回落读取 `evalSummary.token_breakdown.reasoning_tokens`
 * （显式 `null` 不穿透回落；按 `acceptSnakeCase` 兼容 `eval_summary`、`tokenBreakdown` 与 `reasoningTokens`）。
 */
function readReasoningTokensCandidate(
  src: Readonly<Record<string, unknown>>,
  acceptSnakeCase: boolean
): unknown {
  const topLevel = readDual(src, "reasoningTokens", "reasoning_tokens", acceptSnakeCase);
  if (topLevel !== undefined) {
    return topLevel;
  }
  const evalSummary = readDual(src, "evalSummary", "eval_summary", acceptSnakeCase);
  if (!isPlainRecord(evalSummary)) {
    return undefined;
  }
  const tokenBreakdown = readDual(
    evalSummary,
    "tokenBreakdown",
    "token_breakdown",
    acceptSnakeCase
  );
  if (!isPlainRecord(tokenBreakdown)) {
    return undefined;
  }
  return readDual(tokenBreakdown, "reasoningTokens", "reasoning_tokens", acceptSnakeCase);
}

function toTimestampMs(iso: string | null): number | null {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 对单条指标序列计算排除 `null` 后的统计摘要（零有效样本时全部统计值为 `null`）。
 */
function summarizeMetric(values: readonly (number | null)[]): ConvergenceMetricSummary {
  let count = 0;
  let first: number | null = null;
  let latest: number | null = null;
  let min: number | null = null;
  let max: number | null = null;
  for (const val of values) {
    if (val === null || !Number.isFinite(val)) {
      continue;
    }
    count += 1;
    if (first === null) {
      first = val;
    }
    latest = val;
    if (min === null || val < min) {
      min = val;
    }
    if (max === null || val > max) {
      max = val;
    }
  }
  return {
    count,
    latest,
    min,
    max,
    delta: count >= 2 && first !== null && latest !== null ? latest - first : null
  };
}

/**
 * 将单条原始演进记录（兼容 `camelCase` 与 PG 参考表 `snake_case`）归一化为收敛点。
 */
export function normalizeCheckpointConvergencePoint(
  raw: EvolveRunRecord | Readonly<Record<string, unknown>>,
  index: number,
  options?: Pick<NormalizeCheckpointSeriesOptions, "acceptSnakeCase">
): CheckpointConvergencePoint {
  const acceptSnakeCase = options?.acceptSnakeCase ?? true;
  const src: Readonly<Record<string, unknown>> = isPlainRecord(raw) ? raw : {};
  const rawRunId = readDual(src, "evolveRunId", "evolve_run_id", acceptSnakeCase);
  const evolveRunId = typeof rawRunId === "string" && rawRunId.trim().length > 0 ? rawRunId : "";
  const resultCheckpointId = toNullableString(
    readDual(src, "resultCheckpointId", "result_checkpoint_id", acceptSnakeCase)
  );
  const baseCheckpointId = toNullableString(
    readDual(src, "baseCheckpointId", "base_checkpoint_id", acceptSnakeCase)
  );
  const startedAt = toNullableString(readDual(src, "startedAt", "started_at", acceptSnakeCase));
  const finishedAt = toNullableString(readDual(src, "finishedAt", "finished_at", acceptSnakeCase));
  const stageRaw = src.stage;
  const stage = typeof stageRaw === "string" && stageRaw.trim().length > 0 ? stageRaw : "collecting";
  const triggerSource = toNullableString(
    readDual(src, "triggerSource", "trigger_source", acceptSnakeCase)
  );
  const label = resultCheckpointId || evolveRunId || `#${index + 1}`;
  const reasoningTokens = toNullableNonNegativeInt(
    readReasoningTokensCandidate(src, acceptSnakeCase)
  );

  return {
    index,
    evolveRunId,
    label,
    stage,
    triggerSource,
    startedAt,
    finishedAt,
    baseCheckpointId,
    resultCheckpointId,
    diagScore: toNullableNonNegativeFinite(
      readDual(src, "diagScore", "diag_score", acceptSnakeCase)
    ),
    regressionScore: toNullableNonNegativeFinite(
      readDual(src, "regressionScore", "regression_score", acceptSnakeCase)
    ),
    holdoutScore: toNullableNonNegativeFinite(
      readDual(src, "holdoutScore", "holdout_score", acceptSnakeCase)
    ),
    toolErrorRate: toNullableNonNegativeFinite(
      readDual(src, "toolErrorRate", "tool_error_rate", acceptSnakeCase)
    ),
    avgSteps: toNullableNonNegativeFinite(readDual(src, "avgSteps", "avg_steps", acceptSnakeCase)),
    promptChars: toNullableNonNegativeInt(
      readDual(src, "promptChars", "prompt_chars", acceptSnakeCase)
    ),
    tokensUsed: Math.round(
      toNonNegativeCounter(readDual(src, "tokensUsed", "tokens_used", acceptSnakeCase))
    ),
    reasoningTokens,
    costUsd: toNonNegativeCounter(readDual(src, "costUsd", "cost_usd", acceptSnakeCase)),
    overfitSuspected: toNullableBoolean(
      readDual(src, "overfitSuspected", "overfit_suspected", acceptSnakeCase)
    )
  };
}

/**
 * 纯函数：将演进任务列表归一化为不可变 `CheckpointSeriesState`。
 * - 严格保持未评分指标为 `null`，不伪造为 `0`；
 * - 默认按 `startedAt` 升序排列（无时间戳或时间相同记录保持原序稳定）。
 */
export function normalizeCheckpointSeriesState(
  runs: ReadonlyArray<EvolveRunRecord | Readonly<Record<string, unknown>>>,
  options: NormalizeCheckpointSeriesOptions = {}
): CheckpointSeriesState {
  const acceptSnakeCase = options.acceptSnakeCase ?? true;
  const sortByTime = options.sortByTime ?? true;

  const filtered: Array<{
    raw: Readonly<Record<string, unknown>>;
    originIndex: number;
    runtimeKey: string | null;
    tenantScope: string | null;
    appVersion: string | null;
    ts: number | null;
  }> = [];

  for (let i = 0; i < runs.length; i += 1) {
    const item = runs[i];
    if (!isPlainRecord(item)) {
      continue;
    }
    const rk = toNullableString(readDual(item, "runtimeKey", "runtime_key", acceptSnakeCase));
    const tsScope = toNullableString(readDual(item, "tenantScope", "tenant_scope", acceptSnakeCase));
    const av = toNullableString(readDual(item, "appVersion", "app_version", acceptSnakeCase));
    if (options.runtimeKey && rk !== options.runtimeKey) {
      continue;
    }
    if (options.tenantScope && tsScope !== options.tenantScope) {
      continue;
    }
    if (options.appVersion && av !== options.appVersion) {
      continue;
    }
    const startedAt = toNullableString(readDual(item, "startedAt", "started_at", acceptSnakeCase));
    filtered.push({
      raw: item,
      originIndex: i,
      runtimeKey: rk,
      tenantScope: tsScope,
      appVersion: av,
      ts: toTimestampMs(startedAt)
    });
  }

  if (sortByTime) {
    filtered.sort((a, b) => {
      if (a.ts !== null && b.ts !== null && a.ts !== b.ts) {
        return a.ts - b.ts;
      }
      if (a.ts !== null && b.ts === null) {
        return -1;
      }
      if (a.ts === null && b.ts !== null) {
        return 1;
      }
      return a.originIndex - b.originIndex;
    });
  }

  const points = filtered.map((entry, idx) =>
    normalizeCheckpointConvergencePoint(entry.raw, idx, { acceptSnakeCase })
  );

  const diagSummary = summarizeMetric(points.map((p) => p.diagScore));
  const regSummary = summarizeMetric(points.map((p) => p.regressionScore));
  const holdoutSummary = summarizeMetric(points.map((p) => p.holdoutScore));
  const toolErrSummary = summarizeMetric(points.map((p) => p.toolErrorRate));
  const avgStepsSummary = summarizeMetric(points.map((p) => p.avgSteps));
  const promptCharsSummary = summarizeMetric(points.map((p) => p.promptChars));

  let totalTokensUsed = 0;
  let totalCostUsd = 0;
  for (const pt of points) {
    totalTokensUsed += pt.tokensUsed;
    totalCostUsd += pt.costUsd;
  }

  const resolvedRuntimeKey = options.runtimeKey ?? filtered.find((e) => e.runtimeKey)?.runtimeKey ?? null;
  const resolvedTenantScope =
    options.tenantScope ?? filtered.find((e) => e.tenantScope)?.tenantScope ?? null;
  const resolvedAppVersion = options.appVersion ?? filtered.find((e) => e.appVersion)?.appVersion ?? null;

  return {
    runtimeKey: resolvedRuntimeKey,
    ...(resolvedTenantScope !== null ? { tenantScope: resolvedTenantScope } : {}),
    appVersion: resolvedAppVersion,
    points,
    summary: {
      diagScore: diagSummary,
      regressionScore: regSummary,
      holdoutScore: holdoutSummary,
      toolErrorRate: toolErrSummary,
      avgSteps: avgStepsSummary,
      promptChars: promptCharsSummary,
      totalTokensUsed,
      totalCostUsd
    }
  };
}

/**
 * 从 `CheckpointSeriesState` 提取三线（诊断/回归/Holdout）及辅助监控折线序列。
 * 保留所有 `null` 断点，供 ECharts / 图表层按断点渲染，严禁将未评分项转为 `0`。
 */
export function buildConvergenceSeriesLines(
  series: CheckpointSeriesState
): ConvergenceSeriesLines {
  return {
    labels: series.points.map((p) => p.label),
    diagScore: series.points.map((p) => p.diagScore),
    regressionScore: series.points.map((p) => p.regressionScore),
    holdoutScore: series.points.map((p) => p.holdoutScore),
    toolErrorRate: series.points.map((p) => p.toolErrorRate),
    avgSteps: series.points.map((p) => p.avgSteps),
    promptChars: series.points.map((p) => p.promptChars),
    gradedCounts: {
      diagScore: series.summary.diagScore.count,
      regressionScore: series.summary.regressionScore.count,
      holdoutScore: series.summary.holdoutScore.count,
      toolErrorRate: series.summary.toolErrorRate.count,
      avgSteps: series.summary.avgSteps.count,
      promptChars: series.summary.promptChars.count
    }
  };
}

/**
 * 过拟合嫌疑判定阈值配置。
 */
export interface OverfitDetectionOptions {
  /** 诊断集显著上升阈值（默认 0.01）。 */
  readonly minDiagGain?: number;
  /** 回归集退化判定阈值（默认 0.01）。 */
  readonly minRegressionDrop?: number;
  /** Holdout 相对基线退化判定阈值（默认 0.03）。 */
  readonly minHoldoutDrop?: number;
  /** 最新已评点 `diag - holdout` 过拟合差距阈值（默认 0.15）。 */
  readonly maxDiagHoldoutGap?: number;
}

/**
 * 纯判定函数：检测演进收敛序列是否存在过拟合嫌疑。
 * 严格跳过未评分（`null`）指标，严禁将缺失值视为 `0`；满足任一条件返回 `true`：
 * 1. `diagScore` 上升（`delta >= minDiagGain`）且 `regressionScore` 下降（`delta <= -minRegressionDrop`）；
 * 2. `holdoutScore` 相对首值基线出现退化（`delta <= -minHoldoutDrop`）；
 * 3. 最新同时具备 `diagScore` 与 `holdoutScore` 的已评点满足 `diagScore - holdoutScore >= maxDiagHoldoutGap`。
 */
export function detectOverfitSuspected(
  input: CheckpointSeriesState | readonly CheckpointConvergencePoint[],
  options: OverfitDetectionOptions = {}
): boolean {
  const minDiagGain = options.minDiagGain ?? 0.01;
  const minRegressionDrop = options.minRegressionDrop ?? 0.01;
  const minHoldoutDrop = options.minHoldoutDrop ?? 0.03;
  const maxDiagHoldoutGap = options.maxDiagHoldoutGap ?? 0.15;

  const points = Array.isArray(input) ? input : (input as CheckpointSeriesState).points;
  const diagSummary = Array.isArray(input)
    ? summarizeMetric(points.map((p) => p.diagScore))
    : (input as CheckpointSeriesState).summary.diagScore;
  const regSummary = Array.isArray(input)
    ? summarizeMetric(points.map((p) => p.regressionScore))
    : (input as CheckpointSeriesState).summary.regressionScore;
  const holdoutSummary = Array.isArray(input)
    ? summarizeMetric(points.map((p) => p.holdoutScore))
    : (input as CheckpointSeriesState).summary.holdoutScore;

  // 条件 1：诊断集上升但回归集退化
  if (
    diagSummary.delta !== null &&
    regSummary.delta !== null &&
    diagSummary.delta >= minDiagGain &&
    regSummary.delta <= -minRegressionDrop
  ) {
    return true;
  }

  // 条件 2：Holdout 相对基线退化
  if (holdoutSummary.delta !== null && holdoutSummary.delta <= -minHoldoutDrop) {
    return true;
  }

  // 条件 3：最新双评点中 Holdout 显著低于诊断集（附带 IEEE 754 容差并校验非负有限阈值）
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const pt = points[i];
    if (pt && pt.diagScore !== null && pt.holdoutScore !== null) {
      if (isOverfitGapReached(pt.diagScore, pt.holdoutScore, maxDiagHoldoutGap)) {
        return true;
      }
      break;
    }
  }

  return false;
}

/** 默认过拟合判定差距阈值：`diagScore - holdoutScore >= 0.15`。 */
export const DEFAULT_OVERFIT_GAP_THRESHOLD = 0.15;

/**
 * 单个演进运行点的过拟合风险告警明细。
 */
export interface OverfitWarningItem {
  readonly index: number;
  readonly label: string;
  readonly evolveRunId: string;
  readonly diagScore: number;
  readonly holdoutScore: number;
  readonly gap: number;
  readonly reason: string;
}

/**
 * 提取 `checkpointSha` / `contentSha256` 短指纹（默认 8 位，最少 4 位；缺失或空值返回 `fallback`，默认 `"unknown"`）。
 */
export function formatShortSha(
  sha: string | null | undefined,
  length = 8,
  fallback = "unknown"
): string {
  if (typeof sha !== "string") {
    return fallback;
  }
  const cleaned = sha.trim().replace(/^sha256:/i, "");
  if (!cleaned) {
    return fallback;
  }
  const normalizedLen = Number.isFinite(length) ? Math.floor(length) : 8;
  return cleaned.slice(0, Math.max(4, normalizedLen));
}

/**
 * 检测三线收敛序列中的逐点过拟合警示明细：
 * 仅在 `threshold` 为非负有限数、`diagScore` 与 `holdoutScore` 均为非负已评值
 * 且 `diagScore - holdoutScore + 1e-9 >= threshold` 时产出告警。
 */
export function detectOverfitWarnings(
  input: CheckpointSeriesState | readonly CheckpointConvergencePoint[],
  threshold = DEFAULT_OVERFIT_GAP_THRESHOLD
): OverfitWarningItem[] {
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0) {
    return [];
  }
  const points = Array.isArray(input) ? input : (input as CheckpointSeriesState).points;
  const warnings: OverfitWarningItem[] = [];
  for (const pt of points) {
    if (pt.diagScore === null || pt.holdoutScore === null) {
      continue;
    }
    if (!isOverfitGapReached(pt.diagScore, pt.holdoutScore, threshold)) {
      continue;
    }
    const gap = pt.diagScore - pt.holdoutScore;
    warnings.push({
      index: pt.index,
      label: pt.label,
      evolveRunId: pt.evolveRunId,
      diagScore: pt.diagScore,
      holdoutScore: pt.holdoutScore,
      gap,
      reason: `诊断集 (${pt.diagScore.toFixed(3)}) 高出留出集 (${pt.holdoutScore.toFixed(3)}) 达 +${gap.toFixed(3)}，疑似过拟合`
    });
  }
  return warnings;
}
