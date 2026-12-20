import type {
  ArtifactRefBlock,
  CanonicalMessage,
  TurnSnapshot
} from "@tidaltolabs/agent-protocol";
import { hydratePersistedTurn, type PersistedNormalizeOptions } from "./persisted-hydrate.js";
import { isPlainRecord } from "./turn-clone.js";
import { createInitialTurnState, type TurnViewState } from "./turn-reducer.js";

/**
 * 判断异常对象是否为 Fetch / AbortController 产生的 AbortError。
 */
export function isAbortError(err: unknown): boolean {
  return err !== null && typeof err === "object" && "name" in err && err.name === "AbortError";
}

export interface SessionTurnItem {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt?: string | null;
  readonly artifactRefs: readonly ArtifactRefBlock[];
  readonly view: TurnViewState;
}

/**
 * 将持久化 CanonicalMessage 列表无损规范化为统一渲染轮次数组：
 * 若助手消息附带 `metadata.turnSnapshot` 或 `metadata.turn_snapshot`（显式 `camelCase` 优先），
 * 自动通过 `hydratePersistedTurn()` 恢复全部图表、交付物、步骤卡片与挂起 HITL。
 */
export function normalizeConversationTurns(
  messages: readonly CanonicalMessage[],
  options?: PersistedNormalizeOptions
): SessionTurnItem[] {
  const acceptSnakeCase = options?.acceptSnakeCase ?? true;
  const turns: SessionTurnItem[] = [];
  for (let idx = 0; idx < messages.length; idx += 1) {
    const msg = messages[idx]!;
    if (msg.role === "tool" || msg.metadata?.intermediateStep === true) {
      continue;
    }
    const textParts: string[] = [];
    const thinkParts: string[] = [];
    const artifactRefs: ArtifactRefBlock[] = [];
    let hasToolCall = false;
    let hasMedia = false;
    for (const blk of msg.blocks ?? []) {
      if (blk.type === "text") {
        textParts.push(blk.text);
      } else if (blk.type === "thinking") {
        thinkParts.push(blk.thinking);
      } else if (blk.type === "artifact_ref") {
        artifactRefs.push(blk);
      } else if (blk.type === "image") {
        hasMedia = true;
      } else if (blk.type === "tool_call") {
        hasToolCall = true;
      }
    }
    const plainText = textParts.join("").trim();
    const thinkText = thinkParts.join("\n").trim();
    const meta = msg.metadata;
    const rawSnapshot =
      meta && Object.hasOwn(meta, "turnSnapshot") && meta.turnSnapshot !== undefined
        ? meta.turnSnapshot
        : acceptSnakeCase && meta && Object.hasOwn(meta, "turn_snapshot")
          ? meta.turn_snapshot
          : undefined;
    const hasSnapshot = Boolean(msg.role === "assistant" && isPlainRecord(rawSnapshot));
    if (
      msg.role === "assistant" &&
      !hasSnapshot &&
      hasToolCall &&
      plainText.length === 0 &&
      thinkText.length === 0 &&
      artifactRefs.length === 0 &&
      !hasMedia
    ) {
      continue;
    }
    let view: TurnViewState;
    if (hasSnapshot && isPlainRecord(rawSnapshot)) {
      view = hydratePersistedTurn(rawSnapshot as TurnSnapshot | Readonly<Record<string, unknown>>, options);
    } else {
      const base = createInitialTurnState();
      view = {
        ...base,
        status: msg.role === "assistant" ? "completed" : "idle",
        content: plainText,
        cleanContent: plainText,
        thinking: {
          text: thinkText,
          collapsed: thinkText.length > 0,
          autoCollapsed: thinkText.length > 0,
          elapsedMs: 0
        }
      };
    }
    turns.push({
      id: msg.id ?? `msg_${idx}`,
      role: msg.role,
      text: plainText || view.cleanContent || view.content,
      createdAt: msg.createdAt ?? null,
      artifactRefs,
      view
    });
  }
  return turns;
}

/**
 * 从规范化历史轮次列表中提取最后一条非 `idle` 助手轮次的视图状态（无则返 null）。
 */
export function findLatestAssistantTurnView(turns: readonly SessionTurnItem[]): TurnViewState | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const item = turns[i];
    if (item && item.role === "assistant" && item.view.status !== "idle") {
      return item.view;
    }
  }
  return null;
}

/**
 * 依据 HITL 回执生成默认兜底用户文本，支持通过 `defaultLabel` 覆写多语言缺省文案（默认 `"确认提交"`）。
 */
export function resolveHitlFallbackMessage(
  resolution: {
    customInput?: string | null;
    selectedOptionId?: string | null;
    selectedOptionIds?: readonly string[];
    action?: string | null;
  },
  defaultLabel = "确认提交"
): string {
  const selectedText =
    resolution.selectedOptionIds && resolution.selectedOptionIds.length > 0
      ? resolution.selectedOptionIds.join(",")
      : undefined;
  return (
    (resolution.customInput && resolution.customInput.trim()) ||
    resolution.selectedOptionId ||
    selectedText ||
    resolution.action ||
    defaultLabel
  );
}
