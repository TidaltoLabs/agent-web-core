import { parseSseFrame, type SseEventFrame } from "@tidaltolabs/agent-protocol";
import { AgentClientError } from "./errors.js";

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

/**
 * 增量解码二进制 SSE 响应流，按事件边界切分并解析为强类型 SseEventFrame。
 * 自动处理多字节 UTF-8 字符及单帧跨越多 chunk 到达、`\r\n`/纯 `\r` 行尾与注释心跳。
 *
 * @param body - Fetch 响应体字节流
 * @param signal - 可选中止信号
 * @returns 异步迭代产出的强类型 SSE 事件帧
 */
export async function* readSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<SseEventFrame, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      try {
        await reader.cancel();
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
      const { value, done } = await reader.read();
      if (done || signal?.aborted) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const { frames, rest } = drainSseBuffer(buffer);
      buffer = rest;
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
      await reader.cancel();
    } catch {
      // 忽略已关闭流的 cancel 异常
    }
  }
}
