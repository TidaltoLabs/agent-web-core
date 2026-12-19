import { formatSseFrame, type SseEventFrame } from "@tidaltolabs/agent-protocol";
import { describe, expect, it } from "vitest";
import { AgentClient, parseRawSseFrame } from "../packages/agent-client/src/index.js";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  createInitialTurnState,
  dehydrateTurnState,
  getTurnPhaseCategory,
  hydrateTurnState,
  reduceTurnFrame
} from "../packages/agent-state/src/index.js";

function makeFrame(event: SseEventFrame["event"], payload: Record<string, unknown>): SseEventFrame {
  return {
    event,
    seq: Number(payload.seq),
    payload: payload as unknown as SseEventFrame["payload"]
  };
}

describe("M07 (1.0.0-beta.4) agent-client 与 agent-state 加固验证", () => {
  it("AgentClient 捕获读流底层 TypeError 自动续流，并透传 credentials、unwrapResponse、endpoints 与 401 single-flight", async () => {
    const encoder = new TextEncoder();
    const seenUrls: string[] = [];
    const seenCredentials: Array<RequestCredentials | undefined> = [];
    let streamCalls = 0;

    const client = new AgentClient({
      baseUrl: "https://api.example.test",
      credentials: "include",
      endpoints: {
        streamTurnDirect: "/v1/ai/chat/stream",
        streamRun: (runId, afterSeq) => `/v1/ai/runs/${runId}/events?cursor=${afterSeq}`,
        capabilities: "/v1/ai/capabilities"
      },
      unwrapResponse: <T>(raw: unknown) => (raw as { data: T }).data,
      maxRetries: 2,
      initialBackoffMs: 1,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        seenCredentials.push(init?.credentials);

        if (url.endsWith("/v1/ai/capabilities")) {
          return Response.json({ code: 0, data: { modes: [{ name: "data" }] } });
        }

        streamCalls += 1;
        if (streamCalls === 1) {
          // 模拟直连流吐出 run_started + delta 后底层 TCP 突然报错 TypeError
          let step = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              step += 1;
              if (step === 1) {
                controller.enqueue(
                  encoder.encode(
                    formatSseFrame("run_started", { seq: 1, runId: "r_drop", conversationUid: "c_drop", mode: "data" }) +
                      formatSseFrame("content_delta", { seq: 2, delta: "前半段" })
                  )
                );
              } else {
                controller.error(new TypeError("network error: premature close"));
              }
            }
          });
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
        }

        // 第二次续流应携带自定义 endpoints.streamRun + credentials="include" + cursor=2
        const tail = [
          formatSseFrame("content_delta", { seq: 3, delta: "后半段" }),
          formatSseFrame("done", { seq: 4, finishReason: "stop", usage: {} })
        ].join("");
        return new Response(tail, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    });

    const caps = await client.getCapabilities();
    expect(caps.modes).toHaveLength(1);

    const received: string[] = [];
    const reconnects: number[] = [];
    const finalSeq = await client.streamTurnDirect(
      { message: "hi", mode: "data" },
      {
        autoResumeOnDisconnect: true,
        onFrame: (f) => received.push(`${f.seq}:${f.event}`),
        onReconnect: (info) => reconnects.push(info.afterSeq)
      }
    );

    expect(finalSeq).toBe(4);
    expect(received).toEqual(["1:run_started", "2:content_delta", "3:content_delta", "4:done"]);
    expect(reconnects).toEqual([2]);
    expect(seenUrls).toContain("https://api.example.test/v1/ai/runs/r_drop/events?cursor=2");
    expect(seenCredentials.every((c) => c === "include")).toBe(true);

    // 验证并发 401 刷新 single-flight 去重仅触发 1 次 onUnauthorized
    let refreshCount = 0;
    let authed = false;
    const authClient = new AgentClient({
      onUnauthorized: async () => {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        authed = true;
      },
      fetchImpl: async () => {
        if (!authed) {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({ modes: [] });
      }
    });
    await Promise.all([authClient.getCapabilities(), authClient.getCapabilities(), authClient.getCapabilities()]);
    expect(refreshCount).toBe(1);

    // P1-6: 用户 onFrame 回调异常不得被误判为网络断流触发自动续流
    let badCbReconnects = 0;
    const cbErrClient = new AgentClient({
      maxRetries: 2,
      initialBackoffMs: 1,
      endpoints: { tasks: "/v1/ai/tasks?scope=mine" },
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("/v1/ai/tasks")) {
          // P1-7: 自定义 endpoint 已含 ? 时必须使用 & 拼接
          expect(url).toBe("/v1/ai/tasks?scope=mine&conversationUid=c_q");
          return Response.json([]);
        }
        const sse = formatSseFrame("run_started", { seq: 1, runId: "r_cb", conversationUid: "c_cb", mode: "data" });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    });
    await cbErrClient.listTasks({ conversationUid: "c_q" });
    await expect(
      cbErrClient.streamTurnDirect(
        { message: "hi" },
        {
          autoResumeOnDisconnect: true,
          onFrame: () => {
            throw new TypeError("ui callback bug");
          },
          onReconnect: () => {
            badCbReconnects += 1;
          }
        }
      )
    ).rejects.toThrow("ui callback bug");
    expect(badCbReconnects).toBe(0);

    // 验证 parseRawSseFrame 防换行注入且保留合法载荷
    const parsed = parseRawSseFrame({
      id: "1\n",
      event: "content_delta\r",
      data: '{"seq":1,"delta":"  保留前导空格"}'
    });
    expect(parsed.event).toBe("content_delta");
    expect((parsed.payload as { delta: string }).delta).toBe("  保留前导空格");
  });

  it("reduceTurnFrame 双端对齐：不越权猜 phase、step_start 重入清零、终态收敛 running 步骤与脱水往返无损", () => {
    let state = createInitialTurnState();
    state = { ...state, extra: { hostTag: "custom-slot" } };
    state = reduceTurnFrame(
      state,
      makeFrame("run_started", { seq: 1, runId: "r_lt", conversationUid: "c_lt", mode: "data" })
    );
    state = reduceTurnFrame(
      state,
      makeFrame("phase_changed", { seq: 2, fromPhase: "ingress", toPhase: "route", step: 0 })
    );
    expect(getTurnPhaseCategory(state.phase)).toBe("preparing");

    // step_start 不再越权猜阶段，严格保持当前 route 阶段并保留 toolCallId/parentStepId/subagentId
    state = reduceTurnFrame(
      state,
      makeFrame("step_start", {
        seq: 3,
        stepId: "s1",
        toolName: "query",
        title: "查数",
        toolCallId: "tc_1",
        parentStepId: "p_0",
        subagentId: "sa_1",
        subagentTitle: "子代理"
      })
    );
    expect(state.phase).toBe("route");
    expect(state.steps[0]?.toolCallId).toBe("tc_1");
    expect(state.steps[0]?.parentStepId).toBe("p_0");

    // 仅由合法的 phase_changed 链推进至 act_tools
    state = reduceTurnFrame(
      state,
      makeFrame("phase_changed", { seq: 4, fromPhase: "route", toPhase: "reconcile", step: 1 })
    );
    state = reduceTurnFrame(
      state,
      makeFrame("phase_changed", { seq: 5, fromPhase: "reconcile", toPhase: "call_llm", step: 1 })
    );
    state = reduceTurnFrame(
      state,
      makeFrame("phase_changed", { seq: 6, fromPhase: "call_llm", toPhase: "act_tools", step: 1 })
    );
    expect(state.phase).toBe("act_tools");
    expect(getTurnPhaseCategory(state.phase)).toBe("executing");

    // 先结束一次再同名 step_start 重入，旧终态字段必须清零
    state = reduceTurnFrame(
      state,
      makeFrame("step_end", { seq: 7, stepId: "s1", status: "error", latencyMs: 88, errorCode: "OLD_ERR" })
    );
    state = reduceTurnFrame(
      state,
      makeFrame("step_start", { seq: 8, stepId: "s1", toolName: "query", title: "重试查数" })
    );
    expect(state.steps[0]?.status).toBe("running");
    expect(state.steps[0]?.errorCode).toBeNull();
    expect(state.steps[0]?.ok).toBeNull();

    // 嵌套 running 子步骤
    state = reduceTurnFrame(
      state,
      makeFrame("subagent_step", {
        seq: 9,
        parentStepId: "s1",
        stepId: "sub1",
        subagentId: "sa_1",
        subagentTitle: "子代理",
        title: "子步骤",
        status: "running"
      })
    );

    // HITL 请求透传自定义输入字段且不抢先覆写 phase
    state = reduceTurnFrame(
      state,
      makeFrame("hitl_request", {
        seq: 10,
        requestId: "req_h1",
        kind: "form",
        prompt: "请确认",
        options: [{ id: "confirm", label: "确认" }],
        allowCustomInput: true,
        customInputLabel: "其他补充意见",
        customInputPlaceholder: "可直接输入调整要求"
      })
    );
    expect(state.pendingHitl?.allowCustomInput).toBe(true);
    expect(state.pendingHitl?.customInputLabel).toBe("其他补充意见");
    expect(state.phase).toBe("act_tools");

    // done 帧：强制终态 phase，保留实时 transitions，收敛残余 running 步骤为 warn
    state = reduceTurnFrame(
      state,
      makeFrame("done", {
        seq: 11,
        finishReason: "stop",
        usage: {},
        telemetry: {
          phase: "finalize",
          transitions: [{ fromPhase: "ingress", toPhase: "done", step: 1, timestampMs: 100 }]
        }
      })
    );
    expect(state.phase).toBe("done");
    expect(getTurnPhaseCategory(state.phase)).toBe("terminal");
    expect(state.transitions).toHaveLength(4);
    expect(state.transitions[0]?.toPhase).toBe("route");
    expect(state.transitions[3]?.toPhase).toBe("act_tools");
    expect(state.steps[0]?.status).toBe("warn");
    expect(state.steps[0]?.subagentSteps[0]?.status).toBe("warn");
    expect(state.extra?.hostTag).toBe("custom-slot");

    // 终态后迟到的 phase_changed 必须被忽略
    const afterLate = reduceTurnFrame(
      state,
      makeFrame("phase_changed", { seq: 12, fromPhase: "done", toPhase: "call_llm", step: 2 })
    );
    expect(afterLate.phase).toBe("done");

    // dehydrateTurnState + hydrateTurnState + TurnController.loadState 往返无损（含 P1-9 父子 4 字段）
    const snap = dehydrateTurnState(state);
    const rehydrated = hydrateTurnState(snap);
    expect(rehydrated.phase).toBe("done");
    expect(rehydrated.steps[0]?.status).toBe("warn");
    expect(rehydrated.steps[0]?.toolCallId).toBe("tc_1");
    expect(rehydrated.steps[0]?.parentStepId).toBe("p_0");
    expect(rehydrated.steps[0]?.subagentId).toBe("sa_1");
    expect(rehydrated.steps[0]?.subagentTitle).toBe("子代理");
    expect(rehydrated.pendingHitl?.customInputLabel).toBe("其他补充意见");

    const ctrl = new TurnController();
    ctrl.loadState(rehydrated);
    const revRes = ctrl.buildHitlResolution("", undefined, undefined, {
      action: "revise",
      customInput: "我要改时间范围"
    });
    expect(revRes).toEqual({
      requestId: "req_h1",
      selectedOptionId: "",
      approved: false,
      action: "revise",
      customInput: "我要改时间范围"
    });
    const cancelForm = ctrl.buildFormHitlResolution({ k: 1 }, ["cancel"], true, {
      action: "cancel",
      customInput: "暂不需要"
    });
    expect(cancelForm?.approved).toBe(false);
    expect(cancelForm?.action).toBe("cancel");
    expect(cancelForm?.customInput).toBe("暂不需要");
  });

  it("reduceTurnFrame 双端对齐：实时轨为空不越权补齐 transitions、parked_hitl 终态与阶段分类全分支", () => {
    // 实时轨为空时，done.telemetry.transitions 不再越权补齐；仅 hydrateTurnState 保留标准 camelCase transitions
    let emptyTr = createInitialTurnState();
    emptyTr = reduceTurnFrame(
      emptyTr,
      makeFrame("done", {
        seq: 1,
        finishReason: "stop",
        usage: {},
        telemetry: {
          transitions: [{ from_phase: "ingress", to_phase: "done", reason: "fast", step: 0, timestamp_ms: 123 }]
        }
      })
    );
    expect(emptyTr.transitions).toEqual([]);
    const camelHydrated = hydrateTurnState({
      ...dehydrateTurnState(emptyTr),
      transitions: [{ fromPhase: "ingress", toPhase: "done", reason: "fast", step: 0, timestampMs: 123 }]
    });
    expect(camelHydrated.transitions[0]).toEqual({
      fromPhase: "ingress",
      toPhase: "done",
      reason: "fast",
      step: 0,
      timestampMs: 123
    });

    // P1-8: parked_hitl 同样属于终态集合，迟到 phase_changed 必须被忽略
    let hitlParked = createInitialTurnState();
    hitlParked = reduceTurnFrame(
      hitlParked,
      makeFrame("phase_changed", { seq: 1, fromPhase: "route", toPhase: "parked_hitl", step: 0 })
    );
    hitlParked = reduceTurnFrame(
      hitlParked,
      makeFrame("phase_changed", { seq: 2, fromPhase: "parked_hitl", toPhase: "call_llm", step: 1 })
    );
    expect(hitlParked.phase).toBe("parked_hitl");

    // 额外覆盖 getTurnPhaseCategory 其余分支
    expect(getTurnPhaseCategory("call_llm")).toBe("thinking");
    expect(getTurnPhaseCategory("exit_gate")).toBe("synthesizing");
    expect(getTurnPhaseCategory("parked_hitl")).toBe("paused");
    expect(getTurnPhaseCategory(null)).toBe("preparing");
  });

  it("reduceTurnFrame error 帧收敛与富产物脱水往返", () => {
    let errTurn = createInitialTurnState();
    errTurn = reduceTurnFrame(
      errTurn,
      makeFrame("step_start", { seq: 1, stepId: "se1", toolName: "t", title: "运行中" })
    );
    errTurn = reduceTurnFrame(
      errTurn,
      makeFrame("step_retry", { seq: 2, stepId: "se1", attempt: 1, maxAttempts: 2, reasonCode: "RETRY" })
    );
    errTurn = reduceTurnFrame(
      errTurn,
      makeFrame("chart", { seq: 3, chartId: "ch1", chartType: "bar", title: "柱图", option: { xAxis: {} } })
    );
    errTurn = reduceTurnFrame(
      errTurn,
      makeFrame("custom_artifact", {
        seq: 4,
        artifactId: "a1",
        artifactType: "report_plan",
        title: "大纲",
        mode: "replace",
        data: { outline: ["一"] },
        metadata: { v: 1 }
      })
    );
    errTurn = reduceTurnFrame(
      errTurn,
      makeFrame("evidence_table", {
        seq: 5,
        tableId: "tb1",
        title: "表1",
        columns: ["c1"],
        rows: [[1]],
        totalRows: 1,
        truncated: false
      })
    );
    errTurn = reduceTurnFrame(
      errTurn,
      makeFrame("async_task_created", {
        seq: 6,
        taskUid: "tk_e1",
        taskType: "export",
        title: "导出",
        status: "queued"
      })
    );
    errTurn = reduceTurnFrame(
      errTurn,
      makeFrame("error", { seq: 7, errorCode: "UPSTREAM_ERR", message: "上游异常", retryable: true })
    );
    expect(errTurn.steps[0]?.status).toBe("error");
    const errSnap = dehydrateTurnState(errTurn);
    expect(errSnap.charts).toHaveLength(1);
    expect(errSnap.customArtifacts).toHaveLength(1);
    expect(errSnap.evidenceTables).toHaveLength(1);
    expect(errSnap.tasks).toHaveLength(1);
    expect(errSnap.error?.errorCode).toBe("UPSTREAM_ERR");
  });

  it("ConversationSessionController 消除 done->detail 解锁竞态，TaskBoardController 保留在途 SSE 新任务并驱逐终态覆盖", async () => {
    let releaseDetail!: () => void;
    const detailGate = new Promise<void>((r) => {
      releaseDetail = r;
    });
    const detailStarted = new Promise<void>((resolve) => {
      // 仅用于同步等待 getConversationDetail 被调用
      void resolve;
    });
    let markDetailStarted!: () => void;
    const waitDetailStarted = new Promise<void>((r) => {
      markDetailStarted = r;
    });

    const client = new AgentClient({
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url === "/runs/stream" && method === "POST") {
          const sse = [
            formatSseFrame("run_started", { seq: 1, runId: "r_race", conversationUid: "c_race", mode: "data" }),
            formatSseFrame("content_delta", { seq: 2, delta: "ok" }),
            formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} })
          ].join("");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (url === "/conversations/c_race") {
          markDetailStarted();
          await detailGate;
          return Response.json({
            conversation: { conversationUid: "c_race", userId: "u1", mode: "data", title: "race", messageCount: 2 },
            messages: [
              { id: "m1", role: "user", blocks: [{ type: "text", text: "q" }] },
              { id: "m2", role: "assistant", blocks: [{ type: "text", text: "ok" }] }
            ],
            activeRunId: null
          });
        }
        return Response.json({});
      }
    });
    void detailStarted;

    const session = new ConversationSessionController({ client, batchFrames: false });
    const sendPromise = session.sendMessage("q", { directStream: true });
    await waitDetailStarted;
    // done 帧虽已消费完毕，但在 getConversationDetail 返回前 streaming 仍应为 true，防止提前解锁发送
    expect(session.getState().activeTurn.status).toBe("completed");
    expect(session.getState().streaming).toBe(true);
    releaseDetail();
    await sendPromise;
    expect(session.getState().streaming).toBe(false);
    expect(session.getState().activeRunId).toBeNull();

    // P0-5: 从流式会话切换到空闲会话后 streaming 必须立即复位为 false；外部直驱 turnController 结束后同样复位
    const switchClient = new AgentClient({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/conversations/c_idle") {
          return Response.json({
            conversation: { conversationUid: "c_idle", userId: "u1", mode: "data", title: "idle", messageCount: 0 },
            messages: [],
            activeRunId: null
          });
        }
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }
    });
    const switchSession = new ConversationSessionController({ client: switchClient, batchFrames: false });
    const hanging = switchSession.sendMessage("hang", { directStream: true }).catch(() => "");
    expect(switchSession.getState().streaming).toBe(true);
    await switchSession.selectConversation("c_idle");
    expect(switchSession.getState().streaming).toBe(false);
    expect(switchSession.getState().activeRunId).toBeNull();
    await hanging;
    switchSession.turnController.applyFrame(
      makeFrame("run_started", { seq: 1, runId: "r_ext", conversationUid: "c_idle", mode: "data" })
    );
    expect(switchSession.getState().streaming).toBe(true);
    switchSession.turnController.applyFrame(makeFrame("done", { seq: 2, finishReason: "stop", usage: {} }));
    expect(switchSession.getState().streaming).toBe(false);
    expect(switchSession.getState().activeRunId).toBeNull();
    switchSession.dispose();
    session.dispose();

    // TaskBoardController: refresh 在途收到 async_task_created 不应被吞噬；终态与 cancelTask 自动驱逐 liveOverrides
    let releaseTasks!: () => void;
    const tasksGate = new Promise<void>((r) => {
      releaseTasks = r;
    });
    let markTasksStarted!: () => void;
    const waitTasksStarted = new Promise<void>((r) => {
      markTasksStarted = r;
    });
    const tbClient = new AgentClient({
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/cancel") && init?.method === "POST") {
          return Response.json({ cancelled: true });
        }
        markTasksStarted();
        await tasksGate;
        return Response.json([
          { taskUid: "tk_old", taskType: "export", title: "旧任务", status: "succeeded", progressPct: 100 }
        ]);
      }
    });
    const board = new TaskBoardController();
    board.setLiveOverride("tk_old", { progressPct: 45, stage: "stale_local" });
    const refreshPromise = board.refresh(tbClient);
    await waitTasksStarted;
    // 在 REST 请求尚未返回时，SSE 推送了一个新任务 tk_live
    board.applyFrame(
      makeFrame("async_task_created", {
        seq: 1,
        taskUid: "tk_live",
        taskType: "deep_report",
        title: "在途新建任务",
        status: "queued"
      })
    );
    releaseTasks();
    await refreshPromise;

    const uids = board.getState().tasks.map((t) => t.taskUid);
    expect(uids).toContain("tk_old");
    expect(uids).toContain("tk_live");
    // tk_old 已终态，其旧 liveOverride 必须已被驱逐，progressPct 反映权威值 100
    const oldTask = board.getState().tasks.find((t) => t.taskUid === "tk_old");
    expect(oldTask?.progressPct).toBe(100);
    expect(oldTask?.stage).not.toBe("stale_local");

    // P1-10: cancelTask 同样驱逐 liveOverrides
    board.setLiveOverride("tk_live", { stage: "stale_cancel_stage", progressPct: 80 });
    expect(await board.cancelTask(tbClient, "tk_live")).toBe(true);
    const cancelledLive = board.getState().tasks.find((t) => t.taskUid === "tk_live");
    expect(cancelledLive?.status).toBe("cancelled");
    expect(cancelledLive?.stage).not.toBe("stale_cancel_stage");
  });
});
