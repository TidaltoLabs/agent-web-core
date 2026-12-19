import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  MemorySeqCheckpointStore,
  SessionStorageSeqStore,
  type RunCheckpoint,
  type StorageLike
} from "@tidaltolabs/agent-client";

const DANGEROUS_KEYS = [
  "toString",
  "constructor",
  "valueOf",
  "hasOwnProperty",
  "__proto__"
] as const;

const NORMAL_RUN_IDS = ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"] as const;
const NORMAL_CONV_IDS = ["c1", "c2", "c3", "c4", "c5"] as const;

const ALL_RUN_IDS = [...NORMAL_RUN_IDS, ...DANGEROUS_KEYS] as const;
const ALL_CONV_IDS = [...NORMAL_CONV_IDS, ...DANGEROUS_KEYS] as const;

/**
 * 创建纯内存键值存储模拟器，支持查看底层原始字符串以校验落盘不变量。
 */
function createMockStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    }
  };
}

type Op =
  | { kind: "save"; runId: string; convUid?: string; lastSeq: number; updatedAt: number }
  | { kind: "clearRun"; runId: string }
  | { kind: "clearConv"; convUid: string }
  | { kind: "tick"; deltaMs: number }
  | { kind: "flush" };

const runIdArb = fc.constantFrom(...ALL_RUN_IDS);
const convUidArb = fc.constantFrom(...ALL_CONV_IDS);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant("save" as const),
    runId: runIdArb,
    convUid: fc.option(convUidArb, { nil: undefined }),
    lastSeq: fc.integer({ min: 0, max: 10_000 }),
    updatedAt: fc.integer({ min: 1, max: 1_000_000 })
  }),
  fc.record({
    kind: fc.constant("clearRun" as const),
    runId: runIdArb
  }),
  fc.record({
    kind: fc.constant("clearConv" as const),
    convUid: convUidArb
  }),
  fc.record({
    kind: fc.constant("tick" as const),
    deltaMs: fc.integer({ min: 0, max: 400 })
  }),
  fc.record({
    kind: fc.constant("flush" as const)
  })
);

function buildCheckpoint(runId: string, lastSeq: number, updatedAt: number, convUid?: string): RunCheckpoint {
  return convUid !== undefined
    ? { conversationUid: convUid, runId, lastSeq, updatedAt }
    : { runId, lastSeq, updatedAt };
}

function applyOp(store: MemorySeqCheckpointStore | SessionStorageSeqStore, op: Op, advance: (ms: number) => void): void {
  switch (op.kind) {
    case "save":
      store.saveRunCheckpoint(buildCheckpoint(op.runId, op.lastSeq, op.updatedAt, op.convUid));
      break;
    case "clearRun":
      store.clearRunCheckpoint(op.runId);
      break;
    case "clearConv":
      store.clearConversationRun(op.convUid);
      break;
    case "tick":
      advance(op.deltaMs);
      break;
    case "flush":
      store.flush();
      break;
  }
}

describe("seq-store fast-check 属性模糊测试", () => {
  it("属性 1：多会话/多 runId（含原型链键）交错读写时，直写 lastSeq 单调不减、跨会话隔离且原型链键不被误判 tombstone", () => {
    fc.assert(
      fc.property(
        fc.array(opArb, { minLength: 1, maxLength: 80 }),
        (ops) => {
          let nowMs = 1_000_000;
          const storage = createMockStorage();
          // 使用大 maxEntries 与直写模式，聚焦验证单调性、隔离性与原型链键安全性
          const store = new SessionStorageSeqStore("prop1:", storage, {
            maxEntries: 64,
            ttlMs: 86_400_000,
            writeThrottleMs: 0,
            now: () => nowMs
          });

          const maxSeqByRun = new Map<string, number>();

          for (const op of ops) {
            if (op.kind === "save") {
              const beforeAll = new Map<string, RunCheckpoint | null>();
              for (const cid of ALL_CONV_IDS) {
                beforeAll.set(cid, store.getConversationRun(cid));
              }
              if (op.convUid !== undefined) {
                const prevBound = beforeAll.get(op.convUid);
                // 按契约，同会话写入新 runId 会淘汰该会话绑定的旧 runId
                if (prevBound && prevBound.runId !== op.runId) {
                  maxSeqByRun.delete(prevBound.runId);
                }
              }
              const prevMax = maxSeqByRun.get(op.runId);

              store.saveRunCheckpoint(buildCheckpoint(op.runId, op.lastSeq, op.updatedAt, op.convUid));

              const expectedMinSeq = prevMax !== undefined ? Math.max(prevMax, op.lastSeq) : op.lastSeq;
              maxSeqByRun.set(op.runId, expectedMinSeq);

              // 同 runId 读取必须立即可见，且 lastSeq 严格不低于历史最大值（单调不减）
              const readBack = store.getRunCheckpoint(op.runId);
              expect(readBack).not.toBeNull();
              expect(readBack?.runId).toBe(op.runId);
              expect(readBack?.lastSeq).toBe(expectedMinSeq);

              // 绑定会话后，getConversationRun 必须返回该 runId；未受影响的其他会话不得被串扰
              if (op.convUid !== undefined) {
                const byConv = store.getConversationRun(op.convUid);
                expect(byConv).not.toBeNull();
                expect(byConv?.runId).toBe(op.runId);
                expect(byConv?.lastSeq).toBe(expectedMinSeq);
              }
              for (const cid of ALL_CONV_IDS) {
                if (cid === op.convUid) continue;
                const prev = beforeAll.get(cid);
                const cur = store.getConversationRun(cid);
                // 仅当 prev 恰好绑定了被覆盖的同一 runId 时才可能被解绑或替换
                if (prev && prev.runId !== op.runId) {
                  expect(cur).toEqual(prev);
                }
              }
            } else if (op.kind === "clearRun") {
              store.clearRunCheckpoint(op.runId);
              maxSeqByRun.delete(op.runId);
              expect(store.getRunCheckpoint(op.runId)).toBeNull();
            } else if (op.kind === "clearConv") {
              const boundBefore = store.getConversationRun(op.convUid);
              store.clearConversationRun(op.convUid);
              if (boundBefore) {
                maxSeqByRun.delete(boundBefore.runId);
                expect(store.getRunCheckpoint(boundBefore.runId)).toBeNull();
              }
              expect(store.getConversationRun(op.convUid)).toBeNull();
            } else if (op.kind === "tick") {
              nowMs += op.deltaMs;
            } else {
              store.flush();
            }
          }

          store.dispose();
          // 确保未污染 Object.prototype
          expect(Object.prototype.hasOwnProperty.call(Object.prototype, "lastSeq")).toBe(false);
        }
      ),
      { numRuns: 150 }
    );

    // 显式验证原型链键在节流窗内且远端存在空 tombstones（缺失 *Versions）时不被误判为已删除
    fc.assert(
      fc.property(
        fc.constantFrom(...DANGEROUS_KEYS),
        fc.constantFrom(...DANGEROUS_KEYS),
        fc.integer({ min: 1, max: 5000 }),
        (runId, convUid, seq) => {
          let nowMs = 5_000_000;
          const storage = createMockStorage();
          // 模拟历史旧快照：含无关 tombstone 条目（保留对象序列化）但缺失 tombstoneVersions / convTombstoneVersions
          storage.setItem(
            "proto:state",
            JSON.stringify({
              version: 1,
              entries: [],
              tombstones: { r_other: nowMs },
              convTombstones: { c_other: nowMs }
            })
          );
          const store = new SessionStorageSeqStore("proto:", storage, {
            maxEntries: 64,
            ttlMs: 86_400_000,
            writeThrottleMs: 250,
            now: () => nowMs
          });

          // 首写直落盘
          store.saveRunCheckpoint({ conversationUid: convUid, runId, lastSeq: seq, updatedAt: nowMs });
          // 节流窗内次写进入 pending
          nowMs += 10;
          store.saveRunCheckpoint({ conversationUid: convUid, runId, lastSeq: seq + 1, updatedAt: nowMs });

          // 关键断言：节流窗回查远端 tombstone 时，原型链键不得命中 Object.prototype 导致返回 null
          expect(store.getRunCheckpoint(runId)?.lastSeq).toBe(seq + 1);
          expect(store.getConversationRun(convUid)?.runId).toBe(runId);

          store.flush();
          expect(store.getRunCheckpoint(runId)?.lastSeq).toBe(seq + 1);
          expect(store.getConversationRun(convUid)?.runId).toBe(runId);

          store.dispose();
        }
      ),
      { numRuns: 50 }
    );
  });

  it("属性 2：任意合法操作序列 flush 后重建 SessionStorageSeqStore 实例，读回状态 100% 等价", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 16 }),
        fc.constantFrom(0, 250),
        fc.array(opArb, { minLength: 1, maxLength: 80 }),
        (maxEntries, writeThrottleMs, ops) => {
          let nowMs = 2_000_000;
          const storage = createMockStorage();
          const storeA = new SessionStorageSeqStore("prop2:", storage, {
            maxEntries,
            ttlMs: 86_400_000,
            writeThrottleMs,
            now: () => nowMs
          });

          for (const op of ops) {
            applyOp(storeA, op, (ms) => {
              nowMs += ms;
            });
          }
          storeA.flush();

          // 模拟页面刷新：基于相同 Storage 与相同时间重建新实例
          const storeB = new SessionStorageSeqStore("prop2:", storage, {
            maxEntries,
            ttlMs: 86_400_000,
            writeThrottleMs,
            now: () => nowMs
          });

          for (const rid of ALL_RUN_IDS) {
            expect(storeB.getRunCheckpoint(rid)).toEqual(storeA.getRunCheckpoint(rid));
          }
          for (const cid of ALL_CONV_IDS) {
            expect(storeB.getConversationRun(cid)).toEqual(storeA.getConversationRun(cid));
          }

          storeA.dispose();
          storeB.dispose();
        }
      ),
      { numRuns: 150 }
    );
  });

  it("属性 3：任意损坏/截断/非 JSON 字符串写入 Storage 后加载零未捕获异常，平滑降级且后续写入可恢复", () => {
    const validSample = JSON.stringify({
      version: 3,
      entries: [{ conversationUid: "c1", runId: "r1", lastSeq: 9, updatedAt: 100, savedAt: 100, version: 3 }],
      tombstones: { r_old: 90 },
      tombstoneVersions: { r_old: 2 }
    });

    const malformedPayloadArb = fc.oneof(
      fc.string(),
      fc.integer({ min: 0, max: validSample.length - 1 }).map((len) => validSample.slice(0, len)),
      fc.constantFrom(
        "null",
        "true",
        "123",
        '"plain-string"',
        "[]",
        "{}",
        '{"version":"nan","entries":"nope"}',
        '{"version":1,"entries":null}',
        '{"version":1,"entries":[null,false,1,"x",{"runId":123,"lastSeq":1,"updatedAt":1}]}',
        '{"version":1,"entries":[],"tombstones":null,"convTombstones":123,"tombstoneVersions":"bad","convTombstoneVersions":[]}',
        '{"version":1,"entries":[],"tombstones":{"__proto__":100,"toString":"bad"},"tombstoneVersions":{"__proto__":1}}'
      )
    );

    fc.assert(
      fc.property(malformedPayloadArb, fc.integer({ min: 1, max: 9999 }), (raw, nextSeq) => {
        let nowMs = 3_000_000;
        const storage = createMockStorage();
        storage.setItem("prop3:state", raw);

        const store = new SessionStorageSeqStore("prop3:", storage, {
          maxEntries: 16,
          ttlMs: 86_400_000,
          writeThrottleMs: 0,
          now: () => nowMs
        });

        // 任意损坏数据下读取均不得抛出未捕获异常
        expect(() => store.getRunCheckpoint("r1")).not.toThrow();
        expect(() => store.getConversationRun("c1")).not.toThrow();
        expect(() => store.getRunCheckpoint("toString")).not.toThrow();
        expect(() => store.getRunCheckpoint("__proto__")).not.toThrow();

        // 若原始载荷非包含有效 entries 数组的 JSON 对象，则应降级返回 null
        let isValidEntriesShape = false;
        try {
          const parsed = JSON.parse(raw) as unknown;
          isValidEntriesShape =
            Boolean(parsed) &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            Array.isArray((parsed as { entries?: unknown }).entries);
        } catch {
          isValidEntriesShape = false;
        }
        if (!isValidEntriesShape) {
          expect(store.getRunCheckpoint("r1")).toBeNull();
          expect(store.getConversationRun("c1")).toBeNull();
        }

        // 降级后继续写入必须正常恢复持久化能力
        nowMs += 10;
        expect(() =>
          store.saveRunCheckpoint({ conversationUid: "c_ok", runId: "r_ok", lastSeq: nextSeq, updatedAt: nowMs })
        ).not.toThrow();
        store.flush();

        const reloaded = new SessionStorageSeqStore("prop3:", storage, {
          maxEntries: 16,
          ttlMs: 86_400_000,
          writeThrottleMs: 0,
          now: () => nowMs
        });
        expect(reloaded.getRunCheckpoint("r_ok")?.lastSeq).toBe(nextSeq);
        expect(reloaded.getConversationRun("c_ok")?.runId).toBe("r_ok");

        store.dispose();
        reloaded.dispose();
      }),
      { numRuns: 200 }
    );
  });

  it("属性 4：超容量 LRU 淘汰不超过 maxEntries，tombstone 数量与删除语义（含同毫秒重建）一致", () => {
    const manyRunIdArb = fc.oneof(
      fc.constantFrom(...DANGEROUS_KEYS),
      fc.integer({ min: 0, max: 35 }).map((i) => `run_${i}`)
    );
    const manyConvIdArb = fc.oneof(
      fc.constantFrom(...DANGEROUS_KEYS),
      fc.integer({ min: 0, max: 20 }).map((i) => `conv_${i}`)
    );
    const lruOpArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("save" as const),
        runId: manyRunIdArb,
        convUid: fc.option(manyConvIdArb, { nil: undefined }),
        lastSeq: fc.integer({ min: 1, max: 1000 }),
        updatedAt: fc.integer({ min: 1, max: 10_000 })
      }),
      fc.record({ kind: fc.constant("clearRun" as const), runId: manyRunIdArb }),
      fc.record({ kind: fc.constant("clearConv" as const), convUid: manyConvIdArb }),
      fc.record({ kind: fc.constant("tick" as const), deltaMs: fc.integer({ min: 0, max: 300 }) }),
      fc.record({ kind: fc.constant("flush" as const) })
    );

    const allManyRunIds = [...DANGEROUS_KEYS, ...Array.from({ length: 36 }, (_, i) => `run_${i}`)];

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.array(lruOpArb, { minLength: 10, maxLength: 120 }),
        (maxEntries, ops) => {
          let nowMs = 4_000_000;
          const memStore = new MemorySeqCheckpointStore({ maxEntries, ttlMs: 86_400_000, now: () => nowMs });
          const storage = createMockStorage();
          const sesStore = new SessionStorageSeqStore("prop4:", storage, {
            maxEntries,
            ttlMs: 86_400_000,
            writeThrottleMs: 0,
            now: () => nowMs
          });

          for (const op of ops) {
            applyOp(memStore, op, () => {});
            applyOp(sesStore, op, (ms) => {
              nowMs += ms;
            });

            // 内存存储存活条数永不超过容量上限
            let memAlive = 0;
            for (const rid of allManyRunIds) {
              if (memStore.getRunCheckpoint(rid) !== null) memAlive += 1;
            }
            expect(memAlive).toBeLessThanOrEqual(maxEntries);

            // 持久化快照条数与 tombstone 数量、版本键子集不变量
            const raw = storage.getItem("prop4:state");
            if (raw) {
              const snap = JSON.parse(raw) as {
                entries: unknown[];
                tombstones?: Record<string, number>;
                tombstoneVersions?: Record<string, number>;
                convTombstones?: Record<string, number>;
                convTombstoneVersions?: Record<string, number>;
              };
              expect(snap.entries.length).toBeLessThanOrEqual(maxEntries);
              const runTsKeys = Object.keys(snap.tombstones ?? {});
              const runVerKeys = Object.keys(snap.tombstoneVersions ?? {});
              const convTsKeys = Object.keys(snap.convTombstones ?? {});
              const convVerKeys = Object.keys(snap.convTombstoneVersions ?? {});
              expect(runTsKeys.length).toBeLessThanOrEqual(128);
              expect(convTsKeys.length).toBeLessThanOrEqual(128);
              for (const k of runVerKeys) {
                expect(Object.hasOwn(snap.tombstones ?? {}, k)).toBe(true);
              }
              for (const k of convVerKeys) {
                expect(Object.hasOwn(snap.convTombstones ?? {}, k)).toBe(true);
              }
            }
          }

          memStore.dispose();
          sesStore.dispose();
        }
      ),
      { numRuns: 100 }
    );

    // 双 Tab 节流窗删除与同毫秒重建不变量（含原型链键）
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_RUN_IDS),
        fc.constantFrom(...ALL_CONV_IDS),
        fc.integer({ min: 0, max: 100 }),
        fc.boolean(),
        (runId, convUid, delayBeforeDeleteMs, deleteByConv) => {
          let nowMs = 8_000_000;
          const shared = createMockStorage();
          const tabA = new SessionStorageSeqStore("tab:", shared, { writeThrottleMs: 250, now: () => nowMs });
          const tabB = new SessionStorageSeqStore("tab:", shared, { writeThrottleMs: 250, now: () => nowMs });

          // Tab A 首写落盘 + 节流窗内次写进 pending
          tabA.saveRunCheckpoint({ conversationUid: convUid, runId, lastSeq: 1, updatedAt: nowMs });
          nowMs += 10;
          tabA.saveRunCheckpoint({ conversationUid: convUid, runId, lastSeq: 2, updatedAt: nowMs });

          // Tab B 在节流窗内删除（含 delayBeforeDeleteMs === 0 同毫秒删除）
          nowMs += delayBeforeDeleteMs;
          if (deleteByConv) {
            tabB.clearConversationRun(convUid);
          } else {
            tabB.clearRunCheckpoint(runId);
          }

          // 删除后 Tab A 读取与 flush 均不得复活旧记录
          expect(tabA.getRunCheckpoint(runId)).toBeNull();
          expect(tabA.getConversationRun(convUid)).toBeNull();
          tabA.flush();
          expect(tabA.getRunCheckpoint(runId)).toBeNull();
          expect(tabB.getRunCheckpoint(runId)).toBeNull();

          // 删除后同毫秒重建合法新记录，不得被旧 tombstone 误杀
          tabA.saveRunCheckpoint({ conversationUid: convUid, runId, lastSeq: 99, updatedAt: nowMs });
          expect(tabA.getRunCheckpoint(runId)?.lastSeq).toBe(99);
          expect(tabA.getConversationRun(convUid)?.runId).toBe(runId);
          expect(tabB.getRunCheckpoint(runId)?.lastSeq).toBe(99);

          tabA.dispose();
          tabB.dispose();
        }
      ),
      { numRuns: 100 }
    );
  });
});
