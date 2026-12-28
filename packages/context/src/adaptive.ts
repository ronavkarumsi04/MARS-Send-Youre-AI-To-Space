import { z } from "zod";
import { conservativeTokenCounter } from "./tokens";
import type { TokenCounter } from "./types";

const id = z.string().min(1);
const tokens = z.number().int().nonnegative().safe();
export const TaskCategorySchema = z.enum([
  "bugfix",
  "feature",
  "refactor",
  "test",
  "docs",
  "investigation",
  "general",
]);
export type TaskCategory = z.infer<typeof TaskCategorySchema>;
export const ContextOutcomeRecordSchema = z
  .object({
    run_id: id,
    task_category: TaskCategorySchema,
    model_id: id,
    provider: id,
    strategy_id: id,
    succeeded: z.boolean(),
    verified: z.boolean(),
    total_tokens: tokens,
    memories: z.array(
      z.object({ id, tokens, influenced: z.boolean() }).strict(),
    ),
    files: z.array(
      z
        .object({
          path: id,
          tokens,
          referenced: z.boolean(),
          edited: z.boolean(),
          rank: z.number().int().nonnegative().optional(),
        })
        .strict(),
    ),
    skills: z.array(z.object({ id, tokens, used: z.boolean() }).strict()),
    graph_nodes: z.array(
      z.object({ id, tokens, referenced: z.boolean() }).strict(),
    ),
  })
  .strict()
  .superRefine((record, ctx) => {
    for (const [lane, items] of Object.entries(observations(record))) {
      if (new Set(items.map((item) => item.id)).size !== items.length)
        ctx.addIssue({
          code: "custom",
          path: [lane === "graph" ? "graph_nodes" : lane],
          message: "Duplicate context item",
        });
    }
  });
export type ContextOutcomeRecord = z.infer<typeof ContextOutcomeRecordSchema>;

export const CONTEXT_LANES = [
  "memories",
  "files",
  "graph",
  "skills",
  "instructions",
] as const;
export type ContextLane = (typeof CONTEXT_LANES)[number];
type ObservedLane = Exclude<ContextLane, "instructions">;
type LaneValues<T> = Record<ContextLane, T>;
const laneValues = <T>(make: (lane: ContextLane) => T): LaneValues<T> => ({
  memories: make("memories"),
  files: make("files"),
  graph: make("graph"),
  skills: make("skills"),
  instructions: make("instructions"),
});
const observations = (record: ContextOutcomeRecord) => ({
  memories: record.memories.map((item) => ({
    ...item,
    relevant: item.influenced,
    edited: false,
  })),
  files: record.files.map((item) => ({
    ...item,
    id: item.path,
    relevant: item.referenced || item.edited,
  })),
  graph: record.graph_nodes.map((item) => ({
    ...item,
    relevant: item.referenced,
    edited: false,
  })),
  skills: record.skills.map((item) => ({
    ...item,
    relevant: item.used,
    edited: false,
  })),
});

const rate = (count: number, total: number) => (total ? count / total : 0);
function aggregate(records: Iterable<ContextOutcomeRecord>) {
  const result = laneValues(
    () =>
      new Map<
        string,
        {
          samples: number;
          relevant: number;
          referenced: number;
          edited: number;
          successes: number;
          tokens: number;
          unused_tokens: number;
        }
      >(),
  );
  for (const run of records) {
    const lanes = observations(run);
    for (const lane of CONTEXT_LANES) {
      if (lane === "instructions") continue;
      for (const item of lanes[lane]) {
        const stats = result[lane].get(item.id) ?? {
          samples: 0,
          relevant: 0,
          referenced: 0,
          edited: 0,
          successes: 0,
          tokens: 0,
          unused_tokens: 0,
        };
        stats.samples++;
        stats.relevant += Number(item.relevant);
        stats.referenced += Number("referenced" in item && item.referenced);
        stats.edited += Number(item.edited);
        stats.successes += Number(run.succeeded);
        stats.tokens += item.tokens;
        if (!item.relevant) stats.unused_tokens += item.tokens;
        result[lane].set(item.id, stats);
      }
    }
  }
  return result;
}

export interface ContextWasteOptions {
  minSamples?: number;
  threshold?: number;
}

export class ContextOutcomeTracker {
  readonly #records = new Map<string, ContextOutcomeRecord>();

  constructor(records: Iterable<ContextOutcomeRecord> = []) {
    for (const record of records) this.record(record);
  }

  record(record: ContextOutcomeRecord): void {
    const parsed = ContextOutcomeRecordSchema.parse(record);
    this.#records.set(parsed.run_id, parsed);
  }

  records(): ContextOutcomeRecord[] {
    return structuredClone([...this.#records.values()]);
  }

  memoryInfluenceStats() {
    const successes = [...this.#records.values()].filter(
      (run) => run.succeeded,
    ).length;
    return [...aggregate(this.#records.values()).memories].map(
      ([id, stats]) => {
        const absent = this.#records.size - stats.samples;
        const success_rate_when_present = rate(stats.successes, stats.samples);
        const success_rate_when_absent = absent
          ? (successes - stats.successes) / absent
          : null;
        return {
          id,
          retrieval_count: stats.samples,
          influence_rate: rate(stats.relevant, stats.samples),
          success_rate_when_present,
          success_rate_when_absent,
          lift:
            success_rate_when_absent === null
              ? null
              : success_rate_when_present - success_rate_when_absent,
          average_tokens: rate(stats.tokens, stats.samples),
        };
      },
    );
  }

  fileRelevanceStats() {
    return [...aggregate(this.#records.values()).files].map(
      ([path, stats]) => ({
        path,
        supply_count: stats.samples,
        reference_rate: rate(stats.referenced, stats.samples),
        edit_rate: rate(stats.edited, stats.samples),
        relevance_score: rate(stats.relevant, stats.samples),
        average_tokens: rate(stats.tokens, stats.samples),
      }),
    );
  }

  identifyUnnecessaryContext(options?: ContextWasteOptions) {
    return findWaste(aggregate(this.#records.values()), options);
  }
}

function findWaste(
  stats: ReturnType<typeof aggregate>,
  options: ContextWasteOptions = {},
) {
  const minSamples = z
    .number()
    .int()
    .positive()
    .parse(options.minSamples ?? 2);
  const threshold = z
    .number()
    .min(0)
    .max(1)
    .parse(options.threshold ?? 0.2);
  const items = (["memories", "files", "skills", "graph"] as const).flatMap(
    (lane: ObservedLane) =>
      [...stats[lane]].flatMap(([id, item]) => {
        const relevance = rate(item.relevant, item.samples);
        return item.samples >= minSamples && relevance < threshold
          ? [
              {
                lane,
                id,
                samples: item.samples,
                relevance,
                estimated_wasted_tokens: item.unused_tokens,
              },
            ]
          : [];
      }),
  );
  return {
    items,
    estimated_wasted_tokens: items.reduce(
      (sum, item) => sum + item.estimated_wasted_tokens,
      0,
    ),
  };
}

export function createContextOutcomeTracker(
  records?: Iterable<ContextOutcomeRecord>,
): ContextOutcomeTracker {
  return new ContextOutcomeTracker(records);
}

const priors: Record<TaskCategory, LaneValues<number>> = {
  bugfix: { memories: 15, files: 40, graph: 20, skills: 10, instructions: 15 },
  feature: { memories: 20, files: 25, graph: 20, skills: 15, instructions: 20 },
  refactor: {
    memories: 10,
    files: 35,
    graph: 30,
    skills: 10,
    instructions: 15,
  },
  test: { memories: 10, files: 45, graph: 10, skills: 20, instructions: 15 },
  docs: { memories: 20, files: 25, graph: 10, skills: 15, instructions: 30 },
  investigation: {
    memories: 20,
    files: 25,
    graph: 35,
    skills: 5,
    instructions: 15,
  },
  general: { memories: 20, files: 25, graph: 15, skills: 15, instructions: 25 },
};

export interface ContextBudgetInput {
  total_tokens: number;
  task_category: TaskCategory;
  bounds?: Partial<LaneValues<{ min?: number; max?: number }>>;
  tracker?: ContextOutcomeTracker;
}

export function allocateContextBudget(
  input: ContextBudgetInput,
): LaneValues<number> {
  const { bounds, task_category } = input;
  const total = tokens.parse(input.total_tokens);
  const historical = history(input);
  const budget = laneValues((lane) => tokens.parse(bounds?.[lane]?.min ?? 0));
  const max = laneValues((lane) => tokens.parse(bounds?.[lane]?.max ?? total));
  const weights = laneValues((lane) => {
    const items = [...historical[lane].values()];
    const samples = items.reduce((sum, item) => sum + item.samples, 0);
    const used = items.reduce((sum, item) => sum + item.relevant, 0);
    const wasted = items.reduce((sum, item) => sum + item.unused_tokens, 0);
    const supplied = items.reduce((sum, item) => sum + item.tokens, 0);
    return (
      priors[task_category][lane] *
      (0.5 + (used + 1) / (samples + 2)) *
      (1 - 0.5 * rate(wasted, supplied))
    );
  });
  let remaining =
    total - Object.values(budget).reduce((sum, value) => sum + value, 0);
  if (remaining < 0 || CONTEXT_LANES.some((lane) => budget[lane] > max[lane]))
    throw new RangeError("Context budget bounds are infeasible");
  while (remaining > 0) {
    const open = CONTEXT_LANES.filter((lane) => budget[lane] < max[lane]);
    if (!open.length) break;
    const weight = open.reduce((sum, lane) => sum + weights[lane], 0);
    const shares = open.map((lane) => ({
      lane,
      share: (remaining * weights[lane]) / weight,
    }));
    for (const { lane, share } of shares) {
      const grant = Math.min(
        remaining,
        max[lane] - budget[lane],
        Math.floor(share),
      );
      budget[lane] += grant;
      remaining -= grant;
    }
    shares.sort((a, b) => (b.share % 1) - (a.share % 1));
    for (const { lane } of shares) {
      if (!remaining) break;
      if (budget[lane] >= max[lane]) continue;
      budget[lane]++;
      remaining--;
    }
  }
  return budget;
}

function history(input: ContextBudgetInput) {
  return aggregate(
    input.tracker
      ?.records()
      .filter((run) => run.task_category === input.task_category) ?? [],
  );
}

export interface ContextCandidate {
  id: string;
  text: string;
  path?: string;
  tokens?: number;
  critical?: boolean;
}

export interface ContextSelectionInput extends ContextBudgetInput {
  query: string;
  mentioned_files?: readonly string[];
  candidates: Partial<LaneValues<readonly ContextCandidate[]>>;
  token_counter?: TokenCounter;
  waste?: ContextWasteOptions;
}

const terms = (text: string) =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
export function selectTaskContext(input: ContextSelectionInput) {
  const budget = allocateContextBudget(input);
  const stats = history(input);
  const waste = findWaste(stats, input.waste);
  const query = terms(input.query);
  const files = new Set(input.mentioned_files);
  const selected = laneValues((): ContextCandidate[] => []);
  const used = laneValues(() => 0);
  const seen = new Set<string>();
  const seenText = new Set<string>();
  const dropped: {
    lane: ContextLane;
    id: string;
    reason: "budget" | "unnecessary" | "duplicate";
  }[] = [];
  const unnecessary = new Set(
    waste.items.map(({ lane, id }) => JSON.stringify([lane, id])),
  );
  const ranked = CONTEXT_LANES.flatMap((lane) =>
    (input.candidates[lane] ?? []).map((item) => {
      const key = JSON.stringify([
        lane,
        lane === "files" ? (item.path ?? item.id) : item.id,
      ]);
      const known = stats[lane].get(
        lane === "files" ? (item.path ?? item.id) : item.id,
      );
      const exact = files.has(item.path ?? item.id);
      const overlap = [
        ...terms(`${item.id} ${item.path ?? ""} ${item.text}`),
      ].filter((word) => query.has(word)).length;
      const score =
        Number(exact) * 10 +
        rate(overlap, query.size) * 3 +
        (known ? rate(known.relevant, known.samples) : 0.5);
      return { lane, item, key, exact, score };
    }),
  ).sort(
    (a, b) =>
      Number(Boolean(b.item.critical)) - Number(Boolean(a.item.critical)) ||
      b.score - a.score,
  );
  const counter = input.token_counter ?? conservativeTokenCounter;
  for (const { lane, item, key, exact } of ranked) {
    const text = item.text.trim();
    const cost = Math.max(
      tokens.parse(item.tokens ?? 0),
      tokens.parse(counter.count(item.text)),
    );
    if (seen.has(key) || (text && seenText.has(text)))
      dropped.push({ lane, id: item.id, reason: "duplicate" });
    else if (!item.critical && !exact && unnecessary.has(key))
      dropped.push({ lane, id: item.id, reason: "unnecessary" });
    else if (used[lane] + cost > budget[lane])
      dropped.push({ lane, id: item.id, reason: "budget" });
    else {
      seen.add(key);
      if (text) seenText.add(text);
      selected[lane].push(item);
      used[lane] += cost;
    }
  }
  const used_tokens = Object.values(used).reduce(
    (sum, value) => sum + value,
    0,
  );
  return {
    selected,
    dropped,
    budget,
    used,
    used_tokens,
    remaining_tokens: input.total_tokens - used_tokens,
  };
}

const criticalLine =
  /(?:[\w.@-]+\/)+[\w.@-]+|\b[\w-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|rb|json|toml|ya?ml|md|css|html)\b|\b(?:\w*Error|\w*Exception|panic|traceback|invariants?|constraints?|must(?: not)?|never|required|shall)\b|^\s*at\s+\S|\b(?:function|fn|class|interface|def|func|type)\s+\w+|^\s*[\w$.]+\([^)]*\)\s*(?::|->|\{|$)/i;

export function compactContext(input: {
  items: readonly ContextCandidate[];
  max_tokens: number;
  token_counter?: TokenCounter;
}) {
  const counter = input.token_counter ?? conservativeTokenCounter;
  const max = tokens.parse(input.max_tokens);
  const original_tokens = counter.count(
    input.items.map((item) => item.text).join("\n"),
  );
  const pinned = new Set(
    input.items
      .filter((item) => item.critical)
      .flatMap((item) => item.text.split("\n")),
  );
  const items = input.items.map((item) => ({
    ...item,
    parts: item.critical
      ? [item.text]
      : item.text.split("\n").filter((line) => line.trim()),
  }));
  const seenPinned = new Set<string>();
  const seen = new Set<string>();
  const parts = items.flatMap((item) =>
    item.parts.flatMap((value) => {
      const visited = item.critical ? seenPinned : seen;
      if (!value || visited.has(value) || (!item.critical && pinned.has(value)))
        return [];
      visited.add(value);
      return [
        { value, keep: Boolean(item.critical) || criticalLine.test(value) },
      ];
    }),
  );
  const render = () =>
    parts
      .filter(({ keep }) => keep)
      .map(({ value }) => value)
      .join("\n");
  let text = render();
  if (counter.count(text) > max)
    throw new RangeError("Critical context exceeds token budget");
  const standard = counter === conservativeTokenCounter;
  let bytes = Buffer.byteLength(text, "utf8");
  for (const part of parts) {
    if (part.keep) continue;
    part.keep = true;
    if (standard) {
      const candidateBytes =
        bytes + Number(bytes > 0) + Buffer.byteLength(part.value, "utf8");
      if (Math.ceil(candidateBytes / 3) <= max) bytes = candidateBytes;
      else part.keep = false;
    } else if (counter.count(render()) > max) part.keep = false;
  }
  text = render();
  const kept = new Set(text.split("\n"));
  const compacted_tokens = counter.count(text);
  return {
    text,
    original_tokens,
    compacted_tokens,
    compression_ratio: original_tokens ? compacted_tokens / original_tokens : 1,
    preserved_critical_ids: items
      .filter(
        (item) =>
          item.critical || item.parts.some((part) => criticalLine.test(part)),
      )
      .map((item) => item.id),
    dropped_ids: items
      .filter(
        (item) => !item.critical && !item.parts.some((part) => kept.has(part)),
      )
      .map((item) => item.id),
  };
}

export function evaluateContextStrategies(
  records: Iterable<ContextOutcomeRecord>,
) {
  const groups = new Map<string, ContextOutcomeRecord[]>();
  for (const record of createContextOutcomeTracker(records).records()) {
    const key = JSON.stringify([
      record.provider,
      record.model_id,
      record.strategy_id,
    ]);
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  const strategies = [...groups.values()].map((runs) => {
    const { provider, model_id, strategy_id } = runs[0] as ContextOutcomeRecord;
    const total = runs.reduce((sum, run) => sum + run.total_tokens, 0);
    const successes = runs.filter((run) => run.succeeded).length;
    const verified = runs.filter((run) => run.succeeded && run.verified).length;
    return {
      provider,
      model_id,
      strategy_id,
      runs: runs.length,
      success_rate: rate(successes, runs.length),
      verified_rate: rate(verified, runs.length),
      avg_tokens: rate(total, runs.length),
      tokens_per_verified_success: verified ? total / verified : null,
      unnecessary_token_ratio: Math.min(
        1,
        rate(findWaste(aggregate(runs)).estimated_wasted_tokens, total),
      ),
    };
  });
  const best = new Map<string, (typeof strategies)[number]>();
  for (const strategy of [...strategies].sort(
    (a, b) =>
      b.verified_rate - a.verified_rate ||
      b.success_rate - a.success_rate ||
      a.avg_tokens - b.avg_tokens ||
      a.strategy_id.localeCompare(b.strategy_id),
  )) {
    const key = JSON.stringify([strategy.provider, strategy.model_id]);
    if (strategy.verified_rate > 0 && !best.has(key)) best.set(key, strategy);
  }
  return { strategies, recommendations: [...best.values()] };
}
