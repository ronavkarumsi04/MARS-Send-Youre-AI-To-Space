import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import { z } from "zod";
import { EvalTaskDefinitionSchema } from "../task-manager/schemas";
import { MarsBenchExperimentIdSchema } from "./configs";

export const MARS_BENCH_MANIFEST_SCHEMA = "mars.bench-manifest/v1";
export const MARS_BENCH_TRIAL_SCHEMA = "mars.bench-trial/v1";
export const MARS_BENCH_REPORT_SCHEMA = "mars.bench-report/v1";

const IdSchema = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/);
const GitShaSchema = z.string().regex(/^[a-f0-9]{40}$/);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const UsdSchema = z.number().finite().nonnegative();
const PositiveIntSchema = z.number().int().positive().safe();

export const MarsBenchModelConfigSchema = z
  .object({
    model_id: z.string().min(1).max(256),
    provider_id: z.string().min(1).max(128),
    temperature: z.number().min(0).max(2).default(0),
    max_output_tokens: PositiveIntSchema,
    request_timeout_ms: PositiveIntSchema,
  })
  .strict();
export type MarsBenchModelConfig = z.infer<typeof MarsBenchModelConfigSchema>;

export const MarsBenchBudgetSchema = z
  .object({
    max_tokens: PositiveIntSchema,
    max_usd: UsdSchema,
    max_duration_ms: PositiveIntSchema,
  })
  .strict();
export type MarsBenchBudget = z.infer<typeof MarsBenchBudgetSchema>;

export const MarsBenchRepoPinSchema = z
  .object({
    id: IdSchema,
    url: z.string().url(),
    commit: GitShaSchema,
    language: z.string().min(1).max(64).toLowerCase(),
  })
  .strict();
export type MarsBenchRepoPin = z.infer<typeof MarsBenchRepoPinSchema>;

export const MarsBenchContaminationGuardSchema = z
  .object({
    excluded_task_ids: z.array(z.string().min(1)).default([]),
    excluded_request_sha256s: z.array(Sha256Schema).default([]),
    excluded_commits: z.array(GitShaSchema).default([]),
    training_lineage: z
      .object({
        task_ids: z.array(z.string()),
        requests: z.array(z.string()).optional(),
        request_sha256s: z.array(Sha256Schema).optional(),
        dataset_sha256s: z.array(Sha256Schema).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type MarsBenchContaminationGuard = z.infer<
  typeof MarsBenchContaminationGuardSchema
>;

export const MarsBenchManifestSchema = z
  .object({
    schema: z.literal(MARS_BENCH_MANIFEST_SCHEMA),
    benchmark_id: IdSchema,
    created_at: z.string().datetime({ offset: true }),
    seed: z.string().min(1).max(256),
    repeats: PositiveIntSchema.max(32).default(1),
    /** MARS Bench only permits unseen splits; development tasks are refused. */
    split: z.enum(["validation", "final"]),
    repositories: z.array(MarsBenchRepoPinSchema).min(1).max(128),
    experiments: z
      .array(MarsBenchExperimentIdSchema)
      .min(1)
      .max(9)
      .refine((items) => new Set(items).size === items.length, {
        message: "Duplicate experiment id in manifest.",
      }),
    model: MarsBenchModelConfigSchema,
    budget_per_task: MarsBenchBudgetSchema,
    max_total_usd: UsdSchema,
    tasks: z
      .array(EvalTaskDefinitionSchema)
      .min(1)
      .max(2048)
      .refine(
        (items) =>
          new Set(items.map((item) => item.task_id)).size === items.length,
        { message: "Duplicate task_id in manifest." },
      ),
    contamination_guards: MarsBenchContaminationGuardSchema.optional(),
  })
  .strict();
export type MarsBenchManifest = z.infer<typeof MarsBenchManifestSchema>;
export type MarsBenchManifestInput = z.input<typeof MarsBenchManifestSchema>;

export const HumanInterventionSchema = z
  .object({
    approvals: z.number().int().nonnegative().default(0),
    clarifications: z.number().int().nonnegative().default(0),
    manual_edits: z.number().int().nonnegative().default(0),
    escalations: z.number().int().nonnegative().default(0),
    intervention_time_ms: z.number().int().nonnegative().default(0),
  })
  .strict();
export type HumanIntervention = z.infer<typeof HumanInterventionSchema>;

export const MarsBenchTrialStatusSchema = z.enum([
  "completed",
  "failed",
  "timeout",
  "budget_exhausted",
  "provider_error",
  "aborted",
]);
export type MarsBenchTrialStatus = z.infer<typeof MarsBenchTrialStatusSchema>;

export const MarsBenchFailureCategorySchema = z.enum([
  "none",
  "wrong_patch",
  "no_patch",
  "test_failure",
  "edit_tool",
  "budget",
  "timeout",
  "provider_error",
  "runtime",
  "infra",
]);
export type MarsBenchFailureCategory = z.infer<
  typeof MarsBenchFailureCategorySchema
>;

export const MarsBenchTrialRecordSchema = z
  .object({
    schema: z.literal(MARS_BENCH_TRIAL_SCHEMA),
    experiment_id: MarsBenchExperimentIdSchema,
    task_id: IdSchema,
    task_version: PositiveIntSchema,
    task_definition_sha256: Sha256Schema,
    repository_id: IdSchema,
    snapshot_commit: GitShaSchema,
    repeat: z.number().int().nonnegative(),
    seed: z.number().int().nonnegative(),
    model_id: z.string().min(1),
    status: MarsBenchTrialStatusSchema,
    verified: z.boolean(),
    failure_category: MarsBenchFailureCategorySchema,
    cost_usd: UsdSchema,
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    wall_ms: z.number().nonnegative(),
    turns: z.number().int().nonnegative(),
    human_interventions: HumanInterventionSchema,
    error_message: z.string().max(2000).optional(),
    transcript_path: z.string().max(512).optional(),
  })
  .strict();
export type MarsBenchTrialRecord = z.infer<typeof MarsBenchTrialRecordSchema>;

export function totalHumanInterventions(h: HumanIntervention): number {
  return h.approvals + h.clarifications + h.manual_edits + h.escalations;
}

export function computeManifestSha256(manifest: MarsBenchManifest): string {
  return sha256(canonicalJson(manifest));
}
