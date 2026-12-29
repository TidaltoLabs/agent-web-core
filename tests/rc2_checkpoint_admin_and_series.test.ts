import { describe, expect, it, vi } from "vitest";
import {
  AgentClient,
  AgentClientError,
  CheckpointAdminClient,
  parseContentDispositionFilename,
  type CheckpointListResult,
  type CheckpointPageResult,
  type EvolveAdminTransport,
  type EvolveRunListResult,
  type EvolveRunRecord
} from "../packages/agent-client/src/index.js";
import {
  detectOverfitSuspected,
  normalizeCheckpointConvergencePoint,
  normalizeCheckpointSeriesState
} from "../packages/agent-state/src/index.js";

/**
 * 模拟企业通用 `{ code, message, data }` 信封解包函数（非泛型签名验证兼容性）。
 */
function unwrapBizEnvelope(raw: unknown, response: Response): unknown {
  if (raw && typeof raw === "object" && "code" in raw) {
    const env = raw as { code: number | string; message?: string; data?: unknown };
    if (env.code !== 200 && env.code !== 0) {
      throw new AgentClientError(String(env.code), env.message ?? "业务请求失败", {
        status: response.status,
        retryable: false
      });
    }
    return env.data;
  }
  return raw;
}

describe("RC2 · parseContentDispositionFilename", () => {
  it("优先解析 RFC 5987 filename*=UTF-8'' 并兼容引号/裸文件名与安全剥离", () => {
    expect(
      parseContentDispositionFilename(
        `attachment; filename="fallback.tar.gz"; filename*=UTF-8''ckpt%20%E4%B8%AD%E6%96%87.tar.gz`
      )
    ).toBe("ckpt 中文.tar.gz");
    expect(parseContentDispositionFilename(`attachment; filename="a\\"b.tar.gz"`)).toBe(
      `a"b.tar.gz`
    );
    // 反斜杠路径分隔符同样安全剥离，防止 Windows 路径穿越
    expect(parseContentDispositionFilename(`attachment; filename="a\\"b\\\\c.tar.gz"`)).toBe(
      "c.tar.gz"
    );
    expect(parseContentDispositionFilename(`attachment; filename=plain_001.tar.gz`)).toBe(
      "plain_001.tar.gz"
    );
    // 非法百分号编码回退并剥离路径穿越前缀
    expect(parseContentDispositionFilename(`attachment; filename*=UTF-8''../../bad%E0.tar.gz`)).toBe(
      "bad%E0.tar.gz"
    );
    // 缺失、空值及危险名称返回 null
    expect(parseContentDispositionFilename(null)).toBeNull();
    expect(parseContentDispositionFilename(undefined)).toBeNull();
    expect(parseContentDispositionFilename("")).toBeNull();
    expect(parseContentDispositionFilename(`attachment; filename=".."` )).toBeNull();
    expect(parseContentDispositionFilename(`attachment; filename="."`)).toBeNull();
    expect(parseContentDispositionFilename(`inline`)).toBeNull();
  });
});

describe("RC2 · unwrapResponse 企业信封解包与非 200 转换", () => {
  it("AgentClient 与独立 CheckpointAdminClient 支持普通函数 unwrapResponse 且仅解包一次", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/checkpoints/ckpt_fail")) {
        return Response.json({ code: 40301, message: "无权查看该 Checkpoint", data: null });
      }
      if (url.includes("/checkpoints/ckpt_empty")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/checkpoints/ckpt_blank")) {
        return new Response("   ", { status: 200 });
      }
      if (url.includes("/checkpoints/ckpt_badjson")) {
        return new Response("{broken", { status: 200 });
      }
      if (url.includes("/checkpoints/ckpt_ok")) {
        return Response.json({
          code: 200,
          message: "ok",
          data: {
            record: {
              runtimeKey: "rt-main",
              checkpointId: "ckpt_ok",
              appVersion: "1.3.0",
              appBaseCommit: "abc123",
              contentSha256: "f".repeat(64),
              status: "approved",
              origin: "harness2_evolve",
              reviewedByName: "张三",
              archiveSha256: "e".repeat(64)
            },
            archiveAvailable: true,
            archiveSha256: "e".repeat(64),
            surfaceFileCount: 3,
            patchCount: 1
          }
        });
      }
      return Response.json({ code: 200, message: "ok", data: [] });
    };

    const unwrapSpy = vi.fn(unwrapBizEnvelope);
    const client = new AgentClient({
      baseUrl: "https://biz.example.com",
      fetchImpl: mockFetch,
      unwrapResponse: unwrapSpy
    });

    const detail = await client.getCheckpoint("ckpt_ok", {
      runtimeKey: "rt-main",
      tenantScope: "tenant-a"
    });
    expect(detail.record.status).toBe("approved");
    expect(detail.record.reviewedByName).toBe("张三");
    expect(detail.archiveAvailable).toBe(true);
    expect(detail.archiveSha256).toBe("e".repeat(64));
    expect(detail.surfaceFileCount).toBe(3);
    expect(detail.patchCount).toBe(1);
    // 复用 CheckpointAdminClient 不得二次解包
    expect(unwrapSpy).toHaveBeenCalledTimes(1);

    await expect(client.getCheckpoint("ckpt_fail")).rejects.toMatchObject({
      name: "AgentClientError",
      code: "40301",
      message: "无权查看该 Checkpoint",
      status: 200
    });

    // 独立 CheckpointAdminClient 开启 unwrapResponse 时的 204 / 空体 / 坏 JSON 边界
    const adminTransport: EvolveAdminTransport = {
      requestJson: async () => {
        throw new Error("配置 unwrapResponse 时应走 requestRaw 获取真实 Response");
      },
      requestRaw: (path, init) => mockFetch(`https://biz.example.com${path}`, init)
    };
    const admin = new CheckpointAdminClient({
      transport: adminTransport,
      unwrapResponse: unwrapBizEnvelope
    });

    expect(await admin.getCheckpoint("ckpt_empty")).toBeUndefined();
    expect(await admin.getCheckpoint("ckpt_blank")).toBeUndefined();
    await expect(admin.getCheckpoint("ckpt_badjson")).rejects.toMatchObject({
      code: "INVALID_JSON_RESPONSE"
    });
    await expect(admin.getCheckpoint("ckpt_fail")).rejects.toMatchObject({
      code: "40301",
      message: "无权查看该 Checkpoint"
    });
  });
});

describe("RC2 · 独立 CheckpointAdminClient 桥梁模式与全部 11 个管理方法", () => {
  it("零 SSE/Session/SeqStore 依赖完整调用 11 个方法并覆盖 7 态、forceOverride、allowAttributes 与检查响应", async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const sha = "a".repeat(64);
    const mockRaw = async (path: string, init?: RequestInit): Promise<Response> => {
      calls.push({
        path,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined
      });
      if (path.startsWith("/api/admin/checkpoints/ckpt_dl_err/download")) {
        return new Response(JSON.stringify({ code: "ARCHIVE_MISSING", message: "归档不存在" }), {
          status: 404
        });
      }
      if (path.startsWith("/api/admin/checkpoints/ckpt_01/download")) {
        return new Response(new Uint8Array([0x1f, 0x8b, 0x08]), {
          status: 200,
          headers: {
            "Content-Type": "application/gzip",
            "Content-Disposition": `attachment; filename*=UTF-8''ckpt_01_v2.tar.gz`,
            "X-Checkpoint-Sha256": sha
          }
        });
      }
      if (path.startsWith("/api/admin/checkpoints/ckpt_02/download")) {
        return new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { "Content-Type": "application/gzip" }
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const transport: EvolveAdminTransport = {
      requestJson: async <T>(path: string, init?: RequestInit): Promise<T> => {
        calls.push({
          path,
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined
        });
        if (path.startsWith("/api/admin/checkpoints/ckpt_01/inspection")) {
          return {
            checkpointId: "ckpt_01",
            runtimeKey: "rt-1",
            manifest: { version: 1 },
            evalReport: { gatePassed: false },
            evidenceMarkdown: "# 证据摘要",
            patches: [{ path: "patches/prompt.diff", content: "+line" }],
            surfaceFiles: [{ path: "surface/prompt.md", content: "# 提示词", size: 11 }],
            surfaceDiff: {
              hasParent: true,
              added: ["surface/new.md"],
              removed: [],
              changed: ["surface/prompt.md"],
              unifiedDiff: "--- parent/surface/prompt.md\n+++ current/surface/prompt.md\n@@ -1 +1 @@\n-old\n+new"
            },
            truncated: true,
            truncationReasons: ["max_bytes_exceeded"],
            integritySha256: sha
          } as T;
        }
        if (path.startsWith("/api/admin/checkpoints/ckpt_01/review")) {
          return {
            checkpointId: "ckpt_01",
            status: "approved",
            decision: "approve",
            reviewedByName: "李四",
            archiveSha256: sha
          } as T;
        }
        if (path.startsWith("/api/admin/checkpoints/ckpt_01")) {
          return {
            record: {
              runtimeKey: "rt-1",
              checkpointId: "ckpt_01",
              appVersion: "1.3.0",
              appBaseCommit: "deadbeef",
              contentSha256: sha,
              status: "eval_passed",
              origin: "harness2_evolve"
            },
            archiveAvailable: false,
            archiveSha256: null,
            surfaceFileCount: 1,
            patchCount: 1
          } as T;
        }
        if (path.startsWith("/api/admin/checkpoints")) {
          return [] as T;
        }
        if (path.startsWith("/api/admin/routing")) {
          return {
            runtimeKey: "rt-1",
            activeCheckpointId: "ckpt_01",
            canaryRules: [
              {
                checkpointId: "ckpt_02",
                percentage: 20,
                allowAttributes: { orgTier: ["vip", "beta"], region: ["cn-east"] }
              }
            ]
          } as T;
        }
        if (path.startsWith("/api/admin/evolve/runs/ev_run_1/cancel")) {
          return {
            evolveRunId: "ev_run_1",
            cancelled: true,
            stage: "failed",
            message: "已接收取消请求"
          } as T;
        }
        if (path.startsWith("/api/admin/evolve/runs") && init?.method === "POST") {
          return {
            evolveRunId: "ev_run_1",
            runtimeKey: "rt-1",
            appVersion: "1.3.0",
            triggerSource: "manual_admin",
            stage: "collecting"
          } as T;
        }
        return [] as T;
      },
      requestRaw: mockRaw
    };

    const admin = new CheckpointAdminClient({
      transport,
      endpoints: {
        checkpoints: "/api/admin/checkpoints",
        checkpointDetail: (id) => `/api/admin/checkpoints/${encodeURIComponent(id)}`,
        checkpointInspection: (id) => `/api/admin/checkpoints/${encodeURIComponent(id)}/inspection`,
        checkpointDownload: (id) => `/api/admin/checkpoints/${encodeURIComponent(id)}/download`,
        checkpointReview: (id) => `/api/admin/checkpoints/${encodeURIComponent(id)}/review`,
        routing: "/api/admin/routing",
        evolveRuns: "/api/admin/evolve/runs",
        evolveRunTrigger: "/api/admin/evolve/runs",
        evolveRunCancel: (id) => `/api/admin/evolve/runs/${encodeURIComponent(id)}/cancel`
      }
    });

    // 1. listCheckpoints
    expect(await admin.listCheckpoints({ runtimeKey: "rt-1", status: "approved" })).toEqual([]);
    // 2. getCheckpoint
    const detail01 = await admin.getCheckpoint("ckpt_01", { runtimeKey: "rt-1" });
    expect(detail01.record.checkpointId).toBe("ckpt_01");
    expect(detail01.archiveAvailable).toBe(false);
    expect(detail01.surfaceFileCount).toBe(1);
    expect(detail01.patchCount).toBe(1);
    // 3. getCheckpointInspection
    const inspection = await admin.getCheckpointInspection("ckpt_01", {
      runtimeKey: "rt-1",
      tenantScope: "t-1",
      sections: ["manifest", " patches ", ""],
      maxBytes: 4096
    });
    expect(inspection.truncated).toBe(true);
    expect(inspection.truncationReasons).toEqual(["max_bytes_exceeded"]);
    expect(inspection.patches?.[0]).toEqual({ path: "patches/prompt.diff", content: "+line" });
    expect(inspection.surfaceFiles?.[0]).toEqual({
      path: "surface/prompt.md",
      content: "# 提示词",
      size: 11
    });
    expect(inspection.surfaceDiff?.hasParent).toBe(true);
    expect(inspection.surfaceDiff?.added).toEqual(["surface/new.md"]);
    expect(inspection.surfaceDiff?.changed).toEqual(["surface/prompt.md"]);
    expect(inspection.surfaceDiff?.unifiedDiff).toContain("+++ current/surface/prompt.md");
    expect(inspection.integritySha256).toBe(sha);
    expect(calls.at(-1)?.path).toBe(
      "/api/admin/checkpoints/ckpt_01/inspection?runtimeKey=rt-1&tenantScope=t-1&sections=manifest%2Cpatches&maxBytes=4096"
    );

    // 4. downloadCheckpointArchiveWithMeta（含 filename* 与 SHA256）
    const dlMeta = await admin.downloadCheckpointArchiveWithMeta("ckpt_01", {
      runtimeKey: "rt-1"
    });
    expect(dlMeta.filename).toBe("ckpt_01_v2.tar.gz");
    expect(dlMeta.sha256).toBe(sha);
    expect(dlMeta.blob.size).toBe(3);

    // 5. downloadCheckpointArchive（无头回退 null）
    const dlMetaNoHeaders = await admin.downloadCheckpointArchiveWithMeta("ckpt_02");
    expect(dlMetaNoHeaders.filename).toBeNull();
    expect(dlMetaNoHeaders.sha256).toBeNull();
    const blob = await admin.downloadCheckpointArchive("ckpt_01");
    expect(blob.size).toBe(3);
    await expect(admin.downloadCheckpointArchiveWithMeta("ckpt_dl_err")).rejects.toMatchObject({
      code: "ARCHIVE_MISSING",
      status: 404
    });

    // 6. reviewCheckpoint（reject 无理由预校验 + approve 携带 forceOverride/targetStatus/reviewedByName）
    await expect(
      admin.reviewCheckpoint("ckpt_01", { decision: "reject", reason: "   " })
    ).rejects.toMatchObject({
      code: "REVIEW_REASON_REQUIRED",
      status: 422
    });
    const reviewed = await admin.reviewCheckpoint("ckpt_01", {
      decision: "approve",
      targetStatus: "approved",
      forceOverride: true,
      reason: "人工复核放行",
      reviewedBy: "u-100",
      reviewedByName: "李四"
    });
    expect(reviewed.status).toBe("approved");
    expect(reviewed.reviewedByName).toBe("李四");

    // 7. getRouting & 8. updateRouting（含 allowAttributes）
    const routing = await admin.getRouting({ runtimeKey: "rt-1" });
    expect(routing.canaryRules?.[0]?.allowAttributes).toEqual({
      orgTier: ["vip", "beta"],
      region: ["cn-east"]
    });
    const updatedRouting = await admin.updateRouting({
      runtimeKey: "rt-1",
      activeCheckpointId: "ckpt_01",
      canaryRules: [
        {
          checkpointId: "ckpt_02",
          percentage: 20,
          allowAttributes: { orgTier: ["vip"] }
        }
      ]
    });
    expect(updatedRouting.activeCheckpointId).toBe("ckpt_01");

    // 9. listEvolveRuns
    expect(await admin.listEvolveRuns({ runtimeKey: "rt-1" })).toEqual([]);
    // 10. triggerEvolveRun（透传 reason 与 options）
    const triggered = await admin.triggerEvolveRun({
      runtimeKey: "rt-1",
      baseCheckpointId: "ckpt_01",
      triggerSource: "manual_admin",
      reason: "回放发现工具报错升高",
      options: { dryRun: true, maxProbes: 4 }
    });
    expect(triggered.evolveRunId).toBe("ev_run_1");
    expect(triggered.triggerSource).toBe("manual_admin");
    expect(calls.at(-1)?.body).toMatchObject({
      reason: "回放发现工具报错升高",
      options: { dryRun: true, maxProbes: 4 }
    });
    await expect(
      admin.triggerEvolveRun({ baseCheckpointId: "../bad" })
    ).rejects.toMatchObject({ code: "INVALID_CHECKPOINT_ID" });
    // 11. cancelEvolveRun（含 message 字段）
    const cancelled = await admin.cancelEvolveRun("ev_run_1");
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.message).toBe("已接收取消请求");
    await expect(admin.cancelEvolveRun("../bad")).rejects.toMatchObject({
      code: "INVALID_EVOLVE_RUN_ID"
    });
  });

  it("AgentClient 新增 5 个门面方法完整委托 CheckpointAdminClient", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/inspection")) {
        return Response.json({ checkpointId: "ckpt_a", runtimeKey: "rt-a", truncated: false });
      }
      if (url.includes("/download")) {
        return new Response(new Uint8Array([9, 8]), {
          status: 200,
          headers: {
            "Content-Disposition": 'attachment; filename="ckpt_a.tar.gz"',
            "X-Checkpoint-Sha256": "b".repeat(64)
          }
        });
      }
      if (url.includes("/evolve/runs/ev_9/cancel")) {
        return Response.json({ evolveRunId: "ev_9", cancelled: true, message: null });
      }
      if (url.endsWith("/evolve/runs") && init?.method === "POST") {
        return Response.json({
          evolveRunId: "ev_9",
          runtimeKey: "rt-a",
          appVersion: "1.3.0",
          stage: "collecting"
        });
      }
      if (url.includes("/checkpoints/ckpt_a")) {
        return Response.json({
          record: {
            runtimeKey: "rt-a",
            checkpointId: "ckpt_a",
            appVersion: "1.3.0",
            appBaseCommit: "1234",
            contentSha256: "b".repeat(64),
            status: "approved",
            origin: "manual"
          },
          archiveAvailable: false,
          archiveSha256: null,
          surfaceFileCount: 0,
          patchCount: 0
        });
      }
      return new Response("not found", { status: 404 });
    };

    const client = new AgentClient({ baseUrl: "https://api.example.com", fetchImpl: mockFetch });
    expect((await client.getCheckpoint("ckpt_a")).record.status).toBe("approved");
    expect((await client.getCheckpointInspection("ckpt_a", { sections: "manifest" })).truncated).toBe(
      false
    );
    const dl = await client.downloadCheckpointArchiveWithMeta("ckpt_a");
    expect(dl.filename).toBe("ckpt_a.tar.gz");
    expect(dl.sha256).toBe("b".repeat(64));
    expect((await client.triggerEvolveRun({ runtimeKey: "rt-a" })).evolveRunId).toBe("ev_9");
    expect((await client.cancelEvolveRun("ev_9")).cancelled).toBe(true);
  });
});

describe("RC2 · CheckpointSeriesState tenantScope、triggerSource 与 detectOverfitSuspected", () => {
  it("支持 tenantScope 过滤与 triggerSource（camelCase/snake_case）透传且未评项严格保持 null", () => {
    const series = normalizeCheckpointSeriesState(
      [
        {
          evolve_run_id: "r_t1_1",
          runtime_key: "rt-1",
          tenant_scope: "tenant-alpha",
          app_version: "1.3.0",
          trigger_source: "scheduled_nightly",
          stage: "promoted",
          diag_score: 0.72,
          regression_score: 0.96,
          holdout_score: null,
          started_at: "2026-12-29T01:00:00Z"
        },
        {
          evolveRunId: "r_t1_2",
          runtimeKey: "rt-1",
          tenantScope: "tenant-alpha",
          appVersion: "1.3.0",
          triggerSource: "manual_admin",
          stage: "awaiting_review",
          diagScore: 0.85,
          regressionScore: 0.97,
          holdoutScore: 0.82,
          startedAt: "2026-12-29T02:00:00Z"
        },
        {
          evolveRunId: "r_other_tenant",
          runtimeKey: "rt-1",
          tenantScope: "tenant-beta",
          appVersion: "1.3.0",
          triggerSource: "auto",
          stage: "promoted",
          diagScore: 0.99,
          startedAt: "2026-12-29T03:00:00Z"
        }
      ],
      { runtimeKey: "rt-1", tenantScope: "tenant-alpha" }
    );

    expect(series.tenantScope).toBe("tenant-alpha");
    expect(series.points.map((p) => p.evolveRunId)).toEqual(["r_t1_1", "r_t1_2"]);
    expect(series.points[0]?.triggerSource).toBe("scheduled_nightly");
    expect(series.points[0]?.holdoutScore).toBeNull();
    expect(series.points[1]?.triggerSource).toBe("manual_admin");
    expect(detectOverfitSuspected(series)).toBe(false);
  });

  it("detectOverfitSuspected 准确识别 diag↑/regression↓、holdout 退化与显著差距，且对缺失值不误报", () => {
    // 1. diag 上升且 regression 下降
    const diagUpRegDown = normalizeCheckpointSeriesState([
      { evolveRunId: "r1", diagScore: 0.70, regressionScore: 0.95, startedAt: "2026-12-29T01:00:00Z" },
      { evolveRunId: "r2", diagScore: 0.88, regressionScore: 0.90, startedAt: "2026-12-29T02:00:00Z" }
    ]);
    expect(detectOverfitSuspected(diagUpRegDown)).toBe(true);
    expect(detectOverfitSuspected(diagUpRegDown.points)).toBe(true);

    // 2. holdout 相对基线退化
    const holdoutDrop = normalizeCheckpointSeriesState([
      { evolveRunId: "r1", holdoutScore: 0.82, startedAt: "2026-12-29T01:00:00Z" },
      { evolveRunId: "r2", holdoutScore: 0.75, startedAt: "2026-12-29T02:00:00Z" }
    ]);
    expect(detectOverfitSuspected(holdoutDrop)).toBe(true);

    // 3. 最新双评点 diag 显著高于 holdout
    const gapOverfit = [
      normalizeCheckpointConvergencePoint(
        { evolveRunId: "r1", diagScore: 0.95, holdoutScore: 0.68 },
        0
      )
    ];
    expect(detectOverfitSuspected(gapOverfit)).toBe(true);

    // 4. 正常演进或缺失指标不误报（绝不将 null 视为 0）
    const healthy = normalizeCheckpointSeriesState([
      { evolveRunId: "r1", diagScore: 0.70, regressionScore: 0.95, holdoutScore: 0.68, startedAt: "2026-12-29T01:00:00Z" },
      { evolveRunId: "r2", diagScore: 0.82, regressionScore: 0.96, holdoutScore: 0.78, startedAt: "2026-12-29T02:00:00Z" }
    ]);
    expect(detectOverfitSuspected(healthy)).toBe(false);

    const allNull = normalizeCheckpointSeriesState([
      { evolveRunId: "r1", diagScore: null, regressionScore: null, holdoutScore: null },
      { evolveRunId: "r2", diagScore: null, regressionScore: null, holdoutScore: null }
    ]);
    expect(detectOverfitSuspected(allNull)).toBe(false);
  });
});

describe("V1.3-GA · *Page 分页头方法与 R09 字段透传", () => {
  it("listCheckpointsPage 与 listEvolveRunsPage 支持大小写无关分页头、缺省/非法头、信封解包与 AgentClient 转发", async () => {
    const ckptItem = {
      runtimeKey: "rt-1",
      checkpointId: "ckpt_p1",
      appVersion: "1.3.0",
      appBaseCommit: "abc123",
      contentSha256: "c".repeat(64),
      status: "approved" as const,
      origin: "harness2_evolve" as const
    };
    const runItem: EvolveRunRecord = {
      evolveRunId: "ev_p1",
      runtimeKey: "rt-1",
      appVersion: "1.3.0",
      stage: "awaiting_review",
      overfitSuspected: true,
      evalSummary: {
        diagScore: 0.91,
        regressionScore: 0.95,
        holdoutScore: 0.72,
        gatePassed: false
      }
    };

    let scenario:
      | "normal"
      | "lower_headers"
      | "missing_headers"
      | "invalid_headers"
      | "envelope"
      | "empty_204"
      | "blank_200"
      | "bad_json"
      | "non_array"
      | "http_err" = "normal";

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const isRun = url.includes("/evolve/runs");
      const payload = isRun ? [runItem] : [ckptItem];
      if (scenario === "http_err") {
        return new Response(JSON.stringify({ code: "FORBIDDEN", message: "无权限" }), {
          status: 403
        });
      }
      if (scenario === "empty_204") {
        return new Response(null, {
          status: 204,
          headers: { "X-Total-Count": "0", "X-Has-More": "false" }
        });
      }
      if (scenario === "blank_200") {
        return new Response("   ", {
          status: 200,
          headers: { "X-Total-Count": "0", "X-Has-More": "false" }
        });
      }
      if (scenario === "bad_json") {
        return new Response("{invalid", { status: 200 });
      }
      if (scenario === "non_array") {
        return Response.json({ items: payload }, { status: 200 });
      }
      if (scenario === "envelope") {
        return Response.json(
          { code: 200, message: "ok", data: payload },
          {
            status: 200,
            headers: { "X-TOTAL-COUNT": " 12 ", "X-HAS-MORE": " TRUE " }
          }
        );
      }
      if (scenario === "lower_headers") {
        return Response.json(payload, {
          status: 200,
          headers: { "x-total-count": "0", "x-has-more": " False " }
        });
      }
      if (scenario === "missing_headers") {
        return Response.json(payload, { status: 200 });
      }
      if (scenario === "invalid_headers") {
        return Response.json(payload, {
          status: 200,
          headers: {
            "X-Total-Count": isRun ? "999999999999999999999999" : "-5",
            "X-Has-More": isRun ? "1" : "yes"
          }
        });
      }
      return Response.json(payload, {
        status: 200,
        headers: { "X-Total-Count": "42", "X-Has-More": "true" }
      });
    };

    const admin = new CheckpointAdminClient({
      transport: {
        requestJson: async () => {
          throw new Error("*Page 应走 requestRaw");
        },
        requestRaw: (path, init) => mockFetch(`https://api.example.com${path}`, init)
      }
    });

    // 1. 正常分页头与泛型兼容赋值检查
    const pageCkpts: CheckpointListResult = await admin.listCheckpointsPage({
      runtimeKey: "rt-1",
      limit: 10
    });
    const genericCkpts: CheckpointPageResult<typeof pageCkpts.items[number]> = pageCkpts;
    expect(genericCkpts.items).toHaveLength(1);
    expect(genericCkpts.totalCount).toBe(42);
    expect(genericCkpts.hasMore).toBe(true);

    const pageRuns: EvolveRunListResult = await admin.listEvolveRunsPage({ runtimeKey: "rt-1" });
    expect(pageRuns.items[0]?.overfitSuspected).toBe(true);
    expect(pageRuns.items[0]?.evalSummary?.gatePassed).toBe(false);
    expect(pageRuns.totalCount).toBe(42);
    expect(pageRuns.hasMore).toBe(true);

    // 2. 小写头名、0 与带空白的 false
    scenario = "lower_headers";
    const lowerRes = await admin.listCheckpointsPage();
    expect(lowerRes.totalCount).toBe(0);
    expect(lowerRes.hasMore).toBe(false);

    // 3. 缺省头
    scenario = "missing_headers";
    const missingRes = await admin.listEvolveRunsPage();
    expect(missingRes.totalCount).toBeNull();
    expect(missingRes.hasMore).toBeNull();

    // 4. 非法头（负数、超安全整数、"yes"、"1"）
    scenario = "invalid_headers";
    const invalidCkpt = await admin.listCheckpointsPage();
    expect(invalidCkpt.totalCount).toBeNull();
    expect(invalidCkpt.hasMore).toBeNull();
    const invalidRun = await admin.listEvolveRunsPage();
    expect(invalidRun.totalCount).toBeNull();
    expect(invalidRun.hasMore).toBeNull();

    // 5. 空响应 / 坏 JSON / 非数组 / HTTP 错
    scenario = "empty_204";
    expect(await admin.listCheckpointsPage()).toEqual({ items: [], totalCount: 0, hasMore: false });
    scenario = "blank_200";
    expect(await admin.listEvolveRunsPage()).toEqual({ items: [], totalCount: 0, hasMore: false });
    scenario = "bad_json";
    await expect(admin.listCheckpointsPage()).rejects.toMatchObject({
      code: "INVALID_JSON_RESPONSE"
    });
    scenario = "non_array";
    await expect(admin.listCheckpointsPage()).rejects.toMatchObject({
      code: "INVALID_PAGE_RESPONSE"
    });
    scenario = "http_err";
    await expect(admin.listEvolveRunsPage()).rejects.toMatchObject({
      code: "FORBIDDEN",
      status: 403
    });

    // 6. 独立 CheckpointAdminClient + unwrapResponse 信封解包
    scenario = "envelope";
    const adminUnwrap = vi.fn(unwrapBizEnvelope);
    const adminWithEnv = new CheckpointAdminClient({
      transport: {
        requestJson: async () => {
          throw new Error("*Page 应走 requestRaw");
        },
        requestRaw: (path, init) => mockFetch(`https://api.example.com${path}`, init)
      },
      unwrapResponse: adminUnwrap
    });
    const envCkpts = await adminWithEnv.listCheckpointsPage();
    expect(envCkpts.items).toHaveLength(1);
    expect(envCkpts.totalCount).toBe(12);
    expect(envCkpts.hasMore).toBe(true);
    expect(adminUnwrap).toHaveBeenCalledTimes(1);

    // 7. AgentClient 转发（含 unwrapResponse 单次解包与旧版裸数组方法不变）
    const clientUnwrap = vi.fn(unwrapBizEnvelope);
    const client = new AgentClient({
      baseUrl: "https://api.example.com",
      fetchImpl: mockFetch,
      unwrapResponse: clientUnwrap
    });
    const forwardedCkpts = await client.listCheckpointsPage({ runtimeKey: "rt-1" });
    expect(forwardedCkpts.items[0]?.checkpointId).toBe("ckpt_p1");
    expect(forwardedCkpts.totalCount).toBe(12);
    expect(forwardedCkpts.hasMore).toBe(true);

    const forwardedRuns = await client.listEvolveRunsPage({ runtimeKey: "rt-1" });
    expect(forwardedRuns.items[0]?.evolveRunId).toBe("ev_p1");
    expect(forwardedRuns.items[0]?.overfitSuspected).toBe(true);
    expect(forwardedRuns.totalCount).toBe(12);
    expect(forwardedRuns.hasMore).toBe(true);

    const bareCkpts = await client.listCheckpoints({ runtimeKey: "rt-1" });
    const bareRuns = await client.listEvolveRuns({ runtimeKey: "rt-1" });
    expect(Array.isArray(bareCkpts)).toBe(true);
    expect(Array.isArray(bareRuns)).toBe(true);
    expect(clientUnwrap).toHaveBeenCalledTimes(4);
  });

  it("normalizeCheckpointConvergencePoint 严格透传 overfitSuspected / overfit_suspected", () => {
    // 缺省为 null
    expect(normalizeCheckpointConvergencePoint({ evolveRunId: "r0" }, 0).overfitSuspected).toBeNull();
    // 布尔值原样保留
    expect(
      normalizeCheckpointConvergencePoint({ evolveRunId: "r1", overfitSuspected: true }, 0)
        .overfitSuspected
    ).toBe(true);
    expect(
      normalizeCheckpointConvergencePoint({ evolveRunId: "r2", overfitSuspected: false }, 0)
        .overfitSuspected
    ).toBe(false);
    // acceptSnakeCase 兼容与关闭
    expect(
      normalizeCheckpointConvergencePoint({ evolve_run_id: "r3", overfit_suspected: true }, 0)
        .overfitSuspected
    ).toBe(true);
    expect(
      normalizeCheckpointConvergencePoint(
        { evolve_run_id: "r4", overfit_suspected: true },
        0,
        { acceptSnakeCase: false }
      ).overfitSuspected
    ).toBeNull();
    // camelCase 优先于 snake_case（含显式 false 与 null）
    expect(
      normalizeCheckpointConvergencePoint(
        { evolveRunId: "r5", overfitSuspected: false, overfit_suspected: true },
        0
      ).overfitSuspected
    ).toBe(false);
    expect(
      normalizeCheckpointConvergencePoint(
        { evolveRunId: "r6", overfitSuspected: null, overfit_suspected: true },
        0
      ).overfitSuspected
    ).toBeNull();
    // 非布尔值严格归一化为 null
    for (const bad of ["true", "false", 1, 0, {}, []]) {
      expect(
        normalizeCheckpointConvergencePoint({ evolveRunId: "r7", overfitSuspected: bad }, 0)
          .overfitSuspected
      ).toBeNull();
    }
  });
});
