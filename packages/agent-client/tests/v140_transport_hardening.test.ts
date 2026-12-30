import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentClientError,
  CheckpointAdminClient,
  type EvolveAdminRawResponse
} from "../src/index.js";
import { appendQuery, mergeHeadersCaseInsensitive } from "../src/endpoints.js";
import { AgentHttpTransport } from "../src/http-transport.js";
import { SessionStorageSeqStore } from "../src/seq-store.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("V1.4.0 · @tidaltolabs/agent-client 传输层与跨环境加固（A 刀 #6）", () => {
  it("CheckpointAdminClient 支持非 WHATWG 自定义响应对象（分页/解包 JSON/bytes 下载/错误头大小写不敏感）", async () => {
    const payloadBytes = new TextEncoder().encode("fake-tar-gz-bytes");
    const admin = new CheckpointAdminClient({
      unwrapResponse: (raw) => {
        if (raw && typeof raw === "object" && "data" in raw) {
          return (raw as { data: unknown }).data;
        }
        return raw;
      },
      transport: {
        requestJson: async () => {
          throw new Error("配置 unwrapResponse 或分页/下载路径时应统一走 requestRaw");
        },
        requestRaw: async (path): Promise<EvolveAdminRawResponse> => {
          if (path.startsWith("/checkpoints?")) {
            // 仅提供 json() 与普通对象 headers，且省略 ok 字段验证自动按 2xx 推导
            return {
              status: 200,
              headers: {
                "X-Total-Count": "12",
                "x-has-more": "true"
              },
              json: async () => ({
                data: [
                  {
                    runtimeKey: "rt-1",
                    checkpointId: "ckpt_1",
                    appVersion: "1.4.0",
                    appBaseCommit: "abc1234",
                    contentSha256: "a".repeat(64),
                    status: "approved",
                    origin: "harness2_evolve"
                  }
                ]
              })
            };
          }
          if (path.startsWith("/checkpoints/ckpt_1/download")) {
            // 提供自定义 { get(name) } headers 与 bytes() 回退构造 Blob
            const headerMap: Record<string, string> = {
              "content-disposition": `attachment; filename*=UTF-8''ckpt%201.tar.gz`,
              "x-checkpoint-sha256": "b".repeat(64),
              "content-type": "application/gzip"
            };
            return {
              ok: true,
              status: 200,
              headers: { get: (name) => headerMap[name.toLowerCase()] ?? null },
              bytes: async () => payloadBytes
            };
          }
          if (path.startsWith("/routing")) {
            return {
              status: 204,
              headers: {}
            };
          }
          if (path.startsWith("/evolve/runs")) {
            return {
              ok: false,
              status: 429,
              headers: { "X-Error-Code": "RATE_LIMITED" },
              json: async () => ({ message: "请求过于频繁" })
            };
          }
          throw new Error(`未预期请求路径: ${path}`);
        }
      }
    });

    const page = await admin.listCheckpointsPage({ runtimeKey: "rt-1", limit: 1 });
    expect(page.totalCount).toBe(12);
    expect(page.hasMore).toBe(true);
    expect(page.items[0]?.checkpointId).toBe("ckpt_1");

    const downloaded = await admin.downloadCheckpointArchiveWithMeta("ckpt_1", {
      runtimeKey: "rt-1"
    });
    expect(downloaded.filename).toBe("ckpt 1.tar.gz");
    expect(downloaded.sha256).toBe("b".repeat(64));
    expect(downloaded.blob.type).toBe("application/gzip");
    expect(await downloaded.blob.text()).toBe("fake-tar-gz-bytes");

    const emptyRouting = await admin.getRouting({ runtimeKey: "rt-1" });
    expect(emptyRouting).toBeUndefined();

    await expect(admin.listEvolveRuns({ runtimeKey: "rt-1" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
      message: "请求过于频繁",
      status: 429,
      retryable: true
    });
  });

  it("自定义响应对象缺少可读载荷方法时显式抛出 INVALID_RESPONSE_ADAPTER；非法 JSON 抛 INVALID_JSON_RESPONSE", async () => {
    const missingBodyAdmin = new CheckpointAdminClient({
      unwrapResponse: (raw) => raw,
      transport: {
        requestJson: async () => {
          throw new Error("不应触发");
        },
        requestRaw: async () => ({ status: 200, headers: {} })
      }
    });
    await expect(missingBodyAdmin.getRouting()).rejects.toMatchObject({
      code: "INVALID_RESPONSE_ADAPTER"
    });
    await expect(missingBodyAdmin.downloadCheckpointArchive("ckpt_1")).rejects.toMatchObject({
      code: "INVALID_RESPONSE_ADAPTER"
    });

    const badJsonAdmin = new CheckpointAdminClient({
      unwrapResponse: (raw) => raw,
      transport: {
        requestJson: async () => {
          throw new Error("不应触发");
        },
        requestRaw: async () => ({
          status: 200,
          headers: {},
          bytes: async () => new TextEncoder().encode("{invalid")
        })
      }
    });
    await expect(badJsonAdmin.getRouting()).rejects.toMatchObject({
      code: "INVALID_JSON_RESPONSE"
    });

    const textBlobAdmin = new CheckpointAdminClient({
      transport: {
        requestJson: async () => {
          throw new Error("不应触发");
        },
        requestRaw: async () => ({
          status: 200,
          headers: { "Content-Type": "text/plain" },
          text: async () => "plain-archive-body"
        })
      }
    });
    const res = await textBlobAdmin.downloadCheckpointArchiveWithMeta("ckpt_2");
    expect(res.blob.type).toBe("text/plain");
    expect(await res.blob.text()).toBe("plain-archive-body");
  });

  it("AgentHttpTransport 默认 resolveFetch 绑定 globalThis 接收者，避免严格宿主 Illegal invocation", async () => {
    let capturedThis: unknown = undefined;
    const strictFetch = function (this: unknown) {
      capturedThis = this;
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    } as typeof fetch;

    vi.stubGlobal("fetch", strictFetch);
    const transport = new AgentHttpTransport({ baseUrl: "https://example.test" });
    const data = await transport.requestJson<{ ok: boolean }>("/ping");
    expect(data).toEqual({ ok: true });
    expect(capturedThis).toBe(globalThis);
  });

  it("AgentHttpTransport 在缺少 globalThis.fetch 且未注入 fetchImpl 时抛 FETCH_UNAVAILABLE", () => {
    vi.stubGlobal("fetch", undefined);
    expect(() => new AgentHttpTransport({ baseUrl: "https://example.test" })).toThrowError(
      AgentClientError
    );
  });

  it("Headers 与 URLSearchParams 缺失时 endpoints 工具安全回退且不抛 ReferenceError", () => {
    vi.stubGlobal("Headers", undefined);
    vi.stubGlobal("URLSearchParams", undefined);

    expect(
      mergeHeadersCaseInsensitive(
        { Authorization: "Bearer old", "X-Custom": "1" },
        [["authorization", "Bearer new"]]
      )
    ).toEqual({
      "X-Custom": "1",
      authorization: "Bearer new"
    });

    expect(
      appendQuery("/checkpoints", {
        runtimeKey: "rt 1",
        status: "eval_passed",
        empty: "",
        nil: null,
        missing: undefined
      })
    ).toBe("/checkpoints?runtimeKey=rt%201&status=eval_passed");

    expect(appendQuery("/checkpoints?a=1", { b: "x&y" })).toBe("/checkpoints?a=1&b=x%26y");
    expect(appendQuery("/checkpoints", { empty: "", missing: undefined })).toBe("/checkpoints");
  });

  it("P1-4 PoC：mergeHeadersCaseInsensitive 防原型污染、跳过 undefined、支持跨 realm Headers 与数组多值拼接", () => {
    const poisoned = Object.create(null) as Record<string, string>;
    poisoned["__proto__"] = { evil: 1 } as unknown as string;
    poisoned["constructor"] = "oops";
    poisoned["prototype"] = "bad";
    poisoned["X-Undef"] = undefined as unknown as string;
    poisoned["X-Valid"] = "ok";

    const merged = mergeHeadersCaseInsensitive(poisoned);
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect((merged as { evil?: number }).evil).toBeUndefined();
    expect(Object.hasOwn(merged, "constructor")).toBe(false);
    expect(Object.hasOwn(merged, "prototype")).toBe(false);
    expect(Object.hasOwn(merged, "X-Undef")).toBe(false);
    expect(merged["X-Valid"]).toBe("ok");

    // 跨 realm Headers（非当前 realm instanceof Headers）通过 get + forEach 鸭子类型识别
    const foreignHeaders = {
      get: (name: string) => (name.toLowerCase() === "x-cross" ? "realm-val" : null),
      forEach: (cb: (value: string, key: string) => void) => {
        cb("realm-val", "X-Cross");
      }
    } as unknown as Headers;

    const crossMerged = mergeHeadersCaseInsensitive(
      { "X-Tag": "old" },
      foreignHeaders,
      [
        ["X-Tag", "a"],
        ["x-tag", "b"]
      ]
    );
    expect(crossMerged).toEqual({
      "X-Cross": "realm-val",
      "x-tag": "a, b"
    });
  });

  it("P2-4 PoC：appendQuery 剥离还原 #fragment、跳过空数组、展开重复键且有/无 URLSearchParams 编码一致", () => {
    const params = {
      q: "a b!*()",
      arr: ["x", "", "y", null],
      emptyArr: [],
      nil: null
    };
    const withUsp = appendQuery("/checkpoints?base=1#frag", params);
    vi.stubGlobal("URLSearchParams", undefined);
    const withoutUsp = appendQuery("/checkpoints?base=1#frag", params);
    expect(withUsp).toBe("/checkpoints?base=1&q=a%20b%21%2A%28%29&arr=x&arr=y#frag");
    expect(withoutUsp).toBe(withUsp);
  });

  it("P1-5 & P2-3 PoC：TextDecoder 缺失时纯 JS UTF-8 兜底不丢错误体，且支持重复键 null 跳过、string[]、304 与空体 200", async () => {
    vi.stubGlobal("TextDecoder", undefined);
    const errorBytes = new TextEncoder().encode(
      JSON.stringify({ code: "UPSTREAM_FAIL", message: "错误详情 🚀 中文" })
    );
    const okBytes = new TextEncoder().encode(
      JSON.stringify({ activeCheckpointId: "ckpt_utf8_✅" })
    );

    const admin = new CheckpointAdminClient({
      unwrapResponse: (raw) => raw,
      transport: {
        requestJson: async () => {
          throw new Error("不应触发");
        },
        requestRaw: async (path): Promise<EvolveAdminRawResponse> => {
          if (path === "/routing?runtimeKey=err-bytes") {
            return { ok: false, status: 500, headers: {}, bytes: async () => errorBytes };
          }
          if (path === "/routing?runtimeKey=err-null") {
            return { ok: false, status: 500, headers: {}, json: async () => null };
          }
          if (path === "/routing?runtimeKey=ok-bytes") {
            return { status: 200, headers: {}, bytes: async () => okBytes };
          }
          if (path === "/routing?runtimeKey=not-mod") {
            return { status: 304, headers: {} };
          }
          if (path === "/routing?runtimeKey=empty-200") {
            return { status: 200, headers: { "Content-Length": "0" }, json: async () => { throw new SyntaxError("empty"); } };
          }
          if (path.startsWith("/checkpoints?")) {
            return {
              status: 200,
              headers: {
                "x-total-count": null,
                "X-Total-Count": "42",
                "x-has-more": ["false"]
              },
              json: async () => []
            };
          }
          throw new Error(`未预期路径: ${path}`);
        }
      }
    });

    await expect(admin.getRouting({ runtimeKey: "err-bytes" })).rejects.toMatchObject({
      code: "UPSTREAM_FAIL",
      message: "错误详情 🚀 中文",
      status: 500
    });
    await expect(admin.getRouting({ runtimeKey: "err-null" })).rejects.toMatchObject({
      code: "HTTP_500",
      message: "HTTP 500",
      status: 500
    });
    expect(await admin.getRouting({ runtimeKey: "ok-bytes" })).toEqual({
      activeCheckpointId: "ckpt_utf8_✅"
    });
    expect(await admin.getRouting({ runtimeKey: "not-mod" })).toBeUndefined();
    expect(await admin.getRouting({ runtimeKey: "empty-200" })).toBeUndefined();

    const page = await admin.listCheckpointsPage({ runtimeKey: "hdr-test" });
    expect(page.totalCount).toBe(42);
    expect(page.hasMore).toBe(false);
  });

  it("P2-5 PoC：SessionStorageSeqStore 删除遭遇持续 QuotaExceededError 时不复活旧值，且恢复后可同步落盘", () => {
    let nowMs = 10_000;
    const kv = new Map<string, string>();
    let failWrites = false;
    const storage = {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failWrites) {
          const err = new Error("QuotaExceededError");
          err.name = "QuotaExceededError";
          throw err;
        }
        kv.set(k, v);
      },
      removeItem: (k: string) => {
        kv.delete(k);
      }
    };

    const store = new SessionStorageSeqStore("p25:", storage, {
      writeThrottleMs: 0,
      now: () => nowMs
    });
    store.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 3, updatedAt: nowMs });
    expect(store.getRunCheckpoint("r1")?.lastSeq).toBe(3);

    nowMs += 10;
    failWrites = true;
    store.clearRunCheckpoint("r1");
    expect(store.getRunCheckpoint("r1")).toBeNull();
    expect(store.getConversationRun("c1")).toBeNull();

    // 写入恢复后，下次任意保存会连带把未落盘删除写入远端 tombstone，防止旧值复活
    nowMs += 10;
    failWrites = false;
    store.saveRunCheckpoint({ conversationUid: "c2", runId: "r2", lastSeq: 1, updatedAt: nowMs });
    expect(store.getRunCheckpoint("r1")).toBeNull();
    expect(store.getRunCheckpoint("r2")?.lastSeq).toBe(1);
    const reloaded = new SessionStorageSeqStore("p25:", storage, {
      writeThrottleMs: 0,
      now: () => nowMs
    });
    expect(reloaded.getRunCheckpoint("r1")).toBeNull();
    expect(reloaded.getRunCheckpoint("r2")?.lastSeq).toBe(1);
  });

  it("globalThis.sessionStorage getter 抛出 SecurityError 时 SessionStorageSeqStore 安全降级为内存存储", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        const err = new Error("Access is denied for this document.");
        err.name = "SecurityError";
        throw err;
      }
    });

    try {
      const store = new SessionStorageSeqStore("sec_test:");
      store.saveRunCheckpoint({
        conversationUid: "conv_1",
        runId: "run_1",
        lastSeq: 7,
        updatedAt: Date.now()
      });
      expect(store.getRunCheckpoint("run_1")?.lastSeq).toBe(7);
      expect(store.getConversationRun("conv_1")?.runId).toBe("run_1");
      store.clearConversationRun("conv_1");
      expect(store.getRunCheckpoint("run_1")).toBeNull();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "sessionStorage", originalDescriptor);
      } else {
        delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });
});
