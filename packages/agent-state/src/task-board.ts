import type { TaskBoardClientPort } from "./client-ports.js";
import {
  TERMINAL_TASK_STATUSES,
  mergeTaskRecord,
  type AsyncTaskRecord,
  type SseEventFrame,
  type TaskStatus
} from "@tidaltolabs/agent-protocol";
import type { SubscribeOptions } from "./turn-controller.js";

export interface TaskBoardFilter {
  readonly status?: TaskStatus | "all";
  readonly taskType?: string;
  readonly search?: string;
}

export interface TaskBoardState {
  readonly tasks: readonly AsyncTaskRecord[];
  readonly filteredTasks: readonly AsyncTaskRecord[];
  readonly pagedTasks: readonly AsyncTaskRecord[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly filter: TaskBoardFilter;
  readonly activeCount: number;
  readonly loading: boolean;
  readonly error: string | null;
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

function matchesFilter(task: AsyncTaskRecord, filter: TaskBoardFilter): boolean {
  if (filter.status && filter.status !== "all" && task.status !== filter.status) return false;
  if (filter.taskType && task.taskType !== filter.taskType) return false;
  if (filter.search) {
    const q = filter.search.trim().toLowerCase();
    if (q && !`${task.title} ${task.taskType} ${task.taskUid}`.toLowerCase().includes(q)) {
      return false;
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
    if (ACTIVE_TASK_STATUSES.has(t.status)) activeCount += 1;
  }
  const filteredTasks = tasks.filter((t) => matchesFilter(t, filter));
  const total = filteredTasks.length;
  const safePageSize = Math.max(1, pageSize);
  const maxPage = Math.max(1, Math.ceil(total / safePageSize));
  const safePage = Math.min(Math.max(1, page), maxPage);
  const start = (safePage - 1) * safePageSize;
  return {
    tasks,
    filteredTasks,
    pagedTasks: filteredTasks.slice(start, start + safePageSize),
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
  private readonly liveTouched = new Map<string, number>();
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
  private refreshInFlightEpoch = -1;
  private refreshEpoch = 0;
  private autoRefreshToken = 0;
  private disposed = false;
  private consecutiveErrors = 0;
  private boundConversationUid: string | null = null;
  private autoRefreshCtx: {
    client: TaskBoardClientPort;
    conversationUid?: string;
    intervalMs: number;
    maxConsecutiveErrors: number;
    token: number;
  } | null = null;

  constructor(options: TaskBoardControllerOptions = {}) {
    const rawGrace = options.ghostGraceRefreshes;
    this.ghostGraceRefreshes =
      typeof rawGrace === "number" && Number.isFinite(rawGrace) ? Math.max(0, Math.floor(rawGrace)) : 1;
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
    if (options?.immediate) listener(this.state);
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
      for (const cb of this.completedCallbacks) cb(next);
    }
  }

  private syncPollingByActiveCount(): void {
    if (this.state.activeCount > 0) {
      this.ensureAutoRefreshTimer();
    } else {
      this.clearRefreshTimer();
    }
  }

  setFilter(patch: Partial<TaskBoardFilter>): void {
    this.filter = { ...this.filter, ...patch };
    this.page = 1;
    this.emit();
  }

  setPagination(page: number, pageSize?: number): void {
    if (pageSize !== undefined) this.pageSize = Math.max(1, pageSize);
    this.page = Math.max(1, page);
    this.emit();
  }

  setLiveOverride(taskUid: string, patch: Partial<AsyncTaskRecord>): void {
    const prev = this.liveOverrides.get(taskUid);
    this.liveOverrides.set(taskUid, { ...prev, ...patch });
    this.emit();
    this.syncPollingByActiveCount();
  }

  clearLiveOverride(taskUid?: string): void {
    if (taskUid !== undefined) {
      this.liveOverrides.delete(taskUid);
    } else {
      this.liveOverrides.clear();
    }
    this.emit();
    this.syncPollingByActiveCount();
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
    for (const listener of this.listeners) listener(this.state);
  }

  /**
   * 绑定或切换当前任务看板所属会话标识：
   * 切换时清空旧会话任务映射与 `activeCount`、使在途旧刷新失效并重绑定自动轮询目标会话（不永久销毁 `autoRefreshCtx`），
   * 避免切会话后残留旧任务或新会话出现活跃任务时无法恢复周期轮询。
   */
  bindConversation(conversationUid: string | null): void {
    const nextCid = conversationUid ?? null;
    if (nextCid === this.boundConversationUid) {
      if (this.autoRefreshCtx && (this.autoRefreshCtx.conversationUid ?? null) !== nextCid) {
        this.autoRefreshCtx.conversationUid = nextCid ?? undefined;
        this.clearRefreshTimer();
        this.syncPollingByActiveCount();
      }
      return;
    }
    this.refreshEpoch += 1;
    this.boundConversationUid = nextCid;
    this.refreshInFlight = null;
    this.refreshInFlightKey = null;
    this.refreshInFlightEpoch = -1;
    this.tasksMap.clear();
    this.liveOverrides.clear();
    this.liveTouched.clear();
    this.liveMissingCount.clear();
    this.clearRefreshTimer();
    this.consecutiveErrors = 0;
    this.emit();
    if (this.autoRefreshCtx) {
      this.autoRefreshCtx.conversationUid = nextCid ?? undefined;
      this.syncPollingByActiveCount();
    }
  }

  /**
   * 同步服务端全量任务列表快照并覆盖本地账本。
   * 传入 `conversationUid === undefined` 时保留既有 `boundConversationUid`。
   */
  async refresh(client: TaskBoardClientPort, conversationUid?: string): Promise<void> {
    if (this.disposed) return;
    const effectiveCid = conversationUid !== undefined ? conversationUid : this.boundConversationUid;
    const targetCid = effectiveCid ?? null;
    if (conversationUid !== undefined && this.boundConversationUid !== targetCid) {
      this.boundConversationUid = targetCid;
    }
    const targetKey = targetCid ?? "__ALL__";
    if (
      this.refreshInFlight &&
      this.refreshInFlightKey === targetKey &&
      this.refreshInFlightEpoch === this.refreshEpoch
    ) {
      return this.refreshInFlight;
    }
    const epoch = ++this.refreshEpoch;
    const refreshStartSeq = this.liveSeq;
    this.refreshInFlightKey = targetKey;
    this.refreshInFlightEpoch = epoch;
    const runPromise = (async () => {
      this.loading = true;
      this.error = null;
      this.emit();
      try {
        const list = await client.listTasks(targetCid ? { conversationUid: targetCid } : undefined);
        if (this.disposed || epoch !== this.refreshEpoch || this.boundConversationUid !== targetCid) {
          return;
        }
        this.reconcileServerSnapshot(list, targetCid ?? undefined, refreshStartSeq);
        this.loading = false;
        this.consecutiveErrors = 0;
        this.emit();
        if (this.state.activeCount === 0) this.clearRefreshTimer();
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
        this.refreshInFlightEpoch = -1;
      }
    }
  }

  private reconcileServerSnapshot(
    list: readonly AsyncTaskRecord[],
    conversationUid: string | undefined,
    refreshStartSeq: number
  ): void {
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
      if (TERMINAL_TASK_STATUSES.has(merged.status)) this.liveOverrides.delete(item.taskUid);
      const touchedSeq = this.liveTouched.get(item.taskUid);
      if (touchedSeq !== undefined && touchedSeq <= refreshStartSeq) {
        this.liveTouched.delete(item.taskUid);
      }
      if (prev) this.notifyIfNewlySucceeded(prev, merged);
    }
    for (const [uid, touchedSeq] of Array.from(this.liveTouched.entries())) {
      if (serverUids.has(uid)) continue;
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
    for (const uid of Array.from(this.liveOverrides.keys())) {
      if (!this.tasksMap.has(uid)) this.liveOverrides.delete(uid);
    }
  }

  /**
   * 消费来自对话流中的 async_task_created / async_task_updated 事件帧并增量更新任务看板。
   */
  applyFrame(frame: SseEventFrame, fallbackConversationUid?: string): void {
    if (this.disposed) return;
    if (frame.event === "async_task_created") {
      const p = frame.payload;
      const extraConv = typeof p.conversationUid === "string" ? p.conversationUid : undefined;
      const targetConv = extraConv ?? fallbackConversationUid;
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
      this.commitLiveTask(prev, merged);
      this.ensureAutoRefreshTimer();
      return;
    }
    if (frame.event === "async_task_updated") {
      const p = frame.payload;
      const prev = this.tasksMap.get(p.taskUid);
      const extraConv = typeof p.conversationUid === "string" ? p.conversationUid : undefined;
      const targetConv = extraConv ?? prev?.conversationUid ?? fallbackConversationUid;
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
      this.commitLiveTask(prev, merged);
      if (ACTIVE_TASK_STATUSES.has(merged.status)) {
        this.ensureAutoRefreshTimer();
      } else if (this.state.activeCount === 0) {
        this.clearRefreshTimer();
      }
    }
  }

  private commitLiveTask(prev: AsyncTaskRecord | undefined, merged: AsyncTaskRecord): void {
    this.tasksMap.set(merged.taskUid, merged);
    this.liveTouched.set(merged.taskUid, ++this.liveSeq);
    this.liveMissingCount.delete(merged.taskUid);
    if (TERMINAL_TASK_STATUSES.has(merged.status)) {
      this.liveOverrides.delete(merged.taskUid);
    }
    this.notifyIfNewlySucceeded(prev, merged);
    this.emit();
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
    const { client, intervalMs, token } = this.autoRefreshCtx;
    this.refreshTimer = setInterval(() => {
      if (this.disposed || token !== this.autoRefreshToken || !this.autoRefreshCtx) {
        this.clearRefreshTimer();
        return;
      }
      const targetCid = this.autoRefreshCtx.conversationUid;
      void this.refresh(client, targetCid)
        .then(() => {
          if (this.disposed || token !== this.autoRefreshToken) return;
          if (this.state.activeCount === 0) this.clearRefreshTimer();
        })
        .catch(() => undefined);
    }, intervalMs);
  }

  /**
   * 注册任务看板周期自动轮询：存在进行中任务时按间隔拉取，归零后自动暂停并等待新任务重新唤醒。
   */
  startAutoRefresh(
    client: TaskBoardClientPort,
    options: { conversationUid?: string; intervalMs?: number; maxConsecutiveErrors?: number } = {}
  ): () => void {
    if (this.disposed) return () => undefined;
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
        if (this.disposed || token !== this.autoRefreshToken) return;
        this.ensureAutoRefreshTimer();
      });
    return () => {
      if (token === this.autoRefreshToken) this.stopAutoRefresh();
    };
  }

  stopAutoRefresh(): void {
    this.autoRefreshToken += 1;
    this.clearRefreshTimer();
    this.autoRefreshCtx = null;
  }

  dispose(): void {
    this.disposed = true;
    this.autoRefreshToken += 1;
    this.refreshEpoch += 1;
    this.clearRefreshTimer();
    this.autoRefreshCtx = null;
    this.listeners.clear();
    this.completedCallbacks.clear();
  }

  async cancelTask(client: TaskBoardClientPort, taskUid: string): Promise<boolean> {
    if (this.disposed) return false;
    const res = await client.cancelTask(taskUid);
    if (this.disposed) return res.cancelled;
    if (res.cancelled) {
      const hadOverride = this.liveOverrides.delete(taskUid);
      const prev = this.tasksMap.get(taskUid);
      if (prev) {
        // 经由 mergeTaskRecord 坚守终态单调保护，防止已 succeeded/failed/expired 任务被倒退改为 cancelled
        const merged = mergeTaskRecord(prev, { taskUid, status: "cancelled" });
        this.tasksMap.set(taskUid, merged);
        if (merged.status !== prev.status || hadOverride) {
          this.emit();
          if (this.state.activeCount === 0) this.clearRefreshTimer();
        }
      } else if (hadOverride) {
        this.emit();
        if (this.state.activeCount === 0) this.clearRefreshTimer();
      }
    }
    return res.cancelled;
  }
}
