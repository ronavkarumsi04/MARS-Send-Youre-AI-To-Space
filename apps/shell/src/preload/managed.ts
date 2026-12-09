import "./preload";
import { contextBridge, ipcRenderer } from "electron";
import {
  type DesktopExtensions,
  EXTENSION_CHANNEL,
  EXTENSIONS_CHANGED,
} from "../runtime/extension-catalog";
import { isMenuAction, MENU_CHANNEL, type MenuApi } from "../shared/menu";
import {
  HELP_REPLAY,
  HELP_SAMPLE,
  INTRO_CLAIM,
  INTRO_PRESENT,
  INTRO_SEEN,
  type WelcomeApi,
} from "../shared/welcome";

function subscribe(channel: string, callback: () => void) {
  const notify = () => callback();
  ipcRenderer.on(channel, notify);
  return () => {
    ipcRenderer.removeListener(channel, notify);
  };
}

contextBridge.exposeInMainWorld(
  "marsWelcome",
  Object.freeze({
    claim: () => ipcRenderer.invoke(INTRO_CLAIM),
    present: () => ipcRenderer.invoke(INTRO_PRESENT),
    finish: () => ipcRenderer.invoke(INTRO_SEEN),
    onReplay: (run) => subscribe(HELP_REPLAY, run),
    onSample: (open) => subscribe(HELP_SAMPLE, open),
  } satisfies WelcomeApi),
);

// macOS keeps the native system menu bar; elsewhere the renderer draws the
// themed in-app menu bar and sends actions here.
if (process.platform !== "darwin")
  contextBridge.exposeInMainWorld(
    "marsMenu",
    Object.freeze({
      act: (action: string) =>
        isMenuAction(action)
          ? ipcRenderer.invoke(MENU_CHANNEL, action)
          : Promise.resolve(),
    } satisfies MenuApi),
  );

contextBridge.exposeInMainWorld(
  "marsExtensions",
  Object.freeze({
    onChanged: (refresh: () => void) => {
      const notify = () => refresh();
      ipcRenderer.on(EXTENSIONS_CHANGED, notify);
      return () => {
        ipcRenderer.removeListener(EXTENSIONS_CHANGED, notify);
      };
    },
    list: () => ipcRenderer.invoke(EXTENSION_CHANNEL, { action: "list" }),
    install: (id: string) =>
      ipcRenderer.invoke(EXTENSION_CHANNEL, { action: "install", id }),
    remove: (id: string) =>
      ipcRenderer.invoke(EXTENSION_CHANNEL, { action: "remove", id }),
  } satisfies DesktopExtensions),
);
