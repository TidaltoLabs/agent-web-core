import type {
  ConversationDetailParams,
  ConversationDetailResponse
} from "@tidaltolabs/agent-client";
import type { ConversationSessionClientPort } from "./client-ports.js";
import type { SessionTurnItem } from "./conversation-hydrate.js";
import { isNotFoundHttpError } from "./conversation-session-types.js";
import type { TurnViewState } from "./turn-reducer.js";

/**
 * 在 `batchFrames` 挂起窗口内，严禁用落后的 `turnState` 整对象覆写影子状态，
 * 仅增量同步 UI 折叠字段（`thinking.collapsed`、`thinking.autoCollapsed` 与 `steps[].expanded`）。
 */
export function syncShadowAheadUiFields(
  shadow: TurnViewState,
  turnState: TurnViewState
): TurnViewState {
  const stepExpandedMap = new Map<string, boolean>();
  for (const s of turnState.steps) {
    stepExpandedMap.set(s.stepId, s.expanded);
  }
  let stepsChanged = false;
  const nextSteps = shadow.steps.map((s) => {
    const exp = stepExpandedMap.get(s.stepId);
    if (exp !== undefined && exp !== s.expanded) {
      stepsChanged = true;
      return { ...s, expanded: exp };
    }
    return s;
  });
  return {
    ...shadow,
    thinking: {
      ...shadow.thinking,
      collapsed: turnState.thinking.collapsed,
      autoCollapsed: turnState.thinking.autoCollapsed
    },
    steps: stepsChanged ? nextSteps : shadow.steps
  };
}

/**
 * 判断当前 `activeTurn` 是否存在可供本地轮次列表保留的实质内容。
 */
export function hasVisibleTurnContent(activeTurn: TurnViewState): boolean {
  return (
    activeTurn.cleanContent.trim().length > 0 ||
    activeTurn.content.trim().length > 0 ||
    activeTurn.thinking.text.trim().length > 0 ||
    Object.keys(activeTurn.chartsById).length > 0 ||
    activeTurn.customArtifacts.length > 0 ||
    activeTurn.evidenceTables.length > 0 ||
    activeTurn.pendingHitl !== null
  );
}

/**
 * 在无表模式或详情端点返回 404 时，按需将已完成的流式 `activeTurn` 追加到本地轮次数组（幂等防重）。
 */
export function appendLocalAssistantTurnIfNeeded(
  turns: readonly SessionTurnItem[],
  activeTurn: TurnViewState
): readonly SessionTurnItem[] {
  const shouldAppend =
    activeTurn.status !== "idle" &&
    activeTurn.status !== "streaming" &&
    hasVisibleTurnContent(activeTurn);
  if (!shouldAppend) {
    return turns;
  }
  const turnId = activeTurn.runId
    ? `local_assistant_${activeTurn.runId}`
    : `local_assistant_${Date.now()}_${turns.length}`;
  const alreadyAppended = turns.some(
    (t) =>
      t.role === "assistant" &&
      ((activeTurn.runId !== null && t.view.runId === activeTurn.runId) || t.id === turnId)
  );
  if (alreadyAppended) {
    return turns;
  }
  return [
    ...turns,
    {
      id: turnId,
      role: "assistant" as const,
      text: activeTurn.cleanContent || activeTurn.content,
      artifactRefs: [],
      view: activeTurn
    }
  ];
}

/**
 * 拉取会话详情并对 404 Not Found 做统一优雅降级（返回 `null` 表示应保留本地流式归约态）。
 */
export async function fetchDetailOrFallbackOnNotFound(
  client: Pick<ConversationSessionClientPort, "getConversationDetail">,
  conversationUid: string,
  params?: ConversationDetailParams
): Promise<ConversationDetailResponse | null> {
  try {
    return await client.getConversationDetail(conversationUid, params);
  } catch (err) {
    if (isNotFoundHttpError(err)) {
      return null;
    }
    throw err;
  }
}
