import { formatSseFrame, parseSseFrame } from "@tidaltolabs/agent-protocol";
import { describe, expect, it, vi } from "vitest";
import { AgentClient, AgentClientError } from "../packages/agent-client/src/index.js";
import {
  ConversationSessionController,
  buildConvergenceSeriesLines,
  createInitialTurnState,
  dehydrateTurnState,
  hydratePersistedTurn,
  hydrateTurnState,
  normalizeCheckpointConvergencePoint,
  normalizeCheckpointSeriesState,
  normalizePersistedTurnSnapshot,
  reduceTurnFrame,
  toNullableFiniteScore
} from "../packages/agent-state/src/index.js";

function makeFrame(event: string, payload: Record<string, unknown>) {
  return parseSseFrame(formatSseFrame(event, payload));
}

describe("M46b · AgentClient Checkpoint 与演进可观测 API", () => {
  it("完整调用 5 类管理端点并支持查询参数、审阅提交与 Blob 下载", async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth?: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : undefined,
        auth: headers.get("Authorization")
      });

      if (url.includes("/checkpoints/ckpt_001/download")) {
        return new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), {
          status: 200,
          headers: {
            "Content-Type": "application/gzip",
            "Content-Disposition": 'attachment; filename="ckpt_demo_001.tar.gz"'
          }
        });
      }
      if (url.includes("/checkpoints/ckpt_001/review")) {
        return Response.json({
          checkpointId: "ckpt_001",
          status: "rejected",
          decision: "reject",
          reviewNote: "Holdout 集合波动偏大"
        });
      }
      if (url.includes("/checkpoints")) {
        return Response.json([
          {
            runtimeKey: "bigdata-data",
            checkpointId: "ckpt_001",
            appVersion: "1.3.0",
            appBaseCommit: "abcdef12",
            contentSha256: "a".repeat(64),
            status: "eval_passed",
            origin: "harness2_evolve"
          }
        ]);
      }
      if (url.includes("/routing") && init?.method === "PUT") {
        return Response.json({
          runtimeKey: "bigdata-data",
          activeCheckpointId: "ckpt_001",
          canaryRules: [{ checkpointId: "ckpt_002", percentage: 10 }]
        });
      }
      if (url.includes("/routing")) {
        return Response.json({
          runtimeKey: "bigdata-data",
          activeCheckpointId: "ckpt_000",
          canaryRules: []
        });
      }
      if (url.includes("/evolve/runs")) {
        return Response.json([
          {
            evolveRunId: "run_1",
            runtimeKey: "bigdata-data",
            appVersion: "1.3.0",
            stage: "awaiting_review",
            diagScore: 0.91,
            regressionScore: 1.0,
            holdoutScore: null
          }
        ]);
      }
      return new Response("not found", { status: 404 });
    };

    const client = new AgentClient({
      baseUrl: "https://admin.example.com",
      fetchImpl: mockFetch,
      getHeaders: () => ({ Authorization: "Bearer admin-tok" })
    });

    const list = await client.listCheckpoints({
      runtimeKey: "bigdata-data",
      status: "eval_passed",
      limit: 20
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.checkpointId).toBe("ckpt_001");

    const routing = await client.getRouting({ runtimeKey: "bigdata-data" });
    expect(routing.activeCheckpointId).toBe("ckpt_000");

    const updated = await client.updateRouting({
      runtimeKey: "bigdata-data",
      activeCheckpointId: "ckpt_001",
      canaryRules: [{ checkpointId: "ckpt_002", percentage: 10, superadminOnly: true }]
    });
    expect(updated.activeCheckpointId).toBe("ckpt_001");

    const reviewed = await client.reviewCheckpoint("ckpt_001", {
      decision: "reject",
      reason: "Holdout 集合波动偏大",
      runtimeKey: "bigdata-data"
    });
    expect(reviewed.status).toBe("rejected");
    expect(reviewed.reviewNote).toBe("Holdout 集合波动偏大");

    const archive = await client.downloadCheckpointArchive("ckpt_001", {
      runtimeKey: "bigdata-data"
    });
    expect(archive).toBeInstanceOf(Blob);
    expect(archive.size).toBe(4);
    expect(archive.type).toBe("application/gzip");

    const runs = await client.listEvolveRuns({ runtimeKey: "bigdata-data", stage: "awaiting_review" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.holdoutScore).toBeNull();

    expect(calls[0]?.url).toBe(
      "https://admin.example.com/checkpoints?runtimeKey=bigdata-data&status=eval_passed&limit=20"
    );
    expect(calls[2]?.method).toBe("PUT");
    expect(JSON.parse(calls[2]?.body ?? "{}")).toEqual({
      runtimeKey: "bigdata-data",
      activeCheckpointId: "ckpt_001",
      canaryRules: [{ checkpointId: "ckpt_002", percentage: 10, superadminOnly: true }]
    });
    expect(calls[3]?.method).toBe("POST");
    expect(JSON.parse(calls[3]?.body ?? "{}")).toEqual({
      decision: "reject",
      reason: "Holdout 集合波动偏大",
      runtimeKey: "bigdata-data"
    });
    expect(calls[4]?.url).toBe(
      "https://admin.example.com/checkpoints/ckpt_001/download?runtimeKey=bigdata-data"
    );
    expect(calls[5]?.url).toBe(
      "https://admin.example.com/evolve/runs?runtimeKey=bigdata-data&stage=awaiting_review"
    );
  });

  it("并发请求与 Blob 下载命中 401 时复用 single-flight 令牌刷新并仅刷新一次", async () => {
    let token = "expired";
    const refresh = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      token = "fresh";
    });
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth !== "Bearer fresh") {
        return new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "token expired" }), {
          status: 401
        });
      }
      if (url.includes("/download")) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "application/gzip" }
        });
      }
      if (url.includes("/evolve/runs")) {
        return Response.json([]);
      }
      return Response.json([]);
    };

    const client = new AgentClient({
      baseUrl: "https://admin.example.com",
      fetchImpl: mockFetch,
      getHeaders: () => ({ Authorization: `Bearer ${token}` }),
      onUnauthorized: refresh
    });

    const [ckpts, runs, blob] = await Promise.all([
      client.listCheckpoints({ runtimeKey: "rt1" }),
      client.listEvolveRuns({ runtimeKey: "rt1" }),
      client.downloadCheckpointArchive("ckpt_ok", { runtimeKey: "rt1" })
    ]);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(ckpts).toEqual([]);
    expect(runs).toEqual([]);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBe(3);
  });

  it("拒绝非法 checkpointId（对齐后端正则、Git ref 危险形式并覆盖 updateRouting）", async () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    const client = new AgentClient({
      baseUrl: "https://admin.example.com",
      fetchImpl: fetchMock
    });

    const badIds = [
      "",
      "   ",
      " ckpt_1",
      "ckpt_1 ",
      "ckpt 1",
      "../evil",
      "ckpt..v1",
      "a/b",
      "a\\b",
      "ckpt\0bad",
      "ckpt?x=1",
      "ckpt#frag",
      "-leading-dash",
      ".leading-dot",
      "_leading-underscore",
      "ckpt.lock",
      "ckpt.",
      "a".repeat(129)
    ];

    for (const badId of badIds) {
      await expect(client.downloadCheckpointArchive(badId)).rejects.toBeInstanceOf(AgentClientError);
      await expect(
        client.reviewCheckpoint(badId, { decision: "approve" })
      ).rejects.toMatchObject({ code: "INVALID_CHECKPOINT_ID" });
      await expect(
        client.updateRouting({ activeCheckpointId: badId })
      ).rejects.toMatchObject({ code: "INVALID_CHECKPOINT_ID" });
      await expect(
        client.updateRouting({
          activeCheckpointId: "ckpt_valid",
          canaryRules: [{ checkpointId: badId, percentage: 10 }]
        })
      ).rejects.toMatchObject({ code: "INVALID_CHECKPOINT_ID" });
    }

    // 边界合法值：1 字符与恰好 128 字符
    const valid128 = `a${"b".repeat(127)}`;
    await client.updateRouting({
      activeCheckpointId: "a",
      canaryRules: [{ checkpointId: valid128, superadminOnly: true }]
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("M46b · CheckpointSeriesState 与三线收敛曲线归一化", () => {
  it("toNullableFiniteScore 严禁将 null/undefined/空串/NaN/Infinity 伪造为 0", () => {
    expect(toNullableFiniteScore(null)).toBeNull();
    expect(toNullableFiniteScore(undefined)).toBeNull();
    expect(toNullableFiniteScore("")).toBeNull();
    expect(toNullableFiniteScore("   ")).toBeNull();
    expect(toNullableFiniteScore(Number.NaN)).toBeNull();
    expect(toNullableFiniteScore(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toNullableFiniteScore(false)).toBeNull();
    expect(toNullableFiniteScore("not-a-number")).toBeNull();
    expect(toNullableFiniteScore({})).toBeNull();

    expect(toNullableFiniteScore(0)).toBe(0);
    expect(toNullableFiniteScore("0")).toBe(0);
    expect(toNullableFiniteScore("0.8750")).toBeCloseTo(0.875, 6);
    expect(toNullableFiniteScore(1)).toBe(1);
  });

  it("支持 camelCase/snake_case 混合输入、时间排序、过滤与保留 null 断点", () => {
    const series = normalizeCheckpointSeriesState(
      [
        {
          evolve_run_id: "ev_2",
          runtime_key: "rt_a",
          app_version: "1.3.0",
          stage: "awaiting_review",
          result_checkpoint_id: "ckpt_2",
          diag_score: "0.8800",
          regression_score: "1.0000",
          holdout_score: null,
          tool_error_rate: "0.0200",
          avg_steps: "4.50",
          prompt_chars: 1200,
          tokens_used: 5000,
          cost_usd: "0.120000",
          started_at: "2026-12-29T02:00:00Z"
        },
        {
          evolveRunId: "ev_1",
          runtimeKey: "rt_a",
          appVersion: "1.3.0",
          stage: "promoted",
          resultCheckpointId: "ckpt_1",
          diagScore: 0.75,
          regressionScore: 0.98,
          holdoutScore: 0.72,
          toolErrorRate: 0.08,
          avgSteps: 6.2,
          promptChars: 1050,
          tokensUsed: 3000,
          costUsd: 0.08,
          startedAt: "2026-12-29T01:00:00Z"
        },
        {
          evolveRunId: "ev_3",
          runtimeKey: "rt_a",
          appVersion: "1.3.0",
          stage: "collecting",
          diagScore: undefined,
          regressionScore: "",
          holdoutScore: Number.NaN,
          toolErrorRate: 0,
          avgSteps: null,
          promptChars: null,
          tokensUsed: -10,
          costUsd: "bad",
          startedAt: "2026-12-29T03:00:00Z"
        },
        {
          evolveRunId: "ev_other_runtime",
          runtimeKey: "rt_b",
          appVersion: "1.3.0",
          stage: "promoted",
          diagScore: 0.99,
          startedAt: "2026-12-29T00:30:00Z"
        }
      ],
      { runtimeKey: "rt_a", appVersion: "1.3.0" }
    );

    expect(series.runtimeKey).toBe("rt_a");
    expect(series.appVersion).toBe("1.3.0");
    expect(series.points.map((p) => p.evolveRunId)).toEqual(["ev_1", "ev_2", "ev_3"]);
    expect(series.points[1]?.holdoutScore).toBeNull();
    expect(series.points[2]?.diagScore).toBeNull();
    expect(series.points[2]?.regressionScore).toBeNull();
    expect(series.points[2]?.holdoutScore).toBeNull();
    expect(series.points[2]?.toolErrorRate).toBe(0);
    expect(series.points[2]?.tokensUsed).toBe(0);
    expect(series.points[2]?.costUsd).toBe(0);

    expect(series.summary.diagScore.count).toBe(2);
    expect(series.summary.diagScore.latest).toBeCloseTo(0.88, 6);
    expect(series.summary.diagScore.delta).toBeCloseTo(0.13, 6);
    expect(series.summary.holdoutScore.count).toBe(1);
    expect(series.summary.holdoutScore.latest).toBeCloseTo(0.72, 6);
    expect(series.summary.holdoutScore.delta).toBeNull();
    expect(series.summary.toolErrorRate.min).toBe(0);
    expect(series.summary.totalTokensUsed).toBe(8000);
    expect(series.summary.totalCostUsd).toBeCloseTo(0.2, 6);

    const lines = buildConvergenceSeriesLines(series);
    expect(lines.labels).toEqual(["ckpt_1", "ckpt_2", "ev_3"]);
    expect(lines.diagScore).toEqual([0.75, 0.88, null]);
    expect(lines.regressionScore).toEqual([0.98, 1, null]);
    expect(lines.holdoutScore).toEqual([0.72, null, null]);
    expect(lines.toolErrorRate).toEqual([0.08, 0.02, 0]);
    expect(lines.avgSteps).toEqual([6.2, 4.5, null]);
    expect(lines.promptChars).toEqual([1050, 1200, null]);
    expect(lines.gradedCounts).toEqual({
      diagScore: 2,
      regressionScore: 2,
      holdoutScore: 1,
      toolErrorRate: 3,
      avgSteps: 2,
      promptChars: 2
    });
  });

  it("全未评分记录与单点兜底处理不产出 0", () => {
    const point = normalizeCheckpointConvergencePoint({}, 0);
    expect(point.label).toBe("#1");
    expect(point.diagScore).toBeNull();
    expect(point.regressionScore).toBeNull();
    expect(point.holdoutScore).toBeNull();

    const empty = normalizeCheckpointSeriesState([{ evolveRunId: "ungraded" }]);
    expect(empty.summary.diagScore).toEqual({
      count: 0,
      latest: null,
      min: null,
      max: null,
      delta: null
    });
  });
});

describe("M46b · TurnViewState 可选 Checkpoint 溯源三字段透传与零 diff 守卫", () => {
  it("未传 runtimeKey/checkpointId/checkpointSha 时严格省略键（与 v1.2.0 字节级一致）", () => {
    let st = createInitialTurnState();
    expect("runtimeKey" in st).toBe(false);
    expect("checkpointId" in st).toBe(false);
    expect("checkpointSha" in st).toBe(false);

    st = reduceTurnFrame(
      st,
      makeFrame("run_started", { seq: 1, runId: "r_legacy", conversationUid: "c_legacy", mode: "default" })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("done", { seq: 2, finishReason: "stop", usage: { totalTokens: 12 }, telemetry: {} })
    );
    expect(Object.hasOwn(st, "runtimeKey")).toBe(false);
    expect(Object.hasOwn(st, "checkpointId")).toBe(false);
    expect(Object.hasOwn(st, "checkpointSha")).toBe(false);

    const dehydrated = dehydrateTurnState(st) as unknown as Record<string, unknown>;
    expect(Object.hasOwn(dehydrated, "runtimeKey")).toBe(false);
    expect(Object.hasOwn(dehydrated, "checkpointId")).toBe(false);
    expect(Object.hasOwn(dehydrated, "checkpointSha")).toBe(false);

    const rehydrated = hydrateTurnState(dehydrateTurnState(st));
    expect(Object.hasOwn(rehydrated, "runtimeKey")).toBe(false);
    expect(Object.hasOwn(rehydrated, "checkpointId")).toBe(false);
    expect(Object.hasOwn(rehydrated, "checkpointSha")).toBe(false);
  });

  it("遵守 Pin-on-Ingress：run_started 锁定后不被后续帧覆写，缺失时可由 done / telemetry 补空", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(
      st,
      makeFrame("run_started", {
        seq: 1,
        runId: "r_pin",
        conversationUid: "c_pin",
        mode: "default",
        runtimeKey: "bigdata-data",
        checkpointId: "ckpt_v1",
        checkpointSha: "1".repeat(64)
      })
    );
    expect(st.runtimeKey).toBe("bigdata-data");
    expect(st.checkpointId).toBe("ckpt_v1");
    expect(st.checkpointSha).toBe("1".repeat(64));
    // 不重复进入 runStartedExtra
    expect(st.runStartedExtra).toBeUndefined();

    // 后续 done 试图携新版本覆写，应严格保持入口锁定值
    st = reduceTurnFrame(
      st,
      makeFrame("done", {
        seq: 2,
        finishReason: "stop",
        runtimeKey: "evil-runtime",
        checkpointId: "ckpt_v2",
        checkpointSha: "2".repeat(64),
        telemetry: { checkpointId: "ckpt_v3" }
      })
    );
    expect(st.runtimeKey).toBe("bigdata-data");
    expect(st.checkpointId).toBe("ckpt_v1");
    expect(st.checkpointSha).toBe("1".repeat(64));

    // 首帧携带空串/纯空白时不得阻断后续合法来源；done 顶层有字段时整体锁定，不拼接 telemetry 异源字段
    let stFill = createInitialTurnState();
    stFill = reduceTurnFrame(
      stFill,
      makeFrame("run_started", {
        seq: 1,
        runId: "r_fill",
        conversationUid: "c_fill",
        mode: "default",
        runtimeKey: "",
        checkpointId: "   ",
        checkpointSha: "\t\n"
      })
    );
    expect(Object.hasOwn(stFill, "runtimeKey")).toBe(false);
    expect(Object.hasOwn(stFill, "checkpointId")).toBe(false);
    expect(Object.hasOwn(stFill, "checkpointSha")).toBe(false);

    stFill = reduceTurnFrame(
      stFill,
      makeFrame("done", {
        seq: 2,
        finishReason: "stop",
        runtimeKey: "rt_fill",
        checkpointId: "ckpt_fill",
        telemetry: { checkpointSha: "3".repeat(64), checkpointId: "ignored" }
      })
    );
    expect(stFill.runtimeKey).toBe("rt_fill");
    expect(stFill.checkpointId).toBe("ckpt_fill");
    expect(Object.hasOwn(stFill, "checkpointSha")).toBe(false);

    // 防撕裂元组：首帧仅锁定 checkpointId 时，done 帧不得拼入其 checkpointSha
    let stPartial = createInitialTurnState();
    stPartial = reduceTurnFrame(
      stPartial,
      makeFrame("run_started", {
        seq: 1,
        runId: "r_partial",
        conversationUid: "c_partial",
        mode: "default",
        checkpointId: "ckpt_frame1"
      })
    );
    stPartial = reduceTurnFrame(
      stPartial,
      makeFrame("done", {
        seq: 2,
        finishReason: "stop",
        runtimeKey: "rt_frame2",
        checkpointId: "ckpt_frame2",
        checkpointSha: "5".repeat(64)
      })
    );
    expect(stPartial.checkpointId).toBe("ckpt_frame1");
    expect(Object.hasOwn(stPartial, "runtimeKey")).toBe(false);
    expect(Object.hasOwn(stPartial, "checkpointSha")).toBe(false);

    // 首帧与 done 顶层均无合法溯源时，从 done.telemetry 整体锁定三元组
    let stTelem = createInitialTurnState();
    stTelem = reduceTurnFrame(
      stTelem,
      makeFrame("run_started", {
        seq: 1,
        runId: "r_telem",
        conversationUid: "c_telem",
        mode: "default"
      })
    );
    stTelem = reduceTurnFrame(
      stTelem,
      makeFrame("done", {
        seq: 2,
        finishReason: "stop",
        runtimeKey: "   ",
        telemetry: {
          runtimeKey: "rt_telem",
          checkpointId: "ckpt_telem",
          checkpointSha: "6".repeat(64)
        }
      })
    );
    expect(stTelem.runtimeKey).toBe("rt_telem");
    expect(stTelem.checkpointId).toBe("ckpt_telem");
    expect(stTelem.checkpointSha).toBe("6".repeat(64));

    // 切换至新 runId 时应重置并重新采信新 Run 的溯源字段
    const nextRun = reduceTurnFrame(
      st,
      makeFrame("run_started", {
        seq: 1,
        runId: "r_new",
        conversationUid: "c_pin",
        mode: "default",
        runtimeKey: "rt_new"
      })
    );
    expect(nextRun.runtimeKey).toBe("rt_new");
    expect(Object.hasOwn(nextRun, "checkpointId")).toBe(false);
  });

  it("normalizePersistedTurnSnapshot 与 hydratePersistedTurn 支持 camelCase/snake_case 溯源往返并防撕裂", () => {
    const normalized = normalizePersistedTurnSnapshot({
      run_id: "r_hist",
      conversation_uid: "c_hist",
      mode: "assistant",
      runtime_key: "bigdata-data",
      checkpoint_id: "ckpt_hist",
      checkpoint_sha: "4".repeat(64),
      content: "已完成分析"
    }) as unknown as Record<string, unknown>;

    expect(normalized.runtimeKey).toBe("bigdata-data");
    expect(normalized.checkpointId).toBe("ckpt_hist");
    expect(normalized.checkpointSha).toBe("4".repeat(64));

    const view = hydratePersistedTurn(normalized);
    expect(view.runtimeKey).toBe("bigdata-data");
    expect(view.checkpointId).toBe("ckpt_hist");
    expect(view.checkpointSha).toBe("4".repeat(64));

    const dehydrated = dehydrateTurnState(view) as unknown as Record<string, unknown>;
    expect(dehydrated.runtimeKey).toBe("bigdata-data");
    expect(dehydrated.checkpointId).toBe("ckpt_hist");
    expect(dehydrated.checkpointSha).toBe("4".repeat(64));

    // 顶层为空白串时回退至 telemetry 整体三元组；顶层已有部分字段时不与 telemetry 撕裂拼接
    const fromTelem = normalizePersistedTurnSnapshot({
      run_id: "r_hist_telem",
      conversation_uid: "c_hist",
      mode: "assistant",
      runtime_key: "",
      checkpoint_id: "  ",
      telemetry: {
        runtime_key: "rt_from_telem",
        checkpoint_id: "ckpt_from_telem",
        checkpoint_sha: "7".repeat(64)
      }
    }) as unknown as Record<string, unknown>;
    expect(fromTelem.runtimeKey).toBe("rt_from_telem");
    expect(fromTelem.checkpointId).toBe("ckpt_from_telem");
    expect(fromTelem.checkpointSha).toBe("7".repeat(64));

    const noTear = normalizePersistedTurnSnapshot({
      run_id: "r_hist_notear",
      conversation_uid: "c_hist",
      mode: "assistant",
      runtime_key: "bigdata-data",
      checkpoint_id: "ckpt_hist",
      telemetry: { checkpoint_sha: "8".repeat(64) }
    }) as unknown as Record<string, unknown>;
    expect(noTear.runtimeKey).toBe("bigdata-data");
    expect(noTear.checkpointId).toBe("ckpt_hist");
    expect(Object.hasOwn(noTear, "checkpointSha")).toBe(false);
  });
});

describe("M46b · O2 拆分后 ConversationSessionController 核心回归", () => {
  it("无表 404 优雅降级并完整保留流式归约与 Checkpoint 溯源信息", async () => {
    const frames = [
      formatSseFrame("run_started", {
        seq: 1,
        runId: "r_s1",
        conversationUid: "c_s1",
        mode: "default",
        runtimeKey: "demo-rt",
        checkpointId: "ckpt_demo"
      }),
      formatSseFrame("content_delta", { seq: 2, delta: "你好世界" }),
      formatSseFrame("done", { seq: 3, finishReason: "stop" })
    ].join("");

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/runs")) {
        return Response.json({ conversationUid: "c_s1", runId: "r_s1" });
      }
      if (url.includes("/runs/r_s1/stream")) {
        return new Response(frames, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        });
      }
      return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    };

    const client = new AgentClient({ baseUrl: "https://api.example.com", fetchImpl: mockFetch });
    const session = new ConversationSessionController({ client });

    const cid = await session.sendMessage("请帮我分析");
    expect(cid).toBe("c_s1");
    expect(session.getState().streaming).toBe(false);
    expect(session.getState().error).toBeNull();
    expect(session.getState().activeTurn.runtimeKey).toBe("demo-rt");
    expect(session.getState().activeTurn.checkpointId).toBe("ckpt_demo");
    expect(session.getState().turns).toHaveLength(2);
    expect(session.getState().turns[1]?.text).toBe("你好世界");
    session.dispose();
  });
});
