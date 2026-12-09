import { contextBridge, ipcRenderer } from "electron";
import {
  DESKTOP_MODEL_CHANNEL,
  type DesktopModelSettings,
} from "../shared/desktop-model";

contextBridge.exposeInMainWorld(
  "marsModelSettings",
  Object.freeze({
    hasKey: (providerId) =>
      ipcRenderer.invoke(`${DESKTOP_MODEL_CHANNEL}:has-key`, providerId),
    setKey: (key, providerId) =>
      ipcRenderer.invoke(DESKTOP_MODEL_CHANNEL, key, providerId),
    openKeyPage: (providerId) =>
      ipcRenderer.invoke(`${DESKTOP_MODEL_CHANNEL}:key-page`, providerId),
    listProviders: () => ipcRenderer.invoke(`${DESKTOP_MODEL_CHANNEL}:list`),
    setActiveChatProvider: (providerId) =>
      ipcRenderer.invoke(`${DESKTOP_MODEL_CHANNEL}:set-active`, providerId),
    addCustomProvider: (input) =>
      ipcRenderer.invoke(`${DESKTOP_MODEL_CHANNEL}:add-custom`, input),
    removeCustomProvider: (providerId) =>
      ipcRenderer.invoke(`${DESKTOP_MODEL_CHANNEL}:remove-custom`, providerId),
  } satisfies DesktopModelSettings),
);
