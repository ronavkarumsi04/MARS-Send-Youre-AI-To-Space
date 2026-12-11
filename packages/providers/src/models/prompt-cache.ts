import type { ChatMessage, ToolDefinition } from "@mars/contracts";
import type { JsonObject } from "./http";

export const EPHEMERAL_CACHE = Object.freeze({ type: "ephemeral" });
const MIN_CACHE_PREFIX_CHARS = 4096;

export function historyCacheIndex(
  messages: ChatMessage[],
  includeTools = false,
): number {
  let latestUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user" && !(includeTools && message?.role === "tool"))
      continue;
    if (latestUser === -1) {
      latestUser = i;
      continue;
    }
    if (
      i === latestUser - 1 &&
      message.role === "tool" &&
      messages[latestUser]?.role === "tool"
    ) {
      latestUser = i;
      continue;
    }
    if (
      message.role === "tool" ||
      (typeof message.content === "string"
        ? message.content.length > 0
        : message.content.some((part) => part.text.length > 0))
    )
      return i;
  }
  return -1;
}

export function addTextCacheMarker(
  content: NonNullable<ChatMessage["content"]>,
) {
  const blocks =
    typeof content === "string" ? [{ type: "text", text: content }] : content;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!block?.text) continue;
    const marked: JsonObject[] = blocks.slice();
    marked[i] = { ...block, cache_control: EPHEMERAL_CACHE };
    return marked;
  }
  return content;
}

export function hasLargeCachePrefix(
  messages: ChatMessage[],
  prefixIndex: number,
): boolean {
  let size = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || (i > prefixIndex && message.role !== "system")) continue;
    if (typeof message.content === "string") size += message.content.length;
    else if (message.content) {
      for (const part of message.content) size += part.text.length;
    }
    if (size >= MIN_CACHE_PREFIX_CHARS) return true;
  }
  return false;
}

export function createToolMapper(
  mapTool: (tool: ToolDefinition, last: boolean) => JsonObject,
) {
  const cache = new WeakMap<
    readonly ToolDefinition[],
    {
      definitions: ToolDefinition[];
      mapped: JsonObject[];
    }
  >();
  return (tools: readonly ToolDefinition[]): JsonObject[] => {
    const previous = cache.get(tools);
    if (
      previous &&
      tools.length === previous.definitions.length &&
      tools.every((tool, i) => {
        const snapshot = previous.definitions[i];
        return (
          snapshot?.name === tool.name &&
          snapshot.description === tool.description &&
          snapshot.parameters === tool.parameters
        );
      })
    )
      return previous.mapped;

    const definitions = tools.map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
    const mapped = definitions.map((tool, i) =>
      mapTool(tool, i === definitions.length - 1),
    );
    cache.set(tools, { definitions, mapped });
    return mapped;
  };
}
