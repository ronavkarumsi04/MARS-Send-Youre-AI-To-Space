import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type LoadedSkill,
  type SkillOutcomeFilter,
  SkillOutcomeLedger,
} from "./outcomes";
import { skillEvidenceReport } from "./report";
import { helpfulness, isQuarantined, rankSkills } from "./selection";

const content = "Review changes and fix the build.";
const current = {
  name: "build",
  sha256: createHash("sha256").update(content).digest("hex"),
};
const old = { name: current.name, sha256: "1".repeat(64) };
const unseen = { name: current.name, sha256: "2".repeat(64) };
const rankable = { name: current.name, status: "active", content } as const;

function withLedger(run: (ledger: SkillOutcomeLedger) => void) {
  const dir = mkdtempSync(join(tmpdir(), "mars-skill-outcomes-"));
  const ledger = new SkillOutcomeLedger(join(dir, "outcomes.sqlite"));
  try {
    run(ledger);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function sample(
  ledger: SkillOutcomeLedger,
  cohort: string,
  skills: readonly LoadedSkill[],
  verified: boolean,
  filter: SkillOutcomeFilter = {},
) {
  for (let i = 0; i < 20; i++)
    ledger.record({
      ...filter,
      task_id: `${cohort}-${i}`,
      skills,
      verified,
      recorded_at: i,
    });
}

test("ranking and quarantine use only the selected content version, not a historical fallback", () =>
  withLedger((ledger) => {
    sample(ledger, "baseline-pass", [], true);
    sample(ledger, "baseline-fail", [], false);
    sample(ledger, "old", [old], false);
    const before = ledger.stats();
    expect(isQuarantined(before.get("build")?.by_version.get(old.sha256))).toBe(
      true,
    );
    expect(isQuarantined(before.get("build"))).toBe(false);
    expect(helpfulness(before.get("build"))).toBe(0);
    expect(rankSkills([rankable], "build", before)).toMatchObject({
      quarantined: [],
      ranked: [{ helpfulness: 0 }],
    });

    ledger.record({
      task_id: "current-one",
      skills: [current],
      verified: false,
      recorded_at: 1,
    });
    expect(rankSkills([rankable], "build", ledger.stats())).toMatchObject({
      quarantined: [],
      ranked: [{ helpfulness: 0 }],
    });
    sample(ledger, "current", [current], true);
    const after = ledger.stats();
    const evidence = after.get("build")?.by_version;
    expect(evidence?.get(old.sha256)).toMatchObject({
      loads: 20,
      verified: 0,
      baseline_loads: 40,
    });
    expect(evidence?.get(current.sha256)).toMatchObject({
      loads: 21,
      verified: 20,
      baseline_loads: 40,
    });
    expect(
      rankSkills([rankable], "build", after).ranked[0]?.helpfulness,
    ).toBeGreaterThan(0);
    expect(
      rankSkills([{ ...rankable, sha256: old.sha256 }], "build", after)
        .quarantined,
    ).toEqual(["build"]);
    expect(
      rankSkills([{ ...rankable, sha256: unseen.sha256 }], "build", after)
        .ranked[0]?.helpfulness,
    ).toBe(0);
  }));

test("scope, repository and workspace filters isolate the skill and its baseline", () =>
  withLedger((ledger) => {
    const here = {
      scope_key: "scope",
      repository: "repo-a",
      workspace: "workspace-a",
    };
    for (const [cohort, dimensions] of [
      ["scope", { ...here, scope_key: "other" }],
      ["repo", { ...here, repository: "repo-b" }],
      ["workspace", { ...here, workspace: "workspace-b" }],
    ] as const) {
      sample(ledger, cohort, [current], false, dimensions);
      sample(ledger, `${cohort}-control`, [], true, dimensions);
      expect(
        rankSkills([rankable], "build", ledger.stats(dimensions)).quarantined,
      ).toEqual(["build"]);
    }
    sample(ledger, "here", [current], true, here);
    sample(ledger, "here-control", [], false, here);
    expect(ledger.outcomes(here)).toHaveLength(40);
    expect(ledger.outcomes("scope")).toHaveLength(120);
    expect(
      ledger.stats(here).get("build")?.by_version.get(current.sha256)
        ?.independent,
    ).toEqual({
      loads: 20,
      verified: 20,
      baseline_loads: 20,
      baseline_rate: 0,
    });
    expect(
      rankSkills([rankable], "build", ledger.stats(here)).ranked[0]
        ?.helpfulness,
    ).toBeGreaterThan(0);
    const missing = { ...here, workspace: "missing" };
    expect(ledger.outcomes(missing)).toEqual([]);
    expect(ledger.stats(missing).size).toBe(0);
  }));

test("only independent loads and skill-free baselines contribute to individual helpfulness", () =>
  withLedger((ledger) => {
    const lint = { name: "lint", sha256: "3".repeat(64) };
    const newLint = { ...lint, sha256: "4".repeat(64) };
    sample(ledger, "baseline", [], true);
    sample(ledger, "other-solo", [lint], false);
    sample(ledger, "together", [current, lint], false);
    ledger.record({
      task_id: "three-versions",
      skills: [current, newLint, { ...old, name: "test" }],
      verified: true,
      recorded_at: 1,
    });
    const stats = ledger.stats();
    const row = stats.get("build")?.by_version.get(current.sha256);
    expect(row?.independent).toEqual({
      loads: 0,
      verified: 0,
      baseline_loads: 20,
      baseline_rate: 1,
    });
    expect(row?.combined).toMatchObject({ loads: 21, verified: 1 });
    expect(row?.combined.co_loaded_with.get("lint")).toEqual(
      new Map([
        [lint.sha256, { loads: 20, verified: 0 }],
        [newLint.sha256, { loads: 1, verified: 1 }],
      ]),
    );
    expect(row?.combined.co_loaded_with.get("test")?.get(old.sha256)).toEqual({
      loads: 1,
      verified: 1,
    });
    expect(
      ledger.outcomes().find((outcome) => outcome.task_id === "three-versions")
        ?.skills,
    ).toHaveLength(3);
    expect(rankSkills([rankable], "build", stats)).toMatchObject({
      quarantined: [],
      ranked: [{ helpfulness: 0 }],
    });

    sample(ledger, "build-solo", [current], false);
    expect(rankSkills([rankable], "build", ledger.stats()).quarantined).toEqual(
      ["build"],
    );
  }));

test("experimental outcomes never count toward observational baselines, ranking, or reports", () =>
  withLedger((ledger) => {
    const experimental = { evidence_source: "experimental" } as const;
    sample(ledger, "observed", [current], false);
    sample(ledger, "observed-control", [], true);
    sample(ledger, "experimental", [current], true, experimental);
    sample(ledger, "experimental-control", [], false, experimental);
    expect(ledger.outcomes()).toHaveLength(80);
    expect(ledger.outcomes(experimental)).toHaveLength(40);
    expect(ledger.outcomes({ evidence_source: "observational" })).toHaveLength(
      40,
    );
    expect(rankSkills([rankable], "build", ledger.stats()).quarantined).toEqual(
      ["build"],
    );
    expect(
      rankSkills([rankable], "build", ledger.stats(experimental)).ranked[0]
        ?.helpfulness,
    ).toBeGreaterThan(0);
    expect(
      skillEvidenceReport({ outcomes: ledger.outcomes(), trials: [] }),
    ).toMatchObject([
      {
        with: { tasks: 20, verified: 0 },
        without: { tasks: 20, verified: 20 },
        held_out: { trials: 0 },
        verdict: "no_evidence",
      },
    ]);
    expect(() =>
      ledger.record({
        task_id: "invalid-source",
        skills: [],
        verified: true,
        recorded_at: 1,
        evidence_source: "other" as "experimental",
      }),
    ).toThrow("CHECK constraint failed");
    expect(ledger.outcomes()).toHaveLength(80);
  }));

test("existing scoped databases reopen with nullable metadata, and new dimensions persist and filter", () => {
  const dir = mkdtempSync(join(tmpdir(), "mars-skill-outcomes-"));
  const path = join(dir, "outcomes.sqlite");
  try {
    const legacy = new Database(path, { create: true });
    try {
      legacy.exec(`CREATE TABLE skill_outcomes (
      scope_key TEXT NOT NULL, task_id TEXT NOT NULL, skills TEXT NOT NULL,
      verified INTEGER NOT NULL, recorded_at INTEGER NOT NULL, cost_usd REAL,
      PRIMARY KEY (scope_key, task_id)
    )`);
      legacy
        .query("INSERT INTO skill_outcomes VALUES (?, ?, ?, 1, 7, 0.5)")
        .run("scope", "legacy", JSON.stringify([current]));
    } finally {
      legacy.close();
    }

    const metadata = {
      scope_key: "scope",
      repository: "repo",
      workspace: "checkout",
      model: "provider/model",
      model_version: "2026-01",
      task_category: "regression",
      task_difficulty: "hard",
    };
    const ledger = new SkillOutcomeLedger(path);
    try {
      ledger.record({
        ...metadata,
        task_id: "new",
        skills: [current],
        verified: false,
        recorded_at: 8,
      });
    } finally {
      ledger.close();
    }
    const reopened = new SkillOutcomeLedger(path);
    try {
      expect(reopened.outcomes({ model: null })).toMatchObject([
        {
          task_id: "legacy",
          repository: null,
          workspace: null,
          model: null,
          model_version: null,
          task_category: null,
          task_difficulty: null,
          evidence_source: "observational",
          cost_usd: 0.5,
        },
      ]);
      expect(reopened.outcomes(metadata)).toMatchObject([
        { ...metadata, task_id: "new", evidence_source: "observational" },
      ]);
      for (const [key, value] of Object.entries(metadata)) {
        expect(
          reopened.outcomes({ [key]: value }).map(({ task_id }) => task_id),
        ).toEqual(key === "scope_key" ? ["legacy", "new"] : ["new"]);
        expect(reopened.stats({ [key]: "different" }).size).toBe(0);
      }
      expect(
        reopened.stats(metadata).get("build")?.by_version.get(current.sha256),
      ).toMatchObject({ loads: 1, verified: 0 });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
