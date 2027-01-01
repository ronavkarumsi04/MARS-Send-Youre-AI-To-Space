import { z } from "zod";
import {
  type Rover,
  RoverIdSchema,
  type RoverView,
  RoverViewPresetSchema,
} from "./rovers";
import { validNowMs } from "./time";

type RoverViewPreset = z.infer<typeof RoverViewPresetSchema>;

/**
 * V2: per-Rover view preferences and "suggest a layout" from memory
 * (ROADMAP §3).
 *
 * Only a user-approved preference is stored. A suggestion is a pure read of
 * Rover memory and never writes. Every stored preference can be listed,
 * edited and cleared.
 */

export const VIEW_PREFERENCES_SCHEMA = "mars.view-preferences/v1";
export const MAX_VIEW_PREFERENCES = 32;

const TimestampSchema = z.string().datetime({ offset: true });

export const RoverViewPreferenceSchema = z
  .object({
    rover_id: RoverIdSchema,
    preset: RoverViewPresetSchema,
    source: z.literal("user"),
    approved_at: TimestampSchema,
    updated_at: TimestampSchema,
  })
  .strict();
export type RoverViewPreference = z.infer<typeof RoverViewPreferenceSchema>;

export const ViewPreferenceSnapshotSchema = z
  .object({
    schema_version: z.literal(1),
    preferences: z.array(RoverViewPreferenceSchema).max(MAX_VIEW_PREFERENCES),
  })
  .strict();
export type ViewPreferenceSnapshot = z.infer<
  typeof ViewPreferenceSnapshotSchema
>;

export interface ViewSuggestion {
  rover_id: string;
  preset: RoverViewPreset;
  reason: string;
  from_memory: boolean;
}

export type ViewPreferenceResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const SUGGESTION_RULES: readonly {
  pattern: RegExp;
  preset: RoverViewPreset;
  reason: string;
}[] = [
  {
    pattern: /\b(board|parallel|drones?|status|fleet)\b/i,
    preset: "board",
    reason: "Memory mentions parallel work or Drones, so a board fits.",
  },
  {
    pattern: /\b(review|diff|patch|pull request|pr)\b/i,
    preset: "review",
    reason: "Memory mentions reviews or diffs, so a wider preview fits.",
  },
  {
    pattern: /\b(workbench|test|tests|check|checks|file|files|code|bug|fix)\b/i,
    preset: "workbench",
    reason: "Memory mentions code or checks, so a side panel fits.",
  },
  {
    pattern: /\b(write|writing|draft|focus|quiet|read)\b/i,
    preset: "focus",
    reason: "Memory mentions writing or quiet work, so a focus view fits.",
  },
  {
    pattern: /\b(research|question|questions|ask|chat|brainstorm)\b/i,
    preset: "chat",
    reason: "Memory mentions questions or chat, so the chat view fits.",
  },
];

function clone<T>(value: T): T {
  return structuredClone(value);
}

function validTime(nowMs: number | undefined): number | null {
  return validNowMs(nowMs);
}

export class ViewPreferenceStore {
  private preferences = new Map<string, RoverViewPreference>();

  constructor(initial?: unknown) {
    if (initial !== undefined) {
      const loaded = this.load(initial);
      if (!loaded.ok) throw new Error(loaded.error);
    }
  }

  /** Every stored preference, sorted by Rover id. */
  list(): RoverViewPreference[] {
    return clone(
      [...this.preferences.values()].sort((a, b) =>
        a.rover_id.localeCompare(b.rover_id),
      ),
    );
  }

  get(roverId: string): RoverViewPreference | undefined {
    const found = this.preferences.get(roverId);
    return found ? clone(found) : undefined;
  }

  /** Store a user-approved layout preference for one Rover. */
  set(
    roverId: string,
    preset: string,
    nowMs?: number,
  ): ViewPreferenceResult<RoverViewPreference> {
    if (!RoverIdSchema.safeParse(roverId).success) {
      return { ok: false, error: "Rover id is invalid." };
    }
    const parsedPreset = RoverViewPresetSchema.safeParse(preset);
    if (!parsedPreset.success) {
      return { ok: false, error: "View preset is invalid." };
    }
    const time = validTime(nowMs);
    if (time === null) return { ok: false, error: "Time is invalid." };
    if (
      !this.preferences.has(roverId) &&
      this.preferences.size >= MAX_VIEW_PREFERENCES
    ) {
      return { ok: false, error: "Too many view preferences." };
    }
    const iso = new Date(time).toISOString();
    const existing = this.preferences.get(roverId);
    const next: RoverViewPreference = {
      rover_id: roverId,
      preset: parsedPreset.data,
      source: "user",
      approved_at: existing?.approved_at ?? iso,
      updated_at: iso,
    };
    this.preferences.set(roverId, next);
    return { ok: true, value: clone(next) };
  }

  /** Clear one Rover's preference. */
  clear(roverId: string): boolean {
    return this.preferences.delete(roverId);
  }

  /** Clear every stored preference. Returns the count removed. */
  clearAll(): number {
    const count = this.preferences.size;
    this.preferences.clear();
    return count;
  }

  snapshot(): ViewPreferenceSnapshot {
    return { schema_version: 1, preferences: this.list() };
  }

  /** Replace all preferences from a saved snapshot; invalid data fails closed. */
  load(raw: unknown): ViewPreferenceResult<{ count: number }> {
    const parsed = ViewPreferenceSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: "View preferences snapshot is invalid." };
    }
    const next = new Map<string, RoverViewPreference>();
    for (const preference of parsed.data.preferences) {
      if (next.has(preference.rover_id)) {
        return {
          ok: false,
          error: "View preferences snapshot contains duplicate Rovers.",
        };
      }
      next.set(preference.rover_id, clone(preference));
    }
    this.preferences = next;
    return { ok: true, value: { count: next.size } };
  }

  /**
   * Suggest a layout from visible Rover memory. Pure: never writes a
   * preference. Only an explicit `approveSuggestion` call stores it.
   */
  suggest(roverId: string, memoryTexts: readonly string[]): ViewSuggestion {
    if (!RoverIdSchema.safeParse(roverId).success) {
      throw new Error("Rover id is invalid.");
    }
    const facts = memoryTexts
      .filter((text): text is string => typeof text === "string")
      .map((text) => text.trim())
      .filter((text) => text.length > 0)
      .slice(0, 50)
      .map((text) => text.slice(0, 4000));
    const haystack = facts.join("\n");
    for (const rule of SUGGESTION_RULES) {
      if (rule.pattern.test(haystack)) {
        return {
          rover_id: roverId,
          preset: rule.preset,
          reason: rule.reason,
          from_memory: true,
        };
      }
    }
    return {
      rover_id: roverId,
      preset: "chat",
      reason:
        facts.length === 0
          ? "No saved memory yet, so the default chat view fits."
          : "No saved memory suggests a specific layout, so the default chat view fits.",
      from_memory: false,
    };
  }

  /** Store a suggestion only after the user explicitly approves it. */
  approveSuggestion(
    suggestion: ViewSuggestion,
    nowMs?: number,
  ): ViewPreferenceResult<RoverViewPreference> {
    if (!suggestion || typeof suggestion !== "object") {
      return { ok: false, error: "View suggestion is invalid." };
    }
    if (suggestion.from_memory !== true) {
      return {
        ok: false,
        error: "A suggestion without memory backing needs no approval.",
      };
    }
    return this.set(suggestion.rover_id, suggestion.preset, nowMs);
  }
}

/** The view style a new Outpost gets for its Rover: preference preset, Rover adapt flag. */
export function viewForNewOutpost(
  rover: Rover,
  preference: RoverViewPreference | undefined,
): RoverView {
  return {
    preset: preference?.preset ?? rover.view.preset,
    adapt: rover.view.adapt,
  };
}
