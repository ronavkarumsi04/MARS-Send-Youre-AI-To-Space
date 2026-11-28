import { parser } from "@lezer/markdown";
import { type Component, Id, validateComponent } from "./registry";

const startsCard = /^ {0,3}<gen-ui(?=[\s>])/;
const closesCard = /<\/gen-ui>[ \t\r]*$/;
const opening = /^<gen-ui\s+name="([A-Za-z][\w]*)"(?:\s+id="([^"]+)")?\s*>/;
const closeTag = "</gen-ui>";
// A diff or table cell may itself contain a closing tag as JSON string data.
function closingOffset(text: string, start = 0) {
  if (text.indexOf(closeTag, start) < 0) return -1;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '"') quoted = !quoted;
    else if (quoted && text[i] === "\\") i++;
    else if (text[i] === "\n") quoted = false;
    else if (!quoted && text.startsWith(closeTag, i))
      return i + closeTag.length;
  }
  const fallback = closesCard.exec(text);
  return fallback && fallback.index >= start
    ? fallback.index + closeTag.length
    : -1;
}
export const chatParser = parser.configure({
  defineNodes: [{ name: "GenUI", block: true }, "InlineGenUI"],
  parseInline: [
    {
      name: "InlineGenUI",
      before: "HTMLTag",
      parse(cx, char, pos) {
        if (
          char !== 60 ||
          !/^<gen-ui[\s>]/.test(cx.slice(pos, Math.min(cx.end, pos + 8)))
        )
          return -1;
        const end = closingOffset(cx.text, pos - cx.offset);
        return cx.addElement(
          cx.elt("InlineGenUI", pos, end < 0 ? cx.end : cx.offset + end),
        );
      },
    },
  ],
  parseBlock: [
    {
      name: "GenUI",
      before: "HTMLBlock",
      endLeaf: (_cx, line) => line.basePos === 0 && startsCard.test(line.text),
      parse(cx, line) {
        if (cx.depth !== 1 || !startsCard.test(line.text)) return false;
        const from = cx.lineStart + line.pos;
        for (;;) {
          const end = closingOffset(line.text);
          const to = cx.lineStart + (end < 0 ? line.text.length : end);
          const tail = end < 0 ? "" : line.text.slice(end);
          if (!cx.nextLine() || end >= 0) {
            cx.addElement(cx.elt("GenUI", from, to));
            if (tail.trim())
              cx.addElement(
                cx.elt(
                  "Paragraph",
                  to,
                  to + tail.length,
                  cx.parser.parseInline(tail, to),
                ),
              );
            break;
          }
        }
        return true;
      },
    },
  ],
});

export type ChatNode = ReturnType<typeof chatParser.parse>["topNode"];
export function* messageParts(root: ChatNode) {
  for (let node = root.firstChild; node; node = node.nextSibling) {
    let from = node.from;
    if (node.name === "Paragraph") {
      for (const card of node.getChildren("InlineGenUI")) {
        if (from < card.from) yield { node, from, to: card.from, card: false };
        yield { node: card, from: card.from, to: card.to, card: true };
        from = card.to;
      }
    }
    if (from < node.to)
      yield { node, from, to: node.to, card: node.name === "GenUI" };
  }
}
export type Card =
  | { kind: "loading" }
  | { kind: "invalid"; raw: string }
  | { kind: "ready"; id: string; component: Component };
export function readCard(
  raw: string,
  offset: number,
  streaming: boolean,
  ids: Set<string>,
): Card {
  const head = opening.exec(raw);
  const end = closesCard.exec(raw);
  if (!end && streaming) return { kind: "loading" };
  const invalid = { kind: "invalid" as const, raw };
  if (!head || !end || !head[1]) return invalid;
  const id = head[2] ?? `card-${offset}`;
  if (!Id.safeParse(id).success || ids.has(id)) return invalid;
  ids.add(id);
  try {
    const component = validateComponent(
      head[1],
      JSON.parse(raw.slice(head[0].length, end.index)),
    );
    return component ? { kind: "ready", component, id } : invalid;
  } catch {
    return invalid;
  }
}

// Main-process action validation uses the identical grammar (including Markdown code fences).
export function findComponent(text: string, id: string) {
  const ids = new Set<string>();
  for (const part of messageParts(chatParser.parse(text).topNode)) {
    if (!part.card) continue;
    const card = readCard(
      text.slice(part.from, part.to),
      part.from,
      false,
      ids,
    );
    if (card.kind === "ready" && card.id === id) return card.component;
  }
}
