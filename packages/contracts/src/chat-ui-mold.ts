import { z } from "zod";
import { SessionMetadataIdSchema } from "./session-folders";

export const PROTECTED_CHAT_UI_SURFACES = [
  "approvals",
  "permission_prompts",
  "check_results",
] as const;
export const CHAT_UI_MOLD_PRESETS = [
  "default",
  "focus",
  "code_review",
  "research",
  "compact",
  "wide_canvas",
] as const;
const HISTORY_LIMIT = 20;

export const ChatUiMoldScopeKindSchema = z.enum(["session", "bot_chat"]);
export const ChatUiMoldScopeIdSchema = SessionMetadataIdSchema;
export const ChatUiMoldPresetSchema = z.enum(CHAT_UI_MOLD_PRESETS);
export const ChatUiMoldActorSchema = z.enum(["agent", "user"]);
export const ChatUiMoldPanelIdSchema = z.enum([
  "files",
  "terminal",
  "diff",
  "preview",
  "notes",
  "metrics",
  "timeline",
]);
export const ChatUiMoldLayoutSchema = z
  .object({
    density: z.enum(["comfortable", "compact", "spacious"]),
    message_width: z.enum(["standard", "wide", "full"]),
    sidebar: z.enum(["visible", "collapsed"]),
    split_view: z.enum(["none", "inspector", "artifacts", "diff"]),
    composer_position: z.enum(["bottom", "floating", "expanded"]),
  })
  .strict();
export const ChatUiMoldPanelConfigSchema = z
  .object({
    id: ChatUiMoldPanelIdSchema,
    visible: z.boolean(),
    position: z.enum(["right", "bottom"]),
    width_px: z.number().int().min(220).max(720).optional(),
  })
  .strict();

const protectedControlText =
  /approvals?|permissions?|checkresults?|verificationresults?/i;
const styleSyntax =
  /[<>{}\\]|!important|\b(?:url|var|attr)\s*\(|(?:^|\s)[.#][\w-]+|\[\s*[\w-]+\s*[*^$|~]?=|(?:display|visibility|opacity|color|position)\s*:/i;
const isSafeControlText = (text: string): boolean => {
  const normalized = text.normalize("NFKC");
  return (
    !protectedControlText.test(normalized.replace(/[^a-z0-9]/gi, "")) &&
    !styleSyntax.test(normalized)
  );
};
export const ChatUiMoldControlSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9_-]*$/i)
      .refine(isSafeControlText, "Protected control ID"),
    label: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .refine(
        isSafeControlText,
        "Protected surfaces and styling are not valid control labels",
      ),
    action: z.enum([
      "prompt",
      "toggle_panel",
      "switch_preset",
      "reset_ui",
      "undo_ui",
    ]),
    target: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    ({ action, target }) => {
      switch (action) {
        case "prompt":
          return target !== undefined && isSafeControlText(target);
        case "toggle_panel":
          return ChatUiMoldPanelIdSchema.safeParse(target).success;
        case "switch_preset":
          return ChatUiMoldPresetSchema.safeParse(target).success;
        case "reset_ui":
        case "undo_ui":
          return target === undefined;
      }
    },
    {
      path: ["target"],
      message: "Invalid target for this chat UI control action",
    },
  );

export const ChatUiMoldThemeSchema = z
  .object({
    surface: z.enum(["default", "light", "dark", "mars"]),
    accent: z.enum(["default", "blue", "green", "orange", "purple", "slate"]),
    font_scale: z.enum(["sm", "md", "lg"]),
    code_font_size: z.number().int().min(11).max(18),
    bubble_style: z.enum(["default", "flat", "minimal"]),
  })
  .strict();

const hasUniqueIds = (entries: { id: string }[]): boolean =>
  new Set(entries.map(({ id }) => id)).size === entries.length;
export const ChatUiMoldStateSchema = z
  .object({
    preset: ChatUiMoldPresetSchema,
    layout: ChatUiMoldLayoutSchema,
    panels: z
      .array(ChatUiMoldPanelConfigSchema)
      .max(7)
      .refine(hasUniqueIds, "Duplicate panel ID"),
    controls: z
      .array(ChatUiMoldControlSchema)
      .max(6)
      .refine(hasUniqueIds, "Duplicate control ID"),
    theme: ChatUiMoldThemeSchema,
  })
  .strict();

const reasonSchema = z.string().max(200);
export const ChatUiMoldPatchSchema = ChatUiMoldStateSchema.extend({
  layout: ChatUiMoldLayoutSchema.partial(),
  theme: ChatUiMoldThemeSchema.partial(),
  reason: reasonSchema,
}).partial();

export const ChatUiMoldHistoryEntrySchema = z
  .object({
    state: ChatUiMoldStateSchema,
    updated_at: z.string().datetime(),
    actor: ChatUiMoldActorSchema,
    reason: reasonSchema.optional(),
  })
  .strict();
export const ChatUiMoldRecordSchema = z
  .object({
    scope_kind: ChatUiMoldScopeKindSchema,
    scope_id: ChatUiMoldScopeIdSchema,
    current: ChatUiMoldStateSchema,
    history: z.array(ChatUiMoldHistoryEntrySchema).max(HISTORY_LIMIT),
    revision: z.number().int().nonnegative().safe(),
    updated_at: z.string().datetime(),
  })
  .strict();

export type ChatUiMoldScopeKind = z.infer<typeof ChatUiMoldScopeKindSchema>;
export type ChatUiMoldActor = z.infer<typeof ChatUiMoldActorSchema>;
export type ChatUiMoldPreset = z.infer<typeof ChatUiMoldPresetSchema>;
export type ChatUiMoldPanelId = z.infer<typeof ChatUiMoldPanelIdSchema>;
export type ChatUiMoldLayout = z.infer<typeof ChatUiMoldLayoutSchema>;
export type ChatUiMoldPanelConfig = z.infer<typeof ChatUiMoldPanelConfigSchema>;
export type ChatUiMoldControl = z.infer<typeof ChatUiMoldControlSchema>;
export type ChatUiMoldTheme = z.infer<typeof ChatUiMoldThemeSchema>;
export type ChatUiMoldState = z.infer<typeof ChatUiMoldStateSchema>;
export type ChatUiMoldPatch = z.infer<typeof ChatUiMoldPatchSchema>;
export type ChatUiMoldHistoryEntry = z.infer<
  typeof ChatUiMoldHistoryEntrySchema
>;
export type ChatUiMoldRecord = z.infer<typeof ChatUiMoldRecordSchema>;

export const DEFAULT_CHAT_UI_MOLD: ChatUiMoldState = {
  preset: "default",
  layout: {
    density: "comfortable",
    message_width: "standard",
    sidebar: "visible",
    split_view: "none",
    composer_position: "bottom",
  },
  panels: [],
  controls: [],
  theme: {
    surface: "default",
    accent: "default",
    font_scale: "md",
    code_font_size: 13,
    bubble_style: "default",
  },
};

function presetState(
  preset: ChatUiMoldPreset,
  layout: Partial<ChatUiMoldLayout>,
  panels: ChatUiMoldPanelConfig[] = [],
): ChatUiMoldState {
  return ChatUiMoldStateSchema.parse({
    ...DEFAULT_CHAT_UI_MOLD,
    preset,
    layout: { ...DEFAULT_CHAT_UI_MOLD.layout, ...layout },
    panels,
  });
}

export const CHAT_UI_MOLD_PRESET_STATES: Record<
  ChatUiMoldPreset,
  ChatUiMoldState
> = {
  default: DEFAULT_CHAT_UI_MOLD,
  focus: presetState("focus", { sidebar: "collapsed", density: "spacious" }),
  code_review: presetState(
    "code_review",
    { message_width: "wide", split_view: "diff" },
    [{ id: "diff", visible: true, position: "right", width_px: 480 }],
  ),
  research: presetState(
    "research",
    {
      message_width: "wide",
      split_view: "artifacts",
      composer_position: "expanded",
    },
    [{ id: "notes", visible: true, position: "right", width_px: 320 }],
  ),
  compact: presetState("compact", { density: "compact" }),
  wide_canvas: presetState("wide_canvas", {
    message_width: "full",
    sidebar: "collapsed",
  }),
};

export function assertChatUiMoldGuardrail(input: unknown): void {
  ChatUiMoldPatchSchema.parse(input);
}

function sameState(left: ChatUiMoldState, right: ChatUiMoldState): boolean {
  return (
    JSON.stringify(ChatUiMoldStateSchema.parse(left)) ===
    JSON.stringify(ChatUiMoldStateSchema.parse(right))
  );
}

export function isDefaultChatUiMold(state: ChatUiMoldState): boolean {
  return sameState(state, DEFAULT_CHAT_UI_MOLD);
}

export function applyChatUiMoldPatch(
  record: ChatUiMoldRecord,
  patch: ChatUiMoldPatch,
  actor: ChatUiMoldActor,
  nowIso: string,
): ChatUiMoldRecord {
  const { preset, layout, theme, panels, controls, reason } =
    ChatUiMoldPatchSchema.parse(patch);
  const base =
    preset === undefined ? record.current : CHAT_UI_MOLD_PRESET_STATES[preset];
  const current: ChatUiMoldState = {
    preset: base.preset,
    layout: {
      density: layout?.density ?? base.layout.density,
      message_width: layout?.message_width ?? base.layout.message_width,
      sidebar: layout?.sidebar ?? base.layout.sidebar,
      split_view: layout?.split_view ?? base.layout.split_view,
      composer_position:
        layout?.composer_position ?? base.layout.composer_position,
    },
    panels: panels ?? base.panels,
    controls: controls ?? base.controls,
    theme: {
      surface: theme?.surface ?? base.theme.surface,
      accent: theme?.accent ?? base.theme.accent,
      font_scale: theme?.font_scale ?? base.theme.font_scale,
      code_font_size: theme?.code_font_size ?? base.theme.code_font_size,
      bubble_style: theme?.bubble_style ?? base.theme.bubble_style,
    },
  };
  if (sameState(record.current, current)) return record;
  return ChatUiMoldRecordSchema.parse({
    ...record,
    current,
    history: [
      ...record.history,
      {
        state: record.current,
        updated_at: nowIso,
        actor,
        ...(reason === undefined ? {} : { reason }),
      },
    ].slice(-HISTORY_LIMIT),
    revision: record.revision + 1,
    updated_at: nowIso,
  });
}

export function undoChatUiMold(
  record: ChatUiMoldRecord,
  nowIso: string,
): ChatUiMoldRecord {
  const previous = record.history.at(-1);
  if (!previous) return record;
  return ChatUiMoldRecordSchema.parse({
    ...record,
    current: previous.state,
    history: record.history.slice(0, -1),
    revision: record.revision + 1,
    updated_at: nowIso,
  });
}

export function resetChatUiMold(
  record: ChatUiMoldRecord,
  actor: ChatUiMoldActor,
  nowIso: string,
): ChatUiMoldRecord {
  return applyChatUiMoldPatch(record, { preset: "default" }, actor, nowIso);
}
