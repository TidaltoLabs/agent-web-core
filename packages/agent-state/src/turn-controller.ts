import type { AgentClient, HitlResolution, StreamRunOptions } from "@tidaltolabs/agent-client";
import type { HitlAction, SseEventFrame, TurnSnapshot } from "@tidaltolabs/agent-protocol";
import {
  createInitialTurnState,
  hydrateTurnState,
  reduceTurnFrame,
  type TurnViewState
} from "./turn-reducer.js";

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
   * 从服务端持久化 `TurnSnapshot` 一键水合恢复单轮状态。
   */
  hydrate(snapshot: TurnSnapshot): void {
    this.setState(hydrateTurnState(snapshot));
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
   * 根据当前挂起的 HITL 请求与用户选项或自定义自由文本输入快速组装标准确认回执。
   */
  buildHitlResolution(
    selectedOptionId: string,
    approved?: boolean,
    payload?: Record<string, unknown>,
    options?: { action?: HitlAction; customInput?: string | null }
  ): HitlResolution | null {
    const pending = this.state.pendingHitl;
    if (!pending) {
      return null;
    }
    const resolvedAction: HitlAction | undefined =
      options?.action ??
      (options?.customInput && options.customInput.trim() && !selectedOptionId ? "revise" : undefined);
    const inferredApproved =
      resolvedAction === "cancel"
        ? false
        : (approved ??
          (resolvedAction !== undefined
            ? true
            : !/^(reject|cancel|deny|abort)$/i.test(selectedOptionId)));
    return {
      requestId: pending.requestId,
      selectedOptionId,
      approved: inferredApproved,
      ...(resolvedAction !== undefined ? { action: resolvedAction } : {}),
      ...(options?.customInput !== undefined ? { customInput: options.customInput } : {}),
      ...(payload !== undefined ? { payload } : {})
    };
  }

  /**
   * 根据当前挂起的结构化动态表单或增强多选 HITL 请求构造标准回执（支持 `action` 与自定义自由文本 `customInput`）。
   */
  buildFormHitlResolution(
    values: Record<string, unknown>,
    selectedOptionIds?: string[],
    approved?: boolean,
    options?: { action?: HitlAction; customInput?: string | null }
  ): HitlResolution | null {
    const pending = this.state.pendingHitl;
    if (!pending) {
      return null;
    }
    const primaryOptionId = selectedOptionIds?.[0] ?? pending.options[0]?.id ?? "submit";
    const resolvedAction = options?.action;
    const inferredApproved =
      resolvedAction === "cancel" ? false : (approved ?? true);
    return {
      requestId: pending.requestId,
      selectedOptionId: primaryOptionId,
      approved: inferredApproved,
      ...(resolvedAction !== undefined ? { action: resolvedAction } : {}),
      ...(options?.customInput !== undefined ? { customInput: options.customInput } : {}),
      payload: {
        values: { ...values },
        ...(selectedOptionIds ? { selectedOptionIds: [...selectedOptionIds] } : {})
      }
    };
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
    const isColdEmpty = this.state.lastSeq === 0 && this.state.runId === null;
    const afterSeq = options.afterSeq ?? (isColdEmpty ? 0 : undefined);
    return client.resumeConversation(conversationUid, {
      ...options,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      onFrame: (frame) => {
        this.applyFrame(frame);
      }
    });
  }
}
