import { isAbsolute } from "node:path";
import type { RuntimeTools } from "@mars/execution";
import { MAX_EDIT_TASK_FILE_BYTES } from "./tasks";

const opening = /^\s*<{4,}\s*SEARCH\s*$/i;
const separator = /^\s*={4,}\s*$/;
const closing = /^\s*>{4,}\s*REPLACE\s*$/i;
const escaped = /^`(.+)`$/;
const patchTag = /^(?:diff|patch|udiff)(?:\s|$)/i;
const patchMarkers =
  /^(?:diff --(?:git|cc|combined)\s|@@(?:@?\s|$)|\*\*\* Begin Patch\s*$|---[ \t][^\r\n]+\r?\n\+\+\+[ \t])/m;

function replaceBlocks(current: string, body: string): string {
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  let index = 0;
  let count = 0;
  while (index < lines.length) {
    if (!lines[index]?.trim()) {
      index++;
      continue;
    }
    if (!opening.test(lines[index++] ?? ""))
      throw new Error("Expected a <<<<<<< SEARCH marker.");
    const start = index;
    while (index < lines.length && !separator.test(lines[index] ?? "")) index++;
    if (index === lines.length) throw new Error("Missing ======= separator.");
    const search = lines.slice(start, index++).join(eol);
    const replacement = index;
    while (index < lines.length && !closing.test(lines[index] ?? "")) index++;
    if (index === lines.length)
      throw new Error("Missing >>>>>>> REPLACE marker.");
    const at = search ? current.indexOf(search) : -1;
    if (at < 0)
      throw new Error(
        "SEARCH did not match exactly. Read the source and copy its spelling and indentation.",
      );
    if (current.indexOf(search, at + 1) >= 0)
      throw new Error(
        "SEARCH matched more than once. Include surrounding source to select one occurrence.",
      );
    current =
      current.slice(0, at) +
      lines.slice(replacement, index++).join(eol) +
      current.slice(at + search.length);
    if (Buffer.byteLength(current) > MAX_EDIT_TASK_FILE_BYTES)
      throw new Error("Edited file exceeds the workspace file limit.");
    count++;
  }
  if (!count) throw new Error("No SEARCH/REPLACE block found.");
  return current;
}

export async function applySimpleEdit(
  reply: string,
  readPaths: ReadonlySet<string>,
  tools: Pick<RuntimeTools, "read" | "write">,
): Promise<boolean> {
  const fences = [];
  for (const match of reply.matchAll(
    /^[ \t]*(`{3,}|~{3,})([^`~\r\n]*)\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gm,
  )) {
    const info = match[2]?.trim() ?? "";
    const body = match[3] ?? "";
    const labeled =
      /(?:^|\s)(?:path|file)\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))$/i.exec(
        info,
      );
    const bare = /^\S+\s+((?:\.?\.?\/|[\w.-]+\/)[^\s]+|[\w.-]+\.[\w.-]+)$/.exec(
      info,
    );
    const path = labeled?.[1] ?? labeled?.[2] ?? labeled?.[3] ?? bare?.[1];
    const isReplace = body.split(/\r?\n/).some((line) => opening.test(line));
    fences.push({
      path: path?.replace(escaped, "$1"),
      body,
      isReplace,
      isPatch: patchTag.test(info) || (!isReplace && patchMarkers.test(body)),
      explicit: Boolean(path || /^whole-file$/i.test(info) || isReplace),
    });
  }
  const explicit = fences.filter((fence) => fence.explicit);
  const edits = explicit.length
    ? explicit
    : fences.filter((fence) => fence.body.trim());
  if (!edits.length) return false;
  if (edits.length !== 1) throw new Error("Provide one edit fence per reply.");
  const edit = edits[0];
  if (!edit) return false;
  if (!edit.path && edit.isPatch)
    throw new Error(
      "Diff and patch fences cannot be used as whole-file edits. Send a fenced SEARCH/REPLACE block with path= or the complete file contents without diff markers.",
    );
  const path =
    edit.path ?? (readPaths.size === 1 ? [...readPaths][0] : undefined);
  if (!path)
    throw new Error(
      `No path was given and ${readPaths.size} distinct files were read. Name a workspace-relative file in the fence header, e.g. \`\`\`text path=src/example.ts.`,
    );
  if (isAbsolute(path) || path.split(/[\\/]/).includes(".."))
    throw new Error("Use a relative file path inside the workspace.");
  if (Buffer.byteLength(edit.body) > MAX_EDIT_TASK_FILE_BYTES)
    throw new Error("Edit block exceeds the workspace file limit.");
  let original = "";
  try {
    original = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(await tools.read(path));
  } catch (error) {
    if (edit.isReplace || (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error(
        "Could not read that workspace file. Check the relative path with mars_read.",
      );
  }
  const crlf = original.includes("\r\n") && !/(?<!\r)\n/.test(original);
  const whole = original.endsWith("\n")
    ? edit.body
    : edit.body.replace(/\r?\n$/, "");
  const result = edit.isReplace
    ? replaceBlocks(original, edit.body)
    : crlf
      ? whole.replace(/\r?\n/g, "\r\n")
      : whole;
  if (edit.isReplace && result === original)
    throw new Error("The replacement did not change the file.");
  if (Buffer.byteLength(result) > MAX_EDIT_TASK_FILE_BYTES)
    throw new Error("Edited file exceeds the workspace file limit.");
  try {
    await tools.write(path, new TextEncoder().encode(result));
  } catch {
    throw new Error(
      "Could not write that workspace file. Check the relative path.",
    );
  }
  return true;
}
