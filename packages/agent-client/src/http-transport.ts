import { mergeHeadersCaseInsensitive } from "./endpoints.js";
import { AgentClientError } from "./errors.js";
import {
  FetchAgentTransport,
  SingleFlightRefresher,
  defaultParseEnvelopeError,
  isUnauthorizedSingleFlightTransport,
  type AgentTransportPort,
  type AgentTransportRequest,
  type AgentTransportResponse,
  type EnvelopeErrorParser
} from "./transport-port.js";

/**
 * 判断异常对象是否为 Fetch / AbortController 产生的 AbortError。
 */
export function isAbortError(err: unknown): boolean {
  return err !== null && typeof err === "object" && "name" in err && err.name === "AbortError";
}

/**
 * 解析 HTTP 非 2xx 或业务信封错误体（兼容 `{ code, message }`、`detail` 对象与 FastAPI 验证错误数组）。
 */
export const parseEnvelopeError: EnvelopeErrorParser = defaultParseEnvelopeError;

export interface AgentHttpTransportOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** 可选平台无关传输端口（优先于 `fetchImpl`，传入时不再强依赖全局 `fetch`）。 */
  transport?: AgentTransportPort;
  /** 可外置的未授权响应判定钩子（默认 `res.status === 401`）。 */
  isUnauthorized?: (response: AgentTransportResponse) => boolean | Promise<boolean>;
  /** 可外置的错误体解析钩子（默认 `parseEnvelopeError`）。 */
  parseError?: EnvelopeErrorParser;
  getHeaders?: () =>
    | Record<string, string | undefined>
    | Promise<Record<string, string | undefined>>;
  onUnauthorized?: () => Promise<void> | void;
  credentials?: RequestCredentials;
  readonly unwrapResponse?: (raw: unknown, response: Response) => unknown;
}

/**
 * 底层受鉴权 HTTP 传输层：封装动态请求头合并、URL 规范化、credentials 透传、
 * 并发 401 single-flight 令牌刷新（含 `refreshEpoch` 防二次刷新）及 JSON/Blob 解包。
 * 支持通过 `options.transport` 注入任意平台无关 `AgentTransportPort` 实现。
 */
export class AgentHttpTransport {
  private readonly baseUrl: string;
  private readonly port: AgentTransportPort;
  private readonly getHeaders?: () =>
    | Record<string, string | undefined>
    | Promise<Record<string, string | undefined>>;
  private readonly onUnauthorized?: () => Promise<void> | void;
  private readonly refresher: SingleFlightRefresher | null;
  private readonly isUnauthorized: (response: AgentTransportResponse) => boolean | Promise<boolean>;
  private readonly parseError: EnvelopeErrorParser;
  public readonly credentials?: RequestCredentials;
  private readonly unwrapResponse?: (raw: unknown, response: Response) => unknown;

  constructor(options: AgentHttpTransportOptions) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.credentials = options.credentials;
    if (
      options.onUnauthorized &&
      options.transport &&
      isUnauthorizedSingleFlightTransport(options.transport)
    ) {
      throw new AgentClientError(
        "DUPLICATE_UNAUTHORIZED_MIDDLEWARE",
        "检测到 transport 已包装 withUnauthorizedSingleFlight，请勿同时配置 onUnauthorized，以免触发双重 401 刷新重放。",
        { retryable: false }
      );
    }
    this.port =
      options.transport ??
      new FetchAgentTransport({
        fetchImpl: options.fetchImpl,
        credentials: options.credentials
      });
    this.getHeaders = options.getHeaders;
    this.onUnauthorized = options.onUnauthorized;
    this.refresher = this.onUnauthorized ? new SingleFlightRefresher(this.onUnauthorized) : null;
    this.isUnauthorized = options.isUnauthorized ?? ((res) => res.status === 401);
    this.parseError = options.parseError ?? parseEnvelopeError;
    this.unwrapResponse = options.unwrapResponse;
  }

  buildUrl(pathname: string): string {
    if (!this.baseUrl || /^https?:\/\//i.test(pathname)) {
      return pathname;
    }
    return `${this.baseUrl}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  }

  private async resolveHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const dynamicHeaders = this.getHeaders ? await this.getHeaders() : {};
    return mergeHeadersCaseInsensitive(dynamicHeaders, extra);
  }

  /**
   * 底层平台无关发送方法（返回完整 `AgentTransportResponse`，保留 `stream()` 与大小写归一化 `headers`）。
   */
  async fetchTransportWithAuthRetry(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<AgentTransportResponse> {
    const url = this.buildUrl(pathname);
    const mergedCredentials = init.credentials ?? this.credentials;
    const makeHeaders = async (): Promise<Record<string, string>> => {
      const extra = mergeHeadersCaseInsensitive(defaultHeaders, init.headers);
      return this.resolveHeaders(extra);
    };

    const buildRequest = async (): Promise<AgentTransportRequest> => ({
      url,
      method: init.method ?? "GET",
      headers: await makeHeaders(),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      ...(mergedCredentials !== undefined ? { credentials: mergedCredentials } : {})
    });

    // 在获取请求头之前采样 refreshEpoch，确保并发延迟返回的旧 401 不会触发重复刷新
    const requestEpoch = this.refresher?.epoch ?? 0;
    let resp = await this.port.send(await buildRequest());
    if (this.refresher && (await this.isUnauthorized(resp))) {
      try {
        await Promise.resolve(resp.cancel?.());
      } catch {
        // 隔离裸 AgentTransportPort 在 401 重放前 cancel 同步抛错或异步拒绝
      }
      if (init.signal?.aborted) {
        const abortErr = new Error("请求在令牌刷新前已中止");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      try {
        await this.refresher.refresh(requestEpoch);
      } catch (err) {
        throw new AgentClientError(
          "UNAUTHORIZED_REFRESH_FAILED",
          `令牌刷新失败: ${err instanceof Error ? err.message : String(err)}`,
          { status: resp.status || 401, retryable: false, cause: err }
        );
      }
      if (init.signal?.aborted) {
        const abortErr = new Error("请求在令牌刷新期间已中止");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      resp = await this.port.send(await buildRequest());
    }
    return resp;
  }

  /**
   * 发送受鉴权请求并校验 HTTP 成功态，返回平台无关 `AgentTransportResponse`。
   */
  async sendAuthedTransportRequest(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<AgentTransportResponse> {
    const resp = await this.fetchTransportWithAuthRetry(pathname, init, defaultHeaders);
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const parsed = this.parseError(text, resp.status, resp.headers.get("x-error-code"));
      throw new AgentClientError(parsed.code || "HTTP_ERROR", parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    return resp;
  }

  async fetchWithAuthRetry(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const resp = await this.fetchTransportWithAuthRetry(pathname, init, defaultHeaders);
    return resp.rawResponse ?? (resp as unknown as Response);
  }

  async sendAuthedRequest(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const resp = await this.sendAuthedTransportRequest(pathname, init, defaultHeaders);
    return resp.rawResponse ?? (resp as unknown as Response);
  }

  async requestJson<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const isNonJsonBody =
      init.body === null ||
      (typeof FormData !== "undefined" && init.body instanceof FormData) ||
      (typeof Blob !== "undefined" && init.body instanceof Blob) ||
      (typeof ArrayBuffer !== "undefined" &&
        (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body))) ||
      (typeof URLSearchParams !== "undefined" && init.body instanceof URLSearchParams) ||
      (typeof ReadableStream !== "undefined" && init.body instanceof ReadableStream);
    const defaultHeaders: Record<string, string> =
      init.body !== undefined && !isNonJsonBody ? { "Content-Type": "application/json" } : {};
    const resp = await this.sendAuthedTransportRequest(pathname, init, defaultHeaders);
    if (resp.status === 204 || resp.status === 205 || resp.status === 304) {
      return undefined as T;
    }
    const text = await resp.text();
    if (text.trim() === "") {
      return undefined as T;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new AgentClientError(
        "INVALID_JSON_RESPONSE",
        `响应体 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
        { status: resp.status, retryable: false, cause: err }
      );
    }
    const callbackResp = resp.rawResponse ?? (resp as unknown as Response);
    return (this.unwrapResponse ? this.unwrapResponse(raw, callbackResp) : raw) as T;
  }

  async requestBlob(pathname: string, init: RequestInit = {}): Promise<Blob> {
    const resp = await this.sendAuthedTransportRequest(pathname, init);
    return resp.blob();
  }
}
