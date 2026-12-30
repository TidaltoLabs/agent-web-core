import { mergeHeadersCaseInsensitive } from "./endpoints.js";
import { AgentClientError } from "./errors.js";

/**
 * 判断异常对象是否为 Fetch / AbortController 产生的 AbortError。
 */
export function isAbortError(err: unknown): boolean {
  return err !== null && typeof err === "object" && "name" in err && err.name === "AbortError";
}

/**
 * 解析 HTTP 非 2xx 或业务信封错误体（兼容 `{ code, message }`、`detail` 对象与 FastAPI 验证错误数组）。
 */
export function parseEnvelopeError(
  bodyText: string,
  httpStatus: number,
  errorCodeHeader?: string | null
): { code: string; message: string; retryable: boolean } {
  const fallbackStatus = httpStatus || 500;
  let code = errorCodeHeader?.trim() || `HTTP_${fallbackStatus}`;
  let message = `HTTP ${fallbackStatus}`;
  if (bodyText) {
    try {
      const json: unknown = JSON.parse(bodyText);
      if (json && typeof json === "object") {
        const obj = json as {
          code?: number | string;
          message?: string;
          detail?:
            | string
            | { code?: number | string; message?: string }
            | Array<{ loc?: unknown[]; msg?: string }>;
        };
        const detailObj =
          obj.detail && typeof obj.detail === "object" && !Array.isArray(obj.detail)
            ? obj.detail
            : null;
        const rawCode = obj.code ?? detailObj?.code;
        if (rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== "") {
          code = String(rawCode);
        }
        let rawMsg: string | undefined =
          obj.message ||
          detailObj?.message ||
          (typeof obj.detail === "string" ? obj.detail : undefined);
        if (!rawMsg && Array.isArray(obj.detail)) {
          const parts = obj.detail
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
        message = rawMsg ? String(rawMsg) : `${message}: ${bodyText}`;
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

export interface AgentHttpTransportOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  onUnauthorized?: () => Promise<void> | void;
  credentials?: RequestCredentials;
  readonly unwrapResponse?: (raw: unknown, response: Response) => unknown;
}

/**
 * 底层受鉴权 HTTP 传输层：封装动态请求头合并、URL 规范化、credentials 透传、
 * 并发 401 single-flight 令牌刷新（含 `refreshEpoch` 防二次刷新）及 JSON/Blob 解包。
 */
export class AgentHttpTransport {
  private readonly baseUrl: string;
  private readonly customFetch?: typeof fetch;
  private readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  private readonly onUnauthorized?: () => Promise<void> | void;
  public readonly credentials?: RequestCredentials;
  private readonly unwrapResponse?: (raw: unknown, response: Response) => unknown;
  private refreshEpoch = 0;
  private refreshPromise: Promise<void> | null = null;

  constructor(options: AgentHttpTransportOptions) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.customFetch = options.fetchImpl;
    if (typeof this.resolveFetch() !== "function") {
      throw new AgentClientError("FETCH_UNAVAILABLE", "当前环境缺少 fetch 实现，请注入 fetchImpl。");
    }
    this.getHeaders = options.getHeaders;
    this.onUnauthorized = options.onUnauthorized;
    this.credentials = options.credentials;
    this.unwrapResponse = options.unwrapResponse;
  }

  private resolveFetch(): typeof fetch {
    if (this.customFetch) {
      return this.customFetch;
    }
    return typeof globalThis.fetch === "function"
      ? globalThis.fetch.bind(globalThis)
      : globalThis.fetch;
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
   * 并发 401 刷新 single-flight 去重并结合 `refreshEpoch` 防止陈旧请求触发二次刷新。
   * 同步抛错与异步 reject 均不会递增 `refreshEpoch`，允许后续请求重试刷新。
   */
  private async runUnauthorizedRefresh(seenEpoch: number): Promise<void> {
    if (!this.onUnauthorized || this.refreshEpoch > seenEpoch) {
      return;
    }
    if (!this.refreshPromise) {
      const pending = Promise.resolve()
        .then(() => this.onUnauthorized!())
        .then(() => {
          this.refreshEpoch += 1;
        })
        .finally(() => {
          if (this.refreshPromise === pending) {
            this.refreshPromise = null;
          }
        });
      this.refreshPromise = pending;
    }
    await this.refreshPromise;
  }

  async fetchWithAuthRetry(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const url = this.buildUrl(pathname);
    const mergedCredentials = init.credentials ?? this.credentials;
    const makeHeaders = async (): Promise<Record<string, string>> => {
      const extra = mergeHeadersCaseInsensitive(defaultHeaders, init.headers);
      return this.resolveHeaders(extra);
    };

    const reqBase: RequestInit = {
      ...init,
      ...(mergedCredentials !== undefined ? { credentials: mergedCredentials } : {})
    };

    // 在获取请求头之前采样 refreshEpoch，确保并发延迟返回的旧 401 不会触发重复刷新
    const requestEpoch = this.refreshEpoch;
    let resp = await this.resolveFetch()(url, {
      ...reqBase,
      headers: await makeHeaders()
    });
    if (resp.status === 401 && this.onUnauthorized) {
      await resp.body?.cancel().catch(() => undefined);
      if (init.signal?.aborted) {
        const abortErr = new Error("请求在令牌刷新前已中止");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      try {
        await this.runUnauthorizedRefresh(requestEpoch);
      } catch (err) {
        throw new AgentClientError(
          "UNAUTHORIZED_REFRESH_FAILED",
          `令牌刷新失败: ${err instanceof Error ? err.message : String(err)}`,
          { status: 401, retryable: false, cause: err }
        );
      }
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

  async sendAuthedRequest(
    pathname: string,
    init: RequestInit = {},
    defaultHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const resp = await this.fetchWithAuthRetry(pathname, init, defaultHeaders);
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
    const resp = await this.sendAuthedRequest(pathname, init, defaultHeaders);
    if (resp.status === 204 || resp.status === 205) {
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
    return (this.unwrapResponse ? this.unwrapResponse(raw, resp) : raw) as T;
  }

  async requestBlob(pathname: string, init: RequestInit = {}): Promise<Blob> {
    const resp = await this.sendAuthedRequest(pathname, init);
    return resp.blob();
  }
}
