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
