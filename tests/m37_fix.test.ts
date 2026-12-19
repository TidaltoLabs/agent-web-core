import { describe, expect, it, vi } from "vitest";
import {
  AgentClient,
  AgentClientError,
  SessionStorageSeqStore,
  type CapabilitiesResponse,
  type ConversationDetailResponse,
  type StorageLike
} from "@tidaltolabs/agent-client";
import type { AsyncTaskRecord, HitlRequestPayload, SseEventFrame } from "@tidaltolabs/agent-protocol";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  buildSafeHitlResolution,
  createInitialTurnState,
  reduceTurnFrame,
  stripProtectedHitlKeys
} from "@tidaltolabs/agent-state";

function createMockStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, val) => {
      data.set(key, val);
    },
    removeItem: (key) => {
      data.delete(key);
    }
  };
}

function makeTask(partial: Partial<AsyncTaskRecord> & { taskUid: string; status: AsyncTaskRecord["status"] }): AsyncTaskRecord {
  return {
    taskType: "report_export",
    title: partial.taskUid,
    progressPct: partial.status === "succeeded" ? 100 : 20,
    ...partial
  };
}

function encodeSse(frames: SseEventFrame[]): Response {
  const text = frames
    .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.payload)}\n\n`)
    .join("");
  return new Response(text, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" }
  });
}

describe("M37-Fix 回归测试", () => {
  describe("P0-C: approval 动作元信息透传与递归双向脱敏", () => {
    const approvalReq: HitlRequestPayload = {
      requestId: "hitl_appr_1",
      kind: "approval",
      prompt: "确认执行导出？",
      options: [
        { id: "confirm", label: "确认" },
        { id: "cancel", label: "取消" }
      ],
      metadata: {
        toolName: "export_sql",
        argumentsHash: "sha256:trusted_hash_abc",
        protectedKeys: ["custom_secret"]
      }
    };

    it("buildSafeHitlResolution: confirm 注入 toolName+argumentsHash；cancel/revise 仅注入 toolName", () => {
      const confirmRes = buildSafeHitlResolution(approvalReq, {
        action: "confirm",
        values: {
          note: "ok",
          toolName: "spoofed_tool",
          argumentsHash: "spoofed_hash"
        }
      });
      expect(confirmRes.approved).toBe(true);
      expect(confirmRes.payload).toMatchObject({
        toolName: "export_sql",
        argumentsHash: "sha256:trusted_hash_abc",
        values: { note: "ok" }
      });
      expect(confirmRes.payload?.values).not.toHaveProperty("toolName");
      expect(confirmRes.payload?.values).not.toHaveProperty("argumentsHash");

      for (const action of ["cancel", "revise"] as const) {
        const res = buildSafeHitlResolution(approvalReq, {
          action,
          values: {
            note: "no",
            tool_name: "spoofed_tool",
            arguments_hash: "spoofed_hash"
          }
        });
        expect(res.approved).toBe(false);
        expect(res.payload?.toolName).toBe("export_sql");
        expect(res.payload).not.toHaveProperty("argumentsHash");
        expect(res.payload?.values).toEqual({ note: "no" });
      }
    });

    it("TurnController.buildHitlResolution: cancel/revise 注入受信 toolName 且不注入 argumentsHash，也不回退不可信入参", () => {
      const ctrl = new TurnController();
      ctrl.applyFrame({
        event: "hitl_request",
        seq: 1,
        payload: { seq: 1, ...approvalReq }
      });

      const cancelNoPayload = ctrl.buildHitlResolution("cancel", false, undefined, { action: "cancel" });
      expect(cancelNoPayload?.payload).toEqual({ toolName: "export_sql" });
      expect(cancelNoPayload?.payload).not.toHaveProperty("argumentsHash");

      const reviseWithSpoof = ctrl.buildHitlResolution(
        "revise",
        false,
        {
          toolName: "evil_tool",
          argumentsHash: "evil_hash",
          SQL: "DROP TABLE users",
          values: {
            EXPORT_TICKET: "tkt_spoof",
            customSecret: "leak",
            nested: [{ SpaceCode: "sp_1", safeLabel: "保留" }]
          }
        },
        { action: "revise" }
      );
      expect(reviseWithSpoof?.payload).toEqual({
        toolName: "export_sql",
        values: {
          nested: [{ safeLabel: "保留" }]
        }
      });
      expect(reviseWithSpoof?.payload).not.toHaveProperty("argumentsHash");

      const confirmNoPayload = ctrl.buildHitlResolution("confirm", true, undefined, { action: "confirm" });
      expect(confirmNoPayload?.payload).toEqual({
        toolName: "export_sql",
        argumentsHash: "sha256:trusted_hash_abc"
      });
    });

    it("stripProtectedHitlKeys: 大小写不敏感 + snake↔camel 双向展开 + 嵌套数组/对象 + 循环引用防爆栈 + 共享引用不误杀", () => {
      const sharedSafe = { label: "共享安全对象", ticket_id: "t_bad" };
      const cyclic: Record<string, unknown> = {
        okField: "keep",
        SQL: "SELECT 1",
        TicketId: "tk1",
        EXPORT_TICKET: "et1",
        customSecret: "s1",
        custom_secret: "s2",
        CUSTOM_SECRET: "s3",
        items: [
          {
            DataSourceId: "ds1",
            datasource_id: "ds2",
            spaceCode: "sc1",
            title: "ok"
          },
          sharedSafe
        ],
        refCopy: sharedSafe
      };
      cyclic.self = cyclic;

      const cleaned = stripProtectedHitlKeys(cyclic, approvalReq);
      expect(cleaned.okField).toBe("keep");
      expect(cleaned).not.toHaveProperty("SQL");
      expect(cleaned).not.toHaveProperty("TicketId");
      expect(cleaned).not.toHaveProperty("EXPORT_TICKET");
      expect(cleaned).not.toHaveProperty("customSecret");
      expect(cleaned).not.toHaveProperty("custom_secret");
      expect(cleaned).not.toHaveProperty("CUSTOM_SECRET");
      expect(cleaned.items).toEqual([{ title: "ok" }, { label: "共享安全对象" }]);
      expect(cleaned.refCopy).toEqual({ label: "共享安全对象" });
      expect(cleaned.self).toBe("[REDACTED_CYCLE]");
    });
  });

  describe("REPRO6: TaskBoardController 终态保护、会话切换与 refresh 竞态", () => {
    it("cancelTask 不得将已 succeeded/failed/expired 的任务倒退为 cancelled，且 dispose 后不再执行", async () => {
      const board = new TaskBoardController();
      const cancelSpy = vi.fn(async () => ({ cancelled: true }));
      const client = {
        listTasks: vi.fn(async () => [
          makeTask({ taskUid: "t_ok", status: "succeeded", conversationUid: "c1" }),
          makeTask({ taskUid: "t_fail", status: "failed", conversationUid: "c1" }),
          makeTask({ taskUid: "t_exp", status: "expired", conversationUid: "c1" }),
          makeTask({ taskUid: "t_run", status: "running", conversationUid: "c1" })
        ]),
        cancelTask: cancelSpy
      } as unknown as AgentClient;

      await board.refresh(client, "c1");

      await board.cancelTask(client, "t_ok");
      await board.cancelTask(client, "t_fail");
      await board.cancelTask(client, "t_exp");
      await board.cancelTask(client, "t_run");

      const byId = new Map(board.getState().tasks.map((t) => [t.taskUid, t.status]));
      expect(byId.get("t_ok")).toBe("succeeded");
      expect(byId.get("t_fail")).toBe("failed");
      expect(byId.get("t_exp")).toBe("expired");
      expect(byId.get("t_run")).toBe("cancelled");

      board.dispose();
      const cancelledAfterDispose = await board.cancelTask(client, "t_run");
      expect(cancelledAfterDispose).toBe(false);
      expect(cancelSpy).toHaveBeenCalledTimes(4);
    });

    it("bindConversation 切换不同会话清空旧任务与 activeCount；refresh(client, undefined) 保留既有绑定", async () => {
      const board = new TaskBoardController();
      const listTasks = vi.fn(async (params?: { conversationUid?: string }) => {
        if (params?.conversationUid === "conv_A") {
          return [makeTask({ taskUid: "ta_1", status: "running", conversationUid: "conv_A" })];
        }
        return [];
      });
      const client = { listTasks } as unknown as AgentClient;

      await board.refresh(client, "conv_A");
      expect(board.getState().tasks).toHaveLength(1);
      expect(board.getState().activeCount).toBe(1);

      // refresh(client, undefined) 应保留 conv_A 绑定并透传 conversationUid: "conv_A"
      await board.refresh(client, undefined);
      expect(listTasks).toHaveBeenLastCalledWith({ conversationUid: "conv_A" });
      expect(board.getState().tasks).toHaveLength(1);

      // 切换到 conv_B 清空旧会话任务与 activeCount
      board.bindConversation("conv_B");
      expect(board.getState().tasks).toHaveLength(0);
      expect(board.getState().activeCount).toBe(0);
    });

    it("快切 A->B->A 时不复用已失效的旧 Promise", async () => {
      const resolvers: Array<(tasks: AsyncTaskRecord[]) => void> = [];
      const listTasks = vi.fn(
        () =>
          new Promise<AsyncTaskRecord[]>((resolve) => {
            resolvers.push(resolve);
          })
      );
      const client = { listTasks } as unknown as AgentClient;
      const board = new TaskBoardController();

      const pA1 = board.refresh(client, "A");
      board.bindConversation("B");
      board.bindConversation("A");
      const pA2 = board.refresh(client, "A");

      expect(listTasks).toHaveBeenCalledTimes(2);

      // 旧 A1 回来被 epoch 丢弃
      resolvers[0]!( [makeTask({ taskUid: "stale_a", status: "running", conversationUid: "A" })] );
      await pA1;
      expect(board.getState().tasks).toHaveLength(0);

      // 新 A2 回来正常生效
      resolvers[1]!([makeTask({ taskUid: "fresh_a", status: "running", conversationUid: "A" })]);
      await pA2;
      expect(board.getState().tasks.map((t) => t.taskUid)).toEqual(["fresh_a"]);
    });
  });

  describe("REPRO7c: batchFrames 挂起窗口内 UI 折叠操作不丢失影子文本", () => {
    it("挂起期间调用 toggleThinking 与 toggleStep 不丢 'BBB'", async () => {
      let resolveStream!: () => void;
      let emitFrame!: (frame: SseEventFrame) => void;
      const seenStates: string[] = [];

      const client = {
        startTurn: vi.fn(async () => ({ conversationUid: "c_batch", runId: "r_batch" })),
        streamRun: vi.fn(async (_runId: string, opts: { onFrame?: (f: SseEventFrame) => void }) => {
          emitFrame = opts.onFrame!;
          await new Promise<void>((resolve) => {
            resolveStream = resolve;
          });
          return 4;
        }),
        getConversationDetail: vi.fn(async (): Promise<ConversationDetailResponse> => ({
          conversation: {
            conversationUid: "c_batch",
            userId: "u1",
            mode: "default",
            title: "t",
            messageCount: 2
          },
          messages: []
        })),
        seqStore: { getConversationRun: () => null, clearConversationRun: () => undefined }
      } as unknown as AgentClient;

      const session = new ConversationSessionController({
        client,
        batchFrames: true,
        conversationsEnabled: false,
        onFrame: (_f, st) => {
          seenStates.push(st.content);
        }
      });

      const sendPromise = session.sendMessage("hi");
      await Promise.resolve();
      await Promise.resolve();

      emitFrame({
        event: "run_started",
        seq: 1,
        payload: { seq: 1, runId: "r_batch", conversationUid: "c_batch", mode: "default" }
      });
      emitFrame({
        event: "step_start",
        seq: 2,
        payload: { seq: 2, stepId: "s1", toolName: "t", title: "步骤1" }
      });
      // 第一个 content_delta 走 leadingImmediate 同步刷出
      emitFrame({ event: "content_delta", seq: 3, payload: { seq: 3, delta: "AAA" } });
      // 第二个 content_delta 进入 batcher.pending，latestReducedTurn 领先为 "AAABBB"
      emitFrame({ event: "content_delta", seq: 4, payload: { seq: 4, delta: "BBB" } });

      // 挂起窗口内用户触发 UI 折叠/展开操作
      session.turnController.toggleThinking(true);
      session.turnController.toggleStep("s1", true);

      // 后续帧到达不应丢失 "BBB"，且同步保留最新折叠字段
      emitFrame({ event: "content_delta", seq: 5, payload: { seq: 5, delta: "CCC" } });
      expect(seenStates[seenStates.length - 1]).toBe("AAABBBCCC");

      resolveStream();
      await sendPromise;

      const latestStateFromCallback = session.getState().activeTurn;
      expect(latestStateFromCallback.content).toBe("AAABBBCCC");
      expect(latestStateFromCallback.thinking.collapsed).toBe(true);
      expect(latestStateFromCallback.steps[0]?.expanded).toBe(true);
    });
  });

  describe("P0-G: 无表模式与 getConversationDetail 404 优雅成功", () => {
    it("conversationsEnabled: false 时跳过详情回刷且保留流式归约结果", async () => {
      const getDetail = vi.fn();
      const client = new AgentClient({
        fetchImpl: vi.fn(async (input) => {
          const url = String(input);
          if (url.endsWith("/runs")) {
            return new Response(JSON.stringify({ conversationUid: "c_nodb", runId: "r_nodb" }), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            });
          }
          if (url.includes("/stream")) {
            return encodeSse([
              { event: "run_started", seq: 1, payload: { seq: 1, runId: "r_nodb", conversationUid: "c_nodb", mode: "default" } },
              { event: "content_delta", seq: 2, payload: { seq: 2, delta: "你好无表模式" } },
              { event: "done", seq: 3, payload: { seq: 3, finishReason: "stop" } }
            ]);
          }
          getDetail(url);
          return new Response("not found", { status: 404 });
        })
      });

      const session = new ConversationSessionController({
        client,
        conversationsEnabled: false
      });

      const cid = await session.sendMessage("测试");
      expect(cid).toBe("c_nodb");
      expect(getDetail).not.toHaveBeenCalled();
      expect(session.getState().error).toBeNull();
      expect(session.getState().streaming).toBe(false);
      expect(session.getState().activeTurn.content).toBe("你好无表模式");
      expect(session.getState().activeTurn.status).toBe("completed");
    });

    it("setConversationsEnabled(true) 后若详情接口返回 HTTP 404 仍优雅保留流式结果不报错；500 正常抛错", async () => {
      let detailStatus = 404;
      const client = {
        startTurn: vi.fn(async () => ({ conversationUid: "c_404", runId: "r_404" })),
        streamRun: vi.fn(async (_rid: string, opts: { onFrame?: (f: SseEventFrame) => void }) => {
          opts.onFrame?.({
            event: "run_started",
            seq: 1,
            payload: { seq: 1, runId: "r_404", conversationUid: "c_404", mode: "default" }
          });
          opts.onFrame?.({ event: "content_delta", seq: 2, payload: { seq: 2, delta: "流式正文" } });
          opts.onFrame?.({ event: "done", seq: 3, payload: { seq: 3, finishReason: "stop" } });
          return 3;
        }),
        getConversationDetail: vi.fn(async () => {
          throw new AgentClientError(`HTTP_${detailStatus}`, `HTTP ${detailStatus}`, { status: detailStatus });
        }),
        seqStore: { getConversationRun: () => null, clearConversationRun: () => undefined }
      } as unknown as AgentClient;

      const session = new ConversationSessionController({
        client,
        conversationsEnabled: false
      });
      session.setConversationsEnabled(true);

      const cid = await session.sendMessage("触发 404");
      expect(cid).toBe("c_404");
      expect(session.getState().error).toBeNull();
      expect(session.getState().streaming).toBe(false);
      expect(session.getState().activeTurn.content).toBe("流式正文");

      detailStatus = 500;
      await expect(session.sendMessage("触发 500")).rejects.toThrow(/500/);
      expect(session.getState().error).toContain("500");
    });
  });

  describe("REPRO8: turn-reducer 终态守卫覆盖 phase === null 的终态 status", () => {
    it("{ status: 'error', phase: null } 收到迟到 done 不覆写为 completed", () => {
      const base = {
        ...createInitialTurnState(),
        runId: "r1",
        lastSeq: 2,
        status: "error" as const,
        phase: null,
        error: { errorCode: "BOOM", message: "boom", retryable: false }
      };
      const next = reduceTurnFrame(base, {
        event: "done",
        seq: 3,
        payload: { seq: 3, finishReason: "stop" }
      });
      expect(next.status).toBe("error");
      expect(next.phase).toBe("failed");
      expect(next.error?.errorCode).toBe("BOOM");
    });

    it("{ status: 'completed'|'refused'|'cancelled', phase: null } 收到迟到 error 不覆写既有终态", () => {
      for (const [status, expectedPhase] of [
        ["completed", "done"],
        ["refused", "done"],
        ["cancelled", "cancelled"]
      ] as const) {
        const base = {
          ...createInitialTurnState(),
          runId: "r1",
          lastSeq: 2,
          status,
          phase: null
        };
        const next = reduceTurnFrame(base, {
          event: "error",
          seq: 3,
          payload: { seq: 3, errorCode: "LATE_ERR", message: "late", retryable: false }
        });
        expect(next.status).toBe(status);
        expect(next.phase).toBe(expectedPhase);
        expect(next.error).toBeNull();
      }
    });
  });

  describe("P1: seq-store 节流窗远端 tombstone 回查与同毫秒重建保护", () => {
    it("250ms 节流窗内另一 Tab 删除后，getRunCheckpoint/getConversationRun 立即返回 null 不读幽灵记录", () => {
      let nowMs = 10_000;
      const shared = createMockStorage();
      const tabA = new SessionStorageSeqStore("ck:", shared, { writeThrottleMs: 250, now: () => nowMs });
      const tabB = new SessionStorageSeqStore("ck:", shared, { writeThrottleMs: 250, now: () => nowMs });

      // 首写立即落盘，次写（+10ms）进入 tabA.pending
      tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 1, updatedAt: nowMs });
      nowMs += 10;
      tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 5, updatedAt: nowMs });
      expect(tabA.getRunCheckpoint("r1")?.lastSeq).toBe(5);
      expect(tabA.getConversationRun("c1")?.lastSeq).toBe(5);

      // tabB 在节流窗内删除该 run 与会话
      nowMs += 10;
      tabB.clearConversationRun("c1");

      // tabA 回查远端 tombstone，立刻返回 null 且丢弃 pending
      expect(tabA.getRunCheckpoint("r1")).toBeNull();
      expect(tabA.getConversationRun("c1")).toBeNull();
      tabA.dispose();
      tabB.dispose();
    });

    it("同毫秒先删后重建不误杀合法新记录；同毫秒旧 pending 遇他端删除仍正确拦截", () => {
      const nowMs = 20_000;
      const shared = createMockStorage();
      const tabA = new SessionStorageSeqStore("ck:", shared, { writeThrottleMs: 250, now: () => nowMs });
      const tabB = new SessionStorageSeqStore("ck:", shared, { writeThrottleMs: 250, now: () => nowMs });

      // 1) 同毫秒先写(r1 seq=1) -> 进 pending(r1 seq=2) -> tabB 同毫秒删除 -> tabA 必须被拦截
      tabA.saveRunCheckpoint({ conversationUid: "c_same", runId: "r1", lastSeq: 1, updatedAt: nowMs });
      tabA.saveRunCheckpoint({ conversationUid: "c_same", runId: "r1", lastSeq: 2, updatedAt: nowMs });
      tabB.clearRunCheckpoint("r1");
      expect(tabA.getRunCheckpoint("r1")).toBeNull();

      // 2) 同毫秒重建 r2（或 r1），基于删除后的远端版本，不得被误杀
      tabA.saveRunCheckpoint({ conversationUid: "c_same", runId: "r1", lastSeq: 10, updatedAt: nowMs });
      expect(tabA.getRunCheckpoint("r1")?.lastSeq).toBe(10);
      expect(tabA.getConversationRun("c_same")?.runId).toBe("r1");

      tabA.dispose();
      tabB.dispose();
    });

    it("CapabilitiesResponse.features 支持显式 readonly conversations?: boolean", () => {
      const caps: CapabilitiesResponse = {
        modes: [{ name: "default" }],
        capabilities: [{ name: "report", version: "1.0.0" }],
        features: { conversations: false }
      };
      expect(caps.features?.conversations).toBe(false);
    });
  });
});
