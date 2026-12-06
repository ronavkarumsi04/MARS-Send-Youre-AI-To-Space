import type { GenUIAction } from "./registry";

export type GenUIInteraction = { messageIndex: number; action: GenUIAction };

export const actionLabels: Record<GenUIAction["event"], string> = {
  choose: "Choice sent",
  select: "Row selected",
  submit: "Parameters submitted",
  accept: "Approved",
  reject: "Rejected",
};

export function completedActions(
  messages: readonly { interaction?: GenUIInteraction | undefined }[],
) {
  const completed = new Map<number, GenUIAction[]>();
  for (const { interaction } of messages) {
    if (!interaction) continue;
    const { messageIndex, action } = interaction;
    const actions = completed.get(messageIndex);
    if (actions) actions.push(action);
    else completed.set(messageIndex, [action]);
  }
  return completed;
}

export function bindGenUIActions(
  messageIndex: number,
  dispatch?: (interaction: GenUIInteraction) => void,
) {
  return dispatch
    ? (action: GenUIAction) => dispatch({ messageIndex, action })
    : undefined;
}
