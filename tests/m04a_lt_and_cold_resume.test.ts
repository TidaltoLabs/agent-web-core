import { formatSseFrame, parseSseFrame, type TurnSnapshot } from "@tidaltolabs/agent-protocol";
import { describe, expect, it, vi } from "vitest";
import {
  AgentClient,
  SessionStorageSeqStore,
  drainSseBuffer,
  readSseStream
} from "../packages/agent-client/src/index.js";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  createInitialTurnState,
  hydrateTurnState,
  normalizeConversationTurns,
  reduceTurnFrame
} from "../packages/agent-state/src/index.js";

function makeFrame(event: string, payload: Record<string, unknown>) {
  return parseSseFrame(formatSseFrame(event as never, payload as never));
}

describe("M04a agent-web-core 1.0.0-beta.2 实时 LT 归约与冷启动续流", () => {
  it("reduceTurnFrame 实时消费 phase_changed、忽略 subagent 覆写、保留 contentResetReason 并支持孤儿 step_retry", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, makeFrame("run_started", { seq: 1, runId: "r1", conversationUid: "c1", mode: "default" }));
    expect(st.phase).toBe("ingress");

    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 2,
        fromPhase: "ingress",
        toPhase: "route",
        step: 0,
        reason: "turn_routing"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 3,
        fromPhase: "route",
        toPhase: "reconcile",
        step: 1,
        reason: "reconcile_start"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 4,
        fromPhase: "reconcile",
        toPhase: "synthesis",
        step: 2,
        reason: "budget_exhausted"
      })
    );
    // 子代理 phase_changed 不得覆写主对话态或写入主轨迹
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 5,
        fromPhase: "reconcile",
        toPhase: "call_llm",
        step: 1,
        isSubagent: true,
        subagentId: "sub_1"
      })
    );
    expect(st.phase).toBe("synthesis");
    expect(st.transitions).toHaveLength(3);

    // 孤儿 step_retry 自动创建步骤卡
    st = reduceTurnFrame(
      st,
      makeFrame("step_retry", {
        seq: 6,
        stepId: "orphan_s1",
        attempt: 1,
        maxAttempts: 3,
        reasonCode: "SQL_ERR"
      })
    );
    expect(st.steps).toHaveLength(1);
    expect(st.steps[0]?.retries).toHaveLength(1);

    // content_reset 记录 reason
    st = reduceTurnFrame(st, makeFrame("content_delta", { seq: 7, delta: "draft" }));
    st = reduceTurnFrame(st, makeFrame("content_reset", { seq: 8, reason: "exit_gate_rewrite" }));
    expect(st.contentResetReason).toBe("exit_gate_rewrite");
    expect(st.content).toBe("");

    // done 若 telemetry.transitions 为空则保留实时 phase_changed 收集的轨迹
    st = reduceTurnFrame(
      st,
      makeFrame("done", {
        seq: 9,
        finishReason: "stop",
        usage: {},
        telemetry: { phase: "done" }
      })
    );
    expect(st.phase).toBe("done");
    expect(st.transitions).toHaveLength(3);
  });

  it("hydrateTurnState 保留合法空串 cleanContent=\"\"、归一化任务状态并深拷贝隔离嵌套对象", () => {
    const snap: TurnSnapshot = {
      runId: "r_hyd",
      conversationUid: "c_hyd",
      mode: "default",
      status: "completed",
      thinkingText: "",
      thinkingElapsedMs: 0,
      content: "raw internal text",
      cleanContent: "",
      steps: [
        {
          stepId: "s1",
          toolName: "delegate",
          title: "子任务",
          status: "ok",
          latencyMs: 50,
          subagentSteps: [
            {
              stepId: "sub1",
              subagentId: "sid1",
              subagentTitle: "Sub",
              title: "查库",
              status: "ok"
            }
          ]
        }
      ],
      charts: [],
      customArtifacts: [],
      evidenceTables: [],
      citations: [],
      evidenceMeta: {},
      tasks: [
        {
          taskUid: "t1",
          taskType: "report",
          title: "月报",
          status: "QUEUED" as never,
          progressPct: 10
        }
      ],
      usage: {},
      phase: "done"
    };
    const view = hydrateTurnState(snap);
    expect(view.cleanContent).toBe("");
    expect(view.phase).toBe("done");
    expect(view.steps[0]?.expanded).toBe(true);
    expect(view.tasks.t1?.status).toBe("queued");
    expect(() =>
      hydrateTurnState({
        ...snap,
        tasks: [{ taskUid: "t2", taskType: "report", title: "坏状态", status: "pending" as never, progressPct: 0 }]
      })
    ).toThrow();
  });

  it("TurnController.applyFrames 单次广播 & F5 冷启动冷态强制 afterSeq=0 回放", async () => {
    const ctrl = new TurnController();
    let notifications = 0;
    ctrl.subscribe(() => {
      notifications += 1;
    });
    const frames = [
      makeFrame("run_started", { seq: 1, runId: "r_cold", conversationUid: "c_cold", mode: "default" }),
      makeFrame("content_delta", { seq: 2, delta: "前半段回答" }),
      makeFrame("content_delta", { seq: 3, delta: "+后半段回答" }),
      makeFrame("done", { seq: 4, finishReason: "stop", usage: {} })
    ];
    ctrl.applyFrames(frames);
    expect(notifications).toBe(1);
    expect(ctrl.getState().cleanContent).toBe("前半段回答+后半段回答");

    // 模拟 F5 刷新冷启动：sessionStorage 中有旧 checkpoint lastSeq=2，但 TurnController / ConversationSessionController 为空态
    const store = new SessionStorageSeqStore("test_", null);
    store.saveRunCheckpoint({ conversationUid: "c_cold", runId: "r_cold", lastSeq: 2, updatedAt: Date.now() });

    const streamUrls: string[] = [];
    const client = new AgentClient({
      seqStore: store,
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/conversations/c_cold/active-run") {
          return Response.json({ activeRunId: "r_cold" });
        }
        if (url === "/conversations/c_cold") {
          return Response.json({
            conversation: { conversationUid: "c_cold", userId: "u1", mode: "default", title: "恢复", messageCount: 0 },
            messages: [],
            activeRunId: "r_cold"
          });
        }
        streamUrls.push(url);
        const sse = [
          formatSseFrame("run_started", { seq: 1, runId: "r_cold", conversationUid: "c_cold", mode: "default" }),
          formatSseFrame("content_delta", { seq: 2, delta: "前半段" }),
          formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} })
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    });

    const coldCtrl = new TurnController();
    await coldCtrl.resumeIfActive(client, "c_cold");
    expect(streamUrls[0]).toContain("afterSeq=0");
    expect(coldCtrl.getState().cleanContent).toBe("前半段");

    store.saveRunCheckpoint({ conversationUid: "c_cold", runId: "r_cold", lastSeq: 2, updatedAt: Date.now() });
    const sess = new ConversationSessionController({ client, batchFrames: true });
    await sess.selectConversation("c_cold");
    expect(streamUrls[1]).toContain("afterSeq=0");
    sess.dispose();
  });

  it("SessionStorageSeqStore 写异常降级一致、sse-reader 保留前导缩进与 abort 中断、streamRun 重置 attempt 及 TaskBoard 防重入", async () => {
    // 1. SessionStorageSeqStore setItem 失败后读写统一走 fallback
    const map = new Map<string, string>();
    const flakyStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: (k: string) => {
        map.delete(k);
      }
    };
    const ckStore = new SessionStorageSeqStore("flaky:", flakyStorage);
    ckStore.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 5, updatedAt: 1 });
    expect(ckStore.getRunCheckpoint("r1")?.lastSeq).toBe(5);
    expect(ckStore.getConversationRun("c1")?.runId).toBe("r1");

    // 2. sse-reader 仅剥离单个前导空格（保留两个以上空格缩进）+ signal.abort 中断读
    const raw = drainSseBuffer(
      `event: content_delta\ndata:  {"seq":1,"delta":"  indented"}\n\n`
    );
    expect(raw.frames[0]?.data.startsWith(" ")).toBe(true);

    const ac = new AbortController();
    const blockingStream = new ReadableStream<Uint8Array>({
      start() {
        // 永不主动推帧或关闭，依赖 signal.abort() 唤醒取消
      }
    });
    const iter = readSseStream(blockingStream, ac.signal);
    setTimeout(() => ac.abort(), 15);
    const received: unknown[] = [];
    for await (const frame of iter) {
      received.push(frame);
    }
    expect(received).toEqual([]);

    // 3. streamRun 在收到推进帧后重置 attempt 计数（连续抖动超过 maxRetries=1 仍可收完终帧）
    let hit = 0;
    const enc = new TextEncoder();
    const retryClient = new AgentClient({
      maxRetries: 1,
      initialBackoffMs: 1,
      fetchImpl: async () => {
        hit += 1;
        if (hit === 1) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(enc.encode(formatSseFrame("run_started", { seq: 1, runId: "r_m", conversationUid: "c", mode: "d" })));
                c.close();
              }
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        if (hit === 2) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(enc.encode(formatSseFrame("content_delta", { seq: 2, delta: "ok" })));
                c.close();
              }
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        return new Response(formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }
    });
    const finalSeq = await retryClient.streamRun("r_m");
    expect(finalSeq).toBe(3);
    expect(hit).toBe(3);

    // 4. TaskBoardController.refresh 同会话并发防重入 + 切换会话绝不串用陈旧结果
    let listCalls = 0;
    const slowClient = {
      listTasks: vi.fn(async (params?: { conversationUid?: string }) => {
        listCalls += 1;
        await new Promise((r) => setTimeout(r, params?.conversationUid === "c_old" ? 40 : 5));
        return params?.conversationUid === "c_old"
          ? [{ taskUid: "t_old", taskType: "r", title: "old", status: "queued" as const, progressPct: 0 }]
          : [{ taskUid: "t_new", taskType: "r", title: "new", status: "succeeded" as const, progressPct: 100 }];
      })
    } as unknown as AgentClient;
    const board = new TaskBoardController();
    await Promise.all([board.refresh(slowClient), board.refresh(slowClient)]);
    expect(listCalls).toBe(1);

    await Promise.all([board.refresh(slowClient, "c_old"), board.refresh(slowClient, "c_new")]);
    expect(board.getState().tasks.map((t) => t.taskUid)).toEqual(["t_new"]);
  });

  it("复审回归：SSE 截断半包续流、SeqStore 坏 JSON 局部恢复、selectConversation 竞态与 step 不覆盖后置 phase", async () => {
    // 1. SSE EOF 截断半包静默丢弃并触发 ?afterSeq= 续流 + streamDirect -> streamRun attempt 不重复为 1
    let directAttempt = 0;
    const reconnectAttempts: number[] = [];
    const eofClient = new AgentClient({
      maxRetries: 2,
      initialBackoffMs: 1,
      fetchImpl: async () => {
        directAttempt += 1;
        if (directAttempt === 1) {
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: "r_eof", conversationUid: "c_eof", mode: "default" }) +
              `event: content_delta\ndata: {"seq":2,"delta":"truncated`,
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        if (directAttempt === 2) {
          return new Response("", { status: 503 });
        }
        return new Response(
          formatSseFrame("content_delta", { seq: 2, delta: "recovered" }) +
            formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} }),
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      }
    });
    const endSeq = await eofClient.streamTurnDirect(
      { message: "hi", mode: "default" },
      {
        autoResumeOnDisconnect: true,
        onReconnect: (info) => reconnectAttempts.push(info.attempt)
      }
    );
    expect(endSeq).toBe(3);
    expect(reconnectAttempts).toEqual([1, 2]);

    // 2. SessionStorageSeqStore 单 key 坏 JSON 清理恢复，写异常降级时保留已同步检查点
    const kv = new Map<string, string>([["bad:state", "{bad-json"]]);
    let failWrites = false;
    const memStorage = {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failWrites) throw new Error("QuotaExceededError");
        kv.set(k, v);
      },
      removeItem: (k: string) => {
        kv.delete(k);
      }
    };
    const ck = new SessionStorageSeqStore("bad:", memStorage);
    expect(ck.getRunCheckpoint("r_corrupt")).toBeNull();
    expect(kv.has("bad:state")).toBe(false);
    ck.saveRunCheckpoint({ conversationUid: "c1", runId: "r_live", lastSeq: 7, updatedAt: 100 });
    expect(kv.has("bad:state")).toBe(true);
    failWrites = true;
    ck.saveRunCheckpoint({ conversationUid: "c2", runId: "r2", lastSeq: 9, updatedAt: 200 });
    expect(ck.getRunCheckpoint("r_live")?.lastSeq).toBe(7);

    // 3. step 帧不将 exit_gate/synthesis/finalize 倒退回 act_tools
    let v = createInitialTurnState();
    v = reduceTurnFrame(v, makeFrame("phase_changed", { seq: 1, fromPhase: "ingress", toPhase: "route", step: 0 }));
    v = reduceTurnFrame(v, makeFrame("phase_changed", { seq: 2, fromPhase: "route", toPhase: "reconcile", step: 1 }));
    v = reduceTurnFrame(v, makeFrame("phase_changed", { seq: 3, fromPhase: "reconcile", toPhase: "synthesis", step: 2 }));
    v = reduceTurnFrame(
      v,
      makeFrame("step_end", { seq: 4, stepId: "s_late", status: "ok", latencyMs: 5 })
    );
    expect(v.phase).toBe("synthesis");

    // 4. ConversationSessionController 快速连切 selectConversation(cA -> cB) 竞态隔离 + directStream batchFrames flush
    const raceClient = new AgentClient({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/conversations/cA") {
          await new Promise((r) => setTimeout(r, 40));
          return Response.json({
            conversation: { conversationUid: "cA", userId: "u1", mode: "default", title: "Old A", messageCount: 1 },
            messages: [{ role: "assistant", blocks: [{ type: "text", text: "from A" }] }]
          });
        }
        if (url === "/conversations/cB") {
          return Response.json({
            conversation: { conversationUid: "cB", userId: "u1", mode: "default", title: "New B", messageCount: 1 },
            messages: [{ role: "assistant", blocks: [{ type: "text", text: "from B" }] }]
          });
        }
        if (url === "/runs/stream") {
          const sse =
            formatSseFrame("run_started", { seq: 1, runId: "r_batch", conversationUid: "c_batch", mode: "default" }) +
            formatSseFrame("done", { seq: 2, finishReason: "stop", usage: {} });
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({
          conversation: { conversationUid: "c_batch", userId: "u1", mode: "default", title: "Batch", messageCount: 1 },
          messages: [{ role: "assistant", blocks: [{ type: "text", text: "batch ok" }] }]
        });
      }
    });
    const session = new ConversationSessionController({ client: raceClient, batchFrames: true });
    await Promise.all([session.selectConversation("cA"), session.selectConversation("cB")]);
    expect(session.getState().currentConversationUid).toBe("cB");
    expect(session.getState().turns[0]?.text).toBe("from B");

    const cid = await session.sendMessage("hi", { directStream: true });
    expect(cid).toBe("c_batch");
    session.dispose();

    // 5. streamDirect 在 maxRetries=0 时即使 autoResumeOnDisconnect=true 也不得发起重连
    let resumeCalls = 0;
    const noRetryClient = new AgentClient({
      maxRetries: 0,
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/runs/stream") {
          const halfStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  formatSseFrame("run_started", { seq: 1, runId: "r_nr", conversationUid: "c_nr", mode: "default" })
                )
              );
              controller.close();
            }
          });
          return new Response(halfStream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        resumeCalls += 1;
        return new Response("unexpected resume", { status: 500 });
      }
    });
    await expect(
      noRetryClient.streamDirect(
        "/runs/stream",
        { method: "POST", body: JSON.stringify({ message: "hi" }) },
        { autoResumeOnDisconnect: true, onFrame: () => undefined }
      )
    ).rejects.toThrow();
    expect(resumeCalls).toBe(0);

    // 6. normalizeConversationTurns 应跳过 intermediateStep 与纯 tool_call 助手消息，避免幽灵气泡
    const normalized = normalizeConversationTurns([
      { id: "m_u1", role: "user", blocks: [{ type: "text", text: "你好" }] },
      {
        id: "m_mid_meta",
        role: "assistant",
        blocks: [{ type: "text", text: "内部中间步骤" }],
        metadata: { intermediateStep: true }
      },
      {
        id: "m_mid_tc",
        role: "assistant",
        blocks: [{ type: "tool_call", callId: "tc_1", name: "sql", arguments: {} }]
      },
      { id: "m_tool", role: "tool", blocks: [{ type: "tool_result", callId: "tc_1", name: "sql", content: "1" }] },
      { id: "m_a1", role: "assistant", blocks: [{ type: "text", text: "最终答复" }] }
    ]);
    expect(normalized.map((t) => [t.id, t.text])).toEqual([
      ["m_u1", "你好"],
      ["m_a1", "最终答复"]
    ]);

    // 7. requestJson 解析 FastAPI detail.code，downloadArtifact 支持 401 刷新重试
    let dlToken = "old";
    let dlAttempts = 0;
    const seamClient = new AgentClient({
      getHeaders: () => ({ Authorization: `Bearer ${dlToken}` }),
      onUnauthorized: () => {
        dlToken = "fresh";
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/runs" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ detail: { code: "RUN_BUSY", message: "并发活跃" } }),
            { status: 409, headers: { "content-type": "application/json" } }
          );
        }
        if (url === "/artifacts/art_auth_1") {
          dlAttempts += 1;
          const headers = new Headers(init?.headers);
          if (headers.get("Authorization") === "Bearer old") {
            return new Response("unauthorized", { status: 401 });
          }
          return new Response("excel-bytes", {
            status: 200,
            headers: { "Content-Disposition": "attachment; filename*=UTF-8''report.xlsx" }
          });
        }
        return new Response("not found", { status: 404 });
      }
    });
    await expect(seamClient.startTurn({ message: "hi" })).rejects.toMatchObject({
      code: "RUN_BUSY",
      status: 409,
      message: "并发活跃"
    });
    const dlResp = await seamClient.downloadArtifact("art_auth_1");
    expect(dlAttempts).toBe(2);
    expect(await dlResp.text()).toBe("excel-bytes");
  });
});
