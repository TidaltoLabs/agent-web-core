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
  private fallbackActive = false;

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
    if (!this.storage || this.fallbackActive) {
      return this.fallback.getRunCheckpoint(runId);
    }
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.runKey(runId));
    } catch {
      this.fallbackActive = true;
      return this.fallback.getRunCheckpoint(runId);
    }
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as RunCheckpoint;
    } catch {
      // 仅针对单条损坏 JSON 做局部删除恢复，不误将整个存储降级为 fallbackActive
      try {
        this.storage.removeItem(this.runKey(runId));
      } catch {
        // 忽略清理异常
      }
      this.fallback.clearRunCheckpoint(runId);
      return null;
    }
  }

  saveRunCheckpoint(checkpoint: RunCheckpoint): void {
    // 始终镜像写入内存 fallback，防止后续存储异常切换后丢失最新游标
    this.fallback.saveRunCheckpoint(checkpoint);
    if (!this.storage || this.fallbackActive) {
      return;
    }
    try {
      this.storage.setItem(this.runKey(checkpoint.runId), JSON.stringify(checkpoint));
      if (checkpoint.conversationUid) {
        this.storage.setItem(this.convKey(checkpoint.conversationUid), checkpoint.runId);
      }
    } catch {
      this.fallbackActive = true;
    }
  }

  clearRunCheckpoint(runId: string): void {
    this.fallback.clearRunCheckpoint(runId);
    if (!this.storage || this.fallbackActive) {
      return;
    }
    const existing = this.getRunCheckpoint(runId);
    try {
      this.storage.removeItem(this.runKey(runId));
      if (existing?.conversationUid) {
        const bound = this.storage.getItem(this.convKey(existing.conversationUid));
        if (bound === runId) {
          this.storage.removeItem(this.convKey(existing.conversationUid));
        }
      }
    } catch {
      this.fallbackActive = true;
    }
  }

  getConversationRun(conversationUid: string): RunCheckpoint | null {
    if (!this.storage || this.fallbackActive) {
      return this.fallback.getConversationRun(conversationUid);
    }
    try {
      const runId = this.storage.getItem(this.convKey(conversationUid));
      return runId ? this.getRunCheckpoint(runId) : null;
    } catch {
      this.fallbackActive = true;
      return this.fallback.getConversationRun(conversationUid);
    }
  }

  clearConversationRun(conversationUid: string): void {
    this.fallback.clearConversationRun(conversationUid);
    if (!this.storage || this.fallbackActive) {
      return;
    }
    try {
      const runId = this.storage.getItem(this.convKey(conversationUid));
      this.storage.removeItem(this.convKey(conversationUid));
      if (runId) {
        this.storage.removeItem(this.runKey(runId));
      }
    } catch {
      this.fallbackActive = true;
    }
  }
}
