import {
  buildSseFrame,
  type CanonicalMessage,
  type SseEventFrame,
  type TurnSnapshot
} from "@tidaltolabs/agent-protocol";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  AgentClient,
  AgentClientError,
  SessionStorageSeqStore,
  readSseStream,
  type StorageLike
} from "@tidaltolabs/agent-client";
import {
  ConversationSessionController,
  cloneMutable,
  createInitialTurnState,
  hydratePersistedTurn,
  hydrateTurnState,
  normalizeChartArtifactView,
  normalizeConversationTurns,
  normalizeEvidenceTableView,
  normalizePersistedTurnSnapshot,
  reduceTurnFrame,
  toMutableChartOption,
  toMutableEvidenceTable,
  type ChartArtifactView,
  type DeepMutable,
  type EvidenceTableView
} from "@tidaltolabs/agent-state";
import { resolveHitlFallbackMessage } from "../packages/agent-state/src/conversation-hydrate.js";

function createCountingStorage(): {
  storage: StorageLike;
  getCount: () => number;
  resetCount: () => void;
} {
  const map = new Map<string, string>();
  let gets = 0;
  return {
    storage: {
      getItem: (key) => {
        gets += 1;
        return map.get(key) ?? null;
      },
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: (key) => {
        map.delete(key);
      }
    },
    getCount: () => gets,
    resetCount: () => {
      gets = 0;
    }
  };
}

function makeSseResponse(blocks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const blk of blocks) {
        controller.enqueue(encoder.encode(blk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" }
  });
}

function sseBlock(frame: SseEventFrame): string {
  return `id:${frame.seq}\nevent:${frame.event}\ndata:${JSON.stringify(frame.payload)}\n\n`;
}

describe("M40b v1.2.0-rc.1 历史 Hydrator、DeepMutable 与 R05 修复", () => {
  describe("1. persisted-hydrate 统一历史归一化与双轨深度相等", () => {
    it("历史 snake_case + 旧顶层 export_ticket/space_code 与流式 SSE 产出 TurnViewState 深度相等", () => {
      const frames: SseEventFrame[] = [
        buildSseFrame(1, "run_started", {
          runId: "r_dual",
          conversationUid: "c_dual",
          mode: "analytics"
        }),
        buildSseFrame(2, "phase_changed", {
          fromPhase: "ingress",
          toPhase: "finalize",
          step: 1,
          reason: "进入收尾",
          timestampMs: 1001
        }),
        buildSseFrame(3, "thinking_delta", {
          delta: "先查询财务指标",
          elapsedMs: 120,
          done: true
        }),
        buildSseFrame(4, "step_start", {
          stepId: "s_sql",
          toolName: "query_sql",
          title: "执行查询",
          toolCallId: "tc_1",
          parentStepId: null,
          subagentId: null,
          subagentTitle: null,
          stage: "act",
          stepIndex: 1,
          phase: "call_llm",
          category: "data",
          argsSummary: { limit: 10 },
          hidden: false,
          isMeta: false
        }),
        buildSseFrame(5, "step_retry", {
          stepId: "s_sql",
          attempt: 1,
          maxAttempts: 3,
          reasonCode: "TIMEOUT",
          reasonText: "短暂超时",
          fixHint: "缩小时间范围"
        }),
        buildSseFrame(6, "subagent_step", {
          parentStepId: "s_sql",
          subagentId: "sub_1",
          subagentTitle: "数据校验子代理",
          stepId: "ss_1",
          status: "ok",
          title: "检查空值",
          stepIndex: 1,
          phase: "act_tools",
          category: "check",
          summary: "无空值",
          toolName: "check_null",
          latencyMs: 15,
          ok: true,
          errorCode: null,
          argsSummary: { col: "rev" },
          resultSummary: { nulls: 0 }
        }),
        buildSseFrame(7, "step_end", {
          stepId: "s_sql",
          status: "ok",
          latencyMs: 85,
          ok: true,
          summary: "返回 2 行",
          resultSummary: { rows: 2 },
          masked: true
        }),
        buildSseFrame(8, "context_compacted", {
          beforeTokens: 9000,
          afterTokens: 3200,
          keptMessages: 8
        }),
        buildSseFrame(9, "chart", {
          chartId: "ch_1",
          chartType: "bar",
          title: "季度营收",
          option: { xAxis: { data: ["Q1", "Q2"] }, series: [{ type: "bar", data: [10, 20] }] },
          diagramCode: null,
          caption: "单位：万元",
          theme: "light",
          echartsTheme: "walden",
          height: "360px",
          aspectRatio: 1.6,
          yamlFence: "type: bar"
        }),
        buildSseFrame(10, "custom_artifact", {
          artifactId: "art_1",
          artifactType: "brief",
          title: "摘要卡片",
          mode: "replace",
          data: { headline: "同比增长 100%" },
          schemaVersion: "1.0",
          metadata: { source: "bi" }
        }),
        buildSseFrame(11, "evidence_table", {
          tableId: "tbl_1",
          title: "营收明细",
          columns: ["dept", "amount"],
          rows: [{ dept: "R&D", amount: 100 }],
          totalRows: 1,
          truncated: false,
          maskedColumns: ["phone"],
          metadata: {
            existing: "keep",
            export_ticket: "tk_legacy_9",
            space_code: "sp_fin",
            sql: "SELECT dept, amount FROM rev"
          }
        }),
        buildSseFrame(12, "evidence_meta", {
          citations: [{ id: "cit_1", title: "年报" }],
          metadata: { confidence: 0.95 }
        }),
        buildSseFrame(13, "async_task_created", {
          taskUid: "task_1",
          taskType: "export",
          title: "导出报表",
          status: "queued",
          summaryPayload: { fmt: "xlsx" }
        }),
        buildSseFrame(14, "content_delta", {
          delta: "汇总如下：[[chart:ch_1]]"
        }),
        buildSseFrame(15, "done", {
          finishReason: "stop",
          reasonDetail: "正常完成",
          usage: {
            promptTokens: 100,
            completionTokens: 50,
            totalTokens: 150,
            cachedTokens: 20,
            reasoningTokens: 10,
            cacheHitPct: 20
          },
          telemetry: { guardLatencyMs: 5 },
          totalMs: 420,
          totalSteps: 1
        })
      ];

      let streamed = createInitialTurnState();
      for (const f of frames) {
        streamed = reduceTurnFrame(streamed, f);
      }

      const legacyPersistedSnake: Record<string, unknown> = {
        run_id: "r_dual",
        conversation_uid: "c_dual",
        mode: "analytics",
        status: "completed",
        phase: "done",
        transitions: [
          {
            from_phase: "ingress",
            to_phase: "finalize",
            step: 1,
            reason: "进入收尾",
            timestamp_ms: 1001
          }
        ],
        finish_reason: "stop",
        reason_detail: "正常完成",
        thinking_text: "先查询财务指标",
        thinking_elapsed_ms: 120,
        content: "汇总如下：[[chart:ch_1]]",
        clean_content: "汇总如下：[[chart:ch_1]]",
        steps: [
          {
            step_id: "s_sql",
            tool_name: "query_sql",
            title: "执行查询",
            tool_call_id: "tc_1",
            parent_step_id: null,
            subagent_id: null,
            subagent_title: null,
            stage: "act",
            step_index: 1,
            phase: "call_llm",
            category: "data",
            args_summary: { limit: 10 },
            result_summary: { rows: 2 },
            masked: true,
            hidden: false,
            is_meta: false,
            ok: true,
            status: "ok",
            latency_ms: 85,
            summary: "返回 2 行",
            error_code: null,
            retries: [
              {
                attempt: 1,
                max_attempts: 3,
                reason_code: "TIMEOUT",
                reason_text: "短暂超时",
                fix_hint: "缩小时间范围"
              }
            ],
            subagent_steps: [
              {
                step_id: "ss_1",
                subagent_id: "sub_1",
                subagent_title: "数据校验子代理",
                title: "检查空值",
                status: "ok",
                step_index: 1,
                phase: "act_tools",
                category: "check",
                summary: "无空值",
                tool_name: "check_null",
                latency_ms: 15,
                ok: true,
                error_code: null,
                args_summary: { col: "rev" },
                result_summary: { nulls: 0 }
              }
            ]
          }
        ],
        charts: [
          {
            chart_id: "ch_1",
            chart_type: "bar",
            title: "季度营收",
            option: { xAxis: { data: ["Q1", "Q2"] }, series: [{ type: "bar", data: [10, 20] }] },
            diagram_code: null,
            caption: "单位：万元",
            theme: "light",
            echarts_theme: "walden",
            height: "360px",
            aspect_ratio: 1.6,
            yaml_fence: "type: bar"
          }
        ],
        custom_artifacts: [
          {
            artifact_id: "art_1",
            artifact_type: "brief",
            title: "摘要卡片",
            data: { headline: "同比增长 100%" },
            schema_version: "1.0",
            metadata: { source: "bi" }
          }
        ],
        evidence_tables: [
          {
            table_id: "tbl_1",
            title: "营收明细",
            columns: ["dept", "amount"],
            rows: [{ dept: "R&D", amount: 100 }],
            total_rows: 1,
            truncated: false,
            masked_columns: ["phone"],
            metadata: { existing: "keep", export_ticket: "tk_legacy_9" },
            // 已有同名 metadata.export_ticket 不得被顶层旧字段覆盖
            export_ticket: "tk_should_not_override",
            space_code: "sp_fin",
            sql: "SELECT dept, amount FROM rev"
          }
        ],
        citations: [{ id: "cit_1", title: "年报" }],
        evidence_meta: { confidence: 0.95 },
        context_compacted: {
          before_tokens: 9000,
          after_tokens: 3200,
          kept_messages: 8
        },
        pending_hitl: null,
        tasks: [
          {
            task_uid: "task_1",
            task_type: "export",
            title: "导出报表",
            status: "queued",
            progress_pct: 0,
            conversation_uid: "c_dual",
            summary_payload: { fmt: "xlsx" }
          }
        ],
        total_ms: 420,
        total_steps: 1,
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          cached_tokens: 20,
          reasoning_tokens: 10,
          cache_hit_pct: 20
        },
        telemetry: { guardLatencyMs: 5 },
        error: null,
        last_seq: 15
      };

      const hydrated = hydratePersistedTurn(legacyPersistedSnake);
      expect(hydrated).toEqual(streamed);
      expect(hydrated.evidenceTables[0]?.metadata).toEqual({
        existing: "keep",
        export_ticket: "tk_legacy_9",
        space_code: "sp_fin",
        sql: "SELECT dept, amount FROM rev"
      });
    });

    it("camelCase 始终优先于 snake_case；legacyMetadataFields 支持白名单与关闭", () => {
      const tableCamelWins = normalizeEvidenceTableView(
        {
          tableId: "tbl_camel",
          table_id: "tbl_snake",
          totalRows: 0,
          total_rows: 99,
          maskedColumns: [],
          masked_columns: ["secret"],
          title: "优先测试",
          columns: ["a"],
          rows: [],
          seq: 1,
          export_ticket: "tk_1",
          space_code: "sp_1",
          ignored_extra: "x"
        },
        { acceptSnakeCase: true, legacyMetadataFields: ["export_ticket", "space_code"] }
      );
      expect(tableCamelWins.tableId).toBe("tbl_camel");
      expect(tableCamelWins.totalRows).toBe(0);
      expect(tableCamelWins.maskedColumns).toEqual([]);
      expect(tableCamelWins.metadata).toEqual({ export_ticket: "tk_1", space_code: "sp_1" });

      // 无 options 时 100% 保持 v1.1 行为（不识别 snake_case、不归并顶层字段）
      const v11Table = normalizeEvidenceTableView({
        table_id: "tbl_snake",
        title: "v1.1",
        columns: ["a"],
        rows: [],
        total_rows: 10,
        export_ticket: "tk_1"
      });
      expect(v11Table.tableId).toBe("");
      expect(v11Table.totalRows).toBe(0);
      expect("metadata" in v11Table).toBe(false);

      // legacyMetadataFields: false 关闭归并
      const chartNoLegacy = normalizeChartArtifactView(
        {
          chart_id: "ch_s",
          chart_type: "line",
          title: "折线图",
          option: { a: 1 },
          echarts_theme: "dark",
          aspect_ratio: "16:9",
          yaml_fence: "k: v",
          legacy_tag: "should_skip"
        },
        { legacyMetadataFields: false }
      );
      expect(chartNoLegacy.chartId).toBe("ch_s");
      expect(chartNoLegacy.echartsTheme).toBe("dark");
      expect(chartNoLegacy.aspectRatio).toBe("16:9");
      expect(chartNoLegacy.yamlFence).toBe("k: v");
      expect("metadata" in chartNoLegacy).toBe(false);

      // acceptSnakeCase: false 忽略 snake_case 字段
      const strictSnap = normalizePersistedTurnSnapshot(
        {
          run_id: "r_snake",
          conversation_uid: "c_snake",
          thinking_text: "不应该读到"
        },
        { acceptSnakeCase: false, legacyMetadataFields: false }
      );
      expect(strictSnap.runId).toBe("");
      expect(strictSnap.conversationUid).toBe("");
      expect(strictSnap.thinkingText).toBe("");
    });

    it("hydrateTurnState 在 status 缺失时按 phase/error/pendingHitl 推导并支持 fallbackStatus", () => {
      const base = {
        runId: "r_st",
        conversationUid: "c_st",
        mode: "default",
        thinkingText: "",
        thinkingElapsedMs: 0,
        content: "",
        cleanContent: "",
        steps: [],
        charts: [],
        customArtifacts: [],
        evidenceTables: [],
        citations: [],
        evidenceMeta: {},
        tasks: [],
        usage: {}
      } as unknown as TurnSnapshot;

      expect(hydrateTurnState({ ...base, phase: "failed" }).status).toBe("error");
      expect(hydrateTurnState({ ...base, phase: "cancelled" }).status).toBe("cancelled");
      expect(hydrateTurnState({ ...base, phase: "parked_hitl" }).status).toBe("awaiting_hitl");
      expect(hydrateTurnState({ ...base, phase: "done", finishReason: "refused" }).status).toBe(
        "refused"
      );
      expect(hydrateTurnState({ ...base, phase: "call_llm" }).status).toBe("streaming");
      expect(
        hydrateTurnState({
          ...base,
          pendingHitl: {
            requestId: "req_1",
            kind: "clarification",
            prompt: "请选择",
            options: []
          }
        }).status
      ).toBe("awaiting_hitl");
      expect(
        hydrateTurnState({
          ...base,
          error: { errorCode: "E", message: "boom", retryable: false }
        }).status
      ).toBe("error");
      expect(hydrateTurnState(base).status).toBe("completed");
      expect(hydrateTurnState(base, { fallbackStatus: "cancelled" }).status).toBe("cancelled");
    });

    it("normalizeConversationTurns 同时识别 turnSnapshot 与 turn_snapshot（camelCase 优先）", () => {
      const msgs: CanonicalMessage[] = [
        {
          id: "m_snake",
          role: "assistant",
          blocks: [{ type: "text", text: "兜底文本" }],
          metadata: {
            turn_snapshot: {
              run_id: "r_hist_1",
              conversation_uid: "c_hist",
              mode: "default",
              clean_content: "历史恢复正文",
              evidence_tables: [
                {
                  table_id: "t_hist",
                  title: "历史表",
                  columns: ["id"],
                  rows: [[1]],
                  total_rows: 1,
                  export_ticket: "tk_hist"
                }
              ]
            }
          }
        },
        {
          id: "m_both",
          role: "assistant",
          blocks: [],
          metadata: {
            turnSnapshot: {
              runId: "r_camel",
              conversationUid: "c_hist",
              mode: "default",
              status: "completed",
              content: "camel 优先",
              cleanContent: "camel 优先"
            },
            turn_snapshot: {
              run_id: "r_snake_ignored",
              content: "snake 被覆盖"
            }
          }
        }
      ];

      const turns = normalizeConversationTurns(msgs);
      expect(turns).toHaveLength(2);
      expect(turns[0]?.view.runId).toBe("r_hist_1");
      expect(turns[0]?.view.evidenceTables[0]?.metadata).toEqual({ export_ticket: "tk_hist" });
      expect(turns[1]?.view.runId).toBe("r_camel");
      expect(turns[1]?.view.content).toBe("camel 优先");
    });

    it("normalizePersistedTurnSnapshot 兼容 snake_case pending_hitl 与 tasks.artifact 与 telemetry.last_seq", () => {
      const snap = normalizePersistedTurnSnapshot({
        run_id: "r_hitl",
        conversation_uid: "c_hitl",
        pending_hitl: {
          request_id: "req_1",
          kind: "form",
          prompt: "填写参数",
          entity_type: "order",
          multi_select: true,
          submit_label: "保存",
          allow_custom_input: false,
          custom_input_label: "补充",
          custom_input_placeholder: "请输入",
          initial_values: { city: "sh" },
          fields: [
            {
              name: "city",
              label: "城市",
              field_type: "text",
              required: true,
              default_value: "bj",
              allow_custom: true
            }
          ],
          options: [{ id: "o1", label: "选项1", description: "desc" }]
        },
        tasks: [
          {
            task_uid: "tk_1",
            task_type: "pdf",
            title: "生成 PDF",
            status: "SUCCEEDED",
            progress_pct: 100,
            owner_id: "u1",
            worker_id: "w1",
            error_message: null,
            created_at: "2026-12-20T00:00:00Z",
            updated_at: "2026-12-20T00:01:00Z",
            artifact: {
              artifact_uid: "a1",
              filename: "out.pdf",
              mime_type: "application/pdf",
              size_bytes: 123,
              storage_key: "k1",
              expires_at: null,
              download_url: "/dl/a1"
            }
          }
        ],
        telemetry: { last_seq: 42 }
      });

      expect(snap.status).toBe("awaiting_hitl");
      expect(snap.pendingHitl?.requestId).toBe("req_1");
      expect(snap.pendingHitl?.fields?.[0]?.defaultValue).toBe("bj");
      expect(snap.tasks[0]?.status).toBe("succeeded");
      expect(snap.tasks[0]?.artifact?.artifactUid).toBe("a1");
      expect(snap.telemetry).toEqual({ lastSeq: 42 });
      expect("last_seq" in (snap.telemetry ?? {})).toBe(false);
      expect(hydrateTurnState(snap).lastSeq).toBe(42);

      // 防御非普通对象入参及 telemetry.lastSeq === undefined 回退 + 清除残留 last_seq
      expect(normalizePersistedTurnSnapshot(null as unknown as TurnSnapshot).status).toBe(
        "completed"
      );
      const undefSeqSnap = normalizePersistedTurnSnapshot({
        telemetry: { lastSeq: undefined, last_seq: 99 }
      });
      expect(undefSeqSnap.telemetry).toEqual({ lastSeq: 99 });
      expect("last_seq" in (undefSeqSnap.telemetry ?? {})).toBe(false);

      // error 优先于 pendingHitl；finishReason stop/max_steps 归并为 completed
      expect(
        normalizePersistedTurnSnapshot({
          phase: "call_llm",
          error: { error_code: "E1", message: "fail", retryable: false },
          pending_hitl: { request_id: "r1", kind: "clarification", prompt: "p", options: [] }
        }).status
      ).toBe("error");
      expect(normalizePersistedTurnSnapshot({ finish_reason: "stop" }).status).toBe("completed");
      expect(normalizePersistedTurnSnapshot({ finish_reason: "max_steps" }).status).toBe(
        "completed"
      );
    });
  });

  describe("2. DeepMutable / cloneMutable / toMutableChartOption / toMutableEvidenceTable", () => {
    it("类型穿透 ReadonlyArray/ReadonlyMap/ReadonlySet/object 且保护函数类型", () => {
      interface Frozen {
        readonly list: readonly string[];
        readonly tuple: readonly [string, number];
        readonly map: ReadonlyMap<string, readonly number[]>;
        readonly set: ReadonlySet<string>;
        readonly cb: (x: number) => string;
      }
      expectTypeOf<DeepMutable<Frozen>>().toEqualTypeOf<{
        list: string[];
        tuple: [string, number];
        map: Map<string, number[]>;
        set: Set<string>;
        cb: (x: number) => string;
      }>();

      const fn = (x: number) => String(x);
      const src: Frozen = {
        list: ["a"],
        tuple: ["k", 1],
        map: new Map([["m", [1, 2]]]),
        set: new Set(["s"]),
        cb: fn
      };
      const mutable = cloneMutable(src);
      mutable.list.push("b");
      mutable.tuple[1] = 2;
      mutable.map.get("m")?.push(3);
      mutable.set.add("s2");
      expect(mutable.cb).toBe(fn);
      expect(src.list).toEqual(["a"]);
      expect(src.map.get("m")).toEqual([1, 2]);
      expect(src.set.has("s2")).toBe(false);
    });

    it("防原型污染且隔离 toMutableChartOption / toMutableEvidenceTable", () => {
      const poisoned = JSON.parse('{"__proto__":{"pollutedMut":true},"series":[{"data":[1,2]}]}');
      const cloned = cloneMutable(poisoned);
      expect(({} as Record<string, unknown>).pollutedMut).toBeUndefined();
      expect(Object.hasOwn(cloned, "__proto__")).toBe(false);

      const chart: ChartArtifactView = {
        chartId: "c1",
        chartType: "bar",
        title: "图",
        option: { series: [{ data: [1, 2, 3] }] }
      };
      const opt = toMutableChartOption(chart);
      (opt.series as Array<{ data: number[] }>)[0]!.data.push(4);
      expect(((chart.option.series as Array<{ data: number[] }>)[0])?.data).toEqual([1, 2, 3]);
      expect(
        toMutableChartOption({ ...chart, option: [] as unknown as Record<string, unknown> })
      ).toEqual({});

      type Meta = { scopeCode: string };
      const tbl: EvidenceTableView<Meta> = {
        tableId: "t1",
        title: "表",
        columns: ["a"],
        rows: [{ a: 1 }],
        totalRows: 1,
        truncated: false,
        metadata: { scopeCode: "org_a" }
      };
      const mutTbl = toMutableEvidenceTable(tbl);
      expectTypeOf(mutTbl.metadata).toEqualTypeOf<Meta | undefined>();
      mutTbl.columns.push("b");
      mutTbl.metadata!.scopeCode = "org_b";
      expect(tbl.columns).toEqual(["a"]);
      expect(tbl.metadata?.scopeCode).toBe("org_a");
    });

    it("deepClone / cloneMutable 准确克隆内置对象、RegExp.lastIndex 与空原型对象并透传不可克隆对象", () => {
      const rx = /abc/g;
      rx.lastIndex = 2;
      const err = new Error("boom");
      err.name = "CustomError";
      (err as unknown as { cause: Error; extraCode: number }).cause = new Error("root");
      (err as unknown as { extraCode: number }).extraCode = 500;
      const ab = new Uint8Array([10, 20, 30, 40]).buffer;
      const subView = new Uint8Array(ab, 1, 2);
      const dv = new DataView(ab, 1, 2);
      const url = new URL("https://example.com/a?x=1");
      const params = new URLSearchParams("k=v");
      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.safe = "yes";
      const weakMap = new WeakMap<object, string>();
      const promise = Promise.resolve(1);
      const blob = new Blob(["hi"], { type: "text/plain" });

      const sample = {
        rx,
        err,
        ab,
        subView,
        dv,
        url,
        params,
        nullProto,
        weakMap,
        promise,
        blob
      };
      const cloned = cloneMutable(sample);

      expect(cloned.rx).not.toBe(rx);
      expect(cloned.rx.lastIndex).toBe(2);

      expect(cloned.err).not.toBe(err);
      expect(cloned.err.name).toBe("CustomError");
      expect(cloned.err.message).toBe("boom");
      expect(cloned.err.stack).toBe(err.stack);
      expect((cloned.err as unknown as { cause: Error }).cause.message).toBe("root");
      expect((cloned.err as unknown as { extraCode: number }).extraCode).toBe(500);

      cloned.subView[0] = 99;
      expect(subView[0]).toBe(20);
      expect(cloned.subView).toBeInstanceOf(Uint8Array);
      expect(Array.from(cloned.subView)).toEqual([99, 30]);

      cloned.dv.setUint8(0, 77);
      expect(dv.getUint8(0)).toBe(20);

      new Uint8Array(cloned.ab)[0] = 11;
      expect(new Uint8Array(ab)[0]).toBe(10);

      expect(cloned.url).not.toBe(url);
      expect(cloned.url.href).toBe(url.href);
      expect(cloned.params).not.toBe(params);
      expect(cloned.params.get("k")).toBe("v");

      expect(Object.getPrototypeOf(cloned.nullProto)).toBeNull();
      expect(cloned.nullProto.safe).toBe("yes");

      expect(cloned.weakMap).toBe(weakMap);
      expect(cloned.promise).toBe(promise);
      expect(cloned.blob).toBe(blob);

      // 循环 cause 防爆栈
      const cyclicErr = new Error("self");
      Object.defineProperty(cyclicErr, "cause", { value: cyclicErr });
      const cyclicClone = cloneMutable(cyclicErr);
      expect((cyclicClone as unknown as { cause: Error }).cause).toBe(cyclicClone);
    });
  });

  describe("3. R05 P1-2: 无表模式多轮对话不丢助手回答且零 GET /conversations/ 请求", () => {
    it("conversationsEnabled: false 多轮对话保留每轮助手回答，selectConversation/resumeIfActive 零详情请求", async () => {
      const detailCalls: string[] = [];
      let turnNo = 0;
      const client = new AgentClient({
        fetchImpl: vi.fn(async (input) => {
          const url = String(input);
          if (url.includes("/conversations/")) {
            detailCalls.push(url);
            return new Response("not found", { status: 404 });
          }
          if (url.endsWith("/runs")) {
            turnNo += 1;
            return new Response(
              JSON.stringify({ conversationUid: "c_nodb", runId: `r_${turnNo}` }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          if (url.includes("/stream")) {
            const rid = `r_${turnNo}`;
            return makeSseResponse([
              sseBlock(
                buildSseFrame(1, "run_started", {
                  runId: rid,
                  conversationUid: "c_nodb",
                  mode: "default"
                })
              ),
              sseBlock(buildSseFrame(2, "content_delta", { delta: `助手回答-${turnNo}` })),
              sseBlock(buildSseFrame(3, "done", { finishReason: "stop", usage: {} }))
            ]);
          }
          return new Response("unexpected", { status: 500 });
        })
      });

      const session = new ConversationSessionController({
        client,
        conversationsEnabled: false
      });

      await session.sendMessage("第一问");
      await session.sendMessage("第二问");

      expect(session.getState().turns.map((t) => `${t.role}:${t.text}`)).toEqual([
        "user:第一问",
        "assistant:助手回答-1",
        "user:第二问",
        "assistant:助手回答-2"
      ]);

      await session.selectConversation("c_nodb");
      await session.resumeIfActive("c_nodb");
      expect(detailCalls).toHaveLength(0);
      session.dispose();
    });

    it("getConversationDetail 404 时同样将已完成助手轮次保留到 turns，且 resumeIfActive 遇 404 优雅降级", async () => {
      const client = {
        startTurn: vi.fn(async () => ({ conversationUid: "c_404", runId: "r_404_1" })),
        streamRun: vi.fn(async (_rid: string, opts: { onFrame?: (f: SseEventFrame) => void }) => {
          opts.onFrame?.(
            buildSseFrame(1, "run_started", {
              runId: "r_404_1",
              conversationUid: "c_404",
              mode: "default"
            })
          );
          opts.onFrame?.(buildSseFrame(2, "content_delta", { delta: "404 保留回答" }));
          opts.onFrame?.(buildSseFrame(3, "done", { finishReason: "stop", usage: {} }));
          return 3;
        }),
        getActiveRun: vi.fn(async () => ({ activeRunId: "r_404_1" })),
        getConversationDetail: vi.fn(async () => {
          throw new AgentClientError("HTTP_404", "Not Found", { status: 404 });
        }),
        seqStore: { getConversationRun: () => null, clearConversationRun: () => undefined }
      } as unknown as AgentClient;

      const session = new ConversationSessionController({ client });
      await session.sendMessage("你好");
      expect(session.getState().turns.map((t) => `${t.role}:${t.text}`)).toEqual([
        "user:你好",
        "assistant:404 保留回答"
      ]);

      const resumed = await session.resumeIfActive("c_404");
      expect(resumed).toBe("r_404_1");
      expect(session.getState().error).toBeNull();
      // 同一 runId 不应重复追加
      expect(session.getState().turns.filter((t) => t.role === "assistant")).toHaveLength(1);
      session.dispose();
    });

    it("selectConversation 流结束后若 getConversationDetail 返回 404 同样优雅保留流式回答", async () => {
      let detailCount = 0;
      const client = {
        getConversationDetail: vi.fn(async () => {
          detailCount += 1;
          if (detailCount === 1) {
            return {
              conversation: {
                conversationUid: "c_sel_404",
                userId: "u1",
                mode: "default",
                title: "t",
                messageCount: 0
              },
              messages: [],
              activeRunId: "r_sel_404"
            };
          }
          throw new AgentClientError("HTTP_404", "Not Found", { status: 404 });
        }),
        streamRun: vi.fn(async (_rid: string, opts: { onFrame?: (f: SseEventFrame) => void }) => {
          opts.onFrame?.(
            buildSseFrame(1, "run_started", {
              runId: "r_sel_404",
              conversationUid: "c_sel_404",
              mode: "default"
            })
          );
          opts.onFrame?.(buildSseFrame(2, "content_delta", { delta: "select 404 保留" }));
          opts.onFrame?.(buildSseFrame(3, "done", { finishReason: "stop", usage: {} }));
          return 3;
        }),
        seqStore: { getConversationRun: () => null, clearConversationRun: () => undefined }
      } as unknown as AgentClient;

      const session = new ConversationSessionController({ client });
      await session.selectConversation("c_sel_404");
      expect(session.getState().error).toBeNull();
      expect(session.getState().streaming).toBe(false);
      expect(session.getState().activeTurn.content).toBe("select 404 保留");
      expect(session.getState().turns.map((t) => `${t.role}:${t.text}`)).toEqual([
        "assistant:select 404 保留"
      ]);
      session.dispose();
    });
  });

  describe("4. R05 P1-4: seq-store 节流期消除高频同步 getItem/JSON.parse", () => {
    it("节流窗内连续 50 帧仅在 leading 写入时调用 1 次 getItem（flush 后共 2 次）", () => {
      let nowMs = 10_000;
      const mock = createCountingStorage();
      const store = new SessionStorageSeqStore("perf:", mock.storage, {
        writeThrottleMs: 250,
        now: () => nowMs
      });

      mock.resetCount();
      for (let seq = 1; seq <= 50; seq += 1) {
        store.saveRunCheckpoint({
          conversationUid: "c_perf",
          runId: "r_perf",
          lastSeq: seq,
          updatedAt: nowMs
        });
        nowMs += 2;
      }
      // 仅第 1 帧 leading commit 读取 1 次，其余 49 帧 pending 零 getItem
      expect(mock.getCount()).toBe(1);

      store.flush();
      expect(mock.getCount()).toBe(2);
      expect(store.getRunCheckpoint("r_perf")?.lastSeq).toBe(50);
      store.dispose();
    });

    it("高频节流多帧后他端同毫秒删除，仍准确拦截绝不复活", () => {
      const nowMs = 50_000;
      const shared = createCountingStorage().storage;
      const tabA = new SessionStorageSeqStore("sync:", shared, {
        writeThrottleMs: 250,
        now: () => nowMs
      });
      const tabB = new SessionStorageSeqStore("sync:", shared, {
        writeThrottleMs: 250,
        now: () => nowMs
      });

      tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 1, updatedAt: nowMs });
      for (let seq = 2; seq <= 50; seq += 1) {
        tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: seq, updatedAt: nowMs });
      }
      tabB.clearRunCheckpoint("r1");
      expect(tabA.getRunCheckpoint("r1")).toBeNull();
      tabA.flush();
      expect(tabB.getRunCheckpoint("r1")).toBeNull();
      tabA.dispose();
      tabB.dispose();
    });

    it("跨毫秒 pending（t=1002 入缓冲，t=1003 他端删除，t=1004 新帧）保留首次 savedAt 且 flush 不复活", () => {
      let nowMs = 1000;
      const shared = createCountingStorage().storage;
      const tabA = new SessionStorageSeqStore("xm:", shared, {
        writeThrottleMs: 250,
        now: () => nowMs
      });
      const tabB = new SessionStorageSeqStore("xm:", shared, {
        writeThrottleMs: 250,
        now: () => nowMs
      });

      tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 1, updatedAt: nowMs });
      nowMs = 1002;
      tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 2, updatedAt: nowMs });
      nowMs = 1003;
      tabB.clearRunCheckpoint("r1");
      nowMs = 1004;
      tabA.saveRunCheckpoint({ conversationUid: "c1", runId: "r1", lastSeq: 3, updatedAt: nowMs });
      nowMs = 1005;
      tabA.flush();

      expect(tabB.getRunCheckpoint("r1")).toBeNull();
      expect(tabA.getRunCheckpoint("r1")).toBeNull();
      tabA.dispose();
      tabB.dispose();
    });
  });

  describe("5. R05 P2-1: maxBufferBytes 与 maxTotalReconnects 触发边界", () => {
    it("readSseStream 未闭合缓冲区超过 maxBufferBytes 时抛出 SSE_BUFFER_OVERFLOW", async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data:" + "A".repeat(120)));
          controller.close();
        }
      });

      await expect(async () => {
        for await (const _frame of readSseStream(body, undefined, { maxBufferBytes: 64 })) {
          // 不会收到完整帧
        }
      }).rejects.toMatchObject({ code: "SSE_BUFFER_OVERFLOW", retryable: false });
    });

    it("readSseStream 累计超 maxBufferBytes 的纯心跳注释帧不误抛 SSE_BUFFER_OVERFLOW", async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 12; i += 1) {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          }
          controller.enqueue(
            encoder.encode(sseBlock(buildSseFrame(1, "content_delta", { delta: "ok" })))
          );
          controller.close();
        }
      });

      const received: SseEventFrame[] = [];
      for await (const frame of readSseStream(body, undefined, { maxBufferBytes: 64 })) {
        received.push(frame);
      }
      expect(received).toHaveLength(1);
      expect(received[0]?.event).toBe("content_delta");
    });

    it("每吐 1 帧就断流的故障代理触发 maxTotalReconnects 全局上限而不死循环", async () => {
      let seq = 0;
      let calls = 0;
      const reconnects: number[] = [];
      const client = new AgentClient({
        maxRetries: 2,
        maxTotalReconnects: 3,
        initialBackoffMs: 0,
        fetchImpl: vi.fn(async () => {
          calls += 1;
          seq += 1;
          return makeSseResponse([sseBlock(buildSseFrame(seq, "content_delta", { delta: "x" }))]);
        })
      });

      await expect(
        client.streamRun("r_flap", {
          onReconnect: (info) => reconnects.push(info.attempt)
        })
      ).rejects.toMatchObject({ code: "STREAM_RECONNECT_EXHAUSTED", retryable: false });

      // 首次请求 + 3 次重连 = 4 次请求；每次均有进展故 attempt 始终为 1，但全局预算熔断
      expect(calls).toBe(4);
      expect(reconnects).toEqual([1, 1, 1]);
    });
  });

  describe("6. R05 P2-2 & P2-5: async_task_created conversationUid 与多语言文案覆盖", () => {
    it("applyAsyncTaskCreated 优先采用载荷自带 conversationUid", () => {
      const base = { ...createInitialTurnState(), conversationUid: "conv_state" };
      const withPayloadConv = reduceTurnFrame(
        base,
        buildSseFrame(1, "async_task_created", {
          taskUid: "t_1",
          taskType: "report",
          title: "报告",
          status: "queued",
          conversationUid: "conv_payload"
        })
      );
      expect(withPayloadConv.tasks.t_1?.conversationUid).toBe("conv_payload");

      const withoutPayloadConv = reduceTurnFrame(
        base,
        buildSseFrame(2, "async_task_created", {
          taskUid: "t_2",
          taskType: "report",
          title: "报告2",
          status: "queued"
        })
      );
      expect(withoutPayloadConv.tasks.t_2?.conversationUid).toBe("conv_state");
    });

    it("支持覆盖默认取消原因、HITL 兜底文案与禁用会话错误文案（缺省保持中文）", async () => {
      expect(resolveHitlFallbackMessage({})).toBe("确认提交");
      expect(resolveHitlFallbackMessage({}, "Confirm")).toBe("Confirm");

      const sentBodies: Array<Record<string, unknown>> = [];
      const client = new AgentClient({
        defaultHitlSubmitMessage: "Submit",
        fetchImpl: vi.fn(async (input, init) => {
          const url = String(input);
          if (url.endsWith("/runs") && init?.body) {
            sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
            return new Response(JSON.stringify({ conversationUid: "c_i18n", runId: "r_i18n" }), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            });
          }
          if (url.includes("/stream")) {
            return makeSseResponse([
              sseBlock(buildSseFrame(1, "done", { finishReason: "stop", usage: {} }))
            ]);
          }
          if (url.includes("/cancel")) {
            return new Response(JSON.stringify({ cancelled: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            });
          }
          return new Response("not found", { status: 404 });
        })
      });

      await client.submitHitl("c_i18n", { requestId: "req_1" });
      expect(sentBodies[0]?.message).toBe("Submit");

      const session = new ConversationSessionController({
        client,
        conversationsEnabled: false,
        messages: {
          cancelReason: "User cancelled",
          hitlFallbackMessage: "Proceed",
          conversationsDisabledError: "Conversations disabled"
        }
      });

      await expect(session.createConversation()).rejects.toThrow("Conversations disabled");
      await session.submitHitl({ requestId: "req_2" });
      expect(sentBodies[1]?.message).toBe("Proceed");

      // 在途运行状态下触发 cancelActiveRun 验证自定义取消原因
      const cancelSession = new ConversationSessionController({
        client: {
          startTurn: vi.fn(async () => ({ conversationUid: "c_cancel", runId: "r_cancel" })),
          streamRun: vi.fn(async (_rid: string, opts: { signal?: AbortSignal }) => {
            await new Promise<void>((resolve) => {
              opts.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            return 0;
          }),
          cancelRun: vi.fn(async () => ({ cancelled: true })),
          seqStore: { getConversationRun: () => null, clearConversationRun: () => undefined }
        } as unknown as AgentClient,
        conversationsEnabled: false,
        messages: { cancelReason: "User cancelled" }
      });
      const pending = cancelSession.sendMessage("long task");
      await Promise.resolve();
      await Promise.resolve();
      await cancelSession.cancelActiveRun();
      await pending;
      expect(cancelSession.getState().activeTurn.finishReasonDetail).toBe("User cancelled");
      cancelSession.dispose();
      session.dispose();
    });
  });
});
