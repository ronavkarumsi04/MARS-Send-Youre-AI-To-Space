import { followUps, processOutput, renderTerminal } from "@mars/output-format";
import { parseArgs } from "./cli-args";
import { CliUsageError } from "./cli-errors";

import { RENDER_USAGE as USAGE } from "./usage";

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1)
    throw new CliUsageError(`--${name} must be a positive integer.`);
  return parsed;
}

async function readInput(file: string | undefined): Promise<string> {
  if (file !== undefined) {
    const source = Bun.file(file);
    if (!(await source.exists())) throw new Error(`Cannot read "${file}".`);
    return source.text();
  }
  if (process.stdin.isTTY)
    throw new CliUsageError(
      "No input: pass a file or pipe model output on stdin.",
    );
  return Bun.stdin.text();
}

export async function runRender(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      connectors: { type: "string" },
      address: { type: "string", multiple: true },
      "follow-up": { type: "string" },
      json: { type: "boolean" },
      width: { type: "string" },
      color: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length > 1)
    throw new CliUsageError("Pass at most one input file.");
  const width =
    values.width === undefined
      ? undefined
      : positiveInteger(values.width, "width");
  const index =
    values["follow-up"] === undefined
      ? undefined
      : positiveInteger(values["follow-up"], "follow-up");
  const text = await readInput(positionals[0]);
  const processed = processOutput(text, {
    connector_ids: (values.connectors ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
    allowed_addresses: values.address ?? [],
  });
  if (index !== undefined) {
    const choices = followUps(processed.document);
    const chosen = choices[index - 1];
    if (!chosen)
      throw new Error(
        `Follow-up ${index} does not exist; the output has ${choices.length} follow-up(s).`,
      );
    console.log(chosen.prompt);
    return;
  }
  if (values.json) {
    console.log(JSON.stringify(processed, null, 2));
    return;
  }
  process.stdout.write(
    renderTerminal(processed.document, {
      errors: processed.errors,
      ...(width !== undefined ? { width } : {}),
      ...(values.color ? { color: true } : {}),
    }),
  );
}
