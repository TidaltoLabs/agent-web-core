import type {
  ConversationDetailParams,
  ConversationSummary,
  StartTurnRequest,
  StreamReconnectEvent
} from "@tidaltolabs/agent-client";
import type { CanonicalMessage, SseEventFrame } from "@tidaltolabs/agent-protocol";
import type { ConversationSessionClientPort } from "./client-ports.js";
import {
  isAbortError,
  normalizeConversationTurns,
  type SessionTurnItem
} from "./conversation-hydrate.js";
import { fetchDetailOrFallbackOnNotFound } from "./conversation-session-helpers.js";
import type {
  ConversationSessionState,
  ResumeIfActiveOptions,
  SendMessageOptions
} from "./conversation-session-types.js";
import type { TaskBoardController } from "./task-board.js";
import type { TurnController } from "./turn-controller.js";
import { createInitialTurnState } from "./turn-reducer.js";

/**
 * 供会话流式编排子模块回调 `ConversationSessionController` 的内部宿主契约。
 */
export interface ConversationSessionStreamHost {
  readonly client: ConversationSessionClientPort;
  readonly taskBoard?: TaskBoardController;
  readonly turnController: TurnController;
  readonly externalOnReconnect?: (info: StreamReconnectEvent) => void;
  readonly pendingCancelEpochs: Set<number>;
  getState(): ConversationSessionState;
  isDisposed(): boolean;
  isConversationsEnabled(): boolean;
  nextOpEpoch(): number;
  isStale(epoch: number, ac?: AbortController | null): boolean;
  setAbortController(ac: AbortController | null): void;
  clearAbortController(ac: AbortController | null): void;
  setRunInFlight(value: boolean): void;
  patchState(patch: Partial<ConversationSessionState>): void;
  withSyncingTurn(fn: () => void): void;
  syncTurnFromHistory(turns: readonly SessionTurnItem[]): void;
  cancelStreamHandle(): void;
  flushBatcher(): void;
  cancelBatcherAndSyncShadow(): void;
  handleIncomingFrame: (frame: SseEventFrame) => void;
  dispatchDeferredCancel(runId: string, epoch: number): void;
  handleStreamFailure(err: unknown, ac: AbortController | null, loadingMessages?: boolean): void;
  finishStreamWithoutDetail(ac: AbortController, resolvedCid: string): void;
  finishRefreshedStream(
    ac: AbortController,
    refreshed: { conversation: ConversationSummary; messages: readonly CanonicalMessage[] }
  ): void;
}

/**
 * 执行选中会话并水合历史轮次（若存在活跃运行则自动接续流式消费）。
 */
export async function executeSelectConversation(
  host: ConversationSessionStreamHost,
  conversationUid: string,
  params?: ConversationDetailParams
): Promise<void> {
  if (host.isDisposed() || !host.isConversationsEnabled()) {
    return;
  }
  const epoch = host.nextOpEpoch();
  host.cancelStreamHandle();
  host.withSyncingTurn(() => host.turnController.reset());
  host.taskBoard?.bindConversation(conversationUid);
  host.patchState({
    currentConversationUid: conversationUid,
    activeTurn: host.turnController.getState(),
    loadingMessages: true,
    streaming: false,
    activeRunId: null,
    error: null
  });
  let ac: AbortController | null = null;
  try {
    const detail = await host.client.getConversationDetail(conversationUid, params);
    if (host.isStale(epoch)) {
      return;
    }
    const turns = normalizeConversationTurns(detail.messages);
    const resolvedCid = detail.conversation.conversationUid;
    host.taskBoard?.bindConversation(resolvedCid);
    if (!detail.activeRunId) {
      host.syncTurnFromHistory(turns);
      host.patchState({
        currentConversationUid: resolvedCid,
        currentConversation: detail.conversation,
        mode: detail.conversation.mode || host.getState().mode,
        turns,
        activeTurn: host.turnController.getState(),
        activeRunId: null,
        streaming: false,
        loadingMessages: false
      });
      return;
    }
    ac = new AbortController();
    host.setAbortController(ac);
    host.setRunInFlight(true);
    host.withSyncingTurn(() => host.turnController.reset());
    host.patchState({
      currentConversationUid: resolvedCid,
      currentConversation: detail.conversation,
      mode: detail.conversation.mode || host.getState().mode,
      turns,
      activeTurn: host.turnController.getState(),
      activeRunId: detail.activeRunId,
      streaming: true,
      loadingMessages: false
    });
    await host.client.streamRun(detail.activeRunId, {
      conversationUid: resolvedCid,
      afterSeq: 0,
      signal: ac.signal,
      onFrame: host.handleIncomingFrame,
      onReconnect: host.externalOnReconnect
    });
    if (host.isStale(epoch, ac)) {
      return;
    }
    host.flushBatcher();
    if (!host.isConversationsEnabled()) {
      host.finishStreamWithoutDetail(ac, resolvedCid);
      return;
    }
    const refreshed = await fetchDetailOrFallbackOnNotFound(host.client, resolvedCid, params);
    if (host.isStale(epoch, ac)) {
      return;
    }
    if (!refreshed) {
      host.finishStreamWithoutDetail(ac, resolvedCid);
      return;
    }
    host.finishRefreshedStream(ac, refreshed);
  } catch (err) {
    if (host.isStale(epoch)) {
      return;
    }
    host.handleStreamFailure(err, ac, true);
  }
}

/**
 * 探测指定或当前会话是否存在活跃运行并自动接续；
 * 若 Run 在探测瞬间刚结束（先前为流式或存在本地检查点），自动回刷最新会话详情防止停留旧态。
 */
export async function executeResumeIfActive(
  host: ConversationSessionStreamHost,
  conversationUid?: string,
  options: ResumeIfActiveOptions = {}
): Promise<string | null> {
  const curState = host.getState();
  const targetCid = conversationUid ?? curState.currentConversationUid;
  if (!targetCid || host.isDisposed() || !host.isConversationsEnabled()) {
    return null;
  }
  const prevCid = curState.currentConversationUid;
  const prevActive = curState.streaming || curState.activeRunId !== null;
  const epoch = host.nextOpEpoch();
  host.cancelStreamHandle();
  const ac = new AbortController();
  host.setAbortController(ac);
  host.setRunInFlight(true);
  host.taskBoard?.bindConversation(targetCid);
  let enteredStream = false;
  try {
    let hasLocalCheckpoint = false;
    try {
      hasLocalCheckpoint = (await host.client.seqStore.getConversationRun(targetCid)) !== null;
    } catch {
      // 异步 seqStore 读取失败不阻断活跃运行探测
      hasLocalCheckpoint = false;
    }
    if (host.isDisposed() || host.isStale(epoch, ac)) {
      return null;
    }
    const wasActive = prevActive || hasLocalCheckpoint;
    const active = await host.client.getActiveRun(targetCid);
    if (host.isStale(epoch, ac)) {
      return null;
    }
    const targetRunId = active.activeRunId;
    if (!targetRunId) {
      try {
        await host.client.seqStore.clearConversationRun(targetCid);
      } catch {
        // 隔离本地检查点清理异常
      }
      if (host.isDisposed() || host.isStale(epoch, ac)) {
        return null;
      }
      if (wasActive && targetCid === host.getState().currentConversationUid) {
        if (!host.isConversationsEnabled()) {
          host.finishStreamWithoutDetail(ac, targetCid);
          return null;
        }
        const refreshed = await fetchDetailOrFallbackOnNotFound(host.client, targetCid);
        if (host.isStale(epoch, ac)) {
          return null;
        }
        if (!refreshed) {
          host.finishStreamWithoutDetail(ac, targetCid);
          return null;
        }
        host.finishRefreshedStream(ac, refreshed);
        return null;
      }
      host.setRunInFlight(false);
      host.clearAbortController(ac);
      if (prevCid !== targetCid) {
        host.taskBoard?.bindConversation(prevCid);
      }
      const latestState = host.getState();
      if (latestState.streaming || latestState.activeRunId !== null) {
        host.patchState({ streaming: false, activeRunId: null });
      }
      return null;
    }
    enteredStream = true;
    const cur = host.turnController.getState();
    const isHot = cur.runId === targetRunId && cur.lastSeq > 0;
    const afterSeq = options.afterSeq ?? (isHot ? cur.lastSeq : 0);
    if (!isHot && !(options.afterSeq !== undefined && options.afterSeq > 0)) {
      host.withSyncingTurn(() => host.turnController.reset());
    }
    host.patchState({
      currentConversationUid: targetCid,
      activeTurn: host.turnController.getState(),
      activeRunId: targetRunId,
      streaming: true,
      error: null
    });
    await host.client.streamRun(targetRunId, {
      conversationUid: targetCid,
      afterSeq,
      signal: ac.signal,
      onFrame: host.handleIncomingFrame,
      onReconnect: host.externalOnReconnect
    });
    if (host.isStale(epoch, ac)) {
      return targetRunId;
    }
    host.flushBatcher();
    if (!host.isConversationsEnabled()) {
      host.finishStreamWithoutDetail(ac, targetCid);
      return targetRunId;
    }
    const refreshed = await fetchDetailOrFallbackOnNotFound(host.client, targetCid);
    if (host.isStale(epoch, ac)) {
      return targetRunId;
    }
    if (!refreshed) {
      host.finishStreamWithoutDetail(ac, targetCid);
      return targetRunId;
    }
    host.finishRefreshedStream(ac, refreshed);
    return targetRunId;
  } catch (err) {
    if (host.isStale(epoch)) {
      return null;
    }
    if (!enteredStream && prevCid !== targetCid) {
      host.taskBoard?.bindConversation(prevCid);
    }
    host.handleStreamFailure(err, ac);
    return null;
  }
}

/**
 * 执行发送用户消息、启动或直连流式运行，并在终态后刷新持久化历史轮次。
 */
export async function executeSendMessage(
  host: ConversationSessionStreamHost,
  message: string,
  options: SendMessageOptions = {}
): Promise<string> {
  const epoch = host.nextOpEpoch();
  host.cancelStreamHandle();
  const initialState = host.getState();
  const targetMode = options.mode ?? initialState.mode;
  const targetCid = options.conversationUid ?? initialState.currentConversationUid ?? undefined;
  const optimisticUserTurn: SessionTurnItem = {
    id: `local_user_${Date.now()}`,
    role: "user",
    text: message,
    artifactRefs: [],
    view: { ...createInitialTurnState(), content: message, cleanContent: message }
  };
  host.setRunInFlight(true);
  host.withSyncingTurn(() => host.turnController.reset());
  if (targetCid) {
    host.taskBoard?.bindConversation(targetCid);
  }
  host.patchState({
    ...(targetCid ? { currentConversationUid: targetCid } : {}),
    turns: [...initialState.turns, optimisticUserTurn],
    activeTurn: host.turnController.getState(),
    streaming: true,
    activeRunId: null,
    error: null
  });
  const ac = new AbortController();
  host.setAbortController(ac);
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
    if (
      frame.event === "run_started" &&
      host.pendingCancelEpochs.has(epoch) &&
      frame.payload.runId
    ) {
      host.dispatchDeferredCancel(frame.payload.runId, epoch);
      return;
    }
    host.handleIncomingFrame(frame);
  };
  try {
    let resolvedCid = targetCid ?? "";
    if (options.directStream) {
      await host.client.streamTurnDirect(req, {
        pathname: options.directPathname,
        signal: ac.signal,
        autoResumeOnDisconnect: true,
        onFrame: onTurnFrame,
        onReconnect: host.externalOnReconnect
      });
      // directStream 在 signal.aborted 时可能静默返回，须在此清理待取消 epoch 防止集合残留
      host.pendingCancelEpochs.delete(epoch);
      if (host.isStale(epoch, ac)) {
        return resolvedCid;
      }
      host.flushBatcher();
      resolvedCid = host.turnController.getState().conversationUid ?? resolvedCid;
    } else {
      // 有意不向 startTurn(req) 透传 ac.signal：确保取消时仍能拿到服务端已创建的 runId 并补发 cancelRun，防止制造孤儿 Run / 409
      const started = await host.client.startTurn(req);
      if (host.pendingCancelEpochs.has(epoch)) {
        host.dispatchDeferredCancel(started.runId, epoch);
        return started.conversationUid;
      }
      if (host.isStale(epoch, ac)) {
        return started.conversationUid;
      }
      resolvedCid = started.conversationUid;
      host.taskBoard?.bindConversation(resolvedCid);
      host.patchState({ currentConversationUid: resolvedCid, activeRunId: started.runId });
      await host.client.streamRun(started.runId, {
        conversationUid: resolvedCid,
        signal: ac.signal,
        onFrame: onTurnFrame,
        onReconnect: host.externalOnReconnect
      });
      if (host.isStale(epoch, ac)) {
        return resolvedCid;
      }
      host.flushBatcher();
    }
    if (!resolvedCid || !host.isConversationsEnabled()) {
      host.finishStreamWithoutDetail(ac, resolvedCid);
      return resolvedCid;
    }
    const detail = await fetchDetailOrFallbackOnNotFound(host.client, resolvedCid);
    if (host.isStale(epoch, ac)) {
      return resolvedCid;
    }
    if (!detail) {
      // 无表模式或后端返回 404 时优雅保留流式归约结果与 activeTurn，绝不将已成功对话标为失败
      host.finishStreamWithoutDetail(ac, resolvedCid);
      return resolvedCid;
    }
    const refreshedTurns = normalizeConversationTurns(detail.messages);
    host.clearAbortController(ac);
    host.setRunInFlight(false);
    host.syncTurnFromHistory(refreshedTurns);
    host.taskBoard?.bindConversation(resolvedCid);
    host.patchState({
      conversations: [
        detail.conversation,
        ...host.getState().conversations.filter((c) => c.conversationUid !== resolvedCid)
      ],
      currentConversationUid: resolvedCid,
      currentConversation: detail.conversation,
      turns: refreshedTurns,
      activeTurn: host.turnController.getState(),
      streaming: false,
      activeRunId: null
    });
    return resolvedCid;
  } catch (err) {
    host.pendingCancelEpochs.delete(epoch);
    if (host.isStale(epoch)) {
      return targetCid ?? host.getState().currentConversationUid ?? "";
    }
    host.cancelBatcherAndSyncShadow();
    host.clearAbortController(ac);
    host.setRunInFlight(false);
    if (isAbortError(err)) {
      host.patchState({ streaming: false, activeRunId: null });
      return targetCid ?? host.getState().currentConversationUid ?? "";
    }
    host.patchState({
      turns: hasReceivedFrame
        ? host.getState().turns
        : host.getState().turns.filter((t) => t.id !== optimisticUserTurn.id),
      streaming: false,
      activeRunId: null,
      error: err instanceof Error ? err.message : String(err)
    });
    throw err;
  }
}
