import { describe, expect, it, vi } from "vitest";
import type { SseEventFrame } from "@tidaltolabs/agent-protocol";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  buildEvolveNarrativeFacts,
  mergeEvalReportDiagnostics,
  parseEvalReportDiagnostics,
  parseEvolveRunDiagnostics,
  type ConversationSessionClientPort,
  type TaskBoardClientPort,
  type TurnClientPort
} from "../src/index.js";

function makeFrame(seq: number, event: string, payload: Record<string, unknown>): SseEventFrame {
  return { seq, event, payload } as unknown as SseEventFrame;
}

describe("V1.5.0 · @tidaltolabs/agent-state 结构化客户端端口、FrameBatcherOptions 透传、G2 合并与 G4 durationMs", () => {
  it("TurnController / TaskBoardController / ConversationSessionController 接受最小结构化客户端接口", async () => {
    const turnClient: TurnClientPort = {
      streamRun: vi.fn(async (_runId, opts) => {
        opts?.onFrame?.(makeFrame(1, "run_started", { runId: "r1", conversationUid: "c1" }));
        opts?.onFrame?.(makeFrame(2, "content_delta", { delta: "ok" }));
        opts?.onFrame?.(makeFrame(3, "done", { finishReason: "stop" }));
        return 3;
      }),
      resumeConversation: vi.fn(async () => null)
    };
    const turnCtrl = new TurnController();
    const lastSeq = await turnCtrl.runStream(turnClient, "r1");
    expect(lastSeq).toBe(3);
    expect(turnCtrl.getState().content).toBe("ok");

    const taskClient: TaskBoardClientPort = {
      listTasks: vi.fn(async () => [
        { taskUid: "t1", taskType: "report", title: "生成报告", status: "running" }
      ]),
      cancelTask: vi.fn(async () => ({ cancelled: true }))
    };
    const board = new TaskBoardController();
    await board.refresh(taskClient);
    expect(board.getState().activeCount).toBe(1);
    expect(await board.cancelTask(taskClient, "t1")).toBe(true);
    expect(board.getState().activeCount).toBe(0);

    // 验证 async seqStore + frameBatcherOptions 透传
    const scheduled: Array<() => void> = [];
    let getConvRunCalls = 0;
    const sessionClient: ConversationSessionClientPort = {
      seqStore: {
        async getConversationRun() {
          getConvRunCalls += 1;
          return null;
        },
        async clearConversationRun() {}
      },
      listConversations: async () => [],
      createConversation: async (req) => ({
        conversationUid: "c1",
        userId: "u1",
        mode: req?.mode ?? "default",
        title: req?.title ?? "新会话",
        messageCount: 0
      }),
      deleteConversation: async () => ({ deleted: true }),
      getConversationDetail: async () => ({
        conversation: {
          conversationUid: "c1",
          userId: "u1",
          mode: "default",
          title: "新会话",
          messageCount: 0
        },
        messages: [],
        activeRunId: null
      }),
      getActiveRun: async () => ({ activeRunId: null }),
      startTurn: async () => ({ conversationUid: "c1", runId: "r-batch" }),
      streamTurnDirect: async () => 0,
      streamRun: async (_runId, opts) => {
        opts?.onFrame?.(makeFrame(1, "run_started", { runId: "r-batch", conversationUid: "c1" }));
        opts?.onFrame?.(makeFrame(2, "content_delta", { delta: "A" }));
        opts?.onFrame?.(makeFrame(3, "content_delta", { delta: "B" }));
        // 在 flush 前验证 leadingImmediate: false 已生效，尚未刷出增量帧
        expect(session.turnController.getState().content).toBe("");
        while (scheduled.length > 0) {
          scheduled.shift()?.();
        }
        expect(session.turnController.getState().content).toBe("AB");
        opts?.onFrame?.(makeFrame(4, "done", { finishReason: "stop" }));
        return 4;
      },
      cancelRun: async () => ({ cancelled: true })
    };

    const session = new ConversationSessionController({
      client: sessionClient,
      conversationsEnabled: false,
      batchFrames: true,
      frameBatcherOptions: {
        leadingImmediate: false,
        scheduleFrame: (cb) => {
          scheduled.push(cb);
          return () => {};
        }
      }
    });

    await session.sendMessage("测试");
    expect(session.getState().activeTurn.status).toBe("completed");
    session.setConversationsEnabled(true);
    expect(await session.resumeIfActive("c1")).toBeNull();
    expect(getConvRunCalls).toBe(1);
    session.dispose();
  });

  it("G2: 嵌套 passRate 严格守住 null != 0，新旧归档字段级互补合并与 surfaceFiles 回落", () => {
    // 1. 同对象顶层缺失/null 时取嵌套 pass_rate，但显式 pass_rate: null 绝不穿透或伪造为 0
    const singleNullGuard = parseEvalReportDiagnostics({
      diag_score: null,
      diag: { pass_rate: null },
      candidate: {
        diag: { pass_rate: 0.95 },
        regression: { pass_rate: 0.88 },
        holdout: { pass_rate: 0 }
      }
    });
    expect(singleNullGuard.diagScore).toBeNull();
    expect(singleNullGuard.regressionScore).toBe(0.88);
    expect(singleNullGuard.holdoutScore).toBe(0);

    // 2. 新旧归档字段级互补合并：primary 非空（含 0 / false）优先，缺失项从 fallbackSummary 互补
    const merged = mergeEvalReportDiagnostics(
      {
        diagScore: 0,
        toolErrorRate: null,
        gatePassed: false,
        baseline: {
          diag: { pass_rate: 0.6 }
        },
        candidate: {
          diag: { pass_rate: 0.8 }
        },
        token_breakdown: {
          prompt_tokens: 120
        }
      },
      {
        diag_score: 0.99,
        regression_score: 0.85,
        holdout_score: 0.78,
        tool_error_rate: 0.05,
        avg_steps: 3.2,
        tokens_used: 500,
        cost_usd: 0.012,
        gate_passed: true,
        gate_verdict: { passed: true, note: "fallback" },
        overfit_suspected: false,
        baseline: {
          regression: { pass_rate: 0.75 },
          holdout: { pass_rate: 0.7 }
        },
        candidate: {
          regression: { pass_rate: 0.85 }
        },
        diag: { pass_rate: 0.99 },
        regression: { pass_rate: 0.85 },
        holdout: { pass_rate: 0.78 },
        outcomes: [{ proposal_id: "p1", dimension: "DOM", status: "accepted" }],
        token_breakdown: {
          prompt_tokens: 999,
          completion_tokens: 80,
          cached_tokens: 20,
          reasoning_tokens: 30
        },
        replay_stats: { hits: 4, misses: 0, real_handler_calls: 0 }
      },
      {
        surfaceFiles: [
          { path: "a.md", content: "12345" },
          { path: "b.md", content: "678901" },
          { path: "bad.md" }
        ]
      }
    );

    expect(merged.diagScore).toBe(0);
    expect(merged.regressionScore).toBe(0.85);
    expect(merged.holdoutScore).toBe(0.78);
    expect(merged.toolErrorRate).toBe(0.05);
    expect(merged.avgSteps).toBe(3.2);
    expect(merged.promptChars).toBe(11);
    expect(merged.tokensUsed).toBe(500);
    expect(merged.costUsd).toBe(0.012);
    expect(merged.gatePassed).toBe(false);
    expect(merged.gateVerdict).toEqual({ passed: true, note: "fallback" });
    expect(merged.overfitSuspected).toBe(false);
    expect(merged.baseline?.diag?.passRate).toBe(0.6);
    expect(merged.baseline?.regression?.passRate).toBe(0.75);
    expect(merged.baseline?.holdout?.passRate).toBe(0.7);
    expect(merged.candidate?.diag?.passRate).toBe(0.8);
    expect(merged.candidate?.regression?.passRate).toBe(0.85);
    expect(merged.outcomes).toHaveLength(1);
    expect(merged.tokenBreakdown).toEqual({
      promptTokens: 120,
      completionTokens: 80,
      cachedTokens: 20,
      reasoningTokens: 30
    });
    expect(merged.replayStats?.hits).toBe(4);

    // 3. evalReport 为 null 时仍可使用 fallbackSummary + surfaceFiles
    const fromFallbackOnly = parseEvalReportDiagnostics(null, {
      fallbackSummary: { prompt_chars: 0, holdout_score: 0.9 },
      surfaceFiles: [{ path: "x.md", content: "abcdef" }]
    });
    expect(fromFallbackOnly.promptChars).toBe(0);
    expect(fromFallbackOnly.holdoutScore).toBe(0.9);

    // 4. 空 surfaceFiles 或无合法 content 字符串保持 null
    const emptySurface = parseEvalReportDiagnostics({}, { surfaceFiles: [] });
    expect(emptySurface.promptChars).toBeNull();
    const invalidSurface = parseEvalReportDiagnostics({}, { surfaceFiles: [{ path: "only-path" }] });
    expect(invalidSurface.promptChars).toBeNull();

    // 5. 现有 2 参调用签名（acceptSnakeCase: false）完全向后兼容
    const camelOnly = parseEvalReportDiagnostics(
      { diag_score: 0.9, regressionScore: 0.7 },
      { acceptSnakeCase: false }
    );
    expect(camelOnly.diagScore).toBeNull();
    expect(camelOnly.regressionScore).toBe(0.7);
  });

  it("G4: buildEvolveNarrativeFacts 计算 durationMs（仅有限 ISO 且 finished >= started）", () => {
    const valid = parseEvolveRunDiagnostics({
      evolveRunId: "ev-1",
      stage: "promoted",
      startedAt: "2026-12-30T10:00:00.000Z",
      finishedAt: "2026-12-30T10:01:23.456Z"
    });
    expect(buildEvolveNarrativeFacts(valid).durationMs).toBe(83456);

    const zero = parseEvolveRunDiagnostics({
      evolveRunId: "ev-2",
      stage: "promoted",
      startedAt: "2026-12-30T10:00:00Z",
      finishedAt: "2026-12-30T10:00:00Z"
    });
    expect(buildEvolveNarrativeFacts(zero).durationMs).toBe(0);

    const inverted = parseEvolveRunDiagnostics({
      evolveRunId: "ev-3",
      stage: "failed",
      startedAt: "2026-12-30T10:05:00Z",
      finishedAt: "2026-12-30T10:00:00Z"
    });
    expect(buildEvolveNarrativeFacts(inverted).durationMs).toBeNull();

    const invalid = parseEvolveRunDiagnostics({
      evolveRunId: "ev-4",
      stage: "collecting",
      startedAt: "not-a-date",
      finishedAt: "2026-12-30T10:00:00Z"
    });
    expect(buildEvolveNarrativeFacts(invalid).durationMs).toBeNull();

    const missing = parseEvolveRunDiagnostics({
      evolveRunId: "ev-5",
      stage: "collecting",
      startedAt: "2026-12-30T10:00:00Z"
    });
    expect(buildEvolveNarrativeFacts(missing).durationMs).toBeNull();

    const evalOnly = parseEvalReportDiagnostics({ diagScore: 0.8 });
    expect(buildEvolveNarrativeFacts(evalOnly).durationMs).toBeNull();
    expect(buildEvolveNarrativeFacts(null).durationMs).toBeNull();
  });
});
