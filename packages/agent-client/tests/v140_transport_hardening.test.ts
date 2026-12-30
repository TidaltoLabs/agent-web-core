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
