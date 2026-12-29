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
  CheckpointPageResult,
  CheckpointRecord,
  CheckpointReviewRequest,
  CheckpointReviewResponse,
  EvolveAdminTransport,
  EvolveRunListParams,
  EvolveRunListResult,
  EvolveRunRecord,
  RoutingQueryParams,
  RuntimeRoutingPolicy,
  TriggerEvolveRunRequest,
  UpdateRoutingRequest
} from "./checkpoint-types.js";
import {
  DEFAULT_ENDPOINTS,
  appendQuery,
  type AgentClientEndpoints,
  type RequestControlOptions
} from "./endpoints.js";
import { AgentClientError } from "./errors.js";
import { parseEnvelopeError } from "./http-transport.js";

/**
 * Checkpoint 管理与演进可观测独立客户端可覆写的端点子集。
 */
export type CheckpointAdminEndpoints = Pick<
  AgentClientEndpoints,
  | "checkpoints"
  | "checkpointDetail"
  | "checkpointInspection"
  | "checkpointDownload"
  | "checkpointReview"
  | "routing"
  | "evolveRuns"
  | "evolveRunTrigger"
  | "evolveRunCancel"
>;

/**
 * 轻量独立 `CheckpointAdminClient` 构造选项。
 */
export interface CheckpointAdminClientOptions {
  /** 最小传输适配器（仅需 `requestJson` + `requestRaw`），兼容企业宿主自有 Axios/Fetch 单例。 */
  readonly transport: EvolveAdminTransport;
  /** 可选企业响应信封解包钩子；配置后会通过 `requestRaw` 拿到真实 `Response` 后解析并解包（允许抛 `AgentClientError`）。 */
  readonly unwrapResponse?: (raw: unknown, response: Response) => unknown;
  /** 可选的管理端点路径覆写表。 */
  readonly endpoints?: Partial<CheckpointAdminEndpoints>;
}

const SAFE_CHECKPOINT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_EVOLVE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * 校验 Checkpoint ID，对齐后端安全标识符正则并拒绝路径穿越与 Git ref 危险形式（`..`、`.lock` 结尾、`.` 结尾）。
 */
export function assertValidCheckpointId(checkpointId: string): string {
  if (
    typeof checkpointId !== "string" ||
    !SAFE_CHECKPOINT_ID_RE.test(checkpointId) ||
    checkpointId.includes("..") ||
    checkpointId.endsWith(".lock") ||
    checkpointId.endsWith(".")
  ) {
    throw new AgentClientError(
      "INVALID_CHECKPOINT_ID",
      `非法的 checkpointId: ${JSON.stringify(checkpointId)}`,
      { retryable: false }
    );
  }
  return checkpointId;
}

/**
 * 校验演进任务 ID，阻止空串、路径穿越与 URL 控制字符注入。
 */
function assertValidEvolveRunId(evolveRunId: string): string {
  if (
    typeof evolveRunId !== "string" ||
    !SAFE_EVOLVE_RUN_ID_RE.test(evolveRunId) ||
    evolveRunId.includes("..")
  ) {
    throw new AgentClientError(
      "INVALID_EVOLVE_RUN_ID",
      `非法的 evolveRunId: ${JSON.stringify(evolveRunId)}`,
      { retryable: false }
    );
  }
  return evolveRunId;
}

function sanitizeDispositionFilename(raw: string): string | null {
  const cleaned = raw.replace(/[\r\n]+/g, "").trim();
  if (!cleaned) {
    return null;
  }
  // 剥离可能夹带的目录前缀，避免客户端直接拼接路径时发生穿越
  const base = cleaned.split(/[\\/]/).pop()?.trim() ?? "";
  if (!base || base === "." || base === "..") {
    return null;
  }
  return base;
}

/**
 * 从 HTTP `Content-Disposition` 响应头安全提取下载文件名。
 * 按 RFC 6266 / RFC 5987 优先解析 `filename*=`（如 `UTF-8''ckpt%201.tar.gz`），
 * 缺失时回退至普通带引号或不带引号的 `filename=`。
 */
export function parseContentDispositionFilename(
  header: string | null | undefined
): string | null {
  if (!header || typeof header !== "string") {
    return null;
  }
  const starMatch = /filename\*\s*=\s*(?:([^']*)'[^']*')?("?)([^";\r\n]+)\2/i.exec(header);
  if (starMatch && starMatch[3]) {
    const encoded = starMatch[3].trim();
    try {
      const decoded = decodeURIComponent(encoded);
      const sanitized = sanitizeDispositionFilename(decoded);
      if (sanitized) {
        return sanitized;
      }
    } catch {
      const fallback = sanitizeDispositionFilename(encoded);
      if (fallback) {
        return fallback;
      }
    }
  }

  const quotedMatch = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quotedMatch && quotedMatch[1] !== undefined) {
    const unescaped = quotedMatch[1].replace(/\\(["\\])/g, "$1");
    return sanitizeDispositionFilename(unescaped);
  }

  const plainMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (plainMatch && plainMatch[1]) {
    return sanitizeDispositionFilename(plainMatch[1]);
  }
  return null;
}

function parseTotalCountHeader(header: string | null | undefined): number | null {
  if (typeof header !== "string") {
    return null;
  }
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseHasMoreHeader(header: string | null | undefined): boolean | null {
  if (typeof header !== "string") {
    return null;
  }
  const normalized = header.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  return null;
}

function buildDefaultAdminEndpoints(
  overrides?: Partial<CheckpointAdminEndpoints>
): CheckpointAdminEndpoints {
  return {
    checkpoints: overrides?.checkpoints ?? DEFAULT_ENDPOINTS.checkpoints,
    checkpointDetail: overrides?.checkpointDetail ?? DEFAULT_ENDPOINTS.checkpointDetail,
    checkpointInspection:
      overrides?.checkpointInspection ?? DEFAULT_ENDPOINTS.checkpointInspection,
    checkpointDownload: overrides?.checkpointDownload ?? DEFAULT_ENDPOINTS.checkpointDownload,
    checkpointReview: overrides?.checkpointReview ?? DEFAULT_ENDPOINTS.checkpointReview,
    routing: overrides?.routing ?? DEFAULT_ENDPOINTS.routing,
    evolveRuns: overrides?.evolveRuns ?? DEFAULT_ENDPOINTS.evolveRuns,
    evolveRunTrigger: overrides?.evolveRunTrigger ?? DEFAULT_ENDPOINTS.evolveRunTrigger,
    evolveRunCancel: overrides?.evolveRunCancel ?? DEFAULT_ENDPOINTS.evolveRunCancel
  };
}

function normalizeInspectionQuery(
  params?: CheckpointInspectionParams
): Record<string, string | number | undefined> | undefined {
  if (!params) {
    return undefined;
  }
  const sections: string | undefined =
    typeof params.sections === "string"
      ? params.sections
      : Array.isArray(params.sections)
        ? params.sections
            .map((item) => item.trim())
            .filter(Boolean)
            .join(",")
        : undefined;
  return {
    runtimeKey: params.runtimeKey,
    tenantScope: params.tenantScope,
    sections: sections || undefined,
    maxBytes: params.maxBytes
  };
}

/**
 * 轻量独立的 Checkpoint 管理与 Harness² 演进可观测客户端：
 * 仅依赖最小 `EvolveAdminTransport` 适配器（零 SSE / Session / SeqStore 依赖），
 * 方便已有自有 Axios 单例与 401 刷新队列的企业宿主一行接入。
 */
export class CheckpointAdminClient {
  private readonly transport: EvolveAdminTransport;
  private readonly unwrapResponse?: (raw: unknown, response: Response) => unknown;
  private readonly endpoints: CheckpointAdminEndpoints;

  constructor(options: CheckpointAdminClientOptions) {
    this.transport = options.transport;
    this.unwrapResponse = options.unwrapResponse;
    this.endpoints = buildDefaultAdminEndpoints(options.endpoints);
  }

  private async ensureOk(resp: Response): Promise<Response> {
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const parsed = parseEnvelopeError(text, resp.status, resp.headers.get("x-error-code"));
      throw new AgentClientError(parsed.code || "HTTP_ERROR", parsed.message, {
        status: resp.status,
        retryable: parsed.retryable
      });
    }
    return resp;
  }

  private async readJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.unwrapResponse) {
      return this.transport.requestJson<T>(path, init);
    }
    const resp = await this.ensureOk(await this.transport.requestRaw(path, init));
    if (resp.status === 204 || resp.status === 205) {
      return undefined as T;
    }
    const text = await resp.text();
    if (text.trim() === "") {
      return undefined as T;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new AgentClientError(
        "INVALID_JSON_RESPONSE",
        `响应体 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
        { status: resp.status, retryable: false, cause: err }
      );
    }
    return this.unwrapResponse(raw, resp) as T;
  }

  private async readPageJson<T>(
    path: string,
    init: RequestInit = {}
  ): Promise<CheckpointPageResult<T>> {
    const resp = await this.ensureOk(await this.transport.requestRaw(path, init));
    const totalCount = parseTotalCountHeader(resp.headers.get("x-total-count"));
    const hasMore = parseHasMoreHeader(resp.headers.get("x-has-more"));
    if (resp.status === 204 || resp.status === 205) {
      return { items: [], totalCount, hasMore };
    }
    const text = await resp.text();
    if (text.trim() === "") {
      return { items: [], totalCount, hasMore };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new AgentClientError(
        "INVALID_JSON_RESPONSE",
        `响应体 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
        { status: resp.status, retryable: false, cause: err }
      );
    }
    const unwrapped = this.unwrapResponse ? this.unwrapResponse(raw, resp) : raw;
    if (!Array.isArray(unwrapped)) {
      throw new AgentClientError("INVALID_PAGE_RESPONSE", "分页列表响应体必须为数组", {
        status: resp.status,
        retryable: false
      });
    }
    return { items: unwrapped as T[], totalCount, hasMore };
  }

  /**
   * 列出指定运行时/租户域下的 Checkpoint 版本列表。
   */
  async listCheckpoints(
    params?: CheckpointListParams,
    options?: RequestControlOptions
  ): Promise<CheckpointRecord[]> {
    return this.readJson<CheckpointRecord[]>(appendQuery(this.endpoints.checkpoints, params), {
      signal: options?.signal
    });
  }

  /**
   * 列出指定运行时/租户域下的 Checkpoint 版本列表及分页响应头元数据（`X-Total-Count` / `X-Has-More`）。
   */
  async listCheckpointsPage(
    params?: CheckpointListParams,
    options?: RequestControlOptions
  ): Promise<CheckpointListResult> {
    return this.readPageJson<CheckpointRecord>(appendQuery(this.endpoints.checkpoints, params), {
      signal: options?.signal
    });
  }

  /**
   * 获取单个 Checkpoint 的完整详情记录。
   */
  async getCheckpoint(
    checkpointId: string,
    params?: CheckpointDetailParams,
    options?: RequestControlOptions
  ): Promise<CheckpointDetailResponse> {
    const safeId = assertValidCheckpointId(checkpointId);
    return this.readJson<CheckpointDetailResponse>(
      appendQuery(this.endpoints.checkpointDetail(safeId), params),
      { signal: options?.signal }
    );
  }

  /**
   * 获取 Checkpoint 的脱敏审阅检查视图（manifest / 评测报告 / 证据 Markdown / 补丁与差异）。
   */
  async getCheckpointInspection(
    checkpointId: string,
    params?: CheckpointInspectionParams,
    options?: RequestControlOptions
  ): Promise<CheckpointInspectionResponse> {
    const safeId = assertValidCheckpointId(checkpointId);
    return this.readJson<CheckpointInspectionResponse>(
      appendQuery(this.endpoints.checkpointInspection(safeId), normalizeInspectionQuery(params)),
      { signal: options?.signal }
    );
  }

  /**
   * 以 Blob 形式下载自包含 Checkpoint `.tar.gz` 归档包。
   */
  async downloadCheckpointArchive(
    checkpointId: string,
    params?: CheckpointDownloadParams,
    options?: RequestControlOptions
  ): Promise<Blob> {
    const result = await this.downloadCheckpointArchiveWithMeta(checkpointId, params, options);
    return result.blob;
  }

  /**
   * 下载自包含 Checkpoint `.tar.gz` 归档包并同时解析文件名与 SHA-256 校验头。
   */
  async downloadCheckpointArchiveWithMeta(
    checkpointId: string,
    params?: CheckpointDownloadParams,
    options?: RequestControlOptions
  ): Promise<CheckpointArchiveDownloadResult> {
    const safeId = assertValidCheckpointId(checkpointId);
    const resp = await this.ensureOk(
      await this.transport.requestRaw(
        appendQuery(this.endpoints.checkpointDownload(safeId), params),
        {
          method: "GET",
          signal: options?.signal
        }
      )
    );
    const filename = parseContentDispositionFilename(resp.headers.get("content-disposition"));
    const rawSha = resp.headers.get("x-checkpoint-sha256")?.trim() ?? "";
    const sha256 = rawSha.length > 0 ? rawSha : null;
    const blob = await resp.blob();
    return { blob, filename, sha256 };
  }

  /**
   * 提交 Checkpoint 人工审阅决定（Approve / Reject；驳回时客户端预校验必填 `reason`）。
   */
  async reviewCheckpoint(
    checkpointId: string,
    req: CheckpointReviewRequest,
    options?: RequestControlOptions
  ): Promise<CheckpointReviewResponse> {
    const safeId = assertValidCheckpointId(checkpointId);
    if (req.decision === "reject" && (!req.reason || req.reason.trim().length === 0)) {
      throw new AgentClientError("REVIEW_REASON_REQUIRED", "驳回 Checkpoint 时必须填写原因", {
        status: 422,
        retryable: false
      });
    }
    return this.readJson<CheckpointReviewResponse>(this.endpoints.checkpointReview(safeId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      signal: options?.signal
    });
  }

  /**
   * 查询指定运行时/租户域当前的 Checkpoint 路由与灰度策略。
   */
  async getRouting(
    params?: RoutingQueryParams,
    options?: RequestControlOptions
  ): Promise<RuntimeRoutingPolicy> {
    return this.readJson<RuntimeRoutingPolicy>(appendQuery(this.endpoints.routing, params), {
      signal: options?.signal
    });
  }

  /**
   * 切换指定运行时的活跃 Checkpoint 路由指针或灰度规则。
   */
  async updateRouting(
    req: UpdateRoutingRequest,
    options?: RequestControlOptions
  ): Promise<RuntimeRoutingPolicy> {
    assertValidCheckpointId(req.activeCheckpointId);
    if (Array.isArray(req.canaryRules)) {
      for (const rule of req.canaryRules) {
        assertValidCheckpointId(rule.checkpointId);
      }
    }
    return this.readJson<RuntimeRoutingPolicy>(this.endpoints.routing, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      signal: options?.signal
    });
  }

  /**
   * 查询 Harness² 演进任务可观测列表（含三集得分、报错率与常驻字符数）。
   */
  async listEvolveRuns(
    params?: EvolveRunListParams,
    options?: RequestControlOptions
  ): Promise<EvolveRunRecord[]> {
    return this.readJson<EvolveRunRecord[]>(appendQuery(this.endpoints.evolveRuns, params), {
      signal: options?.signal
    });
  }

  /**
   * 查询 Harness² 演进任务可观测列表及分页响应头元数据（`X-Total-Count` / `X-Has-More`）。
   */
  async listEvolveRunsPage(
    params?: EvolveRunListParams,
    options?: RequestControlOptions
  ): Promise<EvolveRunListResult> {
    return this.readPageJson<EvolveRunRecord>(appendQuery(this.endpoints.evolveRuns, params), {
      signal: options?.signal
    });
  }

  /**
   * 手动触发一条新的 Harness² 演进任务。
   */
  async triggerEvolveRun(
    req: TriggerEvolveRunRequest = {},
    options?: RequestControlOptions
  ): Promise<EvolveRunRecord> {
    if (req.baseCheckpointId) {
      assertValidCheckpointId(req.baseCheckpointId);
    }
    return this.readJson<EvolveRunRecord>(this.endpoints.evolveRunTrigger, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      signal: options?.signal
    });
  }

  /**
   * 取消指定的运行中 Harness² 演进任务。
   */
  async cancelEvolveRun(
    evolveRunId: string,
    options?: RequestControlOptions
  ): Promise<CancelEvolveRunResponse> {
    const safeRunId = assertValidEvolveRunId(evolveRunId);
    return this.readJson<CancelEvolveRunResponse>(this.endpoints.evolveRunCancel(safeRunId), {
      method: "POST",
      signal: options?.signal
    });
  }
}
