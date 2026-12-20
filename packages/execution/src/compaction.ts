import type { ChatMessage, ChatRequest } from "@mars/contracts";

type Assistant = Extract<ChatMessage, { role: "assistant" }>;
type Tool = Extract<ChatMessage, { role: "tool" }>;

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function text(message: ChatMessage) {
  const content = message.content;
  return typeof content === "string"
    ? content
    : (content?.map((part) => part.text).join("") ?? "");
}

function excerpt(value: string, limit: number) {
  if (value.length <= limit) return value;
  const half = Math.floor(limit / 2);
  return `${value.slice(0, half)} … ${value.slice(-half)}`.replace(
    /\p{Surrogate}/gu,
    "",
  );
}

const diagnostic =
  /\b(?:fail(?:ed|ure|ures)?|error|assertionerror|not ok)\b|[✗✕×]/i;

function commandOutput(content: string) {
  try {
    const { exit_code, stdout, stderr } = JSON.parse(content);
    if (
      typeof exit_code === "number" &&
      typeof stdout === "string" &&
      typeof stderr === "string"
    )
      return { exit_code, stdout, stderr };
  } catch {
    // Tool refusals and interrupted calls can be plain text.
  }
}

function toolPreview(
  result: Tool,
  output: ReturnType<typeof commandOutput>,
  detail: "normal" | "brief" | "status" = "normal",
): Tool {
  const content = text(result);
  if (detail === "normal" && content.length <= 640) return result;
  if (output) {
    const { exit_code, stdout, stderr } = output;
    if (detail !== "normal") {
      const line =
        detail === "brief"
          ? [...stderr.split("\n"), ...stdout.split("\n")].find((line) =>
              diagnostic.test(line),
            ) ||
            stderr ||
            stdout
          : "";
      return {
        ...result,
        content: JSON.stringify({
          exit_code,
          compacted: true,
          diagnostic: line ? excerpt(line, 100) : undefined,
        }),
      };
    }
    const diagnostics = [...stderr.split("\n"), ...stdout.split("\n")]
      .filter((line) => diagnostic.test(line))
      .slice(0, 6)
      .map((line) => excerpt(line, 180));
    return {
      ...result,
      content: JSON.stringify({
        exit_code,
        compacted: true,
        diagnostics,
        stderr: excerpt(stderr, 180),
        stdout: excerpt(stdout, 180),
      }),
    };
  }
  if (content.length <= 640) return result;
  return {
    ...result,
    content: `[compacted tool output; re-read before editing]\n${excerpt(content, 400)}`,
  };
}

function shorterPreview(group: Exchange, detail: "brief" | "status") {
  const [first, ...results] = group.original;
  if (first?.role !== "assistant") return group.original;
  const commands = new Set(
    first.tool_calls?.filter((c) => c.name === "mars_execute").map((c) => c.id),
  );
  return [
    first,
    ...results.map((result) => {
      if (result.role !== "tool") return result;
      const output = commands.has(result.tool_call_id)
        ? commandOutput(text(result))
        : undefined;
      const shortened = toolPreview(result, output, detail);
      return jsonBytes(shortened) < jsonBytes(result) ? shortened : result;
    }),
  ];
}

const decision =
  /\b(?:decisions?|decided|chose|chosen|agreed|settled on|instead of|rather than|(?:we|I)(?:'ll| will) (?:use|keep)|must|do not)\b/i;

function assistantNote(message: Assistant) {
  const lines = text(message)
    .split("\n")
    .filter((line) => decision.test(line))
    .slice(-3);
  const paths: string[] = [];
  let edited = false;
  for (const { name, arguments: args } of message.tool_calls ?? []) {
    if (name === "mars_apply_patch" && typeof args.patch === "string") {
      for (const match of args.patch.matchAll(
        /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm,
      )) {
        paths.push(match[1] ?? "");
      }
      edited = true;
    } else if (
      typeof args.path === "string" &&
      /^mars_(?:read|edit|write|replace|delete|grep)$/.test(name)
    ) {
      paths.push(args.path);
      if (name !== "mars_read" && name !== "mars_grep") edited = true;
    }
  }
  const content = lines.map((line) => excerpt(line.trim(), 320));
  if (paths.length)
    content.push(
      `Tool targets (not proof of success): ${JSON.stringify(paths.slice(0, 8))}`,
    );
  if (!content.length) return;
  return {
    kind: lines.length ? "decision" : edited ? "edit" : "read",
    message: {
      role: "assistant",
      content: `[Compacted assistant history]\n${content.join("\n")}`,
    } satisfies Assistant,
  };
}

interface Exchange {
  original: ChatMessage[];
  selected?: ChatMessage[];
  preview?: ChatMessage[];
  note?: ReturnType<typeof assistantNote>;
  evidence?: "failure" | "recovery";
}

// Keep a parallel call and all its results together, even if results arrive
// out of order. Never move a tool response into a higher-authority message.
function exchanges(messages: ChatMessage[]): Exchange[] {
  const groups: Exchange[] = [];
  for (const message of messages) {
    const last = groups.at(-1);
    if (message.role === "tool" && last?.original[0]?.role === "assistant")
      last.original.push(message);
    else groups.push({ original: [message] });
  }
  return groups;
}

function prepareHistory(newestFirst: Exchange[]) {
  const seenNotes = new Set<string>();
  const seenCommands = new Map<string, Exchange>();
  for (const group of newestFirst) {
    const [first, ...results] = group.original;
    if (first?.role !== "assistant") continue;
    const note = assistantNote(first);
    if (note && !seenNotes.has(note.message.content)) {
      seenNotes.add(note.message.content);
      group.note = note;
    }
    const commands = new Map<string, string>();
    for (const call of first.tool_calls ?? []) {
      if (call.name === "mars_execute")
        commands.set(call.id, JSON.stringify(call.arguments.argv));
    }
    if (!commands.size && group !== newestFirst[0]) continue;
    // A rerun supersedes a call/result pair, not its parallel siblings.
    const stale = new Set(
      [...commands]
        .filter(([, key]) => seenCommands.has(key))
        .map(([id]) => id),
    );
    const calls = first.tool_calls?.filter((call) => !stale.has(call.id)) ?? [];
    const assistant = stale.size ? { ...first, tool_calls: calls } : first;
    if (stale.size) {
      group.original =
        calls.length || text(first)
          ? [
              assistant,
              ...results.filter(
                (result) =>
                  result.role === "tool" && !stale.has(result.tool_call_id),
              ),
            ]
          : [];
    }
    group.preview = [assistant];
    for (const result of results) {
      if (result.role !== "tool") continue;
      const key = commands.get(result.tool_call_id);
      const output = key ? commandOutput(text(result)) : undefined;
      if (stale.has(result.tool_call_id)) {
        const rerun = key && seenCommands.get(key);
        if (rerun && output && output.exit_code !== 0)
          rerun.evidence ??= "recovery";
        continue;
      }
      if (key && output) {
        seenCommands.set(key, group);
        if (output.exit_code !== 0) group.evidence = "failure";
      }
      group.preview.push(toolPreview(result, output));
    }
  }
}

function cost(messages: ChatMessage[]) {
  // In a non-empty messages array each entry adds its JSON and one comma,
  // except the first (accounted for once in the empty envelope).
  return jsonBytes(messages) - 1;
}

/** A request-only projection. The journal remains the source on every turn. */
export function compactRequest(
  request: ChatRequest,
  maxBytes: number,
  fullBytes = jsonBytes(request),
  preferredBytes = maxBytes,
): ChatRequest | undefined {
  if (fullBytes <= Math.min(preferredBytes, maxBytes)) return request;
  const groups = exchanges(request.messages);
  let remaining = maxBytes - jsonBytes({ ...request, messages: [] }) + 1;
  function select(group: Exchange, messages: ChatMessage[]) {
    if (group.selected === messages) return true;
    const delta = cost(messages) - (group.selected ? cost(group.selected) : 0);
    if (delta > remaining) return false;
    group.selected = messages;
    remaining -= delta;
    return true;
  }
  // Never summarize away instructions, including steering and approvals.
  for (const group of groups) {
    const first = group.original[0];
    if (first?.role !== "assistant" && !select(group, group.original)) return;
  }

  const newestFirst = groups.toReversed();
  prepareHistory(newestFirst);
  // When instructions eat into the preferred reply allowance, split the
  // remaining space between history and the answer. Only the latest tool
  // result can borrow from the answer, and only at minimum detail.
  const headroom = Math.min(
    Math.max(0, maxBytes - preferredBytes),
    Math.floor(remaining / 2),
  );
  remaining -= headroom;
  const latest = newestFirst[0];
  if (
    latest?.preview &&
    !select(latest, latest.preview) &&
    !select(latest, shorterPreview(latest, "brief"))
  ) {
    remaining += headroom;
    if (!select(latest, shorterPreview(latest, "status"))) return;
    remaining = Math.max(0, remaining - headroom);
  }

  // Keep the latest verified outcome for commands that have failed.
  for (const kind of ["failure", "recovery"]) {
    for (const group of newestFirst) {
      if (group.evidence !== kind || group.selected || !group.preview) continue;
      if (
        !select(group, group.preview) &&
        !select(group, shorterPreview(group, "brief"))
      )
        select(group, shorterPreview(group, "status"));
    }
  }
  for (const kind of ["decision", "edit"]) {
    for (const group of newestFirst) {
      if (group.note?.kind === kind && !group.selected)
        select(group, [group.note.message]);
    }
  }
  for (const group of newestFirst) {
    if (!group.original.length) continue;
    if (!select(group, group.original)) {
      if (group.preview) select(group, group.preview);
      break;
    }
  }
  let reads = 0;
  for (const group of newestFirst) {
    if (group.note?.kind !== "read" || group.selected) continue;
    if (select(group, [group.note.message])) reads++;
    if (reads >= 8) break;
  }
  const messages = groups.flatMap((group) => group.selected ?? []);
  return messages.length ? { ...request, messages } : undefined;
}
