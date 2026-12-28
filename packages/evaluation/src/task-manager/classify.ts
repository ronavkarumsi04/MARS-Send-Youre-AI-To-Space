import type {
  ComplexitySignals,
  EvalComplexityLevel,
  EvalProblemType,
  EvalTaskCategorization,
  EvalTaskComplexity,
} from "./schemas";

export interface TaskClassificationInput {
  request: string;
  target_paths: readonly string[];
  repository_url?: string;
  language?: string;
  frameworks?: readonly string[];
  problem_type?: EvalProblemType;
  tags?: readonly string[];
  estimated_diff_lines?: number;
}

const EXTENSION_LANGUAGE: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  rb: "ruby",
  php: "php",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  swift: "swift",
  pm: "perl",
  pl: "perl",
  sh: "shell",
  sql: "sql",
};

const FRAMEWORK_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "react",
    pattern: /\b(react|jsx|tsx|useState|useEffect|nextjs|next\.js)\b/i,
  },
  { name: "nextjs", pattern: /\b(next\.js|nextjs|next\.config)\b/i },
  {
    name: "electron",
    pattern: /\b(electron|ipcMain|ipcRenderer|BrowserWindow)\b/i,
  },
  { name: "tauri", pattern: /\b(tauri|src-tauri|webkitgtk)\b/i },
  { name: "bun", pattern: /\b(bun:test|bun\.spawn|bunfig|bun run)\b/i },
  { name: "node", pattern: /\b(node:|node\.js|nodejs|npm|pnpm|yarn)\b/i },
  { name: "zod", pattern: /\b(zod|z\.object|z\.enum|SafeParse)\b/i },
  { name: "vitest", pattern: /\b(vitest)\b/i },
  { name: "jest", pattern: /\b(jest)\b/i },
  { name: "playwright", pattern: /\b(playwright|chromium)\b/i },
  { name: "express", pattern: /\b(express|router\.get|middleware)\b/i },
  { name: "fastapi", pattern: /\b(fastapi|uvicorn|pydantic)\b/i },
  { name: "django", pattern: /\b(django|manage\.py|queryset)\b/i },
  { name: "flask", pattern: /\b(flask|blueprint)\b/i },
  { name: "pytest", pattern: /\b(pytest|conftest\.py)\b/i },
  { name: "tokio", pattern: /\b(tokio|async_trait)\b/i },
  { name: "serde", pattern: /\b(serde|serde_json)\b/i },
  { name: "sqlite", pattern: /\b(sqlite|sqlite3|better-sqlite3)\b/i },
  { name: "docker", pattern: /\b(dockerfile|docker-compose|container)\b/i },
  { name: "graphql", pattern: /\b(graphql|apollo)\b/i },
];

const PROBLEM_TYPE_PATTERNS: ReadonlyArray<{
  type: EvalProblemType;
  pattern: RegExp;
}> = [
  {
    type: "security",
    pattern:
      /\b(vulnerabilit|xss|csrf|ssrf|injection|auth(?:entication|orization)? bypass|sanitize|redact|secret leak|privilege escalation|cve|escape|sandbox)\b/i,
  },
  {
    type: "performance",
    pattern:
      /\b(optimi[sz]|latency|throughput|memory leak|heap|profile|benchmark|cache|slow|faster|bottleneck|o\(n)\b/i,
  },
  {
    type: "migration",
    pattern:
      /\b(migrat|upgrade|deprecat|port from|convert from|schema version|backfill)\b/i,
  },
  {
    type: "testing",
    pattern:
      /\b(add (?:unit |integration |e2e |regression )?tests?|test coverage|flaky test|mock|fixture|harness)\b/i,
  },
  {
    type: "refactor",
    pattern:
      /\b(refactor|extract|decouple|simplify|clean up|restructure|rename|consolidate|deduplicate)\b/i,
  },
  {
    type: "tooling",
    pattern:
      /\b(cli|build script|ci|workflow|linter|biome|eslint|tsconfig|packaging|bundler|Makefile)\b/i,
  },
  {
    type: "bugfix",
    pattern:
      /\b(fix|bug|crash|error|regression|broken|fail(?:s|ing|ure)?|incorrect|wrong|panic|exception|race condition|deadlock|hang|null pointer|undefined)\b/i,
  },
  {
    type: "feature",
    pattern:
      /\b(add|implement|introduce|support|create|build|enable|expose|allow)\b/i,
  },
];

function uniqueSorted(values: Iterable<string>): string[] {
  return [
    ...new Set([...values].map((v) => v.trim().toLowerCase()).filter(Boolean)),
  ].sort();
}

export function inferLanguage(
  targetPaths: readonly string[],
  request: string,
): string {
  const counts = new Map<string, number>();
  for (const path of targetPaths) {
    const ext = path.split(".").pop()?.toLowerCase();
    const lang = ext ? EXTENSION_LANGUAGE[ext] : undefined;
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  if (counts.size > 0) {
    return [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )[0]?.[0] as string;
  }
  const text = request.toLowerCase();
  if (/\btypescript\b/.test(text)) return "typescript";
  if (/\bjavascript\b/.test(text)) return "javascript";
  if (/\bpython\b/.test(text)) return "python";
  if (/\brust\b/.test(text)) return "rust";
  if (/\bgolang\b|\bgo\s+module\b/.test(text)) return "go";
  if (/\bperl\b/.test(text)) return "perl";
  return "unknown";
}

export function inferFrameworks(
  request: string,
  targetPaths: readonly string[],
  repositoryUrl?: string,
): string[] {
  const corpus = [request, ...targetPaths, repositoryUrl ?? ""].join(" ");
  const detected: string[] = [];
  for (const { name, pattern } of FRAMEWORK_PATTERNS) {
    if (pattern.test(corpus)) detected.push(name);
  }
  return uniqueSorted(detected);
}

export function inferProblemType(request: string): EvalProblemType {
  for (const { type, pattern } of PROBLEM_TYPE_PATTERNS) {
    if (pattern.test(request)) return type;
  }
  return "other";
}

export function categorizeTask(
  input: TaskClassificationInput,
): EvalTaskCategorization {
  const language = (
    input.language ?? inferLanguage(input.target_paths, input.request)
  )
    .trim()
    .toLowerCase();
  const inferredFrameworks = inferFrameworks(
    input.request,
    input.target_paths,
    input.repository_url,
  );
  const frameworks = uniqueSorted([
    ...(input.frameworks ?? []),
    ...inferredFrameworks,
  ]);
  const problem_type = input.problem_type ?? inferProblemType(input.request);
  const tags = uniqueSorted(input.tags ?? []);
  return { language, frameworks, problem_type, tags };
}

function topDirectory(path: string): string {
  const parts = path.split("/");
  if (parts.length <= 1) return ".";
  return parts.slice(0, Math.min(2, parts.length - 1)).join("/");
}

export function estimateTaskComplexity(
  input: TaskClassificationInput & {
    categorization?: EvalTaskCategorization;
    manual_level?: EvalComplexityLevel;
  },
): EvalTaskComplexity {
  const estimated_files = input.target_paths.length;
  const distinctModules = new Set(input.target_paths.map(topDirectory)).size;
  const cross_module = distinctModules >= 2;
  const corpus = `${input.request} ${input.target_paths.join(" ")}`;
  const requires_new_tests =
    /\b(test|spec|regression|coverage|assert)\b/i.test(corpus) ||
    input.target_paths.some((p) => /\.(test|spec)\.|tests?\//i.test(p));
  const dependency_changes =
    /\b(package\.json|cargo\.toml|pyproject\.toml|go\.mod|dependency|upgrade|migration)\b/i.test(
      corpus,
    );
  const wordCount = input.request.trim().split(/\s+/).filter(Boolean).length;
  const estimated_diff_lines =
    input.estimated_diff_lines ??
    Math.max(
      10,
      estimated_files * 25 +
        (cross_module ? 40 : 0) +
        Math.round(wordCount * 0.8),
    );

  const signals: ComplexitySignals = {
    estimated_files,
    estimated_diff_lines,
    cross_module,
    requires_new_tests,
    dependency_changes,
  };

  let score = 0;
  score += Math.min(30, estimated_files * 7);
  score += Math.min(25, Math.round(estimated_diff_lines / 10));
  if (cross_module) score += 15;
  if (requires_new_tests) score += 8;
  if (dependency_changes) score += 12;
  if (wordCount >= 80) score += 10;
  else if (wordCount >= 40) score += 5;
  if (
    input.categorization?.problem_type === "migration" ||
    input.categorization?.problem_type === "security" ||
    input.categorization?.problem_type === "performance"
  ) {
    score += 8;
  }
  if (
    /\b(concurren|race|deadlock|distributed|atomic|transaction)\b/i.test(
      input.request,
    )
  ) {
    score += 10;
  }
  score = Math.min(100, Math.max(0, score));

  const inferredLevel: EvalComplexityLevel =
    score >= 60 ? "heavy" : score >= 30 ? "medium" : "light";

  return {
    level: input.manual_level ?? inferredLevel,
    score,
    signals,
    source: input.manual_level ? "manual" : "estimated",
  };
}
