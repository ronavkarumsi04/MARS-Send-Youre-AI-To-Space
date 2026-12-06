import { expect, test } from "bun:test";
import { parseGenUI, validateGenUIAction } from "../src/gen-ui/parser";
import { componentSchemas } from "../src/gen-ui/registry";
import { renderStream as render } from "../src/gen-ui/StreamRenderer";
import { buildGenUISystemPrompt } from "../src/gen-ui/systemPrompt";
import { findAll, MiniDocument, MiniElement } from "./mini-dom";

function renderStream(...args: Parameters<typeof render>) {
  const node = render(...args);
  if (!(node instanceof MiniElement)) throw new Error("Expected test DOM node");
  return node;
}

const table =
  '<gen-ui name="InteractiveTable" id="table">{"columns":["Name"],"rows":[["API"]]}</gen-ui>';
const diff =
  '<gen-ui name="DiffViewer" id="diff">{"path":"readme.txt","diff":"-old\\n+new"}</gen-ui>';

test("strict schemas reject unknown props and inconsistent component data", () => {
  expect(
    componentSchemas.MetricGrid.safeParse({
      metrics: [{ label: "Latency", value: "12 ms", trend: "down" }],
    }).success,
  ).toBe(true);
  expect(
    componentSchemas.MetricGrid.safeParse({
      metrics: [{ label: "Latency", value: 12, onclick: "run()" }],
    }).success,
  ).toBe(false);
  expect(
    componentSchemas.InteractiveTable.safeParse({
      columns: ["Name"],
      rows: [["One", "Two"]],
    }).success,
  ).toBe(false);
  expect(
    componentSchemas.ParameterForm.safeParse({
      fields: [
        {
          id: "volume",
          label: "Volume",
          type: "slider",
          min: 50,
          max: 10,
          step: 1,
          value: 20,
        },
      ],
    }).success,
  ).toBe(false);
});

test("stream snapshots handle splits inside both tags and keep Markdown in order", () => {
  const text = `**Ready**\n<gen-ui name="Interactive`;
  expect(parseGenUI(text, true)).toEqual([
    { kind: "markdown", text: "**Ready**\n" },
  ]);
  const open = `${text}Table" id="table">{"columns":["Name"],"rows":[["API"]]}</gen-`;
  expect(parseGenUI(open, true).map((part) => part.kind)).toEqual([
    "markdown",
    "pending",
  ]);
  expect(parseGenUI(open, false).map((part) => part.kind)).toEqual([
    "markdown",
    "error",
  ]);
  expect(
    parseGenUI(`${open}ui>\nMore:\n${diff}\nDone.`).map((part) => part.kind),
  ).toEqual(["markdown", "component", "markdown", "component", "markdown"]);
  expect(parseGenUI(table + table).map((part) => part.kind)).toEqual([
    "component",
    "error",
  ]);
  expect(
    parseGenUI(`\`\`\`xml\n${table}\n\`\`\`\n\`${diff}\``).map(
      (part) => part.kind,
    ),
  ).toEqual(["markdown"]);
});

test("renders safe raw-data disclosure and dispatches only completed, enabled controls", () => {
  const doc = new MiniDocument();
  const actions: unknown[] = [];
  const options = {
    messageIndex: 1,
    onDispatchAction: (action: unknown) => actions.push(action),
  };
  const root = renderStream(
    doc,
    `**Ready**\n${diff}\n<gen-ui name="MetricGrid" id="bad">{"html":"<script>alert(1)</script>"}</gen-ui>`,
    options,
  );
  expect(
    findAll(root, (el) => el.tagName === "STRONG").some(
      (el) => el.textContent === "Ready",
    ),
  ).toBe(true);
  expect(findAll(root, (el) => el.tagName === "SUMMARY")[0]?.textContent).toBe(
    "View Raw Data",
  );
  expect(findAll(root, (el) => el.tagName === "SCRIPT")).toHaveLength(0);
  expect(root.textContent).toContain("<script>alert(1)</script>");
  findAll(
    root,
    (el) => el.tagName === "BUTTON" && el.textContent === "Accept",
  )[0]?.click();
  expect(actions).toEqual([
    { componentId: "diff", event: "accept", payload: null },
  ]);
  const restored = renderStream(doc, diff, {
    ...options,
    completed: [{ componentId: "diff", event: "accept", payload: null }],
  });
  expect(restored.textContent).toContain("Approved");
  expect(findAll(restored, (el) => el.tagName === "BUTTON")).toHaveLength(0);
  expect(
    renderStream(doc, '<gen-ui name="ActionGroup" id="a">', {
      ...options,
      streaming: true,
    }).textContent,
  ).toContain("Loading");
});

test("validates actions against the exact component choices and row bounds", () => {
  expect(
    validateGenUIAction(table, {
      componentId: "table",
      event: "select",
      payload: 0,
    }),
  ).toBe(true);
  expect(
    validateGenUIAction(table, {
      componentId: "table",
      event: "select",
      payload: 1,
    }),
  ).toBe(false);
  expect(
    validateGenUIAction(table, {
      componentId: "table",
      event: "accept",
      payload: null,
    }),
  ).toBe(false);
});

test("table sorts and filters without changing row identity; form dispatches typed values", () => {
  const doc = new MiniDocument();
  const actions: unknown[] = [];
  const options = {
    messageIndex: 1,
    onDispatchAction: (action: unknown) => actions.push(action),
  };
  const dashboard = renderStream(
    doc,
    '<gen-ui name="InteractiveTable" id="data">{"columns":["Count"],"rows":[[20],[3]]}</gen-ui>',
    options,
  );
  const buttons = () => findAll(dashboard, (el) => el.tagName === "BUTTON");
  buttons()[0]?.click();
  expect(buttons().map((el) => el.textContent)).toEqual([
    "Count",
    "Select row 2",
    "Select row 1",
  ]);
  const search = findAll(dashboard, (el) => el.tagName === "INPUT")[0];
  if (!search) throw new Error("Missing table search");
  search.value = "20";
  search.dispatch("input");
  expect(buttons().map((el) => el.textContent)).toEqual([
    "Count",
    "Select row 1",
  ]);
  buttons()[1]?.click();
  const form = renderStream(
    doc,
    '<gen-ui name="ParameterForm" id="config">' +
      JSON.stringify({
        fields: [
          { type: "text", id: "region", label: "Region", value: "east" },
          { type: "toggle", id: "enabled", label: "Enabled", value: true },
          {
            type: "slider",
            id: "replicas",
            label: "Replicas",
            value: 2,
            min: 1,
            max: 5,
            step: 1,
          },
          {
            type: "select",
            id: "tier",
            label: "Tier",
            value: "pro",
            options: [{ id: "pro", label: "Pro" }],
          },
        ],
      }) +
      "</gen-ui>",
    options,
  );
  findAll(form, (el) => el.tagName === "FORM")[0]?.dispatch("submit");
  expect(actions).toEqual([
    { componentId: "data", event: "select", payload: 0 },
    {
      componentId: "config",
      event: "submit",
      payload: { region: "east", enabled: true, replicas: 2, tier: "pro" },
    },
  ]);
});

test("prompt describes all registered components from their Zod schemas", () => {
  const prompt = buildGenUISystemPrompt();
  for (const name of Object.keys(componentSchemas))
    expect(prompt).toContain(name);
  for (const term of [
    "Markdown",
    "valid JSON",
    "columns",
    "slider",
    "min",
    "diff",
  ]) {
    expect(prompt).toContain(term);
  }
});
