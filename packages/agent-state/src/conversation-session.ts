import type {
  ConversationDetailParams,
  ConversationSummary,
  CreateConversationRequest,
  HitlResolution,
  StreamReconnectEvent
} from "@tidaltolabs/agent-client";
import type { CanonicalMessage, SseEventFrame } from "@tidaltolabs/agent-protocol";
import type { ConversationSessionClientPort } from "./client-ports.js";
import {
  findLatestAssistantTurnView,
  isAbortError,
  normalizeConversationTurns,
  resolveHitlFallbackMessage,
  type SessionTurnItem
} from "./conversation-hydrate.js";
import {
  appendLocalAssistantTurnIfNeeded,
  syncShadowAheadUiFields
} from "./conversation-session-helpers.js";
import {
  executeResumeIfActive,
  executeSelectConversation,
  executeSendMessage,
  type ConversationSessionStreamHost
} from "./conversation-session-stream.js";
import {
  DEFAULT_SESSION_MESSAGES,
  type ConversationSessionListener,
  type ConversationSessionMessages,
  type ConversationSessionOptions,
  type ConversationSessionState,
  type ListConversationsParams,
  type ResumeIfActiveOptions,
  type SendMessageOptions
} from "./conversation-session-types.js";
import { createFrameBatcher, type FrameBatcher, type FrameBatcherOptions } from "./frame-batcher.js";
import type { TaskBoardController } from "./task-board.js";
import { TurnController, type SubscribeOptions } from "./turn-controller.js";
import { reduceTurnFrame, type TurnViewState } from "./turn-reducer.js";

export { normalizeConversationTurns, type SessionTurnItem } from "./conversation-hydrate.js";
export type {
  ConversationSessionListener,
  ConversationSessionMessages,
  ConversationSessionOptions,
  ConversationSessionState,
  ListConversationsParams,
  ResumeIfActiveOptions,
  SendMessageOptions
} from "./conversation-session-types.js";

/**
 * 跨框架无头多轮会话编排器：
 * 统一管理会话目录加载、删除、历史快照水合（预留游标分页参数）、页面刷新探测续流、
 * 消息发送、HITL 提交与中止（含 `startTurn` 在途取消防孤儿 Run 竞态保护）。
 */
export class ConversationSessionController {
  private readonly client: ConversationSessionClientPort;
  private readonly taskBoard?: TaskBoardController;
  private readonly batchFrames: boolean;
  private readonly frameBatcherOptions?: FrameBatcherOptions;
  private conversationsEnabled: boolean;
  private readonly messages: Required<ConversationSessionMessages>;
  private readonly externalOnFrame?: (frame: SseEventFrame, state: TurnViewState) => void;
  private readonly externalOnReconnect?: (info: StreamReconnectEvent) => void;
  public readonly turnController = new TurnController();
  private latestReducedTurn: TurnViewState;
  private batcher: FrameBatcher | null = null;
  private abortController: AbortController | null = null;
  private opEpoch = 0;
  private listEpoch = 0;
  /** 按 opEpoch 集合记录尚未返回 runId 就已取消的在途请求，防止连续「取消 → 再发」覆盖丢取消。 */
  private readonly pendingCancelEpochs = new Set<number>();
  private syncingTurn = false;
  private runInFlight = false;
  private disposed = false;
  private readonly listeners = new Set<ConversationSessionListener>();
  private unsubTurn: (() => void) | null = null;
  private state: ConversationSessionState;
  private readonly streamHost: ConversationSessionStreamHost;

  constructor(options: ConversationSessionOptions) {
    this.client = options.client;
    this.taskBoard = options.taskBoard;
    this.batchFrames = options.batchFrames ?? false;
    this.frameBatcherOptions = options.frameBatcherOptions;
    this.conversationsEnabled = options.conversationsEnabled ?? true;
    this.messages = {
      cancelReason: options.messages?.cancelReason ?? DEFAULT_SESSION_MESSAGES.cancelReason,
      hitlFallbackMessage:
        options.messages?.hitlFallbackMessage ?? DEFAULT_SESSION_MESSAGES.hitlFallbackMessage,
      conversationsDisabledError:
        options.messages?.conversationsDisabledError ??
        DEFAULT_SESSION_MESSAGES.conversationsDisabledError
    };
    this.externalOnFrame = options.onFrame;
    this.externalOnReconnect = options.onReconnect;
    this.latestReducedTurn = this.turnController.getState();
    this.state = {
      conversations: [],
      currentConversationUid: null,
      currentConversation: null,
      mode: options.defaultMode ?? "default",
      turns: [],
      activeTurn: this.latestReducedTurn,
      activeRunId: null,
      streaming: false,
      loadingConversations: false,
      loadingMessages: false,
      error: null
    };
    this.streamHost = this.buildStreamHost();
    this.unsubTurn = this.turnController.subscribe((turnState) => {
      if (this.syncingTurn || this.disposed) return;
      const hasPendingBatch = Boolean(this.batcher?.hasPending?.());
      const isShadowAhead =
        hasPendingBatch ||
        (this.latestReducedTurn.runId !== null &&
          this.latestReducedTurn.runId === turnState.runId &&
          this.latestReducedTurn.lastSeq > turnState.lastSeq);
      if (isShadowAhead) {
        this.latestReducedTurn = syncShadowAheadUiFields(this.latestReducedTurn, turnState);
        this.patchState({ activeTurn: turnState });
        return;
      }
      this.latestReducedTurn = turnState;
      const patch: { activeTurn: TurnViewState; streaming?: boolean; activeRunId?: string | null } =
        { activeTurn: turnState };
      if (this.runInFlight) {
        if (turnState.status === "streaming" && turnState.runId) patch.activeRunId = turnState.runId;
      } else if (turnState.status === "streaming") {
        patch.streaming = true;
        if (turnState.runId) patch.activeRunId = turnState.runId;
      } else if (this.state.streaming) {
        patch.streaming = false;
        patch.activeRunId = null;
      }
      this.patchState(patch);
    });
  }

  private buildStreamHost(): ConversationSessionStreamHost {
    return {
      client: this.client,
      taskBoard: this.taskBoard,
      turnController: this.turnController,
      externalOnReconnect: this.externalOnReconnect,
      pendingCancelEpochs: this.pendingCancelEpochs,
      getState: () => this.state,
      isDisposed: () => this.disposed,
      isConversationsEnabled: () => this.conversationsEnabled,
      nextOpEpoch: () => {
        this.opEpoch += 1;
        return this.opEpoch;
      },
      isStale: (epoch, ac) => this.isStale(epoch, ac),
      setAbortController: (ac) => {
        this.abortController = ac;
      },
      clearAbortController: (ac) => {
        if (ac && this.abortController === ac) this.abortController = null;
      },
      setRunInFlight: (value) => {
        this.runInFlight = value;
      },
      patchState: (patch) => this.patchState(patch),
      withSyncingTurn: (fn) => this.withSyncingTurn(fn),
      syncTurnFromHistory: (turns) => this.syncTurnFromHistory(turns),
      cancelStreamHandle: () => this.cancelStreamHandle(),
      flushBatcher: () => {
        this.batcher?.flush();
      },
      cancelBatcherAndSyncShadow: () => {
        this.batcher?.cancel();
        this.latestReducedTurn = this.turnController.getState();
      },
      handleIncomingFrame: this.handleIncomingFrame,
      dispatchDeferredCancel: (runId, epoch) => this.dispatchDeferredCancel(runId, epoch),
      handleStreamFailure: (err, ac, loadingMessages) =>
        this.handleStreamFailure(err, ac, loadingMessages),
      finishStreamWithoutDetail: (ac, resolvedCid) =>
        this.finishStreamWithoutDetail(ac, resolvedCid),
      finishRefreshedStream: (ac, refreshed) => this.finishRefreshedStream(ac, refreshed)
    };
  }

  getState = (): ConversationSessionState => this.state;

  subscribe = (listener: ConversationSessionListener, options?: SubscribeOptions): (() => void) => {
    this.listeners.add(listener);
    if (options?.immediate) listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private patchState(patch: Partial<ConversationSessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private withSyncingTurn(fn: () => void): void {
    const prev = this.syncingTurn;
    this.syncingTurn = true;
    try {
      fn();
    } finally {
      this.syncingTurn = prev;
    }
    this.latestReducedTurn = this.turnController.getState();
  }

  private syncTurnFromHistory(turns: readonly SessionTurnItem[]): void {
    const latest = findLatestAssistantTurnView(turns);
    this.withSyncingTurn(() =>
      latest ? this.turnController.loadState(latest) : this.turnController.reset()
    );
  }

  setMode(mode: string): void {
    if (mode && mode !== this.state.mode) this.patchState({ mode });
  }

  /**
   * 动态切换服务端会话详情持久化端点开关（用于无表模式或运行时特性探测结果回写）。
   */
  setConversationsEnabled(enabled: boolean): void {
    this.conversationsEnabled = enabled;
  }

  private isStale(epoch: number, ac?: AbortController | null): boolean {
    return Boolean(ac?.signal.aborted) || this.disposed || epoch !== this.opEpoch;
  }

  private dispatchDeferredCancel(runId: string, epoch: number): void {
    if (!this.pendingCancelEpochs.delete(epoch)) return;
    void this.client.cancelRun(runId).catch((err) => {
      if (!this.disposed) this.patchState({ error: err instanceof Error ? err.message : String(err) });
    });
  }

  private handleStreamFailure(err: unknown, ac: AbortController | null, loadingMessages = false): void {
    this.batcher?.cancel();
    this.latestReducedTurn = this.turnController.getState();
    if (ac && this.abortController === ac) this.abortController = null;
    this.runInFlight = false;
    const base = {
      ...(loadingMessages ? { loadingMessages: false } : {}),
      streaming: false,
      activeRunId: null
    };
    if (isAbortError(err)) {
      this.patchState(base);
      return;
    }
    this.patchState({ ...base, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }

  private handleIncomingFrame = (frame: SseEventFrame): void => {
    if (this.disposed) return;
    let convCid = this.state.currentConversationUid;
    if (
      frame.event === "run_started" &&
      frame.payload.conversationUid &&
      frame.payload.conversationUid !== convCid
    ) {
      convCid = frame.payload.conversationUid;
      this.patchState({ currentConversationUid: convCid });
      this.taskBoard?.bindConversation(convCid);
    }
    this.taskBoard?.applyFrame(frame, convCid ?? undefined);
    if (this.batchFrames) {
      if (!this.batcher) {
        this.batcher = createFrameBatcher((batch) => {
          if (!this.disposed) this.turnController.applyFrames(batch);
        }, this.frameBatcherOptions);
      }
      this.latestReducedTurn = reduceTurnFrame(this.latestReducedTurn, frame);
      this.batcher.push(frame);
    } else {
      this.turnController.applyFrame(frame);
      this.latestReducedTurn = this.turnController.getState();
    }
    this.externalOnFrame?.(frame, this.latestReducedTurn);
  };

  private finishStreamWithoutDetail(ac: AbortController, resolvedCid: string): void {
    if (this.abortController === ac) this.abortController = null;
    this.runInFlight = false;
    const activeTurn = this.turnController.getState();
    const nextTurns = appendLocalAssistantTurnIfNeeded(this.state.turns, activeTurn);
    this.patchState({
      ...(resolvedCid ? { currentConversationUid: resolvedCid } : {}),
      turns: nextTurns,
      activeTurn,
      streaming: false,
      activeRunId: null
    });
  }

  private finishRefreshedStream(
    ac: AbortController,
    refreshed: { conversation: ConversationSummary; messages: readonly CanonicalMessage[] }
  ): void {
    const refreshedTurns = normalizeConversationTurns(refreshed.messages);
    if (this.abortController === ac) this.abortController = null;
    this.runInFlight = false;
    this.syncTurnFromHistory(refreshedTurns);
    this.taskBoard?.bindConversation(refreshed.conversation.conversationUid);
    this.patchState({
      currentConversationUid: refreshed.conversation.conversationUid,
      currentConversation: refreshed.conversation,
      turns: refreshedTurns,
      activeTurn: this.turnController.getState(),
      streaming: false,
      activeRunId: null
    });
  }

  async loadConversations(params?: ListConversationsParams): Promise<ConversationSummary[]> {
    if (this.disposed || !this.conversationsEnabled) return [];
    const epoch = ++this.listEpoch;
    this.patchState({ loadingConversations: true, error: null });
    try {
      const list = await this.client.listConversations(params);
      if (this.disposed || epoch !== this.listEpoch) return list;
      this.patchState({ conversations: list, loadingConversations: false });
      return list;
    } catch (err) {
      if (!this.disposed && epoch === this.listEpoch) {
        this.patchState({
          loadingConversations: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      throw err;
    }
  }

  async createConversation(req: CreateConversationRequest = {}): Promise<ConversationSummary> {
    if (!this.conversationsEnabled) {
      throw new Error(this.messages.conversationsDisabledError);
    }
    const epoch = ++this.opEpoch;
    this.cancelStreamHandle();
    const created = await this.client.createConversation({
      mode: req.mode ?? this.state.mode,
      title: req.title,
      groupName: req.groupName,
      conversationUid: req.conversationUid,
      metadata: req.metadata
    });
    if (this.isStale(epoch)) return created;
    this.withSyncingTurn(() => this.turnController.reset());
    this.taskBoard?.bindConversation(created.conversationUid);
    this.patchState({
      conversations: [
        created,
        ...this.state.conversations.filter((c) => c.conversationUid !== created.conversationUid)
      ],
      currentConversationUid: created.conversationUid,
      currentConversation: created,
      mode: created.mode || this.state.mode,
      turns: [],
      activeTurn: this.turnController.getState(),
      activeRunId: null,
      streaming: false,
      error: null
    });
    return created;
  }

  async deleteConversation(conversationUid: string): Promise<boolean> {
    if (!this.conversationsEnabled) return false;
    const res = await this.client.deleteConversation(conversationUid);
    if (this.disposed || !res.deleted) return res.deleted;
    const nextConvs = this.state.conversations.filter((c) => c.conversationUid !== conversationUid);
    if (this.state.currentConversationUid !== conversationUid) {
      this.patchState({ conversations: nextConvs });
      return res.deleted;
    }
    this.opEpoch += 1;
    this.cancelStreamHandle();
    this.withSyncingTurn(() => this.turnController.reset());
    this.taskBoard?.bindConversation(null);
    this.patchState({
      conversations: nextConvs,
      currentConversationUid: null,
      currentConversation: null,
      turns: [],
      activeTurn: this.turnController.getState(),
      activeRunId: null,
      streaming: false,
      error: null
    });
    return res.deleted;
  }

  /**
   * 选中会话并水合历史轮次（支持可选 `beforeSeq`/`afterSeq`/`limit` 游标分页参数，兼容无参调用）。
   */
  async selectConversation(
    conversationUid: string,
    params?: ConversationDetailParams
  ): Promise<void> {
    return executeSelectConversation(this.streamHost, conversationUid, params);
  }

  /**
   * 探测指定或当前会话是否存在活跃运行并自动接续；
   * 若 Run 在探测瞬间刚结束（先前为流式或存在本地检查点），自动回刷最新会话详情防止停留旧态。
   */
  async resumeIfActive(
    conversationUid?: string,
    options: ResumeIfActiveOptions = {}
  ): Promise<string | null> {
    return executeResumeIfActive(this.streamHost, conversationUid, options);
  }

  async sendMessage(message: string, options: SendMessageOptions = {}): Promise<string> {
    return executeSendMessage(this.streamHost, message, options);
  }

  async submitHitl(resolution: HitlResolution, message?: string): Promise<string> {
    return this.sendMessage(
      message ?? resolveHitlFallbackMessage(resolution, this.messages.hitlFallbackMessage),
      { hitlResolution: resolution }
    );
  }

  async cancelActiveRun(): Promise<boolean> {
    const activeEpoch = this.opEpoch;
    this.opEpoch += 1;
    let runId: string | null = null;
    const wasInFlight = this.runInFlight || this.state.streaming;
    this.withSyncingTurn(() => {
      this.batcher?.flush();
      runId = this.state.activeRunId ?? (wasInFlight ? this.turnController.getState().runId : null);
      this.runInFlight = false;
      this.cancelStreamHandle();
      this.turnController.markCancelled(this.messages.cancelReason);
    });
    this.patchState({
      activeTurn: this.turnController.getState(),
      streaming: false,
      activeRunId: null
    });
    if (!runId) {
      if (wasInFlight) this.pendingCancelEpochs.add(activeEpoch);
      return false;
    }
    this.pendingCancelEpochs.delete(activeEpoch);
    try {
      const res = await this.client.cancelRun(runId);
      return res.cancelled;
    } catch (err) {
      if (!this.disposed) this.patchState({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  private cancelStreamHandle(): void {
    this.runInFlight = false;
    this.batcher?.cancel();
    this.latestReducedTurn = this.turnController.getState();
    this.abortController?.abort();
    this.abortController = null;
  }

  dispose(): void {
    this.disposed = true;
    this.opEpoch += 1;
    this.listEpoch += 1;
    this.pendingCancelEpochs.clear();
    this.cancelStreamHandle();
    this.unsubTurn?.();
    this.unsubTurn = null;
    this.listeners.clear();
  }
}
