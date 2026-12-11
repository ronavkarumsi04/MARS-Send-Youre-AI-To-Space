import { h, type ShellDocument, type ShellElement } from "../renderer/dom";
import type { Component, GenUIAction, Props } from "./registry";

type FormValues = Record<string, string | number | boolean>;
export type CardDraft = {
  values?: FormValues;
  filter?: string;
  sort?: { column: number; direction: 1 | -1 };
};
export type CardControls = {
  disabled: boolean;
  disabledReason?: string | undefined;
  saved?: GenUIAction | undefined;
  draft: CardDraft;
  onDispatchAction: (action: GenUIAction) => void;
};
export type MountedCard = {
  element: ShellElement;
  update(controls: CardControls): boolean;
};

export function sameAction(a?: GenUIAction, b?: GenUIAction): boolean {
  if (a === b) return true;
  if (!a || !b || a.componentId !== b.componentId || a.event !== b.event)
    return false;
  if (a.event === "accept" || a.event === "reject") return true;
  if (a.event === "choose" && b.event === "choose")
    return a.payload.id === b.payload.id;
  if (a.event === "selectRow" && b.event === "selectRow")
    return a.payload.rowIndex === b.payload.rowIndex;
  if (a.event === "submit" && b.event === "submit") {
    const aKeys = Object.keys(a.payload.values);
    const bKeys = Object.keys(b.payload.values);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every((key) => a.payload.values[key] === b.payload.values[key])
    );
  }
  return false;
}

function setDisabled(el: ShellElement, flag: boolean) {
  el.disabled = flag;
  if (flag) el.setAttribute("disabled", "");
  else el.removeAttribute("disabled");
}
const titles = {
  MetricGrid: "Metrics",
  InteractiveTable: "Data table",
  ActionGroup: "Quick reply",
  ParameterForm: "Parameters",
  DiffViewer: "Diff preview",
};

function button(
  doc: ShellDocument,
  label: string,
  click: () => void,
  disabled = false,
) {
  const el = h(doc, "button", { type: "button", disabled }, label);
  el.addEventListener("click", click);
  return el;
}

type Cell = Props<"InteractiveTable">["rows"][number][number];
function numericCell(value: Cell | undefined) {
  if (typeof value !== "number" && typeof value !== "string") return;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(
    String(value).trim(),
  );
  if (!match || (!match[2] && !match[3])) return;
  const fraction = match[3] ?? "";
  const digits = ((match[2] ?? "") + fraction).replace(/^0+/, "");
  // Compare the written decimal, without rounding long IDs or expanding exponents.
  return {
    sign: !digits ? 0 : match[1] === "-" ? -1 : 1,
    order: BigInt(digits.length - fraction.length) + BigInt(match[4] ?? 0),
    digits: digits.replace(/0+$/, ""),
  };
}

function compareCells(left: Cell | undefined, right: Cell | undefined) {
  const a = numericCell(left),
    b = numericCell(right);
  if (a && b) {
    if (a.sign !== b.sign) return a.sign - b.sign;
    const order =
      a.order < b.order
        ? -1
        : a.order > b.order
          ? 1
          : a.digits < b.digits
            ? -1
            : a.digits > b.digits
              ? 1
              : 0;
    return a.sign * order;
  }
  if (a !== undefined) return -1;
  if (b !== undefined) return 1;
  return String(left ?? "").localeCompare(String(right ?? ""), undefined, {
    numeric: true,
  });
}

function table(
  doc: ShellDocument,
  props: Props<"InteractiveTable">,
  id: string,
  state: { current: CardControls },
) {
  const { draft } = state.current;
  const search = h(doc, "input", {
    type: "search",
    placeholder: "Search rows…",
    "aria-label": "Search rows",
    maxlength: "400",
  });
  search.value = draft.filter ?? "";
  const body = h(doc, "tbody");
  const header = h(doc, "tr");
  let rowButtons: { el: ShellElement; selected: boolean }[] = [];
  const paint = () => {
    const controls = state.current;
    const query = search.value?.toLowerCase() ?? "";
    const rows = props.rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) =>
        row.some((cell) =>
          String(cell ?? "")
            .toLowerCase()
            .includes(query),
        ),
      );
    const sort = draft.sort;
    if (sort)
      rows.sort(
        (a, b) =>
          sort.direction * compareCells(a.row[sort.column], b.row[sort.column]),
      );
    rowButtons = [];
    body.replaceChildren(
      ...rows.map(({ row, index }) => {
        const selected =
          controls.saved?.event === "selectRow" &&
          controls.saved.payload.rowIndex === index;
        const pick = button(
          doc,
          selected ? "Selected" : "Select",
          () =>
            state.current.onDispatchAction({
              componentId: id,
              event: "selectRow",
              payload: { rowIndex: index },
            }),
          controls.disabled || selected,
        );
        rowButtons.push({ el: pick, selected });
        pick.setAttribute(
          "aria-label",
          `${selected ? "Selected" : "Select"} row ${index + 1}`,
        );
        return h(
          doc,
          "tr",
          { "data-selected": selected },
          ...row.map((cell) => h(doc, "td", {}, String(cell ?? "—"))),
          h(doc, "td", {}, pick),
        );
      }),
    );
    if (!rows.length)
      body.append(
        h(
          doc,
          "tr",
          {},
          h(
            doc,
            "td",
            { colspan: String(props.columns.length + 1) },
            "No matching rows.",
          ),
        ),
      );
  };
  const headings = props.columns.map((name, column) => {
    const sort = button(doc, name, () => {
      draft.sort = {
        column,
        direction:
          draft.sort?.column === column && draft.sort.direction === 1 ? -1 : 1,
      };
      updateHeaders();
      paint();
    });
    return h(doc, "th", { scope: "col" }, sort);
  });
  const updateHeaders = () =>
    headings.forEach((el, column) => {
      el.setAttribute(
        "aria-sort",
        draft.sort?.column === column
          ? draft.sort.direction === 1
            ? "ascending"
            : "descending"
          : "none",
      );
    });
  updateHeaders();
  header.append(...headings, h(doc, "th", { scope: "col" }, "Row"));
  search.addEventListener("input", () => {
    draft.filter = search.value ?? "";
    paint();
  });
  paint();
  return {
    element: h(
      doc,
      "div",
      { class: "gen-table" },
      search,
      h(
        doc,
        "div",
        { class: "gen-overflow" },
        h(doc, "table", {}, h(doc, "thead", {}, header), body),
      ),
    ),
    syncDisabled(disabled: boolean) {
      for (const { el, selected } of rowButtons)
        setDisabled(el, disabled || selected);
    },
  };
}

function form(
  doc: ShellDocument,
  props: Props<"ParameterForm">,
  id: string,
  state: { current: CardControls },
) {
  const controls = state.current;
  const submitted =
    controls.saved?.event === "submit"
      ? controls.saved.payload.values
      : undefined;
  controls.draft.values ??= {};
  const values = submitted ?? controls.draft.values;
  const fields = props.fields.map((f) => {
    const input =
      f.type === "select"
        ? h(
            doc,
            "select",
            { disabled: Boolean(submitted) },
            ...f.options.map((o) => h(doc, "option", { value: o }, o)),
          )
        : h(doc, "input", {
            type:
              f.type === "toggle"
                ? "checkbox"
                : f.type === "slider"
                  ? "range"
                  : "text",
            disabled: Boolean(submitted),
            ...(f.type === "slider"
              ? { min: String(f.min), max: String(f.max), step: "1" }
              : { maxlength: "256" }),
          });
    const initial =
      values[f.id] ??
      f.value ??
      (f.type === "toggle"
        ? false
        : f.type === "slider"
          ? f.min
          : f.type === "select"
            ? f.options[0]
            : "") ??
      "";
    const displayed =
      f.type === "text" ? String(initial).replace(/[\r\n]/g, "") : initial;
    values[f.id] = displayed;
    input.value = String(displayed);
    if (f.type === "toggle") input.checked = Boolean(initial);
    const readout =
      f.type === "slider"
        ? h(doc, "span", { class: "gen-readout" }, String(initial))
        : null;
    const read = () => {
      values[f.id] =
        f.type === "toggle"
          ? Boolean(input.checked)
          : f.type === "slider"
            ? Number(input.value)
            : (input.value ?? "");
      if (readout) readout.textContent = String(values[f.id]);
    };
    input.addEventListener("input", read);
    input.addEventListener("change", read);
    return h(doc, "label", {}, h(doc, "span", {}, f.label, readout), input);
  });
  const submitButton = h(
    doc,
    "button",
    { type: "submit", disabled: controls.disabled || Boolean(submitted) },
    submitted ? "Submitted" : "Submit",
  );
  const el = h(doc, "form", { class: "gen-fields" }, ...fields, submitButton);
  el.addEventListener("submit", (e) => {
    e.preventDefault?.();
    if (!(state.current.disabled || Boolean(submitted)))
      state.current.onDispatchAction({
        componentId: id,
        event: "submit",
        payload: { values: { ...values } },
      });
  });
  return {
    element: el,
    syncDisabled(disabled: boolean) {
      setDisabled(submitButton, disabled || Boolean(submitted));
    },
  };
}

export function mountComponent(
  doc: ShellDocument,
  id: string,
  component: Component,
  controls: CardControls,
): MountedCard {
  const state = { current: controls };
  const title = titles[component.name];
  const labelEl = h(doc, "span", { class: "gen-label" }, title);
  const headingEl = component.props.title
    ? h(doc, "h3", {}, component.props.title)
    : null;
  const card = h(
    doc,
    "section",
    { class: "gen-card", "aria-label": component.props.title ?? title },
    labelEl,
    headingEl,
  );
  let content: ShellElement;
  let syncDisabled: ((disabled: boolean) => void) | undefined;
  switch (component.name) {
    case "MetricGrid":
      content = h(
        doc,
        "dl",
        { class: "gen-metrics" },
        ...component.props.metrics.map((m) =>
          h(
            doc,
            "div",
            {},
            h(doc, "dt", {}, m.label),
            h(
              doc,
              "dd",
              {},
              m.value,
              m.trend
                ? h(
                    doc,
                    "span",
                    { class: `gen-trend ${m.trend}` },
                    { up: "↑ Up", down: "↓ Down", flat: "→ Flat" }[m.trend],
                  )
                : null,
            ),
          ),
        ),
      );
      break;
    case "InteractiveTable": {
      const mounted = table(doc, component.props, id, state);
      content = mounted.element;
      syncDisabled = mounted.syncDisabled;
      break;
    }
    case "ActionGroup": {
      const buttons = component.props.actions.map((a) =>
        button(
          doc,
          (controls.saved?.event === "choose" &&
          controls.saved.payload.id === a.id
            ? "Selected · "
            : "") + a.label,
          () =>
            state.current.onDispatchAction({
              componentId: id,
              event: "choose",
              payload: { id: a.id },
            }),
          controls.disabled || Boolean(controls.saved),
        ),
      );
      content = h(doc, "div", { class: "gen-buttons" }, ...buttons);
      syncDisabled = (disabled) => {
        for (const el of buttons)
          setDisabled(el, disabled || Boolean(state.current.saved));
      };
      break;
    }
    case "ParameterForm": {
      const mounted = form(doc, component.props, id, state);
      content = mounted.element;
      syncDisabled = mounted.syncDisabled;
      break;
    }
    case "DiffViewer": {
      const { file, diff } = component.props;
      const buttons = controls.saved
        ? []
        : (["accept", "reject"] as const).map((event) =>
            button(
              doc,
              event === "accept" ? "Accept" : "Reject",
              () =>
                state.current.onDispatchAction({
                  componentId: id,
                  event,
                  payload: null,
                }),
              controls.disabled,
            ),
          );
      content = h(
        doc,
        "div",
        {},
        h(doc, "strong", {}, file),
        h(
          doc,
          "pre",
          { class: "gen-diff" },
          ...diff.split("\n").map((line) =>
            h(
              doc,
              "span",
              {
                class: line.startsWith("+")
                  ? "added"
                  : line.startsWith("-")
                    ? "removed"
                    : "context",
              },
              line + "\n",
            ),
          ),
        ),
        h(
          doc,
          "p",
          { class: "gen-note" },
          "Preview only. Your decision is sent to chat; no files are changed.",
        ),
        controls.saved
          ? h(
              doc,
              "p",
              { class: "gen-outcome" },
              controls.saved.event === "accept" ? "Approved" : "Rejected",
            )
          : h(doc, "div", { class: "gen-buttons" }, ...buttons),
      );
      if (buttons.length) {
        syncDisabled = (disabled) => {
          for (const el of buttons) setDisabled(el, disabled);
        };
      }
      break;
    }
  }
  card.append(content);
  const baseChildren: ShellElement[] = [
    labelEl,
    ...(headingEl ? [headingEl] : []),
    content,
  ];
  let reasonEl: ShellElement | undefined;
  const syncReason = (next: CardControls) => {
    if (component.name === "MetricGrid") return;
    const want = !next.saved ? next.disabledReason : undefined;
    if (want) {
      if (reasonEl) {
        if (reasonEl.textContent !== want) reasonEl.textContent = want;
      } else {
        reasonEl = h(doc, "p", { class: "gen-note" }, want);
        card.append(reasonEl);
      }
    } else if (reasonEl) {
      if (reasonEl.remove) reasonEl.remove();
      else card.replaceChildren(...baseChildren);
      reasonEl = undefined;
    }
  };
  syncReason(controls);
  return {
    element: card,
    update(next: CardControls) {
      const prev = state.current;
      if (prev.draft !== next.draft || !sameAction(prev.saved, next.saved))
        return false;
      state.current = next;
      if (prev.disabled !== next.disabled) syncDisabled?.(next.disabled);
      if (prev.disabledReason !== next.disabledReason) syncReason(next);
      return true;
    },
  };
}

export function renderComponent(
  doc: ShellDocument,
  id: string,
  component: Component,
  controls: CardControls,
) {
  return mountComponent(doc, id, component, controls).element;
}
