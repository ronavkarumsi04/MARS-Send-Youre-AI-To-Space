import { h, type ShellDocument, type ShellElement } from "../renderer/dom";
import type {
  ComponentName,
  ComponentProps,
  Field,
  FormValues,
  GenUIAction,
} from "./registry";
import { actionLabels } from "./useGenUIActions";

export type Controls = {
  id: string;
  completed: GenUIAction | undefined;
  onDispatchAction: ((action: GenUIAction) => void) | undefined;
};

function button(
  doc: ShellDocument,
  label: string,
  run?: () => void,
  primary = false,
) {
  const node = h(
    doc,
    "button",
    {
      type: "button",
      disabled: !run,
      class: primary ? "gen-ui-primary" : "",
    },
    label,
  );
  if (run) node.addEventListener("click", run);
  return node;
}

function eventButton(
  doc: ShellDocument,
  label: string,
  controls: Controls,
  action: GenUIAction,
  primary = false,
) {
  return button(
    doc,
    label,
    controls.onDispatchAction && (() => controls.onDispatchAction?.(action)),
    primary,
  );
}

function status(doc: ShellDocument, action: GenUIAction | undefined) {
  return action
    ? h(
        doc,
        "span",
        { class: "gen-ui-status", role: "status" },
        actionLabels[action.event],
      )
    : null;
}

export function card(
  doc: ShellDocument,
  title: string,
  ...children: (ShellElement | null)[]
) {
  return h(
    doc,
    "section",
    { class: "gen-ui-card", "aria-label": title },
    h(doc, "strong", { class: "gen-ui-title" }, title),
    ...children,
  );
}

function metricGrid(doc: ShellDocument, props: ComponentProps<"MetricGrid">) {
  const trends = { up: "↑ Up", down: "↓ Down", flat: "→ Flat" };
  return card(
    doc,
    props.title ?? "Metrics",
    h(
      doc,
      "dl",
      { class: "gen-ui-metrics" },
      ...props.metrics.map(({ label, value, trend }) =>
        h(
          doc,
          "div",
          { class: "gen-ui-metric" },
          h(doc, "dt", {}, label),
          h(
            doc,
            "dd",
            {},
            value,
            trend
              ? h(doc, "span", { class: "gen-ui-trend" }, trends[trend])
              : null,
          ),
        ),
      ),
    ),
  );
}

function interactiveTable(
  doc: ShellDocument,
  props: ComponentProps<"InteractiveTable">,
  controls: Controls,
) {
  const search = h(doc, "input", {
    type: "search",
    "aria-label": "Search rows",
    placeholder: "Search rows…",
  });
  const body = h(doc, "tbody", {});
  const items = props.rows.map((row, index) => ({ row, index }));
  const headings: ShellElement[] = [];
  let sort: { column: number; direction: number } | undefined;
  const update = () => {
    const query = (search.value ?? "").toLowerCase();
    const matches = items.filter(({ row }) =>
      row.some((value) => String(value).toLowerCase().includes(query)),
    );
    if (sort) {
      const { column, direction } = sort;
      matches.sort(
        (a, b) =>
          direction *
          String(a.row[column]).localeCompare(
            String(b.row[column]),
            undefined,
            { numeric: true },
          ),
      );
    }
    for (const [column, heading] of headings.entries()) {
      if (sort?.column === column)
        heading.setAttribute(
          "aria-sort",
          sort.direction === 1 ? "ascending" : "descending",
        );
      else heading.removeAttribute("aria-sort");
    }
    body.replaceChildren(
      ...matches.map(({ row, index }) =>
        h(
          doc,
          "tr",
          controls.completed?.payload === index
            ? { class: "gen-ui-selected" }
            : {},
          ...row.map((value) => h(doc, "td", {}, String(value))),
          controls.completed
            ? null
            : h(
                doc,
                "td",
                {},
                eventButton(doc, `Select row ${index + 1}`, controls, {
                  componentId: controls.id,
                  event: "select",
                  payload: index,
                }),
              ),
        ),
      ),
    );
    if (matches.length === 0)
      body.append(
        h(
          doc,
          "tr",
          {},
          h(
            doc,
            "td",
            {
              colspan: String(
                props.columns.length + (controls.completed ? 0 : 1),
              ),
            },
            "No matching rows",
          ),
        ),
      );
  };
  for (const [column, label] of props.columns.entries()) {
    headings.push(
      h(
        doc,
        "th",
        { scope: "col" },
        button(doc, label, () => {
          sort = {
            column,
            direction: sort?.column === column ? -sort.direction : 1,
          };
          update();
        }),
      ),
    );
  }
  search.addEventListener("input", update);
  update();
  return card(
    doc,
    props.title ?? "Data table",
    search,
    h(
      doc,
      "div",
      { class: "gen-ui-table-scroll" },
      h(
        doc,
        "table",
        {},
        h(
          doc,
          "thead",
          {},
          h(
            doc,
            "tr",
            {},
            ...headings,
            controls.completed
              ? null
              : h(doc, "th", { scope: "col" }, "Action"),
          ),
        ),
        body,
      ),
    ),
    status(doc, controls.completed),
  );
}

function actionGroup(
  doc: ShellDocument,
  props: ComponentProps<"ActionGroup">,
  controls: Controls,
) {
  return card(
    doc,
    props.title ?? "Choose an action",
    controls.completed
      ? status(doc, controls.completed)
      : h(
          doc,
          "div",
          { class: "gen-ui-actions" },
          ...props.actions.map((choice, index) =>
            eventButton(
              doc,
              choice.label,
              controls,
              {
                componentId: controls.id,
                event: "choose",
                payload: choice.id,
              },
              index === 0,
            ),
          ),
        ),
  );
}

function fieldInput(doc: ShellDocument, field: Field, enabled: boolean) {
  const attrs = { disabled: !enabled };
  if (field.type === "toggle") {
    const control = h(doc, "input", { ...attrs, type: "checkbox" });
    control.checked = field.value;
    return { control, read: () => Boolean(control.checked) };
  }
  if (field.type === "select") {
    const control = h(
      doc,
      "select",
      attrs,
      ...field.options.map(({ id, label }) =>
        h(doc, "option", { value: id }, label),
      ),
    );
    control.value = field.value;
    return { control, read: () => control.value ?? "" };
  }
  if (field.type === "slider") {
    const control = h(doc, "input", {
      ...attrs,
      type: "range",
      min: String(field.min),
      max: String(field.max),
      step: String(field.step),
    });
    control.value = String(field.value);
    return { control, read: () => Number(control.value) };
  }
  const control = h(doc, "input", { ...attrs, type: "text", maxlength: "500" });
  control.value = field.value;
  return { control, read: () => control.value ?? "" };
}

function parameterForm(
  doc: ShellDocument,
  props: ComponentProps<"ParameterForm">,
  controls: Controls,
) {
  const title = props.title ?? "Configure parameters";
  if (controls.completed)
    return card(doc, title, status(doc, controls.completed));
  const inputs = props.fields.map((field) => ({
    field,
    ...fieldInput(doc, field, Boolean(controls.onDispatchAction)),
  }));
  const form = h(
    doc,
    "form",
    { class: "gen-ui-form" },
    ...inputs.map(({ field, control, read }) => {
      const value =
        field.type === "slider"
          ? h(
              doc,
              "span",
              { class: "gen-ui-value", "aria-hidden": "true" },
              String(read()),
            )
          : null;
      if (value)
        control.addEventListener("input", () => {
          value.textContent = String(read());
        });
      return h(
        doc,
        "label",
        {},
        h(doc, "span", {}, field.label, value),
        control,
      );
    }),
    h(
      doc,
      "button",
      {
        type: "submit",
        class: "gen-ui-primary",
        disabled: !controls.onDispatchAction,
      },
      "Submit",
    ),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault?.();
    const payload: FormValues = Object.fromEntries(
      inputs.map(({ field, read }) => [field.id, read()]),
    );
    controls.onDispatchAction?.({
      componentId: controls.id,
      event: "submit",
      payload,
    });
  });
  return card(doc, title, form);
}

function diffViewer(
  doc: ShellDocument,
  props: ComponentProps<"DiffViewer">,
  controls: Controls,
) {
  return card(
    doc,
    props.path,
    h(
      doc,
      "pre",
      { class: "gen-ui-diff", tabindex: "0", "aria-label": "Unified diff" },
      ...props.diff.split("\n").map((line) =>
        h(
          doc,
          "span",
          {
            class: line.startsWith("+")
              ? "gen-ui-add"
              : line.startsWith("-")
                ? "gen-ui-remove"
                : "",
          },
          line,
          "\n",
        ),
      ),
    ),
    controls.completed
      ? status(doc, controls.completed)
      : h(
          doc,
          "div",
          { class: "gen-ui-actions" },
          eventButton(
            doc,
            "Accept",
            controls,
            { componentId: controls.id, event: "accept", payload: null },
            true,
          ),
          eventButton(doc, "Reject", controls, {
            componentId: controls.id,
            event: "reject",
            payload: null,
          }),
        ),
  );
}

export const componentRenderers: {
  [K in ComponentName]: (
    doc: ShellDocument,
    props: ComponentProps<K>,
    controls: Controls,
  ) => ShellElement;
} = {
  MetricGrid: metricGrid,
  InteractiveTable: interactiveTable,
  ActionGroup: actionGroup,
  ParameterForm: parameterForm,
  DiffViewer: diffViewer,
};
