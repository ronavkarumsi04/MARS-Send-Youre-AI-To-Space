import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBench } from "./bench";

describe("mars bench tasks & mars-bench CLI", () => {
  test("manages evaluation tasks, detects duplicates, and matches candidate skills", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-cli-tasks-"));
    try {
      const store = join(dir, "tasks.json");
      const task1File = join(dir, "task1.json");
      const task2File = join(dir, "task2.json");
      const skillFile = join(dir, "SKILL.md");

      await writeFile(
        task1File,
        JSON.stringify({
          task_id: "origin-task",
          split: "validation",
          repository: {
            id: "repo-a",
            url: "https://github.com/example/repo-a.git",
            snapshot: { commit: "1111111111111111111111111111111111111111" },
          },
          request:
            "Fix TypeScript Bun stream cleanup on early client disconnect.",
          target_paths: ["src/stream.ts"],
          expected_outcome: {
            verification_commands: ["bun test"],
            required_tests: ["bun test"],
            acceptance_criteria: ["No leaked handles."],
            forbidden_paths: [],
          },
        }),
      );
      await writeFile(
        task2File,
        JSON.stringify({
          task_id: "unseen-task",
          split: "validation",
          repository: {
            id: "repo-a",
            url: "https://github.com/example/repo-a.git",
            snapshot: { commit: "2222222222222222222222222222222222222222" },
          },
          request:
            "Fix TypeScript Bun HTTP server socket timeout recovery under load.",
          target_paths: ["src/server.ts", "src/server.test.ts"],
          expected_outcome: {
            verification_commands: ["bun test"],
            required_tests: ["bun test"],
            acceptance_criteria: ["Timeouts recover cleanly."],
            forbidden_paths: [],
          },
        }),
      );
      await writeFile(
        skillFile,
        [
          "---",
          "name: bun-http-reliability",
          "description: Fix TypeScript Bun HTTP and stream reliability bugs",
          "---",
          "Always clean up sockets and add Bun regression tests.",
        ].join("\n"),
      );

      const lines: string[] = [];
      const capture = (line: string) => lines.push(line);

      await runBench(
        ["tasks", "add", "--store", store, "--task", task1File, "--approve"],
        capture,
      );
      await runBench(
        ["tasks", "add", "--store", store, "--task", task2File, "--approve"],
        capture,
      );

      lines.length = 0;
      await runBench(["tasks", "validate", "--store", store], capture);
      const validation = JSON.parse(lines.join("\n"));
      expect(validation.clean).toBe(true);
      expect(validation.summary.approved).toBe(2);

      lines.length = 0;
      await runBench(
        [
          "tasks",
          "match",
          "--store",
          store,
          "--skill",
          skillFile,
          "--skill-name",
          "bun-http-reliability",
          "--evidence",
          "origin-task",
          "--min-tasks",
          "1",
        ],
        capture,
      );
      const selection = JSON.parse(lines.join("\n"));
      expect(selection.sufficient).toBe(true);
      expect(
        selection.selected.map(
          (s: { task: { task_id: string } }) => s.task.task_id,
        ),
      ).toEqual(["unseen-task"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runs offline MARS Bench across multiple fixture repositories and writes reproducible reports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-cli-bench-"));
    try {
      const outDir = join(dir, "out");
      const lines: string[] = [];
      await runBench(
        [
          "mars-bench",
          "--offline",
          "--out",
          outDir,
          "--experiments",
          "A,B,C,F,H",
          "--seed",
          "cli-seed-1",
        ],
        (line) => lines.push(line),
      );
      expect(lines[0]).toContain("Wrote MARS Bench report");

      const report = JSON.parse(
        await readFile(join(outDir, "report.json"), "utf8"),
      );
      expect(report.simulated).toBe(true);
      expect(report.multi_repo).toBe(true);
      expect(Object.keys(report.experiments)).toEqual([
        "A",
        "B",
        "C",
        "F",
        "H",
      ]);
      const markdown = await readFile(join(outDir, "report.md"), "utf8");
      expect(markdown).toContain("MARS Bench Report");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
