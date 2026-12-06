import { TreeFragment } from "@lezer/common";
import { h, type ShellDocument, type ShellElement } from "../renderer/dom";
import { MAX_ASSISTANT_REPLY } from "../shared/assistant";
import { type CardControls, renderComponent } from "./components";
import {
  type Card,
  type ChatNode,
  chatParser,
  chatSections,
  messageParts,
  readCard,
} from "./parser";

const blockTags: Record<string, string> = {
  Paragraph: "p",
  Blockquote: "blockquote",
  OrderedList: "ol",
  BulletList: "ul",
  ListItem: "li",
  StrongEmphasis: "strong",
  Emphasis: "em",
  InlineCode: "code",
};
function markdown(
  doc: ShellDocument,
  text: string,
  node: ChatNode,
  depth = 0,
  from = node.from,
  to = node.to,
): ShellElement {
  const { name } = node;
  const source = text.slice(from, to);
  if (depth >= 48) return h(doc, "span", {}, source);
  if (name === "HorizontalRule") return h(doc, "hr", {});
  if (name === "FencedCode" || name === "CodeBlock") {
    return h(
      doc,
      "pre",
      {},
      h(
        doc,
        "code",
        {},
        node
          .getChildren("CodeText")
          .map((n) => text.slice(n.from, n.to))
          .join(""),
      ),
    );
  }
  if (name === "Escape") return h(doc, "span", {}, source.slice(1));
  if (name === "HardBreak") return h(doc, "br", {});
  // Links, images and HTML are deliberately inert, including their destinations.
  const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
  const tag = heading ? "h" + heading[1] : blockTags[name];
  if (!tag) return h(doc, "span", {}, source);
  const el = h(
    doc,
    tag,
    name === "OrderedList" ? { start: /^\d+/.exec(source)?.[0] ?? "1" } : {},
  );
  let cursor = from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.to <= from) continue;
    if (child.from >= to) break;
    if (child.from > cursor)
      el.append(doc.createTextNode(text.slice(cursor, child.from)));
    if (!child.name.endsWith("Mark"))
      el.append(markdown(doc, text, child, depth + 1));
    cursor = child.to;
  }
  if (cursor < to) el.append(doc.createTextNode(text.slice(cursor, to)));
  return el;
}

type Controls = (id: string) => CardControls;
const previewControls: Controls = () => ({
  disabled: true,
  draft: {},
  onDispatchAction: () => {},
});

function renderCard(doc: ShellDocument, card: Card, controls: Controls) {
  if (card.kind === "loading")
    return h(
      doc,
      "div",
      { class: "gen-card gen-skeleton", role: "status" },
      "Loading component…",
      h(
        doc,
        "div",
        { class: "gen-skeleton-lines", "aria-hidden": "true" },
        h(doc, "span", {}),
        h(doc, "span", {}),
        h(doc, "span", {}),
      ),
    );
  if (card.kind === "invalid")
    return h(
      doc,
      "section",
      { class: "gen-card gen-invalid" },
      h(doc, "p", {}, "This component could not be displayed."),
      h(
        doc,
        "details",
        {},
        h(doc, "summary", {}, "View Raw Data"),
        h(doc, "pre", { tabindex: "0" }, card.raw),
      ),
    );
  return renderComponent(doc, card.id, card.component, controls(card.id));
}

export function renderSavedReply(
  doc: ShellDocument,
  text: string,
  controls: Controls,
  renderProse: (text: string) => ShellElement,
) {
  const sections = [...chatSections(text)];
  if (!sections.some((section) => section.card)) return renderProse(text);
  const ids = new Set<string>();
  return h(
    doc,
    "div",
    { class: "gen-message" },
    ...sections.map((section) =>
      section.card
        ? renderCard(
            doc,
            readCard(section.text, section.from, false, ids),
            controls,
          )
        : section.text.trim()
          ? renderProse(section.text)
          : null,
    ),
  );
}

export class StreamRenderer {
  readonly element: ShellElement;
  private text = "";
  private fragments: readonly TreeFragment[] = [];
  private slots: ShellElement[] = [];
  private parts: {
    from: number;
    to: number;
    name: string;
    el: ShellElement;
  }[] = [];
  constructor(
    private doc: ShellDocument,
    private controls: Controls = previewControls,
  ) {
    this.element = h(doc, "div", { class: "gen-message gen-stream" });
  }

  append(chunk: string, final = false) {
    const start = this.text.length;
    this.text += chunk.slice(0, MAX_ASSISTANT_REPLY - start);
    if (this.text.length === start && !final) return;
    const tree = chatParser.parse(
      this.text,
      TreeFragment.applyChanges(this.fragments, [
        { fromA: start, toA: start, fromB: start, toB: this.text.length },
      ]),
    );
    this.fragments = TreeFragment.addTree(tree);
    const ids = new Set<string>();
    const contentEnd = this.text.trimEnd().length;
    const next: typeof this.parts = [];
    for (const { node: n, from, to, card: isCard } of messageParts(
      tree.topNode,
    )) {
      const prev = this.parts[next.length];
      const card = isCard
        ? readCard(
            this.text.slice(from, to),
            from,
            !final && to >= contentEnd,
            ids,
          )
        : undefined;
      const name = card?.kind ?? n.name;
      let el: ShellElement;
      if (
        prev &&
        prev.from === from &&
        prev.name === name &&
        (prev.to === to || name === "loading")
      )
        el = prev.el;
      else if (card) el = renderCard(this.doc, card, this.controls);
      else el = markdown(this.doc, this.text, n, 0, from, to);
      next.push({ from, to, name, el });
    }
    // Updating the tail must not detach a completed card with a focused input.
    for (const [i, part] of next.entries()) {
      if (part.el === this.parts[i]?.el) continue;
      const slot = this.slots[i];
      if (slot) slot.replaceChildren(part.el);
      else {
        const added = h(this.doc, "div", { class: "gen-part" }, part.el);
        this.slots.push(added);
        this.element.append(added);
      }
    }
    if (next.length < this.slots.length) {
      this.slots.length = next.length;
      this.element.replaceChildren(...this.slots);
    }
    this.parts = next;
  }
}
