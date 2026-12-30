import type {
  AsyncTaskRecord,
  HitlResolution,
  ToolAuditRecord,
  TurnAuditRecord
} from "@tidaltolabs/agent-protocol";
import { CheckpointAdminClient } from "./checkpoint-admin-client.js";
import type {
  CancelEvolveRunResponse,
  CheckpointArchiveDownloadResult,
  CheckpointDetailParams,
  CheckpointDetailResponse,
  CheckpointDownloadParams,
  CheckpointInspectionParams,
  CheckpointInspectionResponse,
  CheckpointListParams,
  CheckpointListResult,
  CheckpointRecord,
  CheckpointReviewRequest,
  CheckpointReviewResponse,
  EvolveRunListParams,
  EvolveRunListResult,
  EvolveRunRecord,
  RoutingQueryParams,
  RuntimeRoutingPolicy,
  TriggerEvolveRunRequest,
  TriggerEvolveRunResponse,
  UpdateRoutingRequest
} from "./checkpoint-types.js";
import {
  DEFAULT_ENDPOINTS,
  appendQuery,
  mergeHeadersCaseInsensitive,
  type ActiveRunResponse,
  type AgentClientEndpoints,
  type AgentClientOptions,
  type AuditListParams,
  type CapabilitiesResponse,
  type ConversationDetailParams,
  type ConversationDetailResponse,
  type ConversationSummary,
  type CreateConversationRequest,
  type HitlAction,
  type ModeCapabilityItem,
  type PluginCapabilityItem,
  type RequestControlOptions,
  type StartTurnBaseRequest,
  type StartTurnRequest,
  type StartTurnResponse,
  type StreamReconnectEvent,
  type StreamRunOptions,
  type UpdateConversationRequest
} from "./endpoints.js";
import { AgentHttpTransport } from "./http-transport.js";
import { MemorySeqCheckpointStore, type SeqCheckpointStore } from "./seq-store.js";
import { SseStreamRunner } from "./sse-stream.js";

export type {
  ActiveRunResponse,
  AgentClientEndpoints,
  AgentClientOptions,
  AuditListParams,
  CapabilitiesResponse,
  ConversationDetailParams,
  ConversationDetailResponse,
  ConversationSummary,
  CreateConversationRequest,
  HitlAction,
  HitlResolution,
  ModeCapabilityItem,
  PluginCapabilityItem,
  RequestControlOptions,
  StartTurnBaseRequest,
  StartTurnRequest,
  StartTurnResponse,
  StreamReconnectEvent,
  StreamRunOptions,
  UpdateConversationRequest
};

function sanitizeNonNegativeInt(raw: number | undefined, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : fallback;
}

function sanitizeNonNegativeNumber(raw: number | undefined, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, raw) : fallback;
}

/**
 * 框架无关的无头 Agent 服务端通信客户端门面：
 * 组合 `AgentHttpTransport` 与 `SseStreamRunner`，提供 401 刷新重放、一步/两步流式与断点续流、
 * 会话 CRUD（支持可选游标分页）、能力探活、审计查询及全 REST 方法 `AbortSignal` 透传。
 */
export class AgentClient {
  private readonly transport: AgentHttpTransport;
  private readonly streamRunner: SseStreamRunner;
  private readonly checkpointAdmin: CheckpointAdminClient;
  private readonly endpoints: AgentClientEndpoints;
  private readonly defaultHitlSubmitMessage: string;
  public readonly seqStore: SeqCheckpointStore;

  constructor(options: AgentClientOptions = {}) {
    this.transport = new AgentHttpTransport(options);
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...(options.endpoints ?? {}) };
    this.defaultHitlSubmitMessage = options.defaultHitlSubmitMessage ?? "确认提交";
    this.seqStore = options.seqStore ?? new MemorySeqCheckpointStore();
    this.streamRunner = new SseStreamRunner(this.transport, this.endpoints, this.seqStore, {
      maxRetries: sanitizeNonNegativeInt(options.maxRetries, 3),
      initialBackoffMs: sanitizeNonNegativeNumber(options.initialBackoffMs, 100),
      maxBackoffMs: sanitizeNonNegativeNumber(options.maxBackoffMs, 30_000),
      jitter: options.jitter ?? true,
      maxTotalReconnects: sanitizeNonNegativeInt(options.maxTotalReconnects, 20),
      ...(options.maxBufferBytes !== undefined ? { maxBufferBytes: options.maxBufferBytes } : {})
    });
    // 复用独立 CheckpointAdminClient；当配置 unwrapResponse 时由其经 requestRaw（不解包）统一执行一次解包，避免双重解包
    this.checkpointAdmin = new CheckpointAdminClient({
      transport: {
        requestJson: <T>(path: string, init?: RequestInit) => this.transport.requestJson<T>(path, init),
        requestRaw: (path: string, init?: RequestInit) => this.transport.sendAuthedRequest(path, init)
      },
      ...(options.unwrapResponse ? { unwrapResponse: options.unwrapResponse } : {}),
      endpoints: this.endpoints
    });
  }

  /**
   * 发起通用受鉴权 HTTP 请求（自动附加 `getHeaders`、`credentials` 与 401 single-flight 刷新重放）。
   */
  async request(pathname: string, init: RequestInit = {}): Promise<Response> {
    return this.transport.sendAuthedRequest(pathname, init);
  }

  /**
   * 发起通用受鉴权 JSON 请求；对 HTTP 204/205 或空响应体直接返回 `undefined` 且不触发 `unwrapResponse`。
   */
  async requestJson<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    return this.transport.requestJson<T>(pathname, init);
  }

  /**
   * 发起通用受鉴权二进制下载请求并返回 `Blob`。
   */
  async requestBlob(pathname: string, init: RequestInit = {}): Promise<Blob> {
    return this.transport.requestBlob(pathname, init);
  }

  /**
   * 发起一轮新的服务端 Agent 执行，返回会话与运行标识并初始化本地 seq 检查点。
   */
  async startTurn(req: StartTurnRequest, options?: RequestControlOptions): Promise<StartTurnResponse> {
    const res = await this.requestJson<StartTurnResponse>(this.endpoints.startTurn, {
      method: "POST",
      body: JSON.stringify(req),
      signal: options?.signal
    });
    try {
      await this.seqStore.saveRunCheckpoint({
        conversationUid: res.conversationUid,
        runId: res.runId,
        lastSeq: 0,
        updatedAt: Date.now()
      });
    } catch {
      // 服务端已接收 Turn，不因本地检查点存储异常丢弃已创建的运行标识
    }
    return res;
  }

  /**
   * 一步直连发起轮次并消费标准 SSE 响应（默认对接 `POST /runs/stream`），支持 401 重放与断线自动续流。
   */
  async streamTurnDirect(
    req: StartTurnRequest,
    options: StreamRunOptions & {
      pathname?: string;
      headers?: HeadersInit;
      credentials?: RequestCredentials;
    } = {}
  ): Promise<number> {
    const {
      pathname = this.endpoints.streamTurnDirect,
      headers: extraHeaders,
      credentials,
      ...streamOpts
    } = options;
    const mergedHeaders = mergeHeadersCaseInsensitive(
      { "Content-Type": "application/json" },
      extraHeaders
    );
    return this.streamDirect(
      pathname,
      {
        method: "POST",
        headers: mergedHeaders,
        ...(credentials !== undefined ? { credentials } : {}),
        body: JSON.stringify(req)
      },
      {
        ...streamOpts,
        conversationUid: streamOpts.conversationUid ?? req.conversationUid
      }
    );
  }

  /**
   * 便捷提交 HITL 人工确认/消歧/表单回执并启动下一轮执行。
   */
  async submitHitl(
    conversationUid: string,
    resolution: HitlResolution,
    extra?: Omit<Partial<StartTurnBaseRequest>, "conversationUid" | "hitlResolution"> &
      Record<string, unknown>,
    options?: RequestControlOptions
  ): Promise<StartTurnResponse> {
    const selectedText =
      resolution.selectedOptionIds && resolution.selectedOptionIds.length > 0
        ? resolution.selectedOptionIds.join(",")
        : undefined;
    const fallbackMessage =
      (resolution.customInput && resolution.customInput.trim()) ||
      resolution.selectedOptionId ||
      selectedText ||
      resolution.action ||
      this.defaultHitlSubmitMessage;
    return this.startTurn(
      {
        ...extra,
        conversationUid,
        message: typeof extra?.message === "string" ? extra.message : fallbackMessage,
        hitlResolution: resolution
      },
      options
    );
  }

  /**
   * 列出当前用户的历史会话列表。
   */
  async listConversations(
    params?: {
      mode?: string;
      groupName?: string;
      limit?: number;
      offset?: number;
    },
    options?: RequestControlOptions
  ): Promise<ConversationSummary[]> {
    return this.requestJson<ConversationSummary[]>(
      appendQuery(this.endpoints.conversations, params),
      { signal: options?.signal }
    );
  }

  /**
   * 新建一条会话。
   */
  async createConversation(
    req: CreateConversationRequest = {},
    options?: RequestControlOptions
  ): Promise<ConversationSummary> {
    return this.requestJson<ConversationSummary>(this.endpoints.conversations, {
      method: "POST",
      body: JSON.stringify(req),
      signal: options?.signal
    });
  }

  /**
   * 读取指定会话的元信息、历史消息（支持可选 `beforeSeq`/`afterSeq`/`limit` 游标分页）与当前活跃运行标识。
   */
  async getConversationDetail(
    conversationUid: string,
    params?: ConversationDetailParams,
    options?: RequestControlOptions
  ): Promise<ConversationDetailResponse> {
    const query = params
      ? { beforeSeq: params.beforeSeq, afterSeq: params.afterSeq, limit: params.limit }
      : undefined;
    return this.requestJson<ConversationDetailResponse>(
      appendQuery(this.endpoints.conversationDetail(conversationUid), query),
      { signal: options?.signal ?? params?.signal }
    );
  }

  /**
   * 更新会话标题、分组或摘要等元信息。
   */
  async updateConversation(
    conversationUid: string,
    patch: UpdateConversationRequest,
    options?: RequestControlOptions
  ): Promise<ConversationSummary> {
    return this.requestJson<ConversationSummary>(this.endpoints.conversationDetail(conversationUid), {
      method: "PATCH",
      body: JSON.stringify(patch),
      signal: options?.signal
    });
  }

  /**
   * 删除指定会话（兼容后端返回 HTTP 204 空体时回退 `{ deleted: true }`）。
   */
  async deleteConversation(
    conversationUid: string,
    options?: RequestControlOptions
  ): Promise<{ deleted: boolean }> {
    const res = await this.requestJson<{ deleted: boolean } | undefined>(
      this.endpoints.conversationDetail(conversationUid),
      { method: "DELETE", signal: options?.signal }
    );
    return res ?? { deleted: true };
  }

  /**
   * 获取服务端已注册模式、能力插件与特性开关清单。
   */
  async getCapabilities(options?: RequestControlOptions): Promise<CapabilitiesResponse> {
    return this.requestJson<CapabilitiesResponse>(this.endpoints.capabilities, {
      signal: options?.signal
    });
  }

  /**
   * 查询当前用户可见的轮次遥测审计日志。
   */
  async listTurnAudits(
    params?: Omit<AuditListParams, "runId">,
    options?: RequestControlOptions
  ): Promise<TurnAuditRecord[]> {
    return this.requestJson<TurnAuditRecord[]>(appendQuery(this.endpoints.turnAudits, params), {
      signal: options?.signal
    });
  }

  /**
   * 查询当前用户可见的工具调用与越权拦截审计日志。
   */
  async listToolAudits(
    params?: AuditListParams,
    options?: RequestControlOptions
  ): Promise<ToolAuditRecord[]> {
    return this.requestJson<ToolAuditRecord[]>(appendQuery(this.endpoints.toolAudits, params), {
      signal: options?.signal
    });
  }

  /**
   * 查询指定会话是否存在仍在进行中的 run（用于页面刷新后自动续流探测）。
   */
  async getActiveRun(
    conversationUid: string,
    options?: RequestControlOptions
  ): Promise<ActiveRunResponse> {
    return this.requestJson<ActiveRunResponse>(this.endpoints.activeRun(conversationUid), {
      signal: options?.signal
    });
  }

  /**
   * 一步直连流式接口（如 `POST /runs/stream` 返回 SSE 响应体）。
   */
  async streamDirect(
    pathname: string,
    init: RequestInit = {},
    options: StreamRunOptions = {}
  ): Promise<number> {
    return this.streamRunner.streamDirect(pathname, init, options);
  }

  /**
   * 订阅并自动断点续流消费 run 事件流。
   */
  async streamRun(runId: string, options: StreamRunOptions = {}): Promise<number> {
    return this.streamRunner.streamRun(runId, options);
  }

  /**
   * 尝试在页面刷新或恢复会话时自动续接未完成的运行流；若无活跃运行返回 null。
   */
  async resumeConversation(
    conversationUid: string,
    options: Omit<StreamRunOptions, "conversationUid"> = {}
  ): Promise<string | null> {
    const active = await this.getActiveRun(conversationUid, { signal: options.signal });
    const localCkpt = await this.seqStore.getConversationRun(conversationUid);
    const targetRunId = active.activeRunId;
    if (!targetRunId) {
      if (localCkpt) {
        await this.seqStore.clearConversationRun(conversationUid);
      }
      return null;
    }
    const afterSeq =
      options.afterSeq ?? (localCkpt && localCkpt.runId === targetRunId ? localCkpt.lastSeq : 0);
    await this.streamRun(targetRunId, {
      ...options,
      conversationUid,
      afterSeq
    });
    return targetRunId;
  }

  /**
   * 取消正在执行的运行流。
   */
  async cancelRun(runId: string, options?: RequestControlOptions): Promise<{ cancelled: boolean }> {
    return this.requestJson<{ cancelled: boolean }>(this.endpoints.cancelRun(runId), {
      method: "POST",
      signal: options?.signal
    });
  }

  /**
   * 查询异步任务台账列表。
   */
  async listTasks(
    params?: { conversationUid?: string },
    options?: RequestControlOptions
  ): Promise<AsyncTaskRecord[]> {
    return this.requestJson<AsyncTaskRecord[]>(
      appendQuery(this.endpoints.tasks, params ? { conversationUid: params.conversationUid } : undefined),
      { signal: options?.signal }
    );
  }

  /**
   * 取消指定异步后台任务。
   */
  async cancelTask(taskUid: string, options?: RequestControlOptions): Promise<{ cancelled: boolean }> {
    return this.requestJson<{ cancelled: boolean }>(this.endpoints.cancelTask(taskUid), {
      method: "POST",
      signal: options?.signal
    });
  }

  /**
   * 拼接产物下载 URL。
   * 注意：该方法仅做路径拼接，不会携带 `getHeaders` 返回的自定义请求头（如 `Authorization`）；
   * 若接口依赖请求头鉴权或需要 401 自动刷新重试，请改用 `downloadArtifact()`。
   */
  getArtifactUrl(artifactUid: string): string {
    return this.transport.buildUrl(this.endpoints.artifact(artifactUid));
  }

  /**
   * 携带自定义鉴权头并自动处理 401 刷新重试地流式下载异步任务产物响应。
   */
  async downloadArtifact(artifactUid: string, init: RequestInit = {}): Promise<Response> {
    return this.request(this.endpoints.artifact(artifactUid), {
      method: "GET",
      ...init
    });
  }

  /**
   * 列出指定运行时/租户域下的 Checkpoint 版本列表（受 401 单飞刷新保护）。
   */
  async listCheckpoints(
    params?: CheckpointListParams,
    options?: RequestControlOptions
  ): Promise<CheckpointRecord[]> {
    return this.checkpointAdmin.listCheckpoints(params, options);
  }

  /**
   * 列出指定运行时/租户域下的 Checkpoint 版本列表及分页响应头元数据（受 401 单飞刷新保护）。
   */
  async listCheckpointsPage(
    params?: CheckpointListParams,
    options?: RequestControlOptions
  ): Promise<CheckpointListResult> {
    return this.checkpointAdmin.listCheckpointsPage(params, options);
  }

  /**
   * 获取指定 Checkpoint 详情记录（受 401 单飞刷新保护）。
   */
  async getCheckpoint(
    checkpointId: string,
    params?: CheckpointDetailParams,
    options?: RequestControlOptions
  ): Promise<CheckpointDetailResponse> {
    return this.checkpointAdmin.getCheckpoint(checkpointId, params, options);
  }

  /**
   * 获取 Checkpoint 的脱敏审阅检查视图（manifest / 评测报告 / 证据 Markdown / 补丁与差异；受 401 单飞刷新保护）。
   */
  async getCheckpointInspection(
    checkpointId: string,
    params?: CheckpointInspectionParams,
    options?: RequestControlOptions
  ): Promise<CheckpointInspectionResponse> {
    return this.checkpointAdmin.getCheckpointInspection(checkpointId, params, options);
  }

  /**
   * 查询指定运行时/租户域当前的 Checkpoint 路由与灰度策略（受 401 单飞刷新保护）。
   */
  async getRouting(
    params?: RoutingQueryParams,
    options?: RequestControlOptions
  ): Promise<RuntimeRoutingPolicy> {
    return this.checkpointAdmin.getRouting(params, options);
  }

  /**
   * 切换指定运行时的活跃 Checkpoint 路由指针或灰度规则（受 401 单飞刷新保护）。
   */
  async updateRouting(
    req: UpdateRoutingRequest,
    options?: RequestControlOptions
  ): Promise<RuntimeRoutingPolicy> {
    return this.checkpointAdmin.updateRouting(req, options);
  }

  /**
   * 提交 Checkpoint 人工审阅决定（Approve / Reject 附理由；受 401 单飞刷新保护）。
   */
  async reviewCheckpoint(
    checkpointId: string,
    req: CheckpointReviewRequest,
    options?: RequestControlOptions
  ): Promise<CheckpointReviewResponse> {
    return this.checkpointAdmin.reviewCheckpoint(checkpointId, req, options);
  }

  /**
   * 以 Blob 形式下载自包含 Checkpoint `.tar.gz` 归档包（受 401 单飞刷新保护）。
   */
  async downloadCheckpointArchive(
    checkpointId: string,
    params?: CheckpointDownloadParams,
    options?: RequestControlOptions
  ): Promise<Blob> {
    return this.checkpointAdmin.downloadCheckpointArchive(checkpointId, params, options);
  }

  /**
   * 下载自包含 Checkpoint `.tar.gz` 归档包并解析文件名与 `X-Checkpoint-Sha256` 校验头（受 401 单飞刷新保护）。
   */
  async downloadCheckpointArchiveWithMeta(
    checkpointId: string,
    params?: CheckpointDownloadParams,
    options?: RequestControlOptions
  ): Promise<CheckpointArchiveDownloadResult> {
    return this.checkpointAdmin.downloadCheckpointArchiveWithMeta(checkpointId, params, options);
  }

  /**
   * 查询 Harness² 演进任务可观测列表（含三集得分、报错率与常驻字符数；受 401 单飞刷新保护）。
   */
  async listEvolveRuns(
    params?: EvolveRunListParams,
    options?: RequestControlOptions
  ): Promise<EvolveRunRecord[]> {
    return this.checkpointAdmin.listEvolveRuns(params, options);
  }

  /**
   * 查询 Harness² 演进任务可观测列表及分页响应头元数据（受 401 单飞刷新保护）。
   */
  async listEvolveRunsPage(
    params?: EvolveRunListParams,
    options?: RequestControlOptions
  ): Promise<EvolveRunListResult> {
    return this.checkpointAdmin.listEvolveRunsPage(params, options);
  }

  /**
   * 手动触发一条 Harness² 演进任务（受 401 单飞刷新保护）。
   */
  async triggerEvolveRun<T extends TriggerEvolveRunResponse = EvolveRunRecord>(
    req?: TriggerEvolveRunRequest,
    options?: RequestControlOptions
  ): Promise<T> {
    return this.checkpointAdmin.triggerEvolveRun<T>(req, options);
  }

  /**
   * 取消指定的运行中 Harness² 演进任务（受 401 单飞刷新保护）。
   */
  async cancelEvolveRun(
    evolveRunId: string,
    options?: RequestControlOptions
  ): Promise<CancelEvolveRunResponse> {
    return this.checkpointAdmin.cancelEvolveRun(evolveRunId, options);
  }
}
