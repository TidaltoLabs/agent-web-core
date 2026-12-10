import type { AsyncTaskRecord, SseEventFrame } from "@tidaltolabs/agent-protocol";
import { AgentClientError } from "./errors.js";
import { MemorySeqCheckpointStore, type SeqCheckpointStore } from "./seq-store.js";
import { readSseStream } from "./sse-reader.js";

// 重新确认 AgentProtocol 仅在存在相关类型时导出，不构造额外运行时耦合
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
  onFrame?: (frame: SseEventFrame) => void;
  onReconnect?: (info: StreamReconnectEvent) => void;
}

export interface AgentClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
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

// 本地兼容接口已在 StartTurnRequest 附近定义

/**
 * 框架无关的无头 Agent 服务端通信客户端，内置 SSE 断点续流与指数退避重连。
 */
export class AgentClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  public readonly seqStore: SeqCheckpointStore;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;

  constructor(options: AgentClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new AgentClientError("FETCH_UNAVAILABLE", "当前环境缺少 fetch 实现，请注入 fetchImpl。");
    }
    this.getHeaders = options.getHeaders;
    this.seqStore = options.seqStore ?? new MemorySeqCheckpointStore();
    this.maxRetries = options.maxRetries ?? 3;
    this.initialBackoffMs = options.initialBackoffMs ?? 100;
  }

  private buildUrl(pathname: string): string {
    if (!this.baseUrl) {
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

  private async requestJson<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const headers = await this.resolveHeaders({
      "Content-Type": "application/json",
      ...(init.headers as Record<string, string> | undefined)
    });
    const resp = await this.fetchImpl(this.buildUrl(pathname), {
      ...init,
      headers
    });
    if (!resp.ok) {
      const retryable = resp.status >= 500 || resp.status === 429;
      let detail = `HTTP ${resp.status}`;
      try {
        const text = await resp.text();
        if (text) detail = `${detail}: ${text}`;
      } catch {
        // 忽略读取错误体失败
      }
      throw new AgentClientError("HTTP_ERROR", detail, { status: resp.status, retryable });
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
   * 查询指定会话是否存在仍在进行中的 run（用于页面刷新后自动续流探测）。
   */
  async getActiveRun(conversationUid: string): Promise<ActiveRunResponse> {
    return this.requestJson<ActiveRunResponse>(`/conversations/${encodeURIComponent(conversationUid)}/active-run`);
  }

  /**
   * 订阅并自动断点续流消费 run 事件流：
   * 1. 按游标过滤已消费 seq，绝不重复吐出帧；
   * 2. 未收到 done/error 终态前若连接提前断开或遇到 5xx/网络抖动，自动携带最新 ?afterSeq 重连续流；
   * 3. 收到终态帧后自动清理活跃检查点。
   */
  async streamRun(runId: string, options: StreamRunOptions = {}): Promise<number> {
    const existing = this.seqStore.getRunCheckpoint(runId);
    let cursor = options.afterSeq ?? existing?.lastSeq ?? 0;
    const convUid = options.conversationUid ?? existing?.conversationUid;
    let attempt = 0;

    while (true) {
      if (options.signal?.aborted) {
        return cursor;
      }

      let sawTerminal = false;
      try {
        const headers = await this.resolveHeaders({ Accept: "text/event-stream" });
        const url = this.buildUrl(`/runs/${encodeURIComponent(runId)}/stream?afterSeq=${cursor}`);
        const resp = await this.fetchImpl(url, {
          method: "GET",
          headers,
          signal: options.signal
        });

        if (!resp.ok) {
          const retryable = resp.status >= 500 || resp.status === 429;
          throw new AgentClientError("STREAM_HTTP_ERROR", `流连接失败: HTTP ${resp.status}`, {
            status: resp.status,
            retryable
          });
        }
        if (!resp.body) {
          throw new AgentClientError("STREAM_EMPTY_BODY", "流响应体为空", { retryable: true });
        }

        for await (const frame of readSseStream(resp.body, options.signal)) {
          if (frame.seq <= cursor) {
            continue;
          }
          cursor = frame.seq;
          this.seqStore.saveRunCheckpoint({
            conversationUid: convUid,
            runId,
            lastSeq: cursor,
            updatedAt: Date.now()
          });
          options.onFrame?.(frame);
          if (TERMINAL_EVENT_SET.has(frame.event)) {
            sawTerminal = true;
            this.seqStore.clearRunCheckpoint(runId);
            return cursor;
          }
        }

        if (options.signal?.aborted) {
          return cursor;
        }
        if (sawTerminal) {
          return cursor;
        }
        throw new AgentClientError("STREAM_PREMATURE_EOF", "未收到终态帧连接即断开", { retryable: true });
      } catch (err) {
        if (options.signal?.aborted) {
          return cursor;
        }
        if (err instanceof AgentClientError && !err.retryable) {
          throw err;
        }
        attempt += 1;
        if (attempt > this.maxRetries) {
          throw err instanceof AgentClientError
            ? err
            : new AgentClientError("STREAM_RECONNECT_EXHAUSTED", `断点续流重连超过上限(${this.maxRetries}): ${String(err)}`, {
                retryable: false,
                cause: err
              });
        }
        const reason = err instanceof Error ? err.message : String(err);
        options.onReconnect?.({ attempt, afterSeq: cursor, reason });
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
