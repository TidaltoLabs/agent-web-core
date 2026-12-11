/**
 * AgentClient 统一运行期异常类型，携带错误码、HTTP 状态及可重试标志。
 */
export class AgentClientError extends Error {
  public readonly code: string;
  public readonly status: number | undefined;
  public readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options?: {
      status?: number;
      retryable?: boolean;
      cause?: unknown;
    }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentClientError";
    this.code = code;
    this.status = options?.status;
    this.retryable = options?.retryable ?? false;
  }
}

/**
 * 流式响应在未收到 done/error 终态事件前意外断开的专用异常，携带断点位置供续流恢复。
 */
export class SseStreamInterruptedError extends AgentClientError {
  public readonly lastSeq: number;
  public readonly runId: string | undefined;
  public readonly conversationUid: string | undefined;

  constructor(
    lastSeq = 0,
    message = "流式连接在收到终态事件前意外断开",
    options?: {
      runId?: string;
      conversationUid?: string;
      cause?: unknown;
    }
  ) {
    super("STREAM_INTERRUPTED", message, {
      retryable: true,
      cause: options?.cause
    });
    this.name = "SseStreamInterruptedError";
    this.lastSeq = lastSeq;
    this.runId = options?.runId;
    this.conversationUid = options?.conversationUid;
  }
}
