import { z } from "zod";
import { ActionSchema } from "../gen-ui/registry";
import type { ModelHealth, SetupSummary } from "./setup";

export const ASSISTANT_CHANNEL = "mars-shell:assistant";
export const ASSISTANT_SETUP_CHANNEL = "mars-shell:assistant-setup";
export const ASSISTANT_DELTA = "mars-shell:assistant-delta";
export const MAX_ASSISTANT_REPLY = 32_000;
const interaction = z
  .object({
    messageIndex: z.number().int().min(0).max(99),
    action: ActionSchema,
  })
  .strict();
export const AssistantMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(MAX_ASSISTANT_REPLY),
    interaction: interaction.optional(),
  })
  .strict();
export const AssistantSessionSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().max(100),
    messages: z.array(AssistantMessageSchema).max(100),
  })
  .strict();
export type AssistantSession = z.infer<typeof AssistantSessionSchema>;
const turn = {
  workspace: z.string().regex(/^[a-f0-9]{64}$/),
  seenMessages: z.number().int().min(0).max(100),
  id: z.string().uuid(),
  consent: z.literal(true),
  streamId: z.string().uuid().optional(),
};
export const AssistantRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("load") }).strict(),
  z.object({ action: z.literal("settings") }).strict(),
  z
    .object({
      action: z.literal("send"),
      ...turn,
      text: z.string().trim().min(1).max(8000),
    })
    .strict(),
  z.object({ ...turn, action: z.literal("interact"), interaction }).strict(),
]);
export type AssistantRequest = z.infer<typeof AssistantRequestSchema>;
export type AssistantResult =
  | {
      ok: true;
      workspace: string;
      sessions: AssistantSession[];
      configured: boolean;
      canConfigure: boolean;
      health?: ModelHealth;
      setup?: SetupSummary;
    }
  | {
      ok: false;
      error: string;
      reloadHistory?: boolean;
      health?: ModelHealth;
      setup?: SetupSummary;
    };
export type AssistantApi = {
  onWorkbenchChanged?(refresh: () => void): void;
  onDelta?(receive: (delta: AssistantDelta) => void): () => void;
  request(payload: AssistantRequest): Promise<AssistantResult>;
  /** The local setup journal summary, read without Chat history. */
  setup?(): Promise<SetupSummary | undefined>;
};
export type AssistantDelta = { streamId: string; text: string };
