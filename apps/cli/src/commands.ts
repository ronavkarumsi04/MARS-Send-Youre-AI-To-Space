import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { expandCommand, loadCommands } from "@mars/skills";
import { parseArgs } from "./cli-args";
import { CliUsageError, unknownCommand } from "./cli-errors";

import { COMMANDS_USAGE as USAGE } from "./usage";

export class CommandsUsageError extends CliUsageError {}

/** `mars commands`: list the repository's slash commands or expand one to its prompt. */
export async function runCommands(
  args: string[],
  out: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { source: { type: "string" }, help: { type: "boolean" } },
  });
  const subcommand = positionals[0];
  if (values.help || !subcommand || subcommand === "help") {
    out(USAGE);
    return;
  }
  if (subcommand === "list" && positionals.length !== 1)
    throw new CommandsUsageError("mars commands list takes no arguments.");
  if (subcommand !== "list" && subcommand !== "expand")
    throw new CommandsUsageError(unknownCommand(subcommand, "commands"));
  const input = positionals.slice(1).join(" ").trim();
  if (subcommand === "expand" && !input.startsWith("/"))
    throw new CommandsUsageError(
      'expand needs a request starting with "/", for example: mars commands expand "/review src/app.ts"',
    );
  const root = await realpath(resolve(values.source ?? process.cwd()));
  const registry = await loadCommands(root);
  if (subcommand === "list") {
    const commands = registry.list();
    if (commands.length === 0) {
      out("No slash commands found.");
      return;
    }
    for (const command of commands)
      out(
        `/${command.name}\t${command.source}/${command.path.split("/").slice(-1)[0]}${command.description ? `\t${command.description}` : ""}`,
      );
    for (const shadowed of registry.shadowed)
      out(`# shadowed: ${shadowed.path} (by ${shadowed.shadowed_by})`);
    for (const skipped of registry.skipped)
      out(`# skipped: ${skipped.path} (${skipped.reason})`);
    return;
  }
  const expanded = expandCommand(registry, input);
  if (!expanded)
    throw new CommandsUsageError(
      `Unknown slash command in "${input.split(/\s+/)[0]}"; run mars commands list.`,
    );
  out(expanded.prompt);
}
