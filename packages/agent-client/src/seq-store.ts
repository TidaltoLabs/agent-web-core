/**
 * 单次流式运行的断点进度记录，用于断线重连及页面 F5 刷新续流。
 */
export interface RunCheckpoint {
  conversationUid?: string;
  runId: string;
  lastSeq: number;
  updatedAt: number;
}

/**
 * 浏览器或宿主环境可注入的键值存储最小接口契约。
 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * 内存断点存储容量与 TTL 淘汰配置。
 */
export interface MemorySeqStoreOptions {
  /** 最大保留记录条数（默认 64）。 */
  maxEntries?: number;
  /** 记录过期时间毫秒数（默认 86_400_000，即 24 小时；<= 0 表示不过期）。 */
  ttlMs?: number;
  /** 可注入时钟函数（默认 Date.now）。 */
  now?: () => number;
}

/**
 * SessionStorage 断点存储配置（在容量/TTL 基础上增加按 runId 节流写入配置）。
 */
export interface SessionStorageSeqStoreOptions extends MemorySeqStoreOptions {
  /** 按 runId 的 Leading + Trailing 节流间隔毫秒数（默认 250；0 表示每次同步直写）。 */
  writeThrottleMs?: number;
}

/**
 * 断点 seq 存储契约，可按需对接 sessionStorage、localStorage 或内存。
 */
export interface SeqCheckpointStore {
  getRunCheckpoint(runId: string): RunCheckpoint | null;
  saveRunCheckpoint(checkpoint: RunCheckpoint): void;
  clearRunCheckpoint(runId: string): void;
  getConversationRun(conversationUid: string): RunCheckpoint | null;
  clearConversationRun(conversationUid: string): void;
  /** 将节流缓冲中的最新断点记录立即同步刷盘（可选实现）。 */
  flush?(): void;
  /** 刷盘并释放内部定时器资源（可选实现）。 */
  dispose?(): void;
}

interface StoredRunCheckpoint extends RunCheckpoint {
  _savedAt?: number;
}

interface StorageIndexEntry {
  runId: string;
  conversationUid?: string;
  savedAt: number;
}

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_TTL_MS = 86_400_000;
const DEFAULT_WRITE_THROTTLE_MS = 250;

function stripInternalMeta(rec: StoredRunCheckpoint): RunCheckpoint {
  const { _savedAt: _ignored, ...clean } = rec;
  return clean;
}

function isExpiredEntry(
  savedAt: number | undefined,
  updatedAt: number,
  nowMs: number,
  ttlMs: number
): boolean {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    return false;
  }
  // 优先使用内部 _savedAt 判定 TTL，兼容合成 updatedAt: 1/100/200；无 _savedAt 历史条目仅在其 updatedAt > 0 时参与 TTL
  const refTs = savedAt !== undefined ? savedAt : updatedAt > 0 ? updatedAt : undefined;
  if (refTs === undefined) {
    return false;
  }
  return nowMs - refTs > ttlMs;
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const errObj = err as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof errObj.name === "string" ? errObj.name : "";
  const code = typeof errObj.code === "number" ? errObj.code : -1;
  const message = typeof errObj.message === "string" ? errObj.message : "";
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    code === 22 ||
    code === 1014 ||
    /quota/i.test(name) ||
    /quota/i.test(message)
  );
}

/**
 * 纯内存断点 seq 存储实现（Node 单元测试及 SSR 默认适配器），内置容量淘汰、TTL 与同会话旧 run 清理。
 */
export class MemorySeqCheckpointStore implements SeqCheckpointStore {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly byRun = new Map<string, { data: RunCheckpoint; savedAt: number }>();
  private readonly byConversation = new Map<string, string>();

  constructor(options: MemorySeqStoreOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private pruneExpired(nowMs: number): void {
    for (const [runId, entry] of Array.from(this.byRun.entries())) {
      if (isExpiredEntry(entry.savedAt, entry.data.updatedAt, nowMs, this.ttlMs)) {
        this.clearRunCheckpoint(runId);
      }
    }
  }

  getRunCheckpoint(runId: string): RunCheckpoint | null {
    const entry = this.byRun.get(runId);
    if (!entry) {
      return null;
    }
    if (isExpiredEntry(entry.savedAt, entry.data.updatedAt, this.now(), this.ttlMs)) {
      this.clearRunCheckpoint(runId);
      return null;
    }
    return { ...entry.data };
  }

  saveRunCheckpoint(checkpoint: RunCheckpoint): void {
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    // 同会话启动新 runId 覆盖时自动清理旧 runId 记录，防止孤儿键堆积
    if (checkpoint.conversationUid) {
      const prevRunId = this.byConversation.get(checkpoint.conversationUid);
      if (prevRunId && prevRunId !== checkpoint.runId) {
        this.byRun.delete(prevRunId);
      }
    }

    const existing = this.byRun.get(checkpoint.runId);
    if (existing?.data.conversationUid && existing.data.conversationUid !== checkpoint.conversationUid) {
      if (this.byConversation.get(existing.data.conversationUid) === checkpoint.runId) {
        this.byConversation.delete(existing.data.conversationUid);
      }
    }

    // 删除后重插以刷新最旧淘汰顺序
    this.byRun.delete(checkpoint.runId);
    const copy: RunCheckpoint = { ...checkpoint };
    this.byRun.set(checkpoint.runId, { data: copy, savedAt: nowMs });
    if (checkpoint.conversationUid) {
      this.byConversation.set(checkpoint.conversationUid, checkpoint.runId);
    }

    while (this.byRun.size > this.maxEntries) {
      const oldestKey = this.byRun.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.clearRunCheckpoint(oldestKey);
    }
  }

  clearRunCheckpoint(runId: string): void {
    const existing = this.byRun.get(runId);
    this.byRun.delete(runId);
    if (existing?.data.conversationUid && this.byConversation.get(existing.data.conversationUid) === runId) {
      this.byConversation.delete(existing.data.conversationUid);
    }
  }

  getConversationRun(conversationUid: string): RunCheckpoint | null {
    const runId = this.byConversation.get(conversationUid);
    if (!runId) {
      return null;
    }
    return this.getRunCheckpoint(runId);
  }

  clearConversationRun(conversationUid: string): void {
    const runId = this.byConversation.get(conversationUid);
    this.byConversation.delete(conversationUid);
    if (runId) {
      this.byRun.delete(runId);
    }
  }

  flush(): void {
    // 内存适配器即时落位，无待刷缓冲
  }

  dispose(): void {
    // 内存适配器无定时器资源
  }
}

/**
 * 基于浏览器 sessionStorage 的断点存储（无 DOM 时安全回退内存）：
 * 支持 Leading+Trailing 按 runId 节流、内部 `_savedAt` TTL、`${prefix}__index__` 容量淘汰、
 * 同会话旧 run 孤儿键清理以及 QuotaExceededError 逐批淘汰重试恢复（不永久禁用存储）。
 */
export class SessionStorageSeqStore implements SeqCheckpointStore {
  private readonly prefix: string;
  private readonly storage: StorageLike | null;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly writeThrottleMs: number;
  private readonly fallback: MemorySeqCheckpointStore;
  /** 仅在非配额硬错误（如 SecurityError）时永久标记存储不可用 */
  private storageUnavailable = false;
  private readonly pendingWrites = new Map<string, StoredRunCheckpoint>();
  private readonly lastWriteAt = new Map<string, number>();
  private readonly unpersistedRuns = new Map<string, StoredRunCheckpoint>();
  private readonly unpersistedByConv = new Map<string, string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    prefix = "agent_kit_ckpt:",
    storage?: StorageLike | null,
    options: SessionStorageSeqStoreOptions = {}
  ) {
    this.prefix = prefix;
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
    this.writeThrottleMs = Math.max(0, options.writeThrottleMs ?? DEFAULT_WRITE_THROTTLE_MS);
    this.fallback = new MemorySeqCheckpointStore({
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
      now: this.now
    });
    if (storage !== undefined) {
      this.storage = storage;
    } else {
      const globalObj = globalThis as { sessionStorage?: StorageLike };
      this.storage = globalObj.sessionStorage ?? null;
    }
  }

  private runKey(runId: string): string {
    return `${this.prefix}run:${runId}`;
  }

  private convKey(conversationUid: string): string {
    return `${this.prefix}conv:${conversationUid}`;
  }

  private get indexKey(): string {
    return `${this.prefix}__index__`;
  }

  private cancelFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer !== null) {
      return;
    }
    const timer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, Math.max(0, delayMs));
    // Node 环境避免挂起定时器阻塞进程退出
    (timer as { unref?: () => void }).unref?.();
    this.flushTimer = timer;
  }

  private markStorageUnavailable(): void {
    this.storageUnavailable = true;
    this.cancelFlushTimer();
    this.pendingWrites.clear();
    this.unpersistedRuns.clear();
    this.unpersistedByConv.clear();
  }

  private dropPendingAndClock(runId: string): void {
    this.pendingWrites.delete(runId);
    this.lastWriteAt.delete(runId);
    if (this.pendingWrites.size === 0) {
      this.cancelFlushTimer();
    }
  }

  private readRawCheckpointFromStorage(runId: string): StoredRunCheckpoint | null {
    if (!this.storage || this.storageUnavailable) {
      return null;
    }
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.runKey(runId));
    } catch {
      this.markStorageUnavailable();
      return null;
    }
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as StoredRunCheckpoint;
      if (!parsed || typeof parsed !== "object" || typeof parsed.runId !== "string") {
        throw new Error("无效的断点记录结构");
      }
      return parsed;
    } catch {
      // 仅针对单条损坏 JSON 做局部删除恢复，不误禁用整个存储
      try {
        this.storage.removeItem(this.runKey(runId));
      } catch (rmErr) {
        if (!isQuotaExceededError(rmErr)) {
          this.markStorageUnavailable();
        }
      }
      this.fallback.clearRunCheckpoint(runId);
      return null;
    }
  }

  private readIndex(): StorageIndexEntry[] {
    if (!this.storage || this.storageUnavailable) {
      return [];
    }
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.indexKey);
    } catch {
      this.markStorageUnavailable();
      return [];
    }
    if (!raw) {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter(
        (item): item is StorageIndexEntry =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as StorageIndexEntry).runId === "string" &&
          typeof (item as StorageIndexEntry).savedAt === "number"
      );
    } catch {
      try {
        this.storage.removeItem(this.indexKey);
      } catch {
        // 忽略损坏索引清理异常
      }
      return [];
    }
  }

  private removeFromStorageQuietly(runId: string, conversationUid?: string): void {
    if (!this.storage || this.storageUnavailable) {
      return;
    }
    try {
      this.storage.removeItem(this.runKey(runId));
      if (conversationUid) {
        const bound = this.storage.getItem(this.convKey(conversationUid));
        if (bound === runId) {
          this.storage.removeItem(this.convKey(conversationUid));
        }
      }
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        this.markStorageUnavailable();
      }
    }
  }

  private recordUnpersisted(stored: StoredRunCheckpoint): void {
    // 降级为 storageUnavailable 后不再写入 unpersisted，确保统一由 fallback 承接最新游标
    if (this.storageUnavailable) {
      return;
    }
    this.unpersistedRuns.set(stored.runId, { ...stored });
    if (stored.conversationUid) {
      this.unpersistedByConv.set(stored.conversationUid, stored.runId);
    }
  }

  private clearUnpersisted(runId: string): void {
    const existing = this.unpersistedRuns.get(runId);
    this.unpersistedRuns.delete(runId);
    if (existing?.conversationUid && this.unpersistedByConv.get(existing.conversationUid) === runId) {
      this.unpersistedByConv.delete(existing.conversationUid);
    }
  }

  private setItemWithQuotaRecovery(
    key: string,
    value: string | (() => string),
    protectRunId: string,
    index: StorageIndexEntry[],
    evictedEntries: StoredRunCheckpoint[]
  ): boolean {
    if (!this.storage || this.storageUnavailable) {
      return false;
    }
    while (true) {
      if (this.storageUnavailable) {
        return false;
      }
      // 每次重试前实时求值，确保淘汰 victim 后写回的索引 JSON 已移除旧条目并真实缩小体积
      const serializedValue = typeof value === "function" ? value() : value;
      try {
        this.storage.setItem(key, serializedValue);
        return true;
      } catch (err) {
        if (!isQuotaExceededError(err)) {
          this.markStorageUnavailable();
          return false;
        }
        // 寻找最旧的且非当前保护 runId 的索引条目淘汰腾空间
        const victimIdx = index.findIndex((entry) => entry.runId !== protectRunId);
        if (victimIdx === -1) {
          return false;
        }
        const [victim] = index.splice(victimIdx, 1);
        if (victim) {
          const snapshot = this.readRawCheckpointFromStorage(victim.runId);
          if (snapshot) {
            evictedEntries.push(snapshot);
          }
          this.removeFromStorageQuietly(victim.runId, victim.conversationUid);
        }
      }
    }
  }

  private rollbackPartialPersist(
    stored: StoredRunCheckpoint,
    wroteRunKey: boolean,
    wroteConvKey: boolean,
    remainingIndex: StorageIndexEntry[],
    evictedForQuota: StoredRunCheckpoint[]
  ): void {
    if (!this.storage || this.storageUnavailable) {
      return;
    }
    // 尽力回滚本轮新写入的 runKey/convKey，避免写入半截造成孤儿键
    try {
      if (wroteConvKey && stored.conversationUid) {
        const bound = this.storage.getItem(this.convKey(stored.conversationUid));
        if (bound === stored.runId) {
          this.storage.removeItem(this.convKey(stored.conversationUid));
        }
      }
      if (wroteRunKey) {
        this.storage.removeItem(this.runKey(stored.runId));
      }
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        this.markStorageUnavailable();
        return;
      }
    }
    // 尝试回写剔除了已淘汰条目后的精简索引，保持索引与实际存储一致
    const compactedIndex = remainingIndex.filter(
      (entry) => entry.runId !== stored.runId && !evictedForQuota.some((ev) => ev.runId === entry.runId)
    );
    try {
      this.storage.setItem(this.indexKey, JSON.stringify(compactedIndex));
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        this.markStorageUnavailable();
      }
    }
  }

  private persistEntry(stored: StoredRunCheckpoint): void {
    if (!this.storage || this.storageUnavailable) {
      return;
    }
    const nowMs = stored._savedAt ?? this.now();
    const index = this.readIndex();
    if (this.storageUnavailable) {
      return;
    }

    // 清理索引中的过期项（统一清理 pendingWrites 与 lastWriteAt，防 flush 复活）
    const activeIndex: StorageIndexEntry[] = [];
    for (const entry of index) {
      if (entry.runId === stored.runId) {
        continue;
      }
      if (isExpiredEntry(entry.savedAt, 0, nowMs, this.ttlMs)) {
        this.removeFromStorageQuietly(entry.runId, entry.conversationUid);
        this.dropPendingAndClock(entry.runId);
        this.clearUnpersisted(entry.runId);
        this.fallback.clearRunCheckpoint(entry.runId);
        continue;
      }
      activeIndex.push(entry);
    }

    // 若索引超出 maxEntries，先淘汰最旧条目（统一清理 pendingWrites 与 lastWriteAt）
    while (activeIndex.length >= this.maxEntries) {
      const oldest = activeIndex.shift();
      if (oldest) {
        this.removeFromStorageQuietly(oldest.runId, oldest.conversationUid);
        this.dropPendingAndClock(oldest.runId);
        this.clearUnpersisted(oldest.runId);
        this.fallback.clearRunCheckpoint(oldest.runId);
      }
    }

    const evictedForQuota: StoredRunCheckpoint[] = [];
    let wroteRunKey = false;
    let wroteConvKey = false;
    const serialized = JSON.stringify(stored);
    const runOk = this.setItemWithQuotaRecovery(
      this.runKey(stored.runId),
      serialized,
      stored.runId,
      activeIndex,
      evictedForQuota
    );
    if (!runOk) {
      if (!this.storageUnavailable) {
        // 存储彻底拒写/配额爆满：将本条及本轮腾空间移除的已有条目保留在内存镜像，确保读回不丢
        for (const ev of evictedForQuota) {
          this.recordUnpersisted(ev);
        }
        this.recordUnpersisted(stored);
      }
      return;
    }
    wroteRunKey = true;

    if (stored.conversationUid) {
      const convOk = this.setItemWithQuotaRecovery(
        this.convKey(stored.conversationUid),
        stored.runId,
        stored.runId,
        activeIndex,
        evictedForQuota
      );
      if (!convOk) {
        if (!this.storageUnavailable) {
          this.rollbackPartialPersist(stored, wroteRunKey, wroteConvKey, activeIndex, evictedForQuota);
          for (const ev of evictedForQuota) {
            this.recordUnpersisted(ev);
          }
          this.recordUnpersisted(stored);
        }
        return;
      }
      wroteConvKey = true;
    }

    const indexWithCurrent: StorageIndexEntry[] = [
      ...activeIndex,
      {
        runId: stored.runId,
        ...(stored.conversationUid ? { conversationUid: stored.conversationUid } : {}),
        savedAt: nowMs
      }
    ];

    const idxOk = this.setItemWithQuotaRecovery(
      this.indexKey,
      () => JSON.stringify(indexWithCurrent),
      stored.runId,
      indexWithCurrent,
      evictedForQuota
    );
    if (!idxOk) {
      if (!this.storageUnavailable) {
        this.rollbackPartialPersist(stored, wroteRunKey, wroteConvKey, indexWithCurrent, evictedForQuota);
        for (const ev of evictedForQuota) {
          this.recordUnpersisted(ev);
        }
        this.recordUnpersisted(stored);
      }
      return;
    }

    // 真实淘汰成功：同步清理内存 fallback、pendingWrites 与 lastWriteAt，防止泄漏与 flush 复活
    for (const ev of evictedForQuota) {
      this.dropPendingAndClock(ev.runId);
      this.clearUnpersisted(ev.runId);
      this.fallback.clearRunCheckpoint(ev.runId);
    }
    this.clearUnpersisted(stored.runId);
  }

  private findPreviousConversationRunId(conversationUid: string): string | null {
    const unpersisted = this.unpersistedByConv.get(conversationUid);
    if (unpersisted) {
      return unpersisted;
    }
    for (const [runId, stored] of this.pendingWrites.entries()) {
      if (stored.conversationUid === conversationUid) {
        return runId;
      }
    }
    const memRun = this.fallback.getConversationRun(conversationUid);
    if (memRun) {
      return memRun.runId;
    }
    if (this.storage && !this.storageUnavailable) {
      try {
        return this.storage.getItem(this.convKey(conversationUid));
      } catch {
        this.markStorageUnavailable();
      }
    }
    return null;
  }

  getRunCheckpoint(runId: string): RunCheckpoint | null {
    const nowMs = this.now();
    const pending = this.pendingWrites.get(runId);
    if (pending) {
      if (isExpiredEntry(pending._savedAt, pending.updatedAt, nowMs, this.ttlMs)) {
        this.clearRunCheckpoint(runId);
        return null;
      }
      return stripInternalMeta(pending);
    }

    const unpersisted = this.unpersistedRuns.get(runId);
    if (unpersisted) {
      if (isExpiredEntry(unpersisted._savedAt, unpersisted.updatedAt, nowMs, this.ttlMs)) {
        this.clearRunCheckpoint(runId);
        return null;
      }
      return stripInternalMeta(unpersisted);
    }

    if (!this.storage || this.storageUnavailable) {
      return this.fallback.getRunCheckpoint(runId);
    }

    const parsed = this.readRawCheckpointFromStorage(runId);
    if (!parsed) {
      return this.storageUnavailable ? this.fallback.getRunCheckpoint(runId) : null;
    }
    if (isExpiredEntry(parsed._savedAt, parsed.updatedAt, nowMs, this.ttlMs)) {
      this.clearRunCheckpoint(runId);
      return null;
    }
    return stripInternalMeta(parsed);
  }

  saveRunCheckpoint(checkpoint: RunCheckpoint): void {
    const savedAt = this.now();
    const stored: StoredRunCheckpoint = { ...checkpoint, _savedAt: savedAt };

    // 同会话启动新 runId 覆盖时自动清理旧 runId（含 pending/index/storage），防止孤儿键
    if (checkpoint.conversationUid) {
      const prevRunId = this.findPreviousConversationRunId(checkpoint.conversationUid);
      if (prevRunId && prevRunId !== checkpoint.runId) {
        this.clearRunCheckpoint(prevRunId);
      }
    }

    // 始终镜像写入内存 fallback，防止后续存储异常切换后丢失最新游标
    this.fallback.saveRunCheckpoint(checkpoint);

    if (!this.storage || this.storageUnavailable) {
      return;
    }

    const lastTs = this.lastWriteAt.get(checkpoint.runId);
    const shouldWriteLeading =
      this.writeThrottleMs <= 0 || lastTs === undefined || savedAt - lastTs >= this.writeThrottleMs;

    if (shouldWriteLeading) {
      this.pendingWrites.delete(checkpoint.runId);
      if (this.pendingWrites.size === 0) {
        this.cancelFlushTimer();
      }
      this.lastWriteAt.set(checkpoint.runId, savedAt);
      this.persistEntry(stored);
      return;
    }

    // 节流窗口内挂载尾部刷新
    this.pendingWrites.set(checkpoint.runId, stored);
    const waitMs = Math.max(0, this.writeThrottleMs - (savedAt - lastTs));
    this.scheduleFlush(waitMs);
  }

  clearRunCheckpoint(runId: string): void {
    const pending = this.pendingWrites.get(runId);
    const unpersisted = this.unpersistedRuns.get(runId);
    const memExisting = this.fallback.getRunCheckpoint(runId);
    const storageExisting =
      !pending && !unpersisted && !memExisting ? this.readRawCheckpointFromStorage(runId) : null;
    const convUid =
      pending?.conversationUid ??
      unpersisted?.conversationUid ??
      memExisting?.conversationUid ??
      storageExisting?.conversationUid;

    this.pendingWrites.delete(runId);
    this.lastWriteAt.delete(runId);
    this.clearUnpersisted(runId);
    this.fallback.clearRunCheckpoint(runId);
    if (this.pendingWrites.size === 0) {
      this.cancelFlushTimer();
    }

    if (!this.storage || this.storageUnavailable) {
      return;
    }
    this.removeFromStorageQuietly(runId, convUid);
    if (this.storageUnavailable) {
      return;
    }
    const index = this.readIndex();
    const filtered = index.filter((entry) => entry.runId !== runId);
    if (filtered.length !== index.length) {
      const evicted: StoredRunCheckpoint[] = [];
      const ok = this.setItemWithQuotaRecovery(
        this.indexKey,
        () => JSON.stringify(filtered),
        "",
        filtered,
        evicted
      );
      if (ok) {
        for (const ev of evicted) {
          this.dropPendingAndClock(ev.runId);
          this.clearUnpersisted(ev.runId);
          this.fallback.clearRunCheckpoint(ev.runId);
        }
      } else if (!this.storageUnavailable) {
        for (const ev of evicted) {
          this.recordUnpersisted(ev);
        }
      }
    }
  }

  getConversationRun(conversationUid: string): RunCheckpoint | null {
    // 优先检查仍在节流队列中的最新写入
    for (const [runId, stored] of this.pendingWrites.entries()) {
      if (stored.conversationUid === conversationUid) {
        return this.getRunCheckpoint(runId);
      }
    }
    const unpersistedRunId = this.unpersistedByConv.get(conversationUid);
    if (unpersistedRunId) {
      return this.getRunCheckpoint(unpersistedRunId);
    }
    if (!this.storage || this.storageUnavailable) {
      return this.fallback.getConversationRun(conversationUid);
    }
    try {
      const runId = this.storage.getItem(this.convKey(conversationUid));
      return runId ? this.getRunCheckpoint(runId) : null;
    } catch {
      this.markStorageUnavailable();
      return this.fallback.getConversationRun(conversationUid);
    }
  }

  clearConversationRun(conversationUid: string): void {
    const runIds = new Set<string>();
    for (const [runId, stored] of this.pendingWrites.entries()) {
      if (stored.conversationUid === conversationUid) {
        runIds.add(runId);
      }
    }
    const unpersistedRunId = this.unpersistedByConv.get(conversationUid);
    if (unpersistedRunId) {
      runIds.add(unpersistedRunId);
    }
    const memRun = this.fallback.getConversationRun(conversationUid);
    if (memRun) {
      runIds.add(memRun.runId);
    }
    if (this.storage && !this.storageUnavailable) {
      try {
        const storedRunId = this.storage.getItem(this.convKey(conversationUid));
        if (storedRunId) {
          runIds.add(storedRunId);
        }
      } catch {
        this.markStorageUnavailable();
      }
    }

    this.unpersistedByConv.delete(conversationUid);
    this.fallback.clearConversationRun(conversationUid);
    for (const runId of runIds) {
      this.pendingWrites.delete(runId);
      this.lastWriteAt.delete(runId);
      this.clearUnpersisted(runId);
    }
    if (this.pendingWrites.size === 0) {
      this.cancelFlushTimer();
    }

    if (!this.storage || this.storageUnavailable) {
      return;
    }
    try {
      this.storage.removeItem(this.convKey(conversationUid));
      for (const runId of runIds) {
        this.storage.removeItem(this.runKey(runId));
      }
      const index = this.readIndex();
      const filtered: StorageIndexEntry[] = [];
      for (const entry of index) {
        if (entry.conversationUid === conversationUid || runIds.has(entry.runId)) {
          // 同步清理仅残留在索引中的同会话孤儿 runKey 与内存状态
          if (!runIds.has(entry.runId)) {
            this.storage.removeItem(this.runKey(entry.runId));
            this.dropPendingAndClock(entry.runId);
            this.clearUnpersisted(entry.runId);
            this.fallback.clearRunCheckpoint(entry.runId);
          }
          continue;
        }
        filtered.push(entry);
      }
      if (filtered.length !== index.length) {
        const evicted: StoredRunCheckpoint[] = [];
        const ok = this.setItemWithQuotaRecovery(
          this.indexKey,
          () => JSON.stringify(filtered),
          "",
          filtered,
          evicted
        );
        if (ok) {
          for (const ev of evicted) {
            this.dropPendingAndClock(ev.runId);
            this.clearUnpersisted(ev.runId);
            this.fallback.clearRunCheckpoint(ev.runId);
          }
        } else if (!this.storageUnavailable) {
          for (const ev of evicted) {
            this.recordUnpersisted(ev);
          }
        }
      }
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        this.markStorageUnavailable();
      }
    }
  }

  /**
   * 立即将所有处于 Trailing 节流缓冲内的断点记录同步落盘。
   */
  flush(): void {
    this.cancelFlushTimer();
    while (this.pendingWrites.size > 0) {
      const nextEntry = this.pendingWrites.entries().next();
      if (nextEntry.done) {
        break;
      }
      const [runId, stored] = nextEntry.value;
      this.pendingWrites.delete(runId);
      this.lastWriteAt.set(runId, stored._savedAt ?? this.now());
      this.persistEntry(stored);
    }
  }

  /**
   * 冲刷待写缓冲并清理内部定时器。
   */
  dispose(): void {
    this.flush();
    this.cancelFlushTimer();
  }
}
