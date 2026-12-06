import { z } from "zod";

export const componentId = z.string().regex(/^[A-Za-z][\w-]{0,63}$/);
const label = z.string().min(1).max(120);
const shortText = z.string().max(500);
const number = z.number().finite();
const scalar = z.union([shortText, number, z.boolean()]);
const choice = z.object({ id: componentId, label }).strict();
const field = { id: componentId, label };
const choicesAreUnique = (choices: { id: string }[]) =>
  new Set(choices.map(({ id }) => id)).size === choices.length;

const fields = z.discriminatedUnion("type", [
  z.object({ ...field, type: z.literal("text"), value: shortText }).strict(),
  z
    .object({ ...field, type: z.literal("toggle"), value: z.boolean() })
    .strict(),
  z
    .object({
      ...field,
      type: z.literal("select"),
      options: z.array(choice).min(1).max(20),
      value: componentId,
    })
    .strict(),
  z
    .object({
      ...field,
      type: z.literal("slider"),
      min: number,
      max: number,
      step: number.positive(),
      value: number,
    })
    .strict(),
]);

export type Field = z.infer<typeof fields>;
export type FormValues = Record<string, z.infer<typeof scalar>>;

export function validFieldValue(field: Field, value: unknown): boolean {
  switch (field.type) {
    case "text":
      return shortText.safeParse(value).success;
    case "toggle":
      return typeof value === "boolean";
    case "select":
      return field.options.some((option) => option.id === value);
    case "slider": {
      if (typeof value !== "number" || value < field.min || value > field.max)
        return false;
      const steps = (value - field.min) / field.step;
      return Math.abs(steps - Math.round(steps)) < 1e-7;
    }
  }
}

export const componentSchemas = {
  MetricGrid: z
    .object({
      title: label.optional(),
      metrics: z
        .array(
          z
            .object({
              label,
              value: z.union([label, number]),
              trend: z.enum(["up", "down", "flat"]).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12),
    })
    .strict()
    .describe("Display key metrics."),
  InteractiveTable: z
    .object({
      title: label.optional(),
      columns: z.array(label).min(1).max(12),
      rows: z.array(z.array(scalar).min(1).max(12)).max(100),
    })
    .strict()
    .refine(({ columns, rows }) =>
      rows.every((row) => row.length === columns.length),
    )
    .describe(
      "Display searchable, sortable rows; each row must match columns in width.",
    ),
  ActionGroup: z
    .object({
      title: label.optional(),
      actions: z.array(choice).min(1).max(8),
    })
    .strict()
    .refine(({ actions }) => choicesAreUnique(actions))
    .describe("Offer a choice of quick replies; action IDs must be unique."),
  ParameterForm: z
    .object({
      title: label.optional(),
      fields: z.array(fields).min(1).max(12),
    })
    .strict()
    .refine(
      ({ fields }) =>
        choicesAreUnique(fields) &&
        fields.every(
          (field) =>
            (field.type !== "select" || choicesAreUnique(field.options)) &&
            (field.type !== "slider" || field.min < field.max) &&
            validFieldValue(field, field.value),
        ),
    )
    .describe(
      "Collect parameters. Use unique field/option IDs, valid defaults, and slider min < max with a step-aligned value.",
    ),
  DiffViewer: z
    .object({
      path: label,
      diff: z.string().min(1).max(20_000),
    })
    .strict()
    .describe(
      "Preview a unified diff for review; decisions do not modify files.",
    ),
} as const;

export type ComponentName = keyof typeof componentSchemas;
export type ComponentProps<K extends ComponentName> = z.infer<
  (typeof componentSchemas)[K]
>;
export type GenUIComponent = {
  [K in ComponentName]: { name: K; props: ComponentProps<K> };
}[ComponentName];

function component<K extends ComponentName>(name: K, raw: unknown) {
  const schema: z.ZodType<ComponentProps<K>> = componentSchemas[
    name
  ] as z.ZodType<ComponentProps<K>>;
  const props = schema.safeParse(raw);
  return props.success ? { name, props: props.data } : null;
}

export function validateComponent(
  name: string,
  raw: unknown,
): GenUIComponent | null {
  switch (name) {
    case "MetricGrid":
      return component("MetricGrid", raw);
    case "InteractiveTable":
      return component("InteractiveTable", raw);
    case "ActionGroup":
      return component("ActionGroup", raw);
    case "ParameterForm":
      return component("ParameterForm", raw);
    case "DiffViewer":
      return component("DiffViewer", raw);
    default:
      return null;
  }
}

export const GenUIActionSchema = z.discriminatedUnion("event", [
  z
    .object({ componentId, event: z.literal("choose"), payload: componentId })
    .strict(),
  z
    .object({
      componentId,
      event: z.literal("select"),
      payload: z.number().int().min(0).max(99),
    })
    .strict(),
  z
    .object({
      componentId,
      event: z.literal("submit"),
      payload: z
        .record(componentId, scalar)
        .refine((value) => Object.keys(value).length <= 12),
    })
    .strict(),
  z
    .object({ componentId, event: z.literal("accept"), payload: z.null() })
    .strict(),
  z
    .object({ componentId, event: z.literal("reject"), payload: z.null() })
    .strict(),
]);
export type GenUIAction = z.infer<typeof GenUIActionSchema>;
