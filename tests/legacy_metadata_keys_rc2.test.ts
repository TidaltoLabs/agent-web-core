import type { CanonicalMessage, TurnSnapshot } from "@tidaltolabs/agent-protocol";
import { describe, expect, it } from "vitest";
import {
  hydratePersistedTurn,
  hydrateTurnState,
  normalizeChartArtifactView,
  normalizeConversationTurns,
  normalizeEvidenceTableView,
  normalizePersistedTurnSnapshot
} from "@tidaltolabs/agent-state";
import {
  mergeLegacyMetadata,
  snakeToCamelKey
} from "../packages/agent-state/src/turn-snapshot.js";

describe("1.2.0-rc.2 旧版顶层扩展字段键名规范化与原型污染防护", () => {
  it("snakeToCamelKey 正确转换常规 snake_case 并保留前导/尾随下划线", () => {
    expect(snakeToCamelKey("export_ticket")).toBe("exportTicket");
    expect(snakeToCamelKey("space_code")).toBe("spaceCode");
    expect(snakeToCamelKey("multi_word_legacy_key")).toBe("multiWordLegacyKey");
    expect(snakeToCamelKey("v2_api_1")).toBe("v2Api1");
    expect(snakeToCamelKey("plain")).toBe("plain");
    expect(snakeToCamelKey("alreadyCamel")).toBe("alreadyCamel");
    expect(snakeToCamelKey("_internal")).toBe("_internal");
    expect(snakeToCamelKey("_private_key")).toBe("_privateKey");
    expect(snakeToCamelKey("trailing_")).toBe("trailing_");
    expect(snakeToCamelKey("__dunder__")).toBe("__dunder__");
    expect(snakeToCamelKey("_a_b_")).toBe("_aB_");
    expect(snakeToCamelKey("___")).toBe("___");
    expect(snakeToCamelKey("")).toBe("");
  });

  it("mergeLegacyMetadata 保持 4 参向后兼容且默认不转换键名", () => {
    const standardKeys = new Set(["tableId", "metadata"]);
    const src = {
      tableId: "tbl_1",
      export_ticket: "tk_1",
      space_code: "sp_1",
      metadata: { existing_key: "keep" }
    };

    const fourArgs = mergeLegacyMetadata(src, src.metadata, standardKeys, "auto");
    expect(fourArgs).toEqual({
      existing_key: "keep",
      export_ticket: "tk_1",
      space_code: "sp_1"
    });

    const explicitFalse = mergeLegacyMetadata(src, src.metadata, standardKeys, "auto", {
      camelizeLegacyMetadataKeys: false
    });
    expect(explicitFalse).toEqual(fourArgs);
  });

  it("camelizeLegacyMetadataKeys: true 转为 camelCase，且不覆盖已有 camelCase 键", () => {
    const standardKeys = new Set(["tableId", "metadata"]);
    const src = {
      tableId: "tbl_1",
      export_ticket: "tk_legacy",
      space_code: "sp_1",
      raw_sql: "SELECT 1",
      // 同层同时存在 snake_case 与 camelCase 时，显式 camelCase 应优先
      trace_id: "tr_snake",
      traceId: "tr_camel",
      metadata: { exportTicket: "tk_existing" }
    };

    const merged = mergeLegacyMetadata(src, src.metadata, standardKeys, "auto", {
      camelizeLegacyMetadataKeys: true
    });
    expect(merged).toEqual({
      exportTicket: "tk_existing",
      spaceCode: "sp_1",
      rawSql: "SELECT 1",
      traceId: "tr_camel"
    });
  });

  it("legacyMetadataKeyAliases 优先级高于通用驼峰化，且零原型链误命中", () => {
    const standardKeys = new Set(["tableId", "metadata"]);
    const src = {
      tableId: "tbl_1",
      space_code: "sp_fin",
      space_name: "财务域",
      export_ticket: "tk_9",
      toString: "safe_own_value",
      empty_alias_key: "skip_me",
      bad_alias_key: "skip_bad",
      metadata: { scopeCode: "keep_existing_scope" }
    };

    const merged = mergeLegacyMetadata(src, src.metadata, standardKeys, "auto", {
      camelizeLegacyMetadataKeys: true,
      legacyMetadataKeyAliases: {
        space_code: "scopeCode",
        space_name: "scopeName",
        empty_alias_key: "",
        // 测试运行时传入非字符串异常值被安全跳过
        bad_alias_key: 123 as unknown as string
      }
    });
    expect(merged).toEqual({
      scopeCode: "keep_existing_scope",
      scopeName: "财务域",
      exportTicket: "tk_9",
      toString: "safe_own_value"
    });
    expect("spaceCode" in (merged ?? {})).toBe(false);
    expect("spaceName" in (merged ?? {})).toBe(false);
    expect("emptyAliasKey" in (merged ?? {})).toBe(false);
    expect("badAliasKey" in (merged ?? {})).toBe(false);
  });

  it("拦截源键与别名目标键命中 __proto__ / constructor / prototype 且零原型污染", () => {
    const standardKeys = new Set(["tableId", "metadata"]);
    // 使用 JSON.parse 构造真实自有 __proto__ 属性，覆盖最危险输入形式
    const src = JSON.parse(
      '{"tableId":"t1","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"to_proto":"v1","to_ctor":"v2","to_prototype":"v3","safe_key":"ok"}'
    ) as Record<string, unknown>;

    const merged = mergeLegacyMetadata(src, undefined, standardKeys, "auto", {
      camelizeLegacyMetadataKeys: true,
      legacyMetadataKeyAliases: {
        to_proto: "__proto__",
        to_ctor: "constructor",
        to_prototype: "prototype"
      }
    });

    expect(merged).toEqual({ safeKey: "ok" });
    expect(Object.hasOwn(merged ?? {}, "__proto__")).toBe(false);
    expect(Object.hasOwn(merged ?? {}, "constructor")).toBe(false);
    expect(Object.hasOwn(merged ?? {}, "prototype")).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
  });

  it("贯通 normalizeEvidenceTableView 与 normalizeChartArtifactView", () => {
    const rawTable = {
      table_id: "tbl_cov",
      title: "覆盖表",
      columns: ["dept"],
      rows: [{ dept: "R&D" }],
      total_rows: 1,
      export_ticket: "tk_100",
      space_code: "sp_01",
      space_name: "核心域",
      metadata: { exportTicket: "tk_keep" }
    };

    const defaultTable = normalizeEvidenceTableView(rawTable, { acceptSnakeCase: true });
    expect(defaultTable.metadata).toEqual({
      exportTicket: "tk_keep",
      export_ticket: "tk_100",
      space_code: "sp_01",
      space_name: "核心域"
    });

    const mappedTable = normalizeEvidenceTableView(rawTable, {
      camelizeLegacyMetadataKeys: true,
      legacyMetadataKeyAliases: {
        space_code: "scopeCode",
        space_name: "scopeName"
      }
    });
    expect(mappedTable.metadata).toEqual({
      exportTicket: "tk_keep",
      scopeCode: "sp_01",
      scopeName: "核心域"
    });

    const mappedChart = normalizeChartArtifactView(
      {
        chart_id: "ch_1",
        chart_type: "bar",
        title: "柱状图",
        option: { series: [] },
        data_source: "warehouse",
        space_code: "sp_ch"
      },
      {
        camelizeLegacyMetadataKeys: true,
        legacyMetadataKeyAliases: { space_code: "scopeCode" }
      }
    );
    expect(mappedChart.metadata).toEqual({
      dataSource: "warehouse",
      scopeCode: "sp_ch"
    });
  });

  it("贯通 hydrateTurnState、normalizePersistedTurnSnapshot、hydratePersistedTurn 与 normalizeConversationTurns", () => {
    const rawSnapshot = {
      run_id: "run_rc2",
      conversation_uid: "conv_rc2",
      mode: "assistant",
      phase: "done",
      finish_reason: "stop",
      content: "完成",
      charts: [
        {
          chart_id: "ch_rc2",
          chart_type: "line",
          title: "趋势图",
          option: {},
          chart_source: "sql"
        }
      ],
      custom_artifacts: [
        {
          artifact_id: "art_rc2",
          artifact_type: "summary",
          title: "摘要",
          data: { ok: true },
          biz_tag: "q4"
        }
      ],
      evidence_tables: [
        {
          table_id: "tbl_rc2",
          title: "明细表",
          columns: ["a"],
          rows: [{ a: 1 }],
          total_rows: 1,
          export_ticket: "tk_2",
          space_code: "sp_2",
          space_name: "营收域"
        }
      ]
    };

    const opts = {
      camelizeLegacyMetadataKeys: true,
      legacyMetadataKeyAliases: {
        space_code: "scopeCode",
        space_name: "scopeName"
      }
    };

    const snap = normalizePersistedTurnSnapshot(rawSnapshot, opts);
    expect(snap.charts[0]?.metadata).toEqual({ chartSource: "sql" });
    expect(snap.customArtifacts[0]?.metadata).toEqual({ bizTag: "q4" });
    expect(snap.evidenceTables[0]?.metadata).toEqual({
      exportTicket: "tk_2",
      scopeCode: "sp_2",
      scopeName: "营收域"
    });

    const view = hydratePersistedTurn(rawSnapshot, opts);
    expect(view.chartsById["ch_rc2"]?.metadata).toEqual({ chartSource: "sql" });
    expect(view.customArtifactsById["art_rc2"]?.metadata).toEqual({ bizTag: "q4" });
    expect(view.evidenceTables[0]?.metadata).toEqual({
      exportTicket: "tk_2",
      scopeCode: "sp_2",
      scopeName: "营收域"
    });

    const directHydrated = hydrateTurnState(
      {
        runId: "r_direct",
        conversationUid: "c_direct",
        mode: "default",
        status: "completed",
        phase: "done",
        transitions: [],
        finishReason: "stop",
        reasonDetail: null,
        thinkingText: "",
        thinkingElapsedMs: 0,
        content: "",
        cleanContent: "",
        steps: [],
        charts: [{ chartId: "ch_d", chartType: "bar", title: "直传", option: {}, chart_tag: "x" }],
        customArtifacts: [],
        evidenceTables: [
          {
            tableId: "tbl_d",
            title: "直传表",
            columns: ["c"],
            rows: [],
            totalRows: 0,
            truncated: false,
            maskedColumns: [],
            space_code: "sp_d",
            export_ticket: "tk_d"
          }
        ],
        citations: [],
        evidenceMeta: {},
        contextCompacted: null,
        pendingHitl: null,
        tasks: [],
        totalMs: null,
        totalSteps: null,
        usage: {},
        telemetry: null,
        error: null
      } as unknown as TurnSnapshot,
      opts
    );
    expect(directHydrated.chartsById["ch_d"]?.metadata).toEqual({ chartTag: "x" });
    expect(directHydrated.evidenceTables[0]?.metadata).toEqual({
      scopeCode: "sp_d",
      exportTicket: "tk_d"
    });

    const messages: CanonicalMessage[] = [
      {
        id: "m_1",
        role: "assistant",
        blocks: [{ type: "text", text: "完成" }],
        metadata: { turn_snapshot: rawSnapshot }
      }
    ];
    const turns = normalizeConversationTurns(messages, opts);
    expect(turns[0]?.view.chartsById["ch_rc2"]?.metadata).toEqual({ chartSource: "sql" });
    expect(turns[0]?.view.customArtifactsById["art_rc2"]?.metadata).toEqual({ bizTag: "q4" });
    expect(turns[0]?.view.evidenceTables[0]?.metadata).toEqual({
      exportTicket: "tk_2",
      scopeCode: "sp_2",
      scopeName: "营收域"
    });

    // 验证未传转换选项时，默认仍保持原 snake_case 键名
    const defaultTurns = normalizeConversationTurns(messages);
    expect(defaultTurns[0]?.view.evidenceTables[0]?.metadata).toEqual({
      export_ticket: "tk_2",
      space_code: "sp_2",
      space_name: "营收域"
    });
  });

  it("P1-10: mergeLegacyMetadata 三档优先级与输入键序无关（原键 > alias > camelize）", () => {
    const standardKeys = new Set(["tableId", "metadata"]);
    const opts = {
      camelizeLegacyMetadataKeys: true,
      legacyMetadataKeyAliases: { legacy_dl_id: "exportTicket" }
    };

    const forward = mergeLegacyMetadata(
      { tableId: "t1", export_ticket: "from-snake", legacy_dl_id: "from-alias" },
      undefined,
      standardKeys,
      "auto",
      opts
    );
    const reversed = mergeLegacyMetadata(
      { tableId: "t1", legacy_dl_id: "from-alias", export_ticket: "from-snake" },
      undefined,
      standardKeys,
      "auto",
      opts
    );
    expect(forward).toEqual({ exportTicket: "from-alias" });
    expect(reversed).toEqual({ exportTicket: "from-alias" });

    // 同层存在未重命名原键时，原键优先级最高，高于 alias 与 camelize
    const withExact = mergeLegacyMetadata(
      {
        tableId: "t1",
        export_ticket: "from-snake",
        legacy_dl_id: "from-alias",
        exportTicket: "from-exact"
      },
      undefined,
      standardKeys,
      "auto",
      opts
    );
    expect(withExact).toEqual({ exportTicket: "from-exact" });

    // baseMeta 已存在目标键时，三轮均不覆写
    const withBase = mergeLegacyMetadata(
      {
        tableId: "t1",
        export_ticket: "from-snake",
        legacy_dl_id: "from-alias",
        exportTicket: "from-exact"
      },
      { exportTicket: "from-base" },
      standardKeys,
      "auto",
      opts
    );
    expect(withBase).toEqual({ exportTicket: "from-base" });
  });

  it("P1-11: 直调 hydrateTurnState 时 customArtifacts 完整生效 itemOptions 并跳过空 artifactId", () => {
    const baseSnapshot = {
      runId: "r_art",
      conversationUid: "c_art",
      mode: "default",
      status: "completed",
      phase: "done",
      transitions: [],
      finishReason: "stop",
      reasonDetail: null,
      thinkingText: "",
      thinkingElapsedMs: 0,
      content: "",
      cleanContent: "",
      steps: [],
      charts: [],
      customArtifacts: [
        {
          artifact_id: "",
          artifact_type: "ignored",
          title: "空ID应跳过",
          data: {}
        },
        {
          artifact_id: "art_d1",
          artifact_type: "canvas",
          title: "直传自定义产物",
          data: { ok: true },
          schema_version: "1.0",
          biz_tag: "q4",
          space_code: "sp_art",
          drop_me: "skip",
          metadata: { existing: true }
        }
      ],
      evidenceTables: [],
      citations: [],
      evidenceMeta: {},
      contextCompacted: null,
      pendingHitl: null,
      tasks: [],
      totalMs: null,
      totalSteps: null,
      usage: {},
      telemetry: null,
      error: null
    } as unknown as TurnSnapshot;

    const hydrated = hydrateTurnState(baseSnapshot, {
      acceptSnakeCase: true,
      legacyMetadataFields: ["biz_tag", "space_code"],
      camelizeLegacyMetadataKeys: true,
      legacyMetadataKeyAliases: { space_code: "scopeCode" }
    });
    expect(hydrated.customArtifacts).toHaveLength(1);
    expect(hydrated.customArtifacts[0]).toEqual({
      artifactId: "art_d1",
      artifactType: "canvas",
      title: "直传自定义产物",
      data: { ok: true },
      schemaVersion: "1.0",
      metadata: {
        existing: true,
        bizTag: "q4",
        scopeCode: "sp_art"
      }
    });
    expect(hydrated.customArtifactsById["art_d1"]?.metadata).toEqual({
      existing: true,
      bizTag: "q4",
      scopeCode: "sp_art"
    });
  });
});
