import {
  buildSseFrame,
  type EvidenceTablePayload,
  type HitlRequestPayload
} from "@tidaltolabs/agent-protocol";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  TurnController,
  buildSafeHitlResolution,
  createInitialTurnState,
  dedupeTurnDeliverables,
  dehydrateTurnState,
  hydrateTurnState,
  normalizeChartArtifactView as normalizeChartArtifactViewFromRoot,
  normalizeEvidenceTableView as normalizeEvidenceTableViewFromRoot,
  reduceTurnFrame,
  type ChartArtifactView,
  type EvidenceTableView
} from "@tidaltolabs/agent-state";
import { normalizeEvidenceTableView } from "../packages/agent-state/src/turn-snapshot.js";

/** 自定义证据表元数据示例（满足 `Record<string, unknown>` 约束）。 */
type CustomTableMeta = {
  scopeCode: string;
  exportTicket: string;
  rowLimit: number;
};

describe("1.1.0-rc.2 EvidenceTableView 可选泛型与 HITL 对称性", () => {
  it("EvidenceTableView 支持自定义 TMeta 泛型并与 EvidenceTablePayload<TMeta> 对齐", () => {
    const payload: EvidenceTablePayload<CustomTableMeta> = {
      seq: 1,
      tableId: "tbl_generic",
      title: "季度营收证据表",
      columns: ["dept", "amount"],
      rows: [{ dept: "R&D", amount: 100 }],
      totalRows: 1,
      truncated: false,
      maskedColumns: [],
      metadata: {
        scopeCode: "finance_q4",
        exportTicket: "tk_001",
        rowLimit: 500
      }
    };

    const typedView: EvidenceTableView<CustomTableMeta> = normalizeEvidenceTableView(payload);
    expectTypeOf(typedView.metadata).toEqualTypeOf<Readonly<CustomTableMeta> | undefined>();
    expect(typedView.metadata?.scopeCode).toBe("finance_q4");
    expect(typedView.metadata?.exportTicket).toBe("tk_001");
    expect(typedView.metadata?.rowLimit).toBe(500);

    // 验证深拷贝隔离，修改源 metadata 不影响视图
    if (payload.metadata) {
      (payload.metadata as CustomTableMeta).scopeCode = "mutated";
    }
    expect(typedView.metadata?.scopeCode).toBe("finance_q4");

    // 验证未传 metadata 时不生成多余字段
    const minimalView = normalizeEvidenceTableView<CustomTableMeta>({
      seq: 2,
      tableId: "tbl_min",
      title: "空元数据表",
      columns: ["id"],
      rows: [["r1"]],
      totalRows: 1
    });
    expect("metadata" in minimalView).toBe(false);
  });

  it("EvidenceTableView 默认无泛型消费保持 100% 兼容且全链路往返无损", () => {
    const init = createInitialTurnState();
    const frame = buildSseFrame(1, "evidence_table", {
      tableId: "tbl_default",
      title: "默认泛型表",
      columns: ["col1"],
      rows: [{ col1: "v1" }],
      totalRows: 1,
      metadata: { source: "warehouse" }
    });
    const next = reduceTurnFrame(init, frame);
    const defaultView: EvidenceTableView | undefined = next.evidenceTables[0];
    expectTypeOf<EvidenceTableView["metadata"]>().toEqualTypeOf<
      Readonly<Record<string, unknown>> | undefined
    >();
    expect(defaultView?.metadata).toEqual({ source: "warehouse" });

    const snap = dehydrateTurnState(next);
    const restored = hydrateTurnState(snap);
    expect(restored.evidenceTables[0]?.metadata).toEqual({ source: "warehouse" });

    const deduped = dedupeTurnDeliverables([next, restored]);
    expect(deduped.evidenceTables).toHaveLength(1);
    expect(deduped.evidenceTables[0]?.metadata).toEqual({ source: "warehouse" });
  });

  it("HitlResolution 对称性：confirm 不为 false，cancel/revise 不为 true", () => {
    const req: HitlRequestPayload = {
      requestId: "req_sym",
      kind: "form",
      prompt: "请确认参数",
      options: [
        { id: "ok", label: "确认" },
        { id: "cancel", label: "取消" }
      ],
      metadata: { roundNum: 1, maxRevisions: 3 }
    };

    const confirmRes = buildSafeHitlResolution(req, { action: "confirm", approved: false });
    expect(confirmRes.action).toBe("confirm");
    expect(confirmRes.approved).not.toBe(false);

    for (const action of ["cancel", "revise"] as const) {
      const res = buildSafeHitlResolution(req, { action, approved: true });
      expect(res.action).toBe(action);
      expect(res.approved).not.toBe(true);
    }

    const ctrl = new TurnController();
    ctrl.applyFrame(buildSseFrame(1, "hitl_request", { ...req }));
    expect(
      ctrl.buildHitlResolution("ok", false, undefined, { action: "confirm" })?.approved
    ).not.toBe(false);
    expect(
      ctrl.buildHitlResolution("cancel", true, undefined, { action: "cancel" })?.approved
    ).not.toBe(true);
    expect(
      ctrl.buildHitlResolution("revise", true, undefined, { action: "revise" })?.approved
    ).not.toBe(true);
  });

  it("支持从 @tidaltolabs/agent-state 根入口直接导入 normalizeEvidenceTableView 与 normalizeChartArtifactView", () => {
    const rawTable = {
      seq: 1,
      tableId: "tbl_root",
      title: "根入口导出证据表",
      columns: ["dept", "amount"],
      rows: [{ dept: "Platform", amount: 42 }],
      totalRows: 1,
      truncated: false,
      maskedColumns: [],
      metadata: {
        scopeCode: "platform_q4",
        exportTicket: "tk_root_01",
        rowLimit: 200
      }
    };
    const rootTableView = normalizeEvidenceTableViewFromRoot<CustomTableMeta>(rawTable);
    expectTypeOf(rootTableView).toEqualTypeOf<EvidenceTableView<CustomTableMeta>>();
    expectTypeOf(rootTableView.metadata).toEqualTypeOf<Readonly<CustomTableMeta> | undefined>();
    expect(rootTableView.tableId).toBe("tbl_root");
    expect(rootTableView.metadata?.scopeCode).toBe("platform_q4");
    expect(rootTableView.metadata?.rowLimit).toBe(200);

    // 验证根入口归一化函数对 metadata 进行深拷贝隔离
    rawTable.metadata.scopeCode = "mutated_root";
    expect(rootTableView.metadata?.scopeCode).toBe("platform_q4");

    const rawChart = {
      chartId: "ch_root",
      chartType: "line",
      title: "根入口导出图表",
      option: { series: [{ type: "line", data: [1, 2, 3] }] },
      caption: "季度趋势",
      echartsTheme: "dark",
      height: 360,
      aspectRatio: "16/9",
      metadata: { source: "bi" }
    };
    const rootChartView = normalizeChartArtifactViewFromRoot(rawChart);
    expectTypeOf(rootChartView).toEqualTypeOf<ChartArtifactView>();
    expect(rootChartView.chartId).toBe("ch_root");
    expect(rootChartView.chartType).toBe("line");
    expect(rootChartView.echartsTheme).toBe("dark");
    expect(rootChartView.height).toBe(360);
    expect(rootChartView.aspectRatio).toBe("16/9");
    expect(rootChartView.metadata).toEqual({ source: "bi" });

    // 验证图表 option 与 metadata 的深拷贝隔离
    rawChart.option.series[0].data.push(99);
    rawChart.metadata.source = "mutated";
    expect((rootChartView.option.series as Array<{ data: number[] }>)[0]?.data).toEqual([1, 2, 3]);
    expect(rootChartView.metadata).toEqual({ source: "bi" });
  });
});
