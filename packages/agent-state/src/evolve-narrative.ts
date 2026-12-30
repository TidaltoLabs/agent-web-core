import {
  toNullableNonNegativeFinite,
  toNullableNonNegativeInt,
  toNullableUnitInterval
} from "./checkpoint-series.js";
import {
  parseEvolveReplayStats,
  type EvalCandidateSource,
  type EvalReportDiagnosticsView,
  type EvalSetName,
  type EvalSnapshotDiagnosticsView,
  type EvolveFailureSummaryItem,
  type EvolveReplayStatsView,
  type EvolveRunDiagnosticsView,
  type EvolveTokenBreakdownView
} from "./evolve-diagnostics.js";
import { isPlainRecord } from "./turn-clone.js";

/**
 * 演进任务终态/过程态的纯结构化归类标识（零 UI 文案/颜色）。
 */
export type EvolveNarrativeOutcomeCategory =
  | "promoted"
  | "awaiting_review"
  | "kept_base_overfit"
  | "kept_base_gate_rejected"
  | "kept_base_no_candidate"
  | "budget_exceeded"
  | "failed"
  | "cancelled"
  | "in_progress"
  | "unknown";

/**
 * 离线录播回放安全证明状态（零 UI 文案/颜色）。
 */
export type EvolveReplaySafetyStatus =
  | "verified_zero_real_calls"
  | "partial_replay_zero_real_calls"
  | "real_calls_detected"
  | "unrecorded";

/**
 * 推理 Token 占比计算分母口径。
 */
export type EvolveReasoningRatioBasis = "completion" | "total" | null;

/**
 * 单个评测集合的基线/候选得分与差值事实（严守 `null != 0`）。
 */
export interface EvolveNarrativeDeltaItem {
  readonly baseline: number | null;
  readonly candidate: number | null;
  readonly delta: number | null;
}

/**
 * 三集（`diag` / `regression` / `holdout`）得分对比差值集合。
 */
export interface EvolveNarrativeDeltaSet {
  readonly diag: EvolveNarrativeDeltaItem;
  readonly regression: EvolveNarrativeDeltaItem;
  readonly holdout: EvolveNarrativeDeltaItem;
}

/**
 * 离线录播回放安全证明结构化事实。
 */
export interface EvolveNarrativeReplaySafety {
  readonly status: EvolveReplaySafetyStatus;
  readonly hits: number | null;
  readonly misses: number | null;
  readonly hitRate: number | null;
  readonly realHandlerCalls: number | null;
}

/**
 * Token 与成本消耗结构化事实（严守非有限/负分母安全返回 `null`）。
 */
export interface EvolveNarrativeTokenUsage {
  readonly totalTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly reasoningRatio: number | null;
  readonly reasoningRatioBasis: EvolveReasoningRatioBasis;
  readonly highReasoningShare: boolean;
  readonly costUsd: number | null;
}

/**
 * 演进结果纯结构化摘要事实对象（严禁包含任何硬编码 UI 中英文文案）。
 */
export interface EvolveNarrativeFacts {
  readonly outcomeCategory: EvolveNarrativeOutcomeCategory;
  readonly stage: string | null;
  readonly gatePassed: boolean | null;
  readonly overfitSuspected: boolean | null;
  readonly candidateSource: EvalCandidateSource;
  readonly deltas: EvolveNarrativeDeltaSet;
  readonly outcomeDimensions: readonly string[];
  readonly topFailures: readonly EvolveFailureSummaryItem[];
  readonly totalFailureCount: number;
  readonly replaySafety: EvolveNarrativeReplaySafety;
  readonly tokenUsage: EvolveNarrativeTokenUsage;
  /** 从 `runView.startedAt` 与 `runView.finishedAt` 计算的演进总耗时毫秒数（缺失或非法时严格为 `null`）。 */
  readonly durationMs: number | null;
}

/**
 * `buildEvolveNarrativeFacts` 可选配置。
 */
export interface BuildEvolveNarrativeFactsOptions {
  /** `topFailures` 最多保留的失败码条数（默认 `3`；非法或负数回退至默认 `3`）。 */
  readonly topFailureLimit?: number;
  /** 判定 `highReasoningShare` 的推理占比阈值（默认 `0.5`；非法或负阈值安全返回 `false`）。 */
  readonly highReasoningRatioThreshold?: number;
}

const EVAL_SET_NAMES: readonly EvalSetName[] = ["diag", "regression", "holdout"];
const IN_PROGRESS_STAGES = new Set([
  "collecting",
  "diagnosing",
  "probing",
  "composing",
  "eval_gating"
]);
const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty"
]);
const DEFAULT_TOP_FAILURE_LIMIT = 3;
const DEFAULT_HIGH_REASONING_RATIO_THRESHOLD = 0.5;

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isRunDiagnosticsView(
  input: EvolveRunDiagnosticsView | EvalReportDiagnosticsView
): input is EvolveRunDiagnosticsView {
  return (
    Object.hasOwn(input, "evolveRunId") ||
    Object.hasOwn(input, "stage") ||
    Object.hasOwn(input, "evalDiagnostics")
  );
}

function sanitizeTopFailureLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
    return DEFAULT_TOP_FAILURE_LIMIT;
  }
  return Math.floor(limit);
}

function buildDeltaItem(
  baselineRaw: unknown,
  candidateRaw: unknown
): EvolveNarrativeDeltaItem {
  const baseline = toNullableUnitInterval(baselineRaw);
  const candidate = toNullableUnitInterval(candidateRaw);
  if (baseline === null || candidate === null) {
    return { baseline, candidate, delta: null };
  }
  const diff = candidate - baseline;
  return {
    baseline,
    candidate,
    delta: diff === 0 ? 0 : diff
  };
}

/**
 * 读取候选集通过率：一旦 `candidate[setName]` 快照存在即锁定其 `passRate`（显式 `null` 不穿透回落）。
 */
function pickCandidateSetPassRate(
  candidate: EvalSnapshotDiagnosticsView | null,
  evalView: EvalReportDiagnosticsView | null,
  setName: EvalSetName,
  evalScoreFallback: number | null | undefined,
  runScoreFallback: number | null | undefined
): unknown {
  const candSet = candidate ? candidate[setName] : null;
  if (isPlainRecord(candSet)) {
    return candSet.passRate;
  }
  const evalSet = evalView ? evalView[setName] : null;
  if (isPlainRecord(evalSet)) {
    return evalSet.passRate;
  }
  return evalScoreFallback ?? runScoreFallback ?? null;
}

function resolveOutcomeCategory(
  stage: string | null,
  gatePassed: boolean | null,
  overfitSuspected: boolean | null,
  hasCandidate: boolean,
  decision: string | null = null
): EvolveNarrativeOutcomeCategory {
  if (stage === "promoted") {
    return "promoted";
  }
  if (stage === "awaiting_review") {
    return "awaiting_review";
  }
  if (stage === "budget_exceeded") {
    return "budget_exceeded";
  }
  if (stage === "failed") {
    return "failed";
  }
  if (stage === "cancelled") {
    return "cancelled";
  }
  if (stage !== null && IN_PROGRESS_STAGES.has(stage)) {
    return "in_progress";
  }
  if (stage === "rejected") {
    if (overfitSuspected === true) {
      return "kept_base_overfit";
    }
    if (gatePassed === false) {
      return "kept_base_gate_rejected";
    }
    if (!hasCandidate) {
      return "kept_base_no_candidate";
    }
    return "kept_base_gate_rejected";
  }
  if (stage === null) {
    if (overfitSuspected === true) {
      return "kept_base_overfit";
    }
    if (gatePassed === false) {
      return "kept_base_gate_rejected";
    }
    if (gatePassed === true || decision === "PROMOTE_CANDIDATE") {
      return "awaiting_review";
    }
    return "unknown";
  }
  return "unknown";
}

/**
 * 当顶层未提供 `replayStats` 时，从 `outcomes[*].replayStats` 保守聚合回放安全统计（严守 Fail-Closed）。
 */
function aggregateOutcomeReplayStats(
  evalView: EvalReportDiagnosticsView | null
): EvolveReplayStatsView | null {
  if (!evalView || !Array.isArray(evalView.outcomes)) {
    return null;
  }
  const items: EvolveReplayStatsView[] = [];
  let missingOutcomeCount = 0;
  for (const outcome of evalView.outcomes) {
    if (!isPlainRecord(outcome)) {
      continue;
    }
    const rawRs = outcome.replayStats;
    const rs = parseEvolveReplayStats(rawRs, { acceptSnakeCase: true });
    if (rs === null) {
      missingOutcomeCount += 1;
      continue;
    }
    items.push(rs);
  }
  if (items.length === 0) {
    return null;
  }
  if (items.length === 1 && missingOutcomeCount === 0) {
    return items[0] ?? null;
  }

  let realHandlerCallsSum = 0;
  let allRealCallsKnownZero = missingOutcomeCount === 0;
  let anyRealCallsPositive = false;

  let hitsSum = 0;
  let hasHits = false;
  let missesSum = 0;
  let hasMisses = false;
  let allHaveHitsAndMisses = missingOutcomeCount === 0;
  let minHitRate: number | null = null;

  for (const item of items) {
    const rhc = toNullableNonNegativeInt(item.realHandlerCalls);
    if (rhc === null) {
      allRealCallsKnownZero = false;
    } else if (rhc > 0) {
      anyRealCallsPositive = true;
      allRealCallsKnownZero = false;
      realHandlerCallsSum += rhc;
    }

    const h = toNullableNonNegativeInt(item.hits);
    const m = toNullableNonNegativeInt(item.misses);
    if (h !== null) {
      hasHits = true;
      hitsSum += h;
    }
    if (m !== null) {
      hasMisses = true;
      missesSum += m;
    }
    if (h === null || m === null) {
      allHaveHitsAndMisses = false;
    }
    const hr = toNullableUnitInterval(item.hitRate);
    if (hr !== null) {
      minHitRate = minHitRate === null ? hr : Math.min(minHitRate, hr);
    }
  }

  const realHandlerCalls = anyRealCallsPositive
    ? realHandlerCallsSum
    : allRealCallsKnownZero
      ? 0
      : null;
  const hits = hasHits ? hitsSum : null;
  const misses = hasMisses ? missesSum : null;
  const denom = hitsSum + missesSum;
  let hitRate: number | null;
  if (allHaveHitsAndMisses && denom > 0) {
    const computed = hitsSum / denom;
    hitRate = minHitRate !== null ? Math.min(computed, minHitRate) : computed;
  } else {
    hitRate = minHitRate;
  }

  return {
    hits,
    misses,
    hitRate,
    missedTools: null,
    realHandlerCalls,
    fixtureEntries: null,
    fixtureSha256: null,
    offlineOnly: null,
    onMiss: null,
    recordedCalls: null,
    skippedCalls: null,
    totalCalls: null,
    uniqueTools: null
  };
}

function collectOutcomeDimensions(
  evalView: EvalReportDiagnosticsView | null
): readonly string[] {
  if (!evalView || !Array.isArray(evalView.outcomes)) {
    return [];
  }
  const seen = new Set<string>();
  const dimensions: string[] = [];
  for (const outcome of evalView.outcomes) {
    if (!isPlainRecord(outcome) || typeof outcome.dimension !== "string") {
      continue;
    }
    const dim = outcome.dimension.trim();
    if (!dim || FORBIDDEN_KEYS.has(dim) || seen.has(dim)) {
      continue;
    }
    seen.add(dim);
    dimensions.push(dim);
  }
  return dimensions;
}

function aggregateTopFailures(
  evalView: EvalReportDiagnosticsView | null,
  topFailureLimit: number
): { topFailures: readonly EvolveFailureSummaryItem[]; totalFailureCount: number } {
  if (!evalView) {
    return { topFailures: [], totalFailureCount: 0 };
  }
  const hasCandidateSnapshot = isPlainRecord(evalView.candidate);
  const bucket = new Map<string, { count: number; sets: EvalSetName[] }>();
  let totalFailureCount = 0;

  for (const setName of EVAL_SET_NAMES) {
    const preferredSnapshot = hasCandidateSnapshot ? evalView.candidate : evalView.baseline;
    const setView =
      (isPlainRecord(preferredSnapshot) ? preferredSnapshot[setName] : null) ??
      evalView[setName] ??
      null;
    if (!isPlainRecord(setView) || !isPlainRecord(setView.failureBreakdown)) {
      continue;
    }
    for (const [rawCode, rawCount] of Object.entries(setView.failureBreakdown)) {
      const code = rawCode.trim();
      if (!code || FORBIDDEN_KEYS.has(code)) {
        continue;
      }
      const count = toNullableNonNegativeInt(rawCount);
      if (count === null || count <= 0) {
        continue;
      }
      totalFailureCount += count;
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

  const sorted = Array.from(bucket.entries())
    .map(([code, entry]) => ({
      code,
      count: entry.count,
      sets: entry.sets
    }))
    .sort((a, b) => b.count - a.count || compareAscii(a.code, b.code));

  return {
    topFailures: sorted.slice(0, topFailureLimit),
    totalFailureCount
  };
}

function buildReplaySafety(
  replayStats: EvolveReplayStatsView | null | undefined
): EvolveNarrativeReplaySafety {
  if (!isPlainRecord(replayStats)) {
    return {
      status: "unrecorded",
      hits: null,
      misses: null,
      hitRate: null,
      realHandlerCalls: null
    };
  }
  const hits = toNullableNonNegativeInt(replayStats.hits);
  const misses = toNullableNonNegativeInt(replayStats.misses);
  const hitRate = toNullableUnitInterval(replayStats.hitRate);
  const realHandlerCalls = toNullableNonNegativeInt(replayStats.realHandlerCalls);

  let status: EvolveReplaySafetyStatus;
  if (realHandlerCalls !== null && realHandlerCalls > 0) {
    status = "real_calls_detected";
  } else if (realHandlerCalls === 0) {
    const hasPartialMiss =
      (misses !== null && misses > 0) || (hitRate !== null && hitRate < 1);
    const hasFullProof =
      (misses === 0 && (hitRate === null || hitRate === 1)) || hitRate === 1;
    status =
      hasPartialMiss || !hasFullProof
        ? "partial_replay_zero_real_calls"
        : "verified_zero_real_calls";
  } else {
    status = "unrecorded";
  }

  return {
    status,
    hits,
    misses,
    hitRate,
    realHandlerCalls
  };
}

function buildTokenUsage(
  rawTotalTokens: unknown,
  rawCostUsd: unknown,
  tokenBreakdown: EvolveTokenBreakdownView | null | undefined,
  highReasoningThreshold: number
): EvolveNarrativeTokenUsage {
  const totalTokens = toNullableNonNegativeInt(rawTotalTokens);
  const costUsd = toNullableNonNegativeFinite(rawCostUsd);
  const breakdown = isPlainRecord(tokenBreakdown) ? tokenBreakdown : null;
  const completionTokens = breakdown ? toNullableNonNegativeInt(breakdown.completionTokens) : null;
  const reasoningTokens = breakdown ? toNullableNonNegativeInt(breakdown.reasoningTokens) : null;

  let reasoningRatio: number | null = null;
  let reasoningRatioBasis: EvolveReasoningRatioBasis = null;

  if (reasoningTokens !== null) {
    if (completionTokens !== null && completionTokens > 0) {
      const ratio = reasoningTokens / completionTokens;
      if (Number.isFinite(ratio) && ratio >= 0) {
        reasoningRatio = ratio;
        reasoningRatioBasis = "completion";
      }
    } else if (totalTokens !== null && totalTokens > 0) {
      const ratio = reasoningTokens / totalTokens;
      if (Number.isFinite(ratio) && ratio >= 0) {
        reasoningRatio = ratio;
        reasoningRatioBasis = "total";
      }
    }
  }

  const thresholdValid =
    typeof highReasoningThreshold === "number" &&
    Number.isFinite(highReasoningThreshold) &&
    highReasoningThreshold >= 0;
  const highReasoningShare =
    reasoningRatio !== null && thresholdValid && reasoningRatio >= highReasoningThreshold;

  return {
    totalTokens,
    reasoningTokens,
    reasoningRatio,
    reasoningRatioBasis,
    highReasoningShare,
    costUsd
  };
}

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|([+-])(\d{2}):(\d{2}))$/;

/**
 * 严格解析带显式时区的 ISO 8601 时间戳为 UTC 毫秒数：
 * - 强制要求完整日期时间与显式时区（`Z` 或 `[+-]HH:MM`），拒绝缺时区 naive ISO 与垃圾串（如 `"1"`）；
 * - 回读校验 UTC 日历分量，拒绝 V8 自动进位（如 `2026-02-30T10:00:00Z`）及非法时区偏移。
 */
function parseStrictIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  const match = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7];
  const ms = fracRaw ? Math.round(Number(`0.${fracRaw}`) * 1000) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second, 0));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day ||
    utcCheck.getUTCHours() !== hour ||
    utcCheck.getUTCMinutes() !== minute ||
    utcCheck.getUTCSeconds() !== second
  ) {
    return null;
  }

  let offsetMs = 0;
  if (match[9] !== undefined) {
    const tzSign = match[9] === "+" ? 1 : -1;
    const tzHour = Number(match[10]);
    const tzMinute = Number(match[11]);
    if (tzHour > 23 || tzMinute > 59) {
      return null;
    }
    offsetMs = tzSign * (tzHour * 60 + tzMinute) * 60_000;
  }

  const epochMs = utcCheck.getTime() + ms - offsetMs;
  return Number.isFinite(epochMs) ? epochMs : null;
}

function computeDurationMs(startedAt: unknown, finishedAt: unknown): number | null {
  const startedMs = parseStrictIsoTimestampMs(startedAt);
  const finishedMs = parseStrictIsoTimestampMs(finishedAt);
  if (startedMs === null || finishedMs === null || finishedMs < startedMs) {
    return null;
  }
  const elapsed = Math.round(finishedMs - startedMs);
  return elapsed === 0 ? 0 : elapsed;
}

/**
 * 纯函数：从 `EvolveRunDiagnosticsView` 或 `EvalReportDiagnosticsView` 构建纯结构化演进摘要事实。
 * 严禁包含任何硬编码 UI 中英文文案；严格区分 `null` 与 `0`，并对非法阈值、非有限数、负数与原型污染键安全防御。
 */
export function buildEvolveNarrativeFacts(
  input: EvolveRunDiagnosticsView | EvalReportDiagnosticsView | null | undefined,
  options: BuildEvolveNarrativeFactsOptions = {}
): EvolveNarrativeFacts {
  const topFailureLimit = sanitizeTopFailureLimit(options.topFailureLimit);
  const highReasoningThreshold =
    Object.hasOwn(options, "highReasoningRatioThreshold") &&
    options.highReasoningRatioThreshold !== undefined
      ? options.highReasoningRatioThreshold
      : DEFAULT_HIGH_REASONING_RATIO_THRESHOLD;

  if (!isPlainRecord(input)) {
    return {
      outcomeCategory: "unknown",
      stage: null,
      gatePassed: null,
      overfitSuspected: null,
      candidateSource: null,
      deltas: {
        diag: { baseline: null, candidate: null, delta: null },
        regression: { baseline: null, candidate: null, delta: null },
        holdout: { baseline: null, candidate: null, delta: null }
      },
      outcomeDimensions: [],
      topFailures: [],
      totalFailureCount: 0,
      replaySafety: buildReplaySafety(null),
      tokenUsage: buildTokenUsage(null, null, null, highReasoningThreshold),
      durationMs: null
    };
  }

  const typedInput = input as EvolveRunDiagnosticsView | EvalReportDiagnosticsView;
  const runView = isRunDiagnosticsView(typedInput) ? typedInput : null;
  const evalView = runView
    ? isPlainRecord(runView.evalDiagnostics)
      ? runView.evalDiagnostics
      : null
    : (typedInput as EvalReportDiagnosticsView);

  const stage =
    runView && typeof runView.stage === "string" && runView.stage.trim().length > 0
      ? runView.stage.trim().toLowerCase()
      : null;
  const gatePassed =
    typeof runView?.gatePassed === "boolean"
      ? runView.gatePassed
      : typeof evalView?.gatePassed === "boolean"
        ? evalView.gatePassed
        : null;
  const overfitSuspected =
    typeof runView?.overfitSuspected === "boolean"
      ? runView.overfitSuspected
      : typeof evalView?.overfitSuspected === "boolean"
        ? evalView.overfitSuspected
        : null;

  const hasResultCheckpoint =
    typeof runView?.resultCheckpointId === "string" &&
    runView.resultCheckpointId.trim().length > 0;
  const hasCandidate =
    isPlainRecord(evalView?.candidate) ||
    (Array.isArray(evalView?.outcomes) && evalView.outcomes.length > 0) ||
    hasResultCheckpoint;

  const baseline = isPlainRecord(evalView?.baseline) ? evalView.baseline : null;
  const candidate = isPlainRecord(evalView?.candidate) ? evalView.candidate : null;
  const scores = runView && isPlainRecord(runView.scores) ? runView.scores : null;

  const deltas: EvolveNarrativeDeltaSet = {
    diag: buildDeltaItem(
      baseline?.diag?.passRate,
      pickCandidateSetPassRate(candidate, evalView, "diag", evalView?.diagScore, scores?.diag)
    ),
    regression: buildDeltaItem(
      baseline?.regression?.passRate,
      pickCandidateSetPassRate(
        candidate,
        evalView,
        "regression",
        evalView?.regressionScore,
        scores?.regression
      )
    ),
    holdout: buildDeltaItem(
      baseline?.holdout?.passRate,
      pickCandidateSetPassRate(
        candidate,
        evalView,
        "holdout",
        evalView?.holdoutScore,
        scores?.holdout
      )
    )
  };

  const { topFailures, totalFailureCount } = aggregateTopFailures(evalView, topFailureLimit);

  const replaySource =
    runView?.replayStats ?? evalView?.replayStats ?? aggregateOutcomeReplayStats(evalView);
  const rawDecision = isPlainRecord(evalView)
    ? (evalView as Readonly<Record<string, unknown>>).decision
    : null;
  const decision =
    typeof rawDecision === "string" && rawDecision.trim().length > 0
      ? rawDecision.trim()
      : null;
  const tokenBreakdownSource = runView?.tokenBreakdown ?? evalView?.tokenBreakdown ?? null;
  const totalTokensSource = runView?.tokensUsed ?? evalView?.tokensUsed ?? null;
  const costUsdSource = runView?.costUsd ?? evalView?.costUsd ?? null;

  return {
    outcomeCategory: resolveOutcomeCategory(
      stage,
      gatePassed,
      overfitSuspected,
      hasCandidate,
      decision
    ),
    stage,
    gatePassed,
    overfitSuspected,
    candidateSource: evalView?.candidateSource ?? null,
    deltas,
    outcomeDimensions: collectOutcomeDimensions(evalView),
    topFailures,
    totalFailureCount,
    replaySafety: buildReplaySafety(replaySource),
    tokenUsage: buildTokenUsage(
      totalTokensSource,
      costUsdSource,
      tokenBreakdownSource,
      highReasoningThreshold
    ),
    durationMs: runView ? computeDurationMs(runView.startedAt, runView.finishedAt) : null
  };
}
