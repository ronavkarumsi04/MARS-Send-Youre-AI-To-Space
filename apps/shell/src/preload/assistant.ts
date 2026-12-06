import {
  ASSISTANT_CHANNEL,
  ASSISTANT_DELTA,
  ASSISTANT_SETUP_CHANNEL,
  type AssistantApi,
  type AssistantDelta,
  type AssistantRequest,
  type AssistantResult,
} from "../shared/assistant";
import { WORKBENCH_CHANGED } from "../shared/desktop-model";
import type { SetupSummary } from "../shared/setup";

export function createAssistantPreloadApi(ipc: {
  invoke(channel: string, payload?: AssistantRequest): Promise<unknown>;
  on(channel: string, listener: () => void): void;
  on(
    channel: string,
    listener: (_event: unknown, delta: AssistantDelta) => void,
  ): void;
  removeListener?(
    channel: string,
    listener: (_event: unknown, delta: AssistantDelta) => void,
  ): void;
}): AssistantApi {
  return Object.freeze({
    onWorkbenchChanged: (refresh: () => void) => {
      ipc.on(WORKBENCH_CHANGED, () => refresh());
    },
    onDelta: (receive: (delta: AssistantDelta) => void) => {
      const listener = (_event: unknown, delta: AssistantDelta) =>
        receive(delta);
      ipc.on(ASSISTANT_DELTA, listener);
      return () => ipc.removeListener?.(ASSISTANT_DELTA, listener);
    },
    request: (payload: AssistantRequest) =>
      ipc.invoke(ASSISTANT_CHANNEL, payload) as Promise<AssistantResult>,
    setup: () =>
      ipc.invoke(ASSISTANT_SETUP_CHANNEL) as Promise<SetupSummary | undefined>,
  });
}
