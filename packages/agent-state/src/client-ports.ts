import type {
  ActiveRunResponse,
  ConversationDetailParams,
  ConversationDetailResponse,
  ConversationSummary,
  CreateConversationRequest,
  SeqCheckpointStore,
  StartTurnRequest,
  StartTurnResponse,
  StreamRunOptions
} from "@tidaltolabs/agent-client";
import type { AsyncTaskRecord } from "@tidaltolabs/agent-protocol";

/**
 * `TurnController` 所需的最小结构化客户端接口（与 `AgentClient` 100% 兼容）。
 */
export interface TurnClientPort {
  streamRun(runId: string, options?: StreamRunOptions): Promise<number>;
  resumeConversation(
    conversationUid: string,
    options?: Omit<StreamRunOptions, "conversationUid">
  ): Promise<string | null>;
}

/**
 * `ConversationSessionController` 所需的最小结构化客户端接口（与 `AgentClient` 100% 兼容）。
 */
export interface ConversationSessionClientPort {
  readonly seqStore: Pick<SeqCheckpointStore, "getConversationRun" | "clearConversationRun">;
  listConversations(params?: {
    mode?: string;
    groupName?: string;
    limit?: number;
    offset?: number;
  }): Promise<ConversationSummary[]>;
  createConversation(req?: CreateConversationRequest): Promise<ConversationSummary>;
  deleteConversation(conversationUid: string): Promise<{ deleted: boolean }>;
  getConversationDetail(
    conversationUid: string,
    params?: ConversationDetailParams
  ): Promise<ConversationDetailResponse>;
  getActiveRun(conversationUid: string): Promise<ActiveRunResponse>;
  startTurn(req: StartTurnRequest): Promise<StartTurnResponse>;
  streamTurnDirect(
    req: StartTurnRequest,
    options?: StreamRunOptions & {
      pathname?: string;
      headers?: HeadersInit;
      credentials?: RequestCredentials;
    }
  ): Promise<number>;
  streamRun(runId: string, options?: StreamRunOptions): Promise<number>;
  cancelRun(runId: string): Promise<{ cancelled: boolean }>;
}

/**
 * `TaskBoardController` 所需的最小结构化客户端接口（与 `AgentClient` 100% 兼容）。
 */
export interface TaskBoardClientPort {
  listTasks(params?: { conversationUid?: string }): Promise<AsyncTaskRecord[]>;
  cancelTask(taskUid: string): Promise<{ cancelled: boolean }>;
}
