export const PILOT_DIAGNOSTICS_CHANNEL = "mars-shell:pilot-diagnostics";

export type PilotDiagnosticsRequest =
  | "preview"
  | "enable"
  | "disable"
  | { send: string };

export type PilotDiagnosticsState = {
  enabled: boolean;
  available: boolean;
  preview?: string;
  message?: string;
};

export type PilotDiagnosticsApi = {
  request(request: PilotDiagnosticsRequest): Promise<PilotDiagnosticsState>;
};
