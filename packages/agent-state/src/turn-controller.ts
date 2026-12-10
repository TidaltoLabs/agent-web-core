import type { AgentClient, HitlResolution, StreamRunOptions } from "@tidaltolabs/agent-client";
import type { SseEventFrame } from "@tidaltolabs/agent-protocol";
import { createInitialTurnState, reduceTurnFrame, type TurnViewState } from "./turn-reducer.js";

export type TurnStateListener = (state: TurnViewState) => void;

/**
 * 零框架依赖的单轮交互状态控制器：
 * 支持事件订阅、SSE 流驱动、刷新恢复，以及思考/步骤卡片展开与折叠控制。
 */
export class TurnController {
  private state: TurnViewState = createInitialTurnState();
  private readonly listeners = new Set<TurnStateListener>();

  getState(): TurnViewState {
    return this.state;
  }

  subscribe(listener: TurnStateListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(next: TurnViewState): void {
    if (next === this.state) {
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
   * 消费单个事件帧并通知全部订阅方。
   */
  applyFrame(frame: SseEventFrame): void {
    this.setState(reduceTurnFrame(this.state, frame));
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
   * 根据当前挂起的 HITL 请求与用户选项快速组装标准确认回执。
   */
  buildHitlResolution(
    selectedOptionId: string,
    approved?: boolean,
    payload?: Record<string, unknown>
  ): HitlResolution | null {
    const pending = this.state.pendingHitl;
    if (!pending) {
      return null;
    }
    const inferredApproved = approved ?? !/^(reject|cancel|deny|abort)$/i.test(selectedOptionId);
    return {
      requestId: pending.requestId,
      selectedOptionId,
      approved: inferredApproved,
      ...(payload !== undefined ? { payload } : {})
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
   * 页面加载或重新激活会话时探测活跃 run 并自动续流归约。
   */
  async resumeIfActive(
    client: AgentClient,
    conversationUid: string,
    options: Omit<StreamRunOptions, "conversationUid" | "onFrame"> = {}
  ): Promise<string | null> {
    return client.resumeConversation(conversationUid, {
      ...options,
      onFrame: (frame) => {
        this.applyFrame(frame);
      }
    });
  }
}
