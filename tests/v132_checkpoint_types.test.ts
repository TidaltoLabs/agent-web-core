import { describe, expect, it } from "vitest";
import {
  CheckpointAdminClient,
  type CheckpointEvalSummary,
  type EvolveOutcomeSummary,
  type EvolveReplayStats,
  type EvolveRunRecord
} from "../packages/agent-client/src/index.js";

describe("V1.3.2 · EvolveReplayStats 与 CheckpointEvalSummary.candidate 强类型扩展", () => {
  it("支持 EvolveReplayStats 的 camelCase 与 snake_case 双风格字段及扩展键", () => {
    const statsCamel: EvolveReplayStats = {
      hits: 18,
      misses: 2,
      missedTools: ["fetch_quote"],
      realHandlerCalls: 0,
      fixtureEntries: 20,
      recordedCalls: 22,
      skippedCalls: 2,
      totalCalls: 20,
      hitRate: 0.9,
      uniqueTools: ["search_doc", "fetch_quote"],
      offlineOnly: true,
      onMiss: "fail",
      fixtureSha256: "a".repeat(64),
      extraField: "ok"
    };
    const statsSnake: EvolveReplayStats = {
      hits: 15,
      misses: 0,
      missed_tools: [],
      real_handler_calls: 0,
      fixture_entries: 15,
      recorded_calls: 16,
      skipped_calls: 1,
      total_calls: 15,
      hit_rate: 1,
      unique_tools: ["search_doc"],
      offline_only: true,
      on_miss: "warn",
      fixture_sha256: "b".repeat(64)
    };
    const statsNullable: EvolveReplayStats = {
      hits: 0,
      misses: 0,
      hitRate: null,
      hit_rate: null
    };
    const emptyStats: EvolveReplayStats = {};

    expect(statsCamel.missedTools).toEqual(["fetch_quote"]);
    expect(statsCamel.realHandlerCalls).toBe(0);
    expect(statsCamel.hitRate).toBe(0.9);
    expect(statsCamel.offlineOnly).toBe(true);
    expect(statsCamel.onMiss).toBe("fail");
    expect(statsCamel.fixtureSha256).toHaveLength(64);
    expect(statsCamel.extraField).toBe("ok");

    expect(statsSnake.missed_tools).toEqual([]);
    expect(statsSnake.real_handler_calls).toBe(0);
    expect(statsSnake.fixture_entries).toBe(15);
    expect(statsSnake.recorded_calls).toBe(16);
    expect(statsSnake.skipped_calls).toBe(1);
    expect(statsSnake.total_calls).toBe(15);
    expect(statsSnake.hit_rate).toBe(1);
    expect(statsSnake.unique_tools).toEqual(["search_doc"]);
    expect(statsSnake.offline_only).toBe(true);
    expect(statsSnake.on_miss).toBe("warn");
    expect(statsSnake.fixture_sha256).toHaveLength(64);

    expect(statsNullable.hitRate).toBeNull();
    expect(statsNullable.hit_rate).toBeNull();
    expect(Object.keys(emptyStats)).toHaveLength(0);
  });

  it("支持 EvolveOutcomeSummary.replayStats / replay_stats 并向后兼容旧版缺省结构", () => {
    const legacyOutcome: EvolveOutcomeSummary = {
      proposal_id: "prop_legacy",
      dimension: "INV",
      status: "accepted"
    };
    const camelOutcome: EvolveOutcomeSummary = {
      proposalId: "prop_camel",
      dimension: "DOM",
      status: "accepted",
      replayStats: {
        hits: 9,
        misses: 1,
        missedTools: ["sql_query"],
        hitRate: 0.9,
        offlineOnly: false
      }
    };
    const snakeOutcome: EvolveOutcomeSummary = {
      proposal_id: "prop_snake",
      dimension: "INV",
      status: "rejected_gate",
      replay_stats: {
        hits: 4,
        misses: 2,
        missed_tools: ["search_doc", "calc"],
        real_handler_calls: 0,
        hit_rate: 0.6667,
        offline_only: true
      }
    };
    const nullOutcome: EvolveOutcomeSummary = {
      proposalId: "prop_null",
      replayStats: null,
      replay_stats: null
    };

    expect(legacyOutcome.replayStats).toBeUndefined();
    expect(legacyOutcome.replay_stats).toBeUndefined();
    expect(camelOutcome.replayStats?.missedTools).toEqual(["sql_query"]);
    expect(snakeOutcome.replay_stats?.missed_tools).toEqual(["search_doc", "calc"]);
    expect(snakeOutcome.replay_stats?.real_handler_calls).toBe(0);
    expect(nullOutcome.replayStats).toBeNull();
    expect(nullOutcome.replay_stats).toBeNull();
  });

  it("支持 CheckpointEvalSummary.candidate 与顶层 replayStats / replay_stats", () => {
    const summary: CheckpointEvalSummary = {
      diagScore: 0.8,
      regressionScore: 1,
      holdoutScore: null,
      candidate: {
        diag: { name: "diag", pass_rate: 0.8, sample_size: 5, passed_count: 4 },
        regression: { name: "regression", passRate: 1, sampleSize: 8, passedCount: 8 },
        holdout: null,
        tool_error_rate: 0.02
      },
      replayStats: {
        hits: 12,
        misses: 0,
        hitRate: 1,
        offlineOnly: true
      },
      replay_stats: {
        hits: 12,
        misses: 0,
        hit_rate: 1,
        offline_only: true
      }
    };
    const emptyCandidateSummary: CheckpointEvalSummary = {
      candidate: null,
      replayStats: null,
      replay_stats: null
    };

    expect(summary.candidate?.diag?.pass_rate).toBe(0.8);
    expect(summary.candidate?.regression?.passRate).toBe(1);
    expect(summary.candidate?.holdout).toBeNull();
    expect(summary.candidate?.tool_error_rate).toBe(0.02);
    expect(summary.replayStats?.hits).toBe(12);
    expect(summary.replay_stats?.offline_only).toBe(true);
    expect(emptyCandidateSummary.candidate).toBeNull();
    expect(emptyCandidateSummary.replayStats).toBeNull();
    expect(emptyCandidateSummary.replay_stats).toBeNull();
  });

  it("JSON.parse 与 CheckpointAdminClient.listEvolveRunsPage 无损解析 v1.3.2 负载", async () => {
    const rawJson = JSON.stringify([
      {
        evolveRunId: "ev_v132_snake",
        runtimeKey: "rt-1",
        appVersion: "1.3.2",
        stage: "awaiting_review",
        tokensUsed: 1600,
        evalSummary: {
          gatePassed: true,
          candidate: {
            diag: { name: "diag", pass_rate: 0.75, sample_size: 4, passed_count: 3 },
            regression: { name: "regression", pass_rate: 1, sample_size: 6, passed_count: 6 },
            holdout: null
          },
          replay_stats: {
            hits: 10,
            misses: 1,
            missed_tools: ["lookup_sku"],
            real_handler_calls: 0,
            fixture_entries: 11,
            recorded_calls: 12,
            skipped_calls: 1,
            total_calls: 11,
            hit_rate: 0.9091,
            unique_tools: ["lookup_sku", "fetch_price"],
            offline_only: true,
            on_miss: "fail",
            fixture_sha256: "c".repeat(64)
          },
          outcomes: [
            {
              proposal_id: "p_v132_1",
              dimension: "INV",
              status: "accepted",
              replay_stats: {
                hits: 5,
                misses: 0,
                missed_tools: [],
                hit_rate: 1
              }
            }
          ]
        }
      },
      {
        evolveRunId: "ev_v132_camel",
        runtimeKey: "rt-1",
        appVersion: "1.3.2",
        stage: "promoted",
        tokensUsed: 1200,
        evalSummary: {
          candidate: {
            diag: { name: "diag", passRate: 1, sampleSize: 4, passedCount: 4 }
          },
          replayStats: {
            hits: 8,
            misses: 0,
            missedTools: [],
            realHandlerCalls: 0,
            hitRate: 1,
            offlineOnly: true
          },
          outcomes: [
            {
              proposalId: "p_v132_2",
              dimension: "DOM",
              status: "accepted",
              replayStats: {
                hits: 8,
                misses: 0,
                hitRate: null
              }
            }
          ]
        }
      }
    ]);

    const parsed = JSON.parse(rawJson) as EvolveRunRecord[];
    expect(parsed[0]?.evalSummary?.candidate?.diag?.passed_count).toBe(3);
    expect(parsed[0]?.evalSummary?.candidate?.holdout).toBeNull();
    expect(parsed[0]?.evalSummary?.replay_stats?.fixture_sha256).toBe("c".repeat(64));
    expect(parsed[0]?.evalSummary?.outcomes?.[0]?.replay_stats?.hits).toBe(5);
    expect(parsed[1]?.evalSummary?.replayStats?.realHandlerCalls).toBe(0);
    expect(parsed[1]?.evalSummary?.outcomes?.[0]?.replayStats?.hitRate).toBeNull();

    const admin = new CheckpointAdminClient({
      transport: {
        requestJson: async () => {
          throw new Error("listEvolveRunsPage 应走 requestRaw");
        },
        requestRaw: async () =>
          new Response(rawJson, {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Total-Count": "2",
              "X-Has-More": "false"
            }
          })
      }
    });

    const page = await admin.listEvolveRunsPage({ runtimeKey: "rt-1" });
    expect(page.totalCount).toBe(2);
    expect(page.hasMore).toBe(false);
    expect(page.items[0]?.evalSummary?.replay_stats?.missed_tools).toEqual(["lookup_sku"]);
    expect(page.items[1]?.evalSummary?.candidate?.diag?.passRate).toBe(1);
    expect(page.items[1]?.evalSummary?.outcomes?.[0]?.replayStats?.hits).toBe(8);
  });
});
