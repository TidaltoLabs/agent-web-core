import type { AgentClient } from "@tidaltolabs/agent-client";
import {
  mergeTaskRecord,
  type AsyncTaskCreatedPayload,
  type AsyncTaskRecord,
  type AsyncTaskUpdatedPayload,
  type SseEventFrame,
  type TaskStatus
} from "@tidaltolabs/agent-protocol";
import type { SubscribeOptions } from "./turn-controller.js";

export interface TaskBoardFilter {
  status?: TaskStatus | "all";
  taskType?: string;
  search?: string;
}

export interface TaskBoardState {
  tasks: AsyncTaskRecord[];
  filteredTasks: AsyncTaskRecord[];
  pagedTasks: AsyncTaskRecord[];
  total: number;
  page: number;
  pageSize: number;
  filter: TaskBoardFilter;
  activeCount: number;
  loading: boolean;
  error: string | null;
}

export type TaskBoardListener = (state: TaskBoardState) => void;
export type TaskCompletedCallback = (task: AsyncTaskRecord) => void;

export interface TaskBoardControllerOptions {
  pageSize?: number;
  onTaskCompleted?: TaskCompletedCallback;
  /** SSE 实时任务持续未出现在服务端列表中的容忍刷新次数（默认 1，超过后彻底淘汰防幽灵任务）。 */
  ghostGraceRefreshes?: number;
}

/** 仍处于活跃推进态、需要保持轮询的任务状态集合。 */
export const ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["queued", "running"]);
const TERMINAL_TASK_STATUSES = new Set<TaskStatus>(["succeeded", "failed", "cancelled", "interrupted", "expired"]);

function matchesFilter(task: AsyncTaskRecord, filter: TaskBoardFilter): boolean {
  if (filter.status && filter.status !== "all" && task.status !== filter.status) {
    return false;
  }
  if (filter.taskType && task.taskType !== filter.taskType) {
    return false;
  }
  if (filter.search) {
    const q = filter.search.trim().toLowerCase();
    if (q) {
      const hay = `${task.title} ${task.taskType} ${task.taskUid}`.toLowerCase();
      if (!hay.includes(q)) {
        return false;
      }
    }
  }
  return true;
}

function buildState(
  tasksMap: Map<string, AsyncTaskRecord>,
  liveOverrides: Map<string, Partial<AsyncTaskRecord>>,
  filter: TaskBoardFilter,
  page: number,
  pageSize: number,
  loading: boolean,
  error: string | null
): TaskBoardState {
  const tasks = Array.from(tasksMap.values()).map((item) => {
    const ov = liveOverrides.get(item.taskUid);
    return ov ? mergeTaskRecord(item, { ...ov, taskUid: item.taskUid }) : item;
  });
  let activeCount = 0;
  for (const t of tasks) {
    if (ACTIVE_TASK_STATUSES.has(t.status)) {
      activeCount += 1;
    }
  }
  const filteredTasks = tasks.filter((t) => matchesFilter(t, filter));
  const total = filteredTasks.length;
  const safePageSize = Math.max(1, pageSize);
  const maxPage = Math.max(1, Math.ceil(total / safePageSize));
  const safePage = Math.min(Math.max(1, page), maxPage);
  const start = (safePage - 1) * safePageSize;
  const pagedTasks = filteredTasks.slice(start, start + safePageSize);
  return {
    tasks,
    filteredTasks,
    pagedTasks,
    total,
    page: safePage,
    pageSize: safePageSize,
    filter: { ...filter },
    activeCount,
    loading,
    error
  };
}

/**
 * 异步交付任务空间看板控制器：
 * 缓存不可变快照引用（原生兼容 React 18/19 `useSyncExternalStore`），合并 REST 拉取与 SSE 实时事件更新。
 */
export class TaskBoardController {
  private readonly tasksMap = new Map<string, AsyncTaskRecord>();
  private readonly liveOverrides = new Map<string, Partial<AsyncTaskRecord>>();
  /** 记录实时 SSE 触达任务的逻辑序号，防 refresh 在途竞态与跨会话串台 */
  private readonly liveTouched = new Map<string, number>();
  /** 记录 SSE 实时任务连续未在服务端快照出现的刷新次数，用于幽灵任务回收 */
  private readonly liveMissingCount = new Map<string, number>();
  private readonly ghostGraceRefreshes: number;
  private liveSeq = 0;
  private filter: TaskBoardFilter = {};
  private page = 1;
  private pageSize = 20;
  private loading = false;
  private error: string | null = null;
  private state: TaskBoardState;
  private readonly listeners = new Set<TaskBoardListener>();
  private readonly completedCallbacks = new Set<TaskCompletedCallback>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshInFlightKey: string | null = null;
  private refreshEpoch = 0;
  private autoRefreshToken = 0;
  private disposed = false;
  private consecutiveErrors = 0;
  private boundConversationUid: string | null = null;
  private autoRefreshCtx: {
    client: AgentClient;
    conversationUid?: string;
    intervalMs: number;
    maxConsecutiveErrors: number;
    token: number;
  } | null = null;

  constructor(options: TaskBoardControllerOptions = {}) {
    const rawGrace = options.ghostGraceRefreshes;
    this.ghostGraceRefreshes =
      typeof rawGrace === "number" && Number.isFinite(rawGrace)
        ? Math.max(0, Math.floor(rawGrace))
        : 1;
    if (options.pageSize !== undefined) {
      this.pageSize = Math.max(1, options.pageSize);
    }
    if (options.onTaskCompleted) {
      this.completedCallbacks.add(options.onTaskCompleted);
    }
    this.state = buildState(
      this.tasksMap,
      this.liveOverrides,
      this.filter,
      this.page,
      this.pageSize,
      this.loading,
      this.error
    );
  }

  getState = (): TaskBoardState => this.state;

  subscribe = (listener: TaskBoardListener, options?: SubscribeOptions): (() => void) => {
    this.listeners.add(listener);
    if (options?.immediate) {
      listener(this.state);
    }
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * 订阅任务首次到达 succeeded 终态的通知回调（返回取消订阅函数）。
   */
  onTaskCompleted(cb: TaskCompletedCallback): () => void {
    this.completedCallbacks.add(cb);
    return () => {
      this.completedCallbacks.delete(cb);
    };
  }

  private notifyIfNewlySucceeded(prev: AsyncTaskRecord | undefined, next: AsyncTaskRecord): void {
    if (next.status === "succeeded" && prev?.status !== "succeeded") {
      for (const cb of this.completedCallbacks) {
        cb(next);
      }
    }
  }

  /**
   * 更新任务过滤条件并自动回到第 1 页。
   */
  setFilter(patch: Partial<TaskBoardFilter>): void {
    this.filter = { ...this.filter, ...patch };
    this.page = 1;
    this.emit();
  }

  /**
   * 切换分页页码或每页条数。
   */
  setPagination(page: number, pageSize?: number): void {
    if (pageSize !== undefined) {
      this.pageSize = Math.max(1, pageSize);
    }
    this.page = Math.max(1, page);
    this.emit();
  }

  /**
   * 写入外部即时覆盖字段（如本地预览进度或自定义状态），渲染时自动合并到账本快照。
   */
  setLiveOverride(taskUid: string, patch: Partial<AsyncTaskRecord>): void {
    const prev = this.liveOverrides.get(taskUid);
    this.liveOverrides.set(taskUid, { ...prev, ...patch });
    this.emit();
    if (this.state.activeCount > 0) {
      this.ensureAutoRefreshTimer();
    } else {
      this.clearRefreshTimer();
    }
  }

  /**
   * 清除指定或全部外部覆盖字段。
   */
  clearLiveOverride(taskUid?: string): void {
    if (taskUid !== undefined) {
      this.liveOverrides.delete(taskUid);
    } else {
      this.liveOverrides.clear();
    }
    this.emit();
    if (this.state.activeCount > 0) {
      this.ensureAutoRefreshTimer();
    } else {
      this.clearRefreshTimer();
    }
  }

  private emit(): void {
    this.state = buildState(
      this.tasksMap,
      this.liveOverrides,
      this.filter,
      this.page,
      this.pageSize,
      this.loading,
      this.error
    );
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  /**
   * 显式绑定或切换当前任务看板所属的会话标识，屏蔽来自其他会话的迟到/串台实时任务帧。
   */
  bindConversation(conversationUid: string | null): void {
    const nextCid = conversationUid ?? null;
    if (nextCid !== this.boundConversationUid) {
      this.refreshEpoch += 1;
      this.stopAutoRefresh();
      this.boundConversationUid = nextCid;
      return;
    }
    if (this.autoRefreshCtx && (this.autoRefreshCtx.conversationUid ?? null) !== nextCid) {
      this.stopAutoRefresh();
    }
    this.boundConversationUid = nextCid;
  }

  /**
   * 同步服务端全量任务列表快照并覆盖本地账本。
   */
  async refresh(client: AgentClient, conversationUid?: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    const targetCid = conversationUid ?? null;
    this.boundConversationUid = targetCid;
    const targetKey = conversationUid ?? "__ALL__";
    if (this.refreshInFlight && this.refreshInFlightKey === targetKey) {
      return this.refreshInFlight;
    }
    const epoch = ++this.refreshEpoch;
    const refreshStartSeq = this.liveSeq;
    this.refreshInFlightKey = targetKey;
    const runPromise = (async () => {
      this.loading = true;
      this.error = null;
      this.emit();
      try {
        const list = await client.listTasks(conversationUid ? { conversationUid } : undefined);
        if (this.disposed || epoch !== this.refreshEpoch || this.boundConversationUid !== targetCid) {
          return;
        }
        const prevSnapshot = new Map(this.tasksMap);
        const serverUids = new Set<string>();
        this.tasksMap.clear();
        for (const item of list) {
          serverUids.add(item.taskUid);
          this.liveMissingCount.delete(item.taskUid);
          const prev = prevSnapshot.get(item.taskUid);
          const touchedBeforeCheck = this.liveTouched.get(item.taskUid);
          const merged =
            prev &&
            touchedBeforeCheck !== undefined &&
            touchedBeforeCheck > refreshStartSeq &&
            !TERMINAL_TASK_STATUSES.has(item.status)
              ? mergeTaskRecord(item, prev)
              : mergeTaskRecord(prev, item);
          this.tasksMap.set(item.taskUid, merged);
          if (TERMINAL_TASK_STATUSES.has(merged.status)) {
            this.liveOverrides.delete(item.taskUid);
          }
          const touchedSeq = this.liveTouched.get(item.taskUid);
          if (touchedSeq !== undefined && touchedSeq <= refreshStartSeq) {
            this.liveTouched.delete(item.taskUid);
          }
          if (prev) {
            this.notifyIfNewlySucceeded(prev, merged);
          }
        }
        // 保留 refresh 在途期间新到达的 SSE 任务，对持续缺失超过容忍次数的幽灵任务或跨会话任务彻底淘汰
        for (const [uid, touchedSeq] of Array.from(this.liveTouched.entries())) {
          if (serverUids.has(uid)) {
            continue;
          }
          const liveRec = prevSnapshot.get(uid);
          if (!liveRec) {
            this.liveTouched.delete(uid);
            this.liveMissingCount.delete(uid);
            continue;
          }
          const sameConversation =
            !conversationUid || !liveRec.conversationUid || liveRec.conversationUid === conversationUid;
          if (!sameConversation) {
            this.liveTouched.delete(uid);
            this.liveMissingCount.delete(uid);
            this.liveOverrides.delete(uid);
            continue;
          }
          if (touchedSeq > refreshStartSeq) {
            this.liveMissingCount.delete(uid);
            this.tasksMap.set(uid, liveRec);
            continue;
          }
          const nextMiss = (this.liveMissingCount.get(uid) ?? 0) + 1;
          if (nextMiss <= this.ghostGraceRefreshes) {
            this.liveMissingCount.set(uid, nextMiss);
            this.tasksMap.set(uid, liveRec);
          } else {
            this.liveTouched.delete(uid);
            this.liveMissingCount.delete(uid);
            this.liveOverrides.delete(uid);
          }
        }
        // 同步清理已不存在于账本中的过期覆盖项
        for (const uid of Array.from(this.liveOverrides.keys())) {
          if (!this.tasksMap.has(uid)) {
            this.liveOverrides.delete(uid);
          }
        }
        this.loading = false;
        this.consecutiveErrors = 0;
        this.emit();
        if (this.state.activeCount === 0) {
          this.clearRefreshTimer();
        }
      } catch (err) {
        if (this.disposed || epoch !== this.refreshEpoch || this.boundConversationUid !== targetCid) {
          return;
        }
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
    })();
    this.refreshInFlight = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this.refreshInFlight === runPromise) {
        this.refreshInFlight = null;
        this.refreshInFlightKey = null;
      }
    }
  }

  /**
   * 消费来自对话流中的 async_task_created / async_task_updated 事件帧并增量更新任务看板。
   */
  applyFrame(frame: SseEventFrame, fallbackConversationUid?: string): void {
    if (this.disposed) {
      return;
    }
    if (frame.event === "async_task_created") {
      const p = frame.payload as AsyncTaskCreatedPayload & { conversationUid?: string | null };
      const targetConv = p.conversationUid ?? fallbackConversationUid;
      if (this.boundConversationUid && targetConv && targetConv !== this.boundConversationUid) {
        return;
      }
      const prev = this.tasksMap.get(p.taskUid);
      const merged = mergeTaskRecord(prev, {
        taskUid: p.taskUid,
        taskType: p.taskType,
        title: p.title,
        status: p.status,
        ...(targetConv ? { conversationUid: targetConv } : {}),
        summaryPayload: p.summaryPayload
      });
      this.tasksMap.set(p.taskUid, merged);
      this.liveTouched.set(p.taskUid, ++this.liveSeq);
      this.liveMissingCount.delete(p.taskUid);
      if (TERMINAL_TASK_STATUSES.has(merged.status)) {
        this.liveOverrides.delete(p.taskUid);
      }
      this.notifyIfNewlySucceeded(prev, merged);
      this.emit();
      this.ensureAutoRefreshTimer();
      return;
    }

    if (frame.event === "async_task_updated") {
      const p = frame.payload as AsyncTaskUpdatedPayload & { conversationUid?: string | null };
      const prev = this.tasksMap.get(p.taskUid);
      const targetConv = p.conversationUid ?? prev?.conversationUid ?? fallbackConversationUid;
      if (this.boundConversationUid && targetConv && targetConv !== this.boundConversationUid) {
        return;
      }
      const merged = mergeTaskRecord(prev, {
        taskUid: p.taskUid,
        status: p.status,
        stage: p.stage,
        progressPct: p.progressPct ?? undefined,
        ...(targetConv ? { conversationUid: targetConv } : {}),
        artifact: p.artifact,
        errorMessage: p.errorMessage
      });
      this.tasksMap.set(p.taskUid, merged);
      this.liveTouched.set(p.taskUid, ++this.liveSeq);
      this.liveMissingCount.delete(p.taskUid);
      if (TERMINAL_TASK_STATUSES.has(merged.status)) {
        this.liveOverrides.delete(p.taskUid);
      }
      this.notifyIfNewlySucceeded(prev, merged);
      this.emit();
      if (ACTIVE_TASK_STATUSES.has(merged.status)) {
        this.ensureAutoRefreshTimer();
      } else if (this.state.activeCount === 0) {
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
      this.disposed ||
      !this.autoRefreshCtx ||
      this.refreshTimer !== null ||
      this.state.activeCount === 0 ||
      this.consecutiveErrors >= this.autoRefreshCtx.maxConsecutiveErrors
    ) {
      return;
    }
    const { client, conversationUid, intervalMs, token } = this.autoRefreshCtx;
    this.refreshTimer = setInterval(() => {
      if (this.disposed || token !== this.autoRefreshToken) {
        this.clearRefreshTimer();
        return;
      }
      void this.refresh(client, conversationUid)
        .then(() => {
          if (this.disposed || token !== this.autoRefreshToken) {
            return;
          }
          if (this.state.activeCount === 0) {
            this.clearRefreshTimer();
          }
        })
        .catch(() => undefined);
    }, intervalMs);
  }

  /**
   * 注册任务看板周期自动轮询：存在进行中任务时按间隔拉取，归零后自动暂停并等待新任务重新唤醒。
   * 通过单调递增 `autoRefreshToken` 实现代际隔离，旧 stop() 回调不会误停新启动的轮询。
   */
  startAutoRefresh(
    client: AgentClient,
    options: { conversationUid?: string; intervalMs?: number; maxConsecutiveErrors?: number } = {}
  ): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    this.clearRefreshTimer();
    const token = ++this.autoRefreshToken;
    this.consecutiveErrors = 0;
    this.boundConversationUid = options.conversationUid ?? null;
    this.autoRefreshCtx = {
      client,
      conversationUid: options.conversationUid,
      intervalMs: Math.max(200, options.intervalMs ?? 2000),
      maxConsecutiveErrors: Math.max(1, options.maxConsecutiveErrors ?? 3),
      token
    };
    void this.refresh(client, options.conversationUid)
      .catch(() => undefined)
      .finally(() => {
        if (this.disposed || token !== this.autoRefreshToken) {
          return;
        }
        this.ensureAutoRefreshTimer();
      });
    return () => {
      if (token === this.autoRefreshToken) {
        this.stopAutoRefresh();
      }
    };
  }

  /**
   * 彻底停止自动轮询并清除上下文配置（建议在页面或组件卸载时调用）。
   */
  stopAutoRefresh(): void {
    this.autoRefreshToken += 1;
    this.clearRefreshTimer();
    this.autoRefreshCtx = null;
  }

  /**
   * 彻底销毁控制器：停止自动轮询、使在途刷新失效并清理全部监听回调。
   */
  dispose(): void {
    this.disposed = true;
    this.autoRefreshToken += 1;
    this.refreshEpoch += 1;
    this.clearRefreshTimer();
    this.autoRefreshCtx = null;
    this.listeners.clear();
    this.completedCallbacks.clear();
  }

  /**
   * 请求取消指定任务并立即将本地对应卡片置为 cancelled 以便 UI 即时响应。
   */
  async cancelTask(client: AgentClient, taskUid: string): Promise<boolean> {
    const res = await client.cancelTask(taskUid);
    if (res.cancelled) {
      this.liveOverrides.delete(taskUid);
      const prev = this.tasksMap.get(taskUid);
      if (prev) {
        this.tasksMap.set(taskUid, { ...prev, status: "cancelled" });
        this.emit();
        if (this.state.activeCount === 0) {
          this.clearRefreshTimer();
        }
      }
    }
    return res.cancelled;
  }
}
