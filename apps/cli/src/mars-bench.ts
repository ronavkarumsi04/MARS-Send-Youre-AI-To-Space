import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createOfflineMarsBenchExecutor,
  type EvalTaskDefinition,
  EvalTaskRepository,
  MARS_BENCH_EXPERIMENT_IDS,
  MARS_BENCH_MANIFEST_SCHEMA,
  type MarsBenchExperimentId,
  MarsBenchExperimentIdSchema,
  type MarsBenchRepoPin,
  matchEvaluationTasksForSkill,
  runMarsBench,
} from "@mars/evaluation";
import { parseArgs } from "./cli-args";
import { CliUsageError } from "./cli-errors";
import { MARS_BENCH_TASKS_USAGE, MARS_BENCH_USAGE } from "./usage";

export async function runBenchTasks(
  args: string[],
  out: (line: string) => void,
): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      store: { type: "string" },
      split: { type: "string" },
      status: { type: "string" },
      language: { type: "string" },
      framework: { type: "string" },
      skill: { type: "string" },
      "skill-name": { type: "string" },
      evidence: { type: "string" },
      "min-tasks": { type: "string" },
      "max-tasks": { type: "string" },
      task: { type: "string" },
      approve: { type: "boolean" },
      "approved-by": { type: "string" },
      threshold: { type: "string" },
    },
  });
  const subcommand = positionals[0];
  if (values.help || !subcommand) {
    out(MARS_BENCH_TASKS_USAGE);
    return;
  }
  if (!values.store) {
    throw new CliUsageError("--store FILE is required for mars bench tasks.");
  }
  const storePath = resolve(values.store);
  const repo = await EvalTaskRepository.open(storePath);

  if (subcommand === "list") {
    const tasks = repo.list({
      ...(values.split
        ? { split: values.split as "development" | "validation" | "final" }
        : {}),
      ...(values.status
        ? { status: values.status as "pending" | "approved" | "archived" }
        : {}),
      ...(values.language ? { language: values.language } : {}),
      ...(values.framework ? { framework: values.framework } : {}),
    });
    out(
      JSON.stringify(
        {
          summary: repo.summary(),
          sha256: repo.sha256(),
          tasks,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (subcommand === "add") {
    if (!values.task) {
      throw new CliUsageError("mars bench tasks add requires --task FILE.");
    }
    const raw = JSON.parse(await readFile(resolve(values.task), "utf8"));
    const registered = repo.registerTask({
      ...raw,
      ...(values.approve
        ? { status: "approved", approved_by: values["approved-by"] ?? "local" }
        : {}),
    });
    await repo.save();
    out(JSON.stringify(registered, null, 2));
    return;
  }

  if (subcommand === "dedup") {
    const threshold = values.threshold ? Number(values.threshold) : undefined;
    const duplicates = repo.findAllDuplicates(
      threshold !== undefined && Number.isFinite(threshold)
        ? { nearDuplicateThreshold: threshold }
        : {},
    );
    out(JSON.stringify({ duplicates }, null, 2));
    return;
  }

  if (subcommand === "validate") {
    const isolation = repo.validateSplitIsolation();
    out(
      JSON.stringify(
        {
          summary: repo.summary(),
          sha256: repo.sha256(),
          ...isolation,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (subcommand === "match") {
    if (!values.skill) {
      throw new CliUsageError(
        "mars bench tasks match requires --skill SKILL.md.",
      );
    }
    const content = await readFile(resolve(values.skill), "utf8");
    const evidenceIds = (values.evidence ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const selection = matchEvaluationTasksForSkill(
      repo.list(),
      {
        skill_name: values["skill-name"] ?? "candidate-skill",
        content,
        evidence_task_ids: evidenceIds,
      },
      {
        splits: values.split
          ? [values.split as "development" | "validation" | "final"]
          : ["validation"],
        ...(values["min-tasks"]
          ? { min_tasks: Number(values["min-tasks"]) }
          : {}),
        ...(values["max-tasks"]
          ? { max_tasks: Number(values["max-tasks"]) }
          : {}),
      },
    );
    out(JSON.stringify(selection, null, 2));
    return;
  }

  throw new CliUsageError(
    `Unknown mars bench tasks subcommand '${subcommand}'. Expected list, add, match, dedup or validate.`,
  );
}

function buildOfflineFixtureTasks() {
  const repo = EvalTaskRepository.create("mars-bench-offline-fixture");
  const repos = [
    {
      id: "acme-ts-api",
      url: "https://github.com/example/acme-ts-api.git",
      commit: "1111111111111111111111111111111111111111",
      language: "typescript",
    },
    {
      id: "acme-py-worker",
      url: "https://github.com/example/acme-py-worker.git",
      commit: "2222222222222222222222222222222222222222",
      language: "python",
    },
  ];
  const specs = [
    {
      id: "ts-auth-token-expiry",
      repo: repos[0],
      request:
        "Fix JWT refresh token expiry edge case in the TypeScript Express middleware and add regression tests.",
      paths: ["src/auth/refresh.ts", "src/auth/refresh.test.ts"],
      cmd: "bun test src/auth/refresh.test.ts",
    },
    {
      id: "ts-zod-schema-coercion",
      repo: repos[0],
      request:
        "Fix Zod request payload validation rejecting optional numeric query parameters in the search router.",
      paths: ["src/routes/search.ts", "src/routes/search.test.ts"],
      cmd: "bun test src/routes/search.test.ts",
    },
    {
      id: "ts-cache-eviction-perf",
      repo: repos[0],
      request:
        "Optimize LRU cache eviction latency under concurrent reads across the storage and billing modules.",
      paths: [
        "src/storage/lru.ts",
        "src/billing/quota.ts",
        "src/storage/lru.test.ts",
      ],
      cmd: "bun test src/storage/lru.test.ts",
    },
    {
      id: "py-fastapi-retry-backoff",
      repo: repos[1],
      request:
        "Fix exponential backoff jitter calculation in the Python FastAPI webhook dispatcher and add pytest coverage.",
      paths: ["worker/webhooks.py", "tests/test_webhooks.py"],
      cmd: "pytest tests/test_webhooks.py",
    },
    {
      id: "py-sqlite-wal-checkpoint",
      repo: repos[1],
      request:
        "Fix SQLite WAL checkpoint starvation when concurrent worker processes flush batch job metrics.",
      paths: [
        "worker/db/sqlite_store.py",
        "worker/metrics/flusher.py",
        "tests/test_sqlite_store.py",
      ],
      cmd: "pytest tests/test_sqlite_store.py",
    },
    {
      id: "py-sanitize-template-xss",
      repo: repos[1],
      request:
        "Fix HTML template escaping vulnerability in notification email rendering to prevent XSS injection.",
      paths: ["worker/templates/render.py", "tests/test_render.py"],
      cmd: "pytest tests/test_render.py",
    },
  ];
  for (const spec of specs) {
    if (!spec.repo) continue;
    repo.registerTask({
      task_id: spec.id,
      split: "validation",
      status: "approved",
      approved_by: "fixture",
      repository: {
        id: spec.repo.id,
        url: spec.repo.url,
        snapshot: { commit: spec.repo.commit },
      },
      request: spec.request,
      target_paths: spec.paths,
      expected_outcome: {
        verification_commands: [spec.cmd],
        required_tests: [spec.cmd],
        acceptance_criteria: [
          "All verification tests pass without regressions.",
        ],
        forbidden_paths: [],
      },
    });
  }
  return {
    repos,
    tasks: repo.list({ split: "validation", status: "approved" }),
  };
}

export async function runMarsBenchCli(
  args: string[],
  out: (line: string) => void,
): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      help: { type: "boolean" },
      offline: { type: "boolean" },
      out: { type: "string" },
      experiments: { type: "string" },
      seed: { type: "string" },
      repeats: { type: "string" },
      store: { type: "string" },
      split: { type: "string" },
    },
  });
  if (values.help) {
    out(MARS_BENCH_USAGE);
    return;
  }
  if (!values.offline) {
    throw new CliUsageError(
      "mars bench mars-bench currently requires --offline (live multi-subsystem orchestration connects in Phase 2).",
    );
  }
  if (!values.out) {
    throw new CliUsageError("--out DIR is required for mars bench mars-bench.");
  }

  const experiments: MarsBenchExperimentId[] = values.experiments
    ? values.experiments
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .map((id) => MarsBenchExperimentIdSchema.parse(id))
    : [...MARS_BENCH_EXPERIMENT_IDS];

  const repeats = values.repeats ? Number(values.repeats) : 1;
  if (!Number.isSafeInteger(repeats) || repeats <= 0 || repeats > 32) {
    throw new CliUsageError("--repeats must be an integer between 1 and 32.");
  }

  const split = (values.split ?? "validation") as "validation" | "final";
  if (split !== "validation" && split !== "final") {
    throw new CliUsageError("--split must be 'validation' or 'final'.");
  }

  let repos: MarsBenchRepoPin[];
  let tasks: EvalTaskDefinition[];
  if (values.store) {
    const store = await EvalTaskRepository.open(resolve(values.store));
    tasks = store.list({ split, status: "approved" });
    const repoMap = new Map<
      string,
      { id: string; url: string; commit: string; language: string }
    >();
    for (const t of tasks) {
      if (!repoMap.has(t.repository.id)) {
        repoMap.set(t.repository.id, {
          id: t.repository.id,
          url: t.repository.url,
          commit: t.repository.snapshot.commit,
          language: t.categorization.language,
        });
      }
    }
    repos = [...repoMap.values()];
  } else {
    const fixture = buildOfflineFixtureTasks();
    repos = fixture.repos;
    tasks = fixture.tasks;
  }

  const seed = values.seed ?? "mars-bench-offline-v1";
  const outDir = resolve(values.out);
  const report = await runMarsBench({
    mode: "offline",
    outDir,
    executor: createOfflineMarsBenchExecutor(seed),
    manifest: {
      schema: MARS_BENCH_MANIFEST_SCHEMA,
      benchmark_id: "mars-bench-offline",
      created_at: new Date().toISOString(),
      seed,
      repeats,
      split,
      repositories: repos,
      experiments,
      model: {
        model_id: "offline/scripted-matched",
        provider_id: "offline",
        temperature: 0,
        max_output_tokens: 4096,
        request_timeout_ms: 30_000,
      },
      budget_per_task: {
        max_tokens: 200_000,
        max_usd: 1,
        max_duration_ms: 60_000,
      },
      max_total_usd: tasks.length * experiments.length * repeats,
      tasks,
    },
  });

  out(
    `Wrote MARS Bench report (${report.report_sha256.slice(0, 12)}) to ${outDir}`,
  );
}
