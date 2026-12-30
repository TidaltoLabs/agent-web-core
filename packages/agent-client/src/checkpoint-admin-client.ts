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
  EvolveAdminHeadersLike,
  EvolveAdminRawResponse,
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
  /** 可选企业响应信封解包钩子；配置后会通过 `requestRaw` 拿到响应对象后解析并解包（允许抛 `AgentClientError`）。 */
  unwrapResponse?(raw: unknown, response: Response | EvolveAdminRawResponse): unknown;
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
 * 安全解码 UTF-8 字节数组：优先使用 `globalThis.TextDecoder`，
 * 宿主缺失 `TextDecoder` 时使用纯 JS RFC 3629 解码兜底（含多字节字符、代理对、非法序列替换与可选 BOM 剥离）。
 */
function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (typeof globalThis.TextDecoder === "function") {
    return new globalThis.TextDecoder("utf-8").decode(bytes);
  }
  let i = 0;
  // 与 TextDecoder("utf-8") 默认 ignoreBOM: false 对齐，剥离首部 UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    i = 3;
  }
  let out = "";
  while (i < bytes.length) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 < bytes.length) {
        const b1 = bytes[i + 1]!;
        if ((b1 & 0xc0) === 0x80) {
          out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
          i += 2;
          continue;
        }
      }
      out += "\uFFFD";
      i += 1;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 < bytes.length) {
        const b1 = bytes[i + 1]!;
        const b2 = bytes[i + 2]!;
        const validB1 =
          b0 === 0xe0
            ? b1 >= 0xa0 && b1 <= 0xbf
            : b0 === 0xed
              ? b1 >= 0x80 && b1 <= 0x9f
              : (b1 & 0xc0) === 0x80;
        if (validB1 && (b2 & 0xc0) === 0x80) {
          const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
          out += String.fromCharCode(cp);
          i += 3;
          continue;
        }
      }
      out += "\uFFFD";
      i += 1;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 < bytes.length) {
        const b1 = bytes[i + 1]!;
        const b2 = bytes[i + 2]!;
        const b3 = bytes[i + 3]!;
        const validB1 =
          b0 === 0xf0
            ? b1 >= 0x90 && b1 <= 0xbf
            : b0 === 0xf4
              ? b1 >= 0x80 && b1 <= 0x8f
              : (b1 & 0xc0) === 0x80;
        if (validB1 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
          const cp =
            ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
          const shifted = cp - 0x10000;
          out += String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff));
          i += 4;
          continue;
        }
      }
      out += "\uFFFD";
      i += 1;
    } else {
      out += "\uFFFD";
      i += 1;
    }
  }
  return out;
}

function normalizeHeaderValue(raw: unknown): string | null {
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    const parts = raw.filter((item): item is string => typeof item === "string");
    return parts.length > 0 ? parts.join(", ") : null;
  }
  return null;
}

/**
 * 从框架无关的响应头对象（`Headers`、普通键值字典或 `{ get(name) }`）按大小写不敏感读取指定头值。
 * 若字典存在大小写重复键且其一为 `null`/`undefined`，将继续查找非空有效值；数组值按 `", "` 拼接。
 */
function readHeader(
  headers: EvolveAdminHeadersLike | null | undefined,
  name: string
): string | null {
  if (!headers) {
    return null;
  }
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get: (n: string) => unknown }).get(name);
    return normalizeHeaderValue(val);
  }
  const record = headers as Readonly<Record<string, unknown>>;
  if (Object.hasOwn(record, name)) {
    const direct = normalizeHeaderValue(record[name]);
    if (direct !== null) {
      return direct;
    }
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) {
      const normalized = normalizeHeaderValue(v);
      if (normalized !== null) {
        return normalized;
      }
    }
  }
  return null;
}

/**
 * 判断框架无关响应对象是否处于成功状态（省略 `ok` 时允许 HTTP 2xx 与 `304 Not Modified`）。
 */
function isResponseOk(resp: Response | EvolveAdminRawResponse): boolean {
  if (typeof resp.ok === "boolean") {
    return resp.ok;
  }
  return (resp.status >= 200 && resp.status < 300) || resp.status === 304;
}

/**
 * 从响应对象尽可能读取错误正文文本（`json() => null/undefined` 返回空串，避免拼出 `HTTP 500: ""`）。
 */
async function readErrorBodyText(resp: Response | EvolveAdminRawResponse): Promise<string> {
  try {
    if (typeof resp.text === "function") {
      return await resp.text();
    }
    if (typeof resp.bytes === "function") {
      return decodeUtf8Bytes(await resp.bytes());
    }
    if (typeof resp.json === "function") {
      const parsed = await resp.json();
      if (parsed === null || parsed === undefined) {
        return "";
      }
      return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    }
    if (typeof resp.blob === "function") {
      return await (await resp.blob()).text();
    }
  } catch {
    return "";
  }
  return "";
}

/**
 * 从框架无关响应对象解析 JSON 载荷（优先 `text()` 以保留空体与统一 `INVALID_JSON_RESPONSE` 错误语义）。
 */
async function readParsedJson(
  resp: Response | EvolveAdminRawResponse
): Promise<{ empty: true } | { empty: false; value: unknown }> {
  if (resp.status === 204 || resp.status === 205 || resp.status === 304) {
    return { empty: true };
  }
  if (readHeader(resp.headers, "content-length")?.trim() === "0") {
    return { empty: true };
  }
  if (typeof resp.text === "function") {
    const text = await resp.text();
    if (text.trim() === "") {
      return { empty: true };
    }
    try {
      return { empty: false, value: JSON.parse(text) };
    } catch (err) {
      throw new AgentClientError(
        "INVALID_JSON_RESPONSE",
        `响应体 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
        { status: resp.status, retryable: false, cause: err }
      );
    }
  }
  if (typeof resp.json === "function") {
    try {
      const value = await resp.json();
      if (value === undefined) {
        return { empty: true };
      }
      return { empty: false, value };
    } catch (err) {
      throw new AgentClientError(
        "INVALID_JSON_RESPONSE",
        `响应体 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
        { status: resp.status, retryable: false, cause: err }
      );
    }
  }
  if (typeof resp.bytes === "function" || typeof resp.blob === "function") {
    const text =
      typeof resp.bytes === "function"
        ? decodeUtf8Bytes(await resp.bytes())
        : await (await resp.blob!()).text();
    if (text.trim() === "") {
      return { empty: true };
    }
    try {
      return { empty: false, value: JSON.parse(text) };
    } catch (err) {
      throw new AgentClientError(
        "INVALID_JSON_RESPONSE",
        `响应体 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
        { status: resp.status, retryable: false, cause: err }
      );
    }
  }
  throw new AgentClientError(
    "INVALID_RESPONSE_ADAPTER",
    "响应对象缺少可读载荷方法（text/json/bytes/blob）",
    { status: resp.status, retryable: false }
  );
}

/**
 * 从框架无关响应对象读取二进制归档 `Blob`（优先 `blob()`，回退 `bytes()` / `text()`）。
 */
async function readResponseBlob(resp: Response | EvolveAdminRawResponse): Promise<Blob> {
  if (typeof resp.blob === "function") {
    return resp.blob();
  }
  const contentType = readHeader(resp.headers, "content-type") ?? "application/octet-stream";
  if (typeof resp.bytes === "function") {
    const bytes = await resp.bytes();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Blob([copy], { type: contentType });
  }
  if (typeof resp.text === "function") {
    const text = await resp.text();
    return new Blob([text], { type: contentType });
  }
  throw new AgentClientError(
    "INVALID_RESPONSE_ADAPTER",
    "响应对象缺少二进制读取方法（blob/bytes/text）",
    { status: resp.status, retryable: false }
  );
}

/**
 * 轻量独立的 Checkpoint 管理与 Harness² 演进可观测客户端：
 * 仅依赖最小 `EvolveAdminTransport` 适配器（零 SSE / Session / SeqStore 依赖），
 * 方便已有自有 Axios 单例与 401 刷新队列的企业宿主一行接入。
 */
export class CheckpointAdminClient {
  private readonly transport: EvolveAdminTransport;
  private readonly unwrapResponse?: (
    raw: unknown,
    response: Response | EvolveAdminRawResponse
  ) => unknown;
  private readonly endpoints: CheckpointAdminEndpoints;

  constructor(options: CheckpointAdminClientOptions) {
    this.transport = options.transport;
    this.unwrapResponse = options.unwrapResponse;
    this.endpoints = buildDefaultAdminEndpoints(options.endpoints);
  }

  private async ensureOk(
    resp: Response | EvolveAdminRawResponse
  ): Promise<Response | EvolveAdminRawResponse> {
    if (!isResponseOk(resp)) {
      const text = await readErrorBodyText(resp);
      const parsed = parseEnvelopeError(text, resp.status, readHeader(resp.headers, "x-error-code"));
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
    const parsed = await readParsedJson(resp);
    if (parsed.empty) {
      return undefined as T;
    }
    return this.unwrapResponse(parsed.value, resp) as T;
  }

  private async readPageJson<T>(
    path: string,
    init: RequestInit = {}
  ): Promise<CheckpointPageResult<T>> {
    const resp = await this.ensureOk(await this.transport.requestRaw(path, init));
    const totalCount = parseTotalCountHeader(readHeader(resp.headers, "x-total-count"));
    const hasMore = parseHasMoreHeader(readHeader(resp.headers, "x-has-more"));
    const parsed = await readParsedJson(resp);
    if (parsed.empty) {
      return { items: [], totalCount, hasMore };
    }
    const unwrapped = this.unwrapResponse ? this.unwrapResponse(parsed.value, resp) : parsed.value;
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
    const filename = parseContentDispositionFilename(
      readHeader(resp.headers, "content-disposition")
    );
    const rawSha = readHeader(resp.headers, "x-checkpoint-sha256")?.trim() ?? "";
    const sha256 = rawSha.length > 0 ? rawSha : null;
    const blob = await readResponseBlob(resp);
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
