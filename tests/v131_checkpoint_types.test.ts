import { describe, expect, it } from "vitest";
import {
  CheckpointAdminClient,
  type CheckpointEvalSummary,
  type CheckpointRecord,
  type EvalSampleNote,
  type EvalSetSummaryView,
  type EvolveOutcomeSummary,
  type EvolveRunRecord,
  type EvolveTokenBreakdown
} from "../packages/agent-client/src/index.js";
import {
  normalizeCheckpointConvergencePoint,
  normalizeCheckpointSeriesState
} from "../packages/agent-state/src/index.js";

describe("V1.3.1 · CheckpointEvalSummary 与 EvolveRunRecord 强类型扩展", () => {
  it("向后兼容 v1.3.0 不含细项字段的评测摘要与演进记录", () => {
    const legacySummary: CheckpointEvalSummary = {
      diagScore: 0.85,
      regressionScore: 1,
      holdoutScore: null,
      toolErrorRate: 0.02,
      avgSteps: 4.5,
      promptChars: 1200,
      gatePassed: true
    };
    const legacyRun: EvolveRunRecord = {
      evolveRunId: "ev_legacy_01",
      runtimeKey: "rt-1",
      appVersion: "1.3.0",
      stage: "promoted",
      tokensUsed: 1500,
      costUsd: 0.12,
      evalSummary: legacySummary
    };
    const legacyCheckpoint: CheckpointRecord = {
      runtimeKey: "rt-1",
      checkpointId: "ckpt_legacy_01",
      appVersion: "1.3.0",
      appBaseCommit: "3953975",
      contentSha256: "a".repeat(64),
      status: "approved",
      origin: "harness2_evolve",
      evalSummary: legacySummary
    };

    expect(legacyRun.evalSummary?.baseline).toBeUndefined();
    expect(legacyRun.evalSummary?.best_candidate).toBeUndefined();
    expect(legacyRun.evalSummary?.outcomes).toBeUndefined();
    expect(legacyRun.evalSummary?.token_breakdown).toBeUndefined();
    expect(legacyRun.promptTokens).toBeUndefined();
    expect(legacyRun.reasoningTokens).toBeUndefined();
    expect(legacyCheckpoint.evalSummary?.diagScore).toBe(0.85);
  });

  it("支持 v1.3.1 完整细项类型赋值（baseline / best_candidate / outcomes / failure_breakdown / token_breakdown）", () => {
    const sampleNoteSnake: EvalSampleNote = {
      case_id: "case_001",
      passed: false,
      stage: "eval",
      reason: "工具返回超时"
    };
    const sampleNoteCamel: EvalSampleNote = {
      caseId: "case_002",
      passed: true,
      stage: "regression"
    };
    const diagView: EvalSetSummaryView = {
      name: "diag",
      pass_rate: 0.75,
      sample_size: 4,
      passed_count: 3,
      failure_breakdown: { timeout: 1 },
      sample_notes: [sampleNoteSnake]
    };
    const regViewCamel: EvalSetSummaryView = {
      name: "regression",
      passRate: 1,
      sampleSize: 10,
      passedCount: 10,
      failureBreakdown: null,
      sampleNotes: [sampleNoteCamel]
    };
    const invOutcome: EvolveOutcomeSummary = {
      proposal_id: "prop_inv_1",
      dimension: "INV",
      status: "accepted",
      retried_validation: true,
      validation_errors: ["schema_warning"],
      shadow_interceptions: 2,
      gate_verdict: { passed: true, status: "pass" },
      eval: { diag: { pass_rate: 0.75 } }
    };
    const domOutcome: EvolveOutcomeSummary = {
      proposalId: "prop_dom_1",
      dimension: "DOM",
      status: "rejected_gate",
      retriedValidation: false,
      validationErrors: [],
      shadowInterceptions: 0,
      gateVerdict: { passed: false, overfit_suspected: true },
      eval: null
    };
    const breakdownSnake: EvolveTokenBreakdown = {
      prompt_tokens: 1000,
      completion_tokens: 400,
      cached_tokens: 250,
      reasoning_tokens: 120
    };
    const breakdownCamel: EvolveTokenBreakdown = {
      promptTokens: 1000,
      completionTokens: 400,
      cachedTokens: 250,
      reasoningTokens: 120
    };

    const richSummary: CheckpointEvalSummary = {
      diagScore: 0.75,
      regressionScore: 1,
      holdoutScore: 0.8,
      gatePassed: true,
      diag: diagView,
      regression: regViewCamel,
      holdout: {
        name: "holdout",
        pass_rate: 0.8,
        sample_size: 5,
        passed_count: 4
      },
      baseline: {
        diag: { name: "diag", pass_rate: 0.5, sample_size: 4, passed_count: 2 },
        tool_error_rate: 0.1
      },
      best_candidate: {
        diag: diagView,
        regression: regViewCamel,
        avg_steps: 3.4
      },
      bestCandidate: {
        diag: diagView,
        cost_usd: 0.08
      },
      outcomes: [invOutcome, domOutcome],
      token_breakdown: breakdownSnake,
      tokenBreakdown: breakdownCamel
    };

    const richRun: EvolveRunRecord = {
      evolveRunId: "ev_v131_01",
      runtimeKey: "rt-1",
      appVersion: "1.3.1",
      stage: "awaiting_review",
      tokensUsed: 1400,
      promptTokens: 1000,
      completionTokens: 400,
      cachedTokens: 250,
      reasoningTokens: 120,
      costUsd: 0.08,
      evalSummary: richSummary
    };

    expect(richRun.evalSummary?.baseline?.diag?.pass_rate).toBe(0.5);
    expect(richRun.evalSummary?.best_candidate?.diag?.failure_breakdown).toEqual({ timeout: 1 });
    expect(richRun.evalSummary?.bestCandidate?.diag?.sample_notes?.[0]?.case_id).toBe("case_001");
    expect(richRun.evalSummary?.outcomes?.[0]?.dimension).toBe("INV");
    expect(richRun.evalSummary?.outcomes?.[1]?.retriedValidation).toBe(false);
    expect(richRun.evalSummary?.token_breakdown?.reasoning_tokens).toBe(120);
    expect(richRun.evalSummary?.tokenBreakdown?.cachedTokens).toBe(250);
    expect(richRun.promptTokens).toBe(1000);
    expect(richRun.completionTokens).toBe(400);
    expect(richRun.cachedTokens).toBe(250);
    expect(richRun.reasoningTokens).toBe(120);
  });

  it("CheckpointAdminClient.listEvolveRunsPage 无损透传新旧混合响应体", async () => {
    const payload: EvolveRunRecord[] = [
      {
        evolveRunId: "ev_old",
        runtimeKey: "rt-1",
        appVersion: "1.3.0",
        stage: "promoted",
        tokensUsed: 500,
        evalSummary: { diagScore: 0.7, gatePassed: true }
      },
      {
        evolveRunId: "ev_new",
        runtimeKey: "rt-1",
        appVersion: "1.3.1",
        stage: "awaiting_review",
        tokensUsed: 2000,
        promptTokens: 1300,
        completionTokens: 700,
        cachedTokens: 300,
        reasoningTokens: 90,
        evalSummary: {
          gatePassed: true,
          baseline: { diag: { pass_rate: 0.5, sample_size: 4, passed_count: 2 } },
          best_candidate: {
            diag: {
              pass_rate: 0.75,
              sample_size: 4,
              passed_count: 3,
              failure_breakdown: { assertion: 1 }
            }
          },
          outcomes: [{ proposal_id: "p1", dimension: "DOM", status: "accepted" }],
          token_breakdown: {
            prompt_tokens: 1300,
            completion_tokens: 700,
            cached_tokens: 300,
            reasoning_tokens: 90
          }
        }
      }
    ];

    const admin = new CheckpointAdminClient({
      transport: {
        requestJson: async () => {
          throw new Error("listEvolveRunsPage 应走 requestRaw");
        },
        requestRaw: async () =>
          Response.json(payload, {
            status: 200,
            headers: { "X-Total-Count": "2", "X-Has-More": "false" }
          })
      }
    });

    const page = await admin.listEvolveRunsPage({ runtimeKey: "rt-1" });
    expect(page.totalCount).toBe(2);
    expect(page.hasMore).toBe(false);
    expect(page.items[0]?.evalSummary?.diagScore).toBe(0.7);
    expect(page.items[0]?.evalSummary?.baseline).toBeUndefined();
    expect(page.items[1]?.reasoningTokens).toBe(90);
    expect(page.items[1]?.evalSummary?.best_candidate?.diag?.failure_breakdown).toEqual({
      assertion: 1
    });
    expect(page.items[1]?.evalSummary?.token_breakdown?.prompt_tokens).toBe(1300);
  });

  it("normalizeCheckpointConvergencePoint 可选透传 reasoningTokens / reasoning_tokens 且不破坏缺失语义", () => {
    expect(normalizeCheckpointConvergencePoint({ evolveRunId: "r0" }, 0).reasoningTokens).toBeNull();
    expect(
      normalizeCheckpointConvergencePoint({ evolveRunId: "r1", reasoningTokens: 0 }, 0)
        .reasoningTokens
    ).toBe(0);
    expect(
      normalizeCheckpointConvergencePoint({ evolveRunId: "r2", reasoningTokens: 128.6 }, 0)
        .reasoningTokens
    ).toBe(129);
    expect(
      normalizeCheckpointConvergencePoint({ evolve_run_id: "r3", reasoning_tokens: 64 }, 0)
        .reasoningTokens
    ).toBe(64);
    expect(
      normalizeCheckpointConvergencePoint(
        { evolve_run_id: "r4", reasoning_tokens: 64 },
        0,
        { acceptSnakeCase: false }
      ).reasoningTokens
    ).toBeNull();
    expect(
      normalizeCheckpointConvergencePoint(
        { evolveRunId: "r5", reasoningTokens: 0, reasoning_tokens: 99 },
        0
      ).reasoningTokens
    ).toBe(0);
    expect(
      normalizeCheckpointConvergencePoint(
        { evolveRunId: "r6", reasoningTokens: null, reasoning_tokens: 99 },
        0
      ).reasoningTokens
    ).toBeNull();
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "abc", true, {}]) {
      expect(
        normalizeCheckpointConvergencePoint({ evolveRunId: "r7", reasoningTokens: bad }, 0)
          .reasoningTokens
      ).toBeNull();
    }

    const series = normalizeCheckpointSeriesState([
      { evolve_run_id: "s1", reasoning_tokens: 40, started_at: "2026-12-30T00:00:00Z" },
      { evolveRunId: "s2", startedAt: "2026-12-30T01:00:00Z" }
    ]);
    expect(series.points[0]?.reasoningTokens).toBe(40);
    expect(series.points[1]?.reasoningTokens).toBeNull();
  });
});
