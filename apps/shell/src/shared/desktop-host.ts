import type { DesktopExtensions } from "../runtime/extension-catalog";
import type { AccountApi } from "./accounts";
import type { AssistantApi, AssistantDelta } from "./assistant";
import type { CloudApi, CloudRequest, CloudState } from "./cloud";
import type { DesktopModelSettings } from "./desktop-model";
import type { IdeApi } from "./ide";
import type { MenuApi } from "./menu";
import type { ShellBridge } from "./methods";
import type { PatchHandoffApi } from "./patch-handoff";
import type {
  PilotDiagnosticsRequest,
  PilotDiagnosticsState,
} from "./pilot-diagnostics";
import type { TeamChatBridgeApi } from "./team-chat";
import type { WelcomeApi } from "./welcome";

export type DesktopHostRuntime = "electron" | "tauri";
export type DesktopHostWindowKind = "primary" | "settings" | "login";
export type DesktopHostUnsubscribe = () => void;

export type DesktopHostTransportError = {
  readonly kind: "desktop_host_transport";
  readonly code: "unavailable" | "refused" | "invalid_response" | "internal";
  readonly message: string;
};

export interface DesktopHostBaseApis {
  readonly workbench: ShellBridge;
  readonly assistant: Omit<AssistantApi, "onDelta" | "onWorkbenchChanged"> & {
    onDelta(listener: (delta: AssistantDelta) => void): DesktopHostUnsubscribe;
    onWorkbenchChanged(refresh: () => void): DesktopHostUnsubscribe;
  };
  readonly teamChat: TeamChatBridgeApi;
  readonly patchHandoff: PatchHandoffApi;
  readonly ide: IdeApi;
  readonly pilotDiagnostics: {
    request(
      request: PilotDiagnosticsRequest,
    ): Promise<PilotDiagnosticsState | undefined>;
  };
  readonly onIdeEdit?: (
    listener: (action: "undo" | "redo") => void,
  ) => DesktopHostUnsubscribe;
}

export interface DesktopHostManagedApis {
  readonly welcome: Omit<WelcomeApi, "onReplay" | "onSample"> & {
    onReplay(run: () => void): DesktopHostUnsubscribe;
    onSample(open: () => void): DesktopHostUnsubscribe;
  };
  readonly menu: MenuApi;
  readonly extensions: Omit<DesktopExtensions, "onChanged"> & {
    onChanged(refresh: () => void): DesktopHostUnsubscribe;
  };
  readonly account: AccountApi;
  readonly cloud: Omit<CloudApi, "request"> & {
    request(input: CloudRequest): Promise<CloudState | null>;
  };
}

export type DesktopHostSettingsApi = DesktopModelSettings;

export interface DesktopHostLoginApi {
  readonly enrolling: boolean;
  submit(
    action: string,
    name: string,
    password: string,
  ): Promise<string | null>;
}

export interface DesktopHost
  extends DesktopHostBaseApis,
    Partial<DesktopHostManagedApis> {
  readonly runtime: DesktopHostRuntime;
}

export type DesktopHostWindowApis =
  | (DesktopHost & { readonly windowKind: "primary" })
  | {
      readonly windowKind: "settings";
      readonly runtime: DesktopHostRuntime;
      readonly modelSettings: DesktopHostSettingsApi;
    }
  | {
      readonly windowKind: "login";
      readonly runtime: DesktopHostRuntime;
      readonly login: DesktopHostLoginApi;
    };
