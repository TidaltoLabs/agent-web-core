import type {
  CanonicalMessage,
  HitlAction,
  HitlResolution
} from "@tidaltolabs/agent-protocol";
import type { SeqCheckpointStore } from "./seq-store.js";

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
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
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
    if (typeof Headers !== "undefined" && src instanceof Headers) {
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
  const entries = Object.entries(params).filter(
    ([, v]) => v !== undefined && v !== null && v !== ""
  );
  if (entries.length === 0) {
    return pathname;
  }
  let qs: string;
  if (typeof URLSearchParams !== "undefined") {
    const search = new URLSearchParams();
    for (const [k, v] of entries) {
      search.set(k, String(v));
    }
    qs = search.toString();
  } else {
    qs = entries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
  }
  return pathname.includes("?") ? `${pathname}&${qs}` : `${pathname}?${qs}`;
}
