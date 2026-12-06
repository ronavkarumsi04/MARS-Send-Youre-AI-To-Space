import {
  type GenUIAction,
  type GenUIComponent,
  validateComponent,
  validFieldValue,
} from "./registry";

export type StreamPart =
  | { kind: "markdown"; text: string }
  | { kind: "pending"; name: string }
  | { kind: "error"; name: string; reason: string; raw: string }
  | { kind: "component"; id: string; component: GenUIComponent };

const opener = "<gen-ui";
const closer = "</gen-ui>";
const header =
  /^<gen-ui\s+name="([A-Za-z][\w-]{0,63})"\s+id="([A-Za-z][\w-]{0,63})"\s*>$/;

/** Parse an accumulated stream snapshot; withheld tag prefixes never flash as prose. */
export function parseGenUI(text: string, streaming = false): StreamPart[] {
  const parts: StreamPart[] = [];
  const ids = new Set<string>();
  // Match the shell Markdown subset: fenced and inline code are literal.
  const tokens =
    /^[ \t]{0,3}(`{3,}|~{3,})[^\r\n]*|`[^`\r\n]+`|<(?:gen-ui(?=[\s>]|$)|(?=(?:g|ge|gen|gen-|gen-u)?$))/gm;
  let prose = 0;
  const flush = (end: number) => {
    if (end > prose)
      parts.push({ kind: "markdown", text: text.slice(prose, end) });
  };
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const marker = token[1];
    if (marker) {
      const end = new RegExp(
        `^[ \t]{0,3}${marker[0]}{${marker.length},}[ \t]*\r?$`,
        "gm",
      );
      end.lastIndex = tokens.lastIndex;
      tokens.lastIndex = end.exec(text) ? end.lastIndex : text.length;
      continue;
    }
    if (token[0].startsWith("`")) continue;
    const at = token.index;
    if (!text.startsWith(opener, at)) {
      if (streaming && opener.startsWith(text.slice(at))) {
        flush(at);
        return parts;
      }
      continue;
    }
    const openEnd = text.indexOf(">", at + opener.length);
    if (openEnd === -1) {
      if (streaming) {
        flush(at);
        return parts;
      }
      break;
    }
    flush(at);
    const [, name = "Unknown component", id] =
      header.exec(text.slice(at, openEnd + 1)) ?? [];
    const closeStart = text.indexOf(closer, openEnd + 1);
    const raw = text.slice(
      openEnd + 1,
      closeStart === -1 ? undefined : closeStart,
    );
    if (closeStart === -1) {
      parts.push(
        streaming
          ? { kind: "pending", name }
          : {
              kind: "error",
              name,
              reason: "The component was not closed.",
              raw,
            },
      );
      return parts;
    }
    parts.push(readBlock(name, id, raw, ids));
    prose = closeStart + closer.length;
    tokens.lastIndex = prose;
  }
  flush(text.length);
  return parts;
}

function readBlock(
  name: string,
  id: string | undefined,
  raw: string,
  ids: Set<string>,
): StreamPart {
  const error = (reason: string): StreamPart => ({
    kind: "error",
    name,
    reason,
    raw,
  });
  if (!id) return error("Expected name and id attributes in the opening tag.");
  if (ids.has(id))
    return error("This component ID is already in use in this message.");
  ids.add(id);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return error("The component data is not valid JSON.");
  }
  const component = validateComponent(name, data);
  return component
    ? { kind: "component", id, component }
    : error("The component name or data does not match the registry.");
}

export function validateGenUIAction(
  content: string,
  action: GenUIAction,
): boolean {
  const part = parseGenUI(content).find(
    (part) => part.kind === "component" && part.id === action.componentId,
  );
  if (part?.kind !== "component") return false;
  const { component } = part;
  switch (component.name) {
    case "MetricGrid":
      return false;
    case "ActionGroup":
      return (
        action.event === "choose" &&
        component.props.actions.some((choice) => choice.id === action.payload)
      );
    case "InteractiveTable":
      return (
        action.event === "select" &&
        Number.isInteger(action.payload) &&
        action.payload >= 0 &&
        action.payload < component.props.rows.length
      );
    case "DiffViewer":
      return action.event === "accept" || action.event === "reject";
    case "ParameterForm": {
      if (action.event !== "submit") return false;
      const { payload } = action;
      return (
        Object.keys(payload).length === component.props.fields.length &&
        component.props.fields.every(
          (field) =>
            Object.hasOwn(payload, field.id) &&
            validFieldValue(field, payload[field.id]),
        )
      );
    }
  }
}
