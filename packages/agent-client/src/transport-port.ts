import { mergeHeadersCaseInsensitive } from "./endpoints.js";
import { AgentClientError } from "./errors.js";
import type { EvolveAdminHeadersLike, EvolveAdminRawResponse, EvolveAdminTransport } from "./checkpoint-types.js";

/**
 * 解析 HTTP 非 2xx 或业务信封错误体的回调签名。
 */
export type EnvelopeErrorParser = (
  bodyText: string,
  httpStatus: number,
  errorCodeHeader?: string | null
) => { code: string; message: string; retryable: boolean };

/**
 * 平台无关的标准化 HTTP 请求头只读接口（大小写不敏感）。
 */
export interface AgentTransportHeaders {
  get(name: string): string | null;
  has?(name: string): boolean;
  forEach?(callback: (value: string, key: string) => void): void;
}

/**
 * 平台无关的传输层请求描述（兼容 Fetch、Axios、小程序 `request` 与 Electron IPC）。
 */
export interface AgentTransportRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: BodyInit | Uint8Array | ArrayBuffer | string | null;
  readonly signal?: AbortSignal;
  readonly credentials?: RequestCredentials;
  /** 提示自定义适配器偏好的响应体格式（如 Axios 可据此切至 `arraybuffer`）。 */
  readonly responseType?: "auto" | "text" | "json" | "arraybuffer" | "stream";
}

/**
 * 平台无关的标准化 HTTP 响应对象（同时结构兼容 `EvolveAdminRawResponse`）。
 */
export interface AgentTransportResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: AgentTransportHeaders;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  arrayBuffer(): Promise<ArrayBuffer>;
  blob(): Promise<Blob>;
  /** 可选增量流式响应消费接口（兼容 `AsyncIterable<Uint8Array | string>`）。 */
  stream?(): AsyncIterable<Uint8Array | string>;
  /** 可选原生字节流（供 `FetchAgentTransport` 或自定义 `ReadableStream` 适配器直传）。 */
  readonly body?: ReadableStream<Uint8Array> | null;
  /** 主动取消/释放底层响应流资源（401 重放前或中断时调用）。 */
  cancel?(): Promise<void> | void;
  /** 仅在原生 Fetch 传输下挂载原始 `Response`，供 `unwrapResponse` 钩子保持 100% 兼容。 */
  readonly rawResponse?: Response;
}

/**
 * 平台无关的 HTTP/SSE 统一传输端口（最小单一方法 `send` 契约）。
 */
export interface AgentTransportPort {
  send(req: AgentTransportRequest): Promise<AgentTransportResponse>;
}

/**
 * 自定义传输适配器返回的宽松原始响应形态（兼容 Axios `arraybuffer`、小程序与 Electron IPC）。
 */
export interface CustomTransportRawResponse {
  readonly status: number;
  readonly ok?: boolean;
  readonly headers?: EvolveAdminHeadersLike | null;
  readonly data?: unknown;
  readonly body?: unknown;
  readonly text?: () => Promise<string> | string;
  readonly json?: () => Promise<unknown> | unknown;
  readonly arrayBuffer?: () => Promise<ArrayBuffer> | ArrayBuffer;
  readonly blob?: () => Promise<Blob> | Blob;
  readonly stream?: () => AsyncIterable<Uint8Array | string>;
  readonly cancel?: () => Promise<void> | void;
}

/**
 * 自定义传输适配器函数签名（由 `createCustomTransport` 包装为标准 `AgentTransportPort`）。
 */
export type CustomTransportAdapter = (
  req: AgentTransportRequest
) => Promise<CustomTransportRawResponse>;

/**
 * 并发 401 单飞刷新重放中间件选项。
 */
export interface UnauthorizedMiddlewareOptions {
  /** 令牌刷新回调；同步抛错或异步 reject 均不推进 `refreshEpoch`，允许后续请求重试刷新。 */
  readonly onUnauthorized: () => Promise<void> | void;
  /** 可外置的未授权判定钩子（默认 `res.status === 401`）。 */
  readonly isUnauthorized?: (response: AgentTransportResponse) => boolean | Promise<boolean>;
  /** 可外置的错误体解析钩子（供上层错误封装或自定义信封复用）。 */
  readonly parseError?: EnvelopeErrorParser;
  /** 可选动态请求头提供函数；在 401 刷新成功后重放请求前重新调用并大小写不敏感合并。 */
  readonly getHeaders?: () =>
    | Record<string, string | undefined>
    | Promise<Record<string, string | undefined>>;
  /** 可选重放请求自定义构造钩子（在 `getHeaders` 合并后执行）。 */
  readonly resolveRetryRequest?: (
    req: AgentTransportRequest
  ) => AgentTransportRequest | Promise<AgentTransportRequest>;
}

/**
 * 默认错误体解析函数（兼容 `{ code, message }`、`detail` 对象与 FastAPI 验证错误数组）。
 */
export function defaultParseEnvelopeError(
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

/**
 * 安全解码 UTF-8 字节数组：优先使用 `globalThis.TextDecoder`，
 * 宿主缺失 `TextDecoder` 时使用纯 JS RFC 3629 解码兜底。
 */
export function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (typeof globalThis.TextDecoder === "function") {
    return new globalThis.TextDecoder("utf-8").decode(bytes);
  }
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    i = 3;
  }
  let out = "";
  while (i < bytes.length) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 < bytes.length) {
        const b1 = bytes[i + 1]!;
        if ((b1 & 0xc0) === 0x80) {
          out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
          i += 2;
          continue;
        }
      }
      out += "\uFFFD";
      i += 1;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 < bytes.length) {
        const b1 = bytes[i + 1]!;
        const b2 = bytes[i + 2]!;
        const validB1 =
          b0 === 0xe0
            ? b1 >= 0xa0 && b1 <= 0xbf
            : b0 === 0xed
              ? b1 >= 0x80 && b1 <= 0x9f
              : (b1 & 0xc0) === 0x80;
        if (validB1 && (b2 & 0xc0) === 0x80) {
          const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
          out += String.fromCharCode(cp);
          i += 3;
          continue;
        }
      }
      out += "\uFFFD";
      i += 1;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 < bytes.length) {
        const b1 = bytes[i + 1]!;
        const b2 = bytes[i + 2]!;
        const b3 = bytes[i + 3]!;
        const validB1 =
          b0 === 0xf0
            ? b1 >= 0x90 && b1 <= 0xbf
            : b0 === 0xf4
              ? b1 >= 0x80 && b1 <= 0x8f
              : (b1 & 0xc0) === 0x80;
        if (validB1 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
          const cp =
            ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
          const shifted = cp - 0x10000;
          out += String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff));
          i += 4;
          continue;
        }
      }
      out += "\uFFFD";
      i += 1;
    } else {
      out += "\uFFFD";
      i += 1;
    }
  }
  return out;
}

/**
 * 安全编码 UTF-8 字符串为字节数组（兼容缺失 `TextEncoder` 的精简宿主）。
 */
export function encodeUtf8Bytes(text: string): Uint8Array {
  if (typeof globalThis.TextEncoder === "function") {
    return new globalThis.TextEncoder().encode(text);
  }
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

function normalizeHeaderValue(raw: unknown): string | null {
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    const parts = raw.filter((item): item is string => typeof item === "string");
    return parts.length > 0 ? parts.join(", ") : null;
  }
  return null;
}

/**
 * 将任意形态响应头（原生 `Headers`、`{ get(name) }` 或普通键值字典）归一化为大小写不敏感的只读对象。
 */
export function normalizeTransportHeaders(
  headers: EvolveAdminHeadersLike | null | undefined
): AgentTransportHeaders {
  const lowerMap = new Map<string, string>();
  const rawEntries: Array<[string, string]> = [];
  const put = (key: string, value: unknown): void => {
    const normalized = normalizeHeaderValue(value);
    if (normalized === null) {
      return;
    }
    const lower = key.toLowerCase();
    const prev = lowerMap.get(lower);
    if (prev !== undefined) {
      const idx = rawEntries.findIndex(([k]) => k.toLowerCase() === lower);
      if (idx !== -1) {
        rawEntries[idx] = [lower, normalized];
      }
    } else {
      rawEntries.push([lower, normalized]);
    }
    lowerMap.set(lower, normalized);
  };

  if (headers) {
    if (typeof (headers as { forEach?: unknown }).forEach === "function") {
      (headers as { forEach: (cb: (value: unknown, key: string) => void) => void }).forEach(
        (value, key) => put(key, value)
      );
    } else if (typeof (headers as { get?: unknown }).get === "function") {
      const getter = headers as { get: (name: string) => unknown };
      return {
        get(name: string): string | null {
          return normalizeHeaderValue(getter.get(name));
        },
        has(name: string): boolean {
          return normalizeHeaderValue(getter.get(name)) !== null;
        },
        forEach(): void {
          // 仅提供 get() 的最小头对象无法枚举全量键
        }
      };
    } else {
      for (const [key, value] of Object.entries(headers)) {
        put(key, value);
      }
    }
  }

  return {
    get(name: string): string | null {
      return lowerMap.get(name.toLowerCase()) ?? null;
    },
    has(name: string): boolean {
      return lowerMap.has(name.toLowerCase());
    },
    forEach(callback: (value: string, key: string) => void): void {
      for (const [key, value] of rawEntries) {
        callback(value, key);
      }
    }
  };
}

function isReadableStreamLike(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { getReader?: unknown }).getReader === "function"
  );
}

/**
 * 将 WHATWG `ReadableStream<Uint8Array>` 转换为 `AsyncIterable<Uint8Array>`，退出时自动取消并释放读取锁。
 */
export async function* readableStreamToAsyncIterable(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<Uint8Array, void, void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      if (value !== undefined) {
        yield value;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // 忽略已关闭流的 cancel 异常
    } finally {
      reader.releaseLock();
    }
  }
}

const UNAUTHORIZED_SINGLE_FLIGHT_MARK = Symbol.for(
  "@tidaltolabs/agent-client/unauthorized-single-flight"
);

/**
 * 判断传入的 `AgentTransportPort` 是否已经由 `withUnauthorizedSingleFlight` 包装。
 */
export function isUnauthorizedSingleFlightTransport(transport: unknown): boolean {
  return (
    transport !== null &&
    typeof transport === "object" &&
    (transport as Record<PropertyKey, unknown>)[UNAUTHORIZED_SINGLE_FLIGHT_MARK] === true
  );
}

/**
 * 判断对象是否实现 `AgentTransportPort` 接口（含 `send(req)` 方法）。
 */
export function isAgentTransportPort(value: unknown): value is AgentTransportPort {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as AgentTransportPort).send === "function"
  );
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * 内部共用的单飞 401 刷新协调器（同时供 `withUnauthorizedSingleFlight` 与 `AgentHttpTransport` 复用）。
 */
export class SingleFlightRefresher {
  private refreshEpoch = 0;
  private refreshPromise: Promise<void> | null = null;

  constructor(private readonly onUnauthorized: () => Promise<void> | void) {}

  get epoch(): number {
    return this.refreshEpoch;
  }

  async refresh(seenEpoch: number): Promise<void> {
    if (this.refreshEpoch > seenEpoch) {
      return;
    }
    if (!this.refreshPromise) {
      const pending = Promise.resolve()
        .then(() => this.onUnauthorized())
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
}

/**
 * 安全取消可读字节流：校验 `cancel` 方法存在性并隔离同步抛错与异步拒绝。
 */
function safeCancelReadableBody(
  body: ReadableStream<Uint8Array> | null | undefined
): Promise<void> {
  if (typeof body?.cancel !== "function") {
    return Promise.resolve();
  }
  try {
    return Promise.resolve(body.cancel()).then(
      () => undefined,
      () => undefined
    );
  } catch {
    return Promise.resolve();
  }
}

/**
 * 包装原生 `Response` 为标准 `AgentTransportResponse`（与 `createCustomTransport` 统一将 HTTP `304` 视为 `ok: true`）。
 */
export function wrapFetchResponse(resp: Response): AgentTransportResponse {
  const headers = normalizeTransportHeaders(resp.headers);
  const body = resp.body;
  let cancelled = false;
  return {
    status: resp.status,
    ok: resp.ok || resp.status === 304,
    headers,
    body,
    rawResponse: resp,
    text: () => resp.text(),
    json: <T = unknown>() => resp.json() as Promise<T>,
    arrayBuffer: () => resp.arrayBuffer(),
    blob: () => resp.blob(),
    ...(body ? { stream: () => readableStreamToAsyncIterable(body) } : {}),
    cancel: () => {
      if (cancelled) {
        return Promise.resolve();
      }
      cancelled = true;
      return safeCancelReadableBody(body);
    }
  };
}

export interface FetchAgentTransportOptions {
  readonly fetchImpl?: typeof fetch;
  readonly credentials?: RequestCredentials;
}

/**
 * 基于 WHATWG `fetch` 的默认 `AgentTransportPort` 实现。
 */
export class FetchAgentTransport implements AgentTransportPort {
  private readonly customFetch?: typeof fetch;
  private readonly credentials?: RequestCredentials;

  constructor(options: FetchAgentTransportOptions = {}) {
    this.customFetch = options.fetchImpl;
    this.credentials = options.credentials;
    if (typeof this.resolveFetch() !== "function") {
      throw new AgentClientError("FETCH_UNAVAILABLE", "当前环境缺少 fetch 实现，请注入 fetchImpl 或 transport。");
    }
  }

  private resolveFetch(): typeof fetch {
    if (this.customFetch) {
      return this.customFetch;
    }
    return typeof globalThis.fetch === "function"
      ? globalThis.fetch.bind(globalThis)
      : globalThis.fetch;
  }

  async send(req: AgentTransportRequest): Promise<AgentTransportResponse> {
    const mergedCredentials = req.credentials ?? this.credentials;
    const init: RequestInit = {
      method: req.method ?? "GET",
      ...(req.headers ? { headers: { ...req.headers } } : {}),
      ...(req.body !== undefined ? { body: req.body as BodyInit | null } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      ...(mergedCredentials !== undefined ? { credentials: mergedCredentials } : {})
    };
    const resp = await this.resolveFetch()(req.url, init);
    return wrapFetchResponse(resp);
  }
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function isBlobLike(value: unknown): value is Blob {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Blob).arrayBuffer === "function" &&
    typeof (value as Blob).text === "function"
  );
}

/**
 * 将自定义适配器返回的宽松响应（Axios `arraybuffer` / 小程序 / Electron IPC）
 * 适配为完全符合 `AgentTransportPort` 契约的 `AgentTransportResponse`。
 */
export function createCustomTransport(adapter: CustomTransportAdapter): AgentTransportPort {
  return {
    async send(req: AgentTransportRequest): Promise<AgentTransportResponse> {
      const raw = await adapter(req);
      const headers = normalizeTransportHeaders(raw.headers);
      const ok =
        typeof raw.ok === "boolean"
          ? raw.ok
          : (raw.status >= 200 && raw.status < 300) || raw.status === 304;
      const contentType = headers.get("content-type") ?? "application/octet-stream";
      const payload = raw.data !== undefined ? raw.data : raw.body;
      const readableBody = isReadableStreamLike(raw.body) ? raw.body : null;

      const readArrayBuffer = async (): Promise<ArrayBuffer> => {
        if (typeof raw.arrayBuffer === "function") {
          return raw.arrayBuffer();
        }
        if (typeof raw.blob === "function") {
          return (await raw.blob()).arrayBuffer();
        }
        if (payload instanceof ArrayBuffer) {
          return payload;
        }
        if (ArrayBuffer.isView(payload)) {
          return toArrayBufferCopy(
            new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
          );
        }
        if (isBlobLike(payload)) {
          return payload.arrayBuffer();
        }
        if (typeof payload === "string") {
          return toArrayBufferCopy(encodeUtf8Bytes(payload));
        }
        if (typeof raw.text === "function") {
          return toArrayBufferCopy(encodeUtf8Bytes(await raw.text()));
        }
        if (payload !== undefined && payload !== null) {
          return toArrayBufferCopy(encodeUtf8Bytes(JSON.stringify(payload)));
        }
        if (typeof raw.json === "function") {
          const parsed = await raw.json();
          if (parsed === undefined || parsed === null) {
            return new ArrayBuffer(0);
          }
          return toArrayBufferCopy(
            encodeUtf8Bytes(typeof parsed === "string" ? parsed : JSON.stringify(parsed))
          );
        }
        return new ArrayBuffer(0);
      };

      const readText = async (): Promise<string> => {
        if (typeof raw.text === "function") {
          return raw.text();
        }
        if (typeof payload === "string") {
          return payload;
        }
        if (payload instanceof ArrayBuffer) {
          return decodeUtf8Bytes(new Uint8Array(payload));
        }
        if (ArrayBuffer.isView(payload)) {
          return decodeUtf8Bytes(
            new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
          );
        }
        if (isBlobLike(payload)) {
          return payload.text();
        }
        if (typeof raw.arrayBuffer === "function") {
          return decodeUtf8Bytes(new Uint8Array(await raw.arrayBuffer()));
        }
        if (typeof raw.blob === "function") {
          return (await raw.blob()).text();
        }
        if (payload !== undefined && payload !== null) {
          return JSON.stringify(payload);
        }
        if (typeof raw.json === "function") {
          const parsed = await raw.json();
          if (parsed === undefined || parsed === null) {
            return "";
          }
          return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
        }
        return "";
      };

      const readJson = async <T = unknown>(): Promise<T> => {
        if (typeof raw.json === "function") {
          return (await raw.json()) as T;
        }
        if (
          payload !== undefined &&
          payload !== null &&
          typeof payload === "object" &&
          !(payload instanceof ArrayBuffer) &&
          !ArrayBuffer.isView(payload) &&
          !isBlobLike(payload) &&
          !isReadableStreamLike(payload)
        ) {
          return payload as T;
        }
        const text = await readText();
        return JSON.parse(text) as T;
      };

      const readBlob = async (): Promise<Blob> => {
        if (typeof raw.blob === "function") {
          return raw.blob();
        }
        if (isBlobLike(payload)) {
          return payload;
        }
        const ab = await readArrayBuffer();
        return new Blob([ab], { type: contentType });
      };

      let cancelled = false;
      return {
        status: raw.status,
        ok,
        headers,
        body: readableBody,
        text: readText,
        json: readJson,
        arrayBuffer: readArrayBuffer,
        blob: readBlob,
        ...(typeof raw.stream === "function"
          ? { stream: () => raw.stream!() }
          : readableBody
            ? { stream: () => readableStreamToAsyncIterable(readableBody) }
            : {}),
        cancel: async () => {
          if (cancelled) {
            return;
          }
          cancelled = true;
          if (typeof raw.cancel === "function") {
            try {
              await raw.cancel();
            } catch {
              // 隔离自定义 cancel 的同步与异步异常
            }
          } else if (readableBody) {
            await safeCancelReadableBody(readableBody);
          }
        }
      };
    }
  };
}

/**
 * 为任意 `AgentTransportPort` 叠加并发 401 单飞刷新重放中间件（含 `refreshEpoch` 防陈旧请求二次刷新）。
 */
export function withUnauthorizedSingleFlight(
  transport: AgentTransportPort,
  options: UnauthorizedMiddlewareOptions
): AgentTransportPort {
  const refresher = new SingleFlightRefresher(options.onUnauthorized);
  const checkUnauthorized = options.isUnauthorized ?? ((res: AgentTransportResponse) => res.status === 401);

  const wrapped: AgentTransportPort & { [UNAUTHORIZED_SINGLE_FLIGHT_MARK]: true } = {
    [UNAUTHORIZED_SINGLE_FLIGHT_MARK]: true,
    async send(req: AgentTransportRequest): Promise<AgentTransportResponse> {
      const requestEpoch = refresher.epoch;
      let resp = await transport.send(req);
      if (!(await checkUnauthorized(resp))) {
        return resp;
      }
      try {
        await Promise.resolve(resp.cancel?.());
      } catch {
        // 隔离裸 AgentTransportPort 在 401 重放前 cancel 同步抛错或异步拒绝
      }
      if (req.signal?.aborted) {
        throw createAbortError("请求在令牌刷新前已中止");
      }
      try {
        await refresher.refresh(requestEpoch);
      } catch (err) {
        throw new AgentClientError(
          "UNAUTHORIZED_REFRESH_FAILED",
          `令牌刷新失败: ${err instanceof Error ? err.message : String(err)}`,
          { status: resp.status || 401, retryable: false, cause: err }
        );
      }
      if (req.signal?.aborted) {
        throw createAbortError("请求在令牌刷新期间已中止");
      }
      let retryReq: AgentTransportRequest = req;
      if (options.getHeaders) {
        const refreshedHeaders = await options.getHeaders();
        retryReq = {
          ...retryReq,
          headers: mergeHeadersCaseInsensitive(req.headers, refreshedHeaders)
        };
      }
      if (options.resolveRetryRequest) {
        retryReq = await options.resolveRetryRequest(retryReq);
      }
      resp = await transport.send(retryReq);
      return resp;
    }
  };
  return wrapped;
}

/**
 * 将 `AgentTransportPort` 适配为 `CheckpointAdminClient` 使用的 `EvolveAdminTransport`，
 * 使 `AgentClient` 与独立 `CheckpointAdminClient` 可无缝共享同一个 `AgentTransportPort` 实例。
 */
export function adaptTransportPortToEvolveAdmin(
  transport: AgentTransportPort,
  parseError: EnvelopeErrorParser = defaultParseEnvelopeError
): EvolveAdminTransport {
  const requestRaw = async (
    path: string,
    init: RequestInit = {}
  ): Promise<Response | EvolveAdminRawResponse> => {
    const headers = init.headers ? mergeHeadersCaseInsensitive(init.headers) : undefined;
    const req: AgentTransportRequest = {
      url: path,
      method: init.method ?? "GET",
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      ...(init.credentials !== undefined ? { credentials: init.credentials } : {})
    };
    const resp = await transport.send(req);
    return resp.rawResponse ?? resp;
  };

  const requestJson = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const rawResp = await requestRaw(path, init);
    const ok =
      typeof rawResp.ok === "boolean"
        ? rawResp.ok
        : (rawResp.status >= 200 && rawResp.status < 300) || rawResp.status === 304;
    if (!ok) {
      const errText =
        typeof rawResp.text === "function" ? await rawResp.text().catch(() => "") : "";
      const errHeaders = normalizeTransportHeaders(rawResp.headers);
      const parsed = parseError(errText, rawResp.status, errHeaders.get("x-error-code"));
      throw new AgentClientError(parsed.code || "HTTP_ERROR", parsed.message, {
        status: rawResp.status,
        retryable: parsed.retryable
      });
    }
    if (rawResp.status === 204 || rawResp.status === 205 || rawResp.status === 304) {
      return undefined as T;
    }
    if (typeof rawResp.text === "function") {
      const text = await rawResp.text();
      if (text.trim() === "") {
        return undefined as T;
      }
      try {
        return JSON.parse(text) as T;
      } catch (err) {
        throw new AgentClientError(
          "INVALID_JSON_RESPONSE",
          `响应体 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
          { status: rawResp.status, retryable: false, cause: err }
        );
      }
    }
    if (typeof rawResp.json === "function") {
      return (await rawResp.json()) as T;
    }
    return undefined as T;
  };

  return { requestJson, requestRaw };
}
