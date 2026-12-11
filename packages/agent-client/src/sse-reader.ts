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
 *
 * @param buffer - 已累计解码的文本缓冲
 * @returns 已提取的原始帧列表与未闭合尾部的 rest 字符串
 */
export function drainSseBuffer(buffer: string): { frames: RawSseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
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
        dataLines.push(line.slice(5).trimStart());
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

  return { frames, rest: normalized.slice(start) };
}

/**
 * 将原始 RawSseFrame 解析并校验为强类型 SseEventFrame。
 */
export function parseRawSseFrame(raw: RawSseFrame): SseEventFrame {
  const headerLines = [
    ...(raw.id ? [`id: ${raw.id}`] : []),
    `event: ${raw.event}`,
    ...raw.data.split("\n").map((line) => `data: ${line}`)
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
 * 自动处理多字节 UTF-8 字符及单帧跨越多 chunk 到达、\r\n 行尾与注释心跳。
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

  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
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
    if (buffer.trim().length > 0) {
      const { frames } = drainSseBuffer(`${buffer}\n\n`);
      for (const raw of frames) {
        yield parseRawSseFrame(raw);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // 忽略已关闭流的 cancel 异常
    }
  }
}
