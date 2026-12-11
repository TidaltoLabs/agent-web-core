import type { AsyncTaskRecord, RunStartedPayload, SseEventFrame } from "@tidaltolabs/agent-protocol";
import { AgentClientError, SseStreamInterruptedError } from "./errors.js";
import { MemorySeqCheckpointStore, type SeqCheckpointStore } from "./seq-store.js";
import { readSseStream } from "./sse-reader.js";

type JsonRecord = Record<string, unknown>;

export interface HitlResolution {
  requestId: string;
  selectedOptionId: string;
  approved?: boolean;
  payload?: JsonRecord;
}

export interface StartTurnRequest {
  message: string;
  mode?: string;
  conversationUid?: string;
  hitlResolution?: HitlResolution;
  metadata?: JsonRecord;
}

export interface StartTurnResponse {
  conversationUid: string;
  runId: string;
}

export interface ActiveRunResponse {
  activeRunId: string | null;
  lastSeq?: number;
}

export interface StreamReconnectEvent {
  attempt: number;
  afterSeq: number;
  reason: string;
}

export interface StreamRunOptions {
  conversationUid?: string;
  afterSeq?: number;
  signal?: AbortSignal;
  autoResumeOnDisconnect?: boolean;
  onFrame?: (frame: SseEventFrame) => void;
  onReconnect?: (info: StreamReconnectEvent) => void;
}

export interface AgentClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  onUnauthorized?: () => Promise<void> | void;
  seqStore?: SeqCheckpointStore;
  maxRetries?: number;
  initialBackoffMs?: number;
}

const TERMINAL_EVENT_SET = new Set(["done", "error"]);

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

function parseEnvelopeError(bodyText: string, httpStatus: number): { code: string; message: string; retryable: boolean } {
  const fallbackStatus = httpStatus || 500;
  let code = `HTTP_${fallbackStatus}`;
  let message = `HTTP ${fallbackStatus}`;
  let statusCode = fallbackStatus;
  if (bodyText) {
    try {
      const json = JSON.parse(bodyText) as { code?: number | string; message?: string; detail?: string };
      if (json.code !== undefined) {
        code = String(json.code);
        if (typeof json.code === "number" && Number.isFinite(json.code)) {
          statusCode = json.code;
        }
      }
      if (json.message || json.detail) {
        message = String(json.message || json.detail);
      } else {
        message = `${message}: ${bodyText}`;
      }
    } catch {
      message = `${message}: ${bodyText}`;
    }
  }
  return {
    code,
    message,
    retryable: statusCode >= 500 || statusCode === 429
  };
}

/**
 * 框架无关的无头 Agent 服务端通信客户端，内置 401 刷新重放、一步流式/断流续流与指数退避重连。
 */
export class AgentClient {
  private readonly baseUrl: string;
  private readonly customFetch?: typeof fetch;
  private readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  private readonly onUnauthorized?: () => Promise<void> | void;
  public readonly seqStore: SeqCheckpointStore;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;

  constructor(options: AgentClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.customFetch = options.fetchImpl;
    if (typeof this.resolveFetch() !== "function") {
      throw new AgentClientError("FETCH_UNAVAILABLE", "当前环境缺少 fetch 实现，请注入 fetchImpl。");
    }
    this.getHeaders = options.getHeaders;
    this.onUnauthorized = options.onUnauthorized;
    this.seqStore = options.seqStore ?? new MemorySeqCheckpointStore();
    this.maxRetries = options.maxRetries ?? 3;
    this.initialBackoffMs = options.initialBackoffMs ?? 100;
  }

  private resolveFetch(): typeof fetch {
    return this.customFetch ?? globalThis.fetch;
  }

  private buildUrl(pathname: string): string {
    if (!this.baseUrl) {
      return pathname;
    }
    if (/^https?:\/\//i.test(pathname)) {
      return pathname;
    }
    return `${this.baseUrl}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  }

  private async resolveHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const dynamicHeaders = this.getHeaders ? await this.getHeaders() : {};
    return {
      ...dynamicHeaders,
      ...extra
    };
  }

  private async fetchWithAuthRetry(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const url = this.buildUrl(pathname);
    const makeHeaders = async () =>
      this.resolveHeaders({
        ...defaultHeaders,
        ...(init.headers as Record<string, string> | undefined)
      });

    let resp = await this.resolveFetch()(url, {
      ...init,
      headers: await makeHeaders()
    });
    if (resp.status === 401 && this.onUnauthorized) {
      await this.onUnauthorized();
      resp = await this.resolveFetch()(url, {
        ...init,
        headers: await makeHeaders()
      });
    }
    return resp;
  }

  private async requestJson<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const resp = await this.fetchWithAuthRetry(pathname, init, { "Content-Type": "application/json" });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const parsed = parseEnvelopeError(text, resp.status);
      throw new AgentClientError("HTTP_ERROR", parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    return (await resp.json()) as T;
  }

  /**
   * 发起一轮新的服务端 Agent 执行，返回会话与运行标识并初始化本地 seq 检查点。
   */
  async startTurn(req: StartTurnRequest): Promise<StartTurnResponse> {
    const res = await this.requestJson<StartTurnResponse>("/runs", {
      method: "POST",
      body: JSON.stringify(req)
    });
    this.seqStore.saveRunCheckpoint({
      conversationUid: res.conversationUid,
      runId: res.runId,
      lastSeq: 0,
      updatedAt: Date.now()
    });
    return res;
  }

  /**
   * 便捷提交 HITL 人工确认/消歧回执并启动下一轮执行。
   */
  async submitHitl(
    conversationUid: string,
    resolution: HitlResolution,
    extra?: Omit<Partial<StartTurnRequest>, "conversationUid" | "hitlResolution">
  ): Promise<StartTurnResponse> {
    return this.startTurn({
      ...extra,
      conversationUid,
      message: extra?.message ?? resolution.selectedOptionId,
      hitlResolution: resolution
    });
  }

  /**
   * 查询指定会话是否存在仍在进行中的 run（用于页面刷新后自动续流探测）。
   */
  async getActiveRun(conversationUid: string): Promise<ActiveRunResponse> {
    return this.requestJson<ActiveRunResponse>(`/conversations/${encodeURIComponent(conversationUid)}/active-run`);
  }

  private async consumeSseResponse(
    resp: Response,
    state: { runId: string; conversationUid?: string; cursor: number },
    options: StreamRunOptions
  ): Promise<number> {
    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    // 支持服务端统一信封格式（HTTP 200 但返回 JSON 业务错，如并发 409）
    if (!resp.ok || contentType.includes("application/json")) {
      const rawText = await resp.text().catch(() => "");
      const parsed = parseEnvelopeError(rawText, resp.status);
      throw new AgentClientError(parsed.code, parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    if (!resp.body) {
      throw new AgentClientError("STREAM_EMPTY_BODY", "流响应体为空", { retryable: true });
    }

    let sawTerminal = false;
    for await (const frame of readSseStream(resp.body, options.signal)) {
      if (frame.event === "run_started") {
        const rs = frame.payload as RunStartedPayload;
        if (rs.runId) {
          state.runId = rs.runId;
        }
        if (rs.conversationUid) {
          state.conversationUid = rs.conversationUid;
        }
      }
      if (frame.seq <= state.cursor && state.cursor > 0) {
        continue;
      }
      state.cursor = frame.seq;
      if (state.runId) {
        this.seqStore.saveRunCheckpoint({
          conversationUid: state.conversationUid,
          runId: state.runId,
          lastSeq: state.cursor,
          updatedAt: Date.now()
        });
      }
      options.onFrame?.(frame);
      if (TERMINAL_EVENT_SET.has(frame.event)) {
        sawTerminal = true;
        if (state.runId) {
          this.seqStore.clearRunCheckpoint(state.runId);
        }
        return state.cursor;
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

  /**
   * 一步直连流式接口（如 `POST /chat/stream` 返回 SSE 响应体）：
   * 1. 内置 401 回调续期重放与 HTTP 200 JSON 业务信封拦截；
   * 2. 自动从首帧 `run_started` 捕获 `runId`/`conversationUid` 并持久化 seq 检查点；
   * 3. 若配置 `autoResumeOnDisconnect=true` 且已绑定 `runId`，断流时自动无缝切换 `streamRun` 续流。
   */
  async streamDirect(
    pathname: string,
    init: RequestInit = {},
    options: StreamRunOptions = {}
  ): Promise<number> {
    const state = {
      runId: "",
      conversationUid: options.conversationUid,
      cursor: options.afterSeq ?? 0
    };
    const resp = await this.fetchWithAuthRetry(
      pathname,
      {
        ...init,
        signal: options.signal
      },
      { Accept: "text/event-stream" }
    );
    try {
      return await this.consumeSseResponse(resp, state, options);
    } catch (err) {
      if (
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
        return this.streamRun(state.runId, {
          ...options,
          conversationUid: state.conversationUid,
          afterSeq: state.cursor
        });
      }
      throw err;
    }
  }

  /**
   * 订阅并自动断点续流消费 run 事件流：
   * 1. 按游标过滤已消费 seq，绝不重复吐出帧；
   * 2. 未收到 done/error 终态前若连接提前断开或遇到 5xx/网络抖动，自动携带最新 ?afterSeq 重连续流；
   * 3. 收到终态帧后自动清理活跃检查点。
   */
  async streamRun(runId: string, options: StreamRunOptions = {}): Promise<number> {
    const existing = this.seqStore.getRunCheckpoint(runId);
    const state = {
      runId,
      conversationUid: options.conversationUid ?? existing?.conversationUid,
      cursor: options.afterSeq ?? existing?.lastSeq ?? 0
    };
    let attempt = 0;

    while (true) {
      if (options.signal?.aborted) {
        return state.cursor;
      }

      try {
        const resp = await this.fetchWithAuthRetry(
          `/runs/${encodeURIComponent(runId)}/stream?afterSeq=${state.cursor}`,
          {
            method: "GET",
            signal: options.signal
          },
          { Accept: "text/event-stream" }
        );
        return await this.consumeSseResponse(resp, state, options);
      } catch (err) {
        if (options.signal?.aborted) {
          return state.cursor;
        }
        if (err instanceof AgentClientError && !err.retryable) {
          throw err;
        }
        attempt += 1;
        if (attempt > this.maxRetries) {
          throw err instanceof AgentClientError
            ? err
            : new AgentClientError(
                "STREAM_RECONNECT_EXHAUSTED",
                `断点续流重连超过上限(${this.maxRetries}): ${String(err)}`,
                {
                  retryable: false,
                  cause: err
                }
              );
        }
        const reason = err instanceof Error ? err.message : String(err);
        options.onReconnect?.({ attempt, afterSeq: state.cursor, reason });
        const delayMs = this.initialBackoffMs * 2 ** (attempt - 1);
        await sleepWithSignal(delayMs, options.signal);
      }
    }
  }

  /**
   * 尝试在页面刷新或恢复会话时自动续接未完成的运行流；若无活跃运行返回 null。
   */
  async resumeConversation(
    conversationUid: string,
    options: Omit<StreamRunOptions, "conversationUid"> = {}
  ): Promise<string | null> {
    const active = await this.getActiveRun(conversationUid);
    const localCkpt = this.seqStore.getConversationRun(conversationUid);
    const targetRunId = active.activeRunId;
    if (!targetRunId) {
      if (localCkpt) {
        this.seqStore.clearConversationRun(conversationUid);
      }
      return null;
    }
    const afterSeq =
      options.afterSeq ?? (localCkpt && localCkpt.runId === targetRunId ? localCkpt.lastSeq : 0);
    await this.streamRun(targetRunId, {
      ...options,
      conversationUid,
      afterSeq
    });
    return targetRunId;
  }

  /**
   * 取消正在执行的运行流。
   */
  async cancelRun(runId: string): Promise<{ cancelled: boolean }> {
    return this.requestJson<{ cancelled: boolean }>(`/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST"
    });
  }

  /**
   * 查询异步任务台账列表。
   */
  async listTasks(params?: { conversationUid?: string }): Promise<AsyncTaskRecord[]> {
    const query = params?.conversationUid
      ? `?conversationUid=${encodeURIComponent(params.conversationUid)}`
      : "";
    return this.requestJson<AsyncTaskRecord[]>(`/tasks${query}`);
  }

  /**
   * 取消指定异步后台任务。
   */
  async cancelTask(taskUid: string): Promise<{ cancelled: boolean }> {
    return this.requestJson<{ cancelled: boolean }>(`/tasks/${encodeURIComponent(taskUid)}/cancel`, {
      method: "POST"
    });
  }

  /**
   * 拼接带鉴权下载入口的产物代理 URL。
   */
  getArtifactUrl(artifactUid: string): string {
    return this.buildUrl(`/artifacts/${encodeURIComponent(artifactUid)}`);
  }
}
