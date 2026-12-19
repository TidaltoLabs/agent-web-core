import { formatSseFrame, parseSseFrame } from "@tidaltolabs/agent-protocol";
import { describe, expect, it, vi } from "vitest";
import { AgentClient } from "../packages/agent-client/src/index.js";
import {
  TaskBoardController,
  TurnController,
  createFrameBatcher,
  createInitialTurnState,
  dedupeTurnDeliverables,
  dehydrateTurnState,
  getVisibleSteps,
  hydrateTurnState,
  reduceTurnFrame
} from "../packages/agent-state/src/index.js";

function makeFrame(event: string, payload: Record<string, unknown>) {
  return parseSseFrame(formatSseFrame(event, payload));
}

describe("TurnController 与 TaskBoardController 状态机", () => {
  it("完整归约 13 类 SSE 事件并处理思考自动收起、Subagent 嵌套、悬空占位符剔除", () => {
    const ctrl = new TurnController();
    const snapshots: number[] = [];
    const unsub = ctrl.subscribe((s) => snapshots.push(s.lastSeq), { immediate: true });

    ctrl.applyFrame(makeFrame("run_started", { seq: 1, runId: "r1", conversationUid: "c1", mode: "assistant" }));
    ctrl.applyFrame(makeFrame("thinking_delta", { seq: 2, delta: "先检索指标定义..." }));
    expect(ctrl.getState().thinking.collapsed).toBe(false);

    ctrl.applyFrame(makeFrame("step_start", { seq: 3, stepId: "s1", toolName: "subagent_call", title: "委派指标分析" }));
    ctrl.applyFrame(
      makeFrame("subagent_step", {
        seq: 4,
        parentStepId: "s1",
        subagentId: "sub_1",
        subagentTitle: "数据子代理",
        stepId: "sub_step_1",
        status: "running",
        title: "查询 SQL"
      })
    );
    expect(ctrl.getState().steps[0]?.expanded).toBe(true);
    expect(ctrl.getState().steps[0]?.subagentSteps).toHaveLength(1);

    ctrl.applyFrame(makeFrame("step_end", { seq: 5, stepId: "s1", status: "ok", latencyMs: 120, summary: "完成" }));
    ctrl.applyFrame(
      makeFrame("chart", {
        seq: 6,
        chartId: "rev_q4",
        chartType: "bar",
        title: "Q4 营收",
        option: { series: [] }
      })
    );
    ctrl.applyFrame(
      makeFrame("evidence_table", {
        seq: 7,
        tableId: "tbl1",
        title: "明细表",
        columns: ["部门", "营收"],
        rows: [["研发", 100]],
        totalRows: 1
      })
    );
    // 故意包含一个合法占位符 rev_q4 与一个未推送产物的悬空占位符 missing_chart
    ctrl.applyFrame(
      makeFrame("content_delta", { seq: 8, delta: "结果见下图：\n[[chart:rev_q4]]\n[[chart:missing_chart]]" })
    );
    // 收到正文首个增量字符时，思考面板应自动收起
    expect(ctrl.getState().thinking.collapsed).toBe(true);

    // 幂等过滤旧 seq
    ctrl.applyFrame(makeFrame("content_delta", { seq: 8, delta: "重复" }));
    expect(ctrl.getState().content).not.toContain("重复");

    ctrl.applyFrame(
      makeFrame("done", {
        seq: 9,
        finishReason: "stop",
        usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 }
      })
    );

    const final = ctrl.getState();
    expect(final.status).toBe("completed");
    expect(final.cleanContent).toContain("[[chart:rev_q4]]");
    expect(final.cleanContent).not.toContain("[[chart:missing_chart]]");
    expect(final.chartPlaceholders).toEqual(["rev_q4"]);
    expect(final.evidenceTables).toHaveLength(1);

    // 手动展开/折叠切换
    ctrl.toggleThinking();
    expect(ctrl.getState().thinking.collapsed).toBe(false);
    ctrl.setAllStepsExpanded(false);
    expect(ctrl.getState().steps[0]?.expanded).toBe(false);
    ctrl.toggleStep("s1");
    expect(ctrl.getState().steps[0]?.expanded).toBe(true);

    ctrl.reset();
    expect(ctrl.getState().status).toBe("idle");
    unsub();
    expect(snapshots[0]).toBe(0);
  });

  it("支持 HITL 暂停状态归约及 Error 帧归约", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, makeFrame("run_started", { seq: 1, runId: "r2", conversationUid: "c2", mode: "default" }));
    st = reduceTurnFrame(
      st,
      makeFrame("hitl_request", {
        seq: 2,
        requestId: "req_approve",
        kind: "approval",
        prompt: "是否批准创建每小时定时巡检任务？",
        options: [
          { id: "approve", label: "批准" },
          { id: "reject", label: "拒绝" }
        ]
      })
    );
    st = reduceTurnFrame(st, makeFrame("done", { seq: 3, finishReason: "hitl_paused", usage: {} }));
    expect(st.status).toBe("awaiting_hitl");
    expect(st.pendingHitl?.requestId).toBe("req_approve");

    // M34a 终态单调保护：已进入 parked_hitl 终态后收到迟到 error 帧保持 awaiting_hitl 不被覆写
    const errAfterHitl = reduceTurnFrame(
      st,
      makeFrame("error", { seq: 4, errorCode: "UPSTREAM_500", message: "服务暂不可用", retryable: true })
    );
    expect(errAfterHitl.status).toBe("awaiting_hitl");
    expect(errAfterHitl.phase).toBe("parked_hitl");
    expect(errAfterHitl.error).toBeNull();

    // 非终态下收到 error 帧正常落入 error / failed
    let activeErr = createInitialTurnState();
    activeErr = reduceTurnFrame(activeErr, makeFrame("run_started", { seq: 1, runId: "r_err", conversationUid: "c2", mode: "default" }));
    activeErr = reduceTurnFrame(
      activeErr,
      makeFrame("error", { seq: 2, errorCode: "UPSTREAM_500", message: "服务暂不可用", retryable: true })
    );
    expect(activeErr.status).toBe("error");
    expect(activeErr.phase).toBe("failed");
    expect(activeErr.error?.retryable).toBe(true);
  });

  it("TaskBoardController 实时融合 async_task 事件与 REST 快照/取消", async () => {
    const client = new AgentClient({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/tasks")) {
          return Response.json([
            { taskUid: "t_init", taskType: "excel", title: "导出表格", status: "running", progressPct: 20 }
          ]);
        }
        return Response.json({ cancelled: true });
      }
    });

    const board = new TaskBoardController();
    await board.refresh(client);
    expect(board.getState().activeCount).toBe(1);

    board.applyFrame(
      makeFrame("async_task_created", {
        seq: 1,
        taskUid: "t_rep",
        taskType: "deep_report",
        title: "周报",
        status: "queued"
      })
    );
    expect(board.getState().activeCount).toBe(2);

    board.applyFrame(
      makeFrame("async_task_updated", {
        seq: 2,
        taskUid: "t_rep",
        status: "succeeded",
        stage: "done",
        progressPct: 100
      })
    );
    expect(board.getState().activeCount).toBe(1);

    expect(await board.cancelTask(client, "t_init")).toBe(true);
    expect(board.getState().activeCount).toBe(0);

    // refresh 失败记录错误信息并向外抛错
    const errClient = new AgentClient({
      fetchImpl: async () => new Response("server error", { status: 500 })
    });
    await expect(board.refresh(errClient, "c_err")).rejects.toThrow();
    expect(board.getState().error).toBeTruthy();
  });

  it("TurnController 通过 runStream 与 resumeIfActive 驱动归约及任务/拒答终态", async () => {
    const sse = [
      formatSseFrame("run_started", { seq: 1, runId: "r_stream", conversationUid: "c_stream", mode: "default" }),
      formatSseFrame("subagent_step", {
        seq: 2,
        parentStepId: "orphan_parent",
        subagentId: "sub_x",
        subagentTitle: "独立子代理",
        stepId: "s1",
        status: "running",
        title: "步骤1"
      }),
      formatSseFrame("subagent_step", {
        seq: 3,
        parentStepId: "orphan_parent",
        subagentId: "sub_x",
        subagentTitle: "独立子代理",
        stepId: "s1",
        status: "ok",
        title: "步骤1"
      }),
      formatSseFrame("evidence_table", {
        seq: 4,
        tableId: "t1",
        title: "表1",
        columns: ["a"],
        rows: [[1]],
        totalRows: 1
      }),
      formatSseFrame("evidence_table", {
        seq: 5,
        tableId: "t1",
        title: "表1-更新",
        columns: ["a"],
        rows: [[2]],
        totalRows: 1
      }),
      formatSseFrame("async_task_created", {
        seq: 6,
        taskUid: "tsk_a",
        taskType: "report",
        title: "报告",
        status: "queued"
      }),
      formatSseFrame("async_task_updated", {
        seq: 7,
        taskUid: "tsk_a",
        status: "succeeded",
        progressPct: 100
      }),
      formatSseFrame("done", { seq: 8, finishReason: "cancelled", usage: {} })
    ].join("");

    const encoder = new TextEncoder();
    const client = new AgentClient({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/conversations/c_stream/active-run")) {
          return Response.json({ activeRunId: "r_stream" });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode(sse));
              c.close();
            }
          }),
          { status: 200 }
        );
      }
    });

    const ctrl = new TurnController();
    await ctrl.runStream(client, "r_stream");
    expect(ctrl.getState().status).toBe("cancelled");
    expect(ctrl.getState().tasks["tsk_a"]?.status).toBe("succeeded");
    expect(ctrl.getState().evidenceTables[0]?.title).toBe("表1-更新");
    expect(ctrl.getState().steps[0]?.subagentSteps[0]?.status).toBe("ok");

    ctrl.reset();
    await ctrl.resumeIfActive(client, "c_stream");
    expect(ctrl.getState().status).toBe("cancelled");

    const refused = reduceTurnFrame(
      createInitialTurnState(),
      makeFrame("done", { seq: 1, finishReason: "refused", usage: {} })
    );
    expect(refused.status).toBe("refused");

    // TaskBoardController subscribe、直接收到 async_task_updated 及 cancelTask=false 分支
    const board2 = new TaskBoardController();
    const counts: number[] = [];
    const unsubBoard = board2.subscribe((s) => counts.push(s.activeCount), { immediate: true });
    board2.applyFrame(
      makeFrame("async_task_updated", {
        seq: 1,
        taskUid: "orphan_task",
        status: "running",
        stage: "running",
        progressPct: 30
      })
    );
    board2.applyFrame(
      makeFrame("async_task_updated", {
        seq: 2,
        taskUid: "orphan_task",
        status: "failed",
        errorMessage: "boom"
      })
    );
    const noopClient = new AgentClient({ fetchImpl: async () => Response.json({ cancelled: false }) });
    expect(await board2.cancelTask(noopClient, "orphan_task")).toBe(false);
    unsubBoard();
    expect(counts).toEqual([0, 1, 0]);

    // 重复 step_start 与无 thinking 直接 content_delta + done
    let s2 = createInitialTurnState();
    s2 = reduceTurnFrame(s2, makeFrame("step_start", { seq: 1, stepId: "dup", toolName: "t", title: "初" }));
    s2 = reduceTurnFrame(s2, makeFrame("step_start", { seq: 2, stepId: "dup", toolName: "t", title: "改" }));
    s2 = reduceTurnFrame(s2, makeFrame("step_end", { seq: 3, stepId: "unseen", status: "cached", latencyMs: 5 }));
    s2 = reduceTurnFrame(s2, makeFrame("content_delta", { seq: 4, delta: "纯正文" }));
    s2 = reduceTurnFrame(s2, makeFrame("done", { seq: 5, finishReason: "stop", usage: {} }));
    expect(s2.steps).toHaveLength(2);
    expect(s2.steps[0]?.title).toBe("改");
    expect(s2.steps[1]?.status).toBe("cached");
  });

  it("buildHitlResolution 构造审批回执且 TaskBoardController 支持自动轮询暂停与重唤醒", async () => {
    const ctrl = new TurnController();
    expect(ctrl.buildHitlResolution("approve")).toBeNull();

    ctrl.applyFrame(
      makeFrame("hitl_request", {
        seq: 1,
        requestId: "hitl_job_1",
        kind: "approval",
        prompt: "确认创建每日汇报定时任务？",
        options: [
          { id: "approve", label: "批准" },
          { id: "reject", label: "拒绝" }
        ]
      })
    );
    expect(ctrl.buildHitlResolution("approve")).toEqual({
      requestId: "hitl_job_1",
      selectedOptionId: "approve",
      approved: true,
      action: "confirm"
    });
    expect(ctrl.buildHitlResolution("reject", false)).toEqual({
      requestId: "hitl_job_1",
      selectedOptionId: "reject",
      approved: false,
      action: "cancel"
    });
    expect(ctrl.buildHitlResolution("custom_ok", false, { reason: "manual" })).toEqual({
      requestId: "hitl_job_1",
      selectedOptionId: "custom_ok",
      approved: false,
      action: "cancel",
      payload: { reason: "manual" }
    });

    vi.useFakeTimers();
    try {
      let pollPhase = 0;
      let listCalls = 0;
      const pollClient = new AgentClient({
        fetchImpl: async () => {
          listCalls += 1;
          if (pollPhase === 0 || pollPhase === 2) {
            return Response.json([
              { taskUid: "t_auto", taskType: "deep_report", title: "自动报告", status: "running", progressPct: 50 }
            ]);
          }
          return Response.json([
            { taskUid: "t_auto", taskType: "deep_report", title: "自动报告", status: "succeeded", progressPct: 100 }
          ]);
        }
      });

      const board = new TaskBoardController();
      const stop = board.startAutoRefresh(pollClient, { conversationUid: "c_auto", intervalMs: 500 });

      // 首次拉取立即触发并激活定时器
      await vi.advanceTimersByTimeAsync(10);
      expect(listCalls).toBe(1);
      expect(board.getState().activeCount).toBe(1);

      // 下一轮变为 succeeded -> activeCount 归零并自动停表
      pollPhase = 1;
      await vi.advanceTimersByTimeAsync(520);
      expect(listCalls).toBe(2);
      expect(board.getState().activeCount).toBe(0);

      // 停表后继续推进时间，不应多余请求
      await vi.advanceTimersByTimeAsync(1500);
      expect(listCalls).toBe(2);

      // 收到新 async_task_created 应自动重唤醒轮询
      pollPhase = 2;
      board.applyFrame(
        makeFrame("async_task_created", {
          seq: 10,
          taskUid: "t_new",
          taskType: "pdf_export",
          title: "新PDF",
          status: "queued"
        })
      );
      await vi.advanceTimersByTimeAsync(520);
      expect(listCalls).toBe(3);

      // 手动彻底停止后，后续再收 async_task_created 不再重唤醒
      stop();
      board.applyFrame(
        makeFrame("async_task_created", {
          seq: 11,
          taskUid: "t_after_stop",
          taskType: "pdf_export",
          title: "停止后",
          status: "queued"
        })
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(listCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("支持 17 类新增事件归约、createFrameBatcher 合帧与 TaskBoard 连续错误熔断", async () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, makeFrame("run_started", { seq: 1, runId: "r17", conversationUid: "c17", mode: "data" }));
    st = reduceTurnFrame(
      st,
      makeFrame("context_compacted", { seq: 2, beforeTokens: 8000, afterTokens: 2400, keptMessages: 6 })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("step_start", { seq: 3, stepId: "s1", toolName: "ws_run_sql", title: "查询", stepIndex: 1, phase: "execute" })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("step_retry", {
        seq: 4,
        stepId: "s1",
        attempt: 1,
        maxAttempts: 3,
        reasonCode: "LIMIT_ADDED",
        reasonText: "补充限定条件",
        fixHint: "LIMIT 50"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("step_end", { seq: 5, stepId: "s1", status: "warn", latencyMs: 42, masked: true })
    );
    st = reduceTurnFrame(st, makeFrame("content_delta", { seq: 6, delta: "旧草稿 Bearer sk-123" }));
    st = reduceTurnFrame(st, makeFrame("content_reset", { seq: 7, reason: "exit_gate_rewrite" }));
    st = reduceTurnFrame(st, makeFrame("content_delta", { seq: 8, delta: "脱敏后正文" }));
    st = reduceTurnFrame(
      st,
      makeFrame("evidence_meta", {
        seq: 9,
        citations: [{ label: "体检空间" }],
        metadata: { source: "v1" }
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("done", { seq: 10, finishReason: "disambiguation_required", usage: {}, totalMs: 500, totalSteps: 1 })
    );

    expect(st.contextCompacted).toEqual({ beforeTokens: 8000, afterTokens: 2400, keptMessages: 6 });
    expect(st.steps[0]?.retries).toHaveLength(1);
    expect(st.steps[0]?.masked).toBe(true);
    expect(st.content).toBe("脱敏后正文");
    expect(st.citations).toHaveLength(1);
    expect(st.evidenceMeta).toEqual({ source: "v1" });
    expect(st.status).toBe("awaiting_hitl");
    expect(st.totalMs).toBe(500);

    // 验证 createFrameBatcher 合并增量帧（leadingImmediate=false 延迟合帧；默认 leadingImmediate=true 首帧即时刷出）
    const batches: string[][] = [];
    const timers: Array<() => void> = [];
    const batcher = createFrameBatcher(
      (frames) => {
        batches.push(frames.map((f) => `${f.event}:${f.seq}`));
      },
      {
        leadingImmediate: false,
        scheduleFrame: (cb) => {
          timers.push(cb);
          return () => {};
        }
      }
    );
    batcher.push(makeFrame("content_delta", { seq: 1, delta: "A" }));
    batcher.push(makeFrame("content_delta", { seq: 2, delta: "B" }));
    batcher.push(makeFrame("done", { seq: 3, finishReason: "stop", usage: {} }));
    expect(batches).toEqual([
      ["content_delta:1", "content_delta:2"],
      ["done:3"]
    ]);

    const fastBatches: string[][] = [];
    const fastTimers: Array<() => void> = [];
    const fastBatcher = createFrameBatcher(
      (frames) => {
        fastBatches.push(frames.map((f) => `${f.event}:${f.seq}`));
      },
      {
        scheduleFrame: (cb) => {
          fastTimers.push(cb);
          return () => {};
        }
      }
    );
    fastBatcher.push(makeFrame("content_delta", { seq: 1, delta: "首字" }));
    // 冷启动首帧零延迟立即刷出，同时开启冷却窗口合帧同 tick 后续帧
    expect(fastBatches).toEqual([["content_delta:1"]]);
    fastBatcher.push(makeFrame("content_delta", { seq: 2, delta: "二" }));
    fastBatcher.push(makeFrame("content_delta", { seq: 3, delta: "三" }));
    expect(fastBatches).toEqual([["content_delta:1"]]);
    fastTimers.forEach((cb) => cb());
    expect(fastBatches).toEqual([["content_delta:1"], ["content_delta:2", "content_delta:3"]]);

    // 验证 TaskBoardController 连续轮询失败熔断停表
    vi.useFakeTimers();
    try {
      let errCalls = 0;
      const errClient = new AgentClient({
        fetchImpl: async () => {
          errCalls += 1;
          return new Response("down", { status: 503 });
        }
      });
      const board = new TaskBoardController();
      board.applyFrame(
        makeFrame("async_task_created", {
          seq: 1,
          taskUid: "t_err",
          taskType: "export",
          title: "测试",
          status: "running"
        })
      );
      const stopErr = board.startAutoRefresh(errClient, { intervalMs: 200, maxConsecutiveErrors: 2 });
      await vi.advanceTimersByTimeAsync(10); // 第 1 次立即请求失败
      expect(errCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(220); // 第 2 次定时失败后达到上限 2 并停表
      await vi.advanceTimersByTimeAsync(1000);
      expect(errCalls).toBeLessThanOrEqual(2);
      stopErr();
    } finally {
      vi.useRealTimers();
    }
  });

  it("覆盖 M29a metadata、D35 circuit_breaker、dedupeTurnDeliverables 与 TaskBoardController 筛选分页覆写回调", async () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(st, makeFrame("run_started", { seq: 1, runId: "r_cb", conversationUid: "c_cb", mode: "data" }));
    st = reduceTurnFrame(
      st,
      makeFrame("evidence_table", {
        seq: 2,
        tableId: "tbl_scope",
        title: "作用域表",
        metadata: { scopeCode: "org.hr", scopeName: "人力域" },
        columns: ["部门"],
        rows: [["研发"]],
        totalRows: 1
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("chart", { seq: 3, chartId: "ch_shared", chartType: "bar", title: "V1", option: { v: 1 } })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("done", { seq: 4, finishReason: "circuit_breaker", reasonDetail: "连续两次 SQL 超限", usage: {} })
    );
    expect(st.status).toBe("error");
    expect(st.phase).toBe("failed");
    expect(st.finishReason).toBe("circuit_breaker");
    expect(st.finishReasonDetail).toBe("连续两次 SQL 超限");
    expect(st.evidenceTables[0]?.metadata).toEqual({ scopeCode: "org.hr", scopeName: "人力域" });

    let st2 = createInitialTurnState();
    st2 = reduceTurnFrame(
      st2,
      makeFrame("chart", { seq: 1, chartId: "ch_shared", chartType: "line", title: "V2", option: { v: 2 } })
    );
    const deduped = dedupeTurnDeliverables([st, st2]);
    expect(deduped.charts).toHaveLength(1);
    expect(deduped.charts[0]?.title).toBe("V2");
    expect(deduped.evidenceTables).toHaveLength(1);

    const completedUids: string[] = [];
    const board = new TaskBoardController({ pageSize: 1, onTaskCompleted: (t) => completedUids.push(t.taskUid) });
    board.applyFrame(
      makeFrame("async_task_created", { seq: 1, taskUid: "tk1", taskType: "deep_report", title: "一厂月报", status: "queued" })
    );
    board.applyFrame(
      makeFrame("async_task_created", { seq: 2, taskUid: "tk2", taskType: "excel_export", title: "明细导出", status: "running" })
    );
    expect(board.getState().total).toBe(2);
    expect(board.getState().pagedTasks.map((t) => t.taskUid)).toEqual(["tk1"]);
    board.setPagination(2);
    expect(board.getState().pagedTasks.map((t) => t.taskUid)).toEqual(["tk2"]);

    board.setFilter({ search: "月报" });
    expect(board.getState().filteredTasks.map((t) => t.taskUid)).toEqual(["tk1"]);
    board.setFilter({ search: "" });

    board.setLiveOverride("tk2", { stage: "写入Sheet2", progressPct: 85 });
    expect(board.getState().tasks.find((t) => t.taskUid === "tk2")?.stage).toBe("写入Sheet2");
    board.clearLiveOverride("tk2");
    expect(board.getState().tasks.find((t) => t.taskUid === "tk2")?.stage ?? null).toBeNull();

    board.applyFrame(makeFrame("async_task_updated", { seq: 3, taskUid: "tk1", status: "succeeded", stage: "完成" }));
    // 迟到的 running 帧不回退终态
    board.applyFrame(makeFrame("async_task_updated", { seq: 4, taskUid: "tk1", status: "running", progressPct: 20 }));
    expect(completedUids).toEqual(["tk1"]);
    expect(board.getState().tasks.find((t) => t.taskUid === "tk1")?.status).toBe("succeeded");
    expect(board.getState().tasks.find((t) => t.taskUid === "tk1")?.progressPct).toBe(100);
  });

  it("0.5.0 实时流与 hydrateTurnState 应同步保留 hidden/isMeta 与 subagent 明细字段，且 getVisibleSteps 过滤隐藏步骤", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(
      st,
      makeFrame("step_start", {
        seq: 1,
        stepId: "s_meta",
        toolName: "expand_tools",
        title: "扩展工具",
        hidden: true,
        isMeta: true
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("step_start", {
        seq: 2,
        stepId: "s_biz",
        toolName: "ws_run_sql",
        title: "查询业务数据"
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("subagent_step", {
        seq: 3,
        parentStepId: "s_biz",
        subagentId: "sub_1",
        subagentTitle: "数据下钻",
        stepId: "ss_1",
        status: "running",
        title: "执行检索",
        toolName: "ws_run_sql",
        argsSummary: { limit: 10 }
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("subagent_step", {
        seq: 4,
        parentStepId: "s_biz",
        subagentId: "sub_1",
        subagentTitle: "数据下钻",
        stepId: "ss_1",
        status: "ok",
        title: "执行检索",
        latencyMs: 36,
        ok: true,
        summary: "命中 5 条"
      })
    );

    expect(st.steps).toHaveLength(2);
    expect(st.steps[0]?.hidden).toBe(true);
    expect(st.steps[0]?.isMeta).toBe(true);
    expect(getVisibleSteps(st).map((s) => s.stepId)).toEqual(["s_biz"]);
    expect(st.steps[1]?.subagentSteps[0]?.toolName).toBe("ws_run_sql");
    expect(st.steps[1]?.subagentSteps[0]?.argsSummary).toEqual({ limit: 10 });
    expect(st.steps[1]?.subagentSteps[0]?.latencyMs).toBe(36);
    expect(st.steps[1]?.subagentSteps[0]?.ok).toBe(true);

    const hydrated = hydrateTurnState({
      runId: "r_h",
      conversationUid: "c_h",
      mode: "data",
      status: "completed",
      thinkingText: "",
      thinkingElapsedMs: 0,
      content: "完成",
      cleanContent: "完成",
      steps: [
        { stepId: "s_meta", toolName: "expand_tools", title: "扩展工具", status: "ok", hidden: true, isMeta: true },
        {
          stepId: "s_biz",
          toolName: "ws_run_sql",
          title: "查询业务数据",
          status: "ok",
          subagentSteps: [
            {
              stepId: "ss_1",
              subagentId: "sub_1",
              subagentTitle: "数据下钻",
              title: "执行检索",
              status: "ok",
              toolName: "ws_run_sql",
              latencyMs: 36,
              ok: true,
              argsSummary: { limit: 10 }
            }
          ]
        }
      ],
      charts: [],
      customArtifacts: [],
      evidenceTables: [],
      citations: [],
      evidenceMeta: {},
      tasks: [],
      usage: {}
    });
    expect(getVisibleSteps(hydrated).map((s) => s.stepId)).toEqual(["s_biz"]);
    expect(hydrated.steps[0]?.hidden).toBe(true);
    expect(hydrated.steps[1]?.subagentSteps[0]?.toolName).toBe("ws_run_sql");
    expect(hydrated.steps[1]?.subagentSteps[0]?.latencyMs).toBe(36);
  });

  it("1.0.0-beta.1 实时流归约与 hydrateTurnState 应完整保留 phase 与 transitions 状态机轨迹", () => {
    let st = createInitialTurnState();
    expect(st.phase).toBeNull();
    expect(st.transitions).toEqual([]);

    st = reduceTurnFrame(
      st,
      makeFrame("run_started", { seq: 1, runId: "r_p1", conversationUid: "c_p1", mode: "default" })
    );
    expect(st.phase).toBe("ingress");

    st = reduceTurnFrame(
      st,
      makeFrame("step_start", { seq: 2, stepId: "s1", toolName: "query", title: "查询" })
    );
    expect(st.phase).toBe("ingress");

    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", { seq: 3, fromPhase: "ingress", toPhase: "route", reason: "step_1", step: 1, timestampMs: 10 })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", { seq: 4, fromPhase: "route", toPhase: "reconcile", reason: "step_1", step: 1, timestampMs: 12 })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", { seq: 5, fromPhase: "reconcile", toPhase: "finalize", reason: "prep", step: 1, timestampMs: 15 })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", { seq: 6, fromPhase: "finalize", toPhase: "done", reason: "stop", step: 1, timestampMs: 20 })
    );
    const sampleTransitions = [
      { fromPhase: "ingress" as const, toPhase: "route" as const, reason: "step_1", step: 1, timestampMs: 10 },
      { fromPhase: "route" as const, toPhase: "reconcile" as const, reason: "step_1", step: 1, timestampMs: 12 },
      { fromPhase: "reconcile" as const, toPhase: "finalize" as const, reason: "prep", step: 1, timestampMs: 15 },
      { fromPhase: "finalize" as const, toPhase: "done" as const, reason: "stop", step: 1, timestampMs: 20 }
    ];
    st = reduceTurnFrame(
      st,
      makeFrame("done", {
        seq: 7,
        finishReason: "stop",
        usage: {}
      })
    );
    expect(st.phase).toBe("done");
    expect(st.transitions).toEqual(sampleTransitions);

    const hydrated = hydrateTurnState({
      runId: "r_p1",
      conversationUid: "c_p1",
      mode: "default",
      status: "completed",
      phase: "done",
      transitions: sampleTransitions,
      thinkingText: "",
      thinkingElapsedMs: 0,
      content: "完成",
      cleanContent: "完成",
      steps: [],
      charts: [],
      customArtifacts: [],
      evidenceTables: [],
      citations: [],
      evidenceMeta: {},
      tasks: [],
      usage: {}
    });
    expect(hydrated.phase).toBe("done");
    expect(hydrated.transitions).toEqual(sampleTransitions);
  });

  it("同 runId 续流 run_started 保留 phase/transitions 且合并 runStartedExtra，chart 帧置 streaming", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(
      st,
      makeFrame("run_started", {
        seq: 1,
        runId: "r_rc2",
        conversationUid: "c_rc2",
        mode: "bi",
        tenantTag: "alpha"
      } as never)
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 2,
        fromPhase: "ingress",
        toPhase: "route",
        reason: "route",
        step: 0,
        timestampMs: 50
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 3,
        fromPhase: "route",
        toPhase: "reconcile",
        reason: "reconcile",
        step: 0,
        timestampMs: 60
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 4,
        fromPhase: "reconcile",
        toPhase: "call_llm",
        reason: "llm",
        step: 1,
        timestampMs: 80
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("phase_changed", {
        seq: 5,
        fromPhase: "call_llm",
        toPhase: "act_tools",
        reason: "tool",
        step: 1,
        timestampMs: 100
      })
    );
    st = reduceTurnFrame(
      st,
      makeFrame("run_started", {
        seq: 6,
        runId: "r_rc2",
        conversationUid: "c_rc2",
        mode: "bi",
        resumedFromSeq: 5,
        region: "cn-east"
      } as never)
    );
    expect(st.phase).toBe("act_tools");
    expect(st.transitions).toHaveLength(4);
    expect(st.runStartedExtra).toEqual({ tenantTag: "alpha", region: "cn-east" });

    // 空态收到 chart 帧应切到 streaming
    const idleChart = reduceTurnFrame(
      createInitialTurnState(),
      makeFrame("chart", {
        seq: 1,
        chartId: "ch1",
        chartType: "bar",
        title: "柱图",
        option: {}
      })
    );
    expect(idleChart.status).toBe("streaming");

    // 已落定终态后收到迟到同 runId 的 run_started 应保持终态，不回退 streaming
    const finished = reduceTurnFrame(
      st,
      makeFrame("done", { seq: 7, finishReason: "stop", usage: {} })
    );
    const lateStarted = reduceTurnFrame(
      finished,
      makeFrame("run_started", { seq: 8, runId: "r_rc2", conversationUid: "c_rc2", mode: "bi" })
    );
    expect(lateStarted.status).toBe("completed");
    expect(lateStarted.phase).toBe("done");
  });

  it("ACTIVE_TASK_STATUSES 导出且 setLiveOverride/clearLiveOverride 联动轮询启停", async () => {
    vi.useFakeTimers();
    try {
      const { ACTIVE_TASK_STATUSES, TaskBoardController } = await import(
        "../packages/agent-state/src/index.js"
      );
      expect(ACTIVE_TASK_STATUSES.has("queued")).toBe(true);
      expect(ACTIVE_TASK_STATUSES.has("running")).toBe(true);
      expect(ACTIVE_TASK_STATUSES.has("succeeded")).toBe(false);

      let listCalls = 0;
      const client = {
        listTasks: async () => {
          listCalls += 1;
          return [
            {
              taskUid: "t_ov",
              taskType: "pdf",
              title: "覆盖测试",
              status: "running",
              progressPct: 30
            }
          ];
        }
      } as unknown as AgentClient;

      const board = new TaskBoardController();
      await board.refresh(client);
      expect(listCalls).toBe(1);
      board.startAutoRefresh(client, { intervalMs: 200 });
      await vi.advanceTimersByTimeAsync(0);
      const afterStart = listCalls;
      expect(board.getState().activeCount).toBe(1);

      // setLiveOverride 提前覆写为终态应立即停掉周期轮询
      board.setLiveOverride("t_ov", { status: "succeeded", progressPct: 100 });
      expect(board.getState().activeCount).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(listCalls).toBe(afterStart);

      // clearLiveOverride 恢复 running 后应重新唤醒轮询
      board.clearLiveOverride("t_ov");
      expect(board.getState().activeCount).toBe(1);
      await vi.advanceTimersByTimeAsync(220);
      expect(listCalls).toBe(afterStart + 1);
      board.stopAutoRefresh();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ChartArtifactView 扩展元字段在流式归约与脱水/水合全链路对称透传", () => {
    let st = createInitialTurnState();
    st = reduceTurnFrame(
      st,
      makeFrame("chart", {
        seq: 1,
        chartId: "ch_meta",
        chartType: "bar",
        title: "月度营收",
        option: { series: [] },
        caption: "单位：万元",
        theme: "corporate-blue",
        height: 360,
        aspectRatio: "16:9",
        yamlFence: "type: bar",
        metadata: { source: "bi" }
      } as never)
    );
    const view = st.chartsById.ch_meta!;
    expect(view.caption).toBe("单位：万元");
    expect(view.theme).toBe("corporate-blue");
    expect(view.height).toBe(360);
    expect(view.aspectRatio).toBe("16:9");
    expect(view.yamlFence).toBe("type: bar");
    expect(view.metadata).toEqual({ source: "bi" });

    const snap = dehydrateTurnState(st);
    const rehydrated = hydrateTurnState(snap);
    expect(rehydrated.chartsById.ch_meta).toEqual(view);

    // 对齐 markdown-echarts-py 规范类型：height 为 CSS 字符串、aspectRatio 为正数比例、保留 echartsTheme
    const stEcharts = reduceTurnFrame(
      createInitialTurnState(),
      makeFrame("chart", {
        seq: 1,
        chartId: "ch_ec",
        chartType: "line",
        title: "趋势图",
        option: { series: [] },
        echartsTheme: "tidalto-dark",
        height: "360px",
        aspectRatio: 1.6
      } as never)
    );
    const ecView = stEcharts.chartsById.ch_ec!;
    expect(ecView.echartsTheme).toBe("tidalto-dark");
    expect(ecView.height).toBe("360px");
    expect(ecView.aspectRatio).toBe(1.6);
    expect(hydrateTurnState(dehydrateTurnState(stEcharts)).chartsById.ch_ec).toEqual(ecView);

    // 验证 metadata 为数组或 null 时对称过滤（不畸变为 { "0": ... } 或 {}）
    const stInvalidMeta = reduceTurnFrame(
      createInitialTurnState(),
      makeFrame("chart", {
        seq: 1,
        chartId: "ch_arr",
        chartType: "bar",
        title: "畸变",
        option: {},
        metadata: ["bad", "arr"]
      } as never)
    );
    expect(stInvalidMeta.chartsById.ch_arr?.metadata).toBeUndefined();
    const forcedNull = {
      ...stInvalidMeta,
      chartsById: {
        ch_arr: { ...stInvalidMeta.chartsById.ch_arr!, metadata: null as never }
      }
    };
    const snapNull = dehydrateTurnState(forcedNull);
    expect((snapNull.charts[0] as Record<string, unknown>).metadata).toBeUndefined();
  });
});
