import type {
  AgentClient,
  ConversationSummary,
  CreateConversationRequest,
  HitlResolution,
  StartTurnRequest,
  StreamReconnectEvent
} from "@tidaltolabs/agent-client";
import type {
  ArtifactRefBlock,
  CanonicalMessage,
  SseEventFrame,
  TextBlock,
  ThinkingBlock,
  TurnSnapshot
} from "@tidaltolabs/agent-protocol";
import { createFrameBatcher, type FrameBatcher } from "./frame-batcher.js";
import type { TaskBoardController } from "./task-board.js";
import { TurnController, type SubscribeOptions } from "./turn-controller.js";
import { createInitialTurnState, hydrateTurnState, type TurnViewState } from "./turn-reducer.js";

export interface SessionTurnItem {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt?: string | null;
  artifactRefs: ArtifactRefBlock[];
  view: TurnViewState;
}

export interface ConversationSessionState {
  conversations: ConversationSummary[];
  currentConversationUid: string | null;
  currentConversation: ConversationSummary | null;
  mode: string;
  turns: SessionTurnItem[];
  activeTurn: TurnViewState;
  activeRunId: string | null;
  streaming: boolean;
  loadingConversations: boolean;
  loadingMessages: boolean;
  error: string | null;
}

export type ConversationSessionListener = (state: ConversationSessionState) => void;

export interface ConversationSessionOptions {
  client: AgentClient;
  defaultMode?: string;
  taskBoard?: TaskBoardController;
  batchFrames?: boolean;
  onFrame?: (frame: SseEventFrame) => void;
  onReconnect?: (info: StreamReconnectEvent) => void;
}

/**
 * 将持久化 CanonicalMessage 列表无损规范化为统一渲染轮次数组：
 * 若助手消息附带 `metadata.turnSnapshot`，自动通过 `hydrateTurnState()` 恢复全部图表、交付物、步骤卡片与挂起 HITL。
 */
export function normalizeConversationTurns(messages: readonly CanonicalMessage[]): SessionTurnItem[] {
  const turns: SessionTurnItem[] = [];
  for (let idx = 0; idx < messages.length; idx += 1) {
    const msg = messages[idx]!;
    if (msg.role === "tool" || msg.metadata?.intermediateStep === true) {
      continue;
    }
    const textParts: string[] = [];
    const thinkParts: string[] = [];
    const artifactRefs: ArtifactRefBlock[] = [];
    let hasToolCall = false;
    let hasMedia = false;
    for (const blk of msg.blocks ?? []) {
      if (blk.type === "text") {
        textParts.push((blk as TextBlock).text);
      } else if (blk.type === "thinking") {
        thinkParts.push((blk as ThinkingBlock).thinking);
      } else if (blk.type === "artifact_ref") {
        artifactRefs.push(blk as ArtifactRefBlock);
      } else if (blk.type === "image") {
        hasMedia = true;
      } else if (blk.type === "tool_call") {
        hasToolCall = true;
      }
    }
    const plainText = textParts.join("").trim();
    const thinkText = thinkParts.join("\n").trim();
    const rawSnapshot = msg.metadata?.turnSnapshot as TurnSnapshot | undefined;
    const hasSnapshot = Boolean(msg.role === "assistant" && rawSnapshot && typeof rawSnapshot === "object");
    if (
      msg.role === "assistant" &&
      !hasSnapshot &&
      hasToolCall &&
      plainText.length === 0 &&
      thinkText.length === 0 &&
      artifactRefs.length === 0 &&
      !hasMedia
    ) {
      continue;
    }
    let view: TurnViewState;
    if (hasSnapshot && rawSnapshot) {
      view = hydrateTurnState(rawSnapshot);
    } else {
      const base = createInitialTurnState();
      view = {
        ...base,
        status: msg.role === "assistant" ? "completed" : "idle",
        content: plainText,
        cleanContent: plainText,
        thinking: {
          text: thinkText,
          collapsed: thinkText.length > 0,
          autoCollapsed: thinkText.length > 0,
          elapsedMs: 0
        }
      };
    }
    turns.push({
      id: msg.id ?? `msg_${idx}`,
      role: msg.role,
      text: plainText || view.cleanContent || view.content,
      createdAt: msg.createdAt ?? null,
      artifactRefs,
      view
    });
  }
  return turns;
}

/**
 * 跨框架无头多轮会话编排器：
 * 统一管理会话目录加载、历史快照水合、页面刷新探测续流、消息发送、HITL 提交与中止，
 * 原生兼容 React 18/19 `useSyncExternalStore` 与 Vue 3 响应式集成。
 */
export class ConversationSessionController {
  private readonly client: AgentClient;
  private readonly taskBoard?: TaskBoardController;
  private readonly batchFrames: boolean;
  private readonly externalOnFrame?: (frame: SseEventFrame) => void;
  private readonly externalOnReconnect?: (info: StreamReconnectEvent) => void;
  public readonly turnController = new TurnController();
  private batcher: FrameBatcher | null = null;
  private abortController: AbortController | null = null;
  private opEpoch = 0;
  private runInFlight = false;
  private disposed = false;
  private readonly listeners = new Set<ConversationSessionListener>();
  private unsubTurn: (() => void) | null = null;

  private state: ConversationSessionState;

  constructor(options: ConversationSessionOptions) {
    this.client = options.client;
    this.taskBoard = options.taskBoard;
    this.batchFrames = options.batchFrames ?? false;
    this.externalOnFrame = options.onFrame;
    this.externalOnReconnect = options.onReconnect;
    this.state = {
      conversations: [],
      currentConversationUid: null,
      currentConversation: null,
      mode: options.defaultMode ?? "default",
      turns: [],
      activeTurn: this.turnController.getState(),
      activeRunId: null,
      streaming: false,
      loadingConversations: false,
      loadingMessages: false,
      error: null
    };
    this.unsubTurn = this.turnController.subscribe((turnState) => {
      // 仅在流式运行在途时同步活跃 runId，绝不让已终态的 turnState.runId 复活 activeRunId；
      // 且在 runInFlight 期间保持 streaming=true，直至 getConversationDetail 回刷完毕再解锁，消除竞态。
      const patch: Partial<ConversationSessionState> = {
        activeTurn: turnState
      };
      if (this.runInFlight) {
        if (turnState.status === "streaming" && turnState.runId) {
          patch.activeRunId = turnState.runId;
        }
      } else if (turnState.status === "streaming") {
        patch.streaming = true;
        if (turnState.runId) {
          patch.activeRunId = turnState.runId;
        }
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
    if (options?.immediate) {
      listener(this.state);
    }
    return () => {
      this.listeners.delete(listener);
    };
  };

  private patchState(patch: Partial<ConversationSessionState>): void {
    const next: ConversationSessionState = {
      ...this.state,
      ...patch
    };
    this.state = next;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  setMode(mode: string): void {
    if (mode && mode !== this.state.mode) {
      this.patchState({ mode });
    }
  }

  private handleIncomingFrame = (frame: SseEventFrame): void => {
    let convCid = this.state.currentConversationUid;
    if (frame.event === "run_started") {
      const rs = frame.payload as { conversationUid?: string };
      if (rs.conversationUid && rs.conversationUid !== convCid) {
        convCid = rs.conversationUid;
        this.patchState({ currentConversationUid: convCid });
        this.taskBoard?.bindConversation(convCid);
      }
    }
    this.taskBoard?.applyFrame(frame, convCid ?? undefined);
    this.externalOnFrame?.(frame);
    if (this.batchFrames) {
      if (!this.batcher) {
        this.batcher = createFrameBatcher((batch) => {
          this.turnController.applyFrames(batch);
        });
      }
      this.batcher.push(frame);
    } else {
      this.turnController.applyFrame(frame);
    }
  };

  /**
   * 刷新当前用户会话列表。
   */
  async loadConversations(params?: {
    mode?: string;
    groupName?: string;
    limit?: number;
    offset?: number;
  }): Promise<ConversationSummary[]> {
    this.patchState({ loadingConversations: true, error: null });
    try {
      const list = await this.client.listConversations(params);
      this.patchState({ conversations: list, loadingConversations: false });
      return list;
    } catch (err) {
      this.patchState({
        loadingConversations: false,
        error: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
  }

  /**
   * 创建新会话并设为当前激活会话。
   */
  async createConversation(req: CreateConversationRequest = {}): Promise<ConversationSummary> {
    const epoch = ++this.opEpoch;
    this.cancelStreamHandle();
    const created = await this.client.createConversation({
      mode: req.mode ?? this.state.mode,
      title: req.title,
      groupName: req.groupName,
      conversationUid: req.conversationUid,
      metadata: req.metadata
    });
    if (this.disposed || epoch !== this.opEpoch) {
      return created;
    }
    this.turnController.reset();
    this.taskBoard?.bindConversation(created.conversationUid);
    this.patchState({
      conversations: [created, ...this.state.conversations.filter((c) => c.conversationUid !== created.conversationUid)],
      currentConversationUid: created.conversationUid,
      currentConversation: created,
      mode: created.mode || this.state.mode,
      turns: [],
      activeRunId: null,
      streaming: false,
      error: null
    });
    return created;
  }

  /**
   * 选中会话、水合完整历史轮次并自动探测未结束的活跃运行实现断点续流。
   */
  async selectConversation(conversationUid: string): Promise<void> {
    const epoch = ++this.opEpoch;
    this.cancelStreamHandle();
    this.turnController.reset();
    this.taskBoard?.bindConversation(conversationUid);
    this.patchState({
      currentConversationUid: conversationUid,
      loadingMessages: true,
      streaming: false,
      activeRunId: null,
      error: null
    });
    try {
      const detail = await this.client.getConversationDetail(conversationUid);
      if (this.disposed || epoch !== this.opEpoch) {
        return;
      }
      const turns = normalizeConversationTurns(detail.messages);
      this.patchState({
        currentConversationUid: detail.conversation.conversationUid,
        currentConversation: detail.conversation,
        mode: detail.conversation.mode || this.state.mode,
        turns,
        activeRunId: detail.activeRunId ?? null,
        streaming: Boolean(detail.activeRunId),
        loadingMessages: false
      });
      if (detail.activeRunId) {
        const ac = new AbortController();
        this.abortController = ac;
        this.runInFlight = true;
        this.patchState({ streaming: true, activeRunId: detail.activeRunId });
        // turnController 已在切换会话时 reset()，冷启动必须从 afterSeq=0 回放全部已缓存帧
        await this.client.resumeConversation(conversationUid, {
          afterSeq: 0,
          signal: ac.signal,
          onFrame: this.handleIncomingFrame,
          onReconnect: this.externalOnReconnect
        });
        if (ac.signal.aborted || this.disposed || epoch !== this.opEpoch) {
          return;
        }
        this.batcher?.flush();
        const refreshed = await this.client.getConversationDetail(conversationUid);
        if (ac.signal.aborted || this.disposed || epoch !== this.opEpoch) {
          return;
        }
        this.runInFlight = false;
        this.patchState({
          currentConversation: refreshed.conversation,
          turns: normalizeConversationTurns(refreshed.messages),
          streaming: false,
          activeRunId: null
        });
      }
    } catch (err) {
      if (this.disposed || epoch !== this.opEpoch) {
        return;
      }
      this.runInFlight = false;
      if ((err as Error)?.name === "AbortError") {
        this.patchState({ loadingMessages: false, streaming: false, activeRunId: null });
        return;
      }
      this.patchState({
        loadingMessages: false,
        streaming: false,
        activeRunId: null,
        error: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
  }

  /**
   * 发送一轮消息并消费完整 SSE 流，结束后自动将本轮持久化结果回刷至历史列表。
   */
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
    this.turnController.reset();
    if (targetCid) {
      this.taskBoard?.bindConversation(targetCid);
    }
    this.patchState({
      ...(targetCid ? { currentConversationUid: targetCid } : {}),
      turns: [...this.state.turns, optimisticUserTurn],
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
        if (ac.signal.aborted || this.disposed || epoch !== this.opEpoch) {
          return resolvedCid;
        }
        // 先冲刷批处理器，确保 run_started 已写入 turnController 后再解析 conversationUid
        this.batcher?.flush();
        resolvedCid = this.turnController.getState().conversationUid ?? resolvedCid;
      } else {
        const started = await this.client.startTurn(req);
        if (ac.signal.aborted || this.disposed || epoch !== this.opEpoch) {
          return started.conversationUid;
        }
        resolvedCid = started.conversationUid;
        this.taskBoard?.bindConversation(resolvedCid);
        this.patchState({
          currentConversationUid: resolvedCid,
          activeRunId: started.runId
        });
        await this.client.streamRun(started.runId, {
          conversationUid: resolvedCid,
          signal: ac.signal,
          onFrame: onTurnFrame,
          onReconnect: this.externalOnReconnect
        });
        if (ac.signal.aborted || this.disposed || epoch !== this.opEpoch) {
          return resolvedCid;
        }
        this.batcher?.flush();
      }

      if (resolvedCid) {
        const detail = await this.client.getConversationDetail(resolvedCid);
        if (ac.signal.aborted || this.disposed || epoch !== this.opEpoch) {
          return resolvedCid;
        }
        const mergedConvs = [
          detail.conversation,
          ...this.state.conversations.filter((c) => c.conversationUid !== resolvedCid)
        ];
        this.runInFlight = false;
        this.taskBoard?.bindConversation(resolvedCid);
        this.patchState({
          conversations: mergedConvs,
          currentConversationUid: resolvedCid,
          currentConversation: detail.conversation,
          turns: normalizeConversationTurns(detail.messages),
          streaming: false,
          activeRunId: null
        });
      } else {
        this.runInFlight = false;
        this.patchState({ streaming: false, activeRunId: null });
      }
      return resolvedCid;
    } catch (err) {
      if (this.disposed || epoch !== this.opEpoch) {
        return targetCid ?? this.state.currentConversationUid ?? "";
      }
      this.runInFlight = false;
      if ((err as Error)?.name === "AbortError") {
        this.patchState({ streaming: false, activeRunId: null });
        return targetCid ?? this.state.currentConversationUid ?? "";
      }
      // 尚未收到任何服务端事件帧（如 startTurn 校验失败/并发冲突）时回滚乐观插入的用户消息
      const nextTurns = hasReceivedFrame
        ? this.state.turns
        : this.state.turns.filter((t) => t.id !== optimisticUserTurn.id);
      this.patchState({
        turns: nextTurns,
        streaming: false,
        activeRunId: null,
        error: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
  }

  /**
   * 便捷提交当前挂起的 HITL 选择或动态表单并推进下一轮执行。
   */
  async submitHitl(resolution: HitlResolution, message?: string): Promise<string> {
    const selectedText =
      resolution.selectedOptionIds && resolution.selectedOptionIds.length > 0
        ? resolution.selectedOptionIds.join(",")
        : undefined;
    const fallbackMessage =
      (resolution.customInput && resolution.customInput.trim()) ||
      resolution.selectedOptionId ||
      selectedText ||
      resolution.action ||
      "确认提交";
    return this.sendMessage(message ?? fallbackMessage, {
      hitlResolution: resolution
    });
  }

  /**
   * 请求取消当前正在进行的流式执行；若当前无在途运行则直接返回 false。
   */
  async cancelActiveRun(): Promise<boolean> {
    this.opEpoch += 1;
    const runId =
      this.state.activeRunId ??
      (this.runInFlight || this.state.streaming ? this.turnController.getState().runId : null);
    this.runInFlight = false;
    this.cancelStreamHandle();
    this.turnController.markCancelled("用户取消运行");
    this.patchState({ streaming: false, activeRunId: null });
    if (!runId) {
      return false;
    }
    const res = await this.client.cancelRun(runId);
    return res.cancelled;
  }

  private cancelStreamHandle(): void {
    this.runInFlight = false;
    this.batcher?.cancel();
    this.abortController?.abort();
    this.abortController = null;
  }

  /**
   * 销毁内部订阅与未完成的网络请求。
   */
  dispose(): void {
    this.disposed = true;
    this.opEpoch += 1;
    this.cancelStreamHandle();
    this.unsubTurn?.();
    this.unsubTurn = null;
    this.listeners.clear();
  }
}
