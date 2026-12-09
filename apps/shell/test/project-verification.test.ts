import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadHostChecks } from "@mars/workbench";
import {
  sandboxRefreshState,
  sandboxStatusBridge,
} from "../src/main/docker-setup";
import { startLocalWorkbench } from "../src/main/local-workbench";
import {
  projectChecksFile,
  readProjectChecks,
  removeProjectChecks,
  saveProjectChecks,
} from "../src/main/project-verification";
import { ResultSchema } from "../src/main/protocol";

let root: string;
let source: string;
let approvals: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "mars-project-checks-")));
  source = join(root, "checkout");
  approvals = join(root, "approvals");
  await mkdir(source);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const protectedScript = "test -f README.md";

async function writeChecks(
  file = join(root, "checks.json"),
  script = "check.sh",
) {
  await writeFile(
    file,
    JSON.stringify({
      schema_version: 1,
      checks: [
        {
          id: "project-test",
          label: "Project test",
          argv: ["sh", ".mars-check.sh"],
          protected_files: [{ path: ".mars-check.sh", source: script }],
        },
        {
          id: "project-lint",
          label: "Project lint",
          argv: ["sh", "-c", "echo lint"],
        },
      ],
    }),
  );
  return file;
}

async function projectProposal() {
  await writeFile(join(root, "check.sh"), protectedScript);
  return readProjectChecks(source, await writeChecks());
}

test("imports only selected host checks and preserves their reviewed definition and script outside the checkout", async () => {
  const candidate = await projectProposal();
  expect(candidate.checks.map(({ definition }) => definition.id)).toEqual([
    "project-test",
    "project-lint",
  ]);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  await expect(
    saveProjectChecks(approvals, source, candidate, new Set()),
  ).rejects.toThrow();
  await writeFile(join(root, "check.sh"), "exit 0");
  await writeFile(join(source, ".mars-check.sh"), "exit 0");
  await saveProjectChecks(
    approvals,
    source,
    candidate,
    new Set(["project-test", "unknown"]),
  );
  const path = await projectChecksFile(approvals, source);
  if (!path) throw new Error("Missing saved checks");
  const checks = await loadHostChecks(path, source);
  expect(checks.map(({ id, argv }) => ({ id, argv }))).toEqual([
    {
      id: "project-test",
      argv: ["sh", ".mars-check.sh"],
    },
  ]);
  const overlay = checks[0]?.protected_files[0];
  expect(overlay?.path).toBe(".mars-check.sh");
  expect(await readFile(overlay?.source ?? "", "utf8")).toBe(protectedScript);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(overlay?.source ?? "")).mode & 0o777).toBe(0o600);
  const updated = await readProjectChecks(source, join(root, "checks.json"));
  if (!updated || !overlay)
    throw new Error("Missing updated proposal or overlay");
  await saveProjectChecks(
    approvals,
    source,
    updated,
    new Set(["project-test"]),
  );
  await expect(stat(overlay.source)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(dirname(path))).toHaveLength(2);
  await removeProjectChecks(approvals, source);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  expect(await readdir(dirname(path))).toEqual([]);
});

test("refuses to import checkout-owned definitions or scripts", async () => {
  const file = await writeChecks(join(source, "checks.json"));
  await expect(readProjectChecks(source, file)).rejects.toThrow(
    "must be outside the checkout",
  );
  await writeFile(join(source, "check.sh"), "exit 0");
  await expect(
    readProjectChecks(
      source,
      await writeChecks(undefined, "checkout/check.sh"),
    ),
  ).rejects.toThrow("must be outside the checkout");
  await expect(
    saveProjectChecks(
      join(source, "approvals"),
      source,
      await projectProposal(),
      new Set(["project-test"]),
    ),
  ).rejects.toThrow("must be stored outside the project");
});

test("does not enable legacy script approvals or transfer host approvals to a replacement checkout", async () => {
  const candidate = await projectProposal();
  await saveProjectChecks(
    approvals,
    source,
    candidate,
    new Set(["project-test"]),
  );
  const path = await projectChecksFile(approvals, source);
  if (!path) throw new Error("Missing saved checks");
  const legacy = join(dirname(path), "checks.json");
  await rename(path, legacy);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  await rename(legacy, path);
  await rename(source, join(root, "old-checkout"));
  await mkdir(source);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  await expect(
    saveProjectChecks(approvals, source, candidate, new Set(["project-test"])),
  ).rejects.toThrow("same folder");
});

test("the local workbench advertises approved checks and reports when Docker is unavailable", async () => {
  const candidate = await projectProposal();
  const resources = join(root, "resources");
  await mkdir(resources);
  await symlink(process.execPath, join(resources, "bun"));
  await symlink(resolve("apps"), join(resources, "apps"));
  await saveProjectChecks(
    approvals,
    source,
    candidate,
    new Set(["project-test"]),
  );
  const other = join(root, "other");
  await mkdir(other);
  const state = join(root, "Application Support", "state");
  const alias = join(root, "state-alias");
  const unsafe = join(root, "state,with,commas");
  await mkdir(unsafe);
  await symlink(unsafe, alias);
  for (const options of [
    {
      project: source,
      state,
      unavailable: "Docker CLI is not installed or executable",
      refresh: "idle",
    },
    { project: other, state, unavailable: undefined, refresh: "unavailable" },
    {
      project: source,
      state: alias,
      unavailable:
        "The private workspace path contains characters that Docker mounts do not support",
      refresh: "unavailable",
    },
  ]) {
    const workbench = startLocalWorkbench({
      resources,
      source: options.project,
      state: options.state,
      projectVerificationRoot: approvals,
      dockerPath: join(root, "missing-docker"),
    });
    try {
      const connection = await workbench.connection();
      if (!connection.ok) throw new Error(connection.reason);
      expect(
        await sandboxRefreshState(sandboxStatusBridge(connection.connection)),
      ).toBe(options.refresh);
      const response = await fetch(`${connection.connection.url}/v1/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${connection.connection.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ method: "workbench.describe", params: {} }),
      });
      const payload = ResultSchema["workbench.describe"].parse(
        (await response.json()).result,
      );
      if (options.project === source) {
        expect(payload.checks?.map(({ id }) => id)).toEqual(["project-test"]);
        expect(payload.verification_readiness?.reason).toBe(
          options.unavailable,
        );
      } else {
        expect(payload.checks ?? []).toEqual([]);
        expect(payload.verification_readiness).toBeUndefined();
      }
    } finally {
      await workbench.stop();
    }
  }
}, 30000);
