import { type ParseArgsConfig, parseArgs as parseNodeArgs } from "node:util";
import { CliUsageError } from "./cli-errors";

// Node's diagnostics can quote positional values. Only carry safe option names
// across the CLI boundary, including for commands with redacted runtime errors.
export function parseArgs<T extends ParseArgsConfig>(config: T) {
  try {
    return parseNodeArgs(config);
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    const option =
      /^(?:Unknown option|Option) '(-{1,2}[\w-]+)(?: <value>)?'/.exec(
        error.message,
      )?.[1];
    switch (error.code) {
      case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
        throw new CliUsageError(
          option ? `Unknown option ${option}.` : "Unknown option.",
        );
      case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
        if (!option) throw new CliUsageError("Invalid option value.");
        if (config.options?.[option.slice(2)]?.type === "boolean")
          throw new CliUsageError(`${option} does not take a value.`);
        throw new CliUsageError(
          `${option} requires a value. Use ${option}=VALUE if it starts with a dash.`,
        );
      case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL":
        throw new CliUsageError("Unexpected positional argument.");
      default:
        throw error;
    }
  }
}
