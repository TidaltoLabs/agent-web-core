import { formatSseFrame } from "@tidaltolabs/agent-protocol";
import { describe, expect, it, vi } from "vitest";
import {
  AgentClient,
  SseStreamInterruptedError,
  createCustomTransport,
  withUnauthorizedSingleFlight,
  type AgentTransportPort
} from "../src/index.js";
import { mergeHeadersCaseInsensitive } from "../src/endpoints.js";
import { AgentHttpTransport } from "../src/http-transport.js";
import { wrapFetchResponse } from "../src/transport-port.js";

function encodeSse(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * 构造缺失 `body.cancel` 方法的精简 ReadableStream mock（模拟部分非标准/裁剪运行时）。
 */
function createMinimalStreamWithoutCancel(
  chunks: Uint8Array[],
  onReaderCancel?: () => void
): ReadableStream<Uint8Array> {
  let index = 0;
  return {
    getReader() {
      return {
        async read() {
          if (index < chunks.length) {
            return { value: chunks[index++]!, done: false };
          }
          return { value: undefined, done: true };
        },
        async cancel() {
          onReaderCancel?.();
        },
        releaseLock() {
          // no-op
        }
      };
    }
  } as unknown as ReadableStream<Uint8Array>;
}

describe("V1.5.1 · @tidaltolabs/agent-client 流取消安全加固与 getHeaders DX", () => {
  it("wrapFetchResponse 与 createCustomTransport 对缺失 body.cancel 幂等安全且不抛 TypeError", async () => {
    const minimalBody = createMinimalStreamWithoutCancel([]);
    const fakeResp = {
      status: 200,
      ok: true,
      headers: new Headers({ "Content-Type": "text/event-stream" }),
      body: minimalBody,
      text: async () => "",
      json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0),
      blob: async () => new Blob([])
    } as unknown as Response;

    const wrappedFetchResp = wrapFetchResponse(fakeResp);
    await expect(wrappedFetchResp.cancel?.()).resolves.toBeUndefined();
    await expect(wrappedFetchResp.cancel?.()).resolves.toBeUndefined();

    const customTransport = createCustomTransport(async () => ({
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
      body: createMinimalStreamWithoutCancel([])
    }));
    const customResp = await customTransport.send({ url: "/stream" });
    await expect(customResp.cancel?.()).resolves.toBeUndefined();
    await expect(customResp.cancel?.()).resolves.toBeUndefined();
  });

  it("缺失 body.cancel 的精简 ReadableStream 断流准确抛出 SseStreamInterruptedError 而非 TypeError", async () => {
    const readerCancel = vi.fn();
    const partialChunk = encodeSse(
      formatSseFrame("run_started", {
        seq: 1,
        runId: "r-min",
        conversationUid: "c-min",
        mode: "default"
      })
    );
    const fakeFetch = vi.fn(async () => {
      return {
        status: 200,
        ok: true,
        headers: new Headers({ "Content-Type": "text/event-stream" }),
        body: createMinimalStreamWithoutCancel([partialChunk], readerCancel),
        text: async () => "",
        json: async () => ({}),
        arrayBuffer: async () => new ArrayBuffer(0),
        blob: async () => new Blob([])
      } as unknown as Response;
    });

    const client = new AgentClient({
      fetchImpl: fakeFetch as unknown as typeof fetch,
      maxRetries: 0
    });

    await expect(client.streamDirect("/runs/stream", { method: "POST" })).rejects.toBeInstanceOf(
      SseStreamInterruptedError
    );
    expect(readerCancel).toHaveBeenCalledTimes(1);
  });

  it("wrapFetchResponse 与 createCustomTransport 隔离 body.cancel / raw.cancel 同步抛错与异步拒绝并保证单次执行", async () => {
    const syncThrowCancel = vi.fn(() => {
      throw new Error("sync cancel boom");
    });
    const fakeSyncResp = {
      status: 200,
      ok: true,
      headers: new Headers(),
      body: { getReader: () => ({}), cancel: syncThrowCancel },
      text: async () => "",
      json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0),
      blob: async () => new Blob([])
    } as unknown as Response;
    const wrappedSync = wrapFetchResponse(fakeSyncResp);
    await expect(wrappedSync.cancel?.()).resolves.toBeUndefined();
    await expect(wrappedSync.cancel?.()).resolves.toBeUndefined();
    expect(syncThrowCancel).toHaveBeenCalledTimes(1);

    const asyncRejectCancel = vi.fn(async () => {
      throw new Error("async cancel boom");
    });
    const fakeAsyncResp = {
      status: 200,
      ok: true,
      headers: new Headers(),
      body: { getReader: () => ({}), cancel: asyncRejectCancel },
      text: async () => "",
      json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0),
      blob: async () => new Blob([])
    } as unknown as Response;
    const wrappedAsync = wrapFetchResponse(fakeAsyncResp);
    await expect(wrappedAsync.cancel?.()).resolves.toBeUndefined();
    await expect(wrappedAsync.cancel?.()).resolves.toBeUndefined();
    expect(asyncRejectCancel).toHaveBeenCalledTimes(1);

    const customBodySyncThrow = vi.fn(() => {
      throw new Error("custom body sync boom");
    });
    const customBodyTransport = createCustomTransport(async () => ({
      status: 200,
      headers: {},
      body: { getReader: () => ({}), cancel: customBodySyncThrow }
    }));
    const cbResp = await customBodyTransport.send({ url: "/cb" });
    await expect(cbResp.cancel?.()).resolves.toBeUndefined();
    await expect(cbResp.cancel?.()).resolves.toBeUndefined();
    expect(customBodySyncThrow).toHaveBeenCalledTimes(1);

    const customRawSyncThrow = vi.fn(() => {
      throw new Error("custom raw sync boom");
    });
    const customRawTransport = createCustomTransport(async () => ({
      status: 200,
      headers: {},
      cancel: customRawSyncThrow
    }));
    const crResp = await customRawTransport.send({ url: "/cr" });
    await expect(crResp.cancel?.()).resolves.toBeUndefined();
    await expect(crResp.cancel?.()).resolves.toBeUndefined();
    expect(customRawSyncThrow).toHaveBeenCalledTimes(1);
  });

  it("usesReadableBody=true 路径：断流与 Abort 底层流均只取消一次且不重复调用 resp.cancel", async () => {
    // 1) 断流异常中断
    let interruptCancelCount = 0;
    const interruptRespCancel = vi.fn();
    const interruptTransport: AgentTransportPort = {
      async send() {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ "Content-Type": "text/event-stream" }),
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encodeSse(
                  formatSseFrame("run_started", {
                    seq: 1,
                    runId: "r-int",
                    conversationUid: "c-int",
                    mode: "default"
                  })
                )
              );
              controller.close();
            },
            cancel() {
              interruptCancelCount += 1;
            }
          }),
          cancel: interruptRespCancel,
          text: async () => "",
          json: async () => ({}),
          arrayBuffer: async () => new ArrayBuffer(0),
          blob: async () => new Blob([])
        };
      }
    };
    const interruptClient = new AgentClient({ transport: interruptTransport, maxRetries: 0 });
    await expect(
      interruptClient.streamDirect("/runs/stream", { method: "POST" })
    ).rejects.toBeInstanceOf(SseStreamInterruptedError);
    expect(interruptRespCancel).toHaveBeenCalledTimes(0);
    // 已正常 close() 的 ReadableStream 在规范上不再回调 underlyingSource.cancel()
    expect(interruptCancelCount).toBe(0);

    // 2) 运行中 Abort 中止
    let abortCancelCount = 0;
    const abortRespCancel = vi.fn();
    const abortTransport: AgentTransportPort = {
      async send() {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ "Content-Type": "text/event-stream" }),
          body: new ReadableStream<Uint8Array>({
            start() {
              // 挂起等待中止
            },
            cancel() {
              abortCancelCount += 1;
            }
          }),
          cancel: abortRespCancel,
          text: async () => "",
          json: async () => ({}),
          arrayBuffer: async () => new ArrayBuffer(0),
          blob: async () => new Blob([])
        };
      }
    };
    const abortClient = new AgentClient({ transport: abortTransport, maxRetries: 0 });
    const ac = new AbortController();
    const p = abortClient.streamRun("r-abort", { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    await expect(p).resolves.toBe(0);
    expect(abortCancelCount).toBe(1);
    expect(abortRespCancel).toHaveBeenCalledTimes(0);

    // 3) 进入 readSseStream 前已 Abort：resp.cancel 同步抛错被隔离且恰好执行一次，返回 afterSeq
    const preAbortCancel = vi.fn(() => {
      throw new Error("pre-abort sync throw");
    });
    const preAbortTransport: AgentTransportPort = {
      async send() {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ "Content-Type": "text/event-stream" }),
          body: new ReadableStream<Uint8Array>({ start() {} }),
          cancel: preAbortCancel,
          text: async () => "",
          json: async () => ({}),
          arrayBuffer: async () => new ArrayBuffer(0),
          blob: async () => new Blob([])
        };
      }
    };
    // 绕过 streamRunInternal 顶部 signal.aborted 早退，经 streamDirect 验证 consumeSseResponse 入口分支
    const preAbortClient = new AgentClient({ transport: preAbortTransport, maxRetries: 0 });
    const preAc = new AbortController();
    preAc.abort();
    await expect(
      preAbortClient.streamDirect("/runs/stream", { method: "POST" }, { signal: preAc.signal, afterSeq: 7 })
    ).resolves.toBe(7);
    expect(preAbortCancel).toHaveBeenCalledTimes(1);
  });

  it("纯 AsyncIterable（usesReadableBody=false）路径：断流、Abort 与预 Abort 均严格 cancelCount === 1", async () => {
    // 1) 断流异常中断
    let interruptCancelCount = 0;
    const interruptTransport = createCustomTransport(async () => ({
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
      cancel: () => {
        interruptCancelCount += 1;
      },
      async *stream() {
        yield formatSseFrame("run_started", {
          seq: 1,
          runId: "r-ai-int",
          conversationUid: "c-ai",
          mode: "default"
        });
      }
    }));
    const interruptClient = new AgentClient({ transport: interruptTransport, maxRetries: 0 });
    await expect(
      interruptClient.streamDirect("/runs/stream", { method: "POST" })
    ).rejects.toBeInstanceOf(SseStreamInterruptedError);
    expect(interruptCancelCount).toBe(1);

    // 2) 运行中 Abort 中止
    let abortCancelCount = 0;
    const abortTransport = createCustomTransport(async () => ({
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
      cancel: () => {
        abortCancelCount += 1;
      },
      async *stream() {
        await new Promise<void>(() => {
          // 挂起等待中止
        });
      }
    }));
    const abortClient = new AgentClient({ transport: abortTransport, maxRetries: 0 });
    const ac = new AbortController();
    const p = abortClient.streamRun("r-ai-abort", { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    await expect(p).resolves.toBe(0);
    expect(abortCancelCount).toBe(1);

    // 3) 预取消 Abort（含同步抛错隔离）
    let preAbortCancelCount = 0;
    const preAbortTransport = createCustomTransport(async () => ({
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
      cancel: () => {
        preAbortCancelCount += 1;
        throw new Error("async iterable pre-abort boom");
      },
      async *stream() {
        yield formatSseFrame("done", { seq: 1, finishReason: "stop" });
      }
    }));
    const preAbortClient = new AgentClient({ transport: preAbortTransport, maxRetries: 0 });
    const preAc = new AbortController();
    preAc.abort();
    await expect(
      preAbortClient.streamDirect("/runs/stream", { method: "POST" }, { signal: preAc.signal, afterSeq: 9 })
    ).resolves.toBe(9);
    expect(preAbortCancelCount).toBe(1);
  });

  it("getHeaders 支持条件空对象与 undefined 值键，运行时自动过滤并保留原型污染防护", async () => {
    let token: string | undefined = undefined;
    const capturedHeaders: Array<Readonly<Record<string, string>> | undefined> = [];
    const inner = createCustomTransport(async (req) => {
      capturedHeaders.push(req.headers);
      if (req.url.endsWith("/need-auth") && !req.headers?.Authorization) {
        return { status: 401, headers: {}, data: { message: "unauth" } };
      }
      return { status: 200, headers: {}, data: { ok: true } };
    });

    // 1) AgentClient / AgentHttpTransport：条件返回空对象与含 undefined 的对象
    const client = new AgentClient({
      transport: inner,
      getHeaders: () => (token ? { Authorization: `Bearer ${token}` } : {})
    });
    await client.requestJson("/ping");
    expect(capturedHeaders.at(-1)).toEqual({});

    const httpTransport = new AgentHttpTransport({
      transport: inner,
      getHeaders: async () => ({
        Authorization: token ? `Bearer ${token}` : undefined,
        "X-Trace": "t-1"
      })
    });
    await httpTransport.requestJson("/ping-undef");
    const lastHttpHeaders = capturedHeaders.at(-1) ?? {};
    expect(lastHttpHeaders).toEqual({ "X-Trace": "t-1" });
    expect(Object.hasOwn(lastHttpHeaders, "Authorization")).toBe(false);

    // 2) withUnauthorizedSingleFlight：getHeaders 返回含 undefined 的对象
    const wrapped = withUnauthorizedSingleFlight(inner, {
      getHeaders: () => ({
        Authorization: token ? `Bearer ${token}` : undefined,
        "X-Retry": "1"
      }),
      onUnauthorized: () => {
        token = "fresh-token";
      }
    });
    const res = await wrapped.send({ url: "/need-auth" });
    expect(res.ok).toBe(true);
    expect(capturedHeaders.at(-1)).toEqual({
      Authorization: "Bearer fresh-token",
      "X-Retry": "1"
    });

    // 3) mergeHeadersCaseInsensitive 运行时严格返回 Record<string, string> 并维持原型污染防护
    const poisoned = Object.create(null) as Record<string, string | undefined>;
    poisoned["__proto__"] = "bad";
    poisoned["constructor"] = "bad";
    poisoned["prototype"] = "bad";
    poisoned["authorization"] = undefined;
    poisoned["X-Keep"] = "yes";
    const merged: Record<string, string> = mergeHeadersCaseInsensitive(
      { Authorization: "Bearer existing" },
      poisoned
    );
    expect(merged).toEqual({
      Authorization: "Bearer existing",
      "X-Keep": "yes"
    });
    expect(Object.hasOwn(merged, "constructor")).toBe(false);
    expect(Object.hasOwn(merged, "prototype")).toBe(false);
  });
});
