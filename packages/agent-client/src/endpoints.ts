import type {
  CanonicalMessage,
  HitlAction,
  HitlResolution
} from "@tidaltolabs/agent-protocol";
import type { SeqCheckpointStore } from "./seq-store.js";

export type JsonRecord = Record<string, unknown>;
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

/** 长会话历史详情游标分页查询参数（均可选，向后兼容无参调用）。 */
export interface ConversationDetailParams {
  beforeSeq?: number;
  afterSeq?: number;
  limit?: number;
  signal?: AbortSignal;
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
  /** 重连指数退避上限毫秒数（默认 30_000）。 */
  maxBackoffMs?: number;
  /** 是否启用 Equal jitter 退避抖动防惊群（默认 true）。 */
  jitter?: boolean;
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
  artifact: (artifactUid) => `/artifacts/${encodeURIComponent(artifactUid)}`
};

/**
 * 按小写键名进行 O(n) 大小写不敏感合并，并保留最后一次写入的原始键名大小写。
 * 注意：对于二维数组中的同名多值键采用后写覆盖语义（非 Fetch 的逗号拼接）。
 */
export function mergeHeadersCaseInsensitive(
  ...sources: Array<HeadersInit | undefined>
): Record<string, string> {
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

/**
 * 将普通参数对象拼接为 URL 查询字符串（自动忽略 `undefined`/`null`/空串）。
 */
export function appendQuery(
  pathname: string,
  params?: Readonly<{ [K in string]?: string | number | undefined | null }> | object
): string {
  if (!params) {
    return pathname;
  }
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      search.set(k, String(v));
    }
  }
  const qs = search.toString();
  if (!qs) {
    return pathname;
  }
  return pathname.includes("?") ? `${pathname}&${qs}` : `${pathname}?${qs}`;
}
