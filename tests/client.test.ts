import { formatSseFrame, type SseEventFrame } from "@tidaltolabs/agent-protocol";
import { describe, expect, it } from "vitest";
import {
  AgentClient,
  AgentClientError,
  MemorySeqCheckpointStore,
  SessionStorageSeqStore,
  SseStreamInterruptedError,
  drainSseBuffer,
  readSseStream
} from "../packages/agent-client/src/index.js";

function chunkBytes(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    }
  });
}

describe("AgentClient 与 SSE 增量读取/断点续流", () => {
  it("支持跨 Chunk 拆分 UTF-8 字节与心跳注释过滤", async () => {
    const f1 = formatSseFrame("run_started", { seq: 1, runId: "r1", conversationUid: "c1", mode: "default" });
    const f2 = formatSseFrame("content_delta", { seq: 2, delta: "你好，中文续流！" });
    const full = `: heartbeat\n\n${f1}${f2}`.replace(/\n/g, "\r\n");

    const encoder = new TextEncoder();
    const bytes = encoder.encode(full);
    // 故意在多字节 UTF-8 中间切一刀验证 TextDecoder(stream: true)
    const splitAt = Math.floor(bytes.length * 0.6);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, splitAt));
        controller.enqueue(bytes.subarray(splitAt));
        controller.close();
      }
    });

    const frames: SseEventFrame[] = [];
    for await (const frame of readSseStream(stream)) {
      frames.push(frame);
    }
    expect(frames.map((f) => [f.event, f.seq])).toEqual([
      ["run_started", 1],
      ["content_delta", 2]
    ]);
    expect((frames[1]?.payload as { delta: string }).delta).toBe("你好，中文续流！");
  });

  it("流未结束断开时自动携带最新 afterSeq 退避重连且不吐出重复帧", async () => {
    const allFrames = [
      formatSseFrame("run_started", { seq: 1, runId: "r_drop", conversationUid: "c_drop", mode: "default" }),
      formatSseFrame("content_delta", { seq: 2, delta: "前半段" }),
      formatSseFrame("content_delta", { seq: 3, delta: "后半段" }),
      formatSseFrame("done", { seq: 4, finishReason: "stop", usage: { totalTokens: 20 } })
    ];

    const requestedUrls: string[] = [];
    let callCount = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      callCount += 1;

      if (callCount === 1) {
        // 首次只发前两帧即提前 EOF 模拟断网
        return new Response(chunkBytes([allFrames[0]!, allFrames[1]!]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        });
      }
      // 重连时服务器可能从 seq 2 多吐了一帧以模拟回放边界，客户端应严格按 cursor 去重
      return new Response(chunkBytes([allFrames[1]!, allFrames[2]!, allFrames[3]!]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" }
      });
    };

    const reconnects: number[] = [];
    const received: SseEventFrame[] = [];
    const ckpt = new MemorySeqCheckpointStore();

    const client = new AgentClient({
      baseUrl: "https://api.example.com",
      fetchImpl: mockFetch,
      seqStore: ckpt,
      maxRetries: 3,
      initialBackoffMs: 1,
      getHeaders: () => ({ Authorization: "Bearer tok" })
    });

    const finalSeq = await client.streamRun("r_drop", {
      conversationUid: "c_drop",
      onFrame: (f) => received.push(f),
      onReconnect: (ev) => reconnects.push(ev.afterSeq)
    });

    expect(finalSeq).toBe(4);
    expect(requestedUrls[0]).toBe("https://api.example.com/runs/r_drop/stream?afterSeq=0");
    expect(requestedUrls[1]).toBe("https://api.example.com/runs/r_drop/stream?afterSeq=2");
    expect(reconnects).toEqual([2]);
    expect(received.map((f) => f.seq)).toEqual([1, 2, 3, 4]);
    // 终态后 checkpoint 自动清理
    expect(ckpt.getRunCheckpoint("r_drop")).toBeNull();
  });

  it("支持 startTurn、getActiveRun、F5 页面刷新 resumeConversation 及任务接口", async () => {
    const map = new Map<string, string>();
    const domMockStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k)
    };
    const store = new SessionStorageSeqStore("demo:", domMockStorage);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/runs") && init?.method === "POST") {
        return Response.json({ conversationUid: "c_f5", runId: "r_f5" });
      }
      if (url.endsWith("/conversations/c_f5/active-run")) {
        return Response.json({ activeRunId: "r_f5", lastSeq: 3 });
      }
      if (url.includes("/runs/r_f5/stream?afterSeq=2")) {
        return new Response(
          chunkBytes([formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} })]),
          { status: 200 }
        );
      }
      if (url.endsWith("/tasks?conversationUid=c_f5")) {
        return Response.json([
          { taskUid: "t1", taskType: "deep_report", title: "日报", status: "running", progressPct: 50 }
        ]);
      }
      if (url.endsWith("/tasks/t1/cancel")) {
        return Response.json({ cancelled: true });
      }
      if (url.endsWith("/runs/r_f5/cancel")) {
        return Response.json({ cancelled: false });
      }
      return new Response("not found", { status: 404 });
    };

    const client = new AgentClient({ fetchImpl: mockFetch, seqStore: store });
    const started = await client.startTurn({ message: "你好" });
    expect(started.runId).toBe("r_f5");

    // 模拟刷新前已消费到 seq=2
    store.saveRunCheckpoint({ conversationUid: "c_f5", runId: "r_f5", lastSeq: 2, updatedAt: Date.now() });

    const resumedFrames: SseEventFrame[] = [];
    const resumedId = await client.resumeConversation("c_f5", {
      onFrame: (f) => resumedFrames.push(f)
    });
    expect(resumedId).toBe("r_f5");
    expect(resumedFrames.map((f) => f.event)).toEqual(["done"]);

    const tasks = await client.listTasks({ conversationUid: "c_f5" });
    expect(tasks).toHaveLength(1);
    expect((await client.cancelTask("t1")).cancelled).toBe(true);
    expect((await client.cancelRun("r_f5")).cancelled).toBe(false);
    expect(client.getArtifactUrl("art_1")).toBe("/artifacts/art_1");
  });

  it("非可重试 4xx HTTP 错误立即抛出 AgentClientError", async () => {
    const client = new AgentClient({
      fetchImpl: async () => new Response("forbidden", { status: 403 }),
      initialBackoffMs: 1
    });
    await expect(client.streamRun("r_403")).rejects.toBeInstanceOf(AgentClientError);
  });

  it("覆盖 Checkpoint 清理、无 DOM 回退、5xx 重试耗尽、无活跃 run 与非法帧拦截", async () => {
    // MemorySeqCheckpointStore 清理分支
    const mem = new MemorySeqCheckpointStore();
    mem.saveRunCheckpoint({ conversationUid: "c_m", runId: "r_m", lastSeq: 3, updatedAt: 1 });
    expect(mem.getConversationRun("c_m")?.runId).toBe("r_m");
    mem.clearRunCheckpoint("r_m");
    expect(mem.getConversationRun("c_m")).toBeNull();
    mem.saveRunCheckpoint({ conversationUid: "c_m2", runId: "r_m2", lastSeq: 1, updatedAt: 1 });
    mem.clearConversationRun("c_m2");
    expect(mem.getRunCheckpoint("r_m2")).toBeNull();

    // SessionStorageSeqStore null 回退与异常 storage 兜底
    const ssFallback = new SessionStorageSeqStore("fb:", null);
    ssFallback.saveRunCheckpoint({ conversationUid: "c_fb", runId: "r_fb", lastSeq: 5, updatedAt: 1 });
    expect(ssFallback.getConversationRun("c_fb")?.lastSeq).toBe(5);
    ssFallback.clearRunCheckpoint("r_fb");
    ssFallback.saveRunCheckpoint({ conversationUid: "c_fb2", runId: "r_fb2", lastSeq: 2, updatedAt: 1 });
    ssFallback.clearConversationRun("c_fb2");
    expect(ssFallback.getRunCheckpoint("r_fb2")).toBeNull();

    const badStorage = {
      getItem: () => {
        throw new Error("quota");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("quota");
      }
    };
    const ssSafe = new SessionStorageSeqStore("err:", badStorage);
    ssSafe.saveRunCheckpoint({ conversationUid: "c_e", runId: "r_e", lastSeq: 1, updatedAt: 1 });
    expect(ssSafe.getConversationRun("c_e")?.lastSeq).toBe(1);
    ssSafe.clearRunCheckpoint("r_e");
    ssSafe.clearConversationRun("c_e");
    expect(ssSafe.getConversationRun("c_e")).toBeNull();

    // 无活跃 run 时 resumeConversation 返回 null 并清理旧 checkpoint
    const mem2 = new MemorySeqCheckpointStore();
    mem2.saveRunCheckpoint({ conversationUid: "c_idle", runId: "r_old", lastSeq: 2, updatedAt: 1 });
    const clientIdle = new AgentClient({
      seqStore: mem2,
      fetchImpl: async () => Response.json({ activeRunId: null })
    });
    expect(await clientIdle.resumeConversation("c_idle")).toBeNull();
    expect(mem2.getConversationRun("c_idle")).toBeNull();

    // 503 重试耗尽抛出 AgentClientError
    let tries = 0;
    const client503 = new AgentClient({
      maxRetries: 1,
      initialBackoffMs: 1,
      fetchImpl: async () => {
        tries += 1;
        return new Response("unavailable", { status: 503 });
      }
    });
    await expect(client503.streamRun("r_503")).rejects.toBeInstanceOf(AgentClientError);
    expect(tries).toBe(2);

    // 非法 SSE 帧触发 SSE_FRAME_INVALID
    const badStream = chunkBytes(["event: unknown_evt\ndata: {\"seq\":1}\n\n"]);
    const iter = readSseStream(badStream);
    await expect(iter.next()).rejects.toBeInstanceOf(AgentClientError);

    // 尾部不带双换行闭包的帧也能正常刷新产出
    const tailStream = chunkBytes([
      `event: done\ndata: ${JSON.stringify({ seq: 1, finishReason: "stop", usage: {} })}`
    ]);
    const tailFrames: SseEventFrame[] = [];
    for await (const f of readSseStream(tailStream)) {
      tailFrames.push(f);
    }
    expect(tailFrames[0]?.event).toBe("done");

    // AbortSignal 中止后正常退出流
    const ac = new AbortController();
    ac.abort();
    const clientAbort = new AgentClient({
      fetchImpl: async () => new Response(chunkBytes([]), { status: 200 })
    });
    expect(await clientAbort.streamRun("r_abort", { signal: ac.signal })).toBe(0);
  });

  it("支持 streamDirect、401 续期重放、HTTP 200 业务信封错误、drainSseBuffer 及断流自动续流", async () => {
    const f1 = formatSseFrame("run_started", { seq: 1, runId: "r_dir", conversationUid: "c_dir", mode: "data" });
    const f2 = formatSseFrame("content_delta", { seq: 2, delta: "直连内容" });
    const f3 = formatSseFrame("done", { seq: 3, finishReason: "stop", usage: {} });

    const { frames: drained, rest } = drainSseBuffer(`: ping\r\n\r\n${f1}event: content_delta`);
    expect(drained).toHaveLength(1);
    expect(drained[0]?.event).toBe("run_started");
    expect(rest).toBe("event: content_delta");

    // 1. 401 自动刷新后重放 + 断流 autoResumeOnDisconnect 自动无缝接续 GET /runs/r_dir/stream
    let token = "expired";
    let refreshed = 0;
    const seenUrls: string[] = [];
    let directAttempts = 0;
    const client = new AgentClient({
      baseUrl: "https://api.example.com",
      getHeaders: () => ({ Authorization: `Bearer ${token}` }),
      onUnauthorized: async () => {
        refreshed += 1;
        token = "fresh";
      },
      initialBackoffMs: 1,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (authHeader === "Bearer expired") {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.endsWith("/chat/stream")) {
          directAttempts += 1;
          return new Response(chunkBytes([f1, f2]), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" }
          });
        }
        if (url.includes("/runs/r_dir/stream?afterSeq=2")) {
          return new Response(chunkBytes([f3]), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" }
          });
        }
        return new Response("not found", { status: 404 });
      }
    });

    const received: SseEventFrame[] = [];
    const lastSeq = await client.streamDirect(
      "/chat/stream",
      { method: "POST", body: "{}" },
      {
        autoResumeOnDisconnect: true,
        onFrame: (f) => received.push(f)
      }
    );
    expect(refreshed).toBe(1);
    expect(directAttempts).toBe(1);
    expect(lastSeq).toBe(3);
    expect(received.map((f) => f.seq)).toEqual([1, 2, 3]);
    expect(seenUrls.some((u) => u.includes("/runs/r_dir/stream?afterSeq=2"))).toBe(true);

    // 2. autoResumeOnDisconnect=false 时抛出携带断点信息的高保真 SseStreamInterruptedError
    await expect(
      client.streamDirect("/chat/stream", { method: "POST", body: "{}" })
    ).rejects.toMatchObject({
      code: "STREAM_INTERRUPTED",
      lastSeq: 2,
      runId: "r_dir",
      conversationUid: "c_dir"
    });
    expect(new SseStreamInterruptedError(2)).toBeInstanceOf(AgentClientError);

    // 3. HTTP 200 返回 application/json 业务信封错误（如并发 409）直接识别拦截
    const jsonClient = new AgentClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 409, message: "并发生成中" }), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" }
        })
    });
    await expect(jsonClient.streamDirect("/chat/stream", { method: "POST" })).rejects.toMatchObject({
      code: "409",
      message: "并发生成中",
      retryable: false
    });
  });

  it("支持运行期动态解析 globalThis.fetch 与 submitHitl 快捷回执", async () => {
    const origFetch = globalThis.fetch;
    const seenBodies: Array<Record<string, unknown>> = [];
    const client = new AgentClient({ baseUrl: "https://dyn.local" });
    globalThis.fetch = (async (_input, init) => {
      if (init?.body) {
        seenBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      }
      return Response.json({ conversationUid: "c_hitl", runId: "r_hitl" });
    }) as typeof fetch;

    try {
      const res = await client.submitHitl(
        "c_hitl",
        { requestId: "req_1", selectedOptionId: "opt_a", approved: true, payload: { note: "ok" } },
        { mode: "data" }
      );
      expect(res).toEqual({ conversationUid: "c_hitl", runId: "r_hitl" });
      expect(seenBodies[0]).toMatchObject({
        conversationUid: "c_hitl",
        message: "opt_a",
        mode: "data",
        hitlResolution: { requestId: "req_1", selectedOptionId: "opt_a", approved: true }
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("覆盖 0.4.0 streamTurnDirect、会话 CRUD、capabilities 与审计查询端点", async () => {
    const encoder = new TextEncoder();
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    const client = new AgentClient({
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ method, url, body });

        if (url === "/runs/stream" && method === "POST") {
          const sse = [
            'event: run_started\ndata: {"seq":1,"runId":"r_dir","conversationUid":"c_dir","mode":"data"}\n\n',
            'event: done\ndata: {"seq":2,"finishReason":"stop","usage":{}}\n\n'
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
        if (url.startsWith("/conversations") && method === "GET" && url === "/conversations?mode=data") {
          return Response.json([{ conversationUid: "c_1", userId: "u1", mode: "data", title: "测试", messageCount: 2 }]);
        }
        if (url === "/conversations" && method === "POST") {
          return Response.json({ conversationUid: "c_new", userId: "u1", mode: "data", title: "新建", messageCount: 0 });
        }
        if (url === "/conversations/c_1" && method === "GET") {
          return Response.json({
            conversation: { conversationUid: "c_1", userId: "u1", mode: "data", title: "测试", messageCount: 1 },
            messages: [],
            activeRunId: null
          });
        }
        if (url === "/conversations/c_1" && method === "PATCH") {
          return Response.json({ conversationUid: "c_1", userId: "u1", mode: "data", title: "改名", messageCount: 1 });
        }
        if (url === "/conversations/c_1" && method === "DELETE") {
          return Response.json({ deleted: true });
        }
        if (url === "/capabilities") {
          return Response.json({ modes: [{ name: "data" }], capabilities: [] });
        }
        if (url.startsWith("/audits/turns")) {
          return Response.json([{ runId: "r_dir", conversationUid: "c_dir", userId: "u1", mode: "data", status: "succeeded" }]);
        }
        if (url.startsWith("/audits/tools")) {
          return Response.json([{ auditUid: "a1", runId: "r_dir", toolName: "query", status: "ok" }]);
        }
        return Response.json({}, { status: 404 });
      }
    });

    const frames: string[] = [];
    const lastSeq = await client.streamTurnDirect(
      { message: "hi", mode: "data" },
      { onFrame: (f) => frames.push(f.event) }
    );
    expect(lastSeq).toBe(2);
    expect(frames).toEqual(["run_started", "done"]);

    expect((await client.listConversations({ mode: "data" }))[0]?.conversationUid).toBe("c_1");
    expect((await client.createConversation({ title: "新建", mode: "data" })).conversationUid).toBe("c_new");
    expect((await client.getConversationDetail("c_1")).conversation.title).toBe("测试");
    expect((await client.updateConversation("c_1", { title: "改名" })).title).toBe("改名");
    expect((await client.deleteConversation("c_1")).deleted).toBe(true);
    expect((await client.getCapabilities()).modes).toHaveLength(1);
    expect((await client.listTurnAudits({ mode: "data" }))[0]?.runId).toBe("r_dir");
    expect((await client.listToolAudits({ runId: "r_dir" }))[0]?.toolName).toBe("query");
  });

  it("streamTurnDirect 支持 StartTurnRequest 扩展字段与单次 headers/credentials 覆写并保留原始大小写", async () => {
    const calls: Array<{ rawHeaders: HeadersInit | undefined; headers: Headers; credentials?: RequestCredentials; body: string }> = [];
    const client = new AgentClient({
      baseUrl: "https://api.example.com",
      getHeaders: () => ({
        Authorization: "Bearer old-token",
        "Content-Type": "text/plain"
      }),
      fetchImpl: async (_input, init) => {
        calls.push({
          rawHeaders: init?.headers,
          headers: new Headers(init?.headers),
          credentials: init?.credentials,
          body: String(init?.body ?? "")
        });
        const sse =
          'event: done\ndata: {"seq":1,"finishReason":"stop","usage":{}}\n\n';
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }
    });
    const lastSeq = await client.streamTurnDirect(
      { message: "hi", mode: "bi", customExtField: "ext-ok" },
      {
        headers: {
          "X-Custom-Tenant": "t-123",
          authorization: "Bearer new-token"
        },
        credentials: "include"
      }
    );
    expect(lastSeq).toBe(1);
    expect(calls).toHaveLength(1);
    expect((calls[0]!.rawHeaders as Record<string, string>)["X-Custom-Tenant"]).toBe("t-123");
    expect(calls[0]!.headers.get("X-Custom-Tenant")).toBe("t-123");
    // 大小写不敏感覆盖：严禁出现 "Bearer old-token, Bearer new-token" 撞键拼接
    expect(calls[0]!.headers.get("Authorization")).toBe("Bearer new-token");
    expect(calls[0]!.headers.get("Content-Type")).toBe("application/json");
    expect(calls[0]!.credentials).toBe("include");
    expect(JSON.parse(calls[0]!.body).customExtField).toBe("ext-ok");

    // 覆盖 Headers 实例与二维数组 [string, string][] 大小写不敏感合并分支
    await client.streamTurnDirect(
      { message: "hdr" },
      { headers: new Headers({ Authorization: "Bearer hdr-token", "content-type": "text/plain" }) }
    );
    expect(calls[1]!.headers.get("Authorization")).toBe("Bearer hdr-token");
    expect(calls[1]!.headers.get("Content-Type")).toBe("text/plain");
    // 原默认 Content-Type 被 Headers 覆盖后仅保留单一键名（无撞键）
    const hdrKeys = Object.keys(calls[1]!.rawHeaders as Record<string, string>);
    expect(hdrKeys.filter((k) => k.toLowerCase() === "content-type")).toHaveLength(1);

    await client.streamTurnDirect(
      { message: "tup" },
      {
        headers: [
          ["X-Trace-Id", "t1"],
          ["x-trace-id", "t2"],
          ["Authorization", "Bearer tup-token"]
        ]
      }
    );
    const tupRaw = calls[2]!.rawHeaders as Record<string, string>;
    // P1-4 语义对齐原生 Headers：同一二维数组内同名多值头按 ", " 逗号拼接并保留末次键名大小写
    expect(tupRaw["x-trace-id"]).toBe("t1, t2");
    expect(tupRaw["X-Trace-Id"]).toBeUndefined();
    expect(tupRaw.Authorization).toBe("Bearer tup-token");
  });
});
