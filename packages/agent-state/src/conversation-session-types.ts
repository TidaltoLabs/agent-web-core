import type {
  ConversationSummary,
  HitlResolution,
  StreamReconnectEvent
} from "@tidaltolabs/agent-client";
import type { SseEventFrame } from "@tidaltolabs/agent-protocol";
import type { ConversationSessionClientPort } from "./client-ports.js";
import type { SessionTurnItem } from "./conversation-hydrate.js";
import type { FrameBatcherOptions } from "./frame-batcher.js";
import type { TaskBoardController } from "./task-board.js";
import type { TurnViewState } from "./turn-reducer.js";

/**
 * 多轮会话编排器对外暴露的不可变视图状态快照。
 */
export interface ConversationSessionState {
  readonly conversations: readonly ConversationSummary[];
  readonly currentConversationUid: string | null;
  readonly currentConversation: ConversationSummary | null;
  readonly mode: string;
  readonly turns: readonly SessionTurnItem[];
  readonly activeTurn: TurnViewState;
  readonly activeRunId: string | null;
  readonly streaming: boolean;
  readonly loadingConversations: boolean;
  readonly loadingMessages: boolean;
  readonly error: string | null;
}

/**
 * 会话状态订阅监听器签名。
 */
export type ConversationSessionListener = (state: ConversationSessionState) => void;

/**
 * `ConversationSessionController` 可选本地化默认文案覆写表（缺省保持简体中文以 100% 兼容 1.x）。
 */
export interface ConversationSessionMessages {
  /** 主动取消在途运行时的默认说明（默认 `"用户取消运行"`）。 */
  readonly cancelReason?: string;
  /** HITL 提交缺少自定义文本与选项时的兜底用户消息（默认 `"确认提交"`）。 */
  readonly hitlFallbackMessage?: string;
  /** `conversationsEnabled=false` 时调用 `createConversation` 抛出的错误文案。 */
  readonly conversationsDisabledError?: string;
}

/**
 * 默认简体中文会话提示文案。
 */
export const DEFAULT_SESSION_MESSAGES: Required<ConversationSessionMessages> = {
  cancelReason: "用户取消运行",
  hitlFallbackMessage: "确认提交",
  conversationsDisabledError: "当前运行模式未启用会话存储（conversationsEnabled=false）"
};

/**
 * 构造 `ConversationSessionController` 的配置选项。
 */
export interface ConversationSessionOptions {
  /** 最小结构化会话客户端接口（100% 兼容 `AgentClient` 实例）。 */
  client: ConversationSessionClientPort;
  defaultMode?: string;
  taskBoard?: TaskBoardController;
  batchFrames?: boolean;
  /** 可选合帧器配置（在 `batchFrames: true` 时透传至 `createFrameBatcher`）。 */
  readonly frameBatcherOptions?: FrameBatcherOptions;
  /** 服务端是否启用会话持久化查询端点（默认 `true`；设为 `false` 时流结束后跳过 `getConversationDetail` 并保留流式结果）。 */
  conversationsEnabled?: boolean;
  /** 可选默认文案覆写表（多语言宿主可按需覆盖取消原因与 HITL 兜底文案）。 */
  messages?: ConversationSessionMessages;
  /** 实时帧回调；第二个参数始终为包含本帧的最新归约后 `TurnViewState`（兼容 `batchFrames: true`）。 */
  onFrame?: (frame: SseEventFrame, state: TurnViewState) => void;
  onReconnect?: (info: StreamReconnectEvent) => void;
}

/**
 * 列出历史会话的可选过滤与分页参数。
 */
export interface ListConversationsParams {
  mode?: string;
  groupName?: string;
  limit?: number;
  offset?: number;
}

/**
 * 发送消息的可选参数。
 */
export interface SendMessageOptions {
  mode?: string;
  conversationUid?: string;
  hitlResolution?: HitlResolution;
  metadata?: Record<string, unknown>;
  directStream?: boolean;
  directPathname?: string;
}

/**
 * 探测续流可选参数。
 */
export interface ResumeIfActiveOptions {
  afterSeq?: number;
}

/**
 * 判断异常对象是否表示 HTTP 404 Not Found。
 */
export function isNotFoundHttpError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "status" in err &&
    (err as { status?: unknown }).status === 404
  );
}
