import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../package.json";

function cli(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "mars-help-"));
  try {
    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "main.ts"), ...args],
      {
        cwd: home,
        env: { PATH: process.env.PATH, HOME: home, MARS_HOME: home },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10000,
      },
    );
    expect(readdirSync(home).filter((name) => name !== ".bun")).toEqual([]);
    return {
      exit: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const commands = [
  "doctor",
  "smoke",
  "models",
  "serve",
  "parallel",
  "outpost",
  "session",
  "render",
  "commands",
  "vault",
  "mcp",
  "memory",
  "skills",
  "team",
  "evolution",
  "datasets",
  "specialists",
  "bench",
];

test("root help and version use stdout", () => {
  const help = cli("--help");
  expect(help.exit).toBe(0);
  expect(help.stderr).toBe("");
  expect(help.stdout).toMatchSnapshot();
  for (const alias of ["-h", "help"]) expect(cli(alias)).toEqual(help);
  for (const alias of ["-V", "--version"])
    expect(cli(alias)).toEqual({
      exit: 0,
      stdout: `mars ${version}\n`,
      stderr: "",
    });
});

for (const command of commands) {
  test(`mars ${command} help is side-effect free`, () => {
    const help = cli(command, "--help");
    expect(help.exit).toBe(0);
    expect(help.stdout).toStartWith(`Usage: mars ${command}`);
    expect(help.stderr).toBe("");
    expect(help.stdout).toMatchSnapshot();
    expect(cli(command, "-h")).toEqual(help);
    expect(cli("help", command)).toEqual(help);
  });
}

test("nested help never requires credentials, opens stores or starts a job", () => {
  for (const path of [
    "models --trust-project add",
    "mcp approve",
    "memory proposals accept",
    "skills gate",
    "datasets build",
    "vault import",
    "commands expand",
    "commands --source directory list",
    "team serve",
    "evolution live-smoke",
    "specialists evaluate",
    "bench learning",
    "bench edit-formats",
  ]) {
    const result = cli(...path.split(" "), "--help");
    expect(result.exit).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(path.split(" ").at(-1) as string);
  }
}, 30000);

test("unknown subcommands point to the same help topic through either alias", () => {
  for (const [path, topic] of [
    ["specialists evalute --help", "specialists"],
    ["help bench learing", "bench"],
    ["bench learing -h", "bench"],
    ["models --trust-project ls -h", "models"],
    ["commands --source directory lst --help", "commands"],
    ["memory proposals accepet --help", "memory"],
    ["help memory proposals accepet", "memory"],
    ["help team grnt", "team"],
  ] as const) {
    const result = cli(...path.split(" "));
    expect(result.exit, path).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown");
    expect(result.stderr).toContain(`Run 'mars ${topic} --help' for usage.`);
  }
});

test("usage failures are actionable on stderr only, with no private values", () => {
  const errors = [];
  for (const args of [
    [],
    ["doctro"],
    ["help", "unknown"],
    ["doctor", "--vllm"],
    ["smoke", "--typo"],
    ["models", "providers", "--typo"],
    ["models", "add", "--model", "x"],
    ["models", "list", "extra"],
    ["models", "test", "foo", "extra"],
    ["models", "add-provider", "--id", "test", "--base-url", "PRIVATE"],
    [
      "models",
      "add-provider",
      "--id",
      "test",
      "--base-url",
      "https://example.com",
      "--api-key-env",
      "PRIVATE-value",
    ],
    ["serve", "--prot=PRIVATE"],
    [
      "parallel",
      "--task",
      "PRIVATE",
      "--jobs",
      "6",
      "--approve-read",
      "--model",
      "one",
      "--model",
      "two",
    ],
    ["serve", "--port", "65536", "--source", "PRIVATE"],
    ["session", "--journal", "typo"],
    ["outpost", "--journal", "typo"],
    ["render", "--width", "0", "PRIVATE"],
    ["commands", "list", "extra"],
    ["vault", "status", "--vault"],
    ["mcp", "approve", "foo", "bar"],
    ["memory", "proposals", "list", "--typo"],
    ["skills", "show"],
    ["team", "serve", "--bad=PRIVATE"],
    ["team", "--bad=PRIVATE"],
    ["models", "--token=PRIVATE"],
    ["memory", "proposals", "--token=PRIVATE"],
    ["evolution", "history", "--state", "new"],
    ["datasets", "build", "--id", "x"],
    ["specialists", "evaluate", "--oops=PRIVATE"],
    ["bench", "unknown"],
    ["bench", "edit-formats", "--out", "PRIVATE", "--typo"],
    ["bench", "learning"],
  ]) {
    const result = cli(...args);
    expect(result.exit, args.join(" ")).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("PRIVATE");
    expect(result.stderr).toContain("mars");
    errors.push(result.stderr.trimEnd());
  }
  expect(errors.join("\n\n")).toMatchSnapshot();
}, 30000);

test("invalid team options fail before opening or creating state", () => {
  for (const args of [
    "grant --state new --user ada",
    "revoke --state new --user ada --repo invalid/id",
    "readmit --state new --user ada --team invalid/id",
    "readmit --state new --user ada --repo repo",
    "import --in missing",
  ]) {
    const result = cli("team", ...args.split(" "));
    expect(result.exit, args).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("mars team --help");
  }
}, 30000);

test("invalid MCP review inputs fail before a probe and omit raw values", () => {
  for (const [args, hint] of [
    ["demo --url PRIVATE", "--url"],
    ["demo --url https://user:PRIVATE@host", "--url"],
    ["demo --url https://host --credential key@PRIVATE", "--credential"],
    ["demo --command demo --env-allow PRIVATE-value", "--env-allow"],
    ["PRIVATE --url https://host", "server id"],
  ] as const) {
    const result = cli("mcp", "review", ...args.split(" "));
    expect(result.exit, args).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(hint);
    expect(result.stderr).toContain("mars mcp --help");
    expect(result.stderr).not.toContain("PRIVATE");
  }
}, 30000);

test("invalid remote workspace flags get safe usage errors, not startup failures", () => {
  for (const [options, message] of [
    ["--workspace-provider remote", "requires --agent-server URL"],
    ["--workspace-provider PRIVATE", "must be local or remote"],
    [
      "--workspace-provider local --agent-server PRIVATE",
      "requires --workspace-provider remote",
    ],
    ["--agent-server https://user:PRIVATE@host", "must not carry credentials"],
    ["--agent-server=", "requires a URL"],
  ] as const) {
    const result = cli("serve", ...options.split(" "));
    expect(result.exit, options).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain("mars serve --help");
    expect(result.stderr).not.toContain("PRIVATE");
  }
}, 30000);

test("option terminator protects literal file names and I/O errors exit 1", () => {
  expect(cli("render", "--", "--help")).toEqual({
    exit: 1,
    stdout: "",
    stderr: 'Cannot read "--help".\n',
  });
});

test("runtime failures do not get a usage hint", () => {
  expect(cli("team", "import", "--state", "new", "--in", "missing")).toEqual({
    exit: 1,
    stdout: "",
    stderr: "import: snapshot file not found.\n",
  });
  expect(cli("team", "serve", "--state", "new", "--port=")).toMatchObject({
    exit: 2,
    stdout: "",
  });
});
