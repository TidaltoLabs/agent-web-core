import { describe, expect, it } from "vitest";
import {
  DEFAULT_OVERFIT_GAP_THRESHOLD,
  detectOverfitSuspected,
  detectOverfitWarnings,
  flattenThreeSetDiagnostics,
  formatShortSha,
  normalizeCheckpointConvergencePoint,
  normalizeCheckpointSeriesState,
  parseEvalReportDiagnostics,
  parseEvolveReplayStats,
  parseEvolveRunDiagnostics,
  parseEvolveTokenBreakdown,
  toNullableFiniteScore
} from "../src/index.js";

describe("V1.4.0 · @tidaltolabs/agent-state 演进诊断纯函数", () => {
  describe("parseEvolveTokenBreakdown", () => {
    it("对缺失、非普通对象及非法值（boolean/NaN/Infinity/负数/空白串）严格保持 null", () => {
      for (const invalidInput of [null, undefined, "str", 123, true, [], new Date()]) {
        expect(parseEvolveTokenBreakdown(invalidInput)).toEqual({
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          reasoningTokens: null
        });
      }

      for (const bad of [true, false, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, "", "   ", "abc", {}, []]) {
        expect(
          parseEvolveTokenBreakdown({
            promptTokens: bad,
            completionTokens: bad,
            cachedTokens: bad,
            reasoningTokens: bad
          })
        ).toEqual({
          promptTokens: null,
          completionTokens: null,
          cachedTokens: null,
          reasoningTokens: null
        });
      }
    });

    it("准确还原 0 与严格非负整数字符串，拒绝小数/进制串/科学计数法，并兼容 camelCase/snake_case 优先级", () => {
      // 语义收紧（P1-2）：严格整数计数器不再把 "42.6" 四舍五入为 43，亦拒绝 0.4 被静默归 0
      expect(
        parseEvolveTokenBreakdown({
          promptTokens: 0,
          completionTokens: "42",
          cached_tokens: 15,
          reasoning_tokens: "0"
        })
      ).toEqual({
        promptTokens: 0,
        completionTokens: 42,
        cachedTokens: 15,
        reasoningTokens: 0
      });

      expect(
        parseEvolveTokenBreakdown({
          promptTokens: 0.4,
          completionTokens: "0x10",
          cachedTokens: "1e2",
          reasoningTokens: "42.6"
        })
      ).toEqual({
        promptTokens: null,
        completionTokens: null,
        cachedTokens: null,
        reasoningTokens: null
      });

      // toNullableFiniteScore 仅接受严格十进制字符串，拒绝进制串/科学计数法/夹杂字符
      expect(toNullableFiniteScore("0x10")).toBeNull();
      expect(toNullableFiniteScore("0b10")).toBeNull();
      expect(toNullableFiniteScore("0o10")).toBeNull();
      expect(toNullableFiniteScore("1e2")).toBeNull();
      expect(toNullableFiniteScore("12px")).toBeNull();
      expect(toNullableFiniteScore(" 0.8500 ")).toBe(0.85);
      expect(Object.is(toNullableFiniteScore("-0"), 0)).toBe(true);

      // 显式 camelCase null/0 优先于 snake_case
      expect(
        parseEvolveTokenBreakdown({
          promptTokens: null,
          prompt_tokens: 999,
          completionTokens: 0,
          completion_tokens: 888,
          cachedTokens: 12,
          cached_tokens: 777
        })
      ).toEqual({
        promptTokens: null,
        completionTokens: 0,
        cachedTokens: 12,
        reasoningTokens: null
      });

      // 关闭 snake_case 兼容后忽略蛇形键
      expect(
        parseEvolveTokenBreakdown(
          {
            prompt_tokens: 100,
            eval_summary: { token_breakdown: { reasoning_tokens: 50 } }
          },
          { acceptSnakeCase: false }
        )
      ).toEqual({
        promptTokens: null,
        completionTokens: null,
        cachedTokens: null,
        reasoningTokens: null
      });
    });

    it("支持零 DDL evalSummary.token_breakdown 与直传 evalSummary.tokenBreakdown 回落且顶层非法值不静默穿透", () => {
      expect(
        parseEvolveTokenBreakdown({
          evalSummary: {
            token_breakdown: {
              prompt_tokens: 1000,
              completion_tokens: 400,
              cached_tokens: 200,
              reasoning_tokens: 80
            }
          }
        })
      ).toEqual({
        promptTokens: 1000,
        completionTokens: 400,
        cachedTokens: 200,
        reasoningTokens: 80
      });

      // 语义收紧（P2-2）：顶层显式 null 不再穿透回落嵌套 tokenBreakdown / evalSummary.token_breakdown
      expect(
        parseEvolveTokenBreakdown({
          promptTokens: 0,
          reasoningTokens: null,
          completionTokens: -5,
          tokenBreakdown: {
            promptTokens: 999,
            completionTokens: 888,
            cachedTokens: 30,
            reasoningTokens: 70
          }
        })
      ).toEqual({
        promptTokens: 0,
        completionTokens: null,
        cachedTokens: 30,
        reasoningTokens: null
      });

      expect(
        parseEvolveTokenBreakdown({
          reasoningTokens: null,
          reasoning_tokens: 99,
          evalSummary: {
            token_breakdown: {
              reasoning_tokens: 50
            }
          }
        }).reasoningTokens
      ).toBeNull();

      expect(
        parseEvolveTokenBreakdown({
          reasoning_tokens: null,
          evalSummary: {
            token_breakdown: {
              reasoning_tokens: 50
            }
          }
        }).reasoningTokens
      ).toBeNull();

      expect(
        normalizeCheckpointConvergencePoint(
          {
            evolveRunId: { bad: true },
            promptChars: -10,
            diagScore: -0.5,
            regressionScore: -2,
            holdoutScore: -1,
            reasoningTokens: null,
            evalSummary: {
              token_breakdown: {
                reasoning_tokens: 50
              }
            }
          },
          0
        )
      ).toMatchObject({
        evolveRunId: "",
        promptChars: null,
        diagScore: null,
        regressionScore: null,
        holdoutScore: null,
        reasoningTokens: null
      });
    });
  });

  describe("parseEvolveReplayStats", () => {
    it("非普通对象返回 null；对象内部缺失与非法值严格保持 null 且不伪造 hitRate", () => {
      expect(parseEvolveReplayStats(null)).toBeNull();
      expect(parseEvolveReplayStats(undefined)).toBeNull();
      expect(parseEvolveReplayStats([])).toBeNull();
      expect(parseEvolveReplayStats("bad")).toBeNull();

      expect(
        parseEvolveReplayStats({
          hits: true,
          misses: -1,
          hitRate: Number.NaN,
          missedTools: "not-array",
          realHandlerCalls: Number.POSITIVE_INFINITY,
          fixtureEntries: "abc",
          fixtureSha256: "   ",
          offlineOnly: "true",
          onMiss: 123
        })
      ).toEqual({
        hits: null,
        misses: null,
        hitRate: null,
        missedTools: null,
        realHandlerCalls: null,
        fixtureEntries: null,
        fixtureSha256: null,
        offlineOnly: null,
        onMiss: null,
        recordedCalls: null,
        skippedCalls: null,
        totalCalls: null,
        uniqueTools: null
      });
    });

    it("完整归一化 camelCase 与 snake_case 录播回放证明并保留零值与空数组", () => {
      const sha = "a".repeat(64);
      expect(
        parseEvolveReplayStats({
          hits: 10,
          misses: 0,
          hit_rate: 1,
          missed_tools: [],
          real_handler_calls: 0,
          fixture_entries: 10,
          fixture_sha256: ` ${sha} `,
          offline_only: true,
          on_miss: "fail_closed",
          recorded_calls: 12,
          skipped_calls: 2,
          total_calls: 10,
          unique_tools: ["sql_query", "  ", 99, "fetch_meta"]
        })
      ).toEqual({
        hits: 10,
        misses: 0,
        hitRate: 1,
        missedTools: [],
        realHandlerCalls: 0,
        fixtureEntries: 10,
        fixtureSha256: sha,
        offlineOnly: true,
        onMiss: "fail_closed",
        recordedCalls: 12,
        skippedCalls: 2,
        totalCalls: 10,
        uniqueTools: ["sql_query", "fetch_meta"]
      });

      expect(
        parseEvolveReplayStats({
          hits: 8,
          misses: 2,
          hitRate: null,
          missedTools: ["tool_a"],
          offlineOnly: false,
          onMiss: "warn"
        })
      ).toMatchObject({
        hits: 8,
        misses: 2,
        hitRate: null,
        missedTools: ["tool_a"],
        offlineOnly: false,
        onMiss: "warn"
      });
    });
  });

  describe("parseEvalReportDiagnostics", () => {
    it("严格遵循 bestCandidate -> best_candidate -> candidate 优先级链", () => {
      const allThree = parseEvalReportDiagnostics({
        bestCandidate: { diag: { passRate: 0.9, sampleSize: 10, passedCount: 9 } },
        best_candidate: { diag: { pass_rate: 0.7, sample_size: 10, passed_count: 7 } },
        candidate: { diag: { pass_rate: 0.5, sample_size: 10, passed_count: 5 } }
      });
      expect(allThree.candidateSource).toBe("bestCandidate");
      expect(allThree.diagScore).toBe(0.9);

      const snakeAndCandidate = parseEvalReportDiagnostics({
        bestCandidate: null,
        best_candidate: { diag: { pass_rate: 0.7, sample_size: 10, passed_count: 7 } },
        candidate: { diag: { pass_rate: 0.5, sample_size: 10, passed_count: 5 } }
      });
      expect(snakeAndCandidate.candidateSource).toBe("best_candidate");
      expect(snakeAndCandidate.diagScore).toBe(0.7);

      const snakeDisabled = parseEvalReportDiagnostics(
        {
          best_candidate: { diag: { pass_rate: 0.7 } },
          candidate: { diag: { passRate: 0.5 } }
        },
        { acceptSnakeCase: false }
      );
      expect(snakeDisabled.candidateSource).toBe("candidate");
      expect(snakeDisabled.diagScore).toBe(0.5);

      const onlyCandidate = parseEvalReportDiagnostics({
        candidate: {
          diag: { pass_rate: 0.6, sample_size: 5, passed_count: 3 },
          replay_stats: { hits: 5, misses: 0, hit_rate: 1, offline_only: true }
        }
      });
      expect(onlyCandidate.candidateSource).toBe("candidate");
      expect(onlyCandidate.diagScore).toBe(0.6);
      expect(onlyCandidate.replayStats?.hits).toBe(5);

      // P2-2：空对象 bestCandidate / best_candidate 零有效字段时继续回落
      const emptyBest = parseEvalReportDiagnostics({
        bestCandidate: {},
        best_candidate: { extra_unknown: 1 },
        candidate: { diag: { passRate: 0.62 } }
      });
      expect(emptyBest.candidateSource).toBe("candidate");
      expect(emptyBest.diagScore).toBe(0.62);

      // P1-1：顶层负分一律拒绝（返回 null）
      const negScores = parseEvalReportDiagnostics({
        diagScore: -0.5,
        holdoutScore: -1,
        regressionScore: -2
      });
      expect(negScores.diagScore).toBeNull();
      expect(negScores.holdoutScore).toBeNull();
      expect(negScores.regressionScore).toBeNull();
    });

    it("parseFailureBreakdown 使用 null 原型防遮蔽并累加 trim 撞键计数（P1-3）", () => {
      const parsed = parseEvalReportDiagnostics({
        diag: {
          failure_breakdown: {
            timeout: 2,
            " timeout ": 3,
            constructor: 1,
            prototype: 2,
            toString: 4,
            valueOf: 6,
            hasOwnProperty: 5,
            "__proto__": 9
          }
        }
      });
      const fb = parsed.diag?.failureBreakdown ?? {};
      expect(Object.getPrototypeOf(fb)).toBeNull();
      expect(Object.entries(fb)).toEqual([["timeout", 5]]);
      expect(fb.toString).toBeUndefined();
      expect(fb.constructor).toBeUndefined();
      expect(fb.hasOwnProperty).toBeUndefined();
    });

    it("统一解析 baseline、outcomes、failureBreakdown、sampleNotes 与回退容错", () => {
      const empty = parseEvalReportDiagnostics(null);
      expect(empty.candidateSource).toBeNull();
      expect(empty.outcomes).toEqual([]);
      expect(empty.replayStats).toBeNull();
      expect(empty.tokenBreakdown.promptTokens).toBeNull();

      const parsed = parseEvalReportDiagnostics({
        baseline: {
          diag: { name: "diag", pass_rate: 0.5, sample_size: 4, passed_count: 2 },
          tool_error_rate: 0.2,
          avg_steps: 5.1,
          cost_usd: 0.1
        },
        best_candidate: {
          diag: {
            pass_rate: 0.75,
            sample_size: 4,
            passed_count: 3,
            failure_breakdown: { empty_reply: 1, bad_bool: true, neg: -2, "__proto__": 9, "": 3 },
            sample_notes: [
              { case_id: "c1", passed: false, stage: "hard_rule", reason: "empty_reply" },
              "skip-non-record"
            ]
          },
          regression: {
            pass_rate: 1,
            sample_size: 6,
            passed_count: 6,
            failure_breakdown: null,
            sample_notes: [{ caseId: "r1", passed: true, stage: "judge" }]
          },
          holdout: {
            pass_rate: 0.5,
            sample_size: 4,
            passed_count: 2,
            failure_breakdown: { judge_fail: 2 }
          },
          tool_error_rate: 0.05,
          avg_steps: 3.8,
          cost_usd: 0.08
        },
        gate_verdict: { passed: true, overfit_suspected: true },
        token_breakdown: {
          prompt_tokens: 1200,
          completion_tokens: 300,
          cached_tokens: 100,
          reasoning_tokens: 60
        },
        outcomes: [
          {
            proposal_id: "prop_1",
            dimension: "INV",
            status: "accepted",
            retried_validation: true,
            validation_errors: ["warn_a", ""],
            shadow_interceptions: 1,
            gate_verdict: { passed: true },
            replay_stats: { hits: 6, misses: 0, hit_rate: 1, offline_only: true }
          },
          null
        ]
      });

      expect(parsed.baseline?.diag?.passRate).toBe(0.5);
      expect(parsed.baseline?.toolErrorRate).toBe(0.2);
      expect(parsed.diagScore).toBe(0.75);
      expect(parsed.regressionScore).toBe(1);
      expect(parsed.holdoutScore).toBe(0.5);
      expect(parsed.toolErrorRate).toBe(0.05);
      expect(parsed.avgSteps).toBe(3.8);
      expect(parsed.costUsd).toBe(0.08);
      expect(parsed.gatePassed).toBe(true);
      expect(parsed.overfitSuspected).toBe(true);
      expect(parsed.diag?.failureBreakdown).toEqual({ empty_reply: 1 });
      expect(Object.hasOwn(parsed.diag?.failureBreakdown ?? {}, "__proto__")).toBe(false);
      expect(parsed.diag?.sampleNotes).toEqual([
        { caseId: "c1", passed: false, stage: "hard_rule", reason: "empty_reply" }
      ]);
      expect(parsed.outcomes).toHaveLength(1);
      expect(parsed.outcomes[0]).toMatchObject({
        proposalId: "prop_1",
        dimension: "INV",
        status: "accepted",
        retriedValidation: true,
        validationErrors: ["warn_a"],
        shadowInterceptions: 1,
        gatePassed: true
      });
      expect(parsed.outcomes[0]?.replayStats?.hits).toBe(6);
      expect(parsed.tokenBreakdown.reasoningTokens).toBe(60);
    });
  });

  describe("parseEvolveRunDiagnostics 与 flattenThreeSetDiagnostics", () => {
    it("一站式汇总收敛得分、零 DDL Token、回放证明、过拟合标志与排序后的精简失败列表", () => {
      const view = parseEvolveRunDiagnostics({
        evolveRunId: "ev_140",
        runtimeKey: "rt-demo",
        tenantScope: "tenant-a",
        appVersion: "1.4.0",
        stage: "awaiting_review",
        baseCheckpointId: "ckpt_base",
        resultCheckpointId: "ckpt_cand",
        datasetSha256: "b".repeat(64),
        diagScore: 0.9,
        regressionScore: 0.95,
        holdoutScore: 0.65,
        tokensUsed: 2000,
        costUsd: 0.12,
        startedAt: "2026-12-30T00:00:00Z",
        finishedAt: "2026-12-30T00:05:00Z",
        evalSummary: {
          gatePassed: true,
          token_breakdown: {
            prompt_tokens: 1400,
            completion_tokens: 600,
            cached_tokens: 200,
            reasoning_tokens: 95
          },
          replay_stats: {
            hits: 14,
            misses: 1,
            hit_rate: 0.9333,
            missed_tools: ["fetch_x"],
            real_handler_calls: 0,
            offline_only: true
          },
          best_candidate: {
            diag: {
              pass_rate: 0.9,
              failure_breakdown: { timeout: 2, empty_reply: 1 },
              sample_notes: [{ case_id: "d1", passed: false, stage: "eval", reason: "timeout" }]
            },
            regression: {
              pass_rate: 0.95,
              failure_breakdown: { empty_reply: 1, alpha_err: 2 },
              sample_notes: [{ case_id: "r1", passed: true, stage: "judge" }]
            },
            holdout: {
              pass_rate: 0.65,
              failure_breakdown: { timeout: 1 }
            }
          }
        }
      });

      expect(view.scores).toEqual({
        diag: 0.9,
        regression: 0.95,
        holdout: 0.65,
        toolErrorRate: null,
        avgSteps: null,
        promptChars: null
      });
      expect(view.tokenBreakdown).toEqual({
        promptTokens: 1400,
        completionTokens: 600,
        cachedTokens: 200,
        reasoningTokens: 95
      });
      expect(view.replayStats?.hits).toBe(14);
      expect(view.replayStats?.realHandlerCalls).toBe(0);
      expect(view.overfitSuspected).toBe(true);
      expect(view.gatePassed).toBe(true);
      expect(view.failures).toEqual([
        { code: "timeout", count: 3, sets: ["diag", "holdout"] },
        { code: "alpha_err", count: 2, sets: ["regression"] },
        { code: "empty_reply", count: 2, sets: ["diag", "regression"] }
      ]);

      // 三集拍平按 diag -> regression -> holdout 顺序输出 failure_breakdown 与 sample_note 行
      const rows = flattenThreeSetDiagnostics(view.evalDiagnostics);
      expect(rows).toEqual([
        { kind: "failure_breakdown", setName: "diag", code: "timeout", count: 2 },
        { kind: "failure_breakdown", setName: "diag", code: "empty_reply", count: 1 },
        { kind: "sample_note", setName: "diag", caseId: "d1", passed: false, stage: "eval", reason: "timeout" },
        { kind: "failure_breakdown", setName: "regression", code: "alpha_err", count: 2 },
        { kind: "failure_breakdown", setName: "regression", code: "empty_reply", count: 1 },
        { kind: "sample_note", setName: "regression", caseId: "r1", passed: true, stage: "judge", reason: null },
        { kind: "failure_breakdown", setName: "holdout", code: "timeout", count: 1 }
      ]);
      expect(flattenThreeSetDiagnostics(null)).toEqual([]);
      expect(flattenThreeSetDiagnostics(undefined)).toEqual([]);
    });

    it("显式 overfitSuspected=false 覆盖差距推导；缺省 run 保持全 null 语义", () => {
      const explicitFalse = parseEvolveRunDiagnostics({
        evolveRunId: "ev_no_overfit",
        diagScore: 0.95,
        holdoutScore: 0.5,
        overfitSuspected: false
      });
      expect(explicitFalse.overfitSuspected).toBe(false);

      const emptyRun = parseEvolveRunDiagnostics(null);
      expect(emptyRun.evolveRunId).toBe("");
      expect(emptyRun.stage).toBe("collecting");
      expect(emptyRun.tokensUsed).toBeNull();
      expect(emptyRun.costUsd).toBeNull();
      expect(emptyRun.overfitSuspected).toBeNull();
      expect(emptyRun.replayStats).toBeNull();
      expect(emptyRun.failures).toEqual([]);
    });
  });

  describe("detectOverfitWarnings 与 formatShortSha", () => {
    it("formatShortSha 剥离 sha256: 前缀、执行最小长度 4 兜底并安全处理空值", () => {
      expect(formatShortSha("sha256:abcdef0123456789")).toBe("abcdef01");
      expect(formatShortSha("SHA256:1234567890", 6)).toBe("123456");
      expect(formatShortSha("1234567890", 2)).toBe("1234");
      expect(formatShortSha("abcdef012345", Number.NaN)).toBe("abcdef01");
      expect(formatShortSha("   ")).toBe("unknown");
      expect(formatShortSha("sha256:   ")).toBe("unknown");
      expect(formatShortSha(null)).toBe("unknown");
      expect(formatShortSha(undefined)).toBe("unknown");
    });

    it("detectOverfitWarnings 同时支持 CheckpointSeriesState 与点数组并跳过 null 断点", () => {
      expect(DEFAULT_OVERFIT_GAP_THRESHOLD).toBe(0.15);
      const series = normalizeCheckpointSeriesState([
        {
          evolveRunId: "r1",
          resultCheckpointId: "ckpt_1",
          startedAt: "2026-12-30T00:00:00Z",
          diagScore: 0.9,
          holdoutScore: null
        },
        {
          evolveRunId: "r2",
          resultCheckpointId: "ckpt_2",
          startedAt: "2026-12-30T01:00:00Z",
          diagScore: 0.85,
          holdoutScore: 0.7
        },
        {
          evolveRunId: "r3",
          resultCheckpointId: "ckpt_3",
          startedAt: "2026-12-30T02:00:00Z",
          diagScore: 0.8,
          holdoutScore: 0.72
        }
      ]);

      const warnings = detectOverfitWarnings(series);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        index: 1,
        label: "ckpt_2",
        evolveRunId: "r2",
        diagScore: 0.85,
        holdoutScore: 0.7
      });
      expect(warnings[0]?.gap).toBeCloseTo(0.15, 6);
      expect(warnings[0]?.reason).toContain("0.850");
      expect(warnings[0]?.reason).toContain("0.700");

      const customWarnings = detectOverfitWarnings(series.points, 0.05);
      expect(customWarnings.map((w) => w.evolveRunId)).toEqual(["r2", "r3"]);
    });

    it("P1-1 PoC：IEEE 754 边界 0.95-0.80 / 0.70-0.55 准确命中 >= 0.15，且负分与非法阈值不误报", () => {
      expect(parseEvolveRunDiagnostics({ evolveRunId: "p1", diagScore: 0.95, holdoutScore: 0.8 }).overfitSuspected).toBe(true);
      expect(parseEvolveRunDiagnostics({ evolveRunId: "p2", diagScore: 0.7, holdoutScore: 0.55 }).overfitSuspected).toBe(true);
      expect(parseEvolveRunDiagnostics({ evolveRunId: "neg", diagScore: 0.1, holdoutScore: -0.5 }).overfitSuspected).toBeNull();

      const ieeeSeries = normalizeCheckpointSeriesState([
        { evolveRunId: "i1", diagScore: 0.95, holdoutScore: 0.8 },
        { evolveRunId: "i2", diagScore: 0.7, holdoutScore: 0.55 },
        { evolveRunId: "ok", diagScore: 0.84, holdoutScore: 0.7 }
      ]);
      expect(detectOverfitWarnings(ieeeSeries).map((w) => w.evolveRunId)).toEqual(["i1", "i2"]);
      expect(detectOverfitSuspected([ieeeSeries.points[0]!])).toBe(true);
      expect(detectOverfitSuspected([ieeeSeries.points[1]!])).toBe(true);
      expect(detectOverfitSuspected([ieeeSeries.points[2]!])).toBe(false);

      // 非法负阈值 / NaN / Infinity 均不得误报负 gap
      const safePoint = normalizeCheckpointConvergencePoint(
        { evolveRunId: "safe", diagScore: 0.5, holdoutScore: 0.9 },
        0
      );
      expect(detectOverfitWarnings([safePoint], -1)).toEqual([]);
      expect(detectOverfitWarnings([safePoint], Number.NaN)).toEqual([]);
      expect(detectOverfitWarnings([safePoint], Number.POSITIVE_INFINITY)).toEqual([]);
      expect(detectOverfitSuspected([safePoint], { maxDiagHoldoutGap: -1 })).toBe(false);
    });
  });
});
