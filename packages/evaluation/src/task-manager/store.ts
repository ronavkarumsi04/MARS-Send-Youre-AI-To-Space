import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import {
  createHeldOutGuard,
  HELD_OUT_SPLIT_SCHEMA,
  type HeldOutSplit,
  requestSha256,
} from "@mars/datasets";
import { categorizeTask, estimateTaskComplexity } from "./classify";
import {
  DEFAULT_NEAR_DUPLICATE_THRESHOLD,
  type DuplicateMatch,
  detectDuplicates,
  findRepositoryDuplicates,
} from "./dedup";
import {
  computeTaskDefinitionSha256,
  EVAL_TASK_REPOSITORY_SCHEMA,
  EVAL_TASK_SCHEMA,
  type EvalComplexityLevel,
  type EvalProblemType,
  type EvalTaskCategorization,
  type EvalTaskDefinition,
  EvalTaskDefinitionSchema,
  type EvalTaskRepositoryRef,
  type EvalTaskRepositoryState,
  EvalTaskRepositoryStateSchema,
  type EvalTaskSplit,
  type EvalTaskStatus,
  type EvalTaskVersionRecord,
  type ExpectedOutcome,
} from "./schemas";

export class EvalTaskRepositoryError extends Error {
  constructor(
    readonly code:
      | "duplicate_task"
      | "task_not_found"
      | "invalid_transition"
      | "split_contamination",
    message: string,
    readonly duplicates: DuplicateMatch[] = [],
  ) {
    super(message);
    this.name = "EvalTaskRepositoryError";
  }
}

export interface RegisterEvalTaskInput {
  task_id: string;
  split: EvalTaskSplit;
  status?: EvalTaskStatus;
  repository: EvalTaskRepositoryRef;
  request: string;
  target_paths: string[];
  expected_outcome: ExpectedOutcome;
  categorization?: Partial<EvalTaskCategorization>;
  complexity_level?: EvalComplexityLevel;
  estimated_diff_lines?: number;
  approved_by?: string;
  source_task_id?: string;
  reason?: string;
}

export interface UpdateEvalTaskInput {
  split?: EvalTaskSplit;
  repository?: EvalTaskRepositoryRef;
  request?: string;
  target_paths?: string[];
  expected_outcome?: ExpectedOutcome;
  categorization?: Partial<EvalTaskCategorization>;
  complexity_level?: EvalComplexityLevel;
  estimated_diff_lines?: number;
  reason: string;
}

export interface ListEvalTasksFilter {
  split?: EvalTaskSplit | readonly EvalTaskSplit[];
  status?: EvalTaskStatus | readonly EvalTaskStatus[];
  language?: string;
  framework?: string;
  problem_type?: EvalProblemType;
  complexity?: EvalComplexityLevel;
  repository_id?: string;
}

export interface SplitSummary {
  development: number;
  validation: number;
  final: number;
  total: number;
  approved: number;
  pending: number;
  archived: number;
}

export class EvalTaskRepository {
  private state: EvalTaskRepositoryState;

  constructor(
    state: EvalTaskRepositoryState,
    private readonly filePath?: string,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.state = EvalTaskRepositoryStateSchema.parse(state);
  }

  static create(
    repositoryId = "mars-eval-tasks",
    options: { filePath?: string; clock?: () => Date } = {},
  ): EvalTaskRepository {
    const now = (options.clock ?? (() => new Date()))().toISOString();
    return new EvalTaskRepository(
      {
        schema: EVAL_TASK_REPOSITORY_SCHEMA,
        repository_id: repositoryId,
        updated_at: now,
        tasks: {},
        versions: {},
      },
      options.filePath,
      options.clock,
    );
  }

  static async open(
    filePath: string,
    options: { repositoryId?: string; clock?: () => Date } = {},
  ): Promise<EvalTaskRepository> {
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = EvalTaskRepositoryStateSchema.parse(JSON.parse(raw));
      return new EvalTaskRepository(parsed, filePath, options.clock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return EvalTaskRepository.create(
          options.repositoryId ?? "mars-eval-tasks",
          {
            filePath,
            ...(options.clock !== undefined ? { clock: options.clock } : {}),
          },
        );
      }
      throw error;
    }
  }

  async save(targetPath = this.filePath): Promise<void> {
    if (!targetPath) {
      throw new Error("No file path configured for EvalTaskRepository.save().");
    }
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
    const tmp = `${targetPath}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await rename(tmp, targetPath);
  }

  snapshot(): EvalTaskRepositoryState {
    return structuredClone(this.state);
  }

  sha256(): string {
    return sha256(canonicalJson(this.state));
  }

  get(taskId: string): EvalTaskDefinition | undefined {
    const task = this.state.tasks[taskId];
    return task ? structuredClone(task) : undefined;
  }

  getVersions(taskId: string): EvalTaskVersionRecord[] {
    return structuredClone(this.state.versions[taskId] ?? []);
  }

  list(filter: ListEvalTasksFilter = {}): EvalTaskDefinition[] {
    const splits = filter.split
      ? new Set(Array.isArray(filter.split) ? filter.split : [filter.split])
      : undefined;
    const statuses = filter.status
      ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
      : undefined;
    const lang = filter.language?.toLowerCase();
    const framework = filter.framework?.toLowerCase();

    return Object.values(this.state.tasks)
      .filter((task) => {
        if (splits && !splits.has(task.split)) return false;
        if (statuses && !statuses.has(task.status)) return false;
        if (lang && task.categorization.language !== lang) return false;
        if (framework && !task.categorization.frameworks.includes(framework))
          return false;
        if (
          filter.problem_type &&
          task.categorization.problem_type !== filter.problem_type
        )
          return false;
        if (filter.complexity && task.complexity.level !== filter.complexity)
          return false;
        if (filter.repository_id && task.repository.id !== filter.repository_id)
          return false;
        return true;
      })
      .sort((a, b) => a.task_id.localeCompare(b.task_id))
      .map((task) => structuredClone(task));
  }

  summary(): SplitSummary {
    const all = Object.values(this.state.tasks);
    return {
      development: all.filter((t) => t.split === "development").length,
      validation: all.filter((t) => t.split === "validation").length,
      final: all.filter((t) => t.split === "final").length,
      total: all.length,
      approved: all.filter((t) => t.status === "approved").length,
      pending: all.filter((t) => t.status === "pending").length,
      archived: all.filter((t) => t.status === "archived").length,
    };
  }

  checkDuplicates(
    candidate: {
      task_id?: string;
      request: string;
      repository_id: string;
      snapshot_commit: string;
      target_paths: readonly string[];
    },
    options: { nearDuplicateThreshold?: number; ignoreTaskId?: string } = {},
  ): DuplicateMatch[] {
    return detectDuplicates(
      candidate,
      Object.values(this.state.tasks),
      options,
    );
  }

  findAllDuplicates(options: { nearDuplicateThreshold?: number } = {}) {
    return findRepositoryDuplicates(Object.values(this.state.tasks), options);
  }

  registerTask(
    input: RegisterEvalTaskInput,
    options: {
      nearDuplicateThreshold?: number;
      allowNearDuplicate?: boolean;
    } = {},
  ): EvalTaskDefinition {
    const duplicates = this.checkDuplicates(
      {
        task_id: input.task_id,
        request: input.request,
        repository_id: input.repository.id,
        snapshot_commit: input.repository.snapshot.commit,
        target_paths: input.target_paths,
      },
      {
        nearDuplicateThreshold:
          options.nearDuplicateThreshold ?? DEFAULT_NEAR_DUPLICATE_THRESHOLD,
      },
    );
    const blocking = options.allowNearDuplicate
      ? duplicates.filter((d) => d.kind !== "near_duplicate")
      : duplicates;
    if (blocking.length > 0) {
      throw new EvalTaskRepositoryError(
        "duplicate_task",
        blocking.map((d) => d.reason).join(" "),
        blocking,
      );
    }

    const now = this.clock().toISOString();
    const categorization = categorizeTask({
      request: input.request,
      target_paths: input.target_paths,
      repository_url: input.repository.url,
      ...(input.categorization?.language !== undefined
        ? { language: input.categorization.language }
        : {}),
      ...(input.categorization?.frameworks !== undefined
        ? { frameworks: input.categorization.frameworks }
        : {}),
      ...(input.categorization?.problem_type !== undefined
        ? { problem_type: input.categorization.problem_type }
        : {}),
      ...(input.categorization?.tags !== undefined
        ? { tags: input.categorization.tags }
        : {}),
    });
    const complexity = estimateTaskComplexity({
      request: input.request,
      target_paths: input.target_paths,
      repository_url: input.repository.url,
      categorization,
      ...(input.complexity_level !== undefined
        ? { manual_level: input.complexity_level }
        : {}),
      ...(input.estimated_diff_lines !== undefined
        ? { estimated_diff_lines: input.estimated_diff_lines }
        : {}),
    });
    const status: EvalTaskStatus = input.status ?? "pending";
    const sortedPaths = [...new Set(input.target_paths)].sort();
    const base = {
      task_id: input.task_id,
      split: input.split,
      repository: input.repository,
      categorization,
      complexity,
      request: input.request,
      target_paths: sortedPaths,
      expected_outcome: input.expected_outcome,
    };
    const definition_sha256 = computeTaskDefinitionSha256(base);
    const task = EvalTaskDefinitionSchema.parse({
      schema: EVAL_TASK_SCHEMA,
      ...base,
      version: 1,
      definition_sha256,
      status,
      request_sha256: requestSha256(input.request),
      provenance: {
        created_at: now,
        updated_at: now,
        ...(status === "approved"
          ? {
              approved_at: now,
              ...(input.approved_by ? { approved_by: input.approved_by } : {}),
            }
          : {}),
        ...(input.source_task_id
          ? { source_task_id: input.source_task_id }
          : {}),
      },
    });

    this.state.tasks[task.task_id] = task;
    this.state.versions[task.task_id] = [
      {
        version: 1,
        definition_sha256: task.definition_sha256,
        snapshot_commit: task.repository.snapshot.commit,
        recorded_at: now,
        reason: input.reason ?? "Initial task registration",
        task: structuredClone(task),
      },
    ];
    this.state.updated_at = now;
    return structuredClone(task);
  }

  approveTask(taskId: string, approvedBy: string): EvalTaskDefinition {
    const existing = this.state.tasks[taskId];
    if (!existing) {
      throw new EvalTaskRepositoryError(
        "task_not_found",
        `Evaluation task '${taskId}' does not exist.`,
      );
    }
    if (existing.status === "archived") {
      throw new EvalTaskRepositoryError(
        "invalid_transition",
        `Cannot approve archived task '${taskId}'.`,
      );
    }
    const now = this.clock().toISOString();
    const updated: EvalTaskDefinition = EvalTaskDefinitionSchema.parse({
      ...existing,
      status: "approved",
      provenance: {
        ...existing.provenance,
        updated_at: now,
        approved_at: now,
        approved_by: approvedBy,
      },
    });
    this.state.tasks[taskId] = updated;
    this.state.updated_at = now;
    return structuredClone(updated);
  }

  archiveTask(taskId: string): EvalTaskDefinition {
    const existing = this.state.tasks[taskId];
    if (!existing) {
      throw new EvalTaskRepositoryError(
        "task_not_found",
        `Evaluation task '${taskId}' does not exist.`,
      );
    }
    const now = this.clock().toISOString();
    const updated: EvalTaskDefinition = EvalTaskDefinitionSchema.parse({
      ...existing,
      status: "archived",
      provenance: {
        ...existing.provenance,
        updated_at: now,
      },
    });
    this.state.tasks[taskId] = updated;
    this.state.updated_at = now;
    return structuredClone(updated);
  }

  updateTask(
    taskId: string,
    patch: UpdateEvalTaskInput,
    options: {
      nearDuplicateThreshold?: number;
      allowNearDuplicate?: boolean;
    } = {},
  ): EvalTaskDefinition {
    const existing = this.state.tasks[taskId];
    if (!existing) {
      throw new EvalTaskRepositoryError(
        "task_not_found",
        `Evaluation task '${taskId}' does not exist.`,
      );
    }

    const nextRequest = patch.request ?? existing.request;
    const nextRepo = patch.repository ?? existing.repository;
    const nextPaths = patch.target_paths
      ? [...new Set(patch.target_paths)].sort()
      : existing.target_paths;
    const nextSplit = patch.split ?? existing.split;
    const nextOutcome = patch.expected_outcome ?? existing.expected_outcome;

    const duplicates = this.checkDuplicates(
      {
        task_id: taskId,
        request: nextRequest,
        repository_id: nextRepo.id,
        snapshot_commit: nextRepo.snapshot.commit,
        target_paths: nextPaths,
      },
      {
        nearDuplicateThreshold:
          options.nearDuplicateThreshold ?? DEFAULT_NEAR_DUPLICATE_THRESHOLD,
        ignoreTaskId: taskId,
      },
    );
    const blocking = options.allowNearDuplicate
      ? duplicates.filter((d) => d.kind !== "near_duplicate")
      : duplicates;
    if (blocking.length > 0) {
      throw new EvalTaskRepositoryError(
        "duplicate_task",
        blocking.map((d) => d.reason).join(" "),
        blocking,
      );
    }

    const nextCategorization = categorizeTask({
      request: nextRequest,
      target_paths: nextPaths,
      repository_url: nextRepo.url,
      language:
        patch.categorization?.language ?? existing.categorization.language,
      frameworks:
        patch.categorization?.frameworks ?? existing.categorization.frameworks,
      problem_type:
        patch.categorization?.problem_type ??
        existing.categorization.problem_type,
      tags: patch.categorization?.tags ?? existing.categorization.tags,
    });
    const manualLevel =
      patch.complexity_level ??
      (existing.complexity.source === "manual"
        ? existing.complexity.level
        : undefined);
    const nextComplexity = estimateTaskComplexity({
      request: nextRequest,
      target_paths: nextPaths,
      repository_url: nextRepo.url,
      categorization: nextCategorization,
      ...(manualLevel !== undefined ? { manual_level: manualLevel } : {}),
      estimated_diff_lines:
        patch.estimated_diff_lines ??
        existing.complexity.signals.estimated_diff_lines,
    });

    const base = {
      task_id: taskId,
      split: nextSplit,
      repository: nextRepo,
      categorization: nextCategorization,
      complexity: nextComplexity,
      request: nextRequest,
      target_paths: nextPaths,
      expected_outcome: nextOutcome,
    };
    const definition_sha256 = computeTaskDefinitionSha256(base);
    const now = this.clock().toISOString();
    const nextVersion = existing.version + 1;
    const updated = EvalTaskDefinitionSchema.parse({
      schema: EVAL_TASK_SCHEMA,
      ...base,
      version: nextVersion,
      definition_sha256,
      status: existing.status,
      request_sha256: requestSha256(nextRequest),
      provenance: {
        ...existing.provenance,
        updated_at: now,
      },
    });

    this.state.tasks[taskId] = updated;
    const history = this.state.versions[taskId] ?? [];
    history.push({
      version: nextVersion,
      definition_sha256: updated.definition_sha256,
      snapshot_commit: updated.repository.snapshot.commit,
      recorded_at: now,
      reason: patch.reason,
      task: structuredClone(updated),
    });
    this.state.versions[taskId] = history;
    this.state.updated_at = now;
    return structuredClone(updated);
  }

  /**
   * Export an approved dataset split as a `@mars/datasets` HeldOutSplit and guard
   * so downstream training/benchmark pipelines can enforce contamination checks.
   */
  exportHeldOutSplit(
    split: EvalTaskSplit,
    options: { splitId?: string; approvedOnly?: boolean } = {},
  ): {
    heldOutSplit: HeldOutSplit;
    guard: ReturnType<typeof createHeldOutGuard>;
  } {
    const tasks = this.list({
      split,
      ...(options.approvedOnly === false ? {} : { status: "approved" }),
    });
    if (tasks.length === 0) {
      throw new EvalTaskRepositoryError(
        "task_not_found",
        `No eligible tasks in split '${split}'.`,
      );
    }
    const heldOutSplit: HeldOutSplit = {
      schema: HELD_OUT_SPLIT_SCHEMA,
      split_id: options.splitId ?? `${this.state.repository_id}:${split}`,
      tasks: tasks.map((task) => ({
        task_id: task.task_id,
        domain: `code/${task.categorization.language.replace(/[^a-z0-9._-]/g, "-") || "other"}`,
        role: "worker" as const,
        complexity: task.complexity.level,
        request: task.request,
      })),
    };
    return {
      heldOutSplit,
      guard: createHeldOutGuard(heldOutSplit),
    };
  }

  /** Verify there is no cross-split leakage (request hash or near-duplicate) across dev, validation, and final. */
  validateSplitIsolation(options: { nearDuplicateThreshold?: number } = {}): {
    clean: boolean;
    cross_split_duplicates: ReturnType<typeof findRepositoryDuplicates>;
  } {
    const allDuplicates = this.findAllDuplicates(options);
    const crossSplit = allDuplicates.filter((pair) => {
      const left = this.state.tasks[pair.left_task_id];
      const right = this.state.tasks[pair.right_task_id];
      return left && right && left.split !== right.split;
    });
    return {
      clean: crossSplit.length === 0,
      cross_split_duplicates: crossSplit,
    };
  }
}
