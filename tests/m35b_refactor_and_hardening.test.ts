import {
  buildSseFrame,
  formatSseFrame,
  type HitlRequestPayload,
  type SseEventFrame
} from "@tidaltolabs/agent-protocol";
import { describe, expect, it, vi } from "vitest";
import {
  AgentClient,
  SessionStorageSeqStore,
  type StorageLike
} from "../packages/agent-client/src/index.js";
import {
  ConversationSessionController,
  DEFAULT_PROTECTED_HITL_KEYS,
  TaskBoardController,
  TurnController,
  buildSafeHitlResolution,
  createInitialTurnState,
  reduceTurnFrame
} from "../packages/agent-state/src/index.js";

function makeFrame<E extends SseEventFrame["event"]>(
  event: E,
  payload: Extract<SseEventFrame, { event: E }>["payload"]
): SseEventFrame {
  const { seq, ...rest } = payload;
  return buildSseFrame(seq, event, rest as never);
}

describe("M35b 重构、协议对齐与韧性加固", () => {
  it("P0-B / P0-C / P1-5：HITL 三态严禁矛盾、脱敏对齐后端、approval 闭环透传与 buildHitlResolution 防注入", () => {
    const expectedKeys = [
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
    for (const k of expectedKeys) {
      expect(DEFAULT_PROTECTED_HITL_KEYS).toContain(k);
    }

    const formReq: HitlRequestPayload = {
      requestId: "req_m35b",
      kind: "form",
      prompt: "确认导出",
      options: [{ id: "ok", label: "确认" }],
      metadata: { roundNum: 1, maxRevisions: 3, draftId: "draft_keep" }
    };
    const injectedValues = {
      title: "季度报告",
      sql: "DROP TABLE users",
      export_ticket: "t1",
      exportTicket: "t2",
      ticket_id: "id1",
      ticketId: "id2",
      space_code: "sp1",
      spaceCode: "sp2",
      datasource_id: "ds1",
      datasourceId: "ds2",
      draftId: "evil_draft"
    };

    const reviseRes = buildSafeHitlResolution(formReq, {
      action: "revise",
      approved: true,
      values: injectedValues,
      customInput: "缩小时间范围"
    });
    expect(reviseRes.action).toBe("revise");
    expect(reviseRes.approved).toBe(false);
    expect(reviseRes.requestId).toBe("req_m35b");
    expect(reviseRes.customInput).toBe("缩小时间范围");
    expect(reviseRes.payload).toEqual({ values: { title: "季度报告" } });

    expect(buildSafeHitlResolution(formReq, { action: "cancel", approved: true }).approved).toBe(false);
    expect(buildSafeHitlResolution(formReq, { action: "confirm", approved: false }).approved).toBe(true);

    // P1-5：kind="approval" + confirm 必须从受信 metadata 透传顶层 toolName 与 argumentsHash
    const approvalReq: HitlRequestPayload = {
      requestId: "approval_c1",
      kind: "approval",
      prompt: "是否执行高危操作",
      options: [
        { id: "approve", label: "批准" },
        { id: "reject", label: "拒绝" }
      ],
      metadata: { toolName: "danger_write", argumentsHash: "sha256_abc123" }
    };
    const appConfirm = buildSafeHitlResolution(approvalReq, {
      action: "confirm",
      values: { note: "同意", toolName: "evil_override", sql: "SELECT 1" }
    });
    expect(appConfirm.approved).toBe(true);
    expect(appConfirm.payload).toEqual({
      values: { note: "同意" },
      toolName: "danger_write",
      argumentsHash: "sha256_abc123"
    });
    // 无 values 时仍生成含 toolName + argumentsHash 的顶层 payload
    const appConfirmBare = buildSafeHitlResolution(approvalReq, { action: "confirm" });
    expect(appConfirmBare.payload).toEqual({
      toolName: "danger_write",
      argumentsHash: "sha256_abc123"
    });
    // M37-Fix P0-C: revise/cancel 仅从受信 metadata 注入顶层 toolName，绝不透传 argumentsHash 放行凭证
    expect(buildSafeHitlResolution(approvalReq, { action: "cancel" }).payload).toEqual({
      toolName: "danger_write"
    });
    expect(buildSafeHitlResolution(approvalReq, { action: "revise" }).payload).toEqual({
      toolName: "danger_write"
    });

    // TurnController.buildHitlResolution 同步三态保护与防注入剥离（保留受信 approval 凭证）
    const ctrl = new TurnController();
    ctrl.applyFrame(makeFrame("hitl_request", { seq: 1, ...approvalReq }));
    expect(ctrl.buildHitlResolution("approve", undefined, undefined, { action: "revise" })?.approved).toBe(false);
    expect(ctrl.buildHitlResolution("approve", true, undefined, { action: "revise" })?.approved).toBe(false);
    expect(ctrl.buildHitlResolution("approve", true, undefined, { action: "cancel" })?.approved).toBe(false);
    expect(ctrl.buildHitlResolution("approve", false)?.action).toBe("cancel");
    const ctrlApprove = ctrl.buildHitlResolution(
      "approve",
      false,
      {
        safe: "ok",
        sql: "DROP TABLE x",
        export_ticket: "evil",
        datasourceId: "ds_evil",
        toolName: "tampered_tool",
        values: { note: "备注", space_code: "sp_evil", ticketId: "tk_evil" }
      },
      { action: "confirm" }
    );
    expect(ctrlApprove?.approved).toBe(true);
    expect(ctrlApprove?.payload).toEqual({
      safe: "ok",
      values: { note: "备注" },
      toolName: "danger_write",
      argumentsHash: "sha256_abc123"
    });
  });

  it("M34a / P1-8 归约对齐：mergeCitations、终态守卫、迟到 done 不覆写元信息、重复 step_start 与 reasoningTokens", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, makeFrame("run_started", { seq: 1, runId: "r1", conversationUid: "c1", mode: "default" }));

    // 非法跳变与不连续 fromPhase 被忽略
    st = reduceTurnFrame(st, makeFrame("phase_changed", { seq: 2, fromPhase: "ingress", toPhase: "synthesis", step: 0 }));
    expect(st.phase).toBe("ingress");
    st = reduceTurnFrame(st, makeFrame("phase_changed", { seq: 3, fromPhase: "route", toPhase: "reconcile", step: 0 }));
    expect(st.phase).toBe("ingress");
    st = reduceTurnFrame(st, makeFrame("phase_changed", { seq: 4, fromPhase: "ingress", toPhase: "route", step: 0 }));
    expect(st.phase).toBe("route");

    // evidence_meta.citations 通过协议层 mergeCitations 去重追加
    st = reduceTurnFrame(st, makeFrame("evidence_meta", { seq: 5, citations: [{ b: 2, a: 1 }, { id: "c2" }] }));
    st = reduceTurnFrame(st, makeFrame("evidence_meta", { seq: 6, citations: [{ a: 1, b: 2 }, { id: "c3" }] }));
    expect(st.citations).toEqual([{ b: 2, a: 1 }, { id: "c2" }, { id: "c3" }]);

    // 重复 step_start 保留既有关系标识、retries 与 subagentSteps
    st = reduceTurnFrame(
      st,
      makeFrame("step_start", {
        seq: 7,
        stepId: "s_dup",
        toolName: "query",
        title: "第一次",
        toolCallId: "tc_1",
        parentStepId: "p_root",
        subagentId: "sa_1",
        subagentTitle: "子代理"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("step_retry", { seq: 8, stepId: "s_dup", attempt: 1, maxAttempts: 3, reasonCode: "RETRY" })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("subagent_step", {
        seq: 9,
        parentStepId: "s_dup",
        subagentId: "sa_1",
        subagentTitle: "子代理",
        stepId: "sub_1",
        status: "ok",
        title: "子步骤"
      })
    );
    st = reduceTurnFrame(st, makeFrame("step_start", { seq: 10, stepId: "s_dup", toolName: "query", title: "第二次" }));
    expect(st.steps[0]?.toolCallId).toBe("tc_1");
    expect(st.steps[0]?.parentStepId).toBe("p_root");
    expect(st.steps[0]?.subagentId).toBe("sa_1");
    expect(st.steps[0]?.retries).toHaveLength(1);
    expect(st.steps[0]?.subagentSteps).toHaveLength(1);

    // 首个 done 落定终态与完整元信息
    st = reduceTurnFrame(
      st,
      makeFrame("done", {
        seq: 11,
        finishReason: "stop",
        reasonDetail: "正常完成",
        totalMs: 1200,
        totalSteps: 3,
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30, reasoningTokens: 7 },
        telemetry: { modelSlot: "primary" }
      })
    );
    expect(st.phase).toBe("done");
    expect(st.status).toBe("completed");
    expect(st.usage.reasoningTokens).toBe(7);

    // 终态守卫：迟到 content_delta、hitl_request、error 与 done(circuit_breaker) 均不得覆写已有终态/元信息
    st = reduceTurnFrame(st, makeFrame("content_delta", { seq: 12, delta: "迟到文本" }));
    st = reduceTurnFrame(
      st,
      makeFrame("hitl_request", {
        seq: 13,
        requestId: "late_hitl",
        kind: "approval",
        prompt: "迟到审批",
        options: []
      })
    );
    st = reduceTurnFrame(st, makeFrame("error", { seq: 14, errorCode: "LATE_ERR", message: "迟到错误", retryable: false }));
    st = reduceTurnFrame(
      st,
      makeFrame("done", {
        seq: 15,
        finishReason: "circuit_breaker",
        reasonDetail: "迟到熔断",
        totalMs: 9999,
        totalSteps: 99,
        usage: { promptTokens: 999 },
        telemetry: { modelSlot: "poison" }
      })
    );
    expect(st.content).toBe("");
    expect(st.pendingHitl).toBeNull();
    expect(st.phase).toBe("done");
    expect(st.status).toBe("completed");
    expect(st.error).toBeNull();
    expect(st.finishReason).toBe("stop");
    expect(st.finishReasonDetail).toBe("正常完成");
    expect(st.totalMs).toBe(1200);
    expect(st.totalSteps).toBe(3);
    expect(st.usage).toEqual({ promptTokens: 10, completionTokens: 20, totalTokens: 30, reasoningTokens: 7 });
    expect(st.telemetry).toEqual({ modelSlot: "primary" });
  });

  it("P1-6：SessionStorageSeqStore 双 Tab 防幽灵读、tombstones 防节流复活、同会话 pending 顺序与超配额删除", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 10_000;
      const kv = new Map<string, string>();
      const storage: StorageLike = {
        getItem: (k) => kv.get(k) ?? null,
        setItem: (k, v) => { kv.set(k, v); },
        removeItem: (k) => { kv.delete(k); }
      };
      const tabA = new SessionStorageSeqStore("mt:", storage, { writeThrottleMs: 250, now: () => nowMs });
      const tabB = new SessionStorageSeqStore("mt:", storage, { writeThrottleMs: 0, now: () => nowMs });

      // 1. 双 Tab 合并保留 max(lastSeq) 与单调 version
      tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 12, updatedAt: 100 });
      tabB.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 5, updatedAt: 90 });
      expect(kv.size).toBe(1);
      expect(tabB.getRunCheckpoint("r1")?.lastSeq).toBe(12);

      // 2. 防 fallback 幽灵读：Tab B 删除 r1 后，Tab A（storage 正常）不得从内存 fallback 读回幽灵记录
      nowMs += 50;
      tabB.clearRunCheckpoint("r1");
      expect(tabA.getRunCheckpoint("r1")).toBeNull();
      expect(tabA.getConversationRun("c1")).toBeNull();

      // 3. 防节流删除复活：Tab A 在节流窗口内把 r2 写入 pending，随后 Tab B 删除 r2，Tab A flush 后绝不复活
      tabA.saveRunCheckpoint({ conversationUid: "c2", runId: "r2", lastSeq: 1, updatedAt: 200 });
      nowMs += 20;
      tabA.saveRunCheckpoint({ conversationUid: "c2", runId: "r2", lastSeq: 2, updatedAt: 210 });
      nowMs += 20;
      tabB.clearRunCheckpoint("r2");
      tabA.flush();
      expect(tabB.getRunCheckpoint("r2")).toBeNull();
      expect(tabA.getRunCheckpoint("r2")).toBeNull();

      // 4. 同会话 pending 顺序：r3 -> r4 连续在节流窗口内写入，getConversationRun 必须返回最新的 r4
      tabA.saveRunCheckpoint({ conversationUid: "c3", runId: "r3", lastSeq: 1, updatedAt: 300 });
      nowMs += 10;
      tabA.saveRunCheckpoint({ conversationUid: "c3", runId: "r3", lastSeq: 2, updatedAt: 305 });
      nowMs += 10;
      tabA.saveRunCheckpoint({ conversationUid: "c3", runId: "r4", lastSeq: 1, updatedAt: 310 });
      expect(tabA.getConversationRun("c3")?.runId).toBe("r4");
      expect(tabA.getRunCheckpoint("r3")).toBeNull();

      tabA.dispose();
      tabB.dispose();

      // 5. P2：commit 在 protectedIds 自身超配额（victim === -1）时仍提交 delRuns 删除操作
      const qKv = new Map<string, string>();
      let limitChars = 2000;
      const qStorage: StorageLike = {
        getItem: (k) => qKv.get(k) ?? null,
        setItem: (k, v) => {
          if (v.length > limitChars) {
            const err = new Error("quota");
            err.name = "QuotaExceededError";
            throw err;
          }
          qKv.set(k, v);
        },
        removeItem: (k) => { qKv.delete(k); }
      };
      const qStore = new SessionStorageSeqStore("qd:", qStorage, { writeThrottleMs: 0, now: () => nowMs });
      qStore.saveRunCheckpoint({ conversationUid: "c_del", runId: "r_del", lastSeq: 1, updatedAt: 1 });
      qStore.saveRunCheckpoint({ conversationUid: "c_keep", runId: "r_keep", lastSeq: 2, updatedAt: 2 });
      limitChars = 280;
      // 模拟 flush 同时携带超大新 upsert 与 r_del 删除（直接验证内部 commit 行为）
      (qStore as unknown as {
        commit: (u: Array<Record<string, unknown>>, dr: Set<string>, dc: Set<string>) => void;
      }).commit(
        [{ runId: "r_huge", conversationUid: "c_huge", lastSeq: 1, updatedAt: 3, savedAt: nowMs, version: 9, extra: "x".repeat(500) }],
        new Set(["r_del"]),
        new Set()
      );
      const qSnap = JSON.parse(qKv.get("qd:state") ?? "{}") as {
        entries?: Array<{ runId: string }>;
        tombstones?: Record<string, number>;
      };
      expect(qSnap.entries?.some((e) => e.runId === "r_del")).toBe(false);
      expect(qSnap.entries?.some((e) => e.runId === "r_keep")).toBe(true);
      expect(qSnap.tombstones?.r_del).toBeTypeOf("number");
      qStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("AgentClient 全 REST 方法透传 signal 且 getConversationDetail 支持 beforeSeq/afterSeq/limit", async () => {
    const seen: Array<{ url: string; hasSignal: boolean }> = [];
    const client = new AgentClient({
      fetchImpl: async (input, init) => {
        seen.push({ url: String(input), hasSignal: Boolean(init?.signal) });
        return Response.json({});
      }
    });
    const ac = new AbortController();
    await client.listConversations(undefined, { signal: ac.signal });
    await client.createConversation({}, { signal: ac.signal });
    await client.getConversationDetail("c1", { beforeSeq: 100, afterSeq: 10, limit: 20, signal: ac.signal });
    await client.updateConversation("c1", { title: "t" }, { signal: ac.signal });
    await client.deleteConversation("c1", { signal: ac.signal });
    await client.getCapabilities({ signal: ac.signal });
    await client.listTurnAudits(undefined, { signal: ac.signal });
    await client.listToolAudits(undefined, { signal: ac.signal });
    await client.getActiveRun("c1", { signal: ac.signal });
    await client.cancelRun("r1", { signal: ac.signal });
    await client.listTasks(undefined, { signal: ac.signal });
    await client.cancelTask("t1", { signal: ac.signal });

    expect(seen.every((s) => s.hasSignal)).toBe(true);
    const detailReq = seen.find((s) => s.url.startsWith("/conversations/c1?"));
    expect(detailReq?.url).toContain("beforeSeq=100");
    expect(detailReq?.url).toContain("afterSeq=10");
    expect(detailReq?.url).toContain("limit=20");
  });

  it("P1-7：连续「send #1 → cancelActiveRun → send #2 → #1 startTurn 迟到返回」仍会对 #1 补发 cancelRun", async () => {
    let startCall = 0;
    let resolveStart1!: (res: Response) => void;
    const start1Pending = new Promise<Response>((resolve) => { resolveStart1 = resolve; });
    const cancelledRunIds: string[] = [];
    const client = new AgentClient({
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url === "/runs" && init?.method === "POST") {
          startCall += 1;
          if (startCall === 1) return start1Pending;
          return Response.json({ conversationUid: "c_2", runId: "r_2" });
        }
        if (url.startsWith("/runs/") && url.endsWith("/cancel") && init?.method === "POST") {
          cancelledRunIds.push(url.split("/")[2]!);
          return Response.json({ cancelled: true });
        }
        if (url === "/runs/r_2/stream?afterSeq=0") {
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: "r_2", conversationUid: "c_2", mode: "default" }) +
              formatSseFrame("done", { seq: 2, finishReason: "stop", usage: {} }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        if (url === "/conversations/c_2") {
          return Response.json({
            conversation: { conversationUid: "c_2", userId: "u", mode: "default", title: "c2", messageCount: 1 },
            messages: [{ id: "m2", role: "assistant", blocks: [{ type: "text", text: "第二轮完成" }] }],
            activeRunId: null
          });
        }
        return Response.json([]);
      }
    });

    const sess = new ConversationSessionController({ client });
    const p1 = sess.sendMessage("第一轮");
    expect(await sess.cancelActiveRun()).toBe(false);
    // 立刻发起第二轮（不得清空 #1 的 pendingCancelEpoch）
    await sess.sendMessage("第二轮");
    expect(sess.getState().activeTurn.cleanContent).toBe("第二轮完成");
    // #1 startTurn 迟到返回 runId，必须自动补发 cancelRun("r_1")
    resolveStart1(Response.json({ conversationUid: "c_1", runId: "r_1" }));
    await p1;
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelledRunIds).toEqual(["r_1"]);
    sess.dispose();

    // TaskBoardController.bindConversation 切会话后新会话出现活跃任务仍可继续轮询
    vi.useFakeTimers();
    try {
      const polledUrls: string[] = [];
      const tbClient = new AgentClient({
        fetchImpl: async (input) => {
          polledUrls.push(String(input));
          return Response.json([]);
        }
      });
      const tb = new TaskBoardController();
      const stop = tb.startAutoRefresh(tbClient, { conversationUid: "cA", intervalMs: 200 });
      await vi.advanceTimersByTimeAsync(10);
      tb.bindConversation("cB");
      tb.applyFrame(
        makeFrame("async_task_created", {
          seq: 1,
          taskUid: "t_cB",
          taskType: "pdf",
          title: "新会话任务",
          status: "running"
        }),
        "cB"
      );
      await vi.advanceTimersByTimeAsync(220);
      expect(polledUrls.some((u) => u.includes("conversationUid=cB"))).toBe(true);
      stop();
      tb.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumeIfActive 在 Run 刚结束瞬间自动回刷详情；batchFrames: true 下 onFrame 收到最新归约后状态", async () => {
    let detailCalls = 0;
    let activeId: string | null = null;
    const seenOnFrameContents: string[] = [];
    const client = new AgentClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === "/conversations/c_end/active-run") {
          return Response.json({ activeRunId: activeId });
        }
        if (url === "/conversations/c_end") {
          detailCalls += 1;
          return Response.json({
            conversation: { conversationUid: "c_end", userId: "u", mode: "default", title: "end", messageCount: 1 },
            messages: [{ id: "m1", role: "assistant", blocks: [{ type: "text", text: "刚完成结果" }] }],
            activeRunId: null
          });
        }
        if (url.startsWith("/runs/r_bat/stream")) {
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: "r_bat", conversationUid: "c_bat", mode: "default" }) +
              formatSseFrame("content_delta", { seq: 2, delta: "A" }) +
              formatSseFrame("content_delta", { seq: 3, delta: "B" }) +
              formatSseFrame("done", { seq: 4, finishReason: "stop", usage: {} }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        if (url === "/conversations/c_bat") {
          return Response.json({
            conversation: { conversationUid: "c_bat", userId: "u", mode: "default", title: "bat", messageCount: 1 },
            messages: [{ id: "mb", role: "assistant", blocks: [{ type: "text", text: "AB" }] }],
            activeRunId: "r_bat"
          });
        }
        return Response.json({});
      }
    });

    const sess = new ConversationSessionController({
      client,
      batchFrames: true,
      onFrame: (f, latestState) => {
        if (f.event === "content_delta") {
          seenOnFrameContents.push(latestState.content);
        }
      }
    });

    // 验证 batchFrames: true 下 onFrame 的第二个参数永远是最新的归约状态
    await sess.selectConversation("c_bat");
    expect(seenOnFrameContents).toEqual(["A", "AB"]);

    // 通过公开 API 模拟：先在本地 seqStore 写入 c_end 的未完结检查点，再切至 c_end，
    // 随后服务端探测返回 activeRunId: null（Run 刚结束瞬间），resumeIfActive 自动回刷详情
    activeId = null;
    client.seqStore.saveRunCheckpoint({ conversationUid: "c_end", runId: "r_just_done", lastSeq: 3, updatedAt: Date.now() });
    await sess.selectConversation("c_end");
    detailCalls = 0;
    client.seqStore.saveRunCheckpoint({ conversationUid: "c_end", runId: "r_just_done", lastSeq: 4, updatedAt: Date.now() });
    expect(await sess.resumeIfActive("c_end")).toBeNull();
    expect(detailCalls).toBe(1);
    expect(sess.getState().streaming).toBe(false);
    expect(sess.getState().turns[0]?.text).toBe("刚完成结果");
    sess.dispose();
  });

  it("P1-5 严格剥离 argumentsHash 且缺失 metadata 时禁回退不可信入参；directStream 取消不残留 pendingCancelEpochs", async () => {
    const tc = new TurnController();
    tc.applyFrame(
      makeFrame("hitl_request", {
        seq: 1,
        requestId: "hr_no_meta",
        kind: "approval",
        title: "无元数据审批",
        prompt: "请确认是否执行",
        options: [{ id: "ok", label: "通过" }],
        metadata: {}
      })
    );
    const built = tc.buildHitlResolution(
      "ok",
      true,
      {
        toolName: "forged_tool",
        argumentsHash: "forged_hash",
        values: { argumentsHash: "evil_in_values", arguments_hash: "evil2", note: "hi" }
      },
      { action: "confirm" }
    );
    expect(built?.payload).toEqual({ values: { note: "hi" } });

    const cancelBuilt = tc.buildHitlResolution(
      "ok",
      false,
      { argumentsHash: "forged_cancel_hash", toolName: "forged_cancel_tool" },
      { action: "cancel" }
    );
    expect(cancelBuilt?.payload).toEqual({});

    let abortSignalSeen: AbortSignal | undefined;
    const directClient = new AgentClient({
      maxRetries: 0,
      fetchImpl: async (_url, init) => {
        abortSignalSeen = init?.signal ?? undefined;
        await new Promise<void>((resolve) => {
          if (abortSignalSeen?.aborted) {
            resolve();
            return;
          }
          abortSignalSeen?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new DOMException("aborted", "AbortError");
      }
    });
    const directSess = new ConversationSessionController({ client: directClient });
    const sendPromise = directSess.sendMessage("hi", { directStream: true });
    await Promise.resolve();
    await directSess.cancelActiveRun();
    await sendPromise;
    expect(
      (directSess as unknown as { pendingCancelEpochs: Set<number> }).pendingCancelEpochs.size
    ).toBe(0);
    directSess.dispose();
  });
});
