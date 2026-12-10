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
 * 断点 seq 存储契约，可按需对接 sessionStorage、localStorage 或内存。
 */
export interface SeqCheckpointStore {
  getRunCheckpoint(runId: string): RunCheckpoint | null;
  saveRunCheckpoint(checkpoint: RunCheckpoint): void;
  clearRunCheckpoint(runId: string): void;
  getConversationRun(conversationUid: string): RunCheckpoint | null;
  clearConversationRun(conversationUid: string): void;
}

/**
 * 纯内存断点 seq 存储实现（Node 单元测试及 SSR 默认适配器）。
 */
export class MemorySeqCheckpointStore implements SeqCheckpointStore {
  private readonly byRun = new Map<string, RunCheckpoint>();
  private readonly byConversation = new Map<string, string>();

  getRunCheckpoint(runId: string): RunCheckpoint | null {
    const rec = this.byRun.get(runId);
    return rec ? { ...rec } : null;
  }

  saveRunCheckpoint(checkpoint: RunCheckpoint): void {
    const copy: RunCheckpoint = { ...checkpoint };
    this.byRun.set(checkpoint.runId, copy);
    if (checkpoint.conversationUid) {
      this.byConversation.set(checkpoint.conversationUid, checkpoint.runId);
    }
  }

  clearRunCheckpoint(runId: string): void {
    const existing = this.byRun.get(runId);
    this.byRun.delete(runId);
    if (existing?.conversationUid && this.byConversation.get(existing.conversationUid) === runId) {
      this.byConversation.delete(existing.conversationUid);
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
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * 基于浏览器 sessionStorage 的断点存储（在无 DOM 环境下自动安全回退到内存）。
 */
export class SessionStorageSeqStore implements SeqCheckpointStore {
  private readonly prefix: string;
  private readonly storage: StorageLike | null;
  private readonly fallback = new MemorySeqCheckpointStore();

  constructor(prefix = "agent_kit_ckpt:", storage?: StorageLike | null) {
    this.prefix = prefix;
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

  getRunCheckpoint(runId: string): RunCheckpoint | null {
    if (!this.storage) {
      return this.fallback.getRunCheckpoint(runId);
    }
    try {
      const raw = this.storage.getItem(this.runKey(runId));
      return raw ? (JSON.parse(raw) as RunCheckpoint) : null;
    } catch {
      return null;
    }
  }

  saveRunCheckpoint(checkpoint: RunCheckpoint): void {
    if (!this.storage) {
      this.fallback.saveRunCheckpoint(checkpoint);
      return;
    }
    try {
      this.storage.setItem(this.runKey(checkpoint.runId), JSON.stringify(checkpoint));
      if (checkpoint.conversationUid) {
        this.storage.setItem(this.convKey(checkpoint.conversationUid), checkpoint.runId);
      }
    } catch {
      this.fallback.saveRunCheckpoint(checkpoint);
    }
  }

  clearRunCheckpoint(runId: string): void {
    const existing = this.getRunCheckpoint(runId);
    if (!this.storage) {
      this.fallback.clearRunCheckpoint(runId);
      return;
    }
    try {
      this.storage.removeItem(this.runKey(runId));
      if (existing?.conversationUid) {
        const bound = this.storage.getItem(this.convKey(existing.conversationUid));
        if (bound === runId) {
          this.storage.removeItem(this.convKey(existing.conversationUid));
        }
      }
    } catch {
      this.fallback.clearRunCheckpoint(runId);
    }
  }

  getConversationRun(conversationUid: string): RunCheckpoint | null {
    if (!this.storage) {
      return this.fallback.getConversationRun(conversationUid);
    }
    try {
      const runId = this.storage.getItem(this.convKey(conversationUid));
      return runId ? this.getRunCheckpoint(runId) : null;
    } catch {
      return null;
    }
  }

  clearConversationRun(conversationUid: string): void {
    if (!this.storage) {
      this.fallback.clearConversationRun(conversationUid);
      return;
    }
    try {
      const runId = this.storage.getItem(this.convKey(conversationUid));
      this.storage.removeItem(this.convKey(conversationUid));
      if (runId) {
        this.storage.removeItem(this.runKey(runId));
      }
    } catch {
      this.fallback.clearConversationRun(conversationUid);
    }
  }
}
