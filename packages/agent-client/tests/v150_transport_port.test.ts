import { formatSseFrame } from "@tidaltolabs/agent-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentClient,
  AgentClientError,
  CheckpointAdminClient,
  FetchAgentTransport,
  createCustomTransport,
  isUnauthorizedSingleFlightTransport,
  readSseStream,
  withUnauthorizedSingleFlight,
  type AgentTransportRequest,
  type CheckpointDetailResponse,
  type CheckpointRecord,
  type RunCheckpoint,
  type RuntimeRoutingPolicy,
  type SeqCheckpointStore,
  type TriggerEvolveRunDispatchRef,
  type UpdateRoutingRequest
} from "../src/index.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function encodeSse(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("V1.5.0 · @tidaltolabs/agent-client AgentTransportPort 与 G1 类型对齐", () => {
  it("FetchAgentTransport 封装原生 fetch 并提供大小写不敏感头与 AsyncIterable stream()", async () => {
    const sse = formatSseFrame("run_started", {
      seq: 1,
      runId: "r1",
      conversationUid: "c1",
      mode: "default"
    });
    const fakeFetch = vi.fn(async () => {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeSse(sse));
            controller.close();
          }
        }),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "X-Custom-Token": "abc" }
        }
      );
    });
    const transport = new FetchAgentTransport({ fetchImpl: fakeFetch as unknown as typeof fetch });
    const resp = await transport.send({ url: "https://example.test/stream", method: "GET" });
    expect(resp.ok).toBe(true);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("x-custom-token")).toBe("abc");
    expect(resp.headers.get("X-CUSTOM-TOKEN")).toBe("abc");
    expect(resp.headers.has?.("content-type")).toBe(true);

    const frames = [];
    for await (const frame of readSseStream(resp.stream!())) {
      frames.push(frame);
    }
    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe("run_started");
  });

  it("createCustomTransport 适配 Axios arraybuffer / JSON / Blob 与大小写不敏感响应头", async () => {
    const encoder = new TextEncoder();
    const jsonBytes = encoder.encode(JSON.stringify({ hello: "世界" }));
    const transport = createCustomTransport(async (req: AgentTransportRequest) => {
      if (req.url === "/ab") {
        return {
          status: 200,
          headers: { "Content-Type": ["application/json", "charset=utf-8"], "X-Trace-Id": "t-1" },
          data: jsonBytes.buffer
        };
      }
      if (req.url === "/obj") {
        return {
          status: 201,
          headers: { "x-item-id": "42" },
          data: { ok: true, count: 3 }
        };
      }
      if (req.url === "/bin") {
        return {
          status: 200,
          headers: { "Content-Type": "application/gzip" },
          data: new Uint8Array([0x1f, 0x8b, 0x08])
        };
      }
      return { status: 204, headers: { get: (n) => (n.toLowerCase() === "x-empty" ? "1" : null) } };
    });

    const abResp = await transport.send({ url: "/ab", responseType: "arraybuffer" });
    expect(abResp.ok).toBe(true);
    expect(abResp.headers.get("x-trace-id")).toBe("t-1");
    expect(abResp.headers.get("CONTENT-TYPE")).toBe("application/json, charset=utf-8");
    expect(await abResp.json()).toEqual({ hello: "世界" });
    expect(await abResp.text()).toBe(JSON.stringify({ hello: "世界" }));
    expect((await abResp.arrayBuffer()).byteLength).toBe(jsonBytes.byteLength);

    const objResp = await transport.send({ url: "/obj" });
    expect(objResp.ok).toBe(true);
    expect(objResp.headers.get("X-Item-Id")).toBe("42");
    expect(await objResp.json()).toEqual({ ok: true, count: 3 });
    expect(await objResp.text()).toBe(JSON.stringify({ ok: true, count: 3 }));

    const binResp = await transport.send({ url: "/bin" });
    const blob = await binResp.blob();
    expect(blob.type).toBe("application/gzip");
    expect(blob.size).toBe(3);

    const emptyResp = await transport.send({ url: "/empty" });
    expect(emptyResp.headers.get("X-EMPTY")).toBe("1");
    expect(await emptyResp.text()).toBe("");
  });

  it("withUnauthorizedSingleFlight 并发 401 单飞刷新重放 + refreshEpoch 防陈旧二次刷新", async () => {
    let token = "stale";
    let refreshCalls = 0;
    const cancelSpy = vi.fn();
    let releaseFirstRefresh!: () => void;
    const firstRefreshGate = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve;
    });

    const inner = createCustomTransport(async (req) => {
      const auth = req.headers?.Authorization ?? req.headers?.authorization;
      if (auth === "Bearer stale") {
        return {
          status: 401,
          headers: { "X-Err": "expired" },
          data: { message: "expired" },
          cancel: cancelSpy
        };
      }
      return { status: 200, headers: {}, data: { url: req.url, auth } };
    });

    const wrapped = withUnauthorizedSingleFlight(inner, {
      getHeaders: () => ({ Authorization: `Bearer ${token}` }),
      onUnauthorized: async () => {
        refreshCalls += 1;
        await firstRefreshGate;
        token = "fresh";
      }
    });

    const p1 = wrapped.send({ url: "/a", headers: { Authorization: "Bearer stale" } });
    const p2 = wrapped.send({ url: "/b", headers: { Authorization: "Bearer stale" } });
    // 等待两个并发请求均进入刷新队列
    await new Promise((r) => setTimeout(r, 15));
    releaseFirstRefresh();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(refreshCalls).toBe(1);
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(await r1.json()).toEqual({ url: "/a", auth: "Bearer fresh" });
    expect(await r2.json()).toEqual({ url: "/b", auth: "Bearer fresh" });

    // 验证陈旧请求（在 refreshEpoch 推进前发出，刷新完成后才返回 401）不会触发第二次刷新
    let releaseLate401!: () => void;
    const late401Gate = new Promise<void>((resolve) => {
      releaseLate401 = resolve;
    });
    let lateRefreshCalls = 0;
    let lateToken = "old";
    const lateInner = createCustomTransport(async (req) => {
      if (req.url === "/late" && req.headers?.Authorization === "Bearer old") {
        await late401Gate;
        return { status: 401, headers: {}, data: { message: "late 401" } };
      }
      if (req.headers?.Authorization === "Bearer old") {
        return { status: 401, headers: {}, data: { message: "401" } };
      }
      return { status: 200, headers: {}, data: { ok: true, auth: req.headers?.Authorization } };
    });
    const lateWrapped = withUnauthorizedSingleFlight(lateInner, {
      getHeaders: () => ({ Authorization: `Bearer ${lateToken}` }),
      onUnauthorized: async () => {
        lateRefreshCalls += 1;
        lateToken = "new";
      }
    });

    const lateReq = lateWrapped.send({ url: "/late", headers: { Authorization: "Bearer old" } });
    const fastRes = await lateWrapped.send({ url: "/fast", headers: { Authorization: "Bearer old" } });
    expect(await fastRes.json()).toEqual({ ok: true, auth: "Bearer new" });
    expect(lateRefreshCalls).toBe(1);

    releaseLate401();
    const lateRes = await lateReq;
    expect(lateRefreshCalls).toBe(1);
    expect(await lateRes.json()).toEqual({ ok: true, auth: "Bearer new" });
  });

  it("withUnauthorizedSingleFlight 支持自定义 isUnauthorized 且刷新失败不推进 refreshEpoch", async () => {
    let attempts = 0;
    let token = "expired";
    const inner = createCustomTransport(async (req) => {
      if (req.headers?.Authorization === "Bearer expired") {
        return {
          status: 200,
          headers: { "x-auth-state": "expired" },
          data: { code: 40101 }
        };
      }
      return { status: 200, headers: {}, data: { ok: true } };
    });
    const wrapped = withUnauthorizedSingleFlight(inner, {
      isUnauthorized: (res) => res.headers.get("x-auth-state") === "expired",
      getHeaders: () => ({ Authorization: `Bearer ${token}` }),
      onUnauthorized: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("network hiccup");
        }
        token = "valid";
      }
    });

    await expect(wrapped.send({ url: "/biz", headers: { Authorization: "Bearer expired" } })).rejects.toMatchObject({
      code: "UNAUTHORIZED_REFRESH_FAILED",
      retryable: false
    });
    const recovered = await wrapped.send({ url: "/biz", headers: { Authorization: "Bearer expired" } });
    expect(attempts).toBe(2);
    expect(await recovered.json()).toEqual({ ok: true });
  });

  it("AgentClient 在无全局 fetch 环境下消费自定义 transport、AsyncIterable SSE 与异步 SeqCheckpointStore", async () => {
    vi.stubGlobal("fetch", undefined);

    const storeData = new Map<string, RunCheckpoint>();
    const convMap = new Map<string, string>();
    const asyncEvents: string[] = [];
    const asyncSeqStore: SeqCheckpointStore = {
      async getRunCheckpoint(runId) {
        await Promise.resolve();
        asyncEvents.push(`getRun:${runId}`);
        return storeData.get(runId) ?? null;
      },
      async saveRunCheckpoint(ckpt) {
        await Promise.resolve();
        asyncEvents.push(`save:${ckpt.runId}:${ckpt.lastSeq}`);
        storeData.set(ckpt.runId, ckpt);
        if (ckpt.conversationUid) {
          convMap.set(ckpt.conversationUid, ckpt.runId);
        }
      },
      async clearRunCheckpoint(runId) {
        await Promise.resolve();
        asyncEvents.push(`clearRun:${runId}`);
        storeData.delete(runId);
      },
      async getConversationRun(cid) {
        await Promise.resolve();
        const rid = convMap.get(cid);
        return rid ? (storeData.get(rid) ?? null) : null;
      },
      async clearConversationRun(cid) {
        await Promise.resolve();
        asyncEvents.push(`clearConv:${cid}`);
        const rid = convMap.get(cid);
        convMap.delete(cid);
        if (rid) storeData.delete(rid);
      },
      async flush() {
        asyncEvents.push("flush");
      }
    };

    const transport = createCustomTransport(async (req) => {
      if (req.url.endsWith("/runs") && req.method === "POST") {
        return {
          status: 200,
          headers: { "Content-Type": "application/json" },
          data: { conversationUid: "conv-1", runId: "run-1" }
        };
      }
      if (req.url.includes("/runs/run-1/stream")) {
        return {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
          async *stream(): AsyncIterable<Uint8Array | string> {
            // 混合 string chunk 与拆半多字节 UTF-8 Uint8Array chunk
            yield formatSseFrame("run_started", {
              seq: 1,
              runId: "run-1",
              conversationUid: "conv-1",
              mode: "default"
            });
            const bytes = encodeSse(
              formatSseFrame("content_delta", { seq: 2, delta: "你好世界" })
            );
            const splitAt = Math.floor(bytes.length * 0.6);
            yield bytes.slice(0, splitAt);
            yield bytes.slice(splitAt);
            yield formatSseFrame("done", { seq: 3, finishReason: "stop" });
          }
        };
      }
      if (req.url.endsWith("/conversations/conv-1/active-run")) {
        return {
          status: 200,
          headers: { "Content-Type": "application/json" },
          data: { activeRunId: null }
        };
      }
      throw new Error(`未预期请求: ${req.url}`);
    });

    const client = new AgentClient({
      baseUrl: "https://api.example.test",
      transport,
      seqStore: asyncSeqStore,
      parseError: (body, status) => ({ code: `CUSTOM_${status}`, message: body, retryable: false })
    });

    const started = await client.startTurn({ message: "hi" });
    expect(started.runId).toBe("run-1");
    expect(storeData.get("run-1")?.lastSeq).toBe(0);

    const seenEvents: string[] = [];
    const lastSeq = await client.streamRun("run-1", {
      onFrame: (frame) => {
        seenEvents.push(frame.event);
      }
    });
    expect(lastSeq).toBe(3);
    expect(seenEvents).toEqual(["run_started", "content_delta", "done"]);
    expect(storeData.has("run-1")).toBe(false);
    expect(asyncEvents).toContain("save:run-1:0");
    expect(asyncEvents).toContain("save:run-1:2");
    expect(asyncEvents).toContain("clearRun:run-1");

    // 恢复会话时异步读取并清理残留检查点
    await asyncSeqStore.saveRunCheckpoint({
      conversationUid: "conv-1",
      runId: "run-stale",
      lastSeq: 5,
      updatedAt: Date.now()
    });
    const resumed = await client.resumeConversation("conv-1");
    expect(resumed).toBeNull();
    expect(asyncEvents).toContain("clearConv:conv-1");
    expect(convMap.has("conv-1")).toBe(false);
  });

  it("AgentClient 与独立 CheckpointAdminClient 无缝共享同一 AgentTransportPort 实例（含 G1 字段）", async () => {
    const calls: string[] = [];
    const sharedTransport = createCustomTransport(async (req) => {
      calls.push(`${req.method ?? "GET"} ${req.url}`);
      if (req.url.startsWith("/checkpoints?")) {
        const record: CheckpointRecord = {
          runtimeKey: "rt-1",
          checkpointId: "ckpt_v2",
          appVersion: "1.5.0",
          appBaseCommit: "def5678",
          contentSha256: "c".repeat(64),
          status: "approved",
          origin: "harness2_evolve",
          epochCompatible: true,
          staleEpoch: false
        };
        return {
          status: 200,
          headers: { "X-Total-Count": "1", "X-Has-More": "false" },
          data: [record]
        };
      }
      if (req.url.startsWith("/checkpoints/ckpt_v2?")) {
        const detail: CheckpointDetailResponse = {
          record: {
            runtimeKey: "rt-1",
            checkpointId: "ckpt_v2",
            appVersion: "1.5.0",
            appBaseCommit: "def5678",
            contentSha256: "c".repeat(64),
            status: "approved",
            origin: "harness2_evolve",
            epochCompatible: false,
            staleEpoch: true
          },
          archiveAvailable: true,
          surfaceFileCount: 2,
          patchCount: 1,
          epochCompatible: false,
          staleEpoch: true
        };
        return { status: 200, headers: {}, data: detail };
      }
      if (req.url === "/routing" && req.method === "PUT") {
        const body = JSON.parse(String(req.body)) as UpdateRoutingRequest;
        const policy: RuntimeRoutingPolicy = {
          runtimeKey: body.runtimeKey ?? "rt-1",
          activeCheckpointId: body.activeCheckpointId,
          epochCompatible: true,
          staleEpoch: false
        };
        return { status: 200, headers: {}, data: policy };
      }
      if (req.url === "/capabilities") {
        return { status: 200, headers: {}, data: { modes: [{ name: "default" }] } };
      }
      if (req.url === "/fail") {
        return { status: 500, headers: {}, data: { msg: "boom" } };
      }
      throw new Error(`未预期请求: ${req.url}`);
    });

    const agentClient = new AgentClient({
      transport: sharedTransport,
      parseError: (body, status) => ({
        code: `BIZ_${status}`,
        message: `自定义错误:${body}`,
        retryable: true
      })
    });
    const adminClient = new CheckpointAdminClient({ transport: sharedTransport });

    const caps = await agentClient.getCapabilities();
    expect(caps.modes[0]?.name).toBe("default");

    const page = await adminClient.listCheckpointsPage({ runtimeKey: "rt-1" });
    expect(page.totalCount).toBe(1);
    expect(page.items[0]?.epochCompatible).toBe(true);
    expect(page.items[0]?.staleEpoch).toBe(false);

    const detail = await adminClient.getCheckpoint("ckpt_v2", { runtimeKey: "rt-1" });
    expect(detail.epochCompatible).toBe(false);
    expect(detail.staleEpoch).toBe(true);

    const routing = await adminClient.updateRouting({
      runtimeKey: "rt-1",
      activeCheckpointId: "ckpt_v2",
      forceOverride: true,
      reason: "紧急回滚覆盖"
    });
    expect(routing.activeCheckpointId).toBe("ckpt_v2");
    expect(routing.epochCompatible).toBe(true);

    await expect(agentClient.requestJson("/fail")).rejects.toBeInstanceOf(AgentClientError);
    await expect(agentClient.requestJson("/fail")).rejects.toMatchObject({
      code: "BIZ_500",
      retryable: true
    });
    expect(calls).toContain("GET /capabilities");
    expect(calls).toContain("PUT /routing");
  });

  it("R14-WEB-01: 静默 SSE stream 调用 abort() 不挂起且释放底层流", async () => {
    // 1. FetchAgentTransport 原生 ReadableStream 挂起场景
    const cancelNative = vi.fn();
    const hungFetch = vi.fn(async () => {
      return new Response(
        new ReadableStream<Uint8Array>({
          start() {
            // 故意不 enqueue 不 close，模拟静默 SSE
          },
          cancel() {
            cancelNative();
          }
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    });
    const fetchClient = new AgentClient({ fetchImpl: hungFetch as unknown as typeof fetch });
    const ac1 = new AbortController();
    const p1 = fetchClient.streamRun("r-hung", { signal: ac1.signal });
    await new Promise((r) => setTimeout(r, 15));
    ac1.abort();
    const race1 = await Promise.race([
      p1.then((v) => ({ outcome: "resolved", v })),
      new Promise<{ outcome: string }>((r) => setTimeout(() => r({ outcome: "HUNG" }), 150))
    ]);
    expect(race1.outcome).toBe("resolved");
    expect(cancelNative).toHaveBeenCalledTimes(1);

    // 2. 纯 AsyncIterable 自定义 transport 挂起场景
    const cancelCustom = vi.fn();
    const customTransport = createCustomTransport(async () => ({
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
      cancel: cancelCustom,
      async *stream() {
        await new Promise<void>(() => {
          // 永不 resolve，模拟静默自定义流
        });
      }
    }));
    const customClient = new AgentClient({ transport: customTransport });
    const ac2 = new AbortController();
    const p2 = customClient.streamRun("r-hung-2", { signal: ac2.signal });
    await new Promise((r) => setTimeout(r, 15));
    ac2.abort();
    const race2 = await Promise.race([
      p2.then((v) => ({ outcome: "resolved", v })),
      new Promise<{ outcome: string }>((r) => setTimeout(() => r({ outcome: "HUNG" }), 150))
    ]);
    expect(race2.outcome).toBe("resolved");
    expect(cancelCustom).toHaveBeenCalled();
  });

  it("R14-WEB-04: 叠用 withUnauthorizedSingleFlight 与 AgentClient.onUnauthorized 立即报错防双刷新", () => {
    const wrapped = withUnauthorizedSingleFlight(
      createCustomTransport(async () => ({ status: 200, headers: {}, data: {} })),
      { onUnauthorized: async () => {} }
    );
    expect(isUnauthorizedSingleFlightTransport(wrapped)).toBe(true);
    expect(() => new AgentClient({ transport: wrapped, onUnauthorized: async () => {} })).toThrow(
      /DUPLICATE_UNAUTHORIZED_MIDDLEWARE|withUnauthorizedSingleFlight/
    );
  });

  it("R14-WEB-05: 异步 seqStore 抛错在 done 后不误重连，startTurn 不丢弃已创建 Turn，getRunCheckpoint 抛不可重试错", async () => {
    let streamCalls = 0;
    const clearRunCheckpoint = vi.fn(async () => {
      throw new Error("IndexedDB quota exceeded");
    });
    const saveRunCheckpoint = vi.fn(async () => {
      throw new Error("IndexedDB closed");
    });
    const transport = createCustomTransport(async (req) => {
      if (req.url.endsWith("/runs") && req.method === "POST") {
        return {
          status: 200,
          headers: { "Content-Type": "application/json" },
          data: { conversationUid: "c1", runId: "r-ok" }
        };
      }
      if (req.url.includes("/runs/r-ok/stream")) {
        streamCalls += 1;
        return {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
          async *stream() {
            yield formatSseFrame("run_started", { seq: 1, runId: "r-ok", conversationUid: "c1", mode: "default" });
            yield formatSseFrame("done", { seq: 2, finishReason: "stop" });
          }
        };
      }
      throw new Error(`unexpected ${req.url}`);
    });
    const brokenStore: SeqCheckpointStore = {
      async getRunCheckpoint() {
        return null;
      },
      saveRunCheckpoint,
      clearRunCheckpoint,
      async getConversationRun() {
        return null;
      },
      async clearConversationRun() {}
    };
    const client = new AgentClient({ transport, seqStore: brokenStore, maxRetries: 3, initialBackoffMs: 1 });
    const started = await client.startTurn({ message: "hi" });
    expect(started.runId).toBe("r-ok");
    const lastSeq = await client.streamRun("r-ok");
    expect(lastSeq).toBe(2);
    expect(streamCalls).toBe(1);
    expect(clearRunCheckpoint).toHaveBeenCalledTimes(1);

    const getBrokenClient = new AgentClient({
      transport,
      maxRetries: 3,
      initialBackoffMs: 1,
      seqStore: {
        ...brokenStore,
        async getRunCheckpoint() {
          throw new Error("read failure");
        }
      }
    });
    await expect(getBrokenClient.streamRun("r-ok")).rejects.toMatchObject({
      code: "SEQ_STORE_ERROR",
      retryable: false
    });
    expect(streamCalls).toBe(1);
  });

  it("R14-WEB-06 & R14-WEB-08: TriggerEvolveRunDispatchRef 泛型支持与 HTTP 304 跨实现统一 ok=true 返回 undefined", async () => {
    const fetch304 = new FetchAgentTransport({
      fetchImpl: (async () => new Response(null, { status: 304 })) as unknown as typeof fetch
    });
    const custom304 = createCustomTransport(async () => ({ status: 304, headers: {} }));
    const fRes = await fetch304.send({ url: "https://example.test/r" });
    const cRes = await custom304.send({ url: "https://example.test/r" });
    expect(fRes.ok).toBe(true);
    expect(cRes.ok).toBe(true);

    const client304 = new AgentClient({ transport: fetch304 });
    expect(await client304.requestJson("/r")).toBeUndefined();

    const adminDispatch = new CheckpointAdminClient({
      transport: createCustomTransport(async () => ({
        status: 202,
        headers: {},
        data: {
          evolveRunId: "ev-disp-1",
          jobId: "job-1",
          status: "queued",
          backend: "webhook",
          message: "dispatched",
          metadata: null
        }
      }))
    });
    const ref = await adminDispatch.triggerEvolveRun<TriggerEvolveRunDispatchRef>({ runtimeKey: "rt-1" });
    expect(ref.jobId).toBe("job-1");
    expect(ref.backend).toBe("webhook");
  });

  it("R14-WEB-10: readSseStream 在宿主缺失 TextDecoder/TextEncoder 时纯 JS 兜底解码跨 chunk 多字节 UTF-8", async () => {
    vi.stubGlobal("TextDecoder", undefined);
    vi.stubGlobal("TextEncoder", undefined);
    const full = formatSseFrame("content_delta", { seq: 1, delta: "中文兜底解码😀" });
    const rawBytes = Buffer.from(full, "utf8");
    // 在多字节字符中间切割验证 pending 字节缓存
    const chineseIdx = rawBytes.indexOf(Buffer.from("中文", "utf8")) + 1;
    const chunks = [rawBytes.subarray(0, chineseIdx), rawBytes.subarray(chineseIdx)];
    async function* gen() {
      for (const c of chunks) {
        yield new Uint8Array(c);
      }
    }
    const frames = [];
    for await (const frame of readSseStream(gen())) {
      frames.push(frame);
    }
    expect(frames).toHaveLength(1);
    expect((frames[0] as { payload: { delta: string } }).payload.delta).toBe("中文兜底解码😀");
  });
});
