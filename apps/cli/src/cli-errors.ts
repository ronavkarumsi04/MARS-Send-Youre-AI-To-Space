/**
 * A command-line mistake whose message is safe to print verbatim. Subclasses must keep it
 * that way: name flags, environment variable names and user-supplied paths only, never a
 * secret value or host-private configuration.
 */
export class CliUsageError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 2,
  ) {
    super(message);
  }
}

/** A `mars serve` configuration mistake; its message names flags and environment variable names only. */
export class ServeUsageError extends CliUsageError {}

// A misspelled subcommand may actually be an option carrying a private value.
export function unknownCommand(name: string, group?: string): string {
  const label = group ? `${group} command` : "command";
  if (/^[a-zA-Z][\w-]{0,48}$/.test(name)) return `Unknown ${label} "${name}".`;
  return `Unknown ${label} or option.`;
}

/**
 * The single rule for what a failed `mars` command prints. Usage errors print verbatim.
 * Commands that pass `redactedFailure` (serve, team) print it in place of any other error,
 * because those may carry paths, tokens or configuration; the rest print `error.message`.
 */
export function cliErrorMessage(
  error: unknown,
  redactedFailure?: string,
): string {
  if (error instanceof CliUsageError) return error.message;
  if (redactedFailure !== undefined) return redactedFailure;
  return error instanceof Error ? error.message : "MARS command failed";
}
