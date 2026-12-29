import {
  TERMINAL_TURN_PHASES,
  extractArtifactPlaceholders,
  extractChartPlaceholders,
  stripDanglingArtifactPlaceholders,
  stripDanglingChartPlaceholders,
  type ArtifactPlaceholder,
  type CustomArtifactPayload,
  type TurnPhase
} from "@tidaltolabs/agent-protocol";
import { deepClone, isPlainRecord } from "./turn-clone.js";
import type {
  ChartArtifactView,
  CheckpointProvenanceFields,
  CustomArtifactView,
  StepCardView,
  ThinkingView,
  TurnPhaseStatus,
  TurnViewState
} from "./turn-types.js";

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readProvenanceString(
  src: Readonly<Record<string, unknown>> | null | undefined,
  camelKey: "runtimeKey" | "checkpointId" | "checkpointSha",
  snakeKey: "runtime_key" | "checkpoint_id" | "checkpoint_sha",
  acceptSnakeCase: boolean
): string | undefined {
  if (!src) {
    return undefined;
  }
  const camelVal = Object.hasOwn(src, camelKey) ? src[camelKey] : undefined;
  if (isNonBlankString(camelVal)) {
    return camelVal;
  }
  if (acceptSnakeCase) {
    const snakeVal = Object.hasOwn(src, snakeKey) ? src[snakeKey] : undefined;
    if (isNonBlankString(snakeVal)) {
      return snakeVal;
    }
  }
  return undefined;
}

/**
 * 按优先级从同一来源对象整体锁定可选 Checkpoint 溯源三字段（Pin-on-Ingress）：
 * - 仅接受非空白字符串（忽略 `""` 与纯空白，避免阻断后续合法来源）；
 * - 命中首个包含任一合法溯源字段的来源对象后即整体返回，防止跨帧/跨来源逐字段拼接出撕裂元组；
 * - 未命中任何合法字符串时返回空对象，绝不写入 `null`/`undefined` 键，确保与 v1.2.0 字节级零 diff。
 */
export function pickCheckpointProvenance(
  sources: ReadonlyArray<Readonly<Record<string, unknown>> | CheckpointProvenanceFields | null | undefined>,
  acceptSnakeCase = false
): CheckpointProvenanceFields {
  for (const src of sources) {
    const rec = src as Readonly<Record<string, unknown>> | null | undefined;
    const runtimeKey = readProvenanceString(rec, "runtimeKey", "runtime_key", acceptSnakeCase);
    const checkpointId = readProvenanceString(rec, "checkpointId", "checkpoint_id", acceptSnakeCase);
    const checkpointSha = readProvenanceString(rec, "checkpointSha", "checkpoint_sha", acceptSnakeCase);
    if (runtimeKey !== undefined || checkpointId !== undefined || checkpointSha !== undefined) {
      const out: { runtimeKey?: string; checkpointId?: string; checkpointSha?: string } = {};
      if (runtimeKey !== undefined) {
        out.runtimeKey = runtimeKey;
      }
      if (checkpointId !== undefined) {
        out.checkpointId = checkpointId;
      }
      if (checkpointSha !== undefined) {
        out.checkpointSha = checkpointSha;
      }
      return out;
    }
  }
  return {};
}

/**
 * 判断状态机是否已落定终态阶段（`done`/`failed`/`cancelled`/`parked_hitl`）。
 */
export function isTerminalPhase(phase: TurnPhase | null | undefined): phase is TurnPhase {
  return phase !== null && phase !== undefined && TERMINAL_TURN_PHASES.has(phase);
}

/**
 * 判断视图状态是否已处于终态（含终态 phase 或已由 `done`/`error` 落定的终态 status）。
 */
export function isTerminalTurnState(state: Pick<TurnViewState, "phase" | "status">): boolean {
  if (isTerminalPhase(state.phase)) {
    return true;
  }
  return (
    state.status === "completed" ||
    state.status === "refused" ||
    state.status === "cancelled" ||
    state.status === "error"
  );
}

/**
 * 将快照 status 与既定终态 phase 严格对齐，与 Python `_align_status_with_terminal_phase` 同源。
 */
export function alignStatusWithTerminalPhase(
  phase: TurnPhase,
  currentStatus: TurnPhaseStatus,
  finishReason?: string | null
): TurnPhaseStatus {
  if (phase === "failed") {
    return "error";
  }
  if (phase === "cancelled") {
    return "cancelled";
  }
  if (phase === "parked_hitl") {
    return "awaiting_hitl";
  }
  if (finishReason === "refused" || currentStatus === "refused") {
    return "refused";
  }
  return "completed";
}

function defineOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

/**
 * 按 `replace`/`merge`/`append` 三种语义合并自定义交付物（自有属性赋值防原型污染）。
 */
export function mergeCustomArtifactView(
  existing: CustomArtifactView | undefined,
  payload: CustomArtifactPayload
): CustomArtifactView {
  const incomingData = isPlainRecord(payload.data) ? deepClone(payload.data) : {};
  const incomingMeta = isPlainRecord(payload.metadata) ? deepClone(payload.metadata) : {};
  const baseMeta = existing?.metadata ? deepClone(existing.metadata) : {};
  if (!existing || payload.mode === "replace") {
    return {
      artifactId: payload.artifactId,
      artifactType: payload.artifactType,
      title: payload.title || existing?.title || "",
      data: incomingData,
      schemaVersion: payload.schemaVersion ?? existing?.schemaVersion ?? null,
      metadata: { ...baseMeta, ...incomingMeta }
    };
  }

  const nextData: Record<string, unknown> = deepClone(existing.data);
  if (payload.mode === "merge") {
    for (const [k, v] of Object.entries(incomingData)) {
      defineOwnProperty(nextData, k, v);
    }
  } else if (payload.mode === "append") {
    for (const [k, v] of Object.entries(incomingData)) {
      const hasOwn = Object.prototype.hasOwnProperty.call(nextData, k);
      const prevVal = hasOwn ? nextData[k] : undefined;
      if (Array.isArray(prevVal) && Array.isArray(v)) {
        defineOwnProperty(nextData, k, [...prevVal, ...v]);
      } else if (typeof prevVal === "string" && typeof v === "string") {
        defineOwnProperty(nextData, k, prevVal + v);
      } else {
        defineOwnProperty(nextData, k, v);
      }
    }
  }

  return {
    artifactId: payload.artifactId,
    artifactType: payload.artifactType || existing.artifactType,
    title: payload.title || existing.title,
    data: nextData,
    schemaVersion: payload.schemaVersion ?? existing.schemaVersion ?? null,
    metadata: { ...baseMeta, ...incomingMeta }
  };
}

function collectValidArtifactKeys(byId: Readonly<Record<string, CustomArtifactView>>): Set<string> {
  const keys = new Set<string>();
  for (const art of Object.values(byId)) {
    keys.add(art.artifactId);
    keys.add(`${art.artifactType}:${art.artifactId}`);
  }
  return keys;
}

/**
 * 清理正文中的悬空图表与自定义交付物占位符，并重新提取有效占位符清单（供内部与 TurnController 共用）。
 */
export function cleanDanglingContent(
  content: string,
  chartsById: Readonly<Record<string, ChartArtifactView>>,
  customArtifactsById: Readonly<Record<string, CustomArtifactView>>
): {
  cleanContent: string;
  chartPlaceholders: readonly string[];
  artifactPlaceholders: readonly ArtifactPlaceholder[];
} {
  const knownChartIds = Object.keys(chartsById);
  const validArtifactKeys = collectValidArtifactKeys(customArtifactsById);
  const withoutDeadCharts = stripDanglingChartPlaceholders(content, knownChartIds);
  const cleanContent = stripDanglingArtifactPlaceholders(withoutDeadCharts, validArtifactKeys);
  return {
    cleanContent,
    chartPlaceholders: extractChartPlaceholders(cleanContent),
    artifactPlaceholders: extractArtifactPlaceholders(cleanContent)
  };
}

/**
 * 若存在尚未自动收起的思考内容，将其置为已折叠终态（供内部与 TurnController 共用）。
 */
export function autoCollapseThinking(thinking: ThinkingView): ThinkingView {
  return thinking.text.length > 0 && !thinking.autoCollapsed
    ? { ...thinking, collapsed: true, autoCollapsed: true }
    : thinking;
}

/**
 * 将仍处于 `running` 态的主/子步骤统一收敛为指定终态并将 `ok` 置为 `false`（供内部与 TurnController 共用）。
 */
export function finalizeRunningSteps(
  steps: readonly StepCardView[],
  terminalStatus: "warn" | "error"
): readonly StepCardView[] {
  let changed = false;
  const next = steps.map((step) => {
    let subChanged = false;
    const nextSubs = step.subagentSteps.map((sub) => {
      if (sub.status !== "running") {
        return sub;
      }
      subChanged = true;
      return {
        ...sub,
        status: terminalStatus,
        ok: false
      };
    });
    if (step.status !== "running" && !subChanged) {
      return step;
    }
    changed = true;
    return {
      ...step,
      status: step.status === "running" ? terminalStatus : step.status,
      ok: step.status === "running" ? false : step.ok,
      subagentSteps: subChanged ? nextSubs : step.subagentSteps
    };
  });
  return changed ? next : steps;
}

/**
 * 仅当正文包含占位符前缀且新增量含闭合 `]` 时才触发正则重扫，避免长文本 O(N^2)。
 */
export function shouldRescanPlaceholders(content: string, delta: string): boolean {
  return content.includes("[[") && delta.includes("]");
}
