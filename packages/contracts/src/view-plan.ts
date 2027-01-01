import { z } from "zod";
import { canonicalJson as canonicalCoreJson, sha256 } from "./canonical";

/**
 * Shared View tools contract (V1).
 *
 * Mirrors the Rust desktop model in `apps/desktop/src/viewplan.rs`. Everything a
 * Rover may put into an Outpost view is validated here before the host stores
 * it or the UI draws it: a fixed set of presets and card kinds, strict limits,
 * plain-text titles, and host-record checks for artifacts and links. No HTML,
 * code or arbitrary URLs cross this boundary.
 */

export const VIEW_PLAN_VERSION = 1 as const;
export const MAX_CARDS = 6;
export const MAX_TABLE_ROWS = 50;
export const MAX_TABLE_COLS = 6;
export const MAX_CHART_POINTS = 40;
export const MAX_NOTE_CHARS = 500;
export const MAX_LINKS = 12;
export const MAX_PLAN_ITEMS = 30;
export const MAX_TITLE_CHARS = 64;
export const MAX_ID_CHARS = 32;
export const MAX_CHANGE_HISTORY = 20;
export const MAX_CHANGE_LOG = 200;

/** Prefix for a link or preview that points at an existing host artifact. */
export const ARTIFACT_ROUTE_PREFIX = "artifact:";
/** Fixed internal routes a Links card may point to. Nothing else is allowed. */
export const VIEW_ROUTES = [
  "route:map",
  "route:outpost",
  "route:bases",
] as const;
export type ViewRoute = (typeof VIEW_ROUTES)[number];

export const VIEW_PRESETS = [
  "chat",
  "workbench",
  "review",
  "board",
  "focus",
] as const;
export const ViewPresetSchema = z.enum(VIEW_PRESETS);
export type ViewPreset = z.infer<typeof ViewPresetSchema>;

export const CardOriginSchema = z.enum(["rover", "user"]);
export type CardOrigin = z.infer<typeof CardOriginSchema>;

export const PlanStateSchema = z.enum(["todo", "doing", "done"]);
export type PlanState = z.infer<typeof PlanStateSchema>;

/** Character count using code points, matching Rust's `chars().count()`. */
function charLen(value: string): number {
  return [...value].length;
}

function trimmedLength(value: string): number {
  return charLen(value.trim());
}

const MARKUP = /[<>`\r\n]/;

const cardId = z.string().refine(
  (value) => {
    const id = value.trim();
    return id.length >= 1 && id.length <= MAX_ID_CHARS;
  },
  { message: "A card needs a short id." },
);

const plainTitle = z
  .string()
  .refine(
    (value) => {
      const n = trimmedLength(value);
      return n >= 1 && n <= MAX_TITLE_CHARS;
    },
    { message: "A card needs a title of 1 to 64 characters." },
  )
  .refine((value) => !MARKUP.test(value), {
    message: "A card title is plain text only.",
  });

const shortText = (max: number, message: string) =>
  z.string().refine(
    (value) => {
      const n = trimmedLength(value);
      return n >= 1 && n <= max;
    },
    { message },
  );

export const PlanItemSchema = z
  .object({
    text: shortText(120, "A plan item needs 1 to 120 characters."),
    state: PlanStateSchema,
  })
  .strict();
export type PlanItem = z.infer<typeof PlanItemSchema>;

const columnName = shortText(40, "A column name needs 1 to 40 characters.");
const tableCell = z.string().refine((value) => charLen(value) <= 120, {
  message: "A table cell is too long (120 characters max).",
});

export const ChartPointSchema = z
  .object({
    label: shortText(24, "A chart point needs a short label."),
    value: z.number().finite(),
  })
  .strict();
export type ChartPoint = z.infer<typeof ChartPointSchema>;

export const LinkItemSchema = z
  .object({
    label: shortText(48, "A link needs a label of 1 to 48 characters."),
    target: z.string().min(1).max(160),
  })
  .strict();
export type LinkItem = z.infer<typeof LinkItemSchema>;

const planData = z
  .object({
    kind: z.literal("plan"),
    items: z.array(PlanItemSchema).min(1).max(MAX_PLAN_ITEMS),
  })
  .strict();

const stepsData = z.object({ kind: z.literal("steps") }).strict();
const filesData = z.object({ kind: z.literal("files") }).strict();
const checksData = z.object({ kind: z.literal("checks") }).strict();

const previewData = z
  .object({
    kind: z.literal("preview"),
    artifact_id: z.string().min(1).max(128),
  })
  .strict();

const tableColumns = z.array(columnName).min(1).max(MAX_TABLE_COLS);
const tableRows = z.array(z.array(tableCell)).max(MAX_TABLE_ROWS);

const tableDataRaw = z
  .object({
    kind: z.literal("table"),
    columns: tableColumns,
    rows: tableRows,
  })
  .strict();

function checkTableRows(
  table: { columns: readonly unknown[]; rows: readonly (readonly unknown[])[] },
  ctx: z.RefinementCtx,
): void {
  table.rows.forEach((row, index) => {
    if (row.length !== table.columns.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Every table row needs one cell per column.",
        path: ["rows", index],
      });
    }
  });
}

export const TableDataSchema = tableDataRaw.superRefine(checkTableRows);
export type TableData = z.infer<typeof TableDataSchema>;

export const ChartDataSchema = z
  .object({
    kind: z.literal("chart"),
    points: z.array(ChartPointSchema).min(1).max(MAX_CHART_POINTS),
    unit: z.string().refine((value) => charLen(value) <= 16, {
      message: "A chart unit needs 16 characters or fewer.",
    }),
  })
  .strict();
export type ChartData = z.infer<typeof ChartDataSchema>;

const noteData = z
  .object({
    kind: z.literal("note"),
    text: shortText(MAX_NOTE_CHARS, "A note needs 1 to 500 characters."),
  })
  .strict();

const linksData = z
  .object({
    kind: z.literal("links"),
    items: z.array(LinkItemSchema).min(1).max(MAX_LINKS),
  })
  .strict();

/** The fixed registry of cards. The `kind` tag selects the member. */
const cardDataUnion = z.discriminatedUnion("kind", [
  planData,
  stepsData,
  filesData,
  previewData,
  checksData,
  tableDataRaw,
  ChartDataSchema,
  noteData,
  linksData,
]);
export const CardDataSchema = cardDataUnion.superRefine((data, ctx) => {
  if (data.kind === "table") checkTableRows(data, ctx);
});
export type CardData = z.infer<typeof CardDataSchema>;

export const ViewCardSchema = z
  .object({
    id: cardId,
    title: plainTitle,
    origin: CardOriginSchema,
    data: CardDataSchema,
  })
  .strict();
export type ViewCard = z.infer<typeof ViewCardSchema>;

export const ViewPlanSchema = z
  .object({
    version: z.literal(VIEW_PLAN_VERSION),
    preset: ViewPresetSchema,
    cards: z.array(ViewCardSchema).max(MAX_CARDS),
  })
  .strict();
export type ViewPlan = z.infer<typeof ViewPlanSchema>;

/** One accepted view change: who changed what, and when. */
export const ViewChangeSchema = z
  .object({
    at: z.number().finite().nonnegative(),
    label: z.string().max(120),
    by: z.string().max(64),
    preset: ViewPresetSchema,
  })
  .strict();
export type ViewChange = z.infer<typeof ViewChangeSchema>;

/** Stored per-Outpost view record (the Rust `ViewPlanState` shape). */
export const ViewPlanRecordSchema = z
  .object({
    plan: ViewPlanSchema,
    switch_on: z.boolean(),
    history: z.array(ViewPlanSchema).max(MAX_CHANGE_HISTORY),
    changes: z.array(ViewChangeSchema).max(MAX_CHANGE_LOG),
    last_rover_change: z.number().finite().nonnegative().nullable(),
    changed_at: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export type ViewPlanRecord = z.infer<typeof ViewPlanRecordSchema>;

/** Host-record cards take data only from host records, never from model text. */
export function isHostRecordCard(data: CardData): boolean {
  return (
    data.kind === "steps" ||
    data.kind === "files" ||
    data.kind === "preview" ||
    data.kind === "checks"
  );
}

export type ViewPlanValidation =
  | { ok: true; plan: ViewPlan }
  | { ok: false; error: string };

/** Map a zod issue to a fixed message; untrusted values are never echoed. */
function safeIssueMessage(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return "The view plan is not valid.";
  switch (first.code) {
    case "custom":
      return first.message;
    case "unrecognized_keys":
      return "A field is not allowed in a view plan.";
    case "invalid_enum_value":
    case "invalid_literal":
      return "A field has an unsupported value.";
    case "invalid_union":
    case "invalid_union_discriminator":
      return "A card has an unknown kind or invalid fields.";
    case "invalid_type":
      return "A required field is missing or has the wrong type.";
    case "too_big":
      return "A value is over its limit.";
    case "too_small":
      return "A value is under its limit.";
    default:
      return "The view plan is not valid.";
  }
}

/**
 * Validate a plan before it reaches the frame. A bad plan never changes state.
 * Artifact references and link targets are checked against host records through
 * `artifactExists`. Error strings are fixed and safe to log or return.
 */
export function validateViewPlan(
  input: unknown,
  artifactExists: (id: string) => boolean,
): ViewPlanValidation {
  const parsed = ViewPlanSchema.safeParse(input);
  if (!parsed.success)
    return { ok: false, error: safeIssueMessage(parsed.error) };
  const plan = parsed.data;
  const seen = new Set<string>();
  for (const card of plan.cards) {
    const id = card.id.trim();
    if (seen.has(id))
      return { ok: false, error: "A plan cannot repeat a card id." };
    seen.add(id);
    if (card.data.kind === "preview") {
      if (!artifactExists(card.data.artifact_id))
        return {
          ok: false,
          error: "A preview card points to an unknown artifact.",
        };
    }
    if (card.data.kind === "links") {
      for (const link of card.data.items) {
        const target = link.target;
        const isRoute = (VIEW_ROUTES as readonly string[]).includes(target);
        const artifactId = target.startsWith(ARTIFACT_ROUTE_PREFIX)
          ? target.slice(ARTIFACT_ROUTE_PREFIX.length)
          : null;
        const okArtifact =
          artifactId !== null &&
          artifactId.length > 0 &&
          artifactExists(artifactId);
        if (!isRoute && !okArtifact)
          return {
            ok: false,
            error:
              "Links may point only to a known artifact or an internal route.",
          };
      }
    }
  }
  return { ok: true, plan };
}

/** An empty plan for the given preset. */
export function defaultViewPlan(preset: ViewPreset = "chat"): ViewPlan {
  return { version: VIEW_PLAN_VERSION, preset, cards: [] };
}

/**
 * Reopening an Outpost restores a valid view. An unknown version or an invalid
 * stored plan falls back to the default silently, with no error and no throw.
 */
export function fallbackViewPlan(
  stored: unknown,
  artifactExists: (id: string) => boolean,
  defaultPreset: ViewPreset = "chat",
): ViewPlan {
  try {
    const result = validateViewPlan(stored, artifactExists);
    if (result.ok) return result.plan;
  } catch {
    // A throwing artifact lookup is treated as an invalid plan.
  }
  return defaultViewPlan(defaultPreset);
}

/** Canonical JSON text (sorted keys, no whitespace) used for plan digests. */
export function canonicalJson(value: unknown): string {
  return canonicalCoreJson(value);
}

/**
 * Lowercase hex SHA-256 of the canonical plan JSON. The Rust host/desktop can
 * mirror this by serializing the same object with sorted keys and no spaces.
 */
export function canonicalPlanHash(plan: ViewPlan): string {
  return sha256(canonicalJson(plan));
}
