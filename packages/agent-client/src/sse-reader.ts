import { parseSseFrame, type SseEventFrame } from "@tidaltolabs/agent-protocol";
import { AgentClientError } from "./errors.js";

/** 单个未闭合 SSE 缓冲区默认最大 UTF-8 字节数（4 MiB）。 */
const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

/** 快速判断字节块中是否包含换行符（`\n` 或 `\r`），零分配防超大无换行 chunk 先做正则分配。 */
function containsLineBreakByte(chunk: Uint8Array): boolean {
  for (let i = 0; i < chunk.byteLength; i += 1) {
    const b = chunk[i];
    if (b === 0x0a || b === 0x0d) {
      return true;
    }
  }
  return false;
}

/**
 * `readSseStream` 可选配置项。
 */
export interface ReadSseStreamOptions {
  /** 单个未闭合 SSE 缓冲区的最大 UTF-8 字节上限（默认 4 MiB；<= 0 或非有限值表示不限制）。 */
  maxBufferBytes?: number;
}

/**
 * 未经结构化反序列化的原始 SSE 帧块（携带可选 event id 与事件名）。
 */
export interface RawSseFrame {
  id?: string;
  event: string;
  data: string;
}

/**
 * 增量扫描 SSE 文本缓冲区，拆分完整事件帧块（保留半包残余并忽略纯心跳注释）。
 * 正确处理 `\r\n`、纯 `\r` 行尾、` \r\r` / `\n\r` 帧边界以及跨 chunk 被劈开的末尾 `\r`。
 *
 * @param buffer - 已累计解码的文本缓冲
 * @returns 已提取的原始帧列表与未闭合尾部的 rest 字符串
 */
export function drainSseBuffer(buffer: string): { frames: RawSseFrame[]; rest: string } {
  // 若末尾是孤立的单个 '\r'（非 '\r\r' 也非 '\n\r'），扣留至下一 chunk 拼接以防劈开 '\r\n'
  let working = buffer;
  let trailingCr = "";
  if (working.endsWith("\r") && !working.endsWith("\r\r") && !working.endsWith("\n\r")) {
    working = working.slice(0, -1);
    trailingCr = "\r";
  }
  const normalized = working.replace(/\r\n|\r/g, "\n");
  const frames: RawSseFrame[] = [];
  let start = 0;

  while (true) {
    const boundary = normalized.indexOf("\n\n", start);
    if (boundary === -1) {
      break;
    }
    const rawBlock = normalized.slice(start, boundary);
    start = boundary + 2;

    let frameId: string | undefined;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      if (!line || line.startsWith(":")) {
        continue;
      }
      if (line.startsWith("id:")) {
        frameId = line.slice(3).trim();
      } else if (line.startsWith("event:")) {
        eventName = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        const rawData = line.slice(5);
        dataLines.push(rawData.startsWith(" ") ? rawData.slice(1) : rawData);
      }
    }

    if (dataLines.length > 0) {
      frames.push({
        id: frameId,
        event: eventName,
        data: dataLines.join("\n")
      });
    }
  }

  return { frames, rest: normalized.slice(start) + trailingCr };
}

/**
 * 将原始 RawSseFrame 解析并校验为强类型 SseEventFrame。
 * 保留 raw.data 原始行内容（不叠加多余空格，并对 id/event 剥离换行防头注入，归一化 `\r\n` 与纯 `\r`）。
 */
export function parseRawSseFrame(raw: RawSseFrame): SseEventFrame {
  const safeId = raw.id ? raw.id.replace(/[\r\n]/g, "") : undefined;
  const safeEvent = raw.event.replace(/[\r\n]/g, "");
  const headerLines = [
    ...(safeId ? [`id:${safeId}`] : []),
    `event:${safeEvent}`,
    ...raw.data.replace(/\r\n|\r/g, "\n").split("\n").map((line) => `data:${line}`)
  ];
  try {
    return parseSseFrame(`${headerLines.join("\n")}\n\n`);
  } catch (err) {
    throw new AgentClientError("SSE_FRAME_INVALID", `SSE 事件帧校验失败: ${String(err)}`, {
      retryable: false,
      cause: err
    });
  }
}

function isReadableStream(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>
): body is ReadableStream<Uint8Array> {
  return (
    body !== null &&
    typeof body === "object" &&
    typeof (body as ReadableStream<Uint8Array>).getReader === "function"
  );
}

/**
 * 增量解码二进制或文本 SSE 响应流，按事件边界切分并解析为强类型 SseEventFrame。
 * 同时兼容 WHATWG `ReadableStream<Uint8Array>` 与平台无关 `AsyncIterable<Uint8Array | string>`，
 * 自动处理多字节 UTF-8 字符及单帧跨越多 chunk 到达、`\r\n`/纯 `\r` 行尾与注释心跳。
 *
 * @param body - Fetch `ReadableStream<Uint8Array>` 或任意 `AsyncIterable<Uint8Array | string>`
 * @param signal - 可选中止信号
 * @param options - 可选读取配置（含 `maxBufferBytes` 缓冲区上限）
 * @returns 异步迭代产出的强类型 SSE 事件帧
 */
export async function* readSseStream(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>,
  signal?: AbortSignal,
  options?: ReadSseStreamOptions
): AsyncGenerator<SseEventFrame, void, void> {
  const decoder = new TextDecoder("utf-8");
  const maxBufferBytes = options?.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const enforceLimit = Number.isFinite(maxBufferBytes) && maxBufferBytes > 0;
  const encoder = enforceLimit ? new TextEncoder() : null;
  let buffer = "";
  let bufferBytes = 0;

  const reader = isReadableStream(body) ? body.getReader() : null;
  const asyncIter = reader ? null : body[Symbol.asyncIterator]();

  const cancelSource = (): void => {
    if (reader) {
      void reader.cancel().catch(() => undefined);
    } else if (asyncIter?.return) {
      void asyncIter.return().catch(() => undefined);
    }
  };
  const onAbort = () => {
    cancelSource();
  };
  if (signal) {
    if (signal.aborted) {
      try {
        if (reader) {
          await reader.cancel();
        } else if (asyncIter?.return) {
          await asyncIter.return();
        }
      } catch {
        // 忽略已关闭流的 cancel 异常
      }
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }
      let value: Uint8Array | string | undefined;
      let done = false;
      if (reader) {
        const res = await reader.read();
        value = res.value;
        done = res.done;
      } else {
        const res = await asyncIter!.next();
        value = res.value;
        done = Boolean(res.done);
      }
      if (done || signal?.aborted) {
        break;
      }
      if (value === undefined) {
        continue;
      }
      if (typeof value === "string") {
        const chunkBytes = encoder ? encoder.encode(value).byteLength : value.length;
        bufferBytes += chunkBytes;
        if (
          enforceLimit &&
          bufferBytes > maxBufferBytes &&
          !value.includes("\n") &&
          !value.includes("\r")
        ) {
          throw new AgentClientError(
            "SSE_BUFFER_OVERFLOW",
            `SSE 缓冲区超过上限(${maxBufferBytes} 字节)，中止读取以防内存溢出`,
            { retryable: false }
          );
        }
        buffer += value;
      } else {
        const bytes =
          value instanceof Uint8Array
            ? value
            : new Uint8Array(
                (value as ArrayBufferView).buffer,
                (value as ArrayBufferView).byteOffset,
                (value as ArrayBufferView).byteLength
              );
        bufferBytes += bytes.byteLength;
        // 若当前字节块无任何换行符且累计已超上限，在解码与正则替换前即刻熔断以防大内存分配
        if (enforceLimit && bufferBytes > maxBufferBytes && !containsLineBreakByte(bytes)) {
          throw new AgentClientError(
            "SSE_BUFFER_OVERFLOW",
            `SSE 缓冲区超过上限(${maxBufferBytes} 字节)，中止读取以防内存溢出`,
            { retryable: false }
          );
        }
        buffer += decoder.decode(bytes, { stream: true });
      }
      const prevBufferLen = buffer.length;
      const { frames, rest } = drainSseBuffer(buffer);
      buffer = rest;
      // 纯心跳注释消费后 frames 为空但 rest 已归零或缩短，必须同步重算 bufferBytes 防误触发溢出
      if (rest.length === 0) {
        bufferBytes = 0;
      } else if (frames.length > 0 || rest.length < prevBufferLen) {
        bufferBytes = encoder ? encoder.encode(rest).byteLength : 0;
      }
      if (enforceLimit && bufferBytes > maxBufferBytes) {
        throw new AgentClientError(
          "SSE_BUFFER_OVERFLOW",
          `SSE 缓冲区超过上限(${maxBufferBytes} 字节)，中止读取以防内存溢出`,
          { retryable: false }
        );
      }
      for (const raw of frames) {
        yield parseRawSseFrame(raw);
      }
    }

    buffer += decoder.decode();
    if (!signal?.aborted && buffer.trim().length > 0) {
      const { frames } = drainSseBuffer(`${buffer}\n\n`);
      for (const raw of frames) {
        try {
          yield parseRawSseFrame(raw);
        } catch (err) {
          if (err instanceof AgentClientError && err.code === "SSE_FRAME_INVALID") {
            // EOF 处残留的截断半包静默丢弃，交由上层 consumeSseResponse 抛出 SseStreamInterruptedError 触发断点续流
            break;
          }
          throw err;
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      if (reader) {
        await reader.cancel();
      } else if (asyncIter?.return) {
        await asyncIter.return();
      }
    } catch {
      // 忽略已关闭流的 cancel 异常
    }
  }
}
