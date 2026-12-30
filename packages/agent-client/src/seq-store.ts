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

export interface MemorySeqStoreOptions {
  /** 最大保留记录条数（默认 64）。 */
  maxEntries?: number;
  /** 记录过期时间毫秒数（默认 86_400_000，即 24 小时；<= 0 表示不过期）。 */
  ttlMs?: number;
  /** 可注入时钟函数（默认 Date.now）。 */
  now?: () => number;
}

export interface SessionStorageSeqStoreOptions extends MemorySeqStoreOptions {
  /** Leading + Trailing 节流间隔毫秒数（默认 250；0 表示每次同步直写）。 */
  writeThrottleMs?: number;
}

export interface SeqCheckpointStore {
  getRunCheckpoint(runId: string): RunCheckpoint | null | Promise<RunCheckpoint | null>;
  saveRunCheckpoint(checkpoint: RunCheckpoint): void | Promise<void>;
  clearRunCheckpoint(runId: string): void | Promise<void>;
  getConversationRun(conversationUid: string): RunCheckpoint | null | Promise<RunCheckpoint | null>;
  clearConversationRun(conversationUid: string): void | Promise<void>;
  flush?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

interface PersistedEntry extends RunCheckpoint {
  savedAt: number;
  version: number;
}

interface PersistedStateSnapshot {
  version: number;
  entries: PersistedEntry[];
  tombstones?: Record<string, number>;
  convTombstones?: Record<string, number>;
  tombstoneVersions?: Record<string, number>;
  convTombstoneVersions?: Record<string, number>;
}

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_TTL_MS = 86_400_000;
const DEFAULT_WRITE_THROTTLE_MS = 250;
const MIN_TOMBSTONE_TTL_MS = 60_000;
const MAX_TOMBSTONES = 128;

const toPublic = (e: RunCheckpoint): RunCheckpoint => ({
  ...(e.conversationUid !== undefined ? { conversationUid: e.conversationUid } : {}),
  runId: e.runId,
  lastSeq: e.lastSeq,
  updatedAt: e.updatedAt
});

const isExpired = (savedAt: number, updatedAt: number, nowMs: number, ttlMs: number): boolean => {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  const refTs = savedAt > 0 ? savedAt : updatedAt > 0 ? updatedAt : 0;
  return refTs > 0 && nowMs - refTs > ttlMs;
};

const isQuotaError = (err: unknown): boolean => {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof e.name === "string" ? e.name : "";
  const msg = typeof e.message === "string" ? e.message : "";
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    e.code === 22 ||
    e.code === 1014 ||
    /quota/i.test(name) ||
    /quota/i.test(msg)
  );
};

const mergeEntry = (a: PersistedEntry, b: PersistedEntry): PersistedEntry => {
  const newest = b.version > a.version || (b.version === a.version && b.savedAt >= a.savedAt) ? b : a;
  return {
    ...(newest.conversationUid !== undefined ? { conversationUid: newest.conversationUid } : {}),
    runId: a.runId,
    lastSeq: Math.max(a.lastSeq, b.lastSeq),
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
    savedAt: Math.max(a.savedAt, b.savedAt),
    version: Math.max(a.version, b.version)
  };
};

/** 安全判断是否为非数组普通键值对象。 */
const isPlainRecord = (v: unknown): v is Record<string, number> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** 仅读取对象自有且为有限数字的键值，防止命中原型链属性（如 toString/constructor/__proto__）。 */
const getOwnNumber = (src: Record<string, number> | undefined, key: string): number | undefined => {
  if (!src || !Object.hasOwn(src, key)) return undefined;
  const val = src[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
};

function pruneTombstones(
  src: Record<string, number> | undefined,
  nowMs: number,
  ttlMs: number
): Record<string, number> {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  if (!src) return out;
  const entries = Object.entries(src)
    .filter(([, ts]) => typeof ts === "number" && Number.isFinite(ts) && nowMs - ts <= ttlMs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TOMBSTONES);
  for (const [k, v] of entries) {
    out[k] = v;
  }
  return out;
}

function pruneTombstonePair(
  srcTs: Record<string, number> | undefined,
  srcVer: Record<string, number> | undefined,
  nowMs: number,
  ttlMs: number
): { ts: Record<string, number>; ver: Record<string, number> } {
  const ts = pruneTombstones(srcTs, nowMs, ttlMs);
  const ver: Record<string, number> = Object.create(null) as Record<string, number>;
  if (srcVer) {
    for (const key of Object.keys(ts)) {
      const v = getOwnNumber(srcVer, key);
      if (v !== undefined) {
        ver[key] = v;
      }
    }
  }
  return { ts, ver };
}

/**
 * 判断待写入或待读取的 `pending` 条目是否已被远端 tombstone 击杀：
 * - `savedAt < deletedAt` 必拦截，`savedAt > deletedAt` 必放行；
 * - 同毫秒（`savedAt === deletedAt`）时结合单调 `version` 判定，防止「先删后同毫秒重建」误杀合法新记录；
 * - 若远端 tombstone 缺省版本字段（兼容旧格式快照），同毫秒保守拦截。
 */
function isEntryTombstoned(
  entry: PersistedEntry,
  deletedAt: number | undefined,
  deletedVer: number | undefined
): boolean {
  if (deletedAt === undefined) return false;
  if (entry.savedAt < deletedAt) return true;
  if (entry.savedAt > deletedAt) return false;
  return deletedVer !== undefined ? entry.version <= deletedVer : true;
}

/**
 * 纯内存断点 seq 存储实现（Node 单元测试及 SSR 默认适配器）。
 */
export class MemorySeqCheckpointStore implements SeqCheckpointStore {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly byRun = new Map<string, { data: RunCheckpoint; savedAt: number }>();
  private readonly byConv = new Map<string, string>();

  constructor(options: MemorySeqStoreOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  getRunCheckpoint(runId: string): RunCheckpoint | null {
    const entry = this.byRun.get(runId);
    if (!entry) return null;
    if (isExpired(entry.savedAt, entry.data.updatedAt, this.now(), this.ttlMs)) {
      this.clearRunCheckpoint(runId);
      return null;
    }
    return toPublic(entry.data);
  }

  saveRunCheckpoint(checkpoint: RunCheckpoint): void {
    const nowMs = this.now();
    for (const [id, entry] of Array.from(this.byRun.entries())) {
      if (isExpired(entry.savedAt, entry.data.updatedAt, nowMs, this.ttlMs)) this.clearRunCheckpoint(id);
    }
    if (checkpoint.conversationUid) {
      const prev = this.byConv.get(checkpoint.conversationUid);
      if (prev && prev !== checkpoint.runId) this.byRun.delete(prev);
    }
    const old = this.byRun.get(checkpoint.runId);
    if (old?.data.conversationUid && old.data.conversationUid !== checkpoint.conversationUid) {
      if (this.byConv.get(old.data.conversationUid) === checkpoint.runId) {
        this.byConv.delete(old.data.conversationUid);
      }
    }
    this.byRun.delete(checkpoint.runId);
    this.byRun.set(checkpoint.runId, { data: toPublic(checkpoint), savedAt: nowMs });
    if (checkpoint.conversationUid) this.byConv.set(checkpoint.conversationUid, checkpoint.runId);
    while (this.byRun.size > this.maxEntries) {
      const oldest = this.byRun.keys().next().value;
      if (oldest === undefined) break;
      this.clearRunCheckpoint(oldest);
    }
  }

  clearRunCheckpoint(runId: string): void {
    const old = this.byRun.get(runId);
    this.byRun.delete(runId);
    if (old?.data.conversationUid && this.byConv.get(old.data.conversationUid) === runId) {
      this.byConv.delete(old.data.conversationUid);
    }
  }

  getConversationRun(conversationUid: string): RunCheckpoint | null {
    const id = this.byConv.get(conversationUid);
    return id ? this.getRunCheckpoint(id) : null;
  }

  clearConversationRun(conversationUid: string): void {
    const id = this.byConv.get(conversationUid);
    this.byConv.delete(conversationUid);
    if (id) this.byRun.delete(id);
  }

  flush(): void {}
  dispose(): void {}
}

/**
 * 基于浏览器 sessionStorage/localStorage 的单 key 原子 JSON 断点存储：
 * - 单 key `${prefix}state` 原子读写，消除多键撕裂与伪事务回滚；
 * - 写前读取合并 + 单调 `version` / `savedAt` / 短 TTL `tombstones` 防双 Tab 覆盖与节流删除复活；
 * - 仅在存储不可用或配额写入失败（`unpersistedIds`）时回退读取内存 `fallback`，彻底杜绝幽灵读。
 */
export class SessionStorageSeqStore implements SeqCheckpointStore {
  private readonly stateKey: string;
  private readonly storage: StorageLike | null;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly tombstoneTtlMs: number;
  private readonly now: () => number;
  private readonly throttleMs: number;
  private readonly fallback: MemorySeqCheckpointStore;
  private unavailable = false;
  private localVer = 0;
  private readonly lastWriteAt = new Map<string, number>();
  private readonly pending = new Map<string, PersistedEntry>();
  /** 仅记录因配额不足尚未成功写入 storage 的 runId，避免 storage 正常时误从 fallback 复活被他端删除的幽灵记录 */
  private readonly unpersistedIds = new Set<string>();
  /** 记录因配额不足尚未落盘的删除 tombstone，防止 clearRunCheckpoint / clearConversationRun 失败后读取旧值复活 */
  private readonly pendingDeletedRuns = new Map<string, { deletedAt: number; version: number }>();
  private readonly pendingDeletedConvs = new Map<string, { deletedAt: number; version: number }>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    prefix = "agent_kit_ckpt:",
    storage?: StorageLike | null,
    options: SessionStorageSeqStoreOptions = {}
  ) {
    this.stateKey = `${prefix}state`;
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.tombstoneTtlMs = Math.max(MIN_TOMBSTONE_TTL_MS, this.ttlMs > 0 ? this.ttlMs : MIN_TOMBSTONE_TTL_MS);
    this.now = options.now ?? Date.now;
    this.throttleMs = Math.max(0, options.writeThrottleMs ?? DEFAULT_WRITE_THROTTLE_MS);
    this.fallback = new MemorySeqCheckpointStore({ maxEntries: this.maxEntries, ttlMs: this.ttlMs, now: this.now });
    if (storage !== undefined) {
      this.storage = storage;
    } else {
      let resolvedStorage: StorageLike | null = null;
      try {
        resolvedStorage =
          (globalThis as { sessionStorage?: StorageLike | null }).sessionStorage ?? null;
      } catch {
        resolvedStorage = null;
      }
      this.storage = resolvedStorage;
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private disableStorage(): void {
    this.unavailable = true;
    this.clearTimer();
    this.pending.clear();
    this.unpersistedIds.clear();
    this.pendingDeletedRuns.clear();
    this.pendingDeletedConvs.clear();
  }

  private dropRunMeta(runId: string): void {
    this.lastWriteAt.delete(runId);
    this.pending.delete(runId);
    this.unpersistedIds.delete(runId);
    this.fallback.clearRunCheckpoint(runId);
  }

  private readSnap(): PersistedStateSnapshot {
    if (!this.storage || this.unavailable) return { version: this.localVer, entries: [] };
    try {
      const raw = this.storage.getItem(this.stateKey);
      if (!raw) return { version: this.localVer, entries: [] };
      const parsed = JSON.parse(raw) as Partial<PersistedStateSnapshot>;
      if (!parsed || !Array.isArray(parsed.entries)) throw new Error("invalid snapshot");
      const version = typeof parsed.version === "number" && Number.isFinite(parsed.version) ? parsed.version : 0;
      const entries = parsed.entries
        .filter((x): x is PersistedEntry => Boolean(x) && typeof x.runId === "string" && typeof x.lastSeq === "number" && typeof x.updatedAt === "number")
        .map((x) => ({ ...x, savedAt: typeof x.savedAt === "number" ? x.savedAt : 0, version: typeof x.version === "number" ? x.version : version }));
      const tombstones = isPlainRecord(parsed.tombstones) ? parsed.tombstones : undefined;
      const convTombstones = isPlainRecord(parsed.convTombstones) ? parsed.convTombstones : undefined;
      const tombstoneVersions = isPlainRecord(parsed.tombstoneVersions) ? parsed.tombstoneVersions : undefined;
      const convTombstoneVersions = isPlainRecord(parsed.convTombstoneVersions) ? parsed.convTombstoneVersions : undefined;
      return { version, entries, tombstones, convTombstones, tombstoneVersions, convTombstoneVersions };
    } catch (err) {
      if (err instanceof SyntaxError || (err instanceof Error && err.message === "invalid snapshot")) {
        try { this.storage.removeItem(this.stateKey); } catch (rmErr) { if (!isQuotaError(rmErr)) this.disableStorage(); }
      } else {
        this.disableStorage();
      }
      return { version: this.localVer, entries: [] };
    }
  }

  private commit(
    upserts: PersistedEntry[],
    delRuns: Set<string>,
    delConvs: Set<string>,
    useCommitVersion = false
  ): void {
    if (!this.storage || this.unavailable) return;
    const nowMs = this.now();
    const remote = this.readSnap();
    if (this.unavailable) return;
    const nextVer = Math.max(remote.version, this.localVer) + 1;
    const runPair = pruneTombstonePair(remote.tombstones, remote.tombstoneVersions, nowMs, this.tombstoneTtlMs);
    const convPair = pruneTombstonePair(remote.convTombstones, remote.convTombstoneVersions, nowMs, this.tombstoneTtlMs);
    const tombstones = runPair.ts;
    const tombstoneVersions = runPair.ver;
    const convTombstones = convPair.ts;
    const convTombstoneVersions = convPair.ver;
    const byRun = new Map<string, PersistedEntry>();

    const effectiveDelRuns = new Set<string>(delRuns);
    for (const rid of this.pendingDeletedRuns.keys()) {
      effectiveDelRuns.add(rid);
    }
    const effectiveDelConvs = new Set<string>(delConvs);
    for (const cid of this.pendingDeletedConvs.keys()) {
      effectiveDelConvs.add(cid);
    }

    for (const e of remote.entries) {
      if (effectiveDelRuns.has(e.runId) || (e.conversationUid && effectiveDelConvs.has(e.conversationUid))) {
        tombstones[e.runId] = nowMs;
        tombstoneVersions[e.runId] = nextVer;
        continue;
      }
      if (isExpired(e.savedAt, e.updatedAt, nowMs, this.ttlMs)) { this.dropRunMeta(e.runId); continue; }
      byRun.set(e.runId, e);
    }
    for (const rid of effectiveDelRuns) {
      tombstones[rid] = nowMs;
      tombstoneVersions[rid] = nextVer;
    }
    for (const cid of effectiveDelConvs) {
      convTombstones[cid] = nowMs;
      convTombstoneVersions[cid] = nextVer;
    }

    const baseEntries = Array.from(byRun.values());
    const protectedIds = new Set<string>();
    const appliedUpserts: PersistedEntry[] = [];
    for (const raw of upserts) {
      // 防双 Tab 节流删除复活：结合时间戳与单调版本号判定（同毫秒重建且 version 更新时不误杀）
      // leading 直写路径在 commit() 内已读取最新 remote.version，故以 nextVer 参与 tombstone 判定
      const candidate = useCommitVersion ? { ...raw, version: nextVer } : raw;
      const deletedRunAt = getOwnNumber(tombstones, raw.runId);
      const deletedRunVer = getOwnNumber(tombstoneVersions, raw.runId);
      const deletedConvAt = raw.conversationUid ? getOwnNumber(convTombstones, raw.conversationUid) : undefined;
      const deletedConvVer = raw.conversationUid ? getOwnNumber(convTombstoneVersions, raw.conversationUid) : undefined;
      if (
        isEntryTombstoned(candidate, deletedRunAt, deletedRunVer) ||
        isEntryTombstoned(candidate, deletedConvAt, deletedConvVer)
      ) {
        this.dropRunMeta(raw.runId);
        continue;
      }
      if (deletedRunAt !== undefined) {
        delete tombstones[raw.runId];
        delete tombstoneVersions[raw.runId];
      }
      if (deletedConvAt !== undefined && raw.conversationUid) {
        delete convTombstones[raw.conversationUid];
        delete convTombstoneVersions[raw.conversationUid];
      }
      const merged = byRun.has(raw.runId)
        ? mergeEntry(byRun.get(raw.runId)!, { ...raw, version: nextVer })
        : { ...raw, version: nextVer };
      if (merged.conversationUid) {
        for (const [id, other] of Array.from(byRun.entries())) {
          if (id !== merged.runId && other.conversationUid === merged.conversationUid) {
            byRun.delete(id);
            this.dropRunMeta(id);
          }
        }
      }
      byRun.delete(merged.runId);
      byRun.set(merged.runId, merged);
      protectedIds.add(merged.runId);
      appliedUpserts.push(merged);
    }

    const list = Array.from(byRun.values()).sort((a, b) => a.savedAt - b.savedAt || a.version - b.version);
    while (list.length > this.maxEntries) {
      const oldest = list.shift();
      if (oldest) this.dropRunMeta(oldest.runId);
    }
    const cleanRunPair = pruneTombstonePair(tombstones, tombstoneVersions, nowMs, this.tombstoneTtlMs);
    const cleanConvPair = pruneTombstonePair(convTombstones, convTombstoneVersions, nowMs, this.tombstoneTtlMs);
    const buildPayload = (entries: PersistedEntry[]): string =>
      JSON.stringify({
        version: nextVer,
        entries,
        ...(Object.keys(cleanRunPair.ts).length > 0 ? { tombstones: cleanRunPair.ts } : {}),
        ...(Object.keys(cleanRunPair.ver).length > 0 ? { tombstoneVersions: cleanRunPair.ver } : {}),
        ...(Object.keys(cleanConvPair.ts).length > 0 ? { convTombstones: cleanConvPair.ts } : {}),
        ...(Object.keys(cleanConvPair.ver).length > 0 ? { convTombstoneVersions: cleanConvPair.ver } : {})
      });

    const recordPendingDeletes = (): void => {
      for (const rid of effectiveDelRuns) {
        this.pendingDeletedRuns.set(rid, { deletedAt: nowMs, version: nextVer });
      }
      for (const cid of effectiveDelConvs) {
        this.pendingDeletedConvs.set(cid, { deletedAt: nowMs, version: nextVer });
      }
    };

    while (true) {
      try {
        this.storage.setItem(this.stateKey, buildPayload(list));
        this.localVer = nextVer;
        for (const u of appliedUpserts) this.unpersistedIds.delete(u.runId);
        for (const rid of effectiveDelRuns) this.pendingDeletedRuns.delete(rid);
        for (const cid of effectiveDelConvs) this.pendingDeletedConvs.delete(cid);
        return;
      } catch (err) {
        if (!isQuotaError(err)) { this.disableStorage(); return; }
        const victim = list.findIndex((e) => !protectedIds.has(e.runId));
        if (victim === -1) {
          // protectedIds 自身超配额：记录为未落盘内存镜像，且仍尽量提交删除操作避免连带丢弃
          for (const u of appliedUpserts) this.unpersistedIds.add(u.runId);
          if (effectiveDelRuns.size > 0 || effectiveDelConvs.size > 0) {
            try {
              this.storage.setItem(this.stateKey, buildPayload(baseEntries));
              this.localVer = nextVer;
              for (const rid of effectiveDelRuns) this.pendingDeletedRuns.delete(rid);
              for (const cid of effectiveDelConvs) this.pendingDeletedConvs.delete(cid);
            } catch (delErr) {
              if (!isQuotaError(delErr)) {
                this.disableStorage();
              } else {
                // 删除自身也遭遇配额失败时，保留内存 tombstone 防止后续读取复活旧值
                recordPendingDeletes();
                this.localVer = Math.max(this.localVer, nextVer);
              }
            }
          }
          return;
        }
        const [evicted] = list.splice(victim, 1);
        if (evicted) this.dropRunMeta(evicted.runId);
      }
    }
  }

  private resolveEntry(entry: PersistedEntry | undefined, fb: RunCheckpoint | null): RunCheckpoint | null {
    if (!entry) return fb;
    if (isExpired(entry.savedAt, entry.updatedAt, this.now(), this.ttlMs)) {
      this.clearRunCheckpoint(entry.runId);
      return null;
    }
    return fb && fb.runId === entry.runId && fb.lastSeq > entry.lastSeq ? fb : toPublic(entry);
  }

  private isPendingTombstoned(entry: PersistedEntry, snap: PersistedStateSnapshot): boolean {
    const deletedRunAt = getOwnNumber(snap.tombstones, entry.runId);
    const deletedRunVer = getOwnNumber(snap.tombstoneVersions, entry.runId);
    const deletedConvAt = entry.conversationUid ? getOwnNumber(snap.convTombstones, entry.conversationUid) : undefined;
    const deletedConvVer = entry.conversationUid ? getOwnNumber(snap.convTombstoneVersions, entry.conversationUid) : undefined;
    return (
      isEntryTombstoned(entry, deletedRunAt, deletedRunVer) ||
      isEntryTombstoned(entry, deletedConvAt, deletedConvVer)
    );
  }

  private isPendingLocallyDeleted(entry: PersistedEntry): boolean {
    const runDel = this.pendingDeletedRuns.get(entry.runId);
    if (runDel && isEntryTombstoned(entry, runDel.deletedAt, runDel.version)) {
      return true;
    }
    if (entry.conversationUid) {
      const convDel = this.pendingDeletedConvs.get(entry.conversationUid);
      if (convDel && isEntryTombstoned(entry, convDel.deletedAt, convDel.version)) {
        return true;
      }
    }
    return false;
  }

  getRunCheckpoint(runId: string): RunCheckpoint | null {
    const mem = this.pending.get(runId);
    if (!this.storage || this.unavailable) {
      return mem ? this.resolveEntry(mem, null) : this.fallback.getRunCheckpoint(runId);
    }
    const snap = this.readSnap();
    if (this.unavailable) return this.fallback.getRunCheckpoint(runId);
    if (mem) {
      // 节流窗内回查远端 tombstone，防止读到另一 Tab 已删除的幽灵记录
      if (this.isPendingTombstoned(mem, snap)) {
        this.dropRunMeta(runId);
        return null;
      }
      return this.resolveEntry(mem, null);
    }
    const remoteRaw = snap.entries.find((e) => e.runId === runId);
    const remote = remoteRaw && !this.isPendingLocallyDeleted(remoteRaw) ? remoteRaw : undefined;
    const allowFallback = this.unpersistedIds.has(runId) ? this.fallback.getRunCheckpoint(runId) : null;
    return this.resolveEntry(remote, allowFallback);
  }

  saveRunCheckpoint(checkpoint: RunCheckpoint): void {
    const savedAt = this.now();
    this.pendingDeletedRuns.delete(checkpoint.runId);
    if (checkpoint.conversationUid) {
      this.pendingDeletedConvs.delete(checkpoint.conversationUid);
    }
    // 同会话覆盖新 runId 时同步清理旧 pending，防止 getConversationRun 命中先插入的旧 run
    if (checkpoint.conversationUid) {
      for (const [id, p] of Array.from(this.pending.entries())) {
        if (id !== checkpoint.runId && p.conversationUid === checkpoint.conversationUid) {
          this.pending.delete(id);
          this.lastWriteAt.delete(id);
          this.unpersistedIds.delete(id);
        }
      }
    }
    this.fallback.saveRunCheckpoint(checkpoint);
    if (!this.storage || this.unavailable) return;
    const lastTs = this.lastWriteAt.get(checkpoint.runId);
    // 节流 pending 阶段不触发同步 sessionStorage.getItem + JSON.parse；
    // 复用同一节流窗内的候选版本号与首次 savedAt（防新帧刷时间戳盖过他端删除 tombstone，也不虚增 localVer），延迟至 commit() 时读取最新远端版本。
    if (this.throttleMs <= 0 || lastTs === undefined || savedAt - lastTs >= this.throttleMs) {
      this.pending.delete(checkpoint.runId);
      if (this.pending.size === 0) this.clearTimer();
      this.lastWriteAt.set(checkpoint.runId, savedAt);
      const leadingEntry: PersistedEntry = { ...toPublic(checkpoint), savedAt, version: this.localVer + 1 };
      this.commit([leadingEntry], new Set(), new Set(), true);
      return;
    }
    const existingPending = this.pending.get(checkpoint.runId);
    const entry: PersistedEntry = {
      ...toPublic(checkpoint),
      savedAt: existingPending?.savedAt ?? savedAt,
      version: existingPending?.version ?? this.localVer + 1
    };
    this.pending.set(checkpoint.runId, entry);
    if (this.timer === null) {
      const t = setTimeout(() => { this.timer = null; this.flush(); }, Math.max(0, this.throttleMs - (savedAt - lastTs)));
      (t as { unref?: () => void }).unref?.();
      this.timer = t;
    }
  }

  clearRunCheckpoint(runId: string): void {
    this.dropRunMeta(runId);
    if (this.pending.size === 0) this.clearTimer();
    this.commit([], new Set([runId]), new Set());
  }

  getConversationRun(conversationUid: string): RunCheckpoint | null {
    if (!this.storage || this.unavailable) {
      for (const entry of this.pending.values()) {
        if (entry.conversationUid === conversationUid) return this.resolveEntry(entry, null);
      }
      return this.fallback.getConversationRun(conversationUid);
    }
    const snap = this.readSnap();
    if (this.unavailable) return this.fallback.getConversationRun(conversationUid);
    for (const entry of Array.from(this.pending.values())) {
      if (entry.conversationUid === conversationUid) {
        // 节流窗内回查远端 tombstone，防止读到另一 Tab 已删除的幽灵记录
        if (this.isPendingTombstoned(entry, snap)) {
          this.dropRunMeta(entry.runId);
          continue;
        }
        return this.resolveEntry(entry, null);
      }
    }
    const best = snap.entries
      .filter((e) => e.conversationUid === conversationUid && !this.isPendingLocallyDeleted(e))
      .sort((a, b) => b.version - a.version || b.savedAt - a.savedAt)[0];
    const mem = this.fallback.getConversationRun(conversationUid);
    const allowFallback = mem && this.unpersistedIds.has(mem.runId) ? mem : null;
    return this.resolveEntry(best, allowFallback);
  }

  clearConversationRun(conversationUid: string): void {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (entry.conversationUid === conversationUid) {
        this.pending.delete(id);
        this.lastWriteAt.delete(id);
        this.unpersistedIds.delete(id);
      }
    }
    const mem = this.fallback.getConversationRun(conversationUid);
    if (mem) {
      this.lastWriteAt.delete(mem.runId);
      this.unpersistedIds.delete(mem.runId);
    }
    this.fallback.clearConversationRun(conversationUid);
    if (this.pending.size === 0) this.clearTimer();
    this.commit([], new Set(), new Set([conversationUid]));
  }

  flush(): void {
    this.clearTimer();
    if (this.pending.size === 0) return;
    const batch = Array.from(this.pending.values());
    this.pending.clear();
    for (const e of batch) this.lastWriteAt.set(e.runId, e.savedAt);
    this.commit(batch, new Set(), new Set());
  }

  dispose(): void {
    this.flush();
    this.clearTimer();
  }
}
