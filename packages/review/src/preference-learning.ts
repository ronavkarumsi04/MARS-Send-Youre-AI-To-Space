import { randomUUID } from "node:crypto";
import { redactData } from "@mars/contracts";
import { LearningStore } from "./learning-store";

type Dimension =
  | "naming"
  | "coding_pattern"
  | "response_format"
  | "framework"
  | "testing_docs";
type Scope = "personal" | "project";

export interface PreferenceSignal {
  dimension: Dimension;
  group: string;
  value: string;
  scope: Scope;
}

interface ComparisonContext {
  files?: readonly string[];
  generatedFiles?: readonly string[];
  finalizedFiles?: readonly string[];
}

interface InteractionContext extends ComparisonContext {
  ownerId: string;
  projectId?: string;
  eventId?: string;
}

export type PreferenceInteraction = InteractionContext &
  (
    | { type: "patch_accepted"; generated: string }
    | { type: "suggestion_rejected"; generated: string; reason?: string }
    | { type: "manual_correction"; generated: string; finalized: string }
    | {
        type: "response_feedback";
        length?: "concise" | "detailed";
        formatting?: "bulleted" | "prose";
      }
  );

type SignalRule = readonly [Dimension, string, string, Scope, RegExp];
const codeRules: readonly SignalRule[] = [
  [
    "naming",
    "identifier_case",
    "camelCase",
    "personal",
    /\b(?:const|let|var|function)\s+[a-z][\da-z]*[A-Z]\w*/g,
  ],
  [
    "naming",
    "identifier_case",
    "snake_case",
    "personal",
    /\b(?:const|let|var|function)\s+[a-z][\da-z]*_\w+/g,
  ],
  [
    "naming",
    "boolean_prefix",
    "boolean_prefix",
    "personal",
    /\b(?:const|let)\s+(?:is|has)[A-Z]\w*/g,
  ],
  [
    "naming",
    "boolean_prefix",
    "no_boolean_prefix",
    "personal",
    /\b(?:const|let)\s+(?!(?:is|has)[A-Z])\w+\s*(?::\s*boolean\b|=\s*(?:true|false)\b)/g,
  ],
  [
    "coding_pattern",
    "functions",
    "arrow_functions",
    "personal",
    /(?:\)\s*|\b\w+\s*)=>/g,
  ],
  [
    "coding_pattern",
    "functions",
    "function_declarations",
    "personal",
    /\bfunction\s+\w+\s*\(/g,
  ],
  ["coding_pattern", "types", "type_alias", "personal", /\btype\s+\w+\s*=/g],
  ["coding_pattern", "types", "interface", "personal", /\binterface\s+\w+/g],
  [
    "coding_pattern",
    "quotes",
    "single_quotes",
    "personal",
    /'(?:\\.|[^'\\\n])*'/g,
  ],
  [
    "coding_pattern",
    "quotes",
    "double_quotes",
    "personal",
    /"(?:\\.|[^"\\\n])*"/g,
  ],
  [
    "coding_pattern",
    "semicolons",
    "semicolons",
    "personal",
    /^(?:\s*)(?:const|let|var|return|import)\b[^\n]+;\s*$/gm,
  ],
  [
    "coding_pattern",
    "semicolons",
    "no_semicolons",
    "personal",
    /^[ \t]*(?:const|let|var|return|import)\b[^\n]*[^\s;{,(][ \t]*$/gm,
  ],
  [
    "coding_pattern",
    "control_flow",
    "early_return",
    "personal",
    /\bif\s*\([^\n]*?\)\s*\{?\s*return\b/g,
  ],
  [
    "coding_pattern",
    "control_flow",
    "else_branch",
    "personal",
    /}\s*else\s*{/g,
  ],
  [
    "coding_pattern",
    "asynchrony",
    "async_await",
    "personal",
    /\bawait\s+[\w(]/g,
  ],
  ["coding_pattern", "asynchrony", "promise_chain", "personal", /\.then\s*\(/g],
  ["framework", "test_runner", "bun:test", "project", /["']bun:test["']/g],
  ["framework", "test_runner", "vitest", "project", /["']vitest["']/g],
  [
    "framework",
    "test_runner",
    "jest",
    "project",
    /["'](?:jest|@jest\/globals)["']/g,
  ],
  ["framework", "validation", "zod", "project", /["']zod["']/g],
  ["framework", "css", "tailwind", "project", /["']tailwindcss["']/g],
  ["framework", "lint", "biome", "project", /\b(?:biome|@biomejs\/biome)["']/g],
  ["framework", "lint", "eslint", "project", /["']eslint["']/g],
  ["testing_docs", "documentation", "jsdoc", "project", /\/\*\*.*?\*\//gs],
  [
    "testing_docs",
    "documentation",
    "minimal_comments",
    "project",
    /^[ \t]*\/\/[^\n]+/gm,
  ],
];

function features(code: string, files: readonly string[] = []) {
  const result = codeRules.map(([dimension, group, value, scope, regex]) => ({
    signal: { dimension, group, value, scope },
    count: [...code.matchAll(regex)].length,
  }));
  const tests = files.filter((path) =>
    /(?:\.(?:test|spec)\.|(?:^|\/)(?:tests|__tests__)\/)/.test(path),
  );
  const inTestsDir = tests.filter((path) =>
    /(?:^|\/)(?:tests|__tests__)\//.test(path),
  ).length;
  result.push(
    {
      signal: {
        dimension: "testing_docs",
        group: "test_placement",
        value: "colocated_tests",
        scope: "project",
      },
      count: tests.length - inTestsDir,
    },
    {
      signal: {
        dimension: "testing_docs",
        group: "test_placement",
        value: "tests_dir",
        scope: "project",
      },
      count: inTestsDir,
    },
  );
  return result.filter(({ count }) => count > 0);
}

function compare(
  generated: string,
  finalized: string,
  context: ComparisonContext = {},
) {
  const before = features(generated, context.generatedFiles ?? context.files);
  const after = features(finalized, context.finalizedFiles ?? context.files);
  const count = (items: typeof before, signal: PreferenceSignal) =>
    items.find(
      (item) =>
        item.signal.group === signal.group &&
        item.signal.value === signal.value,
    )?.count ?? 0;
  const increased = after
    .filter(({ signal, count: added }) => added > count(before, signal))
    .map(({ signal }) => signal);
  const decreased = before
    .filter(({ signal, count: removed }) => removed > count(after, signal))
    .map(({ signal }) => signal);
  return {
    supporting: increased.filter((signal) =>
      decreased.some((other) => other.group === signal.group),
    ),
    contradicting: decreased.filter((signal) =>
      increased.some((other) => other.group === signal.group),
    ),
  };
}

export function compareGeneratedVsFinalized(
  generated: string,
  finalized: string,
  context?: ComparisonContext,
): PreferenceSignal[] {
  return compare(generated, finalized, context).supporting;
}

export interface LearnedPreference extends PreferenceSignal {
  id: string;
  ownerId: string;
  projectId?: string;
  status: "inferred" | "approved" | "rejected";
  supportingEvidence: number;
  contradictingEvidence: number;
  confidence: number;
  confidenceLevel: "low" | "medium" | "high";
  conflictIds: string[];
  updatedAt: number;
}

type PreferenceFilter = Partial<
  Pick<
    LearnedPreference,
    "scope" | "status" | "ownerId" | "projectId" | "dimension"
  >
>;
type PreferenceOwner = { ownerId: string; projectId: string };

function visibleTo(record: LearnedPreference, owner?: PreferenceOwner) {
  return (
    !owner ||
    (record.ownerId === owner.ownerId &&
      (record.scope === "personal" || record.projectId === owner.projectId))
  );
}

function conflict(a: LearnedPreference, b: LearnedPreference) {
  return (
    a.ownerId === b.ownerId &&
    a.dimension === b.dimension &&
    a.group === b.group &&
    a.value !== b.value &&
    (a.scope === "personal" ||
      b.scope === "personal" ||
      a.projectId === b.projectId)
  );
}

function score(pref: LearnedPreference) {
  pref.confidence =
    pref.status === "approved"
      ? 1
      : pref.status === "rejected"
        ? 0
        : pref.supportingEvidence /
          (pref.supportingEvidence + pref.contradictingEvidence + 2);
  pref.confidenceLevel =
    pref.confidence >= 0.75
      ? "high"
      : pref.confidence >= 0.5
        ? "medium"
        : "low";
}

function resolveConflicts(records: readonly LearnedPreference[]) {
  return records.map((pref) => ({
    ...pref,
    conflictIds:
      pref.status === "rejected"
        ? []
        : records
            .filter(
              (other) => other.status !== "rejected" && conflict(pref, other),
            )
            .map(({ id }) => id),
  }));
}

export class PreferenceLearningStore {
  private readonly store;
  private readonly now;

  constructor(options: { rootDir: string; now?: () => number }) {
    this.now = options.now ?? Date.now;
    this.store = new LearningStore(options.rootDir, "preferences.json", () => ({
      preferences: [] as LearnedPreference[],
      seen: [] as { ownerId: string; projectId?: string; eventId: string }[],
      rejections: [] as {
        ownerId: string;
        projectId?: string;
        reason: string;
      }[],
    }));
  }

  recordInteraction(input: PreferenceInteraction) {
    const event = redactData(input);
    let supporting: PreferenceSignal[] = [];
    let contradicting: PreferenceSignal[] = [];
    switch (event.type) {
      case "patch_accepted":
      case "suggestion_rejected": {
        const observed = features(event.generated, event.files);
        const signals = observed
          .filter(
            ({ signal }) =>
              !observed.some(
                (other) =>
                  other.signal.group === signal.group &&
                  other.signal.value !== signal.value,
              ),
          )
          .map(({ signal }) => signal);
        if (event.type === "patch_accepted") supporting = signals;
        else contradicting = signals;
        break;
      }
      case "manual_correction":
        ({ supporting, contradicting } = compare(
          event.generated,
          event.finalized,
          event,
        ));
        break;
      case "response_feedback":
        for (const [group, value, pair] of [
          ["length", event.length, ["concise", "detailed"]],
          ["format", event.formatting, ["bulleted", "prose"]],
        ] as const) {
          if (!value) continue;
          supporting.push({
            dimension: "response_format",
            scope: "personal",
            group,
            value,
          });
          for (const opposite of pair) {
            if (opposite !== value)
              contradicting.push({
                dimension: "response_format",
                scope: "personal",
                group,
                value: opposite,
              });
          }
        }
    }
    return this.store.update((state) => {
      const { ownerId, projectId, eventId } = event;
      if (
        eventId &&
        state.seen.some(
          (entry) =>
            entry.ownerId === ownerId &&
            entry.projectId === projectId &&
            entry.eventId === eventId,
        )
      )
        return [];
      if (eventId)
        state.seen.push({
          ownerId,
          ...(projectId === undefined ? {} : { projectId }),
          eventId,
        });
      if (event.type === "suggestion_rejected" && event.reason)
        state.rejections.push({
          ownerId,
          ...(projectId === undefined ? {} : { projectId }),
          reason: event.reason.slice(0, 500),
        });
      const changed = new Set<string>();
      for (const [signals, supports] of [
        [supporting, true],
        [contradicting, false],
      ] as const) {
        for (const signal of signals) {
          if (signal.scope === "project" && !projectId) continue;
          const signalProject =
            signal.scope === "project" ? projectId : undefined;
          let pref = state.preferences.find(
            (record) =>
              record.ownerId === ownerId &&
              record.projectId === signalProject &&
              record.scope === signal.scope &&
              record.dimension === signal.dimension &&
              record.group === signal.group &&
              record.value === signal.value,
          );
          if (!pref) {
            pref = {
              ...signal,
              id: randomUUID(),
              ownerId,
              ...(signalProject === undefined
                ? {}
                : { projectId: signalProject }),
              status: "inferred",
              supportingEvidence: 0,
              contradictingEvidence: 0,
              confidence: 0,
              confidenceLevel: "low",
              conflictIds: [],
              updatedAt: this.now(),
            };
            state.preferences.push(pref);
          }
          if (supports) pref.supportingEvidence++;
          else pref.contradictingEvidence++;
          pref.updatedAt = this.now();
          score(pref);
          changed.add(pref.id);
        }
      }
      return resolveConflicts(state.preferences).filter(({ id }) =>
        changed.has(id),
      );
    });
  }

  async listPreferences(filter: PreferenceFilter = {}) {
    const { preferences } = await this.store.read();
    return resolveConflicts(preferences).filter((record) =>
      Object.entries(redactData(filter)).every(
        ([key, value]) => record[key as keyof PreferenceFilter] === value,
      ),
    );
  }

  async detectConflicts() {
    return (await this.listPreferences()).filter(
      ({ conflictIds }) => conflictIds.length > 0,
    );
  }

  approvePreference(id: string, owner?: PreferenceOwner) {
    return this.change(id, owner, (record) => {
      record.status = "approved";
    });
  }

  rejectPreference(id: string, owner?: PreferenceOwner) {
    return this.change(id, owner, (record) => {
      record.status = "rejected";
    });
  }

  modifyPreference(
    id: string,
    patch: { value?: string; scope?: Scope; projectId?: string },
    owner?: PreferenceOwner,
  ) {
    const safe = redactData(patch);
    return this.change(id, owner, (record, records) => {
      const scope = safe.scope ?? record.scope;
      const project =
        scope === "project" ? (safe.projectId ?? record.projectId) : undefined;
      const value = safe.value?.trim() ?? record.value;
      if (!value || (scope === "project" && !project))
        throw new Error("A value and valid preference scope are required.");
      if (
        records.some(
          (other) =>
            other.id !== id &&
            other.ownerId === record.ownerId &&
            other.dimension === record.dimension &&
            other.group === record.group &&
            other.scope === scope &&
            other.projectId === project &&
            other.value === value,
        )
      )
        throw new Error("A matching preference already exists.");
      if (
        record.value !== value ||
        record.scope !== scope ||
        record.projectId !== project
      ) {
        record.supportingEvidence = 0;
        record.contradictingEvidence = 0;
      }
      record.value = value;
      record.scope = scope;
      if (project === undefined) delete record.projectId;
      else record.projectId = project;
    });
  }

  removePreference(id: string, owner?: PreferenceOwner) {
    return this.store.update((state) => {
      const at = state.preferences.findIndex(
        (pref) => pref.id === id && visibleTo(pref, owner),
      );
      if (at < 0) return false;
      state.preferences.splice(at, 1);
      return true;
    });
  }

  private change(
    id: string,
    owner: PreferenceOwner | undefined,
    apply: (record: LearnedPreference, all: LearnedPreference[]) => void,
  ) {
    return this.store.update(({ preferences }) => {
      const record = preferences.find(
        (pref) => pref.id === id && visibleTo(pref, owner),
      );
      if (!record) return undefined;
      apply(record, preferences);
      record.updatedAt = this.now();
      score(record);
      return resolveConflicts(preferences).find((pref) => pref.id === id);
    });
  }

  async retrieveForPrompt(input: {
    ownerId: string;
    projectId: string;
    minConfidence?: number;
    includeUnapproved?: boolean;
    limit?: number;
  }) {
    const {
      ownerId,
      projectId,
      minConfidence = 0.5,
      includeUnapproved = true,
      limit = 8,
    } = redactData(input);
    const eligible = (await this.listPreferences({ ownerId })).filter(
      (pref) =>
        (pref.scope === "personal" || pref.projectId === projectId) &&
        pref.status !== "rejected" &&
        (pref.status === "approved" ||
          (includeUnapproved && pref.supportingEvidence > 0)) &&
        pref.confidence >= minConfidence,
    );
    const winners = new Map<string, LearnedPreference>();
    const ties = new Set<string>();
    for (const pref of eligible.sort(
      (a, b) =>
        Number(b.scope === "project") - Number(a.scope === "project") ||
        b.confidence - a.confidence ||
        b.updatedAt - a.updatedAt,
    )) {
      const key = `${pref.dimension}:${pref.group}`;
      const winner = winners.get(key);
      if (!winner) winners.set(key, pref);
      else if (
        winner.confidence === pref.confidence &&
        winner.scope === pref.scope &&
        conflict(winner, pref)
      )
        ties.add(key);
    }
    return resolveConflicts(
      [...winners.entries()]
        .filter(([key]) => !ties.has(key))
        .map(([, pref]) => pref),
    ).slice(0, Math.max(0, limit));
  }
}
