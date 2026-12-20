import type {
  AgentClient,
  ConversationDetailParams,
  ConversationDetailResponse,
  ConversationSummary,
  CreateConversationRequest,
  HitlResolution,
  StartTurnRequest,
  StreamReconnectEvent
} from "@tidaltolabs/agent-client";
import type { CanonicalMessage, SseEventFrame } from "@tidaltolabs/agent-protocol";
import {
  findLatestAssistantTurnView,
  isAbortError,
  normalizeConversationTurns,
  resolveHitlFallbackMessage,
  type SessionTurnItem
} from "./conversation-hydrate.js";
import { createFrameBatcher, type FrameBatcher } from "./frame-batcher.js";
import type { TaskBoardController } from "./task-board.js";
import { TurnController, type SubscribeOptions } from "./turn-controller.js";
import { createInitialTurnState, reduceTurnFrame, type TurnViewState } from "./turn-reducer.js";

export { normalizeConversationTurns, type SessionTurnItem } from "./conversation-hydrate.js";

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

const DEFAULT_SESSION_MESSAGES: Required<ConversationSessionMessages> = {
  cancelReason: "用户取消运行",
  hitlFallbackMessage: "确认提交",
  conversationsDisabledError: "当前运行模式未启用会话存储（conversationsEnabled=false）"
};

export interface ConversationSessionOptions {
  client: AgentClient;
  defaultMode?: string;
  taskBoard?: TaskBoardController;
  batchFrames?: boolean;
  /** 服务端是否启用会话持久化查询端点（默认 `true`；设为 `false` 时流结束后跳过 `getConversationDetail` 并保留流式结果）。 */
  conversationsEnabled?: boolean;
  /** 可选默认文案覆写表（多语言宿主可按需覆盖取消原因与 HITL 兜底文案）。 */
  messages?: ConversationSessionMessages;
  /** 实时帧回调；第二个参数始终为包含本帧的最新归约后 `TurnViewState`（兼容 `batchFrames: true`）。 */
  onFrame?: (frame: SseEventFrame, state: TurnViewState) => void;
  onReconnect?: (info: StreamReconnectEvent) => void;
}

function isNotFoundHttpError(err: unknown): boolean {
  return err !== null && typeof err === "object" && "status" in err && (err as { status?: unknown }).status === 404;
}

/**
 * 跨框架无头多轮会话编排器：
 * 统一管理会话目录加载、删除、历史快照水合（预留游标分页参数）、页面刷新探测续流、
 * 消息发送、HITL 提交与中止（含 `startTurn` 在途取消防孤儿 Run 竞态保护）。
 */
export class ConversationSessionController {
  private readonly client: AgentClient;
  private readonly taskBoard?: TaskBoardController;
  private readonly batchFrames: boolean;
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

  constructor(options: ConversationSessionOptions) {
    this.client = options.client;
    this.taskBoard = options.taskBoard;
    this.batchFrames = options.batchFrames ?? false;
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
    this.unsubTurn = this.turnController.subscribe((turnState) => {
      if (this.syncingTurn || this.disposed) return;
      const hasPendingBatch = Boolean(this.batcher?.hasPending?.());
      const isShadowAhead =
        hasPendingBatch ||
        (this.latestReducedTurn.runId !== null &&
          this.latestReducedTurn.runId === turnState.runId &&
          this.latestReducedTurn.lastSeq > turnState.lastSeq);
      if (isShadowAhead) {
        // batchFrames 挂起窗口内（如 toggleThinking/toggleStep），严禁用落后的 turnState 整对象覆写影子状态，仅增量同步 UI 折叠字段
        const stepExpandedMap = new Map<string, boolean>();
        for (const s of turnState.steps) {
          stepExpandedMap.set(s.stepId, s.expanded);
        }
        let stepsChanged = false;
        const nextSteps = this.latestReducedTurn.steps.map((s) => {
          const exp = stepExpandedMap.get(s.stepId);
          if (exp !== undefined && exp !== s.expanded) {
            stepsChanged = true;
            return { ...s, expanded: exp };
          }
          return s;
        });
        this.latestReducedTurn = {
          ...this.latestReducedTurn,
          thinking: {
            ...this.latestReducedTurn.thinking,
            collapsed: turnState.thinking.collapsed,
            autoCollapsed: turnState.thinking.autoCollapsed
          },
          steps: stepsChanged ? nextSteps : this.latestReducedTurn.steps
        };
        this.patchState({ activeTurn: turnState });
        return;
      }
      this.latestReducedTurn = turnState;
      const patch: { activeTurn: TurnViewState; streaming?: boolean; activeRunId?: string | null } = {
        activeTurn: turnState
      };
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

  getState = (): ConversationSessionState => this.state;

  subscribe = (listener: ConversationSessionListener, options?: SubscribeOptions): (() => void) => {
    this.listeners.add(listener);
    if (options?.immediate) listener(this.state);
    return () => { this.listeners.delete(listener); };
  };

  private patchState(patch: Partial<ConversationSessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private withSyncingTurn(fn: () => void): void {
    const prev = this.syncingTurn;
    this.syncingTurn = true;
    try { fn(); } finally { this.syncingTurn = prev; }
    this.latestReducedTurn = this.turnController.getState();
  }

  private syncTurnFromHistory(turns: readonly SessionTurnItem[]): void {
    const latest = findLatestAssistantTurnView(turns);
    this.withSyncingTurn(() => (latest ? this.turnController.loadState(latest) : this.turnController.reset()));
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
    const base = { ...(loadingMessages ? { loadingMessages: false } : {}), streaming: false, activeRunId: null };
    if (isAbortError(err)) { this.patchState(base); return; }
    this.patchState({ ...base, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }

  private handleIncomingFrame = (frame: SseEventFrame): void => {
    if (this.disposed) return;
    let convCid = this.state.currentConversationUid;
    if (frame.event === "run_started" && frame.payload.conversationUid && frame.payload.conversationUid !== convCid) {
      convCid = frame.payload.conversationUid;
      this.patchState({ currentConversationUid: convCid });
      this.taskBoard?.bindConversation(convCid);
    }
    this.taskBoard?.applyFrame(frame, convCid ?? undefined);
    if (this.batchFrames) {
      if (!this.batcher) {
        this.batcher = createFrameBatcher((batch) => { if (!this.disposed) this.turnController.applyFrames(batch); });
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
    const hasContent =
      activeTurn.cleanContent.trim().length > 0 ||
      activeTurn.content.trim().length > 0 ||
      activeTurn.thinking.text.trim().length > 0 ||
      Object.keys(activeTurn.chartsById).length > 0 ||
      activeTurn.customArtifacts.length > 0 ||
      activeTurn.evidenceTables.length > 0 ||
      activeTurn.pendingHitl !== null;
    const shouldAppendAssistant =
      activeTurn.status !== "idle" && activeTurn.status !== "streaming" && hasContent;
    const turnId = activeTurn.runId
      ? `local_assistant_${activeTurn.runId}`
      : `local_assistant_${Date.now()}_${this.state.turns.length}`;
    const alreadyAppended = this.state.turns.some(
      (t) =>
        t.role === "assistant" &&
        ((activeTurn.runId !== null && t.view.runId === activeTurn.runId) || t.id === turnId)
    );
    const nextTurns =
      shouldAppendAssistant && !alreadyAppended
        ? [
            ...this.state.turns,
            {
              id: turnId,
              role: "assistant" as const,
              text: activeTurn.cleanContent || activeTurn.content,
              artifactRefs: [],
              view: activeTurn
            }
          ]
        : this.state.turns;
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

  async loadConversations(params?: { mode?: string; groupName?: string; limit?: number; offset?: number }): Promise<ConversationSummary[]> {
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
        this.patchState({ loadingConversations: false, error: err instanceof Error ? err.message : String(err) });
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
      conversations: [created, ...this.state.conversations.filter((c) => c.conversationUid !== created.conversationUid)],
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
  async selectConversation(conversationUid: string, params?: ConversationDetailParams): Promise<void> {
    if (this.disposed || !this.conversationsEnabled) return;
    const epoch = ++this.opEpoch;
    this.cancelStreamHandle();
    this.withSyncingTurn(() => this.turnController.reset());
    this.taskBoard?.bindConversation(conversationUid);
    this.patchState({
      currentConversationUid: conversationUid,
      activeTurn: this.turnController.getState(),
      loadingMessages: true,
      streaming: false,
      activeRunId: null,
      error: null
    });
    let ac: AbortController | null = null;
    try {
      const detail = await this.client.getConversationDetail(conversationUid, params);
      if (this.isStale(epoch)) return;
      const turns = normalizeConversationTurns(detail.messages);
      const resolvedCid = detail.conversation.conversationUid;
      this.taskBoard?.bindConversation(resolvedCid);
      if (!detail.activeRunId) {
        this.syncTurnFromHistory(turns);
        this.patchState({
          currentConversationUid: resolvedCid,
          currentConversation: detail.conversation,
          mode: detail.conversation.mode || this.state.mode,
          turns,
          activeTurn: this.turnController.getState(),
          activeRunId: null,
          streaming: false,
          loadingMessages: false
        });
        return;
      }
      ac = new AbortController();
      this.abortController = ac;
      this.runInFlight = true;
      this.withSyncingTurn(() => this.turnController.reset());
      this.patchState({
        currentConversationUid: resolvedCid,
        currentConversation: detail.conversation,
        mode: detail.conversation.mode || this.state.mode,
        turns,
        activeTurn: this.turnController.getState(),
        activeRunId: detail.activeRunId,
        streaming: true,
        loadingMessages: false
      });
      await this.client.streamRun(detail.activeRunId, {
        conversationUid: resolvedCid,
        afterSeq: 0,
        signal: ac.signal,
        onFrame: this.handleIncomingFrame,
        onReconnect: this.externalOnReconnect
      });
      if (this.isStale(epoch, ac)) return;
      this.batcher?.flush();
      if (!this.conversationsEnabled) {
        this.finishStreamWithoutDetail(ac, resolvedCid);
        return;
      }
      let refreshed: ConversationDetailResponse;
      try {
        refreshed = await this.client.getConversationDetail(resolvedCid, params);
      } catch (detailErr) {
        if (this.isStale(epoch, ac)) return;
        if (isNotFoundHttpError(detailErr)) {
          this.finishStreamWithoutDetail(ac, resolvedCid);
          return;
        }
        throw detailErr;
      }
      if (this.isStale(epoch, ac)) return;
      this.finishRefreshedStream(ac, refreshed);
    } catch (err) {
      if (this.isStale(epoch)) return;
      this.handleStreamFailure(err, ac, true);
    }
  }

  /**
   * 探测指定或当前会话是否存在活跃运行并自动接续；
   * 若 Run 在探测瞬间刚结束（先前为流式或存在本地检查点），自动回刷最新会话详情防止停留旧态。
   */
  async resumeIfActive(conversationUid?: string, options: { afterSeq?: number } = {}): Promise<string | null> {
    const targetCid = conversationUid ?? this.state.currentConversationUid;
    if (!targetCid || this.disposed || !this.conversationsEnabled) return null;
    const prevCid = this.state.currentConversationUid;
    const wasActive =
      this.state.streaming ||
      this.state.activeRunId !== null ||
      this.client.seqStore.getConversationRun(targetCid) !== null;
    const epoch = ++this.opEpoch;
    this.cancelStreamHandle();
    const ac = new AbortController();
    this.abortController = ac;
    this.runInFlight = true;
    this.taskBoard?.bindConversation(targetCid);
    let enteredStream = false;
    try {
      const active = await this.client.getActiveRun(targetCid);
      if (this.isStale(epoch, ac)) return null;
      const targetRunId = active.activeRunId;
      if (!targetRunId) {
        this.client.seqStore.clearConversationRun(targetCid);
        if (wasActive && targetCid === this.state.currentConversationUid) {
          if (!this.conversationsEnabled) {
            this.finishStreamWithoutDetail(ac, targetCid);
            return null;
          }
          try {
            const refreshed = await this.client.getConversationDetail(targetCid);
            if (this.isStale(epoch, ac)) return null;
            this.finishRefreshedStream(ac, refreshed);
            return null;
          } catch (detailErr) {
            if (this.isStale(epoch, ac)) return null;
            if (isNotFoundHttpError(detailErr)) {
              this.finishStreamWithoutDetail(ac, targetCid);
              return null;
            }
            throw detailErr;
          }
        }
        this.runInFlight = false;
        if (this.abortController === ac) this.abortController = null;
        if (prevCid !== targetCid) this.taskBoard?.bindConversation(prevCid);
        if (this.state.streaming || this.state.activeRunId !== null) {
          this.patchState({ streaming: false, activeRunId: null });
        }
        return null;
      }
      enteredStream = true;
      const cur = this.turnController.getState();
      const isHot = cur.runId === targetRunId && cur.lastSeq > 0;
      const afterSeq = options.afterSeq ?? (isHot ? cur.lastSeq : 0);
      if (!isHot && !(options.afterSeq !== undefined && options.afterSeq > 0)) {
        this.withSyncingTurn(() => this.turnController.reset());
      }
      this.patchState({
        currentConversationUid: targetCid,
        activeTurn: this.turnController.getState(),
        activeRunId: targetRunId,
        streaming: true,
        error: null
      });
      await this.client.streamRun(targetRunId, {
        conversationUid: targetCid,
        afterSeq,
        signal: ac.signal,
        onFrame: this.handleIncomingFrame,
        onReconnect: this.externalOnReconnect
      });
      if (this.isStale(epoch, ac)) return targetRunId;
      this.batcher?.flush();
      if (!this.conversationsEnabled) {
        this.finishStreamWithoutDetail(ac, targetCid);
        return targetRunId;
      }
      let refreshed: ConversationDetailResponse;
      try {
        refreshed = await this.client.getConversationDetail(targetCid);
      } catch (detailErr) {
        if (this.isStale(epoch, ac)) return targetRunId;
        if (isNotFoundHttpError(detailErr)) {
          this.finishStreamWithoutDetail(ac, targetCid);
          return targetRunId;
        }
        throw detailErr;
      }
      if (this.isStale(epoch, ac)) return targetRunId;
      this.finishRefreshedStream(ac, refreshed);
      return targetRunId;
    } catch (err) {
      if (this.isStale(epoch)) return null;
      if (!enteredStream && prevCid !== targetCid) this.taskBoard?.bindConversation(prevCid);
      this.handleStreamFailure(err, ac);
      return null;
    }
  }

  async sendMessage(
    message: string,
    options: {
      mode?: string;
      conversationUid?: string;
      hitlResolution?: HitlResolution;
      metadata?: Record<string, unknown>;
      directStream?: boolean;
      directPathname?: string;
    } = {}
  ): Promise<string> {
    const epoch = ++this.opEpoch;
    this.cancelStreamHandle();
    const targetMode = options.mode ?? this.state.mode;
    const targetCid = options.conversationUid ?? this.state.currentConversationUid ?? undefined;
    const optimisticUserTurn: SessionTurnItem = {
      id: `local_user_${Date.now()}`,
      role: "user",
      text: message,
      artifactRefs: [],
      view: { ...createInitialTurnState(), content: message, cleanContent: message }
    };
    this.runInFlight = true;
    this.withSyncingTurn(() => this.turnController.reset());
    if (targetCid) this.taskBoard?.bindConversation(targetCid);
    this.patchState({
      ...(targetCid ? { currentConversationUid: targetCid } : {}),
      turns: [...this.state.turns, optimisticUserTurn],
      activeTurn: this.turnController.getState(),
      streaming: true,
      activeRunId: null,
      error: null
    });
    const ac = new AbortController();
    this.abortController = ac;
    const req: StartTurnRequest = {
      message,
      mode: targetMode,
      ...(targetCid ? { conversationUid: targetCid } : {}),
      ...(options.hitlResolution ? { hitlResolution: options.hitlResolution } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {})
    };
    let hasReceivedFrame = false;
    const onTurnFrame = (frame: SseEventFrame) => {
      hasReceivedFrame = true;
      if (frame.event === "run_started" && this.pendingCancelEpochs.has(epoch) && frame.payload.runId) {
        this.dispatchDeferredCancel(frame.payload.runId, epoch);
        return;
      }
      this.handleIncomingFrame(frame);
    };
    try {
      let resolvedCid = targetCid ?? "";
      if (options.directStream) {
        await this.client.streamTurnDirect(req, {
          pathname: options.directPathname,
          signal: ac.signal,
          autoResumeOnDisconnect: true,
          onFrame: onTurnFrame,
          onReconnect: this.externalOnReconnect
        });
        // directStream 在 signal.aborted 时可能静默返回，须在此清理待取消 epoch 防止集合残留
        this.pendingCancelEpochs.delete(epoch);
        if (this.isStale(epoch, ac)) return resolvedCid;
        this.batcher?.flush();
        resolvedCid = this.turnController.getState().conversationUid ?? resolvedCid;
      } else {
        // 有意不向 startTurn(req) 透传 ac.signal：确保取消时仍能拿到服务端已创建的 runId 并补发 cancelRun，防止制造孤儿 Run / 409
        const started = await this.client.startTurn(req);
        if (this.pendingCancelEpochs.has(epoch)) {
          this.dispatchDeferredCancel(started.runId, epoch);
          return started.conversationUid;
        }
        if (this.isStale(epoch, ac)) return started.conversationUid;
        resolvedCid = started.conversationUid;
        this.taskBoard?.bindConversation(resolvedCid);
        this.patchState({ currentConversationUid: resolvedCid, activeRunId: started.runId });
        await this.client.streamRun(started.runId, {
          conversationUid: resolvedCid,
          signal: ac.signal,
          onFrame: onTurnFrame,
          onReconnect: this.externalOnReconnect
        });
        if (this.isStale(epoch, ac)) return resolvedCid;
        this.batcher?.flush();
      }
      if (!resolvedCid || !this.conversationsEnabled) {
        this.finishStreamWithoutDetail(ac, resolvedCid);
        return resolvedCid;
      }
      let detail: ConversationDetailResponse;
      try {
        detail = await this.client.getConversationDetail(resolvedCid);
      } catch (detailErr) {
        if (this.isStale(epoch, ac)) return resolvedCid;
        if (isNotFoundHttpError(detailErr)) {
          // 无表模式或后端返回 404 时优雅保留流式归约结果与 activeTurn，绝不将已成功对话标为失败
          this.finishStreamWithoutDetail(ac, resolvedCid);
          return resolvedCid;
        }
        throw detailErr;
      }
      if (this.isStale(epoch, ac)) return resolvedCid;
      const refreshedTurns = normalizeConversationTurns(detail.messages);
      if (this.abortController === ac) this.abortController = null;
      this.runInFlight = false;
      this.syncTurnFromHistory(refreshedTurns);
      this.taskBoard?.bindConversation(resolvedCid);
      this.patchState({
        conversations: [detail.conversation, ...this.state.conversations.filter((c) => c.conversationUid !== resolvedCid)],
        currentConversationUid: resolvedCid,
        currentConversation: detail.conversation,
        turns: refreshedTurns,
        activeTurn: this.turnController.getState(),
        streaming: false,
        activeRunId: null
      });
      return resolvedCid;
    } catch (err) {
      this.pendingCancelEpochs.delete(epoch);
      if (this.isStale(epoch)) return targetCid ?? this.state.currentConversationUid ?? "";
      this.batcher?.cancel();
      this.latestReducedTurn = this.turnController.getState();
      if (this.abortController === ac) this.abortController = null;
      this.runInFlight = false;
      if (isAbortError(err)) {
        this.patchState({ streaming: false, activeRunId: null });
        return targetCid ?? this.state.currentConversationUid ?? "";
      }
      this.patchState({
        turns: hasReceivedFrame ? this.state.turns : this.state.turns.filter((t) => t.id !== optimisticUserTurn.id),
        streaming: false,
        activeRunId: null,
        error: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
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
    this.patchState({ activeTurn: this.turnController.getState(), streaming: false, activeRunId: null });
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
