import type { ChatMessage, ChatRequest } from "@mars/contracts";

const REQUEST_SLACK = 512;
export const COMPACTED_OUTPUT_RESERVE = 1024;

export function requestInputAllowance(request: ChatRequest): number {
  return jsonBytes(request) + REQUEST_SLACK;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

type ToolResult = Extract<ChatMessage, { role: "tool" }>;
type Turn = { messages: ChatMessage[]; priority: number };

const DEFINITION =
  /\b(?:function|class|interface|def|type|enum|struct|trait|fn)\s+[\w$]+/;
const FAILURE =
  /assert(?:ion)?(?:error| failed)|\b(?:FAIL|FAILED)\b|\b(?:error|expected|received|panic|exception|traceback)\b[:! ]|^\s*at\s+\S+/i;

export function compactRequest(
  request: ChatRequest,
  maxInput: number,
): ChatRequest {
  if (
    requestInputAllowance(request) <= maxInput ||
    !request.messages.some(({ role }) => role === "tool")
  )
    return request;

  const turns = compactTurns(request.messages);
  const shortened = {
    ...request,
    messages: turns.flatMap(({ messages }) => messages),
  };
  if (requestInputAllowance(shortened) <= maxInput) return shortened;

  // Fit whole assistant/tool exchanges, never individual call/result messages.
  const firstUser = turns.findIndex(
    ({ messages }) => messages[0]?.role === "user",
  );
  const lastUser = turns.findLastIndex(
    ({ messages }) => messages[0]?.role === "user",
  );
  const keep = new Set([firstUser, lastUser, turns.length - 1]);
  let used = requestInputAllowance({ ...request, messages: [] });
  const costs = turns.map(({ messages }, index) => {
    const bytes = messages.reduce(
      (sum, message) => sum + jsonBytes(message) + 1,
      0,
    );
    if (messages[0]?.role === "system") keep.add(index);
    if (keep.has(index)) used += bytes;
    return bytes;
  });
  const candidates = turns
    .map(({ priority }, index) => ({ priority, index }))
    .sort((a, b) => b.priority - a.priority || b.index - a.index);
  for (const { index } of candidates) {
    const bytes = costs[index] ?? 0;
    if (keep.has(index) || used + bytes > maxInput) continue;
    keep.add(index);
    used += bytes;
  }
  return {
    ...request,
    messages: turns.flatMap(({ messages }, index) =>
      keep.has(index) ? messages : [],
    ),
  };
}

function compactTurns(messages: readonly ChatMessage[]): Turn[] {
  const turns: Turn[] = [];
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      names.clear();
      for (const call of message.tool_calls ?? [])
        names.set(call.id, call.name);
      turns.push({
        messages: [
          {
            ...message,
            ...(message.tool_calls
              ? { tool_calls: message.tool_calls.map(compactCall) }
              : {}),
          },
        ],
        priority: 0,
      });
      continue;
    }
    if (message.role !== "tool") {
      turns.push({ messages: [message], priority: 0 });
      continue;
    }
    const turn = turns.at(-1);
    if (
      !turn ||
      !names.has(message.tool_call_id) ||
      turn.messages[0]?.role !== "assistant"
    )
      continue;
    const { content, priority } = compactTool(
      message,
      names.get(message.tool_call_id),
    );
    turn.messages.push({ ...message, content });
    turn.priority = Math.max(turn.priority, priority);
  }
  return turns;
}

function compactCall(
  call: NonNullable<
    Extract<ChatMessage, { role: "assistant" }>["tool_calls"]
  >[number],
) {
  if (jsonBytes(call.arguments) <= 640) return call;
  const kept = Object.entries(call.arguments).filter(
    ([key, value]) =>
      ["path", "offset", "limit", "argv", "query", "glob"].includes(key) &&
      jsonBytes(value) <= 180,
  );
  return {
    ...call,
    arguments: { ...Object.fromEntries(kept), "[context trimmed]": true },
  };
}

function commandResult(
  content: string,
): { exit_code: number; stdout: string; stderr: string } | undefined {
  try {
    const result = JSON.parse(content);
    if (
      typeof result?.exit_code === "number" &&
      typeof result.stdout === "string" &&
      typeof result.stderr === "string"
    )
      return result;
  } catch {
    return undefined;
  }
}

function compactTool(message: ToolResult, name: string | undefined) {
  const content =
    typeof message.content === "string"
      ? message.content
      : message.content.map(({ text }) => text).join("");
  if (name === "mars_execute") {
    const result = commandResult(content);
    if (result && result.exit_code !== 0) {
      return {
        priority: 3,
        content:
          jsonBytes(content) <= 1700
            ? content
            : JSON.stringify({
                exit_code: result.exit_code,
                stdout: excerpt(result.stdout, 700, FAILURE),
                stderr: excerpt(result.stderr, 850, FAILURE),
              }),
      };
    }
  }
  if (name === "mars_read" || name === "mars_grep")
    return { priority: 2, content: excerpt(content, 900, DEFINITION) };
  if (
    name === "mars_edit" ||
    name === "mars_replace" ||
    name === "mars_apply_patch"
  )
    return {
      priority: /reject|fail|conflict/i.test(content) ? 3 : 1,
      content: excerpt(content, 850, FAILURE),
    };
  return { priority: 1, content: excerpt(content, 340) };
}

function excerpt(text: string, limit: number, important?: RegExp): string {
  if (jsonBytes(text) <= limit) return text;
  const lines = text.split("\n");
  const selected = new Map<number, string>();
  const omission = "[context trimmed]";
  let remaining = limit - 2 - jsonBytes(omission) - 2;
  const add = (index: number) => {
    if (remaining <= 0 || selected.has(index)) return;
    let line = lines[index] ?? "";
    if (jsonBytes(line) > remaining)
      line = `${Array.from(line.slice(0, 200))
        .slice(0, Math.max(0, Math.floor((remaining - 8) / 6)))
        .join("")}…`;
    const cost = jsonBytes(line);
    if (cost > remaining || !line) return;
    selected.set(index, line);
    remaining -= cost;
  };
  if (important) {
    for (let index = 0; index < lines.length; index++) {
      if (remaining < limit / 3) break;
      if (important.test(lines[index] ?? "")) add(index);
    }
  }
  for (
    let left = 0, right = lines.length - 1;
    left <= right && remaining > 8;
    left++, right--
  ) {
    add(left);
    add(right);
  }
  return [
    omission,
    ...[...selected].sort(([a], [b]) => a - b).map(([, line]) => line),
  ].join("\n");
}
