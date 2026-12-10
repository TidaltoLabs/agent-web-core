import { parseSseFrame, type SseEventFrame } from "@tidaltolabs/agent-protocol";
import { AgentClientError } from "./errors.js";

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

  const processFrame = (rawFrame: string): SseEventFrame | null => {
    const normalized = rawFrame.replace(/\r\n/g, "\n").trim();
    if (!normalized) {
      return null;
    }
    // 忽略纯注释/心跳帧（以 ':' 开头）
    const nonCommentLines = normalized
      .split("\n")
      .filter((line) => line.length > 0 && !line.startsWith(":"));
    if (nonCommentLines.length === 0) {
      return null;
    }
    try {
      return parseSseFrame(nonCommentLines.join("\n"));
    } catch (err) {
      throw new AgentClientError("SSE_FRAME_INVALID", `SSE 事件帧校验失败: ${String(err)}`, {
        retryable: false,
        cause: err
      });
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let sepIndex = buffer.indexOf("\n\n");
      while (sepIndex !== -1) {
        const rawBlock = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        const frame = processFrame(rawBlock);
        if (frame !== null) {
          yield frame;
        }
        sepIndex = buffer.indexOf("\n\n");
      }
    }

    // 刷新尾部残余字节与未闭合尾帧
    buffer += decoder.decode().replace(/\r\n/g, "\n");
    if (buffer.trim().length > 0) {
      const tailFrame = processFrame(buffer);
      if (tailFrame !== null) {
        yield tailFrame;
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
