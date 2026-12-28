import { expect, test } from "bun:test";
import {
  applyChatUiMoldPatch,
  assertChatUiMoldGuardrail,
  CHAT_UI_MOLD_PRESET_STATES,
  CHAT_UI_MOLD_PRESETS,
  type ChatUiMoldRecord,
  ChatUiMoldRecordSchema,
  ChatUiMoldStateSchema,
  DEFAULT_CHAT_UI_MOLD,
  isDefaultChatUiMold,
  PROTECTED_CHAT_UI_SURFACES,
  resetChatUiMold,
  undoChatUiMold,
} from "./chat-ui-mold";

const initialTime = "2026-12-28T10:00:00.000Z";
const now = "2026-12-28T10:01:00.000Z";
const fresh = (): ChatUiMoldRecord =>
  ChatUiMoldRecordSchema.parse({
    scope_kind: "session",
    scope_id: "session-1",
    current: DEFAULT_CHAT_UI_MOLD,
    history: [],
    revision: 0,
    updated_at: initialTime,
  });

test("the default has no overrides and each curated preset is a valid complete state", () => {
  expect(DEFAULT_CHAT_UI_MOLD).toEqual({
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
  });
  for (const preset of CHAT_UI_MOLD_PRESETS) {
    const state = ChatUiMoldStateSchema.parse(
      CHAT_UI_MOLD_PRESET_STATES[preset],
    );
    expect(state.preset).toBe(preset);
    expect(isDefaultChatUiMold(state)).toBe(preset === "default");
  }
});

test("patches merge partial values, choose a fresh preset base, and keep an undo snapshot", () => {
  const original = fresh();
  const first = applyChatUiMoldPatch(
    original,
    {
      layout: { density: "compact" },
      theme: { accent: "green" },
      controls: [
        {
          id: "summarize",
          label: " Summarize ",
          action: "prompt",
          target: "Summarize this chat.",
        },
      ],
      reason: "Requested in chat",
    },
    "agent",
    now,
  );
  expect(first).toMatchObject({
    revision: 1,
    updated_at: now,
    current: {
      preset: "default",
      layout: { ...DEFAULT_CHAT_UI_MOLD.layout, density: "compact" },
      theme: { ...DEFAULT_CHAT_UI_MOLD.theme, accent: "green" },
      controls: [{ id: "summarize", label: "Summarize" }],
    },
    history: [
      {
        state: DEFAULT_CHAT_UI_MOLD,
        updated_at: now,
        actor: "agent",
        reason: "Requested in chat",
      },
    ],
  });
  expect(isDefaultChatUiMold(first.current)).toBe(false);
  const second = applyChatUiMoldPatch(
    first,
    {
      preset: "code_review",
      panels: [],
      layout: { density: "compact" },
    },
    "user",
    now,
  );
  expect(second.current).toEqual({
    ...CHAT_UI_MOLD_PRESET_STATES.code_review,
    layout: {
      ...CHAT_UI_MOLD_PRESET_STATES.code_review.layout,
      density: "compact",
    },
    panels: [],
  });
  expect(undoChatUiMold(second, now).current).toEqual(first.current);
  expect(original).toEqual(fresh());
});

test("empty patches, default reset, and empty undo do not advance revision", () => {
  const record = fresh();
  expect(applyChatUiMoldPatch(record, {}, "agent", now)).toBe(record);
  expect(
    applyChatUiMoldPatch(
      record,
      { reason: "No change", layout: { density: undefined } },
      "agent",
      now,
    ),
  ).toBe(record);
  expect(resetChatUiMold(record, "user", now)).toBe(record);
  expect(undoChatUiMold(record, now)).toBe(record);
});

test("reset clears all overrides and can itself be undone", () => {
  const themed = applyChatUiMoldPatch(
    fresh(),
    { theme: { surface: "dark" } },
    "agent",
    now,
  );
  const reset = resetChatUiMold(themed, "user", now);
  expect(reset).toMatchObject({ current: DEFAULT_CHAT_UI_MOLD, revision: 2 });
  expect(reset.history.at(-1)).toMatchObject({
    state: themed.current,
    actor: "user",
  });
  const undone = undoChatUiMold(reset, now);
  expect(undone).toMatchObject({
    current: themed.current,
    revision: 3,
    history: themed.history,
  });
  expect(undoChatUiMold(undone, now).current).toEqual(DEFAULT_CHAT_UI_MOLD);
});

test("undo retains only the latest 20 prior states and revisions are monotonic", () => {
  let record = fresh();
  for (let index = 0; index < 24; index++) {
    record = applyChatUiMoldPatch(
      record,
      {
        preset: index % 2 ? "focus" : "compact",
        reason: String(index),
      },
      "agent",
      now,
    );
  }
  expect(record.history.map(({ reason }) => reason)).toEqual(
    Array.from({ length: 20 }, (_, index) => String(index + 4)),
  );
  for (let index = 0; index < 20; index++) record = undoChatUiMold(record, now);
  expect(record).toMatchObject({
    revision: 44,
    history: [],
    current: { preset: "focus" },
  });
  expect(undoChatUiMold(record, now)).toBe(record);
});

test("guardrails reject protected surfaces, CSS, unknown actions, and ambiguous targets", () => {
  const control = {
    id: "open-files",
    label: "Open files",
    action: "toggle_panel",
    target: "files",
  };
  expect(() =>
    assertChatUiMoldGuardrail({
      controls: [
        control,
        {
          id: "review",
          label: "Review mode",
          action: "switch_preset",
          target: "code_review",
        },
        { id: "reset", label: "Reset", action: "reset_ui" },
        { id: "undo", label: "Undo", action: "undo_ui" },
      ],
    }),
  ).not.toThrow();
  for (const surface of PROTECTED_CHAT_UI_SURFACES) {
    for (const patch of [
      { [surface]: false },
      { panels: [{ id: surface, visible: false, position: "right" }] },
      { controls: [{ ...control, target: surface }] },
      { controls: [{ ...control, id: `hide-${surface}` }] },
      {
        controls: [
          { ...control, label: `Hide ${surface.replaceAll("_", " ")}` },
        ],
      },
      {
        controls: [
          { ...control, action: "prompt", target: `Restyle ${surface}` },
        ],
      },
    ]) {
      expect(() => assertChatUiMoldGuardrail(patch)).toThrow();
    }
  }
  for (const patch of [
    { layout: { selector: ".chat" } },
    { theme: { accent: "var(--unsafe)" } },
    { theme: { code_font_size: 30 } },
    { controls: [{ ...control, action: "hide" }] },
    { controls: [{ ...control, action: "undo_ui" }] },
    {
      controls: [
        { ...control, action: "prompt", target: ".chat { opacity: 0 }" },
      ],
    },
    { controls: [{ ...control, label: "#chat" }] },
    { controls: [control, control] },
    {
      panels: Array.from({ length: 2 }, () => ({
        id: "files",
        visible: true,
        position: "right",
      })),
    },
    {
      panels: [
        { id: "files", visible: true, position: "right", width_px: 721 },
      ],
    },
  ]) {
    expect(() => assertChatUiMoldGuardrail(patch)).toThrow();
  }
});
