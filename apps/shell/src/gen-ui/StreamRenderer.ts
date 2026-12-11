import { TreeFragment } from "@lezer/common";
import {
  h,
  type ShellDocument,
  type ShellElement,
  type ShellText,
} from "../renderer/dom";
import {
  type CardControls,
  type MountedCard,
  mountComponent,
} from "./components";
import { type ChatNode, chatParser, messageParts, prepareCard } from "./parser";
import type { Component } from "./registry";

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
  if (name === "HorizontalRule") return h(doc, "hr");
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
  if (name === "HardBreak") return h(doc, "br");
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
export class StreamRenderer {
  readonly element: ShellElement;
  private text = "";
  private parsedLength = 0;
  private fragments: readonly TreeFragment[] = [];
  private slots: ShellElement[] = [];
  private parts: {
    from: number;
    to: number;
    name: string;
    el: ShellElement;
    read?: ReturnType<typeof prepareCard>;
    card?: { id: string; component: Component; mounted: MountedCard };
    plain?: ShellText;
  }[] = [];
  constructor(
    private doc: ShellDocument,
    private controls: Controls = previewControls,
  ) {
    this.element = h(doc, "div", { class: "gen-message" });
  }

  get content() {
    return this.text;
  }

  setControls(controls: Controls) {
    this.controls = controls;
    for (const [i, part] of this.parts.entries()) {
      if (!part.card) continue;
      const nextControls = controls(part.card.id);
      if (part.card.mounted.update(nextControls)) continue;
      const mounted = mountComponent(
        this.doc,
        part.card.id,
        part.card.component,
        nextControls,
      );
      part.card.mounted = mounted;
      part.el = mounted.element;
      this.slots[i]?.replaceChildren(mounted.element);
    }
  }

  append(chunk: string, final = false) {
    if (!chunk && !final) return;
    if (
      !chunk &&
      final &&
      this.parsedLength === this.text.length &&
      !this.parts.some((part) => part.name === "loading" || part.plain)
    )
      return;
    this.text += chunk;
    const tail = this.parts.at(-1);
    // Only text that cannot change the existing paragraph's Markdown grammar
    // takes this path. Markup or line breaks go back through Lezer.
    if (!final && tail?.plain?.appendData && /^[A-Za-z0-9 ]+$/.test(chunk)) {
      tail.plain.appendData(chunk);
      tail.to = this.text.length;
      return;
    }
    const tree = chatParser.parse(
      this.text,
      TreeFragment.applyChanges(this.fragments, [
        {
          fromA: this.parsedLength,
          toA: this.parsedLength,
          fromB: this.parsedLength,
          toB: this.text.length,
        },
      ]),
    );
    this.parsedLength = this.text.length;
    this.fragments = TreeFragment.addTree(tree);
    const ids = new Set<string>();
    const contentEnd = this.text.trimEnd().length;
    const next: typeof this.parts = [];
    for (const { node: n, from, to, card: isCard } of messageParts(
      tree.topNode,
    )) {
      const prev = this.parts[next.length];
      const read = isCard
        ? ((prev?.from === from && prev.to === to ? prev.read : undefined) ??
          prepareCard(this.text.slice(from, to), from))
        : undefined;
      const card = read?.(!final && to >= contentEnd, ids);
      const name = card?.kind ?? n.name;
      let el: ShellElement;
      let mountedCard:
        | { id: string; component: Component; mounted: MountedCard }
        | undefined;
      let plain: ShellText | undefined;
      if (
        prev &&
        prev.from === from &&
        prev.name === name &&
        (prev.to === to || name === "loading")
      ) {
        el = prev.el;
        mountedCard = prev.card;
        if (to === this.text.length) plain = prev.plain;
      } else if (card?.kind === "loading")
        el = h(
          this.doc,
          "div",
          { class: "gen-card gen-skeleton", role: "status" },
          "Loading component…",
          h(this.doc, "span", { "aria-hidden": "true" }),
        );
      else if (card?.kind === "invalid")
        el = h(
          this.doc,
          "section",
          { class: "gen-card gen-invalid" },
          h(this.doc, "p", {}, "This component could not be displayed."),
          h(
            this.doc,
            "details",
            {},
            h(this.doc, "summary", {}, "View Raw Data"),
            h(this.doc, "pre", {}, card.raw),
          ),
        );
      else if (card?.kind === "ready") {
        const mounted = mountComponent(
          this.doc,
          card.id,
          card.component,
          this.controls(card.id),
        );
        el = mounted.element;
        mountedCard = { id: card.id, component: card.component, mounted };
      } else if (
        !final &&
        name === "Paragraph" &&
        !n.firstChild &&
        from === n.from &&
        to === this.text.length &&
        (from === 0 || this.text[from - 1] === "\n") &&
        /^[A-Za-z0-9][A-Za-z0-9 ]*$/.test(this.text.slice(from, to))
      ) {
        plain = this.doc.createTextNode(this.text.slice(from, to));
        el = h(this.doc, "p", {}, plain);
      } else el = markdown(this.doc, this.text, n, 0, from, to);
      next.push({
        from,
        to,
        name,
        el,
        ...(read && { read }),
        ...(mountedCard && { card: mountedCard }),
        ...(plain && { plain }),
      });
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
