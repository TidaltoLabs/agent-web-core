import { formatSseFrame, parseSseFrame, type CanonicalMessage, type TurnSnapshot } from "@tidaltolabs/agent-protocol";
import { describe, expect, it } from "vitest";
import { AgentClient } from "../packages/agent-client/src/index.js";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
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
          scopeCode: "org.a",
          scopeName: "空间A"
        }
      ],
      citations: [{ label: "源" }],
      sqlTrace: { datasource: "sr" },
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
    expect(hydrated.evidenceTables[0]?.scopeCode).toBe("org.a");
    expect(hydrated.steps[0]?.retries).toHaveLength(1);
    expect(hydrated.steps[0]?.subagentSteps).toHaveLength(1);
    expect(hydrated.contextCompacted?.afterTokens).toBe(200);
    expect(hydrated.tasks["tk1"]?.status).toBe("succeeded");
    expect(hydrated.error?.errorCode).toBe("WARN_CODE");
    expect(ctrl.buildFormHitlResolution({ title: "我的方案" }, ["opt1"])).toEqual({
      requestId: "req_form",
      selectedOptionId: "opt1",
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
});
