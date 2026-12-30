import type { SseEventFrame } from "@tidaltolabs/agent-protocol";
import type { AgentClientEndpoints, StreamRunOptions } from "./endpoints.js";
import { AgentClientError, SseStreamInterruptedError } from "./errors.js";
import { isAbortError, parseEnvelopeError, type AgentHttpTransport } from "./http-transport.js";
import type { SeqCheckpointStore } from "./seq-store.js";
import { readSseStream } from "./sse-reader.js";
import type { AgentTransportResponse } from "./transport-port.js";

const TERMINAL_EVENT_SET = new Set(["done", "error"]);
const DEFAULT_MAX_TOTAL_RECONNECTS = 20;

/**
 * 私有包裹异常：精确区分用户 `onFrame` 回调抛错与底层 SSE 网络中断，避免误触发自动重连。
 */
class UserCallbackError extends Error {
  public readonly originalError: unknown;

  constructor(originalError: unknown) {
    super("用户回调执行异常");
    this.name = "UserCallbackError";
    this.originalError = originalError;
  }
}

export interface RetryPolicy {
  readonly maxRetries: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly jitter: boolean;
  /** 单次流消费的全局累计重连预算上限（默认 20；防止每吐 1 帧就断流的故障代理死循环）。 */
  readonly maxTotalReconnects?: number;
  /** 单个未闭合 SSE 缓冲区最大 UTF-8 字节数（透传至 `readSseStream`）。 */
  readonly maxBufferBytes?: number;
}

/**
 * 计算第 `attempt` 次重连的退避延迟毫秒数（带上限截断、非有限值保护与可选 Equal jitter `[0.5*exp, exp]`）。
 */
export function computeBackoffMs(policy: RetryPolicy, attempt: number): number {
  const base = policy.initialBackoffMs;
  if (base <= 0) {
    return 0;
  }
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const exp = Math.min(policy.maxBackoffMs, base * 2 ** (safeAttempt - 1));
  if (!Number.isFinite(exp) || exp <= 0) {
    return 0;
  }
  return policy.jitter ? exp * (0.5 + Math.random() * 0.5) : exp;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface StreamCursorState {
  runId: string;
  conversationUid?: string;
  cursor: number;
}

/**
 * SSE 流式响应消费与断点续流调度器：
 * 统一处理幂等去重、回调异常隔离、检查点持久化、非终态退出刷盘及指数退避重连。
 */
export class SseStreamRunner {
  constructor(
    private readonly transport: AgentHttpTransport,
    private readonly endpoints: AgentClientEndpoints,
    private readonly seqStore: SeqCheckpointStore,
    private readonly policy: RetryPolicy
  ) {}

  private async consumeSseResponse(
    resp: AgentTransportResponse,
    state: StreamCursorState,
    options: StreamRunOptions
  ): Promise<number> {
    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    // 支持服务端统一信封格式（HTTP 200 但返回 JSON 业务错，如并发 409）
    if (!resp.ok || contentType.includes("application/json")) {
      const rawText = await resp.text().catch(() => "");
      const parsed = parseEnvelopeError(rawText, resp.status, resp.headers.get("x-error-code"));
      throw new AgentClientError(parsed.code, parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    // 优先消费原生 ReadableStream body，确保 abort() 立即取消底层读流不挂起
    const usesReadableBody = resp.body !== null && resp.body !== undefined;
    const sseSource = usesReadableBody
      ? resp.body!
      : typeof resp.stream === "function"
        ? resp.stream()
        : null;
    if (!sseSource) {
      throw new AgentClientError("STREAM_EMPTY_BODY", "流响应体为空", { retryable: true });
    }

    let respCancelled = false;
    const cancelRespSafely = (): Promise<void> => {
      if (respCancelled) {
        return Promise.resolve();
      }
      respCancelled = true;
      try {
        return Promise.resolve()
          .then(() => resp.cancel?.())
          .then(
            () => undefined,
            () => undefined
          );
      } catch {
        return Promise.resolve();
      }
    };

    const onAbortResp = () => {
      void cancelRespSafely();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        void cancelRespSafely();
        return state.cursor;
      }
      if (!usesReadableBody) {
        options.signal.addEventListener("abort", onAbortResp, { once: true });
      }
    }

    let sawTerminal = false;
    const iter = readSseStream(
      sseSource,
      options.signal,
      this.policy.maxBufferBytes !== undefined ? { maxBufferBytes: this.policy.maxBufferBytes } : undefined
    )[Symbol.asyncIterator]();
    try {
      while (true) {
        let nextRes: IteratorResult<SseEventFrame, void>;
        try {
          nextRes = await iter.next();
        } catch (err) {
          // 读流期间由调用方主动 abort 时静默收尾并返回已消费游标 state.cursor（对齐 m04a/beta4 契约，不触发重连或抛错）
          if (options.signal?.aborted) {
            return state.cursor;
          }
          if (err instanceof AgentClientError || isAbortError(err)) {
            throw err;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          throw new SseStreamInterruptedError(state.cursor, `读取 SSE 流时发生底层网络中断: ${errMsg}`, {
            runId: state.runId || undefined,
            conversationUid: state.conversationUid,
            cause: err
          });
        }
        if (nextRes.done) {
          break;
        }
        const frame = nextRes.value;
        // 幂等去重提前到 run_started 改写之前，确保重复旧帧不污染游标与会话标识
        if (frame.seq <= state.cursor && state.cursor > 0) {
          continue;
        }
        let nextRunId = state.runId;
        let nextConvUid = state.conversationUid;
        if (frame.event === "run_started") {
          if (frame.payload.runId) {
            nextRunId = frame.payload.runId;
          }
          if (frame.payload.conversationUid) {
            nextConvUid = frame.payload.conversationUid;
          }
        }
        if (options.onFrame) {
          try {
            options.onFrame(frame);
          } catch (err) {
            throw new UserCallbackError(err);
          }
        }
        // 仅在 onFrame 成功返回后推进游标与状态，并更新断点存储
        state.runId = nextRunId;
        state.conversationUid = nextConvUid;
        state.cursor = frame.seq;
        if (TERMINAL_EVENT_SET.has(frame.event)) {
          sawTerminal = true;
          if (state.runId) {
            try {
              await this.seqStore.clearRunCheckpoint(state.runId);
            } catch {
              // 终态已达，隔离本地存储异常以防误触发断点重连或吞掉终态结果
            }
          }
          return state.cursor;
        }
        if (state.runId) {
          try {
            await this.seqStore.saveRunCheckpoint({
              conversationUid: state.conversationUid,
              runId: state.runId,
              lastSeq: state.cursor,
              updatedAt: Date.now()
            });
          } catch {
            // 本地检查点写入失败不阻断当前活跃流，避免误判定为网络断流重连
          }
        }
      }
    } finally {
      if (!usesReadableBody) {
        options.signal?.removeEventListener("abort", onAbortResp);
      }
      if (options.signal?.aborted) {
        if (!usesReadableBody) {
          void cancelRespSafely();
        }
        void iter.return?.().catch(() => undefined);
      } else {
        await iter.return?.().catch(() => undefined);
        if (!usesReadableBody) {
          await cancelRespSafely();
        }
      }
      if (!sawTerminal) {
        try {
          await this.seqStore.flush?.();
        } catch {
          // 隔离非终态刷盘异常
        }
      }
    }

    if (options.signal?.aborted || sawTerminal) {
      return state.cursor;
    }
    throw new SseStreamInterruptedError(state.cursor, "未收到终态帧连接即断开", {
      runId: state.runId || undefined,
      conversationUid: state.conversationUid
    });
  }

  async streamDirect(
    pathname: string,
    init: RequestInit = {},
    options: StreamRunOptions = {}
  ): Promise<number> {
    const state: StreamCursorState = {
      runId: "",
      conversationUid: options.conversationUid,
      cursor: options.afterSeq ?? 0
    };
    const effectiveCredentials = init.credentials ?? this.transport.credentials;
    const resp = await this.transport.fetchTransportWithAuthRetry(
      pathname,
      { ...init, signal: options.signal },
      { Accept: "text/event-stream" }
    );
    try {
      return await this.consumeSseResponse(resp, state, options);
    } catch (err) {
      if (err instanceof UserCallbackError) {
        throw err.originalError;
      }
      if (
        this.policy.maxRetries > 0 &&
        (this.policy.maxTotalReconnects ?? DEFAULT_MAX_TOTAL_RECONNECTS) > 0 &&
        options.autoResumeOnDisconnect &&
        err instanceof SseStreamInterruptedError &&
        state.runId &&
        !options.signal?.aborted
      ) {
        options.onReconnect?.({
          attempt: 1,
          afterSeq: state.cursor,
          reason: err.message
        });
        await sleepWithSignal(computeBackoffMs(this.policy, 1), options.signal);
        if (options.signal?.aborted) {
          return state.cursor;
        }
        return this.streamRunInternal(
          state.runId,
          { ...options, conversationUid: state.conversationUid, afterSeq: state.cursor },
          1,
          effectiveCredentials,
          1
        );
      }
      throw err;
    }
  }

  async streamRun(runId: string, options: StreamRunOptions = {}): Promise<number> {
    return this.streamRunInternal(runId, options, 0, this.transport.credentials, 0);
  }

  private async streamRunInternal(
    runId: string,
    options: StreamRunOptions,
    initialAttempt: number,
    credentials?: RequestCredentials,
    initialTotalReconnects = initialAttempt
  ): Promise<number> {
    let existing: Awaited<ReturnType<SeqCheckpointStore["getRunCheckpoint"]>>;
    try {
      existing = await this.seqStore.getRunCheckpoint(runId);
    } catch (err) {
      throw new AgentClientError(
        "SEQ_STORE_ERROR",
        `读取运行断点失败: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: false, cause: err }
      );
    }
    const state: StreamCursorState = {
      runId,
      conversationUid: options.conversationUid ?? existing?.conversationUid,
      cursor: options.afterSeq ?? existing?.lastSeq ?? 0
    };
    const maxTotalReconnects = this.policy.maxTotalReconnects ?? DEFAULT_MAX_TOTAL_RECONNECTS;
    let attempt = initialAttempt;
    let totalReconnects = initialTotalReconnects;

    while (true) {
      if (options.signal?.aborted) {
        return state.cursor;
      }

      const cursorBefore = state.cursor;
      try {
        const resp = await this.transport.fetchTransportWithAuthRetry(
          this.endpoints.streamRun(runId, state.cursor),
          {
            method: "GET",
            signal: options.signal,
            ...(credentials !== undefined ? { credentials } : {})
          },
          {
            Accept: "text/event-stream",
            ...(state.cursor > 0 ? { "Last-Event-ID": String(state.cursor) } : {})
          }
        );
        return await this.consumeSseResponse(resp, state, options);
      } catch (err) {
        if (err instanceof UserCallbackError) {
          throw err.originalError;
        }
        if (options.signal?.aborted) {
          return state.cursor;
        }
        if (err instanceof AgentClientError && !err.retryable) {
          throw err;
        }
        if (state.cursor > cursorBefore) {
          attempt = 0;
        }
        attempt += 1;
        totalReconnects += 1;
        if (attempt > this.policy.maxRetries || totalReconnects > maxTotalReconnects) {
          const limitDesc =
            totalReconnects > maxTotalReconnects
              ? `全局累计上限(${maxTotalReconnects})`
              : `上限(${this.policy.maxRetries})`;
          const reason = err instanceof Error ? err.message : String(err);
          throw new AgentClientError(
            "STREAM_RECONNECT_EXHAUSTED",
            `断点续流重连超过${limitDesc}: ${reason}`,
            {
              retryable: false,
              status: err instanceof AgentClientError ? err.status : undefined,
              cause: err
            }
          );
        }
        const reason = err instanceof Error ? err.message : String(err);
        options.onReconnect?.({ attempt, afterSeq: state.cursor, reason });
        await sleepWithSignal(computeBackoffMs(this.policy, attempt), options.signal);
      }
    }
  }
}
