import type { AssistantSession } from "../shared/assistant";
import type { CardControls, CardDraft } from "./components";
import type { GenUIAction } from "./registry";

export type Interaction = { messageIndex: number; action: GenUIAction };
export const actionText = (i: Interaction) =>
  JSON.stringify({
    type: "gen-ui.action",
    messageIndex: i.messageIndex,
    ...i.action,
  });
export function describeAction({ action }: Interaction) {
  switch (action.event) {
    case "choose":
      return "Chose " + action.payload.id;
    case "selectRow":
      return "Selected row " + (action.payload.rowIndex + 1);
    case "submit":
      return "Submitted parameters";
    case "accept":
      return "Approved the diff preview";
    case "reject":
      return "Rejected the diff preview";
  }
}
export function indexGenUIActions(messages: AssistantSession["messages"]) {
  const saved = new Map<string, GenUIAction>();
  for (const m of messages) {
    if (m.role !== "user" || !m.interaction) continue;
    saved.set(
      `${m.interaction.messageIndex}:${m.interaction.action.componentId}`,
      m.interaction.action,
    );
  }
  return saved;
}
export function useGenUIActions(
  messages: AssistantSession["messages"],
  messageIndex: number,
  disabledReason: string | undefined,
  drafts: Map<string, CardDraft>,
  send: (i: Interaction) => void,
  savedActions?: ReadonlyMap<string, GenUIAction>,
) {
  return (id: string): CardControls => {
    const key = messageIndex + ":" + id;
    const draft = drafts.get(key) ?? {};
    drafts.set(key, draft);
    const saved = savedActions
      ? savedActions.get(key)
      : messages.findLast(
          (m) =>
            m.role === "user" &&
            m.interaction?.messageIndex === messageIndex &&
            m.interaction.action.componentId === id,
        )?.interaction?.action;
    return {
      disabled: Boolean(disabledReason),
      disabledReason,
      draft,
      saved,
      onDispatchAction: (action) => send({ messageIndex, action }),
    };
  };
}
