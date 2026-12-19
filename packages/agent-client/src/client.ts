import type {
  AsyncTaskRecord,
  CanonicalMessage,
  HitlAction,
  HitlResolution,
  RunStartedPayload,
  SseEventFrame,
  ToolAuditRecord,
  TurnAuditRecord
} from "@tidaltolabs/agent-protocol";
import { AgentClientError, SseStreamInterruptedError } from "./errors.js";
import { MemorySeqCheckpointStore, type SeqCheckpointStore } from "./seq-store.js";
import { readSseStream } from "./sse-reader.js";

type JsonRecord = Record<string, unknown>;

/**
 * 按小写键名进行 O(n) 大小写不敏感合并，并保留最后一次写入的原始键名大小写。
 * 注意：对于二维数组中的同名多值键采用后写覆盖语义（非 Fetch 的逗号拼接）。
 */
function mergeHeadersCaseInsensitive(...sources: Array<HeadersInit | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerToKey = new Map<string, string>();
  const put = (key: string, value: string): void => {
    const lower = key.toLowerCase();
    const prevKey = lowerToKey.get(lower);
    if (prevKey !== undefined && prevKey !== key) {
      delete out[prevKey];
    }
    lowerToKey.set(lower, key);
    out[key] = value;
  };
  for (const src of sources) {
    if (!src) {
      continue;
    }
    if (src instanceof Headers) {
      src.forEach((value, key) => put(key, value));
    } else if (Array.isArray(src)) {
      for (const [key, value] of src) {
        put(key, value);
      }
    } else {
      for (const [key, value] of Object.entries(src)) {
        put(key, value);
      }
    }
  }
  return out;
}

export type { HitlAction, HitlResolution };

export interface StartTurnBaseRequest {
  message: string;
  mode?: string;
  conversationUid?: string;
  hitlResolution?: HitlResolution;
  metadata?: JsonRecord;
}

export interface StartTurnRequest extends StartTurnBaseRequest {
  /** 允许宿主按业务协议透传额外请求字段 */
  [key: string]: unknown;
}

export interface StartTurnResponse {
  conversationUid: string;
  runId: string;
}

export interface ActiveRunResponse {
  activeRunId: string | null;
  lastSeq?: number;
}

export interface ConversationSummary {
  conversationUid: string;
  userId: string | number;
  principal?: string | null;
  mode: string;
  title: string;
  groupName?: string | null;
  rollingSummary?: string | null;
  messageCount: number;
  metadata?: JsonRecord;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface CreateConversationRequest {
  conversationUid?: string;
  mode?: string;
  title?: string;
  groupName?: string;
  metadata?: JsonRecord;
}

export interface UpdateConversationRequest {
  title?: string;
  groupName?: string;
  rollingSummary?: string;
  metadata?: JsonRecord;
}

export interface ConversationDetailResponse {
  conversation: ConversationSummary;
  messages: CanonicalMessage[];
  activeRunId?: string | null;
}

export interface ModeCapabilityItem {
  name: string;
  description?: string;
  maxSteps?: number;
  [k: string]: unknown;
}

export interface PluginCapabilityItem {
  name: string;
  version?: string;
  [k: string]: unknown;
}

export interface CapabilitiesResponse {
  modes: ModeCapabilityItem[];
  capabilities?: PluginCapabilityItem[];
  features?: Record<string, boolean | unknown>;
}

export interface AuditListParams {
  conversationUid?: string;
  runId?: string;
  mode?: string;
  status?: string;
  limit?: number;
  offset?: number;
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

export interface AgentClientEndpoints {
  startTurn: string;
  streamTurnDirect: string;
  streamRun: (runId: string, afterSeq: number) => string;
  cancelRun: (runId: string) => string;
  conversations: string;
  conversationDetail: (conversationUid: string) => string;
  activeRun: (conversationUid: string) => string;
  capabilities: string;
  turnAudits: string;
  toolAudits: string;
  tasks: string;
  cancelTask: (taskUid: string) => string;
  artifact: (artifactUid: string) => string;
}

export interface AgentClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  onUnauthorized?: () => Promise<void> | void;
  /** 全局 fetch credentials 策略（如 "include" / "same-origin"），并在断线续流请求中自动透传 */
  credentials?: RequestCredentials;
  /** 企业宿主响应信封解包钩子（如解包 `{ code: 0, data: T }`） */
  unwrapResponse?: <T>(raw: unknown, resp: Response) => T;
  /** 自定义 REST/SSE 路径端点覆写表 */
  endpoints?: Partial<AgentClientEndpoints>;
  seqStore?: SeqCheckpointStore;
  maxRetries?: number;
  initialBackoffMs?: number;
}

const DEFAULT_ENDPOINTS: AgentClientEndpoints = {
  startTurn: "/runs",
  streamTurnDirect: "/runs/stream",
  streamRun: (runId, afterSeq) => `/runs/${encodeURIComponent(runId)}/stream?afterSeq=${afterSeq}`,
  cancelRun: (runId) => `/runs/${encodeURIComponent(runId)}/cancel`,
  conversations: "/conversations",
  conversationDetail: (conversationUid) => `/conversations/${encodeURIComponent(conversationUid)}`,
  activeRun: (conversationUid) => `/conversations/${encodeURIComponent(conversationUid)}/active-run`,
  capabilities: "/capabilities",
  turnAudits: "/audits/turns",
  toolAudits: "/audits/tools",
  tasks: "/tasks",
  cancelTask: (taskUid) => `/tasks/${encodeURIComponent(taskUid)}/cancel`,
  artifact: (artifactUid) => `/artifacts/${encodeURIComponent(artifactUid)}`
};

const TERMINAL_EVENT_SET = new Set(["done", "error"]);

function buildQueryString(params?: Record<string, string | number | undefined | null>): string {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      search.set(k, String(v));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

function appendQuery(pathname: string, params?: Record<string, string | number | undefined | null>): string {
  const qs = buildQueryString(params);
  if (!qs) return pathname;
  return pathname.includes("?") ? `${pathname}&${qs.slice(1)}` : `${pathname}${qs}`;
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

function parseEnvelopeError(
  bodyText: string,
  httpStatus: number,
  errorCodeHeader?: string | null
): { code: string; message: string; retryable: boolean } {
  const fallbackStatus = httpStatus || 500;
  let code = errorCodeHeader?.trim() || `HTTP_${fallbackStatus}`;
  let message = `HTTP ${fallbackStatus}`;
  if (bodyText) {
    try {
      const json = JSON.parse(bodyText) as {
        code?: number | string;
        message?: string;
        detail?:
          | string
          | { code?: number | string; message?: string }
          | Array<{ loc?: unknown[]; msg?: string }>;
      };
      const detailObj =
        json.detail && typeof json.detail === "object" && !Array.isArray(json.detail) ? json.detail : null;
      const rawCode = json.code ?? detailObj?.code;
      if (rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== "") {
        code = String(rawCode);
      }
      let rawMsg: string | undefined =
        json.message || detailObj?.message || (typeof json.detail === "string" ? json.detail : undefined);
      if (!rawMsg && Array.isArray(json.detail)) {
        const parts = json.detail
          .map((item) => {
            if (!item || typeof item !== "object") return "";
            const loc = Array.isArray(item.loc) ? item.loc.map(String).join(".") : "";
            const msg = typeof item.msg === "string" ? item.msg : "";
            return loc && msg ? `${loc}: ${msg}` : msg || loc;
          })
          .filter(Boolean);
        if (parts.length > 0) {
          rawMsg = parts.join("; ");
        }
      }
      if (rawMsg) {
        message = String(rawMsg);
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
    retryable: fallbackStatus === 429 || (fallbackStatus >= 500 && fallbackStatus < 600)
  };
}

/**
 * 框架无关的无头 Agent 服务端通信客户端：
 * 内置 401 刷新重放、一步/两步直连流式与断流续流、会话 CRUD、能力探活及标准化审计查询。
 */
export class AgentClient {
  private readonly baseUrl: string;
  private readonly customFetch?: typeof fetch;
  private readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  private readonly onUnauthorized?: () => Promise<void> | void;
  private readonly credentials?: RequestCredentials;
  private readonly unwrapResponse?: <T>(raw: unknown, resp: Response) => T;
  private readonly endpoints: AgentClientEndpoints;
  public readonly seqStore: SeqCheckpointStore;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private refreshPromise: Promise<void> | null = null;

  constructor(options: AgentClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.customFetch = options.fetchImpl;
    if (typeof this.resolveFetch() !== "function") {
      throw new AgentClientError("FETCH_UNAVAILABLE", "当前环境缺少 fetch 实现，请注入 fetchImpl。");
    }
    this.getHeaders = options.getHeaders;
    this.onUnauthorized = options.onUnauthorized;
    this.credentials = options.credentials;
    this.unwrapResponse = options.unwrapResponse;
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...(options.endpoints ?? {}) };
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
    return mergeHeadersCaseInsensitive(dynamicHeaders, extra);
  }

  /**
   * 并发 401 刷新 single-flight 去重，避免同一时刻多个请求触发多次刷新令牌。
   */
  private async runUnauthorizedRefresh(): Promise<void> {
    if (!this.onUnauthorized) {
      return;
    }
    if (!this.refreshPromise) {
      const pending = Promise.resolve(this.onUnauthorized()).finally(() => {
        if (this.refreshPromise === pending) {
          this.refreshPromise = null;
        }
      });
      this.refreshPromise = pending;
    }
    await this.refreshPromise;
  }

  private async fetchWithAuthRetry(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const url = this.buildUrl(pathname);
    const mergedCredentials = init.credentials ?? this.credentials;
    const makeHeaders = async (): Promise<Record<string, string>> => {
      const extra: Record<string, string> = { ...defaultHeaders };
      if (init.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((val, key) => {
            extra[key] = val;
          });
        } else if (Array.isArray(init.headers)) {
          for (const [key, val] of init.headers) {
            extra[key] = val;
          }
        } else {
          Object.assign(extra, init.headers);
        }
      }
      return this.resolveHeaders(extra);
    };

    const reqBase: RequestInit = {
      ...init,
      ...(mergedCredentials !== undefined ? { credentials: mergedCredentials } : {})
    };

    let resp = await this.resolveFetch()(url, {
      ...reqBase,
      headers: await makeHeaders()
    });
    if (resp.status === 401 && this.onUnauthorized) {
      // 主动释放 401 响应体，避免连接池句柄泄漏
      await resp.body?.cancel().catch(() => undefined);
      if (init.signal?.aborted) {
        const abortErr = new Error("请求在令牌刷新前已中止");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      await this.runUnauthorizedRefresh();
      if (init.signal?.aborted) {
        const abortErr = new Error("请求在令牌刷新期间已中止");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      resp = await this.resolveFetch()(url, {
        ...reqBase,
        headers: await makeHeaders()
      });
    }
    return resp;
  }

  private async requestJson<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const defaultHeaders: Record<string, string> =
      init.body !== undefined ? { "Content-Type": "application/json" } : {};
    const resp = await this.fetchWithAuthRetry(pathname, init, defaultHeaders);
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const parsed = parseEnvelopeError(text, resp.status, resp.headers.get("x-error-code"));
      throw new AgentClientError(parsed.code || "HTTP_ERROR", parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    const raw = (await resp.json()) as unknown;
    return this.unwrapResponse ? this.unwrapResponse<T>(raw, resp) : (raw as T);
  }

  /**
   * 发起一轮新的服务端 Agent 执行，返回会话与运行标识并初始化本地 seq 检查点。
   */
  async startTurn(req: StartTurnRequest): Promise<StartTurnResponse> {
    const res = await this.requestJson<StartTurnResponse>(this.endpoints.startTurn, {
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
   * 一步直连发起轮次并消费标准 SSE 响应（默认对接 `POST /runs/stream`），支持 401 重放与断线自动续流。
   */
  async streamTurnDirect(
    req: StartTurnRequest,
    options: StreamRunOptions & {
      pathname?: string;
      headers?: HeadersInit;
      credentials?: RequestCredentials;
    } = {}
  ): Promise<number> {
    const {
      pathname = this.endpoints.streamTurnDirect,
      headers: extraHeaders,
      credentials,
      ...streamOpts
    } = options;
    // 复用 O(n) 大小写不敏感纯对象合并，避免经由 new Headers() 强制将默认键名转为小写
    const mergedHeaders = mergeHeadersCaseInsensitive(
      { "Content-Type": "application/json" },
      extraHeaders
    );
    return this.streamDirect(
      pathname,
      {
        method: "POST",
        headers: mergedHeaders,
        ...(credentials !== undefined ? { credentials } : {}),
        body: JSON.stringify(req)
      },
      {
        ...streamOpts,
        conversationUid: streamOpts.conversationUid ?? req.conversationUid
      }
    );
  }

  /**
   * 便捷提交 HITL 人工确认/消歧/表单回执并启动下一轮执行。
   */
  async submitHitl(
    conversationUid: string,
    resolution: HitlResolution,
    extra?: Omit<Partial<StartTurnBaseRequest>, "conversationUid" | "hitlResolution"> & Record<string, unknown>
  ): Promise<StartTurnResponse> {
    const selectedText =
      resolution.selectedOptionIds && resolution.selectedOptionIds.length > 0
        ? resolution.selectedOptionIds.join(",")
        : undefined;
    const fallbackMessage =
      (resolution.customInput && resolution.customInput.trim()) ||
      resolution.selectedOptionId ||
      selectedText ||
      resolution.action ||
      "确认提交";
    return this.startTurn({
      ...extra,
      conversationUid,
      message: typeof extra?.message === "string" ? extra.message : fallbackMessage,
      hitlResolution: resolution
    });
  }

  /**
   * 列出当前用户的历史会话列表。
   */
  async listConversations(params?: {
    mode?: string;
    groupName?: string;
    limit?: number;
    offset?: number;
  }): Promise<ConversationSummary[]> {
    return this.requestJson<ConversationSummary[]>(
      appendQuery(this.endpoints.conversations, params as Record<string, string | number | undefined>)
    );
  }

  /**
   * 新建一条会话。
   */
  async createConversation(req: CreateConversationRequest = {}): Promise<ConversationSummary> {
    return this.requestJson<ConversationSummary>(this.endpoints.conversations, {
      method: "POST",
      body: JSON.stringify(req)
    });
  }

  /**
   * 读取指定会话的元信息、全部历史消息（含元数据 turnSnapshot）与当前活跃运行标识。
   */
  async getConversationDetail(
    conversationUid: string,
    params?: { afterSeq?: number; limit?: number }
  ): Promise<ConversationDetailResponse> {
    return this.requestJson<ConversationDetailResponse>(
      appendQuery(
        this.endpoints.conversationDetail(conversationUid),
        params as Record<string, string | number | undefined>
      )
    );
  }

  /**
   * 更新会话标题、分组或摘要等元信息。
   */
  async updateConversation(
    conversationUid: string,
    patch: UpdateConversationRequest
  ): Promise<ConversationSummary> {
    return this.requestJson<ConversationSummary>(this.endpoints.conversationDetail(conversationUid), {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
  }

  /**
   * 删除指定会话。
   */
  async deleteConversation(conversationUid: string): Promise<{ deleted: boolean }> {
    return this.requestJson<{ deleted: boolean }>(this.endpoints.conversationDetail(conversationUid), {
      method: "DELETE"
    });
  }

  /**
   * 获取服务端已注册模式、能力插件与特性开关清单。
   */
  async getCapabilities(): Promise<CapabilitiesResponse> {
    return this.requestJson<CapabilitiesResponse>(this.endpoints.capabilities);
  }

  /**
   * 查询当前用户可见的轮次遥测审计日志。
   */
  async listTurnAudits(params?: Omit<AuditListParams, "runId">): Promise<TurnAuditRecord[]> {
    return this.requestJson<TurnAuditRecord[]>(
      appendQuery(this.endpoints.turnAudits, params as Record<string, string | number | undefined>)
    );
  }

  /**
   * 查询当前用户可见的工具调用与越权拦截审计日志。
   */
  async listToolAudits(params?: AuditListParams): Promise<ToolAuditRecord[]> {
    return this.requestJson<ToolAuditRecord[]>(
      appendQuery(this.endpoints.toolAudits, params as Record<string, string | number | undefined>)
    );
  }

  /**
   * 查询指定会话是否存在仍在进行中的 run（用于页面刷新后自动续流探测）。
   */
  async getActiveRun(conversationUid: string): Promise<ActiveRunResponse> {
    return this.requestJson<ActiveRunResponse>(this.endpoints.activeRun(conversationUid));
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
      const parsed = parseEnvelopeError(rawText, resp.status, resp.headers.get("x-error-code"));
      throw new AgentClientError(parsed.code, parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    if (!resp.body) {
      throw new AgentClientError("STREAM_EMPTY_BODY", "流响应体为空", { retryable: true });
    }

    let sawTerminal = false;
    const iter = readSseStream(resp.body, options.signal)[Symbol.asyncIterator]();
    try {
      while (true) {
        let nextRes: IteratorResult<SseEventFrame, void>;
        try {
          nextRes = await iter.next();
        } catch (err) {
          if (options.signal?.aborted) {
            return state.cursor;
          }
          if (err instanceof AgentClientError || (err as Error)?.name === "AbortError") {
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
        // 用户回调在读流 try/catch 之外执行，避免业务代码异常被误判为网络断流触发自动重连
        options.onFrame?.(frame);
        if (TERMINAL_EVENT_SET.has(frame.event)) {
          sawTerminal = true;
          if (state.runId) {
            this.seqStore.clearRunCheckpoint(state.runId);
          }
          return state.cursor;
        }
      }
    } finally {
      await iter.return?.().catch(() => undefined);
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
   * 一步直连流式接口（如 `POST /runs/stream` 返回 SSE 响应体）：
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
    const effectiveCredentials = init.credentials ?? this.credentials;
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
        this.maxRetries > 0 &&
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
        return this._streamRunInternal(
          state.runId,
          {
            ...options,
            conversationUid: state.conversationUid,
            afterSeq: state.cursor
          },
          1,
          effectiveCredentials
        );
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
    return this._streamRunInternal(runId, options, 0, this.credentials);
  }

  private async _streamRunInternal(
    runId: string,
    options: StreamRunOptions,
    initialAttempt: number,
    credentials?: RequestCredentials
  ): Promise<number> {
    const existing = this.seqStore.getRunCheckpoint(runId);
    const state = {
      runId,
      conversationUid: options.conversationUid ?? existing?.conversationUid,
      cursor: options.afterSeq ?? existing?.lastSeq ?? 0
    };
    let attempt = initialAttempt;

    while (true) {
      if (options.signal?.aborted) {
        return state.cursor;
      }

      const cursorBefore = state.cursor;
      try {
        const resp = await this.fetchWithAuthRetry(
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
        if (attempt > this.maxRetries) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new AgentClientError(
            "STREAM_RECONNECT_EXHAUSTED",
            `断点续流重连超过上限(${this.maxRetries}): ${reason}`,
            {
              retryable: false,
              status: err instanceof AgentClientError ? err.status : undefined,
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
    return this.requestJson<{ cancelled: boolean }>(this.endpoints.cancelRun(runId), {
      method: "POST"
    });
  }

  /**
   * 查询异步任务台账列表。
   */
  async listTasks(params?: { conversationUid?: string }): Promise<AsyncTaskRecord[]> {
    return this.requestJson<AsyncTaskRecord[]>(
      appendQuery(this.endpoints.tasks, params ? { conversationUid: params.conversationUid } : undefined)
    );
  }

  /**
   * 取消指定异步后台任务。
   */
  async cancelTask(taskUid: string): Promise<{ cancelled: boolean }> {
    return this.requestJson<{ cancelled: boolean }>(this.endpoints.cancelTask(taskUid), {
      method: "POST"
    });
  }

  /**
   * 拼接带鉴权下载入口的产物代理 URL。
   */
  getArtifactUrl(artifactUid: string): string {
    return this.buildUrl(this.endpoints.artifact(artifactUid));
  }

  /**
   * 携带自定义鉴权头并自动处理 401 刷新重试地流式下载异步任务产物响应。
   */
  async downloadArtifact(artifactUid: string, init: RequestInit = {}): Promise<Response> {
    const resp = await this.fetchWithAuthRetry(this.endpoints.artifact(artifactUid), {
      method: "GET",
      ...init
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const parsed = parseEnvelopeError(text, resp.status, resp.headers.get("x-error-code"));
      throw new AgentClientError(parsed.code || "HTTP_ERROR", parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    return resp;
  }
}
