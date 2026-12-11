import type { AgentClient } from "@tidaltolabs/agent-client";
import type {
  AsyncTaskCreatedPayload,
  AsyncTaskRecord,
  AsyncTaskUpdatedPayload,
  SseEventFrame
} from "@tidaltolabs/agent-protocol";

export interface TaskBoardState {
  tasks: AsyncTaskRecord[];
  activeCount: number;
  loading: boolean;
  error: string | null;
}

export type TaskBoardListener = (state: TaskBoardState) => void;

const ACTIVE_STATUSES = new Set(["queued", "running"]);

function buildState(tasksMap: Map<string, AsyncTaskRecord>, loading: boolean, error: string | null): TaskBoardState {
  const tasks = Array.from(tasksMap.values());
  let activeCount = 0;
  for (const t of tasks) {
    if (ACTIVE_STATUSES.has(t.status)) {
      activeCount += 1;
    }
  }
  return { tasks, activeCount, loading, error };
}

/**
 * 异步交付任务空间看板控制器，统一合并 REST 拉取与 SSE 实时事件更新。
 */
export class TaskBoardController {
  private readonly tasksMap = new Map<string, AsyncTaskRecord>();
  private loading = false;
  private error: string | null = null;
  private readonly listeners = new Set<TaskBoardListener>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private consecutiveErrors = 0;
  private autoRefreshCtx: {
    client: AgentClient;
    conversationUid?: string;
    intervalMs: number;
    maxConsecutiveErrors: number;
  } | null = null;

  getState(): TaskBoardState {
    return buildState(this.tasksMap, this.loading, this.error);
  }

  subscribe(listener: TaskBoardListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  /**
   * 同步服务端全量任务列表快照并覆盖本地账本。
   */
  async refresh(client: AgentClient, conversationUid?: string): Promise<void> {
    this.loading = true;
    this.error = null;
    this.emit();
    try {
      const list = await client.listTasks(conversationUid ? { conversationUid } : undefined);
      this.tasksMap.clear();
      for (const item of list) {
        this.tasksMap.set(item.taskUid, item);
      }
      this.loading = false;
      this.consecutiveErrors = 0;
      this.emit();
    } catch (err) {
      this.loading = false;
      this.consecutiveErrors += 1;
      this.error = err instanceof Error ? err.message : String(err);
      if (
        this.autoRefreshCtx &&
        this.consecutiveErrors >= this.autoRefreshCtx.maxConsecutiveErrors
      ) {
        this.clearRefreshTimer();
      }
      this.emit();
      throw err;
    }
  }

  /**
   * 消费来自对话流中的 async_task_created / async_task_updated 事件帧并增量更新任务看板。
   */
  applyFrame(frame: SseEventFrame): void {
    if (frame.event === "async_task_created") {
      const p = frame.payload as AsyncTaskCreatedPayload;
      this.tasksMap.set(p.taskUid, {
        taskUid: p.taskUid,
        taskType: p.taskType,
        title: p.title,
        status: p.status,
        progressPct: 0,
        summaryPayload: p.summaryPayload
      });
      this.emit();
      this.ensureAutoRefreshTimer();
      return;
    }

    if (frame.event === "async_task_updated") {
      const p = frame.payload as AsyncTaskUpdatedPayload;
      const prev = this.tasksMap.get(p.taskUid);
      this.tasksMap.set(p.taskUid, {
        taskUid: p.taskUid,
        taskType: prev?.taskType ?? "async_job",
        title: prev?.title ?? p.taskUid,
        status: p.status,
        stage: p.stage ?? prev?.stage ?? null,
        progressPct: p.progressPct ?? prev?.progressPct ?? (p.status === "succeeded" ? 100 : 0),
        conversationUid: prev?.conversationUid,
        artifact: p.artifact ?? prev?.artifact ?? null,
        summaryPayload: prev?.summaryPayload,
        errorMessage: p.errorMessage ?? prev?.errorMessage ?? null
      });
      this.emit();
      if (ACTIVE_STATUSES.has(p.status)) {
        this.ensureAutoRefreshTimer();
      } else if (this.getState().activeCount === 0) {
        this.clearRefreshTimer();
      }
    }
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private ensureAutoRefreshTimer(): void {
    if (
      !this.autoRefreshCtx ||
      this.refreshTimer !== null ||
      this.getState().activeCount === 0 ||
      this.consecutiveErrors >= this.autoRefreshCtx.maxConsecutiveErrors
    ) {
      return;
    }
    const { client, conversationUid, intervalMs } = this.autoRefreshCtx;
    this.refreshTimer = setInterval(() => {
      void this.refresh(client, conversationUid)
        .then(() => {
          if (this.getState().activeCount === 0) {
            this.clearRefreshTimer();
          }
        })
        .catch(() => undefined);
    }, intervalMs);
  }

  /**
   * 注册任务看板周期自动轮询：存在进行中任务时按间隔拉取，归零后自动暂停并等待新任务重新唤醒。
   */
  startAutoRefresh(
    client: AgentClient,
    options: { conversationUid?: string; intervalMs?: number; maxConsecutiveErrors?: number } = {}
  ): () => void {
    this.clearRefreshTimer();
    this.consecutiveErrors = 0;
    this.autoRefreshCtx = {
      client,
      conversationUid: options.conversationUid,
      intervalMs: Math.max(200, options.intervalMs ?? 2000),
      maxConsecutiveErrors: Math.max(1, options.maxConsecutiveErrors ?? 3)
    };
    void this.refresh(client, options.conversationUid)
      .then(() => {
        this.ensureAutoRefreshTimer();
      })
      .catch(() => undefined);
    return () => {
      this.stopAutoRefresh();
    };
  }

  /**
   * 彻底停止自动轮询并清除上下文配置（建议在页面或组件卸载时调用）。
   */
  stopAutoRefresh(): void {
    this.clearRefreshTimer();
    this.autoRefreshCtx = null;
  }

  /**
   * 请求取消指定任务并立即将本地对应卡片置为 cancelled 以便 UI 即时响应。
   */
  async cancelTask(client: AgentClient, taskUid: string): Promise<boolean> {
    const res = await client.cancelTask(taskUid);
    if (res.cancelled) {
      const prev = this.tasksMap.get(taskUid);
      if (prev) {
        this.tasksMap.set(taskUid, { ...prev, status: "cancelled" });
        this.emit();
      }
    }
    return res.cancelled;
  }
}
