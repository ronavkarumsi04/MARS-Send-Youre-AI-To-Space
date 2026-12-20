import { version } from "../package.json";
import { CliUsageError, unknownCommand } from "./cli-errors";
import * as usage from "./usage";

const commands = {
  doctor: ["Check the runtime and integrations", usage.DOCTOR_USAGE],
  smoke: ["Probe execution without a model request", usage.SMOKE_USAGE],
  models: ["List, configure and test model providers", usage.MODELS_USAGE],
  serve: ["Start a local workbench", usage.SERVE_USAGE],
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
    if (topic === "bench" && options[0] === "learning")
      return usage.LEARNING_BENCH_USAGE;
    return commands[topic][1];
  }
  return undefined;
}
