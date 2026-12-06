import { z } from "zod";
import { componentId, componentSchemas } from "./registry";

function describe(schema: z.ZodTypeAny): string {
  if (schema === componentId) return "ID";
  if (schema instanceof z.ZodEffects) return describe(schema.innerType());
  if (schema instanceof z.ZodObject)
    return (
      "{" +
      Object.entries<z.ZodTypeAny>(schema.shape)
        .map(([key, value]) =>
          value instanceof z.ZodOptional
            ? `${key}?: ${describe(value.unwrap())}`
            : `${key}: ${describe(value)}`,
        )
        .join(", ") +
      "}"
    );
  if (schema instanceof z.ZodArray) {
    const { minLength, maxLength } = schema._def;
    return (
      "[" +
      describe(schema.element) +
      "] (" +
      (minLength?.value ?? 0) +
      "–" +
      maxLength?.value +
      " items)"
    );
  }
  if (schema instanceof z.ZodDiscriminatedUnion || schema instanceof z.ZodUnion)
    return schema.options.map(describe).join(" | ");
  if (schema instanceof z.ZodEnum)
    return schema.options
      .map((value: string) => JSON.stringify(value))
      .join(" | ");
  if (schema instanceof z.ZodLiteral) return JSON.stringify(schema.value);
  if (schema instanceof z.ZodString)
    return `string (${schema.minLength ?? 0}–${schema.maxLength} chars)`;
  if (schema instanceof z.ZodNumber)
    return schema.minValue === 0 ? "positive number" : "number";
  if (schema instanceof z.ZodBoolean) return "boolean";
  throw new Error("Gen UI prompt cannot describe a registry schema.");
}

export function buildGenUISystemPrompt(): string {
  return [
    "Use native <gen-ui> components for structured data, multi-step choices, approvals, configuration forms, and metrics. Keep explanations, summaries, and inline code in standard Markdown.",
    'Insert each component between Markdown blocks as <gen-ui name="ComponentName" id="unique_id">{...}</gen-ui>. Do not wrap components in Markdown code fences.',
    "Use valid JSON with double-quoted keys and strings. No comments, trailing commas, extra keys, or HTML. Escape newlines in JSON strings and encode literal < in strings as \\u003c.",
    "Match the exact shapes below (? = optional; omit absent values). IDs start with a letter and contain only letters, digits, underscores, or hyphens (max 64); component IDs must be unique within the message.",
    ...Object.entries(componentSchemas).map(
      ([name, schema]) =>
        `${name}: ${describe(schema)} — ${schema.description}`,
    ),
    "When the user interacts, MARS sends a structured user action with the source message index, componentId, event, and payload. Acknowledge or continue from the action; it does not itself execute tools or apply changes.",
  ].join("\n");
}
