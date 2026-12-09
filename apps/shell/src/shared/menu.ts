export const MENU_CHANNEL = "mars-shell:desktop-menu";

export const MENU_ACTIONS = [
  "open-project",
  "open-demo",
  "open-verification-example",
  "setup-verification",
  "model-settings",
  "close-window",
  "undo",
  "redo",
  "cut",
  "copy",
  "paste",
  "select-all",
  "replay-intro",
] as const;
export type MenuAction = (typeof MENU_ACTIONS)[number];

export type MenuApi = {
  act(action: MenuAction): Promise<unknown>;
};

export function isMenuAction(action: unknown): action is MenuAction {
  return (
    typeof action === "string" &&
    (MENU_ACTIONS as readonly string[]).includes(action)
  );
}
