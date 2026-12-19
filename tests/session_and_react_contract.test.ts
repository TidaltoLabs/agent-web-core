import { formatSseFrame, parseSseFrame, type CanonicalMessage, type TurnSnapshot } from "@tidaltolabs/agent-protocol";
import { describe, expect, it } from "vitest";
import {
  AgentClient,
  type ModeCapabilityItem,
  type PluginCapabilityItem
} from "../packages/agent-client/src/index.js";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  createFrameBatcher,
  createInitialTurnState,
  dedupeTurnDeliverables,
  hydrateTurnState,
  normalizeConversationTurns,
  reduceTurnFrame
} from "../packages/agent-state/src/index.js";

function makeFrame(event: string, payload: Record<string, unknown>) {
  return parseSseFrame(formatSseFrame(event as never, payload as never));
}

describe("0.4.0 React useSyncExternalStore 兼容、快照水合与多轮编排", () => {
  it("TurnController / TaskBoardController / ConversationSessionController 必须满足解构绑定与快照引用稳定契约", () => {
    const client = new AgentClient({ fetchImpl: async () => Response.json([]) });
    const turn = new TurnController();
    const board = new TaskBoardController();
    const session = new ConversationSessionController({ client });

    // 解构出 getState / subscribe 后不丢 this 上下文，且未发生变更时连续调用引用严格相等
    const { getState: getTurn, subscribe: subTurn } = turn;
    const { getState: getBoard, subscribe: subBoard } = board;
    const { getState: getSession, subscribe: subSession } = session;

    expect(Object.is(getTurn(), getTurn())).toBe(true);
    expect(Object.is(getBoard(), getBoard())).toBe(true);
    expect(Object.is(getSession(), getSession())).toBe(true);

    // 默认 subscribe 注册同步栈内不立即回调，满足 React useSyncExternalStore 协议
    let turnCalls = 0;
    let boardCalls = 0;
    let sessionCalls = 0;
    const un1 = subTurn(() => {
      turnCalls += 1;
    });
    const un2 = subBoard(() => {
      boardCalls += 1;
    });
    const un3 = subSession(() => {
      sessionCalls += 1;
    });
    expect([turnCalls, boardCalls, sessionCalls]).toEqual([0, 0, 0]);

    const prevBoardRef = getBoard();
    board.applyFrame(
      makeFrame("async_task_created", {
        seq: 1,
        taskUid: "t_react",
        taskType: "export",
        title: "任务",
        status: "queued"
      })
    );
    expect(boardCalls).toBe(1);
    expect(Object.is(prevBoardRef, getBoard())).toBe(false);
    expect(Object.is(getBoard(), getBoard())).toBe(true);

    un1();
    un2();
    un3();
    session.dispose();
  });

  it("支持 custom_artifact replace/merge/append、hydrateTurnState 无损恢复与 buildFormHitlResolution", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, makeFrame("run_started", { seq: 1, runId: "r_art", conversationUid: "c_art", mode: "canvas" }));
    st = reduceTurnFrame(
      st,
      makeFrame("custom_artifact", {
        seq: 2,
        artifactId: "doc_1",
        artifactType: "canvas",
        title: "初版画布",
        mode: "replace",
        data: { items: ["节1"], body: "正文A" },
        schemaVersion: "1.0"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("custom_artifact", {
        seq: 3,
        artifactId: "doc_1",
        artifactType: "canvas",
        title: "更新画布",
        mode: "merge",
        data: { subtitle: "副标题" }
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("custom_artifact", {
        seq: 4,
        artifactId: "doc_1",
        artifactType: "canvas",
        title: "更新画布",
        mode: "append",
        data: { items: ["节2"], body: "+正文B", extraFlag: true }
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("content_delta", {
        seq: 5,
        delta: "请点击查看：\n[[artifact:canvas:doc_1]]\n[[artifact:canvas:missing]]"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("hitl_request", {
        seq: 6,
        requestId: "req_form",
        kind: "form",
        prompt: "请补充表单",
        options: [{ id: "opt1", label: "选项1" }],
        multiSelect: true,
        fields: [{ name: "title", label: "标题", fieldType: "text", required: true }]
      })
    );
    st = reduceTurnFrame(st, makeFrame("done", { seq: 7, finishReason: "hitl_paused", usage: {} }));

    expect(st.customArtifacts).toHaveLength(1);
    expect(st.customArtifacts[0]?.data).toEqual({
      items: ["节1", "节2"],
      body: "正文A+正文B",
      subtitle: "副标题",
      extraFlag: true
    });
    expect(st.cleanContent).toContain("[[artifact:canvas:doc_1]]");
    expect(st.cleanContent).not.toContain("missing");
    expect(st.artifactPlaceholders).toEqual([{ artifactType: "canvas", artifactId: "doc_1" }]);

    // 动态表单 HITL 回执构造
    const ctrl = new TurnController();
    const snapshot: TurnSnapshot = {
      runId: "r_art",
      conversationUid: "c_art",
      mode: "canvas",
      status: "awaiting_hitl",
      finishReason: "hitl_paused",
      thinkingText: "先分析结构",
      thinkingElapsedMs: 120,
      content: st.content,
      cleanContent: st.cleanContent,
      steps: [
        {
          stepId: "s1",
          toolName: "canvas_edit",
          title: "编辑画布",
          status: "ok",
          latencyMs: 50,
          retries: [
            { attempt: 1, maxAttempts: 2, reasonCode: "RETRY_1", reasonText: "重试", fixHint: "hint" }
          ],
          subagentSteps: [
            {
              stepId: "ss1",
              subagentId: "sub1",
              subagentTitle: "子任务",
              title: "子步骤",
              status: "ok",
              summary: "done"
            }
          ]
        }
      ],
      charts: [{ chartId: "ch1", chartType: "bar", title: "柱图", option: {} }],
      customArtifacts: st.customArtifacts,
      evidenceTables: [
        {
          tableId: "tb1",
          title: "汇总表",
          columns: ["A"],
          rows: [[1]],
          totalRows: 1,
          metadata: { scopeCode: "org.a", scopeName: "空间A" }
        }
      ],
      citations: [{ label: "源" }],
      evidenceMeta: { k: "v" },
      contextCompacted: { beforeTokens: 500, afterTokens: 200, keptMessages: 2 },
      pendingHitl: st.pendingHitl,
      tasks: [
        { taskUid: "tk1", taskType: "pdf", title: "PDF", status: "succeeded", progressPct: 100 }
      ],
      usage: { totalTokens: 88 },
      error: { errorCode: "WARN_CODE", message: "提示", retryable: false }
    };
    ctrl.hydrate(snapshot);
    const hydrated = ctrl.getState();
    expect(hydrated.thinking.collapsed).toBe(true);
    expect(hydrated.customArtifacts[0]?.title).toBe("更新画布");
    expect(hydrated.chartsById["ch1"]?.title).toBe("柱图");
    expect(hydrated.evidenceTables[0]?.metadata).toEqual({ scopeCode: "org.a", scopeName: "空间A" });
    expect(hydrated.steps[0]?.retries).toHaveLength(1);
    expect(hydrated.steps[0]?.subagentSteps).toHaveLength(1);
    expect(hydrated.contextCompacted?.afterTokens).toBe(200);
    expect(hydrated.tasks["tk1"]?.status).toBe("succeeded");
    expect(hydrated.error?.errorCode).toBe("WARN_CODE");
    expect(ctrl.buildFormHitlResolution({ title: "我的方案" }, ["opt1"])).toEqual({
      requestId: "req_form",
      selectedOptionId: "opt1",
      selectedOptionIds: ["opt1"],
      approved: true,
      action: "confirm",
      payload: {
        values: { title: "我的方案" },
        selectedOptionIds: ["opt1"]
      }
    });
    expect(ctrl.buildFormHitlResolution({ title: "仅表单" })).toEqual({
      requestId: "req_form",
      selectedOptionId: "opt1",
      approved: true,
      action: "confirm",
      payload: {
        values: { title: "仅表单" }
      }
    });

    const deduped = dedupeTurnDeliverables([
      hydrated,
      hydrateTurnState(snapshot),
      { chartsById: { ch2: { chartId: "ch2", chartType: "pie", title: "饼图", option: {} } }, customArtifacts: [], evidenceTables: [] }
    ]);
    expect(deduped.charts).toHaveLength(2);
    expect(deduped.customArtifacts).toHaveLength(1);
    expect(hydrateTurnState(snapshot).status).toBe("awaiting_hitl");

    const normalized = normalizeConversationTurns([
      { id: "m0", role: "tool", blocks: [{ type: "tool_result", callId: "c1", name: "t", content: "ignored", isError: false }] },
      { id: "m1", role: "user", blocks: [{ type: "text", text: "生成画布" }] },
      {
        id: "m1b",
        role: "assistant",
        blocks: [
          { type: "thinking", thinking: "简单思考" },
          { type: "text", text: "纯文本恢复" },
          { type: "artifact_ref", taskUid: "tk_r", taskType: "report", title: "报告", status: "succeeded" }
        ]
      },
      {
        id: "m2",
        role: "assistant",
        blocks: [{ type: "text", text: st.cleanContent }],
        metadata: { turnSnapshot: snapshot }
      }
    ] satisfies CanonicalMessage[]);
    expect(normalized).toHaveLength(3);
    expect(normalized[1]?.artifactRefs).toHaveLength(1);
    expect(normalized[1]?.view.thinking.collapsed).toBe(true);
    expect(normalized[2]?.view.customArtifacts).toHaveLength(1);
  });

  it("ConversationSessionController 完整编排建聊、直连流式与刷新续流", async () => {
    const encoder = new TextEncoder();
    const persistedMsgs: CanonicalMessage[] = [];
    let resumedCalled = false;

    const client = new AgentClient({
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url === "/conversations" && method === "GET") {
          return Response.json([]);
        }
        if (url === "/conversations" && method === "POST") {
          return Response.json({ conversationUid: "c_sess", userId: "u1", mode: "default", title: "新聊", messageCount: 0 });
        }
        if (url === "/runs/stream" && method === "POST") {
          persistedMsgs.push(
            { id: "u1", role: "user", blocks: [{ type: "text", text: "你好" }] },
            { id: "a1", role: "assistant", blocks: [{ type: "text", text: "你好，我是助手" }] }
          );
          const sse = [
            formatSseFrame("run_started", { seq: 1, runId: "r_s1", conversationUid: "c_sess", mode: "default" }),
            formatSseFrame("content_delta", { seq: 2, delta: "你好，我是助手" }),
            formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} })
          ].join("");
          return new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(encoder.encode(sse));
                ctrl.close();
              }
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        if (url === "/conversations/c_sess" && method === "GET") {
          return Response.json({
            conversation: { conversationUid: "c_sess", userId: "u1", mode: "default", title: "新聊", messageCount: persistedMsgs.length },
            messages: persistedMsgs,
            activeRunId: resumedCalled ? null : "r_pending"
          });
        }
        if (url === "/conversations/c_sess/active-run") {
          return Response.json({ activeRunId: "r_pending" });
        }
        if (url.startsWith("/runs/r_pending/stream")) {
          resumedCalled = true;
          const sse = [
            formatSseFrame("run_started", { seq: 1, runId: "r_pending", conversationUid: "c_sess", mode: "default" }),
            formatSseFrame("done", { seq: 2, finishReason: "stop", usage: {} })
          ].join("");
          return new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(encoder.encode(sse));
                ctrl.close();
              }
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        return Response.json({});
      }
    });

    const session = new ConversationSessionController({ client, batchFrames: true });
    session.setMode("canvas");
    expect(session.getState().mode).toBe("canvas");
    await session.loadConversations();
    await session.createConversation({ title: "新聊" });
    await session.sendMessage("你好", { directStream: true });
    expect(session.getState().turns).toHaveLength(2);

    // 验证两步式 startTurn + streamRun 与 submitHitl + cancelActiveRun
    const twoStepClient = new AgentClient({
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url === "/runs" && method === "POST") {
          return Response.json({ conversationUid: "c_two", runId: "r_two" });
        }
        if (url.startsWith("/runs/r_two/stream")) {
          const sse = [
            formatSseFrame("run_started", { seq: 1, runId: "r_two", conversationUid: "c_two", mode: "data" }),
            formatSseFrame("done", { seq: 2, finishReason: "stop", usage: {} })
          ].join("");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (url === "/conversations/c_two") {
          return Response.json({
            conversation: { conversationUid: "c_two", userId: "u1", mode: "data", title: "两步", messageCount: 2 },
            messages: [
              { id: "u2", role: "user", blocks: [{ type: "text", text: "opt1" }] },
              { id: "a2", role: "assistant", blocks: [{ type: "text", text: "收到" }] }
            ],
            activeRunId: null
          });
        }
        if (url === "/runs/r_two/cancel" && method === "POST") {
          return Response.json({ cancelled: true });
        }
        if (url === "/conversations" && method === "GET") {
          return new Response("db down", { status: 500 });
        }
        if (url === "/conversations/bad_cid") {
          return new Response("not found", { status: 404 });
        }
        return Response.json({});
      }
    });
    const session2 = new ConversationSessionController({ client: twoStepClient, batchFrames: false });
    expect(await session2.cancelActiveRun()).toBe(false);
    await session2.sendMessage("查询数据");
    await session2.submitHitl({ requestId: "rq1", selectedOptionId: "opt1", approved: true });
    expect(session2.getState().currentConversationUid).toBe("c_two");
    // 流已结束时 activeRunId 为空，不应再误取消已完成的旧 runId
    expect(session2.getState().activeRunId).toBeNull();
    expect(await session2.cancelActiveRun()).toBe(false);
    await expect(session2.loadConversations()).rejects.toThrow();
    await expect(session2.selectConversation("bad_cid")).rejects.toThrow();
    await expect(session2.sendMessage("err", { directStream: true, directPathname: "/conversations/bad_cid" })).rejects.toThrow();
    session2.dispose();

    // 验证 selectConversation 自动探测 activeRunId 并完成断点续流
    await session.selectConversation("c_sess");
    expect(resumedCalled).toBe(true);
    expect(session.getState().streaming).toBe(false);
    session.dispose();
  });

  it("b6 RC 修补回归：status 不抢跑、粘性脱敏、证据空数组保留、运行步 ok=null、错误解析、Last-Event-ID 与失败回滚", async () => {
    // 1. phase_changed 不抢先翻转终态 status，保留给 done.finishReason 精确落定
    let view = createInitialTurnState();
    view = reduceTurnFrame(view, makeFrame("run_started", { seq: 1, runId: "r_b6", conversationUid: "c_b6", mode: "default" }));
    view = reduceTurnFrame(view, makeFrame("step_start", {
      seq: 2,
      stepId: "s1",
      toolName: "q",
      title: "查询",
      toolCallId: "tc1",
      parentStepId: "root1",
      subagentId: "sub1",
      subagentTitle: "子代理",
      isMeta: true
    }));
    view = reduceTurnFrame(view, makeFrame("step_end", { seq: 3, stepId: "s1", status: "ok", latencyMs: 10, masked: true }));
    view = reduceTurnFrame(view, makeFrame("step_end", { seq: 4, stepId: "s1", status: "ok", latencyMs: 15, masked: false }));
    expect(view.steps[0]?.toolCallId).toBe("tc1");
    expect(view.steps[0]?.parentStepId).toBe("root1");
    expect(view.steps[0]?.subagentId).toBe("sub1");
    expect(view.steps[0]?.subagentTitle).toBe("子代理");
    expect(view.steps[0]?.isMeta).toBe(true);
    expect(view.steps[0]?.masked).toBe(true);

    view = reduceTurnFrame(view, makeFrame("subagent_step", {
      seq: 5,
      parentStepId: "s1",
      subagentId: "sub1",
      subagentTitle: "子代理",
      stepId: "ss1",
      status: "running",
      title: "拉取",
      summary: "初始摘要"
    }));
    view = reduceTurnFrame(view, makeFrame("subagent_step", {
      seq: 6,
      parentStepId: "s1",
      subagentId: "sub1",
      subagentTitle: "子代理",
      stepId: "ss1",
      status: "ok",
      title: "拉取",
      summary: null
    }));
    expect(view.steps[0]?.subagentSteps[0]?.summary).toBe("初始摘要");

    view = reduceTurnFrame(view, makeFrame("evidence_meta", { seq: 7, citations: [{ id: "c1", title: "文档1" }] }));
    view = reduceTurnFrame(view, makeFrame("evidence_meta", { seq: 8, citations: [] }));
    expect(view.citations).toHaveLength(1);

    view = reduceTurnFrame(view, makeFrame("phase_changed", { seq: 9, fromPhase: "ingress", toPhase: "finalize", reason: "prep_refuse", step: 1 }));
    view = reduceTurnFrame(view, makeFrame("phase_changed", { seq: 10, fromPhase: "finalize", toPhase: "done", reason: "refuse", step: 1 }));
    expect(view.phase).toBe("done");
    expect(view.status).toBe("streaming");
    view = reduceTurnFrame(view, makeFrame("done", { seq: 11, finishReason: "refused", usage: {} }));
    expect(view.status).toBe("refused");

    // 2. hydrateTurnState 保留 running 步骤 ok=null
    const hydratedRunning = hydrateTurnState({
      runId: "r_h",
      conversationUid: "c_h",
      mode: "default",
      status: "streaming",
      content: "",
      steps: [{ stepId: "sr", toolName: "t", title: "running", status: "running", latencyMs: 0, masked: false }]
    } as TurnSnapshot);
    expect(hydratedRunning.steps[0]?.ok).toBeNull();

    // 3. TaskBoardController 会话绑定屏蔽跨会话帧串台
    const board = new TaskBoardController();
    board.bindConversation("conv_A");
    board.applyFrame(makeFrame("async_task_created", { seq: 11, taskUid: "t_other", taskType: "pdf", title: "B", status: "queued" }), "conv_B");
    expect(board.getState().tasks).toHaveLength(0);
    board.applyFrame(makeFrame("async_task_created", { seq: 12, taskUid: "t_mine", taskType: "pdf", title: "A", status: "queued" }), "conv_A");
    expect(board.getState().tasks).toHaveLength(1);

    // 4. AgentClient 错误头解析/422 detail/retryable 严格判定、GET 无 Content-Type、Last-Event-ID 与失败回滚
    const seenRequests: Array<{ url: string; contentType: string | null; lastEventId: string | null }> = [];
    let streamCalls = 0;
    const rcClient = new AgentClient({
      maxRetries: 1,
      initialBackoffMs: 1,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const h = new Headers(init?.headers);
        seenRequests.push({
          url,
          contentType: h.get("content-type"),
          lastEventId: h.get("last-event-id")
        });
        if (url === "/capabilities") {
          return Response.json({ modes: [{ name: "default", maxSteps: 8 }] });
        }
        if (url.startsWith("/conversations?groupName=")) {
          return Response.json([]);
        }
        if (url === "/runs" && init?.method === "POST") {
          const bodyObj = JSON.parse(String(init.body));
          if (bodyObj.message === "trigger_422") {
            return new Response(
              JSON.stringify({ detail: [{ loc: ["body", "message"], msg: "field required" }] }),
              { status: 422, headers: { "X-Error-Code": "VALIDATION_ERROR" } }
            );
          }
          if (bodyObj.message === "trigger_biz_400") {
            return new Response(JSON.stringify({ code: 1001, message: "bad input" }), { status: 400 });
          }
        }
        if (url.startsWith("/runs/r_rec/stream")) {
          streamCalls += 1;
          if (streamCalls === 1) {
            return new Response(formatSseFrame("content_delta", { seq: 1, delta: "partial" }), {
              status: 200,
              headers: { "Content-Type": "text/event-stream" }
            });
          }
          return new Response(formatSseFrame("done", { seq: 2, finishReason: "stop", usage: {} }), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" }
          });
        }
        return Response.json({});
      }
    });

    const caps = await rcClient.getCapabilities();
    expect(caps.modes[0]?.name).toBe("default");
    const getCapReq = seenRequests.find((r) => r.url === "/capabilities");
    expect(getCapReq?.contentType).toBeNull();

    // 422 校验错误提取 X-Error-Code 与 loc: msg，且 retryable 为 false
    await expect(rcClient.startTurn({ message: "trigger_422" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      retryable: false
    });
    // HTTP 400 + 业务 code=1001 不误判 retryable=true
    await expect(rcClient.startTurn({ message: "trigger_biz_400" })).rejects.toMatchObject({
      code: "1001",
      retryable: false
    });

    // 断线续流携带 Last-Event-ID
    const lastCursor = await rcClient.streamRun("r_rec");
    expect(lastCursor).toBe(2);
    const secondStreamReq = seenRequests.filter((r) => r.url.startsWith("/runs/r_rec/stream"))[1];
    expect(secondStreamReq?.lastEventId).toBe("1");

    // ConversationSessionController 失败回滚乐观 user turn & loadConversations 透传 groupName
    const sess = new ConversationSessionController({ client: rcClient, batchFrames: false });
    await sess.loadConversations({ groupName: "finance" });
    expect(seenRequests.some((r) => r.url === "/conversations?groupName=finance")).toBe(true);
    await expect(sess.sendMessage("trigger_422")).rejects.toThrow(/body\.message: field required/);
    expect(sess.getState().turns).toHaveLength(0);
    sess.dispose();
  });

  it("b6-r2：cancelActiveRun 收敛态、跨会话同步绑定、水合续流防污染、任务竞态与重连耗尽不可重试", async () => {
    const _modeTypeCheck: ModeCapabilityItem = { name: "default", description: "d", maxSteps: 6, toolPacks: [] };
    const _pluginTypeCheck: PluginCapabilityItem = { name: "pdf", title: "PDF" };
    expect(_modeTypeCheck.name).toBe("default");
    expect(_pluginTypeCheck.name).toBe("pdf");

    // 1. FrameBatcher 在同步调度器下不得卡死后续帧
    const flushed: string[] = [];
    const syncBatcher = createFrameBatcher<string>(
      (batch) => {
        flushed.push(...batch);
      },
      { schedule: (fn) => { fn(); return () => {}; } }
    );
    syncBatcher.push("a");
    syncBatcher.push("b");
    expect(flushed).toEqual(["a", "b"]);

    // 2. TurnController.buildFormHitlResolution 空多选/取消不再误填首个未勾选 option
    const ctrlHitl = new TurnController();
    ctrlHitl.applyFrame(
      makeFrame("hitl_request", {
        seq: 1,
        requestId: "r_h1",
        kind: "clarification",
        prompt: "请选择",
        multiSelect: true,
        options: [{ id: "opt_0", label: "选项零" }]
      })
    );
    expect(
      ctrlHitl.buildFormHitlResolution({}, [], true, { action: "confirm", customInput: "手填要求" })?.selectedOptionId
    ).toBe("custom");
    expect(ctrlHitl.buildFormHitlResolution({}, undefined, false, { action: "cancel" })?.selectedOptionId).toBe(
      "cancel"
    );

    // 3. hydrate 后 resumeIfActive 仍携带 ?afterSeq=0，且新 run_started 清空旧正文
    let resumeUrl = "";
    const resumeClient = new AgentClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/active-run")) {
          return Response.json({ conversationUid: "c1", activeRunId: "r_new" });
        }
        if (url.includes("/runs/r_new/stream")) {
          resumeUrl = url;
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: "r_new", conversationUid: "c1", mode: "default" }) +
              formatSseFrame("content_delta", { seq: 2, delta: "全新回答" }) +
              formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } }
          );
        }
        return Response.json({});
      }
    });
    const ctrlResume = new TurnController();
    ctrlResume.hydrate({
      runId: "r_old",
      conversationUid: "c1",
      mode: "default",
      status: "completed",
      content: "旧历史回答",
      steps: []
    } as TurnSnapshot);
    await ctrlResume.resumeIfActive(resumeClient, "c1");
    expect(resumeUrl).toContain("afterSeq=0");
    expect(ctrlResume.getState().content).toBe("全新回答");

    // 4. TaskBoardController.refresh 在途竞态不倒退覆盖更鲜活 SSE 进度，且 bindConversation 停旧轮询
    let releaseList!: (list: unknown[]) => void;
    const staleListPromise = new Promise<unknown[]>((resolve) => {
      releaseList = resolve;
    });
    const raceClient = new AgentClient({
      fetchImpl: async () => new Response(JSON.stringify(await staleListPromise), { status: 200 })
    });
    const board = new TaskBoardController();
    const stopPoll = board.startAutoRefresh(raceClient, { conversationUid: "cA", intervalMs: 500 });
    const refreshP = board.refresh(raceClient, "cA");
    board.applyFrame(
      makeFrame("async_task_created", { seq: 1, taskUid: "t_race", taskType: "pdf", title: "导出", status: "queued" }),
      "cA"
    );
    board.applyFrame(
      makeFrame("async_task_updated", {
        seq: 2,
        taskUid: "t_race",
        status: "running",
        stage: "render",
        progressPct: 80
      }),
      "cA"
    );
    releaseList([
      {
        taskUid: "t_race",
        taskType: "pdf",
        title: "导出",
        status: "running",
        stage: "init",
        progressPct: 20,
        conversationUid: "cA"
      }
    ]);
    await refreshP;
    expect(board.getState().tasks[0]?.progressPct).toBe(80);
    board.bindConversation("cB");
    stopPoll();

    // 5. ConversationSessionController 同步 bindConversation 与 cancelActiveRun 收敛态
    const board2 = new TaskBoardController();
    board2.bindConversation("conv_old");
    const sess2 = new ConversationSessionController({
      client: new AgentClient({
        maxRetries: 0,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url === "/conversations") {
            return Response.json({
              conversationUid: "conv_new",
              userId: "u1",
              mode: "default",
              title: "新",
              messageCount: 0,
              createdAt: "2026-12-14T00:00:00Z",
              updatedAt: "2026-12-14T00:00:00Z"
            });
          }
          if (url === "/runs/run_hold/cancel") {
            return Response.json({ cancelled: true });
          }
          return Response.json({});
        }
      }),
      taskBoard: board2,
      batchFrames: false
    });
    await sess2.createConversation();
    board2.applyFrame(
      makeFrame("async_task_created", { seq: 1, taskUid: "t_new", taskType: "pdf", title: "新任务", status: "queued" }),
      "conv_new"
    );
    expect(board2.getState().tasks.map((t) => t.taskUid)).toEqual(["t_new"]);

    sess2.turnController.applyFrame(
      makeFrame("run_started", { seq: 1, runId: "run_hold", conversationUid: "conv_new", mode: "default" })
    );
    sess2.turnController.applyFrame(
      makeFrame("step_start", { seq: 2, stepId: "s_run", toolName: "t", title: "运行中" })
    );
    // 手动模拟处于活跃运行中直接取消
    (sess2 as unknown as { patchState: (p: unknown) => void }).patchState({ activeRunId: "run_hold", streaming: true });
    const didCancel = await sess2.cancelActiveRun();
    expect(didCancel).toBe(true);
    expect(sess2.turnController.getState().status).toBe("cancelled");
    expect(sess2.turnController.getState().steps[0]?.status).toBe("warn");
    sess2.dispose();

    // 6. AgentClient 重连耗尽抛出 retryable=false 的 STREAM_RECONNECT_EXHAUSTED
    const brokenClient = new AgentClient({
      maxRetries: 1,
      initialBackoffMs: 1,
      fetchImpl: async () =>
        new Response(formatSseFrame("content_delta", { seq: 1, delta: "cut" }), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });
    await expect(brokenClient.streamRun("r_cut")).rejects.toMatchObject({
      code: "STREAM_RECONNECT_EXHAUSTED",
      retryable: false
    });
  });
});
