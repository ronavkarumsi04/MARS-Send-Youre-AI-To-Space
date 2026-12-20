import { z } from "zod";

// Must fit the largest schema-valid card: an InteractiveTable of 100 rows ×
// 12 cells × 400 characters plus JSON overhead is ~485k characters.
export const MAX_CARD_CHARS = 500_000;
export const SUMMARY_JSON_CHARS = 19_000;
export const SUMMARY_SNIPPET_CHARS = 2_000;
export const SUMMARY_SNIPPET_BUDGET = 8_000;
export const MAX_CODE_LINES = 200;

export const Id = z
  .string()
  .regex(/^[a-zA-Z][\w-]{0,47}$/)
  .refine((id) => !Object.hasOwn(Object.prototype, id));
const label = z.string().trim().min(1).max(120);
const title = label.optional();
const count = z.number().int().safe().nonnegative();
const snippet = z.string().min(1).max(SUMMARY_SNIPPET_CHARS).optional();
// Bound the line diff's worst-case work even for very short lines.
const code = z
  .string()
  .max(8_000)
  .refine(
    (text) =>
      text.replace(/\n$/, "").split("\n", MAX_CODE_LINES + 1).length <=
      MAX_CODE_LINES,
  );
function summaryFits(props: object, snippets: (string | undefined)[]) {
  return (
    snippets.reduce(
      (total, text) => total + (text ? JSON.stringify(text).length - 2 : 0),
      0,
    ) <= SUMMARY_SNIPPET_BUDGET &&
    JSON.stringify(props).length <= SUMMARY_JSON_CHARS
  );
}
const taskReference = z.object({ taskId: z.string().min(1).max(180) }).strict();
const cell = z.union([
  z.string().max(400),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const value = z.union([z.string().max(256), z.number().finite(), z.boolean()]);
const unique = (items: { id: string }[]) =>
  new Set(items.map((i) => i.id)).size === items.length;
const fieldBase = { id: Id, label };
const field = z
  .discriminatedUnion("type", [
    z
      .object({
        ...fieldBase,
        type: z.literal("text"),
        value: z.string().max(256).optional(),
      })
      .strict(),
    z
      .object({
        ...fieldBase,
        type: z.literal("toggle"),
        value: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        ...fieldBase,
        type: z.literal("slider"),
        min: z.number().int().safe(),
        max: z.number().int().safe(),
        value: z.number().int().safe().optional(),
      })
      .strict(),
    z
      .object({
        ...fieldBase,
        type: z.literal("select"),
        options: z.array(label).min(1).max(20),
        value: label.optional(),
      })
      .strict(),
  ])
  .refine((f) =>
    f.type === "slider"
      ? f.min < f.max &&
        (f.value === undefined || (f.value >= f.min && f.value <= f.max))
      : f.type !== "select" ||
        f.value === undefined ||
        f.options.includes(f.value),
  );

export const registry = {
  MetricGrid: z
    .object({
      title,
      metrics: z
        .array(
          z
            .object({
              label,
              value: z.union([label, z.number().finite()]),
              trend: z.enum(["up", "down", "flat"]).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12),
    })
    .strict(),
  InteractiveTable: z
    .object({
      title,
      columns: z.array(label).min(1).max(12),
      rows: z.array(z.array(cell).max(12)).max(100),
    })
    .strict()
    .refine((t) => t.rows.every((r) => r.length === t.columns.length)),
  ActionGroup: z
    .object({
      title,
      actions: z
        .array(z.object({ id: Id, label }).strict())
        .min(1)
        .max(12)
        .refine(unique),
    })
    .strict(),
  ParameterForm: z
    .object({ title, fields: z.array(field).min(1).max(12).refine(unique) })
    .strict(),
  DiffViewer: z
    .object({ title, file: label, diff: z.string().min(1).max(16000) })
    .strict(),
  CodeDiff: z
    .object({
      title,
      file: z.string().max(512).regex(/\S/),
      before: code,
      after: code,
    })
    .strict()
    .refine((props) => JSON.stringify(props).length <= SUMMARY_JSON_CHARS),
  TestResults: z
    .object({
      title,
      passed: count,
      failed: count,
      skipped: count,
      durationMs: count.optional(),
      failures: z
        .array(z.object({ name: label, output: snippet }).strict())
        .max(24)
        .optional(),
    })
    .strict()
    .refine(
      (props) =>
        Number.isSafeInteger(props.passed + props.failed + props.skipped) &&
        (props.failures?.length ?? 0) <= props.failed &&
        summaryFits(props, props.failures?.map(({ output }) => output) ?? []),
    ),
  PlanChecklist: z
    .object({
      title,
      steps: z
        .array(
          z
            .object({
              id: Id,
              label,
              status: z.enum([
                "pending",
                "running",
                "passed",
                "failed",
                "skipped",
              ]),
              notes: z.string().trim().min(1).max(800).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12)
        .refine(unique),
    })
    .strict(),
  CommandPreview: z
    .object({
      title,
      command: z.string().max(4000).regex(/\S/),
      cwd: z.string().max(512).regex(/\S/),
      risk: z.enum(["low", "medium", "high"]),
      permissions: z
        .array(label)
        .max(12)
        .refine((items) => new Set(items).size === items.length),
    })
    .strict(),
  VerificationSummary: z
    .object({
      title,
      checks: z
        .array(
          z
            .object({
              name: label,
              status: z.enum(["passed", "failed", "skipped", "running"]),
              durationMs: count,
              output: snippet,
            })
            .strict(),
        )
        .min(1)
        .max(24),
    })
    .strict()
    .refine((props) =>
      summaryFits(
        props,
        props.checks.map(({ output }) => output),
      ),
    ),
  FileChangeSummary: z
    .object({
      title,
      files: z
        .array(
          z
            .object({
              path: z.string().max(512).regex(/\S/),
              additions: count,
              deletions: count,
              status: z.enum(["added", "modified", "deleted"]),
              preview: snippet,
            })
            .strict(),
        )
        .min(1)
        .max(40),
    })
    .strict()
    .refine((props) =>
      summaryFits(
        props,
        props.files.map(({ preview }) => preview),
      ),
    ),
  WorkbenchTask: taskReference.describe(
    "Show current local task status and open that task in MARS.",
  ),
  TaskArtifacts: taskReference.describe(
    "List artifact metadata from a local task and open its existing inspector.",
  ),
};

export type ComponentName = keyof typeof registry;
export type Props<N extends ComponentName> = z.infer<(typeof registry)[N]>;
export type Component = {
  [N in ComponentName]: { name: N; props: Props<N> };
}[ComponentName];

function parseProps<N extends ComponentName>(name: N, data: unknown) {
  const parsed = registry[name].safeParse(data);
  // The schema is selected by the very same discriminant.
  return parsed.success
    ? ({ name, props: parsed.data } as Extract<Component, { name: N }>)
    : undefined;
}
export function validateComponent(name: string, data: unknown) {
  return Object.hasOwn(registry, name)
    ? parseProps(name as ComponentName, data)
    : undefined;
}

export const ActionSchema = z.discriminatedUnion("event", [
  z
    .object({
      componentId: Id,
      event: z.literal("choose"),
      payload: z.object({ id: Id }).strict(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.literal("selectRow"),
      payload: z.object({ rowIndex: z.number().int().min(0).max(99) }).strict(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.literal("submit"),
      payload: z
        .object({
          values: z
            .record(Id, value)
            .refine((v) => Object.keys(v).length <= 12),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.enum(["accept", "reject"]),
      payload: z.null(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.enum(["approvePlan", "requestPlanChanges"]),
      payload: z.null(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.enum(["allowCommandOnce", "denyCommand"]),
      payload: z.null(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.enum(["rerunVerification", "acceptVerdict"]),
      payload: z.null(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.enum(["approvePatch", "requestPatchChanges"]),
      payload: z.null(),
    })
    .strict(),
]);
export type GenUIAction = z.infer<typeof ActionSchema>;

export function acceptsAction(
  component: Component,
  action: GenUIAction,
): boolean {
  switch (component.name) {
    case "DiffViewer":
      return action.event === "accept" || action.event === "reject";
    case "PlanChecklist":
      return (
        action.event === "approvePlan" || action.event === "requestPlanChanges"
      );
    case "CommandPreview":
      return (
        action.event === "allowCommandOnce" || action.event === "denyCommand"
      );
    case "VerificationSummary":
      return (
        action.event === "rerunVerification" || action.event === "acceptVerdict"
      );
    case "FileChangeSummary":
      return (
        action.event === "approvePatch" ||
        action.event === "requestPatchChanges"
      );
    case "ActionGroup":
      return (
        action.event === "choose" &&
        component.props.actions.some((a) => a.id === action.payload.id)
      );
    case "InteractiveTable":
      return (
        action.event === "selectRow" &&
        action.payload.rowIndex < component.props.rows.length
      );
    case "ParameterForm": {
      if (action.event !== "submit") return false;
      const { values } = action.payload;
      return (
        Object.keys(values).length === component.props.fields.length &&
        component.props.fields.every((f) => {
          const v = values[f.id];
          switch (f.type) {
            case "text":
              return typeof v === "string";
            case "toggle":
              return typeof v === "boolean";
            case "slider":
              return (
                typeof v === "number" &&
                Number.isSafeInteger(v) &&
                v >= f.min &&
                v <= f.max
              );
            case "select":
              return typeof v === "string" && f.options.includes(v);
            default:
              return false;
          }
        })
      );
    }
    case "MetricGrid":
    case "CodeDiff":
    case "TestResults":
    case "WorkbenchTask":
    case "TaskArtifacts":
      return false;
  }
}
