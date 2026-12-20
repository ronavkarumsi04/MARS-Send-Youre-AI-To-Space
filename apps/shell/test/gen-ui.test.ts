import { expect, test } from "bun:test";
import { findComponent } from "../src/gen-ui/parser";
import {
  acceptsAction,
  type GenUIAction,
  MAX_CARD_CHARS,
  registry,
} from "../src/gen-ui/registry";
import { StreamRenderer } from "../src/gen-ui/StreamRenderer";
import { buildGenUISystemPrompt } from "../src/gen-ui/systemPrompt";
import { renderWorkbenchCard } from "../src/gen-ui/workbenchCards";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";

const block = (name: string, id: string, props: unknown) =>
  `<gen-ui name="${name}" id="${id}">\n${JSON.stringify(props)}\n</gen-ui>`;
const table = block("InteractiveTable", "tbl", {
  columns: ["Name", "Count"],
  rows: [
    ["Beta", 20],
    ["Alpha", 6],
  ],
});
const diff = block("DiffViewer", "patch", {
  file: "src/app.ts",
  diff: "-old\n+new",
});
const metrics = block("MetricGrid", "metrics", {
  metrics: [{ label: "Runs", value: 7, trend: "up" }],
});

test("workbench references render only current local task metadata and navigate explicitly", () => {
  const doc = new MiniDocument();
  const opened: string[] = [];
  const task = {
    task_id: "task-one",
    status: "running",
    revision: 3,
    request: "Verified deployment review",
    artifacts: [{ media_type: "text/plain", byte_length: 128 }],
  } as const;
  const navigation = {
    findTask: (id: string) => (id === task.task_id ? task : undefined),
    openTask: (id: string) => opened.push(id),
  };
  const card = renderWorkbenchCard(
    doc,
    "WorkbenchTask",
    task.task_id,
    navigation,
  ) as MiniElement;
  expect(card.textContent).toContain("Verified deployment review");
  expect(card.textContent).toContain("running");
  findAll(card, (el) => el.tagName === "BUTTON")[0]?.click();
  expect(opened).toEqual(["task-one"]);
  expect(
    renderWorkbenchCard(doc, "TaskArtifacts", task.task_id, navigation)
      .textContent,
  ).toContain("text/plain");
  const missing = renderWorkbenchCard(
    doc,
    "TaskArtifacts",
    "cross-project",
    navigation,
  ) as MiniElement;
  expect(missing.textContent).toContain("not available in this workspace");
  expect(findAll(missing, (el) => el.tagName === "BUTTON")).toHaveLength(0);
  expect(
    registry.WorkbenchTask.safeParse({
      taskId: task.task_id,
      status: "completed",
    }).success,
  ).toBe(false);
});

test("an oversized card fails closed without swallowing a later valid card", () => {
  const { renderer, root, one } = harness();
  const large = block("DiffViewer", "large", {
    file: "long",
    diff: "x".repeat(MAX_CARD_CHARS),
  });
  renderer.append(`${large}\n${metrics}`, true);
  expect(one("summary", "View Raw Data")).toBeDefined();
  expect(root.textContent).toContain("Raw data truncated");
  expect(root.textContent).toContain("Runs");
  expect(findComponent(large, "large")).toBeUndefined();
});
function harness() {
  const doc = new MiniDocument();
  const sent: GenUIAction[] = [];
  const renderer = new StreamRenderer(doc, () => ({
    disabled: false,
    draft: {},
    onDispatchAction: (a) => {
      sent.push(a);
    },
  }));
  const root = renderer.element as MiniElement;
  const all = (tag: string) =>
    findAll(root, (e) => e.tagName === tag.toUpperCase());
  const one = (tag: string, text?: string) => {
    const el = all(tag).find(
      (el) => text === undefined || el.textContent === text,
    );
    if (!el) throw Error("Missing " + tag + ": " + text);
    return el;
  };
  return { renderer, root, one, all, sent };
}

test("Gen UI scrubs streamed Markdown, decoded cards and malformed raw fallbacks", () => {
  const { renderer, root } = harness();
  const secret = "synthetic-canary";
  const text = [
    "Authorization: Bearer " + secret,
    block("DiffViewer", "safe", {
      file: "ok.ts",
      diff: "+api_key=" + secret,
    }).replace("api_key", "api\\u005fkey"),
    '<gen-ui name="Bad">{"token":"' + secret + '"}</gen-ui>',
    "after",
  ].join("\n");
  for (const c of text) {
    renderer.append(c);
    expect(root.textContent.includes(secret)).toBe(false);
  }
  renderer.append("", true);
  expect(root.textContent).not.toContain(secret);
  expect(root.textContent).toContain("ok.ts");
  expect(root.textContent).toContain("View Raw Data");
  expect(root.textContent).toContain("after");
});

test("quoted credentials in a diff keep the card interactive", () => {
  const { renderer, root } = harness();
  const diff = '+password = "example-canary"\n+keep';
  renderer.append(block("DiffViewer", "quoted", { file: "ok.ts", diff }), true);
  expect(root.textContent).not.toContain("example-canary");
  expect(root.textContent).toContain("keep");
  expect(root.textContent).toContain("Accept");
  expect(root.textContent).not.toContain("View Raw Data");
});

test("unquoted credentials in a diff preserve escaped line and quote boundaries", () => {
  for (const diff of [
    '+password: example-canary"\n+keep',
    "+password: example-canary\n+keep",
  ]) {
    const { renderer, root } = harness();
    renderer.append(
      block("DiffViewer", "plain", { file: "ok.ts", diff }),
      true,
    );
    expect(root.textContent).not.toContain("example-canary");
    expect(root.textContent).toContain("keep");
    expect(root.textContent).toContain("Accept");
    expect(root.textContent).not.toContain("View Raw Data");
  }
});

test("streams Markdown and multiple inline cards at arbitrary token boundaries", () => {
  const { renderer, root, one, all } = harness();
  const parts = [
    "# Report\n\n**Summary** with `code`.\n",
    table,
    "\n### Review\n",
    diff,
    "\nDone.",
  ];
  for (const c of parts.join("")) {
    renderer.append(c);
    if (root.textContent.includes("Loading component…")) {
      expect(root.textContent).not.toContain('"columns":');
    }
  }
  renderer.append("", true);
  expect(one("strong", "Summary")).toBeDefined();
  expect(one("code", "code")).toBeDefined();
  expect(one("h1", " Report").textContent.trim()).toBe("Report");
  expect(all("section")).toHaveLength(2);
  expect(root.textContent).toMatch(
    /Report[\s\S]*Summary[\s\S]*Data table[\s\S]*Review[\s\S]*Diff preview[\s\S]*Done\./,
  );
});

test("mounts a stable skeleton then isolates malformed, unknown, duplicate and truncated cards", () => {
  const { renderer, root, all } = harness();
  renderer.append('Start\n<gen-ui name="MetricGrid" id="m">');
  const skeleton = findAll(root, (e) => e.getAttribute("role") === "status")[0];
  expect(skeleton?.textContent).toContain("Loading");
  renderer.append("\n{");
  expect(findAll(root, (e) => e.getAttribute("role") === "status")[0]).toBe(
    skeleton,
  );
  renderer.append(
    "not-json}\n</gen-ui>\n" +
      [
        block("constructor", "bad", {}),
        block("DiffViewer", "extra", {
          file: "p",
          diff: "patch",
          onClick: "run()",
        }),
        metrics,
        metrics,
        table,
        '<gen-ui name="DiffViewer" id="cut">\n{}',
      ].join("\n"),
  );
  expect(all("summary")).toHaveLength(4);
  renderer.append("", true);
  expect(all("summary").map((e) => e.textContent)).toEqual(
    Array(5).fill("View Raw Data"),
  );
  expect(all("pre").some((p) => p.textContent.includes("not-json"))).toBe(true);
  expect(root.textContent).toContain("↑ Up");
  expect(root.textContent).toContain("Data table");
});

test("Markdown examples and untrusted HTML produce text, not cards, navigation or scripts", () => {
  const { renderer, root, all } = harness();
  const input =
    "\n```xml\n" +
    diff +
    "\n```\n\n    " +
    metrics.replaceAll("\n", "\n    ") +
    '\n\n<img src="outside" onerror="bad()">\n\n[click](javascript:bad())\n\n`<gen-ui name="DiffViewer">`';
  renderer.append(input, true);
  expect(root.textContent).toContain("<gen-ui");
  expect(root.textContent).toContain("onerror");
  for (const tag of ["img", "a", "script", "button", "section"])
    expect(all(tag)).toHaveLength(0);
  expect(findComponent(input, "patch")).toBeUndefined();
});

test("unclosed cards yield to later prose and cards without consuming their closing tags", () => {
  const head = '<gen-ui name="MetricGrid" id="bad">\n';
  const prose = "After the partial reply.";
  for (const before of [
    head + "{",
    head + "{}\n" + prose,
    "Before " + head + "{}",
  ]) {
    const input = before + "\n" + diff;
    const { renderer, all, one } = harness();
    for (const c of input) renderer.append(c);
    expect(all("summary")).toHaveLength(1);
    expect(one("button", "Accept")).toBeDefined();
    if (before.includes(prose)) expect(one("p", prose)).toBeDefined();
    expect(findComponent(input, "patch")?.name).toBe("DiffViewer");
  }
});

test("a card interrupts a lazy list or quote continuation", () => {
  for (const before of ["- item", "1. item", "> quote"]) {
    const input = before + "\n" + diff;
    const { renderer, one } = harness();
    renderer.append(input, true);
    expect(one("button", "Accept")).toBeDefined();
    expect(findComponent(input, "patch")?.name).toBe("DiffViewer");
  }
});

test("sorts and filters locally, then sends the original row index", () => {
  const { renderer, one, all, sent } = harness();
  renderer.append(table, true);
  one("button", "Count").click();
  expect(all("td")[0]?.textContent).toBe("Alpha");
  const search = one("input");
  search.value = "beta";
  search.dispatch("input");
  expect(all("td")).toHaveLength(3);
  expect(sent).toHaveLength(0);
  one("button", "Select").click();
  expect(sent).toEqual([
    { componentId: "tbl", event: "selectRow", payload: { rowIndex: 0 } },
  ]);
});

test("sorts negative and fractional numbers numerically in both directions", () => {
  const { renderer, one, all } = harness();
  renderer.append(
    block("InteractiveTable", "numbers", {
      columns: ["Value"],
      rows: [[1.9], ["-2"], ["N/A"], ["1.25"], [-10]],
    }),
    true,
  );
  const sorted = () =>
    all("td")
      .filter((_, i) => i % 2 === 0)
      .map((el) => el.textContent);
  one("button", "Value").click();
  expect(sorted()).toEqual(["-10", "-2", "1.25", "1.9", "N/A"]);
  one("button", "Value").click();
  expect(sorted()).toEqual(["N/A", "1.9", "1.25", "-2", "-10"]);
});

test("sorts displayed decimal strings without rounding 64-bit timestamps", () => {
  const { renderer, one, all } = harness();
  const ordered = [
    "-9.1e40",
    "-0",
    "1.00000000000000001",
    "10e-0",
    "9223372036854775808",
    "9223372036854775809",
    "1e9999",
  ];
  renderer.append(
    block("InteractiveTable", "precise", {
      columns: ["Timestamp"],
      rows: ordered.map((s) => [s]).reverse(),
    }),
    true,
  );
  one("button", "Timestamp").click();
  expect(
    all("td")
      .filter((_, i) => i % 2 === 0)
      .map((el) => el.textContent),
  ).toEqual(ordered);
});

test("inline cards leave surrounding prose and quoted closing tags intact", () => {
  const { renderer, root, all } = harness();
  const first =
    '<gen-ui name="DiffViewer" id="d">{"file":"demo","diff":"- </gen-ui>"}';
  const second =
    '<gen-ui name="ActionGroup" id="a">{"actions":[{"id":"go","label":"Go"}]}</gen-ui>';
  const input = first + "</gen-ui> **then** " + second + " afterwards";
  for (const c of input) renderer.append(c);
  renderer.append("", true);
  expect(all("section")).toHaveLength(2);
  expect(root.textContent).toContain("- </gen-ui>");
  expect(root.textContent).toMatch(/then[\s\S]*Go afterwards/);
  expect(findComponent(input, "a")?.name).toBe("ActionGroup");
  const middle = harness();
  middle.renderer.append("Before " + second, true);
  expect(middle.root.textContent).toContain("Before Quick reply");
});

test("all four input types and quick replies emit only typed chat actions", () => {
  const { renderer, one, all, sent } = harness();
  renderer.append(
    [
      block("ActionGroup", "choices", {
        actions: [{ label: "Plan", id: "plan" }],
      }),
      block("ParameterForm", "setup", {
        fields: [
          { id: "caption", type: "text", label: "Caption" },
          { id: "count", type: "slider", label: "Count", min: 1, max: 5 },
          { id: "include", type: "toggle", label: "Include" },
          {
            id: "mode",
            type: "select",
            label: "Mode",
            options: ["Fast", "Full"],
          },
        ],
      }),
      diff,
    ].join("\n"),
    true,
  );
  one("button", "Plan").click();
  const [text, slider, toggle] = all("input");
  if (!text || !slider || !toggle) throw Error("Missing inputs");
  text.value = "<b>Safe text</b>";
  text.dispatch("input");
  slider.value = "3";
  slider.dispatch("change");
  toggle.checked = true;
  toggle.dispatch("change");
  const select = one("select");
  select.value = "Full";
  select.dispatch("change");
  one("form").dispatch("submit");
  one("button", "Reject").click();
  expect(sent).toEqual([
    { componentId: "choices", event: "choose", payload: { id: "plan" } },
    {
      componentId: "setup",
      event: "submit",
      payload: {
        values: {
          caption: "<b>Safe text</b>",
          count: 3,
          include: true,
          mode: "Full",
        },
      },
    },
    { componentId: "patch", event: "reject", payload: null },
  ]);
});

test("unedited text defaults submit only the displayed single-line value", () => {
  const { renderer, one, sent } = harness();
  renderer.append(
    block("ParameterForm", "params", {
      fields: [
        { id: "caption", label: "Caption", type: "text", value: "a\r\nb\nc" },
      ],
    }),
    true,
  );
  expect(one("input").value).toBe("abc");
  one("form").dispatch("submit");
  expect(sent[0]?.payload).toEqual({ values: { caption: "abc" } });
});

test("system prompt and validation come from the same bounded strict schemas", () => {
  const prompt = buildGenUISystemPrompt();
  for (const name of Object.keys(registry))
    expect(prompt).toContain(name + ': {"type":"object"');
  expect(prompt).toContain('"additionalProperties":false');
  const card = findComponent(table, "tbl");
  if (!card) throw Error("Missing table");
  expect(
    acceptsAction(card, {
      event: "selectRow",
      componentId: "tbl",
      payload: { rowIndex: 2 },
    }),
  ).toBe(false);
  const invalid = [
    block("InteractiveTable", "bad", { columns: ["Name"], rows: [["a", "b"]] }),
    block("ParameterForm", "bad", {
      fields: [{ type: "slider", id: "n", label: "N", min: 7, max: 2 }],
    }),
    block("ActionGroup", "bad", {
      actions: [{ id: "constructor", label: "Wrong" }],
    }),
  ];
  for (const source of invalid)
    expect(findComponent(source, "bad")).toBeUndefined();
});
