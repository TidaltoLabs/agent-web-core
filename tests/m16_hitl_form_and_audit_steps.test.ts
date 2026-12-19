import type { HitlRequestPayload } from "@tidaltolabs/agent-protocol";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROTECTED_HITL_KEYS,
  TurnController,
  buildSafeHitlResolution,
  createInitialHitlFormValues,
  getHitlRevisionMeta,
  groupSubagentAuditSteps,
  hasHitlFormChanges,
  hydrateTurnState,
  isHitlTurnResolved,
  stripProtectedHitlKeys,
  validateHitlFormValues,
  type AuditStepInput
} from "../packages/agent-state/src/index.js";

function makeFormRequest(overrides?: Partial<HitlRequestPayload>): HitlRequestPayload {
  return {
    requestId: "hitl_form_1",
    kind: "form",
    title: "确认导出条件",
    prompt: "请核对参数",
    allowCustomInput: true,
    options: [
      { id: "confirm", label: "确认提交" },
      { id: "cancel", label: "取消" }
    ],
    fields: [
      { name: "title", label: "标题", fieldType: "text", required: true, defaultValue: "明细导出" },
      { name: "limit", label: "行数上限", fieldType: "number", required: true },
      { name: "withHeader", label: "含表头", fieldType: "boolean", required: true, defaultValue: true },
      { name: "cols", label: "导出列", fieldType: "multiselect", required: true, defaultValue: ["name"] }
    ],
    initialValues: {
      title: "员工花名册",
      limit: 500,
      draftId: "secret_draft",
      toolName: "delegate_excel",
      queryCode: "q_secret"
    },
    metadata: {
      roundNum: 1,
      maxRevisions: 2,
      revisionsExhausted: false,
      draftId: "secret_draft",
      protectedKeys: ["queryCode"]
    },
    ...overrides
  };
}

describe("M16 (1.0.0-beta.7) hitl-form 与 groupSubagentAuditSteps 验证", () => {
  it("createInitialHitlFormValues / stripProtectedHitlKeys / validateHitlFormValues 精确边界（含防布尔伪数字）", () => {
    const req = makeFormRequest();
    expect(DEFAULT_PROTECTED_HITL_KEYS).toContain("draftId");

    const init = createInitialHitlFormValues(req, ["spaceCode"]);
    expect(init.title).toBe("员工花名册");
    expect(init.limit).toBe(500);
    expect(init.withHeader).toBe(true);
    expect(init.cols).toEqual(["name"]);
    // draftId、toolName 及 metadata.protectedKeys 中的 queryCode 必须已剥离
    expect("draftId" in init).toBe(false);
    expect("toolName" in init).toBe(false);
    expect("queryCode" in init).toBe(false);

    // number 字段默认应为 null（绝非 0）
    const reqNoNum = makeFormRequest({ initialValues: {} });
    const initNoNum = createInitialHitlFormValues(reqNoNum);
    expect(initNoNum.limit).toBeNull();

    // 布尔 false 绝不能通过 Number(false) === 0 骗过 required number 校验
    const badErrors = validateHitlFormValues(reqNoNum, {
      title: "A",
      limit: false,
      withHeader: true,
      cols: []
    });
    expect(badErrors.limit).toContain("数字");
    expect(badErrors.cols).toContain("至少选择一项");

    expect(hasHitlFormChanges(req, init)).toBe(false);
    expect(hasHitlFormChanges(req, { ...init, limit: 1000 })).toBe(true);

    const stripped = stripProtectedHitlKeys(
      { a: 1, draftId: "x", queryCode: "q", sql: "select 1" },
      req,
      ["sql"]
    );
    expect(stripped).toEqual({ a: 1 });
  });

  it("buildSafeHitlResolution 与 TurnController 在 revisionsExhausted 时强制清 customInput 消死锁", () => {
    const req = makeFormRequest({
      metadata: {
        roundNum: 2,
        maxRevisions: 2,
        revisionsExhausted: true,
        draftId: "draft_2",
        protectedKeys: ["queryCode"]
      }
    });
    const revMeta = getHitlRevisionMeta(req);
    expect(revMeta).toEqual({
      roundNum: 2,
      maxRevisions: 2,
      revisionsExhausted: true,
      draftId: "draft_2"
    });

    // confirm 且已达上限时即使 UI 残留 customInput 也强制剥离，防止后端拒收陷入死锁
    const confirmRes = buildSafeHitlResolution(req, {
      values: { title: "新标题", draftId: "evil", queryCode: "evil_q" },
      action: "confirm",
      customInput: "残留修改建议"
    });
    expect(confirmRes.action).toBe("confirm");
    expect(confirmRes.approved).toBe(true);
    expect("customInput" in confirmRes).toBe(false);
    expect(confirmRes.payload).toEqual({ values: { title: "新标题" } });

    // 未达上限且 action=revise 时保留 customInput
    const reqActive = makeFormRequest();
    const reviseRes = buildSafeHitlResolution(reqActive, {
      values: { title: "改一版" },
      action: "revise",
      customInput: "只看研发部门"
    });
    expect(reviseRes.action).toBe("revise");
    expect(reviseRes.customInput).toBe("只看研发部门");

    // TurnController.buildFormHitlResolution 复用安全构造与 extraProtectedKeys
    const ctrl = new TurnController();
    ctrl.applyFrame({ event: "hitl_request", seq: 1, payload: req });
    const ctrlRes = ctrl.buildFormHitlResolution(
      { title: "提交", draftId: "d", spaceCode: "sp_1" },
      ["confirm"],
      true,
      { action: "confirm", customInput: "残留", extraProtectedKeys: ["spaceCode"] }
    );
    expect(ctrlRes?.customInput).toBeUndefined();
    expect(ctrlRes?.payload).toEqual({
      values: { title: "提交" },
      selectedOptionIds: ["confirm"]
    });
  });

  it("isHitlTurnResolved 基于结构化状态与可扩展选项判断（零硬编码）", () => {
    const req = makeFormRequest();
    expect(isHitlTurnResolved([{ status: "awaiting_hitl", pendingHitl: req }], 0)).toBe(false);
    expect(
      isHitlTurnResolved(
        [{ status: "completed", pendingHitl: req, tasks: { t1: { taskUid: "t1" } } }],
        0
      )
    ).toBe(true);
    // 后续命中结构化 hitlRetryable 驳回且尚未产生新交付 -> 仍未解决，允许继续修订
    expect(
      isHitlTurnResolved(
        [
          { status: "completed", pendingHitl: req },
          { role: "user", content: "提交修改" },
          { role: "assistant", cleanContent: "请重新确认", metadata: { hitlRetryable: true } }
        ],
        0
      )
    ).toBe(false);
    // 可重用 regex + 新交付收口
    expect(
      isHitlTurnResolved(
        [
          { status: "completed", pendingHitl: req },
          { role: "user", content: "重试" },
          { role: "assistant", cleanContent: "校验未过请修正" },
          { role: "assistant", cleanContent: "已生成交付文件" }
        ],
        0,
        { retryableReplyPattern: /请修正/ }
      )
    ).toBe(true);
  });

  it("groupSubagentAuditSteps 修复并发双子代理折叠 Defect 且输出与 hydrateTurnState 100% 同构", () => {
    const records: AuditStepInput[] = [
      { stepId: "sub_a_1", subagentId: "sub_a", subagentTitle: "查表结构", toolName: "inspect_a", title: "A1", status: "ok", latencyMs: 10 },
      { stepId: "sub_b_1", subagentId: "sub_b", subagentTitle: "查指标", toolName: "inspect_b", title: "B1", status: "ok", latencyMs: 15 },
      { stepId: "root_a", toolName: "delegate_subtask", title: "调度A", status: "ok", latencyMs: 25 },
      { stepId: "root_b", toolName: "delegate_subtask", title: "调度B", status: "ok", latencyMs: 30 },
      { stepId: "sub_explicit", parentStepId: "root_explicit", subagentId: "sub_e", toolName: "tool_e", title: "显式子步", status: "warn", latencyMs: 5 },
      { stepId: "root_explicit", toolName: "delegate_subtask", title: "显式父步", status: "ok", latencyMs: 40 },
      { stepId: "orphan_1", subagentId: "sub_orphan", subagentTitle: "孤儿调研", toolName: "scan", title: "独立扫描", status: "error", latencyMs: 12 }
    ];

    const grouped = groupSubagentAuditSteps(records);
    expect(grouped).toHaveLength(4);
    // 两个无 parentStepId 的并发子代理 group 必须按 maxIdx 升序分别认领 root_a 与 root_b，绝不折叠进同一根步骤
    const rootA = grouped.find((s) => s.stepId === "root_a");
    const rootB = grouped.find((s) => s.stepId === "root_b");
    const rootExp = grouped.find((s) => s.stepId === "root_explicit");
    const orphanSyn = grouped.find((s) => s.stepId === "subagent_sub_orphan");
    expect(rootA?.subagentSteps?.map((x) => x.stepId)).toEqual(["sub_a_1"]);
    expect(rootB?.subagentSteps?.map((x) => x.stepId)).toEqual(["sub_b_1"]);
    expect(rootExp?.subagentSteps?.map((x) => x.stepId)).toEqual(["sub_explicit"]);
    expect(orphanSyn?.status).toBe("error");
    expect(orphanSyn?.subagentSteps).toHaveLength(1);

    // 验证产物可直接被 hydrateTurnState 无损水合（同构验证）
    const hydrated = hydrateTurnState({
      runId: "r_iso",
      conversationUid: "c_iso",
      mode: "default",
      status: "completed",
      thinkingText: "",
      thinkingElapsedMs: 0,
      content: "ok",
      cleanContent: "ok",
      steps: grouped,
      charts: [],
      customArtifacts: [],
      evidenceTables: [],
      citations: [],
      evidenceMeta: {},
      tasks: [],
      usage: {}
    });
    expect(hydrated.steps).toHaveLength(4);
    expect(hydrated.steps[0]?.subagentSteps[0]?.stepId).toBe("sub_a_1");

    // 验证 missingParentStrategy: "first_substep" 与 "flatten"
    const orphansOnly: AuditStepInput[] = [
      { stepId: "o1", subagentId: "s1", toolName: "t1", title: "步1", status: "ok" },
      { stepId: "o2", subagentId: "s1", toolName: "t2", title: "步2", status: "ok" }
    ];
    const firstMode = groupSubagentAuditSteps(orphansOnly, { missingParentStrategy: "first_substep" });
    expect(firstMode).toHaveLength(1);
    expect(firstMode[0]?.stepId).toBe("o1");
    expect(firstMode[0]?.subagentSteps?.map((x) => x.stepId)).toEqual(["o2"]);

    const flatMode = groupSubagentAuditSteps(orphansOnly, { missingParentStrategy: "flatten" });
    expect(flatMode).toHaveLength(2);
    expect(flatMode.map((s) => s.stepId)).toEqual(["o1", "o2"]);

    // 边界回归：空白字符串 / null / [] 不能被 Number() 转为 0 绕过数字或轮次上限校验；交错孤立子步保留原始顺序；running 合成 ok=null
    const edgeReq: HitlRequestPayload = {
      requestId: "draft_edge",
      kind: "form",
      prompt: "边界测试",
      fields: [{ name: "limit", label: "行数上限", fieldType: "number", required: true }],
      metadata: { roundNum: " ", maxRevisions: null }
    };
    expect(getHitlRevisionMeta(edgeReq)).toEqual({
      roundNum: 1,
      maxRevisions: 3,
      revisionsExhausted: false,
      draftId: null
    });
    // Py-TS 接缝：agent-plugins 发出 camelCase `round`，须与 `roundNum` 同等识别
    expect(
      getHitlRevisionMeta({
        requestId: "draft_py_seam",
        kind: "form",
        prompt: "Py 接缝测试",
        options: [],
        metadata: { round: 2, maxRevisions: 3 }
      })
    ).toEqual({
      roundNum: 2,
      maxRevisions: 3,
      revisionsExhausted: false,
      draftId: null
    });
    expect(validateHitlFormValues(edgeReq, { limit: "   " })).toHaveProperty("limit");
    expect(validateHitlFormValues(edgeReq, { limit: [] })).toHaveProperty("limit");

    const runningOrphans = groupSubagentAuditSteps([
      { stepId: "o_1", subagentId: "s_run", toolName: "t1", title: "运行中", status: "running" },
      { stepId: "root_mid", toolName: "t2", title: "中间根", status: "ok" },
      { stepId: "o_2", subagentId: "s_run", toolName: "t3", title: "尾部子", status: "ok" }
    ], { missingParentStrategy: "flatten" });
    expect(runningOrphans.map((s) => s.stepId)).toEqual(["o_1", "root_mid", "o_2"]);

    const runningSyn = groupSubagentAuditSteps([
      { stepId: "o_1", subagentId: "s_run", toolName: "t1", title: "运行中", status: "running" }
    ]);
    expect(runningSyn[0]?.ok).toBeNull();
  });

  it("M21 深度=1 子代理步骤 4 字段流式归约、水合/脱水与 pack 兜底应保持完整同构", async () => {
    const { createInitialTurnState, dehydrateTurnState, reduceTurnFrame } = await import(
      "../packages/agent-state/src/index.js"
    );
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, {
      event: "step_start",
      seq: 1,
      payload: { seq: 1, stepId: "root_1", toolName: "delegate_subtask", title: "专项子任务" }
    });
    // start 帧带 stepIndex/phase/category
    st = reduceTurnFrame(st, {
      event: "subagent_step",
      seq: 2,
      payload: {
        seq: 2,
        parentStepId: "root_1",
        subagentId: "sub_1",
        subagentTitle: "深度分析",
        stepId: "sub_1_s1_1",
        status: "running",
        title: "SQL 查询",
        stepIndex: 1,
        phase: "execute_query",
        category: "data_query",
        toolName: "ws_run_sql",
        argsSummary: { limit: 100 }
      }
    });
    // end 帧不重复传 category/phase，仅传 resultSummary，须增量保留先序字段
    st = reduceTurnFrame(st, {
      event: "subagent_step",
      seq: 3,
      payload: {
        seq: 3,
        parentStepId: "root_1",
        subagentId: "sub_1",
        subagentTitle: "深度分析",
        stepId: "sub_1_s1_1",
        status: "ok",
        title: "SQL 查询",
        latencyMs: 25,
        ok: true,
        resultSummary: { rowCount: 42 }
      }
    });
    // 孤立子代理步骤（无父步骤先序）也应保留 4 字段
    st = reduceTurnFrame(st, {
      event: "subagent_step",
      seq: 4,
      payload: {
        seq: 4,
        parentStepId: "orphan_root",
        subagentId: "sub_2",
        subagentTitle: "独立分析",
        stepId: "sub_2_s1_1",
        status: "ok",
        title: "校验",
        stepIndex: 0,
        phase: "verify",
        category: "guard",
        resultSummary: { valid: true }
      }
    });

    const sub = st.steps[0]?.subagentSteps[0];
    expect(sub?.stepIndex).toBe(1);
    expect(sub?.phase).toBe("execute_query");
    expect(sub?.category).toBe("data_query");
    expect(sub?.resultSummary).toEqual({ rowCount: 42 });

    const orphanSub = st.steps[1]?.subagentSteps[0];
    expect(orphanSub?.stepIndex).toBe(0);
    expect(orphanSub?.phase).toBe("verify");
    expect(orphanSub?.category).toBe("guard");
    expect(orphanSub?.resultSummary).toEqual({ valid: true });

    const snap = dehydrateTurnState(st);
    const rehydrated = hydrateTurnState(snap);
    expect(rehydrated.steps[0]?.subagentSteps[0]?.category).toBe("data_query");
    expect(rehydrated.steps[0]?.subagentSteps[0]?.resultSummary).toEqual({ rowCount: 42 });
    expect(rehydrated.steps[1]?.subagentSteps[0]?.stepIndex).toBe(0);

    // AuditStepInput.pack 兜底至 category
    const grouped = groupSubagentAuditSteps([
      {
        stepId: "r_main",
        toolName: "delegate_subtask",
        title: "主委派",
        status: "ok",
        pack: "analysis",
        stepIndex: 1
      },
      {
        stepId: "s_child",
        subagentId: "sub_1",
        parentStepId: "r_main",
        toolName: "ws_run_sql",
        title: "子查",
        status: "ok",
        pack: "data_query",
        phase: "execute_query",
        stepIndex: 2,
        resultSummary: { ok: 1 }
      }
    ]);
    expect(grouped[0]?.category).toBe("analysis");
    expect(grouped[0]?.subagentSteps?.[0]?.category).toBe("data_query");
    expect(grouped[0]?.subagentSteps?.[0]?.phase).toBe("execute_query");
    expect(grouped[0]?.subagentSteps?.[0]?.stepIndex).toBe(2);
    expect(grouped[0]?.subagentSteps?.[0]?.resultSummary).toEqual({ ok: 1 });
  });
});
