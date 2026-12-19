import { formatSseFrame, parseSseFrame, type HitlRequestPayload, type TurnSnapshot } from "@tidaltolabs/agent-protocol";
import { describe, expect, it, vi } from "vitest";
import {
  AgentClient,
  AgentClientError,
  MemorySeqCheckpointStore,
  SessionStorageSeqStore,
  drainSseBuffer,
  parseRawSseFrame,
  readSseStream,
  type SeqCheckpointStore,
  type StorageLike
} from "../packages/agent-client/src/index.js";
import {
  ConversationSessionController,
  TaskBoardController,
  TurnController,
  createFrameBatcher,
  createInitialHitlFormValues,
  createInitialTurnState,
  dehydrateTurnState,
  getHitlRevisionMeta,
  hydrateTurnState,
  isHitlTurnResolved,
  reduceTurnFrame,
  validateHitlFormValues
} from "../packages/agent-state/src/index.js";

import { isPlainRecord } from "../packages/agent-state/src/turn-clone.js";

function makeFrame(event: string, payload: Record<string, unknown>) {
  return parseSseFrame(formatSseFrame(event as never, payload as never));
}

function makeMemoryStorage() {
  const data = new Map<string, string>();
  const storage: StorageLike = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    }
  };
  return { data, storage };
}

describe("M31b agent-web-core 韧性、一致性与内聚重构验证", () => {
  it("P0-8：onFrame 抛错原样透传且不重连、不推进游标不脏写 seqStore，非终态退出必调 flush", async () => {
    const saved: number[] = [];
    let flushCount = 0;
    let clearCount = 0;
    const mockStore: SeqCheckpointStore = {
      getRunCheckpoint: () => null,
      saveRunCheckpoint: (c) => {
        saved.push(c.lastSeq);
      },
      clearRunCheckpoint: () => {
        clearCount += 1;
      },
      getConversationRun: () => null,
      clearConversationRun: () => undefined,
      flush: () => {
        flushCount += 1;
      }
    };

    const boom = new TypeError("exact user boom");
    let reconnects = 0;
    const client = new AgentClient({
      seqStore: mockStore,
      maxRetries: 3,
      initialBackoffMs: 1,
      fetchImpl: async () =>
        new Response(
          formatSseFrame("run_started", { seq: 1, runId: "r_p08", conversationUid: "c_p08", mode: "default" }) +
            formatSseFrame("content_delta", { seq: 2, delta: "hello" }),
          { status: 200, headers: { "content-type": "text/event-stream" } }
        )
    });

    // streamDirect：首帧 run_started 回调抛错，不应写 seqStore、不应重连、应抛出同一错误实例
    let caught: unknown;
    try {
      await client.streamDirect(
        "/runs/stream",
        { method: "POST" },
        {
          autoResumeOnDisconnect: true,
          onFrame: () => {
            throw boom;
          },
          onReconnect: () => {
            reconnects += 1;
          }
        }
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(boom);
    expect(reconnects).toBe(0);
    expect(saved).toEqual([]);
    expect(clearCount).toBe(0);
    expect(flushCount).toBeGreaterThanOrEqual(1);

    // streamRun：重复旧帧（seq <= cursor 且 cursor > 0）即使为 run_started 也须在改写前跳过
    const seenEvents: string[] = [];
    let callIdx = 0;
    const dedupClient = new AgentClient({
      seqStore: mockStore,
      maxRetries: 2,
      initialBackoffMs: 1,
      fetchImpl: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: "r_orig", conversationUid: "c_orig", mode: "default" }) +
              formatSseFrame("content_delta", { seq: 2, delta: "a" }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        return new Response(
          formatSseFrame("run_started", { seq: 2, runId: "r_hijack", conversationUid: "c_hijack", mode: "default" }) +
            formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} }),
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      }
    });
    const beforeFlush = flushCount;
    await dedupClient.streamRun("r_orig", {
      onFrame: (f) => seenEvents.push(`${f.seq}:${f.event}`)
    });
    expect(seenEvents).toEqual(["1:run_started", "2:content_delta", "3:done"]);
    expect(flushCount).toBeGreaterThan(beforeFlush);
  });

  it("退避策略支持 maxBackoffMs 上限、Equal jitter 与 streamDirect 首次重连退避", async () => {
    vi.useFakeTimers();
    try {
      const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
      let calls = 0;
      const client = new AgentClient({
        maxRetries: 3,
        initialBackoffMs: 100,
        maxBackoffMs: 250,
        jitter: true,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response(
              formatSseFrame("run_started", { seq: 1, runId: "r_bk", conversationUid: "c_bk", mode: "default" }),
              { status: 200, headers: { "content-type": "text/event-stream" } }
            );
          }
          if (calls === 2) {
            return new Response("err", { status: 503 });
          }
          return new Response(formatSseFrame("done", { seq: 2, finishReason: "stop", usage: {} }), {
            status: 200,
            headers: { "content-type": "text/event-stream" }
          });
        }
      });

      const attempts: number[] = [];
      const p = client.streamTurnDirect(
        { message: "hi" },
        {
          autoResumeOnDisconnect: true,
          onReconnect: (ev) => attempts.push(ev.attempt)
        }
      );

      // Equal jitter 下 random=0.5 => exp * 0.75：attempt=1 为 75ms，attempt=2 为 150ms
      await vi.advanceTimersByTimeAsync(50);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(30);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(60);
      expect(await p).toBe(2);
      expect(attempts).toEqual([1, 2]);
      randomSpy.mockRestore();

      // jitter=false 且检查 maxBackoffMs 上限截断
      const deterministicClient = new AgentClient({
        maxRetries: 1,
        initialBackoffMs: 100,
        maxBackoffMs: 120,
        jitter: false,
        fetchImpl: async () => new Response("down", { status: 503 })
      });
      const compute = (deterministicClient as unknown as { computeBackoffMs: (a: number) => number }).computeBackoffMs.bind(deterministicClient);
      expect(compute(1)).toBe(100);
      expect(compute(2)).toBe(120);
      expect(compute(5)).toBe(120);

      // streamDirect 首次退避期间 abort 不得发起第二次请求
      let abortCalls = 0;
      const ac = new AbortController();
      const abortClient = new AgentClient({
        maxRetries: 2,
        initialBackoffMs: 200,
        jitter: false,
        fetchImpl: async () => {
          abortCalls += 1;
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: "r_ab", conversationUid: "c_ab", mode: "default" }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
      });
      const abortPromise = abortClient.streamTurnDirect(
        { message: "hi" },
        { autoResumeOnDisconnect: true, signal: ac.signal }
      );
      await vi.advanceTimersByTimeAsync(50);
      ac.abort();
      await vi.advanceTimersByTimeAsync(300);
      expect(await abortPromise).toBe(1);
      expect(abortCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("401 Single-Flight refreshEpoch 防陈旧并发二次刷新，且同步抛错/reject 不递增 epoch", async () => {
    let token = "expired";
    let refreshCalls = 0;
    let releaseReq2!: () => void;
    const req2Gate = new Promise<void>((r) => {
      releaseReq2 = r;
    });
    const client = new AgentClient({
      getHeaders: () => ({ Authorization: `Bearer ${token}` }),
      onUnauthorized: async () => {
        refreshCalls += 1;
        token = "fresh";
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization");
        if (url === "/slow" && auth === "Bearer expired") {
          await req2Gate;
          return new Response("unauthorized", { status: 401 });
        }
        if (auth === "Bearer expired") {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({ ok: true, url });
      }
    });

    const p1 = client.requestJson("/fast");
    const p2 = client.requestJson("/slow");
    await p1;
    // p2 在刷新完成后才返回旧 401，应因 refreshEpoch 已递增直接跳过二次刷新
    releaseReq2();
    await p2;
    expect(refreshCalls).toBe(1);

    // 同步抛错与异步 reject 均不得递增 refreshEpoch，后续恢复后仍可刷新
    let mode: "sync" | "async" | "ok" = "sync";
    let tries = 0;
    let recoveredToken = "old";
    const retryAuthClient = new AgentClient({
      getHeaders: () => ({ Authorization: `Bearer ${recoveredToken}` }),
      onUnauthorized: () => {
        tries += 1;
        if (mode === "sync") throw new Error("sync boom");
        if (mode === "async") return Promise.reject(new Error("async boom"));
        recoveredToken = "new";
      },
      fetchImpl: async (_input, init) => {
        if (new Headers(init?.headers).get("authorization") === "Bearer old") {
          return new Response("401", { status: 401 });
        }
        return Response.json({ ok: true });
      }
    });
    await expect(retryAuthClient.requestJson("/x")).rejects.toThrow("sync boom");
    mode = "async";
    await expect(retryAuthClient.requestJson("/x")).rejects.toThrow("async boom");
    mode = "ok";
    expect(await retryAuthClient.requestJson<{ ok: boolean }>("/x")).toEqual({ ok: true });
    expect(tries).toBe(3);
  });

  it("通用 request / requestJson(204/空体/非JSON/非JSON body) / requestBlob / deleteConversation 204", async () => {
    const seenContentTypes: Array<{ url: string; ct: string | null }> = [];
    let unwrapCalls = 0;
    const client = new AgentClient({
      getHeaders: () => ({ "X-Auth": "tok" }),
      unwrapResponse: <T>(raw: unknown) => {
        unwrapCalls += 1;
        return (raw as { data: T }).data;
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        seenContentTypes.push({ url, ct: new Headers(init?.headers).get("content-type") });
        if (url === "/204") return new Response(null, { status: 204 });
        if (url === "/205") return new Response(null, { status: 205 });
        if (url === "/empty") return new Response("   ", { status: 200 });
        if (url === "/bad-json") return new Response("<html>oops</html>", { status: 200 });
        if (url === "/conversations/c_204" && init?.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url === "/blob") return new Response("abc", { status: 200, headers: { "content-type": "text/plain" } });
        return Response.json({ data: { ok: true } });
      }
    });

    expect(await client.requestJson("/204")).toBeUndefined();
    expect(await client.requestJson("/205")).toBeUndefined();
    expect(await client.requestJson("/empty")).toBeUndefined();
    expect(unwrapCalls).toBe(0);
    await expect(client.requestJson("/bad-json")).rejects.toMatchObject({
      code: "INVALID_JSON_RESPONSE",
      retryable: false,
      status: 200
    });
    expect(await client.deleteConversation("c_204")).toEqual({ deleted: true });
    expect(await (await client.requestBlob("/blob")).text()).toBe("abc");

    const form = new FormData();
    form.append("k", "v");
    await client.requestJson("/form", { method: "POST", body: form });
    await client.requestJson("/params", { method: "POST", body: new URLSearchParams({ a: "1" }) });
    await client.requestJson("/buf", { method: "POST", body: new Uint8Array([1, 2]).buffer });
    await client.requestJson("/str", { method: "POST", body: "{}" });
    expect(seenContentTypes.find((x) => x.url === "/form")?.ct).toBeNull();
    expect(seenContentTypes.find((x) => x.url === "/buf")?.ct).toBeNull();
    expect(seenContentTypes.find((x) => x.url === "/str")?.ct).toBe("application/json");
    // downloadArtifact 复用了 request
    expect(await (await client.downloadArtifact("a1")).text()).toContain("ok");
  });

  it("SeqStore 覆盖容量/TTL/_savedAt 剥离、节流、孤儿清理、Quota 淘汰恢复与 SecurityError 降级", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000_000;
      const clock = () => nowMs;

      // 1. MemorySeqCheckpointStore 容量淘汰与同会话旧 run 清理
      const mem = new MemorySeqCheckpointStore({ maxEntries: 2, ttlMs: 500, now: clock });
      mem.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 1, updatedAt: 1 });
      mem.saveRunCheckpoint({ conversationUid: "c1", runId: "r2", lastSeq: 2, updatedAt: 2 });
      expect(mem.getRunCheckpoint("r1")).toBeNull();
      expect(mem.getRunCheckpoint("r2")?.lastSeq).toBe(2);
      mem.saveRunCheckpoint({ conversationUid: "c2", runId: "r3", lastSeq: 3, updatedAt: 3 });
      mem.saveRunCheckpoint({ conversationUid: "c3", runId: "r4", lastSeq: 4, updatedAt: 4 });
      expect(mem.getRunCheckpoint("r2")).toBeNull();
      nowMs += 600;
      expect(mem.getRunCheckpoint("r4")).toBeNull();

      // 2. SessionStorageSeqStore：节流 + _savedAt 剥离 + 历史无 _savedAt TTL + 孤儿清理
      const { data, storage } = makeMemoryStorage();
      // 写入无 _savedAt 的历史旧条目（updatedAt > 0 参与 TTL，updatedAt === 0 不过期）
      data.set("p:run:r_legacy_old", JSON.stringify({ runId: "r_legacy_old", lastSeq: 1, updatedAt: 100 }));
      data.set("p:run:r_legacy_zero", JSON.stringify({ runId: "r_legacy_zero", lastSeq: 2, updatedAt: 0 }));

      const store = new SessionStorageSeqStore("p:", storage, {
        maxEntries: 3,
        ttlMs: 5_000,
        writeThrottleMs: 250,
        now: clock
      });
      expect(store.getRunCheckpoint("r_legacy_old")).toBeNull();
      expect(store.getRunCheckpoint("r_legacy_zero")?.lastSeq).toBe(2);

      // 首写 Leading 同步直写
      store.saveRunCheckpoint({ conversationUid: "cA", runId: "rA1", lastSeq: 1, updatedAt: 1 });
      expect(data.has("p:run:rA1")).toBe(true);
      const readBack = store.getRunCheckpoint("rA1");
      expect(readBack).toEqual({ conversationUid: "cA", runId: "rA1", lastSeq: 1, updatedAt: 1 });
      expect("_savedAt" in (readBack as unknown as Record<string, unknown>)).toBe(false);

      // 窗口内连续写入合并为 Trailing
      nowMs += 100;
      store.saveRunCheckpoint({ conversationUid: "cA", runId: "rA1", lastSeq: 2, updatedAt: 2 });
      store.saveRunCheckpoint({ conversationUid: "cA", runId: "rA1", lastSeq: 3, updatedAt: 3 });
      expect(JSON.parse(data.get("p:run:rA1")!).lastSeq).toBe(1);
      // 读接口必须能立即看到 trailing 中的最新值
      expect(store.getRunCheckpoint("rA1")?.lastSeq).toBe(3);
      vi.advanceTimersByTime(200);
      expect(JSON.parse(data.get("p:run:rA1")!).lastSeq).toBe(3);

      // 同会话新 runId 覆盖自动清理旧 runId 孤儿键
      store.saveRunCheckpoint({ conversationUid: "cA", runId: "rA2", lastSeq: 1, updatedAt: 4 });
      expect(data.has("p:run:rA1")).toBe(false);
      expect(store.getConversationRun("cA")?.runId).toBe("rA2");

      // clearRunCheckpoint 清 pendingWrites 与取消空闲定时器
      nowMs += 50;
      store.saveRunCheckpoint({ conversationUid: "cA", runId: "rA2", lastSeq: 9, updatedAt: 5 });
      store.clearRunCheckpoint("rA2");
      expect(data.has("p:run:rA2")).toBe(false);
      vi.advanceTimersByTime(500);
      expect(data.has("p:run:rA2")).toBe(false);

      // 3. QuotaExceededError 逐批淘汰旧条目并重试成功（不置 storageUnavailable）
      const qData = new Map<string, string>();
      let maxKeys = 5;
      const quotaStorage: StorageLike = {
        getItem: (k) => qData.get(k) ?? null,
        setItem: (k, v) => {
          if (!qData.has(k) && qData.size >= maxKeys) {
            const err = new Error("Storage full");
            err.name = "QuotaExceededError";
            throw err;
          }
          qData.set(k, v);
        },
        removeItem: (k) => {
          qData.delete(k);
        }
      };
      const qStore = new SessionStorageSeqStore("q:", quotaStorage, { writeThrottleMs: 0, maxEntries: 10, now: clock });
      qStore.saveRunCheckpoint({ conversationUid: "qc1", runId: "qr1", lastSeq: 1, updatedAt: 1 });
      qStore.saveRunCheckpoint({ conversationUid: "qc2", runId: "qr2", lastSeq: 2, updatedAt: 2 });
      maxKeys = 4;
      qStore.saveRunCheckpoint({ conversationUid: "qc3", runId: "qr3", lastSeq: 3, updatedAt: 3 });
      expect(qData.has("q:run:qr3")).toBe(true);
      expect(qStore.getRunCheckpoint("qr3")?.lastSeq).toBe(3);

      // 4. SecurityError 才永久置 storageUnavailable 走内存
      const secStorage: StorageLike = {
        getItem: () => null,
        setItem: () => {
          const e = new Error("blocked");
          e.name = "SecurityError";
          throw e;
        },
        removeItem: () => undefined
      };
      const secStore = new SessionStorageSeqStore("sec:", secStorage, { writeThrottleMs: 0 });
      secStore.saveRunCheckpoint({ conversationUid: "sc", runId: "sr", lastSeq: 7, updatedAt: 1 });
      expect(secStore.getRunCheckpoint("sr")?.lastSeq).toBe(7);
      secStore.dispose();
      store.dispose();
      qStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sse-reader 正确扣留跨 chunk 孤立 \\r、支持纯 \\r 行尾及预中止 cancel", async () => {
    const part1 = drainSseBuffer('event: content_delta\rdata: {"seq":1,"delta":"hi"}\r');
    expect(part1.frames).toEqual([]);
    expect(part1.rest.endsWith("\r")).toBe(true);
    const part2 = drainSseBuffer(`${part1.rest}\n\r\n`);
    expect(part2.frames).toHaveLength(1);
    expect(part2.frames[0]?.event).toBe("content_delta");

    // 纯 \r 行尾 + \r\r 分隔符（将纯 \r 置于 JSON 对象键值之间验证多行 data 归一化）
    const pureCr = drainSseBuffer('event: content_delta\rdata: {"seq":2,"delta":"cr"}\r\r');
    expect(pureCr.frames).toHaveLength(1);
    const parsedCr = parseRawSseFrame({ event: "content_delta", data: '{\r"seq":3,\r"delta":"ok"}' });
    expect(parsedCr.event).toBe("content_delta");
    expect((parsedCr.payload as { delta: string }).delta).toBe("ok");

    // \n\r 边界不被误扣留
    const lfCr = drainSseBuffer('event: content_delta\ndata: {"seq":4,"delta":"x"}\n\r');
    expect(lfCr.frames).toHaveLength(1);

    // 预中止立即 await reader.cancel 并吞掉 cancel 异常
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
        throw new Error("already closed");
      }
    });
    const ac = new AbortController();
    ac.abort();
    const out: unknown[] = [];
    for await (const f of readSseStream(stream, ac.signal)) {
      out.push(f);
    }
    expect(out).toEqual([]);
    expect(cancelled).toBe(true);
  });

  it("turn-reducer / snapshot / controller：并发子代理联合键、lastSeq 水合、error/markCancelled 收敛与深拷贝防污染", () => {
    // 1. 并发子代理使用相同局部 stepId 按 (subagentId, stepId) 联合键隔离
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, makeFrame("step_start", { seq: 1, stepId: "root", toolName: "delegate", title: "委派" }));
    st = reduceTurnFrame(
      st,
      makeFrame("subagent_step", {
        seq: 2,
        parentStepId: "root",
        subagentId: "sub_A",
        subagentTitle: "A",
        stepId: "s_1",
        status: "running",
        title: "A1"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("subagent_step", {
        seq: 3,
        parentStepId: "root",
        subagentId: "sub_B",
        subagentTitle: "B",
        stepId: "s_1",
        status: "running",
        title: "B1"
      })
    );
    expect(st.steps[0]?.subagentSteps).toHaveLength(2);

    // 2. error 终态清理悬空占位符、更新占位符清单与自动收起思考
    st = reduceTurnFrame(st, makeFrame("thinking_delta", { seq: 4, delta: "思考中" }));
    st = reduceTurnFrame(st, makeFrame("content_delta", { seq: 5, delta: "正文 [[chart:missing]]" }));
    const errSt = reduceTurnFrame(
      st,
      makeFrame("error", { seq: 6, errorCode: "E", message: "boom", retryable: false })
    );
    expect(errSt.thinking.collapsed).toBe(true);
    expect(errSt.cleanContent).not.toContain("missing");
    expect(errSt.chartPlaceholders).toEqual([]);

    // 3. markCancelled 同步收敛 ok=false、占位符与思考折叠
    const ctrl = new TurnController();
    ctrl.applyFrame(makeFrame("run_started", { seq: 1, runId: "r_c", conversationUid: "c_c", mode: "default" }));
    ctrl.applyFrame(makeFrame("thinking_delta", { seq: 2, delta: "想一想" }));
    ctrl.applyFrame(makeFrame("step_start", { seq: 3, stepId: "s_run", toolName: "t", title: "运行" }));
    ctrl.applyFrame(
      makeFrame("subagent_step", {
        seq: 4,
        parentStepId: "s_run",
        subagentId: "sub1",
        subagentTitle: "子",
        stepId: "ss_run",
        status: "running",
        title: "子步"
      })
    );
    ctrl.applyFrame(makeFrame("content_delta", { seq: 5, delta: "[[chart:dead]]" }));
    ctrl.markCancelled("手动取消");
    expect(ctrl.getState().steps[0]?.ok).toBe(false);
    expect(ctrl.getState().steps[0]?.subagentSteps[0]?.ok).toBe(false);
    expect(ctrl.getState().cleanContent).not.toContain("dead");
    expect(ctrl.getState().chartPlaceholders).toEqual([]);
    expect(ctrl.getState().thinking.collapsed).toBe(true);

    // 4. hydrateTurnState lastSeq 优先级 & 深拷贝隔离 + __proto__ 防污染
    const mutableNested = { inner: { count: 1 } };
    const snapBase: TurnSnapshot & { lastSeq?: number } = {
      runId: "r_seq",
      conversationUid: "c_seq",
      mode: "default",
      status: "completed",
      thinkingText: "",
      thinkingElapsedMs: 0,
      content: "",
      cleanContent: "",
      steps: [],
      charts: [{ chartId: "ch", chartType: "bar", title: "图", option: mutableNested }],
      customArtifacts: [],
      evidenceTables: [
        {
          tableId: "tb",
          title: "表",
          columns: ["c"],
          rows: [[1]],
          totalRows: 1,
          metadata: JSON.parse('{"__proto__":{"polluted":true},"ok":1}')
        }
      ],
      citations: [],
      evidenceMeta: {},
      tasks: [],
      usage: {},
      telemetry: { lastSeq: 12 },
      lastSeq: 18
    };
    expect(hydrateTurnState({ ...snapBase, lastSeq: undefined }).lastSeq).toBe(12);
    expect(hydrateTurnState(snapBase).lastSeq).toBe(18);
    expect(hydrateTurnState(snapBase, 25).lastSeq).toBe(25);
    expect(hydrateTurnState(snapBase, { lastSeq: 30 }).lastSeq).toBe(30);
    expect(hydrateTurnState(snapBase, -5).lastSeq).toBe(18);
    ctrl.hydrate(snapBase, { lastSeq: 40 });
    expect(ctrl.getState().lastSeq).toBe(40);

    // 修改外部引用不影响水合后状态，且无原型污染
    mutableNested.inner.count = 999;
    expect((ctrl.getState().chartsById.ch?.option.inner as { count: number }).count).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect("sqlTrace" in ctrl.getState()).toBe(false);
    const deh = dehydrateTurnState(ctrl.getState());
    expect("sqlTrace" in deh).toBe(false);
  });

  it("TaskBoardController 幽灵任务淘汰、刷新归零停表、autoRefreshToken 代际隔离与 dispose", async () => {
    vi.useFakeTimers();
    try {
      let tasks: Array<{ taskUid: string; taskType: string; title: string; status: "running" | "succeeded"; progressPct: number; conversationUid: string }> = [];
      let listCalls = 0;
      const client = new AgentClient({
        fetchImpl: async () => {
          listCalls += 1;
          return Response.json(tasks);
        }
      });

      const board = new TaskBoardController({ ghostGraceRefreshes: 1 });
      board.bindConversation("c1");
      board.applyFrame(
        makeFrame("async_task_created", { seq: 1, taskUid: "t_ghost", taskType: "pdf", title: "幽灵", status: "queued" }),
        "c1"
      );
      board.setLiveOverride("t_ghost", { stage: "pending" });

      // 第 1 次缺失仍在 grace=1 宽限内
      await board.refresh(client, "c1");
      expect(board.getState().tasks.map((t) => t.taskUid)).toEqual(["t_ghost"]);
      // 第 2 次缺失超过 grace=1 彻底淘汰并清除 liveOverride
      await board.refresh(client, "c1");
      expect(board.getState().tasks).toEqual([]);

      // 代际隔离：先启动 stop1，再启动 stop2，调用 stop1 不得误杀 stop2 的轮询
      tasks = [{ taskUid: "t_live", taskType: "pdf", title: "活", status: "running", progressPct: 10, conversationUid: "c1" }];
      const stop1 = board.startAutoRefresh(client, { conversationUid: "c1", intervalMs: 300 });
      await vi.advanceTimersByTimeAsync(20);
      const stop2 = board.startAutoRefresh(client, { conversationUid: "c1", intervalMs: 300 });
      await vi.advanceTimersByTimeAsync(20);
      const beforeStop1 = listCalls;
      stop1();
      await vi.advanceTimersByTimeAsync(350);
      expect(listCalls).toBe(beforeStop1 + 1);

      // 服务端归零后自动停表
      tasks = [{ taskUid: "t_live", taskType: "pdf", title: "活", status: "succeeded", progressPct: 100, conversationUid: "c1" }];
      await vi.advanceTimersByTimeAsync(350);
      const afterZero = listCalls;
      await vi.advanceTimersByTimeAsync(1000);
      expect(listCalls).toBe(afterZero);

      stop2();
      board.dispose();
      const afterDispose = listCalls;
      await board.refresh(client, "c1");
      expect(listCalls).toBe(afterDispose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hitl-form：maxRevisions 默认 3 与 0 语义、正则防污染、null 回落默认值与 select/multiselect/date 校验", () => {
    expect(getHitlRevisionMeta({ requestId: "r", kind: "form", prompt: "p", options: [], metadata: {} }).maxRevisions).toBe(3);
    expect(
      getHitlRevisionMeta({ requestId: "r", kind: "form", prompt: "p", options: [], metadata: { maxRevisions: 0 } })
    ).toMatchObject({ maxRevisions: 0, revisionsExhausted: true });

    const req: HitlRequestPayload = {
      requestId: "r_f",
      kind: "form",
      prompt: "填写",
      options: [],
      fields: [
        { name: "flag", label: "开关", fieldType: "boolean", defaultValue: true },
        { name: "num", label: "数量", fieldType: "number", defaultValue: 10 },
        { name: "txt", label: "文本", fieldType: "text", defaultValue: "def" },
        {
          name: "sel",
          label: "单选",
          fieldType: "select",
          required: true,
          options: [{ id: "a", label: "A" }],
          allowCustom: false
        },
        {
          name: "multi",
          label: "多选",
          fieldType: "multiselect",
          options: [{ id: "x", label: "X" }],
          allowCustom: false
        },
        {
          name: "freeSel",
          label: "可自定义",
          fieldType: "select",
          options: [{ id: "a", label: "A" }],
          allowCustom: true
        },
        { name: "dt", label: "日期", fieldType: "date", required: true }
      ],
      initialValues: {
        flag: false,
        num: 0,
        txt: null
      }
    };

    const init = createInitialHitlFormValues(req);
    expect(init.flag).toBe(false);
    expect(init.num).toBe(0);
    expect(init.txt).toBe("def");

    const errs = validateHitlFormValues(req, {
      sel: "bad",
      multi: ["bad_item"],
      freeSel: "custom_ok",
      dt: "2026-02-30"
    });
    expect(errs.sel).toBeTruthy();
    expect(errs.multi).toBeTruthy();
    expect(errs.freeSel).toBeUndefined();
    expect(errs.dt).toBeTruthy();

    expect(validateHitlFormValues(req, { sel: "a", multi: ["x"], dt: "2025-02-29" }).dt).toBeTruthy();
    expect(validateHitlFormValues(req, { sel: "a", multi: ["x"], dt: "2024-02-29" })).toEqual({});

    // 全局正则 /g 不污染调用方 lastIndex
    const globalRe = /请重试/g;
    globalRe.lastIndex = 99;
    const resolved = isHitlTurnResolved(
      [
        { status: "completed", pendingHitl: req },
        { role: "user", content: "u" },
        { role: "assistant", cleanContent: "请重试一次" }
      ],
      0,
      { retryableReplyPattern: globalRe }
    );
    expect(resolved).toBe(false);
    expect(globalRe.lastIndex).toBe(99);
  });

  it("ConversationSessionController 内聚生命周期、resumeIfActive、listEpoch 隔离、cancelActiveRun 与 frame-batcher 零空转", async () => {
    // 1. frame-batcher 单帧/慢速流零空转 RAF
    let scheduled = 0;
    const flushed: string[] = [];
    const batcher = createFrameBatcher<string>(
      (frames) => {
        flushed.push(...frames);
      },
      {
        isBatchableFrame: () => true,
        scheduleFrame: () => {
          scheduled += 1;
          return () => undefined;
        }
      }
    );
    batcher.push("first" as unknown as never);
    expect(flushed).toEqual(["first"]);
    expect(scheduled).toBe(0);
    batcher.flush();
    batcher.push("second" as unknown as never);
    expect(scheduled).toBe(0);

    // 2. ConversationSessionController 完整编排
    let activeRunCalls = 0;
    const frameOrder: string[] = [];
    const bindSpy = vi.spyOn(TaskBoardController.prototype, "bindConversation");
    const board = new TaskBoardController();
    let releaseOldList!: () => void;
    const oldListGate = new Promise<void>((r) => {
      releaseOldList = r;
    });
    let listReqIdx = 0;
    let resumeState: "none" | "active" = "none";

    const client = new AgentClient({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/conversations" && method === "GET") {
          listReqIdx += 1;
          const idx = listReqIdx;
          if (idx === 1) {
            await oldListGate;
            return Response.json([{ conversationUid: "c_stale", userId: "u", mode: "default", title: "old", messageCount: 0 }]);
          }
          return Response.json([{ conversationUid: "c_fresh", userId: "u", mode: "default", title: "new", messageCount: 0 }]);
        }
        if (url === "/conversations/c_hist" && method === "GET") {
          return Response.json({
            conversation: { conversationUid: "c_hist", userId: "u", mode: "default", title: "hist", messageCount: 2 },
            messages: [
              { id: "u1", role: "user", blocks: [{ type: "text", text: "q" }] },
              { id: "a1", role: "assistant", blocks: [{ type: "text", text: "历史答案" }] }
            ],
            activeRunId: null
          });
        }
        if (url === "/conversations/c_act" && method === "GET") {
          return Response.json({
            conversation: { conversationUid: "c_act", userId: "u", mode: "default", title: "act", messageCount: 0 },
            messages: [],
            activeRunId: "r_direct"
          });
        }
        if (url.endsWith("/active-run")) {
          activeRunCalls += 1;
          return Response.json({ activeRunId: resumeState === "active" ? "r_res" : null });
        }
        if (url.startsWith("/runs/r_direct/stream") || url.startsWith("/runs/r_res/stream")) {
          const rid = url.includes("r_direct") ? "r_direct" : "r_res";
          const cid = url.includes("r_direct") ? "c_act" : "c_res";
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: rid, conversationUid: cid, mode: "default" }) +
              formatSseFrame("done", { seq: 2, finishReason: "stop", usage: {} }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        if (url === "/conversations/c_res" && method === "GET") {
          return Response.json({
            conversation: { conversationUid: "c_res", userId: "u", mode: "default", title: "res", messageCount: 1 },
            messages: [{ id: "ar", role: "assistant", blocks: [{ type: "text", text: "恢复完成" }] }],
            activeRunId: null
          });
        }
        if (url === "/conversations/c_hist" && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url === "/runs/r_fail_cancel/cancel" && method === "POST") {
          return new Response("boom", { status: 500 });
        }
        return Response.json({});
      }
    });

    const sess = new ConversationSessionController({
      client,
      taskBoard: board,
      batchFrames: true,
      onFrame: (f) => {
        frameOrder.push(`ext:${f.event}:${sess.turnController.getState().runId ?? ""}`);
      }
    });

    // loadConversations 独立 listEpoch：慢请求不覆盖新请求
    const pOld = sess.loadConversations();
    const pNew = sess.loadConversations();
    await pNew;
    releaseOldList();
    await pOld;
    expect(sess.getState().conversations.map((c) => c.conversationUid)).toEqual(["c_fresh"]);

    // selectConversation 无活跃 run 时同步最后一条助手轮次且消除双广播
    let notifies = 0;
    const unsub = sess.subscribe(() => {
      notifies += 1;
    });
    await sess.selectConversation("c_hist");
    expect(sess.turnController.getState().cleanContent).toBe("历史答案");
    expect(notifies).toBe(2); // 仅开始 loading + 完成 detail 两次原子广播
    unsub();

    // selectConversation 含 activeRunId 直接调 streamRun，不再请求 /active-run
    await sess.selectConversation("c_act");
    expect(activeRunCalls).toBe(0);
    // 验证 handleIncomingFrame 在外部回调前已驱动 turnController
    expect(frameOrder.some((s) => s.startsWith("ext:run_started:r_direct"))).toBe(true);

    // resumeIfActive 无活跃 run 返回 null 且清理 seqStore
    client.seqStore.saveRunCheckpoint({ conversationUid: "c_res", runId: "r_stale", lastSeq: 3, updatedAt: 1 });
    expect(await sess.resumeIfActive("c_res")).toBeNull();
    expect(client.seqStore.getConversationRun("c_res")).toBeNull();

    // resumeIfActive 有活跃 run 走冷回放恢复
    resumeState = "active";
    expect(await sess.resumeIfActive("c_res")).toBe("r_res");
    expect(sess.getState().turns[0]?.text).toBe("恢复完成");

    // deleteConversation 删除当前会话清理状态并 bindConversation(null)
    await sess.selectConversation("c_hist");
    expect(await sess.deleteConversation("c_hist")).toBe(true);
    expect(sess.getState().currentConversationUid).toBeNull();
    expect(bindSpy).toHaveBeenCalledWith(null);

    // cancelActiveRun 在 batcher 未冲刷时也能读到 runId，远端异常记 error 并返回 false
    let cancelNotifies = 0;
    (sess as unknown as { handleIncomingFrame: (f: unknown) => void }).handleIncomingFrame(
      makeFrame("run_started", { seq: 1, runId: "r_fail_cancel", conversationUid: "c_x", mode: "default" })
    );
    const unsubCancel = sess.subscribe(() => {
      cancelNotifies += 1;
    });
    const ok = await sess.cancelActiveRun();
    expect(ok).toBe(false);
    expect(sess.getState().error).toBeTruthy();
    expect(cancelNotifies).toBeLessThanOrEqual(2);
    unsubCancel();

    sess.dispose();
    board.dispose();
    bindSpy.mockRestore();
  });

  it("审查 P1/P2 回归（1）：401 刷新失败直停、零退避无 NaN 与空/流请求头保护", async () => {
    // P1-1：onUnauthorized 抛错包装为 UNAUTHORIZED_REFRESH_FAILED（retryable=false），streamRun 不重试
    let streamFetchCalls = 0;
    let refreshCalls = 0;
    const unauthClient = new AgentClient({
      maxRetries: 3,
      initialBackoffMs: 1,
      onUnauthorized: () => {
        refreshCalls += 1;
        throw new Error("refresh revoked");
      },
      fetchImpl: async () => {
        streamFetchCalls += 1;
        return new Response("unauthorized", { status: 401 });
      }
    });
    await expect(unauthClient.streamRun("r_401")).rejects.toMatchObject({
      code: "UNAUTHORIZED_REFRESH_FAILED",
      status: 401,
      retryable: false
    });
    expect(streamFetchCalls).toBe(1);
    expect(refreshCalls).toBe(1);

    // P2-5：initialBackoffMs=0 与 maxBackoffMs=Infinity 不出 NaN；requestJson null/ReadableStream 不默认加 JSON 头
    const zeroBackoffClient = new AgentClient({
      maxRetries: Number.NaN,
      initialBackoffMs: 0,
      maxBackoffMs: Number.POSITIVE_INFINITY,
      jitter: true,
      fetchImpl: async () => Response.json({ ok: true })
    });
    const compute = (zeroBackoffClient as unknown as { computeBackoffMs: (a: number) => number }).computeBackoffMs.bind(zeroBackoffClient);
    expect(compute(1)).toBe(0);
    expect(compute(5)).toBe(0);

    const seenBodyCts: Array<{ url: string; ct: string | null }> = [];
    const ctClient = new AgentClient({
      fetchImpl: async (input, init) => {
        seenBodyCts.push({ url: String(input), ct: new Headers(init?.headers).get("content-type") });
        return Response.json({ ok: true });
      }
    });
    await ctClient.requestJson("/null-body", { method: "POST", body: null });
    await ctClient.requestJson("/stream-body", {
      method: "POST",
      body: new ReadableStream({ start(c) { c.close(); } })
    });
    expect(seenBodyCts.find((x) => x.url === "/null-body")?.ct).toBeNull();
    expect(seenBodyCts.find((x) => x.url === "/stream-body")?.ct).toBeNull();
  });

  it("审查 P1/P2 回归（2）：SeqStore 降级兜底、TTL/maxEntries 淘汰与半写入回滚", () => {
    // P1-2：markStorageUnavailable 清空 unpersistedRuns/unpersistedByConv，随后 saveRunCheckpoint 走 fallback 读回最新
    const s2Data = new Map<string, string>();
    let s2Mode: "quota" | "security" = "quota";
    const s2Storage: StorageLike = {
      getItem: (k) => s2Data.get(k) ?? null,
      setItem: () => {
        const e = new Error(s2Mode === "quota" ? "quota" : "blocked");
        e.name = s2Mode === "quota" ? "QuotaExceededError" : "SecurityError";
        throw e;
      },
      removeItem: (k) => {
        s2Data.delete(k);
      }
    };
    const s2 = new SessionStorageSeqStore("s2:", s2Storage, { writeThrottleMs: 0 });
    s2.saveRunCheckpoint({ conversationUid: "c_u", runId: "r_u", lastSeq: 2, updatedAt: 1 });
    expect(s2.getRunCheckpoint("r_u")?.lastSeq).toBe(2);
    s2Mode = "security";
    s2.saveRunCheckpoint({ conversationUid: "c_u", runId: "r_u", lastSeq: 9, updatedAt: 2 });
    expect(s2.getRunCheckpoint("r_u")?.lastSeq).toBe(9);
    expect(s2.getConversationRun("c_u")?.lastSeq).toBe(9);

    // P1-3：TTL / maxEntries / Quota 淘汰均清理 pendingWrites 与 lastWriteAt，flush() 不复活
    vi.useFakeTimers();
    try {
      let clockMs = 10_000;
      const { data: evData, storage: evStorage } = makeMemoryStorage();
      const evStore = new SessionStorageSeqStore("ev:", evStorage, {
        maxEntries: 2,
        ttlMs: 500,
        writeThrottleMs: 250,
        now: () => clockMs
      });
      evStore.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 1, updatedAt: 1 });
      clockMs += 50;
      // r1 进入 pendingWrites
      evStore.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 2, updatedAt: 2 });
      // 插入 r2、r3 触发 maxEntries=2 淘汰 r1
      evStore.saveRunCheckpoint({ conversationUid: "c2", runId: "r2", lastSeq: 1, updatedAt: 3 });
      evStore.saveRunCheckpoint({ conversationUid: "c3", runId: "r3", lastSeq: 1, updatedAt: 4 });
      evStore.flush();
      expect(evData.has("ev:run:r1")).toBe(false);

      // TTL 淘汰 pending 中的 r2
      clockMs += 50;
      evStore.saveRunCheckpoint({ conversationUid: "c2", runId: "r2", lastSeq: 5, updatedAt: 5 });
      clockMs += 600;
      evStore.saveRunCheckpoint({ conversationUid: "c4", runId: "r4", lastSeq: 1, updatedAt: 6 });
      evStore.flush();
      expect(evData.has("ev:run:r2")).toBe(false);
      evStore.dispose();

      // P1-4：convOk === false 时回滚本轮新写 runKey，并保留内存读回；clearConversationRun 清理索引孤儿 runKey
      const rbData = new Map<string, string>();
      let failConvKey = true;
      const rbStorage: StorageLike = {
        getItem: (k) => rbData.get(k) ?? null,
        setItem: (k, v) => {
          if (failConvKey && k.includes(":conv:")) {
            const e = new Error("quota");
            e.name = "QuotaExceededError";
            throw e;
          }
          rbData.set(k, v);
        },
        removeItem: (k) => {
          rbData.delete(k);
        }
      };
      const rbStore = new SessionStorageSeqStore("rb:", rbStorage, { writeThrottleMs: 0 });
      rbStore.saveRunCheckpoint({ conversationUid: "c_rb", runId: "r_rb", lastSeq: 4, updatedAt: 1 });
      expect(rbData.has("rb:run:r_rb")).toBe(false);
      expect(rbStore.getRunCheckpoint("r_rb")?.lastSeq).toBe(4);
      failConvKey = false;
      // 模拟索引里存在孤儿 runId（无 conv 键）
      rbData.set("rb:run:r_orphan", JSON.stringify({ conversationUid: "c_orph", runId: "r_orphan", lastSeq: 7, updatedAt: 0 }));
      rbData.set("rb:__index__", JSON.stringify([{ runId: "r_orphan", conversationUid: "c_orph", savedAt: clockMs }]));
      rbStore.clearConversationRun("c_orph");
      expect(rbData.has("rb:run:r_orphan")).toBe(false);
      rbStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("审查 P1/P2 回归（3）：resumeIfActive 重置与还原、batcher 取消及 TaskBoard 切会话防串台", async () => {
    vi.useFakeTimers();
    try {
      // P1-5：resumeIfActive 非热续流默认强制 afterSeq=0 并 reset；显式 afterSeq>0 跳过 reset；无活跃 run 还原 bindConversation
      const seenUrls: string[] = [];
      let activeForC2: string | null = "r_new2";
      const resClient = new AgentClient({
        fetchImpl: async (input) => {
          const url = String(input);
          seenUrls.push(url);
          if (url === "/conversations/c2/active-run") {
            return Response.json({ activeRunId: activeForC2 });
          }
          if (url.startsWith("/runs/r_new2/stream")) {
            return new Response(
              formatSseFrame("done", { seq: 4, finishReason: "stop", usage: {} }),
              { status: 200, headers: { "content-type": "text/event-stream" } }
            );
          }
          if (url === "/conversations/c2") {
            return Response.json({
              conversation: { conversationUid: "c2", userId: "u", mode: "default", title: "c2", messageCount: 0 },
              messages: [],
              activeRunId: null
            });
          }
          return Response.json({});
        }
      });
      const resBoard = new TaskBoardController();
      const resBindSpy = vi.spyOn(resBoard, "bindConversation");
      const resSess = new ConversationSessionController({ client: resClient, taskBoard: resBoard });
      resClient.seqStore.saveRunCheckpoint({ conversationUid: "c2", runId: "r_new2", lastSeq: 5, updatedAt: 1 });
      await resSess.resumeIfActive("c2");
      expect(seenUrls.some((u) => u.includes("/runs/r_new2/stream?afterSeq=0"))).toBe(true);

      // 显式 afterSeq > 0 跳过 reset（在 streamRun mock 内校验前缀仍保留）
      let prefixSeenInStream = "";
      const checkPrefixClient = new AgentClient({
        fetchImpl: async (input) => {
          const url = String(input);
          if (url === "/conversations/c2/active-run") {
            return Response.json({ activeRunId: "r_new2" });
          }
          if (url.startsWith("/runs/r_new2/stream")) {
            prefixSeenInStream = resSess2.turnController.getState().content;
            return new Response(
              formatSseFrame("done", { seq: 4, finishReason: "stop", usage: {} }),
              { status: 200, headers: { "content-type": "text/event-stream" } }
            );
          }
          if (url === "/conversations/c2") {
            return Response.json({
              conversation: { conversationUid: "c2", userId: "u", mode: "default", title: "c2", messageCount: 0 },
              messages: [],
              activeRunId: null
            });
          }
          return Response.json({});
        }
      });
      const resSess2 = new ConversationSessionController({ client: checkPrefixClient, taskBoard: resBoard });
      resSess2.turnController.applyFrame(makeFrame("content_delta", { seq: 1, delta: "保留前缀" }));
      await resSess2.resumeIfActive("c2", { afterSeq: 3 });
      expect(prefixSeenInStream).toBe("保留前缀");
      resSess2.dispose();

      // 无活跃 run 时还原先前 bindConversation
      resSess.turnController.reset();
      (resSess as unknown as { patchState: (p: unknown) => void }).patchState({ currentConversationUid: "c_prev" });
      activeForC2 = null;
      expect(await resSess.resumeIfActive("c2")).toBeNull();
      expect(resBindSpy).toHaveBeenLastCalledWith("c_prev");
      resSess.dispose();
      resBoard.dispose();

      // P1-6：batchFrames=true 时 externalOnFrame 抛错，catch 立即 batcher.cancel()，推进 30ms 后未刷入 turnController
      const errCbClient = new AgentClient({
        maxRetries: 0,
        fetchImpl: async () =>
          new Response(
            formatSseFrame("run_started", { seq: 1, runId: "r_cb_err", conversationUid: "c_cb_err", mode: "default" }) +
              formatSseFrame("content_delta", { seq: 2, delta: "首字" }) +
              formatSseFrame("content_delta", { seq: 3, delta: "不应被异步刷入" }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          )
      });
      const errSess = new ConversationSessionController({
        client: errCbClient,
        batchFrames: true,
        onFrame: (f) => {
          if (f.seq === 3) {
            throw new Error("external frame error");
          }
        }
      });
      await expect(errSess.sendMessage("q", { directStream: true })).rejects.toThrow("external frame error");
      await vi.advanceTimersByTimeAsync(30);
      expect(errSess.turnController.getState().content).not.toContain("不应被异步刷入");
      errSess.dispose();

      // P2-4：TaskBoardController 切会话防串台、首次瞬态失败仍按 .finally() 续跑轮询、ghostGrace NaN 回退、dispose 后忽略 applyFrame
      let releaseOldTasks!: () => void;
      const oldTasksGate = new Promise<void>((r) => {
        releaseOldTasks = r;
      });
      let failFirst = true;
      let pollCnt = 0;
      const tbRaceClient = new AgentClient({
        fetchImpl: async (input) => {
          const url = String(input);
          pollCnt += 1;
          if (url.includes("conversationUid=c_old_tb")) {
            await oldTasksGate;
            return Response.json([{ taskUid: "t_stale", taskType: "pdf", title: "old", status: "running", progressPct: 10 }]);
          }
          if (failFirst) {
            failFirst = false;
            return new Response("temp err", { status: 503 });
          }
          return Response.json([{ taskUid: "t_ok", taskType: "pdf", title: "ok", status: "running", progressPct: 50 }]);
        }
      });
      const tb = new TaskBoardController({ ghostGraceRefreshes: Number.NaN });
      const oldRefresh = tb.refresh(tbRaceClient, "c_old_tb");
      tb.bindConversation("c_new_tb");
      releaseOldTasks();
      await oldRefresh;
      expect(tb.getState().tasks).toEqual([]);

      // 首次瞬态失败仍续跑定时轮询
      tb.applyFrame(makeFrame("async_task_created", { seq: 1, taskUid: "t_seed", taskType: "pdf", title: "s", status: "running" }), "c_new_tb");
      const beforePoll = pollCnt;
      const stopTb = tb.startAutoRefresh(tbRaceClient, { conversationUid: "c_new_tb", intervalMs: 200, maxConsecutiveErrors: 3 });
      await vi.advanceTimersByTimeAsync(10);
      expect(pollCnt).toBe(beforePoll + 1);
      await vi.advanceTimersByTimeAsync(220);
      expect(pollCnt).toBe(beforePoll + 2);
      stopTb();
      tb.dispose();
      tb.applyFrame(makeFrame("async_task_created", { seq: 2, taskUid: "t_after_dispose", taskType: "pdf", title: "x", status: "queued" }));
      expect(tb.getState().tasks.some((t) => t.taskUid === "t_after_dispose")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("审查 P1/P2 回归（4）：原型污染防护、熔断终态与 HITL 表单校验", () => {
    // P2-1 / P2-2 / P2-3：custom_artifact merge/append 防原型污染、circuit_breaker 强制 phase=failed、dehydrate 过滤空 metadata、isPlainRecord 排除内置对象
    let artSt = createInitialTurnState();
    artSt = reduceTurnFrame(
      artSt,
      makeFrame("custom_artifact", { seq: 1, artifactId: "a1", artifactType: "doc", title: "t", mode: "replace", data: { ok: 1 } })
    );
    artSt = reduceTurnFrame(
      artSt,
      makeFrame("custom_artifact", {
        seq: 2,
        artifactId: "a1",
        artifactType: "doc",
        title: "t",
        mode: "merge",
        data: JSON.parse('{"__proto__":{"mergePolluted":true},"k":2}')
      })
    );
    expect(({} as Record<string, unknown>).mergePolluted).toBeUndefined();
    let cbSt = createInitialTurnState();
    cbSt = reduceTurnFrame(cbSt, makeFrame("phase_changed", { seq: 1, fromPhase: "ingress", toPhase: "done", step: 1 }));
    cbSt = reduceTurnFrame(cbSt, makeFrame("done", { seq: 2, finishReason: "circuit_breaker", usage: {} }));
    expect(cbSt.phase).toBe("failed");
    expect(cbSt.status).toBe("error");
    const dehEmptyMeta = dehydrateTurnState({
      ...cbSt,
      transitions: [{ fromPhase: "ingress", toPhase: "done", step: 1, reason: "", metadata: {} }]
    });
    expect("metadata" in (dehEmptyMeta.transitions?.[0] ?? {})).toBe(false);
    expect(isPlainRecord(new Error("e"))).toBe(false);
    expect(isPlainRecord(new URL("https://example.com"))).toBe(false);
    expect(isPlainRecord(new Uint8Array([1]))).toBe(false);

    // P2-6：hitl-form multiselect 非数组报错、选项 trim、year < 100 公历校验
    const fReq: HitlRequestPayload = {
      requestId: "rf2",
      kind: "form",
      prompt: "p",
      options: [],
      fields: [
        { name: "m", label: "多选", fieldType: "multiselect", options: [{ id: " a ", label: "A" }], allowCustom: false },
        { name: "d", label: "日期", fieldType: "date" }
      ]
    };
    expect(validateHitlFormValues(fReq, { m: "not-array" }).m).toBeTruthy();
    expect(validateHitlFormValues(fReq, { m: ["a"] })).toEqual({});
    expect(validateHitlFormValues(fReq, { d: "0050-02-28" })).toEqual({});
    expect(validateHitlFormValues(fReq, { d: "0050-02-29" }).d).toBeTruthy();
  });

  it("复审 P1 回归（1）：readIndex/rollback SecurityError 降级与 indexKey Quota 实时重算序列化", () => {
    // 1. readIndex() 抛 SecurityError 后再 saveRunCheckpoint 必须走 fallback 立即可读最新游标
    const secIdxData = new Map<string, string>();
    let throwSecOnIndex = false;
    const secIdxStorage: StorageLike = {
      getItem: (k) => {
        if (throwSecOnIndex && k.endsWith("__index__")) {
          const e = new Error("security blocked");
          e.name = "SecurityError";
          throw e;
        }
        return secIdxData.get(k) ?? null;
      },
      setItem: (k, v) => {
        secIdxData.set(k, v);
      },
      removeItem: (k) => {
        secIdxData.delete(k);
      }
    };
    const secIdxStore = new SessionStorageSeqStore("si:", secIdxStorage, { writeThrottleMs: 0 });
    secIdxStore.saveRunCheckpoint({ conversationUid: "c_si", runId: "r_si", lastSeq: 1, updatedAt: 1 });
    throwSecOnIndex = true;
    secIdxStore.saveRunCheckpoint({ conversationUid: "c_si", runId: "r_si", lastSeq: 2, updatedAt: 2 });
    secIdxStore.saveRunCheckpoint({ conversationUid: "c_si", runId: "r_si", lastSeq: 9, updatedAt: 3 });
    expect(secIdxStore.getRunCheckpoint("r_si")?.lastSeq).toBe(9);
    expect(secIdxStore.getConversationRun("c_si")?.lastSeq).toBe(9);

    // 1b. rollbackPartialPersist 期间抛 SecurityError 降级后，同 runId 更新不锁死旧游标
    const rbSecData = new Map<string, string>();
    const rbSecStorage: StorageLike = {
      getItem: (k) => rbSecData.get(k) ?? null,
      setItem: (k, v) => {
        if (k.includes(":conv:")) {
          const q = new Error("quota");
          q.name = "QuotaExceededError";
          throw q;
        }
        rbSecData.set(k, v);
      },
      removeItem: (k) => {
        if (k.includes(":run:")) {
          const s = new Error("security blocked during rollback");
          s.name = "SecurityError";
          throw s;
        }
        rbSecData.delete(k);
      }
    };
    const rbSecStore = new SessionStorageSeqStore("rs:", rbSecStorage, { writeThrottleMs: 0 });
    rbSecStore.saveRunCheckpoint({ conversationUid: "c_rs", runId: "r_rs", lastSeq: 3, updatedAt: 1 });
    rbSecStore.saveRunCheckpoint({ conversationUid: "c_rs", runId: "r_rs", lastSeq: 8, updatedAt: 2 });
    expect(rbSecStore.getRunCheckpoint("r_rs")?.lastSeq).toBe(8);
    expect(rbSecStore.getConversationRun("c_rs")?.lastSeq).toBe(8);
    rbSecStore.dispose();

    // 2. 写 indexKey 触发 QuotaExceededError 淘汰 victim 后重试，写入的 JSON 必须已不含被淘汰条目且体积减小
    const idxQData = new Map<string, string>();
    let firstBigIdxLen = 0;
    let failIdxOnce = false;
    const idxQStorage: StorageLike = {
      getItem: (k) => idxQData.get(k) ?? null,
      setItem: (k, v) => {
        if (failIdxOnce && k === "iq:__index__") {
          firstBigIdxLen = v.length;
          failIdxOnce = false;
          const e = new Error("quota");
          e.name = "QuotaExceededError";
          throw e;
        }
        idxQData.set(k, v);
      },
      removeItem: (k) => {
        idxQData.delete(k);
      }
    };
    const idxQStore = new SessionStorageSeqStore("iq:", idxQStorage, { writeThrottleMs: 0 });
    idxQStore.saveRunCheckpoint({ conversationUid: "c1", runId: "r_old_idx", lastSeq: 1, updatedAt: 1 });
    failIdxOnce = true;
    idxQStore.saveRunCheckpoint({ conversationUid: "c2", runId: "r_new_idx", lastSeq: 2, updatedAt: 2 });
    const savedIdxRaw = idxQData.get("iq:__index__") ?? "[]";
    expect(savedIdxRaw.length).toBeLessThan(firstBigIdxLen);
    expect(savedIdxRaw).not.toContain("r_old_idx");
    expect(savedIdxRaw).toContain("r_new_idx");
    idxQStore.dispose();
  });

  it("复审 P1 回归（2）：Quota 淘汰防复活、streamDirect 401 直停、宽限回退与异常取消 batcher", async () => {
    // 3. Quota 淘汰 pendingWrites 条目后 flush() 不复活（且 flush 动态弹出）
    vi.useFakeTimers();
    try {
      let nowMs = 1_000;
      const qpData = new Map<string, string>();
      let failOnceOnR2 = false;
      const qpStorage: StorageLike = {
        getItem: (k) => qpData.get(k) ?? null,
        setItem: (k, v) => {
          if (failOnceOnR2 && k === "qp:run:r_p2") {
            failOnceOnR2 = false;
            const e = new Error("quota");
            e.name = "QuotaExceededError";
            throw e;
          }
          qpData.set(k, v);
        },
        removeItem: (k) => {
          qpData.delete(k);
        }
      };
      const qpStore = new SessionStorageSeqStore("qp:", qpStorage, {
        writeThrottleMs: 250,
        now: () => nowMs
      });
      qpStore.saveRunCheckpoint({ conversationUid: "c1", runId: "r_p1", lastSeq: 1, updatedAt: 1 });
      nowMs += 20;
      // r_p1 进入 pendingWrites
      qpStore.saveRunCheckpoint({ conversationUid: "c1", runId: "r_p1", lastSeq: 2, updatedAt: 2 });
      failOnceOnR2 = true;
      // r_p2 leading 写入遇到一次 quota 淘汰掉 r_p1（含其 pendingWrites）
      qpStore.saveRunCheckpoint({ conversationUid: "c2", runId: "r_p2", lastSeq: 1, updatedAt: 3 });
      qpStore.flush();
      expect(qpData.has("qp:run:r_p1")).toBe(false);
      expect(qpStore.getRunCheckpoint("r_p1")).toBeNull();
      qpStore.dispose();

      // 4. streamDirect 遇 UNAUTHORIZED_REFRESH_FAILED 绝不重连
      let dirFetch = 0;
      const dirUnauth = new AgentClient({
        maxRetries: 3,
        initialBackoffMs: 1,
        onUnauthorized: () => {
          throw new Error("direct refresh failed");
        },
        fetchImpl: async () => {
          dirFetch += 1;
          return new Response("401", { status: 401 });
        }
      });
      await expect(
        dirUnauth.streamDirect("/runs/stream", { method: "POST" }, { autoResumeOnDisconnect: true })
      ).rejects.toMatchObject({
        code: "UNAUTHORIZED_REFRESH_FAILED",
        status: 401,
        retryable: false
      });
      expect(dirFetch).toBe(1);

      // 5. ghostGraceRefreshes: Number.NaN 安全回退 1（第 1 次缺失保留、第 2 次缺失淘汰）
      const graceClient = new AgentClient({ fetchImpl: async () => Response.json([]) });
      const graceBoard = new TaskBoardController({ ghostGraceRefreshes: Number.NaN });
      graceBoard.applyFrame(
        makeFrame("async_task_created", { seq: 1, taskUid: "tg", taskType: "pdf", title: "g", status: "queued" }),
        "cg"
      );
      await graceBoard.refresh(graceClient, "cg");
      expect(graceBoard.getState().tasks.map((t) => t.taskUid)).toEqual(["tg"]);
      await graceBoard.refresh(graceClient, "cg");
      expect(graceBoard.getState().tasks).toEqual([]);
      graceBoard.dispose();

      // 6. selectConversation 与 resumeIfActive 在 batchFrames=true 且 externalOnFrame 抛错时取消 batcher
      const cancelClient = new AgentClient({
        maxRetries: 0,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url === "/conversations/c_sel_err") {
            return Response.json({
              conversation: { conversationUid: "c_sel_err", userId: "u", mode: "default", title: "s", messageCount: 0 },
              messages: [],
              activeRunId: "r_sel_err"
            });
          }
          if (url === "/conversations/c_res_err/active-run") {
            return Response.json({ activeRunId: "r_res_err" });
          }
          return new Response(
            formatSseFrame("run_started", { seq: 1, runId: "rx", conversationUid: "cx", mode: "default" }) +
              formatSseFrame("content_delta", { seq: 2, delta: "首" }) +
              formatSseFrame("content_delta", { seq: 3, delta: "尾毒帧" }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
      });
      const selErrSess = new ConversationSessionController({
        client: cancelClient,
        batchFrames: true,
        onFrame: (f) => {
          if (f.seq === 3) throw new Error("sel frame fail");
        }
      });
      await expect(selErrSess.selectConversation("c_sel_err")).rejects.toThrow("sel frame fail");
      await vi.advanceTimersByTimeAsync(30);
      expect(selErrSess.turnController.getState().content).not.toContain("尾毒帧");
      await expect(selErrSess.resumeIfActive("c_res_err")).rejects.toThrow("sel frame fail");
      await vi.advanceTimersByTimeAsync(30);
      expect(selErrSess.turnController.getState().content).not.toContain("尾毒帧");
      selErrSess.dispose();

      // 7. resumeIfActive 在 getActiveRun 抛错时若原会话不同则还原 bindConversation
      const failActBoard = new TaskBoardController();
      const failActSpy = vi.spyOn(failActBoard, "bindConversation");
      const failActClient = new AgentClient({
        fetchImpl: async () => new Response("err", { status: 500 })
      });
      const failActSess = new ConversationSessionController({ client: failActClient, taskBoard: failActBoard });
      (failActSess as unknown as { patchState: (p: unknown) => void }).patchState({ currentConversationUid: "c_origin" });
      await expect(failActSess.resumeIfActive("c_other")).rejects.toThrow();
      expect(failActSpy).toHaveBeenLastCalledWith("c_origin");
      failActSess.dispose();
      failActBoard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("复审 P1 回归（3）：custom_artifact mode=append 防 __proto__ 原型污染", () => {
    // 8. custom_artifact mode: "append" 防 __proto__ 原型污染
    let appSt = createInitialTurnState();
    appSt = reduceTurnFrame(
      appSt,
      makeFrame("custom_artifact", { seq: 1, artifactId: "aa", artifactType: "doc", title: "t", mode: "replace", data: { arr: [1] } })
    );
    appSt = reduceTurnFrame(
      appSt,
      makeFrame("custom_artifact", {
        seq: 2,
        artifactId: "aa",
        artifactType: "doc",
        title: "t",
        mode: "append",
        data: JSON.parse('{"__proto__":{"appendPolluted":true},"arr":[2]}')
      })
    );
    expect(({} as Record<string, unknown>).appendPolluted).toBeUndefined();
    expect(appSt.customArtifacts[0]?.data.arr).toEqual([1, 2]);
  });
});
