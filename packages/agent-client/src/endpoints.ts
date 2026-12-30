import type {
  CanonicalMessage,
  HitlAction,
  HitlResolution
} from "@tidaltolabs/agent-protocol";
import type { SeqCheckpointStore } from "./seq-store.js";
import type {
  AgentTransportPort,
  AgentTransportResponse,
  EnvelopeErrorParser
} from "./transport-port.js";

export type JsonRecord = Record<string, unknown>;
export type { HitlAction, HitlResolution };

export interface StartTurnBaseRequest {
  readonly message: string;
  readonly mode?: string;
  readonly conversationUid?: string;
  readonly hitlResolution?: HitlResolution;
  readonly metadata?: Readonly<JsonRecord>;
}

export interface StartTurnRequest extends StartTurnBaseRequest {
  /** 允许宿主按业务协议透传额外请求字段 */
  readonly [key: string]: unknown;
}

export interface StartTurnResponse {
  readonly conversationUid: string;
  readonly runId: string;
}

export interface ActiveRunResponse {
  readonly activeRunId: string | null;
  readonly lastSeq?: number;
}

export interface ConversationSummary {
  readonly conversationUid: string;
  readonly userId: string | number;
  readonly principal?: string | null;
  readonly mode: string;
  readonly title: string;
  readonly groupName?: string | null;
  readonly rollingSummary?: string | null;
  readonly messageCount: number;
  readonly metadata?: Readonly<JsonRecord>;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
}

export interface CreateConversationRequest {
  readonly conversationUid?: string;
  readonly mode?: string;
  readonly title?: string;
  readonly groupName?: string;
  readonly metadata?: Readonly<JsonRecord>;
}

export interface UpdateConversationRequest {
  readonly title?: string;
  readonly groupName?: string;
  readonly rollingSummary?: string;
  readonly metadata?: Readonly<JsonRecord>;
}

/** 长会话历史详情游标分页查询参数（均可选，向后兼容无参调用）。 */
export interface ConversationDetailParams {
  readonly beforeSeq?: number;
  readonly afterSeq?: number;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface ConversationDetailResponse {
  readonly conversation: ConversationSummary;
  readonly messages: readonly CanonicalMessage[];
  readonly activeRunId?: string | null;
}

export interface ModeCapabilityItem {
  readonly name: string;
  readonly description?: string;
  readonly maxSteps?: number;
  readonly [k: string]: unknown;
}

export interface PluginCapabilityItem {
  readonly name: string;
  readonly version?: string;
  readonly [k: string]: unknown;
}

export interface CapabilitiesResponse {
  readonly modes: readonly ModeCapabilityItem[];
  readonly capabilities?: readonly PluginCapabilityItem[];
  readonly features?: {
    readonly conversations?: boolean;
    readonly [k: string]: boolean | unknown;
  };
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
  onFrame?: (frame: import("@tidaltolabs/agent-protocol").SseEventFrame) => void;
  onReconnect?: (info: StreamReconnectEvent) => void;
}

export interface RequestControlOptions {
  /** 可选请求中止信号，透传至底层 fetch。 */
  signal?: AbortSignal;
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
  /** 可选 Checkpoint 管理与演进可观测端点（需服务端开启 `include_evolve_admin`）。 */
  checkpoints: string;
  checkpointDetail: (checkpointId: string) => string;
  checkpointInspection: (checkpointId: string) => string;
  checkpointDownload: (checkpointId: string) => string;
  checkpointReview: (checkpointId: string) => string;
  routing: string;
  evolveRuns: string;
  evolveRunTrigger: string;
  evolveRunCancel: (evolveRunId: string) => string;
}

export interface AgentClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** 平台无关传输端口（优先级高于 `fetchImpl`；传入后不再要求宿主存在全局 `fetch`）。 */
  transport?: AgentTransportPort;
  /** 可外置的未授权响应判定钩子（默认 `res.status === 401`）。 */
  isUnauthorized?: (response: AgentTransportResponse) => boolean | Promise<boolean>;
  /** 可外置的错误体解析钩子（默认兼容 `{ code, message }` / `detail` 信封）。 */
  parseError?: EnvelopeErrorParser;
  getHeaders?: () =>
    | Record<string, string | undefined>
    | Promise<Record<string, string | undefined>>;
  onUnauthorized?: () => Promise<void> | void;
  /** 全局 fetch credentials 策略（如 "include" / "same-origin"），并在断线续流请求中自动透传 */
  credentials?: RequestCredentials;
  /** 企业宿主响应信封解包钩子（如解包 `{ code: 0, message, data }`；允许抛 `AgentClientError`） */
  readonly unwrapResponse?: (raw: unknown, response: Response) => unknown;
  /** 自定义 REST/SSE 路径端点覆写表 */
  endpoints?: Partial<AgentClientEndpoints>;
  seqStore?: SeqCheckpointStore;
  maxRetries?: number;
  initialBackoffMs?: number;
  /** 重连指数退避上限毫秒数（默认 30_000）。 */
  maxBackoffMs?: number;
  /** 是否启用 Equal jitter 退避抖动防惊群（默认 true）。 */
  jitter?: boolean;
  /** 单次流消费的全局累计重连预算上限（默认 20；防止每吐 1 帧就断流的故障代理无限重连）。 */
  maxTotalReconnects?: number;
  /** 单个未闭合 SSE 缓冲区最大 UTF-8 字节数（默认 4 MiB；<= 0 表示不限制）。 */
  maxBufferBytes?: number;
  /** `submitHitl` 缺少自定义文本与选项时的默认兜底用户消息（默认 `"确认提交"`，支持多语言宿主覆写）。 */
  defaultHitlSubmitMessage?: string;
}

export const DEFAULT_ENDPOINTS: AgentClientEndpoints = {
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
  artifact: (artifactUid) => `/artifacts/${encodeURIComponent(artifactUid)}`,
  checkpoints: "/checkpoints",
  checkpointDetail: (checkpointId) => `/checkpoints/${encodeURIComponent(checkpointId)}`,
  checkpointInspection: (checkpointId) => `/checkpoints/${encodeURIComponent(checkpointId)}/inspection`,
  checkpointDownload: (checkpointId) => `/checkpoints/${encodeURIComponent(checkpointId)}/download`,
  checkpointReview: (checkpointId) => `/checkpoints/${encodeURIComponent(checkpointId)}/review`,
  routing: "/routing",
  evolveRuns: "/evolve/runs",
  evolveRunTrigger: "/evolve/runs",
  evolveRunCancel: (evolveRunId) => `/evolve/runs/${encodeURIComponent(evolveRunId)}/cancel`
};

const FORBIDDEN_HEADER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isHeadersLike(
  src: object
): src is {
  get: (name: string) => string | null;
  forEach: (callback: (value: string, key: string) => void) => void;
} {
  if (typeof Headers !== "undefined" && src instanceof Headers) {
    return true;
  }
  if (src instanceof Map) {
    return false;
  }
  return (
    typeof (src as { get?: unknown }).get === "function" &&
    typeof (src as { forEach?: unknown }).forEach === "function"
  );
}

/**
 * 按小写键名进行 O(n) 大小写不敏感合并，并保留最后一次写入的原始键名大小写：
 * - 自动拦截 `__proto__`/`constructor`/`prototype` 并跳过 `undefined` 值，防止原型污染；
 * - 通过鸭子类型识别 `Headers` 以兼容跨 realm 实例；
 * - 同一二维数组内的同名多值头按 `", "` 逗号拼接对齐原生 `Headers`，不同 source 之间仍为后者覆盖前者。
 */
export function mergeHeadersCaseInsensitive(
  ...sources: Array<HeadersInit | Record<string, string | undefined> | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerToKey = new Map<string, string>();
  const put = (key: string, value: string | undefined): void => {
    const lower = key.toLowerCase();
    if (FORBIDDEN_HEADER_KEYS.has(lower) || value === undefined) {
      return;
    }
    const prevKey = lowerToKey.get(lower);
    if (prevKey !== undefined && prevKey !== key) {
      delete out[prevKey];
    }
    lowerToKey.set(lower, key);
    out[key] = value;
  };
  const append = (key: string, value: string | undefined): void => {
    const lower = key.toLowerCase();
    if (FORBIDDEN_HEADER_KEYS.has(lower) || value === undefined) {
      return;
    }
    const prevKey = lowerToKey.get(lower);
    if (prevKey !== undefined) {
      const merged = `${out[prevKey]}, ${value}`;
      if (prevKey !== key) {
        delete out[prevKey];
      }
      lowerToKey.set(lower, key);
      out[key] = merged;
      return;
    }
    put(key, value);
  };
  for (const src of sources) {
    if (!src || typeof src !== "object") {
      continue;
    }
    if (isHeadersLike(src)) {
      src.forEach((value, key) => put(key, value));
    } else if (Array.isArray(src)) {
      const seenInSource = new Set<string>();
      for (const pair of src) {
        if (!Array.isArray(pair) || pair.length < 2) {
          continue;
        }
        const [key, value] = pair;
        if (typeof key !== "string") {
          continue;
        }
        const lower = key.toLowerCase();
        if (seenInSource.has(lower)) {
          append(key, value);
        } else {
          if (value !== undefined) {
            seenInSource.add(lower);
          }
          put(key, value);
        }
      }
    } else {
      for (const [key, value] of Object.entries(src)) {
        put(key, value);
      }
    }
  }
  return out;
}

function encodeQueryRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * 将普通参数对象拼接为 URL 查询字符串：
 * - 自动忽略 `undefined` / `null` / 空串 / 空数组；
 * - 数组参数按重复键展开；
 * - 先剥离并在末尾还原 `#fragment`；
 * - 有/无 `URLSearchParams` 统一采用一致的 RFC 3986 编码格式。
 */
export function appendQuery(
  pathname: string,
  params?: Readonly<{ [K in string]?: string | number | boolean | readonly unknown[] | undefined | null }> | object
): string {
  if (!params) {
    return pathname;
  }
  const pairs: Array<[string, string]> = [];
  for (const [key, rawValue] of Object.entries(params)) {
    if (rawValue === undefined || rawValue === null || rawValue === "") {
      continue;
    }
    if (Array.isArray(rawValue)) {
      for (const item of rawValue) {
        if (item !== undefined && item !== null && item !== "") {
          pairs.push([key, String(item)]);
        }
      }
      continue;
    }
    pairs.push([key, String(rawValue)]);
  }
  if (pairs.length === 0) {
    return pathname;
  }
  const qs = pairs.map(([k, v]) => `${encodeQueryRfc3986(k)}=${encodeQueryRfc3986(v)}`).join("&");
  const hashIndex = pathname.indexOf("#");
  const base = hashIndex === -1 ? pathname : pathname.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : pathname.slice(hashIndex);
  const joined = base.includes("?") ? `${base}&${qs}` : `${base}?${qs}`;
  return `${joined}${fragment}`;
}
