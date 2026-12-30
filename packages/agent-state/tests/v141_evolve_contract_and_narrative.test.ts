import { describe, expect, it } from "vitest";
import {
  buildEvolveNarrativeFacts,
  flattenThreeSetDiagnostics,
  formatShortSha,
  parseEvalReportDiagnostics,
  parseEvolveReplayStats,
  parseEvolveRunDiagnostics,
  type EvolveNarrativeOutcomeCategory,
  type EvolveRunDiagnosticsView
} from "../src/index.js";

describe("V1.4.1 · F1 契约收紧", () => {
  describe("parseEvolveReplayStats 契约与 hitRate [0, 1] 边界", () => {
    it("全空对象与越界/非法 hit_rate 返回 null", () => {
      expect(parseEvolveReplayStats({})).toBeNull();
      expect(parseEvolveReplayStats({ hit_rate: 1.5 })).toBeNull();
      expect(parseEvolveReplayStats({ hit_rate: -0.2 })).toBeNull();
      expect(parseEvolveReplayStats({ hitRate: Number.NaN })).toBeNull();
      expect(parseEvolveReplayStats({ hitRate: Number.POSITIVE_INFINITY })).toBeNull();
      expect(parseEvolveReplayStats({ hitRate: Number.NEGATIVE_INFINITY })).toBeNull();
      expect(parseEvolveReplayStats({ hitRate: 1.0001 })).toBeNull();
      expect(parseEvolveReplayStats({ hitRate: -0.0001 })).toBeNull();
      expect(parseEvolveReplayStats({ unknown_field: 123 })).toBeNull();
    });

    it("部分有效对象保留合法字段，未传字段严格保持 null 不伪造 0", () => {
      expect(
        parseEvolveReplayStats({
          fixture_entries: 5,
          real_handler_calls: 0
        })
      ).toEqual({
        hits: null,
        misses: null,
        hitRate: null,
        missedTools: null,
        realHandlerCalls: 0,
        fixtureEntries: 5,
        fixtureSha256: null,
        offlineOnly: null,
        onMiss: null,
        recordedCalls: null,
        skippedCalls: null,
        totalCalls: null,
        uniqueTools: null
      });
    });

    it("显式传入数组形态 missed_tools: [] 视为有效对象", () => {
      const parsed = parseEvolveReplayStats({ missed_tools: [] });
      expect(parsed).not.toBeNull();
      expect(parsed?.missedTools).toEqual([]);
      expect(parsed?.hits).toBeNull();
      expect(parsed?.misses).toBeNull();
      expect(parsed?.hitRate).toBeNull();
      expect(parsed?.realHandlerCalls).toBeNull();
    });

    it("部分有效对象中的越界 hit_rate 归为 null 而不丢弃其余合法字段", () => {
      const parsed = parseEvolveReplayStats({
        hits: 3,
        misses: 1,
        hit_rate: 1.5
      });
      expect(parsed).toMatchObject({
        hits: 3,
        misses: 1,
        hitRate: null
      });
      expect(parseEvolveReplayStats({ hit_rate: 0 })?.hitRate).toBe(0);
      expect(parseEvolveReplayStats({ hit_rate: 1 })?.hitRate).toBe(1);
    });
  });

  describe("flattenThreeSetDiagnostics 零计数过滤", () => {
    it("默认过滤 count <= 0 的失败码行，includeZeroCounts: true 时保留", () => {
      const evalView = parseEvalReportDiagnostics({
        diag: {
          failure_breakdown: {
            timeout: 2,
            zero_code: 0,
            alpha_err: 1
          },
          sample_notes: [{ case_id: "c1", passed: false, stage: "eval", reason: "timeout" }]
        },
        regression: {
          failure_breakdown: {
            only_zero: 0
          }
        }
      });

      const defaultRows = flattenThreeSetDiagnostics(evalView);
      expect(defaultRows).toEqual([
        { kind: "failure_breakdown", setName: "diag", code: "timeout", count: 2 },
        { kind: "failure_breakdown", setName: "diag", code: "alpha_err", count: 1 },
        { kind: "sample_note", setName: "diag", caseId: "c1", passed: false, stage: "eval", reason: "timeout" }
      ]);

      const withZeroRows = flattenThreeSetDiagnostics(evalView, { includeZeroCounts: true });
      expect(withZeroRows).toEqual([
        { kind: "failure_breakdown", setName: "diag", code: "timeout", count: 2 },
        { kind: "failure_breakdown", setName: "diag", code: "alpha_err", count: 1 },
        { kind: "failure_breakdown", setName: "diag", code: "zero_code", count: 0 },
        { kind: "sample_note", setName: "diag", caseId: "c1", passed: false, stage: "eval", reason: "timeout" },
        { kind: "failure_breakdown", setName: "regression", code: "only_zero", count: 0 }
      ]);
    });
  });

  describe("formatShortSha 自定义 fallback", () => {
    it("支持第 3 参数 fallback，并保持 1/2 参调用完全兼容", () => {
      expect(formatShortSha(null, 8, "-")).toBe("-");
      expect(formatShortSha(undefined, 8, "N/A")).toBe("N/A");
      expect(formatShortSha("   ", 8, "-")).toBe("-");
      expect(formatShortSha("sha256:   ", 8, "-")).toBe("-");
      expect(formatShortSha("sha256:abcdef0123456789", 6, "-")).toBe("abcdef");
      expect(formatShortSha(null)).toBe("unknown");
      expect(formatShortSha("sha256:abcdef0123456789")).toBe("abcdef01");
      expect(formatShortSha("sha256:abcdef0123456789", 6)).toBe("abcdef");
    });
  });
});

describe("V1.4.1 · F6 buildEvolveNarrativeFacts 纯数据结构摘要构建器", () => {
  it("非法/空输入返回安全默认结构，无崩溃", () => {
    for (const bad of [null, undefined, "bad", 42, [], new Date()]) {
      const facts = buildEvolveNarrativeFacts(bad as unknown as EvolveRunDiagnosticsView);
      expect(facts).toEqual({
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
        replaySafety: {
          status: "unrecorded",
          hits: null,
          misses: null,
          hitRate: null,
          realHandlerCalls: null
        },
        tokenUsage: {
          totalTokens: null,
          reasoningTokens: null,
          reasoningRatio: null,
          reasoningRatioBasis: null,
          highReasoningShare: false,
          costUsd: null
        },
        durationMs: null
      });
    }
  });

  it("完整覆盖全部 10 类 outcomeCategory", () => {
    const cases: Array<{
      label: string;
      input: EvolveRunDiagnosticsView | ReturnType<typeof parseEvalReportDiagnostics>;
      expected: EvolveNarrativeOutcomeCategory;
    }> = [
      {
        label: "promoted",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r1", stage: "promoted" }),
        expected: "promoted"
      },
      {
        label: "awaiting_review",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r2", stage: "awaiting_review" }),
        expected: "awaiting_review"
      },
      {
        label: "kept_base_overfit",
        input: parseEvolveRunDiagnostics({
          evolveRunId: "r3",
          stage: "rejected",
          overfitSuspected: true
        }),
        expected: "kept_base_overfit"
      },
      {
        label: "kept_base_gate_rejected (gatePassed=false)",
        input: parseEvolveRunDiagnostics({
          evolveRunId: "r4",
          stage: "rejected",
          evalSummary: { gatePassed: false }
        }),
        expected: "kept_base_gate_rejected"
      },
      {
        label: "kept_base_gate_rejected (rejected with candidate)",
        input: parseEvolveRunDiagnostics({
          evolveRunId: "r4b",
          stage: "rejected",
          resultCheckpointId: "ckpt_cand"
        }),
        expected: "kept_base_gate_rejected"
      },
      {
        label: "kept_base_no_candidate",
        input: parseEvolveRunDiagnostics({
          evolveRunId: "r5",
          stage: "rejected"
        }),
        expected: "kept_base_no_candidate"
      },
      {
        label: "budget_exceeded",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r6", stage: "budget_exceeded" }),
        expected: "budget_exceeded"
      },
      {
        label: "failed",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r7", stage: "failed" }),
        expected: "failed"
      },
      {
        label: "cancelled",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r8", stage: "cancelled" }),
        expected: "cancelled"
      },
      {
        label: "in_progress (probing)",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r9", stage: "probing" }),
        expected: "in_progress"
      },
      {
        label: "in_progress (eval_gating)",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r9b", stage: "eval_gating" }),
        expected: "in_progress"
      },
      {
        label: "unknown stage",
        input: parseEvolveRunDiagnostics({ evolveRunId: "r10", stage: "custom_unknown" }),
        expected: "unknown"
      },
      {
        label: "report-only overfit",
        input: parseEvalReportDiagnostics({ gate_verdict: { passed: false, overfit_suspected: true } }),
        expected: "kept_base_overfit"
      },
      {
        label: "report-only gate rejected",
        input: parseEvalReportDiagnostics({ gate_verdict: { passed: false } }),
        expected: "kept_base_gate_rejected"
      },
      {
        label: "report-only gate passed",
        input: parseEvalReportDiagnostics({ gate_verdict: { passed: true } }),
        expected: "awaiting_review"
      },
      {
        label: "report-only no verdict",
        input: parseEvalReportDiagnostics({}),
        expected: "unknown"
      }
    ];

    for (const tc of cases) {
      expect(buildEvolveNarrativeFacts(tc.input).outcomeCategory, tc.label).toBe(tc.expected);
    }
  });

  it("deltas 严守 null != 0；同时支持 EvalReportDiagnosticsView 与 EvolveRunDiagnosticsView", () => {
    const report = parseEvalReportDiagnostics({
      baseline: {
        diag: { pass_rate: 0.6 },
        regression: { pass_rate: 0.8 },
        holdout: { pass_rate: null }
      },
      best_candidate: {
        diag: { pass_rate: 0.85 },
        regression: { pass_rate: 0.8 },
        holdout: { pass_rate: 0.7 }
      },
      outcomes: [
        { dimension: "INV", status: "accepted" },
        { dimension: " DOM ", status: "rejected" },
        { dimension: "INV", status: "accepted" },
        { dimension: "__proto__", status: "bad" },
        { dimension: "constructor", status: "bad" },
        { dimension: "prototype", status: "bad" }
      ]
    });

    const facts = buildEvolveNarrativeFacts(report);
    expect(facts.candidateSource).toBe("best_candidate");
    expect(facts.deltas.diag.baseline).toBe(0.6);
    expect(facts.deltas.diag.candidate).toBe(0.85);
    expect(facts.deltas.diag.delta).toBeCloseTo(0.25, 10);
    expect(facts.deltas.regression).toEqual({ baseline: 0.8, candidate: 0.8, delta: 0 });
    expect(facts.deltas.holdout).toEqual({ baseline: null, candidate: 0.7, delta: null });
    expect(facts.outcomeDimensions).toEqual(["INV", "DOM"]);
  });

  it("topFailures 聚合 candidate ?? baseline 有效 count > 0，按降序+字典序截取并防原型污染", () => {
    const withCandidate = parseEvalReportDiagnostics({
      baseline: {
        diag: { failure_breakdown: { base_only: 99 } }
      },
      candidate: {
        diag: {
          failure_breakdown: {
            timeout: 2,
            zero_ignored: 0,
            beta_err: 2,
            alpha_err: 2,
            "__proto__": 10,
            constructor: 5,
            prototype: 4
          }
        },
        holdout: {
          failure_breakdown: {
            timeout: 3,
            delta_err: 1
          }
        }
      }
    });

    const candFacts = buildEvolveNarrativeFacts(withCandidate);
    expect(candFacts.totalFailureCount).toBe(10);
    expect(candFacts.topFailures).toEqual([
      { code: "timeout", count: 5, sets: ["diag", "holdout"] },
      { code: "alpha_err", count: 2, sets: ["diag"] },
      { code: "beta_err", count: 2, sets: ["diag"] }
    ]);

    const limitedFacts = buildEvolveNarrativeFacts(withCandidate, { topFailureLimit: 2 });
    expect(limitedFacts.topFailures).toHaveLength(2);
    expect(limitedFacts.totalFailureCount).toBe(10);

    const zeroLimitFacts = buildEvolveNarrativeFacts(withCandidate, { topFailureLimit: 0 });
    expect(zeroLimitFacts.topFailures).toEqual([]);
    expect(zeroLimitFacts.totalFailureCount).toBe(10);

    const badLimitFacts = buildEvolveNarrativeFacts(withCandidate, { topFailureLimit: -5 });
    expect(badLimitFacts.topFailures).toHaveLength(3);

    // 无 candidate 时回落至 baseline
    const baselineOnly = parseEvalReportDiagnostics({
      baseline: {
        diag: { failure_breakdown: { base_err: 4, zero_skip: 0 } }
      }
    });
    const baseFacts = buildEvolveNarrativeFacts(baselineOnly);
    expect(baseFacts.totalFailureCount).toBe(4);
    expect(baseFacts.topFailures).toEqual([{ code: "base_err", count: 4, sets: ["diag"] }]);
  });

  it("replaySafety 覆盖全部 4 种状态并严格 Fail-Closed", () => {
    const mkRun = (replayStats: Record<string, unknown> | null) =>
      parseEvolveRunDiagnostics({
        evolveRunId: "rp",
        stage: "promoted",
        evalSummary: replayStats ? { replay_stats: replayStats } : {}
      });

    expect(buildEvolveNarrativeFacts(mkRun(null)).replaySafety.status).toBe("unrecorded");
    expect(
      buildEvolveNarrativeFacts(mkRun({ hits: 10, misses: 0, hit_rate: 1 })).replaySafety.status
    ).toBe("unrecorded");
    expect(
      buildEvolveNarrativeFacts(
        mkRun({ hits: 10, misses: 0, hit_rate: 1, real_handler_calls: 0 })
      ).replaySafety
    ).toEqual({
      status: "verified_zero_real_calls",
      hits: 10,
      misses: 0,
      hitRate: 1,
      realHandlerCalls: 0
    });
    expect(
      buildEvolveNarrativeFacts(
        mkRun({ hits: 8, misses: 2, hit_rate: 0.8, real_handler_calls: 0 })
      ).replaySafety.status
    ).toBe("partial_replay_zero_real_calls");
    expect(
      buildEvolveNarrativeFacts(
        mkRun({ fixture_entries: 5, real_handler_calls: 0 })
      ).replaySafety.status
    ).toBe("partial_replay_zero_real_calls");
    expect(
      buildEvolveNarrativeFacts(
        mkRun({ hits: 5, misses: 0, hit_rate: 1, real_handler_calls: 2 })
      ).replaySafety.status
    ).toBe("real_calls_detected");
  });

  it("tokenUsage 计算 completion/total 口径占比并防御零/负/非有限分母与非法阈值", () => {
    // 优先 completion 口径
    const completionRun = parseEvolveRunDiagnostics({
      evolveRunId: "tk1",
      stage: "promoted",
      tokensUsed: 1000,
      costUsd: 0.25,
      evalSummary: {
        token_breakdown: {
          prompt_tokens: 600,
          completion_tokens: 400,
          reasoning_tokens: 240
        }
      }
    });
    expect(buildEvolveNarrativeFacts(completionRun).tokenUsage).toEqual({
      totalTokens: 1000,
      reasoningTokens: 240,
      reasoningRatio: 0.6,
      reasoningRatioBasis: "completion",
      highReasoningShare: true,
      costUsd: 0.25
    });

    // 自定义阈值与非法/负阈值拒绝
    expect(
      buildEvolveNarrativeFacts(completionRun, { highReasoningRatioThreshold: 0.7 }).tokenUsage
        .highReasoningShare
    ).toBe(false);
    expect(
      buildEvolveNarrativeFacts(completionRun, { highReasoningRatioThreshold: -0.1 }).tokenUsage
        .highReasoningShare
    ).toBe(false);
    expect(
      buildEvolveNarrativeFacts(completionRun, { highReasoningRatioThreshold: Number.NaN })
        .tokenUsage.highReasoningShare
    ).toBe(false);
    expect(
      buildEvolveNarrativeFacts(completionRun, {
        highReasoningRatioThreshold: Number.POSITIVE_INFINITY
      }).tokenUsage.highReasoningShare
    ).toBe(false);

    // completion 缺失或为 0 时回落 total 口径
    const totalFallbackRun = parseEvolveRunDiagnostics({
      evolveRunId: "tk2",
      stage: "promoted",
      tokensUsed: 1000,
      evalSummary: {
        token_breakdown: {
          completion_tokens: 0,
          reasoning_tokens: 500
        }
      }
    });
    expect(buildEvolveNarrativeFacts(totalFallbackRun).tokenUsage).toEqual({
      totalTokens: 1000,
      reasoningTokens: 500,
      reasoningRatio: 0.5,
      reasoningRatioBasis: "total",
      highReasoningShare: true,
      costUsd: null
    });

    // 非有限/负/零分母安全返回 null
    const badDenominator: EvolveRunDiagnosticsView = {
      ...totalFallbackRun,
      tokensUsed: -100,
      costUsd: Number.NaN,
      tokenBreakdown: {
        promptTokens: 100,
        completionTokens: Number.POSITIVE_INFINITY,
        cachedTokens: null,
        reasoningTokens: 50
      }
    };
    expect(buildEvolveNarrativeFacts(badDenominator).tokenUsage).toEqual({
      totalTokens: null,
      reasoningTokens: 50,
      reasoningRatio: null,
      reasoningRatioBasis: null,
      highReasoningShare: false,
      costUsd: null
    });
  });

  it("结果字段不含硬编码中英文 UI 展示文案", () => {
    const run = parseEvolveRunDiagnostics({
      evolveRunId: "pure",
      stage: "promoted",
      tokensUsed: 500,
      evalSummary: {
        baseline: { diag: { pass_rate: 0.5 } },
        candidate: {
          diag: { pass_rate: 0.9, failure_breakdown: { err_a: 1 } }
        },
        replay_stats: { hits: 5, misses: 0, hit_rate: 1, real_handler_calls: 0 },
        token_breakdown: { completion_tokens: 200, reasoning_tokens: 120 },
        outcomes: [{ dimension: "INV", status: "accepted" }]
      }
    });
    const serialized = JSON.stringify(buildEvolveNarrativeFacts(run));
    expect(serialized).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("顶层缺失 replayStats 时从 outcomes[*].replayStats 执行 Fail-Closed 兜底聚合", () => {
    // 1. 单条 outcome 直接透传
    const singleRun = parseEvolveRunDiagnostics({
      evolveRunId: "single-oc",
      stage: "awaiting_review",
      evalSummary: {
        outcomes: [
          {
            dimension: "INV",
            replay_stats: { hits: 10, misses: 0, hit_rate: 1.0, real_handler_calls: 0 }
          }
        ]
      }
    });
    expect(buildEvolveNarrativeFacts(singleRun).replaySafety).toEqual({
      status: "verified_zero_real_calls",
      hits: 10,
      misses: 0,
      hitRate: 1.0,
      realHandlerCalls: 0
    });

    // 2. 多条全部 real_handler_calls === 0 -> verified_zero_real_calls 并累加 hits/misses
    const multiOkRun = parseEvolveRunDiagnostics({
      evolveRunId: "multi-ok",
      stage: "awaiting_review",
      evalSummary: {
        outcomes: [
          {
            dimension: "INV",
            replay_stats: { hits: 6, misses: 0, hit_rate: 1.0, real_handler_calls: 0 }
          },
          {
            dimension: "DOM",
            replay_stats: { hits: 4, misses: 0, hit_rate: 1.0, real_handler_calls: 0 }
          }
        ]
      }
    });
    expect(buildEvolveNarrativeFacts(multiOkRun).replaySafety).toEqual({
      status: "verified_zero_real_calls",
      hits: 10,
      misses: 0,
      hitRate: 1.0,
      realHandlerCalls: 0
    });

    // 3. 任一 outcome 缺失 real_handler_calls -> Fail-Closed 为 unrecorded（严禁伪报 verified_zero_real_calls）
    const multiMissingRun = parseEvolveRunDiagnostics({
      evolveRunId: "multi-missing",
      stage: "awaiting_review",
      evalSummary: {
        outcomes: [
          {
            dimension: "INV",
            replay_stats: { hits: 6, misses: 0, hit_rate: 1.0, real_handler_calls: 0 }
          },
          {
            dimension: "DOM",
            replay_stats: { hits: 4, misses: 0, hit_rate: 1.0 }
          }
        ]
      }
    });
    const missingFacts = buildEvolveNarrativeFacts(multiMissingRun).replaySafety;
    expect(missingFacts.status).toBe("unrecorded");
    expect(missingFacts.realHandlerCalls).toBeNull();

    // 4. 任一 outcome real_handler_calls > 0 -> real_calls_detected
    const multiLeakRun = parseEvolveRunDiagnostics({
      evolveRunId: "multi-leak",
      stage: "awaiting_review",
      evalSummary: {
        outcomes: [
          {
            dimension: "INV",
            replay_stats: { hits: 6, misses: 0, hit_rate: 1.0, real_handler_calls: 0 }
          },
          {
            dimension: "DOM",
            replay_stats: { hits: 3, misses: 1, hit_rate: 0.75, real_handler_calls: 2 }
          }
        ]
      }
    });
    const leakFacts = buildEvolveNarrativeFacts(multiLeakRun).replaySafety;
    expect(leakFacts.status).toBe("real_calls_detected");
    expect(leakFacts.realHandlerCalls).toBe(2);
    // 保守取聚合比值 (0.9) 与单维显式最小值 (0.75) 的下界
    expect(leakFacts.hitRate).toBe(0.75);
  });

  it("R13 红队回归：P1-1/P1-2/P1-3 与 P2-4/P2-5/P2-6 全部闭合", () => {
    // P1-1a: 任一 outcome 缺失 replayStats 时禁止误报 verified_zero_real_calls
    const nullOutcomeRun = parseEvolveRunDiagnostics({
      evolveRunId: "r13-null-oc",
      stage: "awaiting_review",
      evalSummary: {
        outcomes: [
          { replay_stats: { hits: 5, misses: 0, hit_rate: 1, real_handler_calls: 0 } },
          { replay_stats: null }
        ]
      }
    });
    expect(buildEvolveNarrativeFacts(nullOutcomeRun).replaySafety.status).toBe("unrecorded");
    expect(buildEvolveNarrativeFacts(nullOutcomeRun).replaySafety.realHandlerCalls).toBeNull();

    // P1-1b: 混合缺失 hits/misses 不得丢弃低 hitRate
    const mixedHitRateRun = parseEvolveRunDiagnostics({
      evolveRunId: "r13-mixed-hr",
      stage: "awaiting_review",
      evalSummary: {
        outcomes: [
          { replay_stats: { hits: 10, misses: 0, hit_rate: 1, real_handler_calls: 0 } },
          { replay_stats: { hit_rate: 0.2, real_handler_calls: 0 } }
        ]
      }
    });
    expect(buildEvolveNarrativeFacts(mixedHitRateRun).replaySafety.hitRate).toBe(0.2);
    expect(buildEvolveNarrativeFacts(mixedHitRateRun).replaySafety.status).toBe(
      "partial_replay_zero_real_calls"
    );

    // P1-1c: 矛盾显式低 hitRate 取保守下界
    const contradictRun = parseEvolveRunDiagnostics({
      evolveRunId: "r13-contradict",
      stage: "awaiting_review",
      evalSummary: {
        outcomes: [
          { replay_stats: { hits: 10, misses: 0, hit_rate: 0.5, real_handler_calls: 0 } },
          { replay_stats: { hits: 10, misses: 0, hit_rate: 0.5, real_handler_calls: 0 } }
        ]
      }
    });
    expect(buildEvolveNarrativeFacts(contradictRun).replaySafety.hitRate).toBe(0.5);
    expect(buildEvolveNarrativeFacts(contradictRun).replaySafety.status).toBe(
      "partial_replay_zero_real_calls"
    );

    // P1-2: candidate.diag.passRate === null 不穿透外层 diag / diagScore / scores
    const nullCandRun = parseEvolveRunDiagnostics({
      evolveRunId: "r13-null-cand",
      stage: "rejected",
      diagScore: 0.55,
      evalSummary: {
        baseline: { diag: { pass_rate: 0.8 } },
        candidate: { diag: { pass_rate: null } },
        diag: { pass_rate: 0.5 },
        gate_verdict: { status: "reject_ungraded", passed: false }
      }
    });
    expect(buildEvolveNarrativeFacts(nullCandRun).deltas.diag).toEqual({
      baseline: 0.8,
      candidate: null,
      delta: null
    });

    // P1-3: evalView.decision === "PROMOTE_CANDIDATE" 正确透传
    const promoteReport = parseEvalReportDiagnostics({ decision: "PROMOTE_CANDIDATE" });
    expect(promoteReport.decision).toBe("PROMOTE_CANDIDATE");
    expect(buildEvolveNarrativeFacts(promoteReport).outcomeCategory).toBe("awaiting_review");

    // P2-4: flattenThreeSetDiagnostics 拦截手工构造的非法计数
    const handBuilt = {
      ...promoteReport,
      diag: {
        name: "diag" as const,
        passRate: 0.5,
        sampleSize: 2,
        passedCount: 1,
        failureBreakdown: {
          valid_pos: 2,
          zero_err: 0,
          neg_err: -2,
          inf_err: Number.POSITIVE_INFINITY,
          nan_err: Number.NaN,
          float_err: 1.5,
          str_err: "4" as unknown as number
        },
        sampleNotes: []
      }
    };
    expect(flattenThreeSetDiagnostics(handBuilt).map((r) => r.kind === "failure_breakdown" ? r.code : "")).toEqual([
      "valid_pos"
    ]);
    expect(
      flattenThreeSetDiagnostics(handBuilt, { includeZeroCounts: true }).map((r) =>
        r.kind === "failure_breakdown" ? r.code : ""
      )
    ).toEqual(["valid_pos", "zero_err"]);

    // P2-5: pass_rate 越界归 null；显式 null 阈值不回退 0.5
    const overRateReport = parseEvalReportDiagnostics({
      baseline: { diag: { pass_rate: 0.5 } },
      candidate: { diag: { pass_rate: 1.5 } },
      token_breakdown: { completion_tokens: 100, reasoning_tokens: 60 }
    });
    expect(buildEvolveNarrativeFacts(overRateReport).deltas.diag.delta).toBeNull();
    expect(
      buildEvolveNarrativeFacts(overRateReport, {
        highReasoningRatioThreshold: null as unknown as number
      }).tokenUsage.highReasoningShare
    ).toBe(false);

    // P2-6: 全非法元素数组返回 null（显式空数组仍保留）
    expect(parseEvolveReplayStats({ missed_tools: [123] })).toBeNull();
    expect(parseEvolveReplayStats({ missed_tools: [] })?.missedTools).toEqual([]);
  });
});
