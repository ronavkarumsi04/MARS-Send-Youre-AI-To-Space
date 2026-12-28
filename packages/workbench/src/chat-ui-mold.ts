import {
  type ChatUiMoldRecord,
  type ChatUiMoldScopeKind,
  isDefaultChatUiMold,
  PROTECTED_CHAT_UI_SURFACES,
  type Task,
} from "@mars/contracts";
import type { ChatUiMoldToolResult, RuntimeChatUiMold } from "@mars/execution";
import type { DurableTaskStore } from "@mars/tasks";
import { internalContext } from "./host-shared";
import { WorkbenchError } from "./server";

function toolResult(record: ChatUiMoldRecord): ChatUiMoldToolResult {
  const { scope_kind, scope_id, current, history, revision } = record;
  return {
    scope_kind,
    scope_id,
    state: current,
    preset: current.preset,
    is_default: isDefaultChatUiMold(current),
    can_undo: history.length > 0,
    revision,
    protected_surfaces: PROTECTED_CHAT_UI_SURFACES,
  };
}

export function chatUiMoldTools({
  parent,
  store,
}: {
  parent: Task;
  store: DurableTaskStore;
}): RuntimeChatUiMold {
  const context = () => internalContext(parent.scope);
  const scopeId = (scope: ChatUiMoldScopeKind): string => {
    if (scope === "session") return parent.session_id;
    if (parent.created_by_kind !== "bot" || !parent.created_by_bot_id)
      throw new WorkbenchError("forbidden");
    return parent.created_by_bot_id;
  };
  return {
    async get(scope = "session") {
      return toolResult(
        await store.getChatUiMold(context(), scope, scopeId(scope)),
      );
    },
    async apply({ scope = "session", ...patch }) {
      return toolResult(
        await store.updateChatUiMold(
          context(),
          scope,
          scopeId(scope),
          patch,
          "agent",
        ),
      );
    },
    async undo(scope = "session") {
      return toolResult(
        await store.undoChatUiMold(context(), scope, scopeId(scope)),
      );
    },
    async reset(scope = "session") {
      return toolResult(
        await store.resetChatUiMold(context(), scope, scopeId(scope), "agent"),
      );
    },
  };
}
