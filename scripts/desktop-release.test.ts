import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const workflow = Bun.YAML.parse(
  await Bun.file(
    join(import.meta.dir, "../.github/workflows/desktop.yml"),
  ).text(),
) as { jobs: { release: { steps: { run?: string }[] } } };
const publish = workflow.jobs.release.steps.find((step) => step.run)?.run;
const installers = [
  "installers/MARS-macOS-Apple-Silicon/MARS-0.0.1-macOS-arm64.dmg",
  "installers/MARS-macOS-Intel/MARS-0.0.1-macOS-x64.dmg",
  "installers/MARS-Ubuntu-Debian-x64/MARS-0.0.1-linux-amd64.deb",
  "installers/MARS-Windows-x64/MARS-0.0.1-windows-x64-setup.exe",
];
const repo = "example-owner/example-repository";
const tag = "v0.0.1";
const sha = "a".repeat(40);

function runPublish(files: string[], viewStatus: number, remoteSha = sha) {
  const cwd = mkdtempSync(join(tmpdir(), "mars-desktop-release-"));
  try {
    for (const file of files) {
      const path = join(cwd, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "installer fixture");
    }
    const script = `git() {
      [[ "$1" == ls-remote ]] || return 1
      printf '%s\\t%s\\n' "$REMOTE_SHA" "refs/tags/$TAG"
    }
    gh() {
      if [[ "$2" == view ]]; then return ${viewStatus}; fi
      printf '%s\\n' "$@"
    }
    ${publish}`;
    return Bun.spawnSync(["bash", "-euo", "pipefail", "-c", script], {
      cwd,
      env: {
        ...process.env,
        GITHUB_REPOSITORY: repo,
        GITHUB_SERVER_URL: "https://github.com",
        TAG: tag,
        SHA: sha,
        REMOTE_SHA: remoteSha,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test.each([
  [1, "create", ["--verify-tag", "--title", "MARS 0.0.1", "--generate-notes"]],
  [0, "upload", ["--clobber"]],
] as const)(
  "release view status %i: %s uploads every installer",
  (status, command, flags) => {
    const result = runPublish(installers, status);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n")).toEqual([
      "release",
      command,
      tag,
      ...installers,
      ...flags,
      "--repo",
      repo,
    ]);
  },
);

test.each(installers)("does not publish when %s is missing", (missing) => {
  const result = runPublish(
    installers.filter((file) => file !== missing),
    1,
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Missing release installer:");
  expect(result.stdout.toString()).toBe("");
});

test("does not publish when the release tag moved after packaging", () => {
  const result = runPublish(installers, 1, "b".repeat(40));
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(
    "The release tag no longer resolves to the installer source.",
  );
  expect(result.stdout.toString()).toBe("");
});
