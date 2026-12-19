import type { AgentClient, HitlResolution, StreamRunOptions } from "@tidaltolabs/agent-client";
import {
  TERMINAL_TURN_PHASES,
  type HitlAction,
  type SseEventFrame,
  type TurnPhase,
  type TurnSnapshot
} from "@tidaltolabs/agent-protocol";
import {
  autoCollapseThinking,
  cleanDanglingContent,
  createInitialTurnState,
  finalizeRunningSteps,
  hydrateTurnState,
  reduceTurnFrame,
  type HydrateTurnStateOptions,
  type TurnViewState
} from "./turn-reducer.js";
import {
  buildSafeHitlResolution,
  extractTrustedApprovalMeta,
  stripProtectedHitlKeys
} from "./hitl-form.js";

export type TurnStateListener = (state: TurnViewState) => void;

export interface SubscribeOptions {
  /** 是否在注册订阅时立即同步回调一次当前快照（React `useSyncExternalStore` 请保持默认 false） */
  immediate?: boolean;
}

/**
 * 零框架依赖的单轮交互状态控制器：
 * 支持不可变引用缓存（原生兼容 React 18/19 `useSyncExternalStore`）、事件订阅、SSE 流驱动、历史水合及卡片折叠控制。
 */
export class TurnController {
  private state: TurnViewState = createInitialTurnState();
  private readonly listeners = new Set<TurnStateListener>();

  getState = (): TurnViewState => this.state;

  subscribe = (listener: TurnStateListener, options?: SubscribeOptions): (() => void) => {
    this.listeners.add(listener);
    if (options?.immediate) {
      listener(this.state);
    }
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setState(next: TurnViewState): void {
    if (Object.is(next, this.state)) {
      return;
    }
    this.state = next;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  /**
   * 重置视图状态至初始空闲态。
   */
  reset(): void {
    this.setState(createInitialTurnState());
  }

  /**
   * 从服务端持久化 `TurnSnapshot` 一键水合恢复单轮状态，并保留真实 `lastSeq`。
   */
  hydrate(snapshot: TurnSnapshot, options?: HydrateTurnStateOptions | number): void {
    this.setState(hydrateTurnState(snapshot, options));
  }

  /**
   * 直接载入外部构造或缓存的 `TurnViewState`（用于宿主跨视图恢复状态）。
   */
  loadState(view: TurnViewState): void {
    this.setState(view);
  }

  /**
   * 消费单个事件帧并通知全部订阅方。
   */
  applyFrame(frame: SseEventFrame): void {
    this.setState(reduceTurnFrame(this.state, frame));
  }

  /**
   * 批量纯归约一组事件帧并仅触发一次状态订阅广播（配合 FrameBatcher 使用）。
   */
  applyFrames(frames: readonly SseEventFrame[]): TurnViewState {
    let next = this.state;
    for (const frame of frames) {
      next = reduceTurnFrame(next, frame);
    }
    this.setState(next);
    return this.state;
  }

  /**
   * 手动切换思考过程卡片的折叠状态。
   */
  toggleThinking(collapsed?: boolean): void {
    const nextCollapsed = collapsed ?? !this.state.thinking.collapsed;
    this.setState({
      ...this.state,
      thinking: {
        ...this.state.thinking,
        collapsed: nextCollapsed,
        autoCollapsed: true
      }
    });
  }

  /**
   * 手动展开或收起指定工具步骤卡片。
   */
  toggleStep(stepId: string, expanded?: boolean): void {
    const steps = this.state.steps.map((s) =>
      s.stepId === stepId ? { ...s, expanded: expanded ?? !s.expanded } : s
    );
    this.setState({ ...this.state, steps });
  }

  /**
   * 批量展开或收起全部工具步骤卡片。
   */
  setAllStepsExpanded(expanded: boolean): void {
    const steps = this.state.steps.map((s) => ({ ...s, expanded }));
    this.setState({ ...this.state, steps });
  }

  /**
   * 主动将当前在途轮次收敛为 cancelled 终态，闭合尚未结束的主/子步骤（置 `ok: false`）、
   * 清理悬空占位符并更新占位符列表及自动折叠思考卡片。
   */
  markCancelled(reasonDetail?: string): void {
    const s = this.state;
    if (s.status === "completed" || s.status === "refused" || s.status === "cancelled" || s.status === "error") {
      return;
    }
    const nextPhase: TurnPhase =
      s.phase !== null && TERMINAL_TURN_PHASES.has(s.phase) ? s.phase : "cancelled";
    const finalizedSteps = finalizeRunningSteps(s.steps, "warn");
    const cleaned = cleanDanglingContent(s.content, s.chartsById, s.customArtifactsById);
    this.setState({
      ...s,
      status: "cancelled",
      phase: nextPhase,
      finishReason: "cancelled",
      finishReasonDetail: reasonDetail ?? s.finishReasonDetail,
      steps: finalizedSteps,
      cleanContent: cleaned.cleanContent,
      chartPlaceholders: cleaned.chartPlaceholders,
      artifactPlaceholders: cleaned.artifactPlaceholders,
      thinking: autoCollapseThinking(s.thinking)
    });
  }

  /**
   * 根据当前挂起的 HITL 请求与用户选项或自定义自由文本输入构造标准确认回执（显式输出 HitlAction）。
   * 对用户传入的 `payload`（含 `payload.values`）执行受保护键剥离防注入；当 `kind === "approval"` 且
   * `action === "confirm"` 时严格仅注入服务端受信的顶层 `toolName` 与 `argumentsHash` 以维持服务端审批闭环。
   */
  buildHitlResolution(
    selectedOptionId: string,
    approved?: boolean,
    payload?: Record<string, unknown>,
    options?: { action?: HitlAction; customInput?: string | null; extraProtectedKeys?: ReadonlyArray<string> }
  ): HitlResolution | null {
    const pending = this.state.pendingHitl;
    if (!pending) {
      return null;
    }
    const resolvedAction: HitlAction =
      options?.action ?? (approved === false ? "cancel" : "confirm");
    // 与后端 schemas.py 100% 对齐：cancel/revise 默认且强制 approved: false，confirm 为 approved: true
    const resolvedApproved = resolvedAction === "confirm";
    let safePayload: Record<string, unknown> | undefined;
    if (payload !== undefined) {
      const cleanedTop = stripProtectedHitlKeys(payload, pending, options?.extraProtectedKeys);
      if (cleanedTop.values && typeof cleanedTop.values === "object" && !Array.isArray(cleanedTop.values)) {
        cleanedTop.values = stripProtectedHitlKeys(
          cleanedTop.values as Record<string, unknown>,
          pending,
          options?.extraProtectedKeys
        );
      }
      if (pending.kind === "approval" && resolvedAction === "confirm") {
        // 严格仅信任服务端下发的 request.metadata，严禁回退采纳调用方传入的 toolName / argumentsHash
        const trusted = extractTrustedApprovalMeta(pending);
        if (trusted.toolName !== undefined) cleanedTop.toolName = trusted.toolName;
        if (trusted.argumentsHash !== undefined) cleanedTop.argumentsHash = trusted.argumentsHash;
      }
      safePayload = cleanedTop;
    } else if (pending.kind === "approval" && resolvedAction === "confirm") {
      const trusted = extractTrustedApprovalMeta(pending);
      if (Object.keys(trusted).length > 0) {
        safePayload = { ...trusted };
      }
    }
    return {
      requestId: pending.requestId,
      selectedOptionId,
      approved: resolvedApproved,
      action: resolvedAction,
      ...(options?.customInput !== undefined ? { customInput: options.customInput } : {}),
      ...(safePayload !== undefined ? { payload: safePayload } : {})
    };
  }

  /**
   * 根据当前挂起的结构化动态表单或增强多选 HITL 请求构造标准回执（显式输出 HitlAction 与自定义自由文本）。
   */
  buildFormHitlResolution(
    values: Record<string, unknown>,
    selectedOptionIds?: string[],
    approved?: boolean,
    options?: {
      action?: HitlAction;
      customInput?: string | null;
      extraProtectedKeys?: ReadonlyArray<string>;
    }
  ): HitlResolution | null {
    const pending = this.state.pendingHitl;
    if (!pending) {
      return null;
    }
    return buildSafeHitlResolution(pending, {
      values,
      selectedOptionIds,
      approved,
      action: options?.action,
      customInput: options?.customInput,
      extraProtectedKeys: options?.extraProtectedKeys
    });
  }

  /**
   * 驱动指定 runId 的流式订阅，实时将增量帧归约进状态并保留断点续流能力。
   */
  async runStream(
    client: AgentClient,
    runId: string,
    options: Omit<StreamRunOptions, "onFrame"> = {}
  ): Promise<number> {
    return client.streamRun(runId, {
      ...options,
      onFrame: (frame) => {
        this.applyFrame(frame);
      }
    });
  }

  /**
   * 页面加载或重新激活会话时探测活跃 run 并自动续流归约；内存空态冷启动时强制从 afterSeq=0 完整回放。
   */
  async resumeIfActive(
    client: AgentClient,
    conversationUid: string,
    options: Omit<StreamRunOptions, "conversationUid" | "onFrame"> = {}
  ): Promise<string | null> {
    const needsColdReplay = this.state.status !== "streaming" && this.state.lastSeq === 0;
    const afterSeq = options.afterSeq ?? (needsColdReplay ? 0 : undefined);
    return client.resumeConversation(conversationUid, {
      ...options,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      onFrame: (frame) => {
        this.applyFrame(frame);
      }
    });
  }
}
