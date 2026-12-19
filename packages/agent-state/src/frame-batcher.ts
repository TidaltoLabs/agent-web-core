import type { SseEventFrame } from "@tidaltolabs/agent-protocol";

export interface FrameBatcherOptions<T = SseEventFrame> {
  /** 判断哪些高频率帧允许延迟合帧（默认仅合并 thinking_delta 与 content_delta）。 */
  isBatchableFrame?: (frame: T) => boolean;
  /** 可选自定义调度函数（默认浏览器优先使用 requestAnimationFrame，非浏览器环境回退 16ms setTimeout）。 */
  scheduleFrame?: (flushCallback: () => void) => () => void;
  /** 冷启动首帧是否零延迟立即同步刷出（默认 true），随后进入帧冷却合并窗口。 */
  leadingImmediate?: boolean;
}

export interface FrameBatcher<T = SseEventFrame> {
  push: (frame: T) => void;
  flush: () => void;
  cancel: () => void;
  hasPending?: () => boolean;
}

const DEFAULT_BATCHABLE_EVENTS = new Set(["thinking_delta", "content_delta"]);

function defaultSchedule(cb: () => void): () => void {
  const raf = (globalThis as { requestAnimationFrame?: (fn: () => void) => number }).requestAnimationFrame;
  const caf = (globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame;
  if (typeof raf === "function") {
    const id = raf(cb);
    return () => {
      if (typeof caf === "function") {
        caf(id);
      }
    };
  }
  const timer = setTimeout(cb, 16);
  return () => clearTimeout(timer);
}

/**
 * 为高频 SSE 流式增量帧提供 RAF 合帧调度，减少 UI 高频重排与 Markdown 重复编译开销；
 * 遇到步骤状态、证据、终态等非合帧事件时先自动 flush 已积压增量再同步派发，保证严格有序。
 */
export function createFrameBatcher<T extends { event: string } = SseEventFrame>(
  onFlush: (frames: T[]) => void,
  options: FrameBatcherOptions<T> = {}
): FrameBatcher<T> {
  const isBatchable =
    options.isBatchableFrame ??
    ((frame: T) => DEFAULT_BATCHABLE_EVENTS.has(frame.event));
  const schedule = options.scheduleFrame ?? defaultSchedule;
  const leadingImmediate = options.leadingImmediate ?? true;

  let pending: T[] = [];
  let cancelScheduled: (() => void) | null = null;
  let hasEmittedLeading = false;

  const cancel = () => {
    if (cancelScheduled !== null) {
      cancelScheduled();
      cancelScheduled = null;
    }
    pending = [];
    hasEmittedLeading = false;
  };

  const flush = () => {
    if (cancelScheduled !== null) {
      cancelScheduled();
      cancelScheduled = null;
    }
    hasEmittedLeading = false;
    if (pending.length === 0) {
      return;
    }
    const batch = pending;
    pending = [];
    onFlush(batch);
  };

  const scheduleFlush = () => {
    let fired = false;
    const handle = schedule(() => {
      fired = true;
      cancelScheduled = null;
      flush();
    });
    if (!fired) {
      cancelScheduled = handle;
    }
  };

  const push = (frame: T) => {
    if (!isBatchable(frame)) {
      flush();
      onFlush([frame]);
      return;
    }
    if (leadingImmediate && cancelScheduled === null && pending.length === 0 && !hasEmittedLeading) {
      // 冷启动首帧零延迟立即同步渲染，不提前空转 scheduleFlush，待下一增量帧到达时再开启合帧调度
      hasEmittedLeading = true;
      onFlush([frame]);
      return;
    }
    pending.push(frame);
    if (cancelScheduled === null) {
      scheduleFlush();
    }
  };

  const hasPending = () => pending.length > 0;

  return { push, flush, cancel, hasPending };
}
