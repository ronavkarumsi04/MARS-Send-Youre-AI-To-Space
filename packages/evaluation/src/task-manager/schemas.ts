import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import { HeldOutTaskSchema, requestSha256 } from "@mars/datasets";
import { z } from "zod";

export const EVAL_TASK_SCHEMA = "mars.eval-task/v1";
export const EVAL_TASK_REPOSITORY_SCHEMA = "mars.eval-task-repository/v1";

const TaskIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/);
const GitShaSchema = z.string().regex(/^[a-f0-9]{40}$/);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const SafePathSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\w.@-]+(?:\/[\w.@-]+)*$/)
  .refine(
    (value) =>
      !value
        .split("/")
        .some((part) => [".", "..", ".git"].includes(part.toLowerCase())),
    "Path must not contain '.', '..' or '.git' segments.",
  );

export const EvalTaskSplitSchema = z.enum([
  "development",
  "validation",
  "final",
]);
export type EvalTaskSplit = z.infer<typeof EvalTaskSplitSchema>;

export const EvalTaskStatusSchema = z.enum(["pending", "approved", "archived"]);
export type EvalTaskStatus = z.infer<typeof EvalTaskStatusSchema>;

export const EvalProblemTypeSchema = z.enum([
  "bugfix",
  "feature",
  "refactor",
  "performance",
  "security",
  "testing",
  "migration",
  "tooling",
  "other",
]);
export type EvalProblemType = z.infer<typeof EvalProblemTypeSchema>;

export const EvalComplexityLevelSchema = z.enum(["light", "medium", "heavy"]);
export type EvalComplexityLevel = z.infer<typeof EvalComplexityLevelSchema>;

export const RepositorySnapshotSchema = z
  .object({
    commit: GitShaSchema,
    parent_commit: GitShaSchema.optional(),
    tree_sha256: Sha256Schema.optional(),
    ref: z.string().min(1).max(256).optional(),
  })
  .strict();
export type RepositorySnapshot = z.infer<typeof RepositorySnapshotSchema>;

export const EvalTaskRepositoryRefSchema = z
  .object({
    id: TaskIdSchema,
    url: z.string().url(),
    snapshot: RepositorySnapshotSchema,
  })
  .strict();
export type EvalTaskRepositoryRef = z.infer<typeof EvalTaskRepositoryRefSchema>;

export const EvalTaskCategorizationSchema = z
  .object({
    language: z.string().min(1).max(64).toLowerCase(),
    frameworks: z.array(z.string().min(1).max(64).toLowerCase()).max(32),
    problem_type: EvalProblemTypeSchema,
    tags: z.array(z.string().min(1).max(64).toLowerCase()).max(64).default([]),
  })
  .strict();
export type EvalTaskCategorization = z.infer<
  typeof EvalTaskCategorizationSchema
>;

export const ComplexitySignalsSchema = z
  .object({
    estimated_files: z.number().int().nonnegative(),
    estimated_diff_lines: z.number().int().nonnegative(),
    cross_module: z.boolean(),
    requires_new_tests: z.boolean(),
    dependency_changes: z.boolean(),
  })
  .strict();
export type ComplexitySignals = z.infer<typeof ComplexitySignalsSchema>;

export const EvalTaskComplexitySchema = z
  .object({
    level: EvalComplexityLevelSchema,
    score: z.number().min(0).max(100),
    signals: ComplexitySignalsSchema,
    source: z.enum(["estimated", "manual"]),
  })
  .strict();
export type EvalTaskComplexity = z.infer<typeof EvalTaskComplexitySchema>;

export const ExpectedOutcomeSchema = z
  .object({
    verification_commands: z.array(z.string().min(1).max(1024)).min(1).max(32),
    required_tests: z.array(z.string().min(1).max(512)).max(128).default([]),
    acceptance_criteria: z.array(z.string().min(1).max(1024)).min(1).max(64),
    forbidden_paths: z.array(SafePathSchema).max(64).default([]),
    expected_patch_sha256: Sha256Schema.optional(),
  })
  .strict();
export type ExpectedOutcome = z.infer<typeof ExpectedOutcomeSchema>;

export const EvalTaskProvenanceSchema = z
  .object({
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
    approved_at: z.string().datetime({ offset: true }).optional(),
    approved_by: z.string().min(1).max(128).optional(),
    source_task_id: TaskIdSchema.optional(),
  })
  .strict();
export type EvalTaskProvenance = z.infer<typeof EvalTaskProvenanceSchema>;

export const EvalTaskDefinitionSchema = z
  .object({
    schema: z.literal(EVAL_TASK_SCHEMA),
    task_id: TaskIdSchema,
    version: z.number().int().positive(),
    definition_sha256: Sha256Schema,
    status: EvalTaskStatusSchema,
    split: EvalTaskSplitSchema,
    repository: EvalTaskRepositoryRefSchema,
    categorization: EvalTaskCategorizationSchema,
    complexity: EvalTaskComplexitySchema,
    request: HeldOutTaskSchema.shape.request,
    request_sha256: Sha256Schema,
    target_paths: z.array(SafePathSchema).min(1).max(100),
    expected_outcome: ExpectedOutcomeSchema,
    provenance: EvalTaskProvenanceSchema,
  })
  .strict();
export type EvalTaskDefinition = z.infer<typeof EvalTaskDefinitionSchema>;

export const EvalTaskVersionRecordSchema = z
  .object({
    version: z.number().int().positive(),
    definition_sha256: Sha256Schema,
    snapshot_commit: GitShaSchema,
    recorded_at: z.string().datetime({ offset: true }),
    reason: z.string().min(1).max(512),
    task: EvalTaskDefinitionSchema,
  })
  .strict();
export type EvalTaskVersionRecord = z.infer<typeof EvalTaskVersionRecordSchema>;

export const EvalTaskRepositoryStateSchema = z
  .object({
    schema: z.literal(EVAL_TASK_REPOSITORY_SCHEMA),
    repository_id: TaskIdSchema,
    updated_at: z.string().datetime({ offset: true }),
    tasks: z.record(TaskIdSchema, EvalTaskDefinitionSchema),
    versions: z.record(TaskIdSchema, z.array(EvalTaskVersionRecordSchema)),
  })
  .strict();
export type EvalTaskRepositoryState = z.infer<
  typeof EvalTaskRepositoryStateSchema
>;

/** Compute a deterministic content digest for a task definition (excluding mutable version/audit metadata). */
export function computeTaskDefinitionSha256(
  task: Pick<
    EvalTaskDefinition,
    | "task_id"
    | "split"
    | "repository"
    | "categorization"
    | "complexity"
    | "request"
    | "target_paths"
    | "expected_outcome"
  >,
): string {
  return sha256(
    canonicalJson({
      task_id: task.task_id,
      split: task.split,
      repository: task.repository,
      categorization: {
        language: task.categorization.language,
        frameworks: [...task.categorization.frameworks].sort(),
        problem_type: task.categorization.problem_type,
        tags: [...task.categorization.tags].sort(),
      },
      complexity: task.complexity,
      request_sha256: requestSha256(task.request),
      target_paths: [...task.target_paths].sort(),
      expected_outcome: task.expected_outcome,
    }),
  );
}
