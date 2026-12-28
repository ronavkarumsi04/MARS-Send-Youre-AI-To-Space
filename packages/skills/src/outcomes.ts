import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isValidSkillName } from "./discovery";
import { type GateTrial, GateTrialsSchema, type SkillGateResult } from "./gate";
import type { SkillOutcomeStats } from "./selection";

/** One loaded skill, bound to the exact content the task saw. */
export interface LoadedSkill {
  name: string;
  sha256: string;
}

export type SkillEvidenceSource = "observational" | "experimental";

export interface SkillOutcomeFilter {
  /** Task ids are unique only within a scope. */
  scope_key?: string;
  repository?: string | null;
  workspace?: string | null;
  model?: string | null;
  model_version?: string | null;
  task_category?: string | null;
  task_difficulty?: string | null;
  evidence_source?: SkillEvidenceSource;
}

export interface SkillOutcome extends SkillOutcomeFilter {
  task_id: string;
  skills: readonly LoadedSkill[];
  /** The host's verdict for the task's exact candidate. */
  verified: boolean;
  cost_usd?: number | null;
  recorded_at: number;
}

export interface SkillOutcomeRow extends SkillOutcome {
  scope_key: string;
  cost_usd: number | null;
}

export interface SkillTrialRow extends GateTrial {
  scope_key: string;
  skill: string;
  recorded_at: number;
}

export interface SkillGateOverride {
  proposal_id: string;
  actor: string;
  reason: string;
  recorded_at: number;
}

interface LoadCounts {
  loads: number;
  verified: number;
}

interface AttributedSkillOutcome extends SkillOutcomeStats {
  independent: NonNullable<SkillOutcomeStats["independent"]>;
  combined: LoadCounts & {
    /** Partner names and exact versions, keyed by name and then hash. */
    co_loaded_with: ReadonlyMap<string, ReadonlyMap<string, LoadCounts>>;
  };
}

export interface SkillVersionOutcomeView extends AttributedSkillOutcome {
  sha256: string;
}

/** The name-level totals are descriptive only; decisions use by_version. */
export interface SkillOutcomeView extends AttributedSkillOutcome {
  versions: number;
  by_version: ReadonlyMap<string, SkillVersionOutcomeView>;
}

type StoredOutcome = Omit<SkillOutcomeRow, "skills" | "verified"> & {
  skills: string;
  verified: number;
};

const OUTCOME_DIMENSIONS = {
  repository: "TEXT",
  workspace: "TEXT",
  model: "TEXT",
  model_version: "TEXT",
  task_category: "TEXT",
  task_difficulty: "TEXT",
  evidence_source:
    "TEXT NOT NULL DEFAULT 'observational' CHECK (evidence_source IN ('observational', 'experimental'))",
} as const;

const MAX_SKILLS_PER_TASK = 1_024;
const SHA256 = /^[a-f0-9]{64}$/;
/** Scope given to rows recorded before outcomes were scoped. */
export const LEGACY_SCOPE = "legacy-unscoped";

interface Attribution extends LoadCounts {
  solo: LoadCounts;
  combined: LoadCounts & {
    co_loaded_with: Map<string, Map<string, LoadCounts>>;
  };
}

function newAttribution(): Attribution {
  return {
    loads: 0,
    verified: 0,
    solo: { loads: 0, verified: 0 },
    combined: { loads: 0, verified: 0, co_loaded_with: new Map() },
  };
}

function countLoad(counts: LoadCounts, verified: boolean): void {
  counts.loads++;
  if (verified) counts.verified++;
}

function addAttribution(
  entry: Attribution,
  skill: LoadedSkill,
  row: SkillOutcomeRow,
): void {
  countLoad(entry, row.verified);
  if (row.skills.length === 1) {
    countLoad(entry.solo, row.verified);
    return;
  }
  countLoad(entry.combined, row.verified);
  const partners = entry.combined.co_loaded_with;
  for (const partner of row.skills) {
    if (partner.name === skill.name) continue;
    const versions =
      partners.get(partner.name) ?? new Map<string, LoadCounts>();
    const counts = versions.get(partner.sha256) ?? { loads: 0, verified: 0 };
    countLoad(counts, row.verified);
    versions.set(partner.sha256, counts);
    partners.set(partner.name, versions);
  }
}

function attributionView(
  name: string,
  { loads, verified, solo, combined }: Attribution,
  baseline: LoadCounts,
  noSkills: LoadCounts,
) {
  return {
    name,
    loads,
    verified,
    baseline_loads: baseline.loads,
    baseline_rate: baseline.loads ? baseline.verified / baseline.loads : 0,
    independent: {
      ...solo,
      baseline_loads: noSkills.loads,
      baseline_rate: noSkills.loads ? noSkills.verified / noSkills.loads : 0,
    },
    combined,
  };
}

/**
 * Durable record of which skill versions each verified task loaded and what
 * the host's verdict was. One row per task: a re-verified task replaces its
 * earlier verdict instead of counting twice. Only host verdicts are recorded,
 * so model self-reports never become learning signal.
 */
export class SkillOutcomeLedger {
  private readonly db: Database;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrateUnscoped();
    this.createGates();
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS skill_outcomes (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        skills TEXT NOT NULL,
        verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (scope_key, task_id)
      )`,
    );
    this.db
      .transaction(() => {
        const columns = this.db
          .query("SELECT name FROM pragma_table_info('skill_outcomes')")
          .all() as { name: string }[];
        if (!columns.some((column) => column.name === "cost_usd"))
          this.db.exec("ALTER TABLE skill_outcomes ADD COLUMN cost_usd REAL");
        for (const [name, definition] of Object.entries(OUTCOME_DIMENSIONS)) {
          if (!columns.some((column) => column.name === name))
            this.db.exec(
              `ALTER TABLE skill_outcomes ADD COLUMN ${name} ${definition}`,
            );
        }
        this.db.exec(`CREATE TABLE IF NOT EXISTS skill_trials (
      scope_key TEXT NOT NULL,
      skill TEXT NOT NULL,
      task_id TEXT NOT NULL,
      trial TEXT NOT NULL,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (scope_key, skill, task_id)
    )`);
      })
      .immediate();
  }

  private createGates(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS skill_gates (
        digest TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL,
        passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
        result TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS skill_gate_overrides (
        proposal_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      )`,
    );
  }

  /** Moves rows from a task-id-only table under one fixed legacy scope, atomically. */
  private migrateUnscoped(): void {
    const columns = this.db
      .query("SELECT name FROM pragma_table_info('skill_outcomes')")
      .all() as { name: string }[];
    if (!columns.length || columns.some((c) => c.name === "scope_key")) return;
    this.db.transaction(() => {
      this.db.exec(
        "ALTER TABLE skill_outcomes RENAME TO skill_outcomes_unscoped",
      );
      this.db.exec(
        `CREATE TABLE skill_outcomes (
          scope_key TEXT NOT NULL,
          task_id TEXT NOT NULL,
          skills TEXT NOT NULL,
          verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (scope_key, task_id)
        )`,
      );
      this.db
        .query(
          `INSERT INTO skill_outcomes (scope_key, task_id, skills, verified, recorded_at)
           SELECT $legacy, task_id, skills, verified, recorded_at FROM skill_outcomes_unscoped`,
        )
        .run({ legacy: LEGACY_SCOPE });
      this.db.exec("DROP TABLE skill_outcomes_unscoped");
    })();
  }

  record(outcome: SkillOutcome): void {
    if (
      outcome.cost_usd != null &&
      (!Number.isFinite(outcome.cost_usd) || outcome.cost_usd < 0)
    )
      throw new Error("Invalid outcome cost.");
    if (!outcome.task_id || outcome.task_id.length > 256)
      throw new Error("Invalid task id.");
    const scopeKey = outcome.scope_key ?? "";
    if (scopeKey.length > 1_024) throw new Error("Invalid scope key.");
    if (outcome.skills.length > MAX_SKILLS_PER_TASK)
      throw new Error("Too many skills.");
    const names = new Set<string>();
    for (const skill of outcome.skills) {
      if (!skill.name || skill.name.length > 128 || !SHA256.test(skill.sha256))
        throw new Error("Invalid loaded skill.");
      if (names.has(skill.name)) throw new Error("Duplicate loaded skill.");
      names.add(skill.name);
    }
    this.db
      .query(
        `INSERT INTO skill_outcomes (
           scope_key, task_id, skills, verified, recorded_at, cost_usd, repository,
           workspace, model, model_version, task_category, task_difficulty, evidence_source
         )
         VALUES (
           $scope_key, $task_id, $skills, $verified, $recorded_at, $cost_usd, $repository,
           $workspace, $model, $model_version, $task_category, $task_difficulty, $evidence_source
         )
         ON CONFLICT(scope_key, task_id) DO UPDATE SET
           skills = excluded.skills,
           verified = excluded.verified,
           cost_usd = excluded.cost_usd,
           repository = excluded.repository,
           workspace = excluded.workspace,
           model = excluded.model,
           model_version = excluded.model_version,
           task_category = excluded.task_category,
           task_difficulty = excluded.task_difficulty,
           evidence_source = excluded.evidence_source,
           recorded_at = excluded.recorded_at`,
      )
      .run({
        scope_key: scopeKey,
        task_id: outcome.task_id,
        skills: JSON.stringify(outcome.skills),
        verified: outcome.verified ? 1 : 0,
        cost_usd: outcome.cost_usd ?? null,
        repository: outcome.repository ?? null,
        workspace: outcome.workspace ?? null,
        model: outcome.model ?? null,
        model_version: outcome.model_version ?? null,
        task_category: outcome.task_category ?? null,
        task_difficulty: outcome.task_difficulty ?? null,
        evidence_source: outcome.evidence_source ?? "observational",
        recorded_at: outcome.recorded_at,
      });
  }

  outcomes(filter: SkillOutcomeFilter | string = {}): SkillOutcomeRow[] {
    const filters = typeof filter === "string" ? { scope_key: filter } : filter;
    const columns = [
      "scope_key",
      ...(Object.keys(
        OUTCOME_DIMENSIONS,
      ) as (keyof typeof OUTCOME_DIMENSIONS)[]),
    ] as const;
    const clauses: string[] = [];
    const values: (string | null)[] = [];
    for (const column of columns) {
      const value = filters[column];
      if (value === undefined) continue;
      clauses.push(`${column} IS ?`);
      values.push(value);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT * FROM skill_outcomes ${where} ORDER BY scope_key, task_id`,
      )
      .all(...values) as StoredOutcome[];
    return rows.map((row) => ({
      ...row,
      skills: JSON.parse(row.skills) as LoadedSkill[],
      verified: row.verified === 1,
    }));
  }

  recordTrials(
    scopeKey: string,
    skill: string,
    trials: readonly GateTrial[],
    recordedAt = Date.now(),
  ): void {
    if (scopeKey.length > 1_024) throw new Error("Invalid scope key.");
    if (!isValidSkillName(skill)) throw new Error("Invalid skill name.");
    const parsed = GateTrialsSchema.parse(trials);
    if (new Set(parsed.map((trial) => trial.task_id)).size !== parsed.length)
      throw new Error("Duplicate trial.");
    this.db.transaction(() => {
      const insert =
        this.db.query(`INSERT INTO skill_trials (scope_key, skill, task_id, trial, recorded_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope_key, skill, task_id) DO UPDATE SET trial = excluded.trial, recorded_at = excluded.recorded_at`);
      for (const trial of parsed)
        insert.run(
          scopeKey,
          skill,
          trial.task_id,
          JSON.stringify(trial),
          recordedAt,
        );
    })();
  }

  trials(scopeKey?: string, skill?: string): SkillTrialRow[] {
    const rows = this.db
      .query(`SELECT scope_key, skill, trial, recorded_at FROM skill_trials
      WHERE (? IS NULL OR scope_key = ?) AND (? IS NULL OR skill = ?) ORDER BY scope_key, skill, task_id`)
      .all(
        scopeKey ?? null,
        scopeKey ?? null,
        skill ?? null,
        skill ?? null,
      ) as {
      scope_key: string;
      skill: string;
      trial: string;
      recorded_at: number;
    }[];
    return rows.map(({ trial, ...row }) => ({
      ...row,
      ...(JSON.parse(trial) as GateTrial),
    }));
  }

  /**
   * Keeps every gate verdict, one row per input digest. Re-running the same
   * gate moves its row to newest, since the newest verdict decides acceptance.
   */
  recordGate(result: SkillGateResult, recordedAt = Date.now()): void {
    if (!result.proposal_id || result.proposal_id.length > 256)
      throw new Error("Invalid proposal id.");
    if (!SHA256.test(result.digest)) throw new Error("Invalid gate digest.");
    this.db.transaction(() => {
      this.db
        .query("DELETE FROM skill_gates WHERE digest = ?")
        .run(result.digest);
      this.db
        .query(
          `INSERT INTO skill_gates (digest, proposal_id, passed, result, recorded_at)
         VALUES ($digest, $proposal_id, $passed, $result, $recorded_at)`,
        )
        .run({
          digest: result.digest,
          proposal_id: result.proposal_id,
          passed: result.passed ? 1 : 0,
          // JSON has no Infinity; a free baseline with a paid candidate has one.
          result: JSON.stringify(result, (_, value) =>
            value === Number.POSITIVE_INFINITY ? "Infinity" : value,
          ),
          recorded_at: recordedAt,
        });
    })();
  }

  /** Gate verdicts for a proposal, oldest first. */
  gates(proposalId: string): SkillGateResult[] {
    return (
      this.db
        .query(
          "SELECT result FROM skill_gates WHERE proposal_id = ? ORDER BY recorded_at, rowid",
        )
        .all(proposalId) as { result: string }[]
    ).map((row) => {
      const result = JSON.parse(row.result) as SkillGateResult;
      if ((result.cost_ratio as unknown) === "Infinity")
        result.cost_ratio = Number.POSITIVE_INFINITY;
      if ((result.options?.max_cost_ratio as unknown) === "Infinity")
        result.options.max_cost_ratio = Number.POSITIVE_INFINITY;
      return result;
    });
  }

  /** Records who accepted a proposal without a passing gate verdict, and why. */
  recordGateOverride(override: SkillGateOverride): void {
    if (!override.proposal_id || override.proposal_id.length > 256)
      throw new Error("Invalid proposal id.");
    if (!override.actor.trim() || !override.reason.trim())
      throw new Error("A gate override needs an actor and a reason.");
    this.db
      .query(
        `INSERT INTO skill_gate_overrides (proposal_id, actor, reason, recorded_at)
         VALUES ($proposal_id, $actor, $reason, $recorded_at)`,
      )
      .run({ ...override });
  }

  /** Gate overrides for a proposal, oldest first. */
  gateOverrides(proposalId: string): SkillGateOverride[] {
    return this.db
      .query(
        "SELECT proposal_id, actor, reason, recorded_at FROM skill_gate_overrides WHERE proposal_id = ? ORDER BY recorded_at, rowid",
      )
      .all(proposalId) as SkillGateOverride[];
  }

  /** A single evidence source per query; ranking defaults to host observations. */
  stats(filter: SkillOutcomeFilter = {}): Map<string, SkillOutcomeView> {
    const rows = this.outcomes({
      ...filter,
      evidence_source: filter.evidence_source ?? "observational",
    });
    const total = { loads: 0, verified: 0 };
    const noSkills = { loads: 0, verified: 0 };
    const perSkill = new Map<
      string,
      { all: Attribution; versions: Map<string, Attribution> }
    >();
    for (const row of rows) {
      countLoad(total, row.verified);
      if (!row.skills.length) countLoad(noSkills, row.verified);
      for (const skill of row.skills) {
        const entry = perSkill.get(skill.name) ?? {
          all: newAttribution(),
          versions: new Map<string, Attribution>(),
        };
        const version = entry.versions.get(skill.sha256) ?? newAttribution();
        addAttribution(entry.all, skill, row);
        addAttribution(version, skill, row);
        entry.versions.set(skill.sha256, version);
        perSkill.set(skill.name, entry);
      }
    }
    const stats = new Map<string, SkillOutcomeView>();
    for (const [name, { all, versions }] of perSkill) {
      const baseline = {
        loads: total.loads - all.loads,
        verified: total.verified - all.verified,
      };
      const by_version = new Map<string, SkillVersionOutcomeView>();
      for (const [sha256, version] of versions) {
        by_version.set(sha256, {
          ...attributionView(name, version, baseline, noSkills),
          sha256,
        });
      }
      stats.set(name, {
        ...attributionView(name, all, baseline, noSkills),
        versions: versions.size,
        by_version,
      });
    }
    return stats;
  }

  close(): void {
    this.db.close();
  }
}
