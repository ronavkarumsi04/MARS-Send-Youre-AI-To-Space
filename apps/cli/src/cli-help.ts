import { version } from "../package.json";
import { CliUsageError, unknownCommand } from "./cli-errors";
import * as usage from "./usage";

const commands = {
  doctor: ["Check the runtime and integrations", usage.DOCTOR_USAGE],
  smoke: ["Probe execution without a model request", usage.SMOKE_USAGE],
  models: ["List, configure and test model providers", usage.MODELS_USAGE],
  serve: ["Start a local workbench", usage.SERVE_USAGE],
  base: ["Connect or host remote machine workers", usage.BASE_USAGE],
  parallel: [
    "Compare model answers in isolated worktrees",
    usage.PARALLEL_USAGE,
  ],
  session: ["View a workbench session in the terminal", usage.SESSION_USAGE],
  render: ["Render model output from a file or stdin", usage.RENDER_USAGE],
  commands: ["List or expand repository slash commands", usage.COMMANDS_USAGE],
  vault: ["Export, import or inspect a memory vault", usage.VAULT_USAGE],
  mcp: ["Review and manage MCP server access", usage.MCP_USAGE],
  memory: ["Review memory proposals", usage.MEMORY_USAGE],
  skills: ["Manage skills, proposals and evidence", usage.SKILLS_USAGE],
  team: ["Manage the team service", usage.TEAM_USAGE],
  evolution: ["Run and inspect evolution experiments", usage.EVOLUTION_USAGE],
  datasets: ["Build a training dataset", usage.DATASETS_USAGE],
  specialists: ["Evaluate a specialist adapter", usage.SPECIALISTS_EVAL_USAGE],
  bench: ["Benchmark edit formats or learning", usage.BENCH_USAGE],
} as const;

type Command = keyof typeof commands;
const commandList = `Commands: ${Object.keys(commands).join(", ")}.`;

const subcommands: Partial<Record<Command, string[]>> = {
  base: ["start", "hub"],
  models: ["list", "providers", "add-provider", "add", "discover", "test"],
  commands: ["list", "expand"],
  vault: ["export", "import", "status"],
  mcp: ["list", "review", "reapprove", "approve", "revoke", "test"],
  memory: ["proposals"],
  skills: Object.keys(usage.SKILL_COMMANDS),
  team: [
    "serve",
    "enable",
    "disable",
    "stats",
    "export",
    "import",
    "revoke",
    "readmit",
    "grant",
    "rotate-tokens",
  ],
  evolution: [
    "demo",
    "live-smoke",
    "status",
    "lineage",
    "metrics",
    "verify",
    "champion",
    "history",
    "rollback",
  ],
  datasets: ["build"],
  specialists: ["evaluate"],
  bench: ["edit-formats", "learning"],
};

const rootHelp = [
  "Usage: mars <command> [options]",
  "       bun apps/cli/src/main.ts <command> [options]",
  "",
  ...Object.entries(commands).map(
    ([name, [summary]]) => `  ${name.padEnd(13)}${summary}`,
  ),
  "",
  "Run 'mars help <command>' or 'mars <command> --help' for details.",
  "  -h, --help     Show help",
  "  -V, --version  Print the CLI version",
  "",
  "Exit codes: 0 success, 1 command failed, 2 invalid usage, 130 interrupted batch.",
].join("\n");

export function isCommand(name: string | undefined): name is Command {
  return name !== undefined && Object.hasOwn(commands, name);
}

function helpFlag(arg: string | undefined) {
  return arg === "--help" || arg === "-h";
}

function helpSubcommand(topic: Command, args: string[]) {
  const names = subcommands[topic];
  if (!names) return;
  let index = 0;
  // Skip group-level options, not arguments belonging to the subcommand.
  while (index < args.length) {
    const arg = args[index];
    if (topic === "commands" && arg === "--source") index += 2;
    else if (
      (topic === "commands" && arg?.startsWith("--source=")) ||
      (topic === "models" && arg === "--trust-project")
    )
      index++;
    else break;
  }
  const name = args[index];
  if (!name || name.startsWith("-") || name === "help") return;
  if (!names.includes(name))
    throw new CliUsageError(unknownCommand(name, topic));
  if (topic === "memory") {
    const action = args[index + 1];
    if (
      action &&
      !action.startsWith("-") &&
      !["list", "accept", "reject", "revert", "help"].includes(action)
    )
      throw new CliUsageError(unknownCommand(action, "memory proposals"));
  }
  return name;
}

/** Resolve informational requests before importing any runtime or opening project state. */
export function helpOutput(
  command: string | undefined,
  args: string[],
): string | undefined {
  if (command === undefined)
    throw new CliUsageError(`Missing command.\n${commandList}`);
  if (command === "--version" || command === "-V") {
    if (args.length) throw new CliUsageError("--version takes no arguments.");
    return `mars ${version}`;
  }
  if (helpFlag(command)) return rootHelp;
  const topic = command === "help" ? args[0] : command;
  if (topic === undefined || helpFlag(topic)) return rootHelp;
  if (!isCommand(topic))
    throw new CliUsageError(`${unknownCommand(topic)}\n${commandList}`);
  const rest = command === "help" ? args.slice(1) : args;
  const end = rest.indexOf("--");
  const options = end === -1 ? rest : rest.slice(0, end);
  if (
    command === "help" ||
    options.some(helpFlag) ||
    (options[0] === "help" && topic !== "render" && topic !== "session")
  ) {
    const name = helpSubcommand(topic, options);
    if (topic === "bench" && name === "learning")
      return usage.LEARNING_BENCH_USAGE;
    return commands[topic][1];
  }
  return undefined;
}
