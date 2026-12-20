import { expect, test } from "bun:test";
import { findAll, MiniDocument, type MiniElement } from "../../test/mini-dom";
import type { CardDraft } from "./components";
import { findComponent } from "./parser";
import { acceptsAction } from "./registry";
import { StreamRenderer } from "./StreamRenderer";
import { buildGenUISystemPrompt } from "./systemPrompt";

function block(name: string, props: unknown) {
  return `<gen-ui name="${name}" id="report">${JSON.stringify(props)}</gen-ui>`;
}

function render(message: string, draft: CardDraft = {}) {
  const renderer = new StreamRenderer(new MiniDocument(), () => ({
    disabled: true,
    disabledReason: "Chat unavailable",
    draft,
    onDispatchAction() {
      throw Error("Read-only card dispatched an action");
    },
  }));
  const root = renderer.element as MiniElement;
  renderer.append(message.slice(0, -4));
  expect(root.textContent).toContain("Loading component");
  renderer.append(message.slice(-4), true);
  return root;
}

const diff = {
  file: "src/<demo>.ts",
  before: "keep\r\n--old\r\n",
  after: "keep\r\n++new\r\n</gen-ui><script>bad()</script>\r\n",
};
const failure = {
  name: "parser > handles tags",
  output: "<img src=x>\nExpected </gen-ui>",
};
const run = {
  passed: 100,
  failed: 2,
  skipped: 1,
  durationMs: 920,
  failures: [failure],
};

test("CodeDiff counts literal +++ and --- lines inside hunks as changes", () => {
  const root = render(block("CodeDiff", diff));
  expect(root.textContent).toContain(diff.file);
  const [pre] = findAll(root, (el) => el.tagName === "PRE");
  expect(pre?.getAttribute("tabindex")).toBe("0");
  expect(pre?.textContent).toBe(
    "@@ -1,2 +1,3 @@\n keep\n---old\n+++new\n+</gen-ui><script>bad()</script>\n",
  );
  expect(
    findAll(root, (el) => el.getAttribute("class") === "added"),
  ).toHaveLength(2);
  expect(
    findAll(root, (el) => el.getAttribute("class") === "removed"),
  ).toHaveLength(1);
  expect(root.textContent).toContain("+2−1");
  expect(findAll(root, (el) => el.tagName === "SCRIPT")).toHaveLength(0);
});

test("CodeDiff makes a change in line endings visible in either direction", () => {
  for (const [before, after, expected] of [
    ["a\r\n", "a\n", "-a␍\n+a\n"],
    ["a\n", "a\r\n", "-a\n+a␍\n"],
  ] as const) {
    const root = render(block("CodeDiff", { file: "f", before, after }));
    expect(root.textContent).toContain(expected);
    expect(root.textContent).toContain("␍ marks a carriage return");
  }
});

test("CodeDiff preserves blank lines, empty sides and final newline markers", () => {
  for (const [before, after, expected] of [
    ["", "  x\n\n", "+  x\n+\n"],
    ["old", "", "-old\n\\ No newline at end of file"],
    ["same", "same", "No changes"],
  ] as const) {
    expect(
      render(block("CodeDiff", { file: "f", before, after })).textContent,
    ).toContain(expected);
  }
});

test("TestResults shows totals and partial failure evidence, restoring disclosures locally", () => {
  const draft: CardDraft = {};
  const message = block("TestResults", run);
  const root = render(message, draft);
  for (const value of [
    "103 tests",
    "100 passed",
    "2 failed",
    "1 skipped",
    "920 ms",
    "1 of 2 failures",
    failure.name,
  ])
    expect(root.textContent).toContain(value);
  expect(findAll(root, (el) => el.tagName === "IMG")).toHaveLength(0);
  expect(findAll(root, (el) => el.tagName === "CODE")[0]?.textContent).toBe(
    failure.output,
  );
  const [detail] = findAll(root, (el) => el.tagName === "DETAILS");
  if (!detail) throw Error("Missing failure detail");
  expect(detail.getAttribute("open")).toBeNull();
  detail.setAttribute("open", "");
  detail.dispatch("toggle");
  const restored = render(message, draft);
  expect(
    findAll(restored, (el) => el.tagName === "DETAILS")[0]?.getAttribute(
      "open",
    ),
  ).toBe("");
});

test("TestResults does not invent timing or failure details", () => {
  for (const passed of [0, 1]) {
    const root = render(
      block("TestResults", { passed, failed: 0, skipped: 0 }),
    );
    expect(root.textContent).toContain(passed ? "1 test" : "0 tests");
    expect(root.textContent).not.toContain(" ms");
    expect(findAll(root, (el) => el.tagName === "DETAILS")).toHaveLength(0);
  }
});

test("TestResults accepts zero duration and failures without captured output", () => {
  const root = render(
    block("TestResults", {
      ...run,
      durationMs: 0,
      failures: [{ name: "startup" }, failure],
    }),
  );
  expect(root.textContent).toContain("0 ms");
  expect(root.textContent).toContain("Failures");
  expect(root.textContent).toContain("startup");
  expect(findAll(root, (el) => el.tagName === "DETAILS")).toHaveLength(1);
});

test("a full 200-line replacement renders, but a larger one falls back to raw data", () => {
  const before = "old\n".repeat(200);
  const after = "new\n".repeat(200);
  expect(
    render(block("CodeDiff", { ...diff, before, after })).textContent,
  ).toContain("+200−200");
  expect(
    render(block("CodeDiff", { ...diff, before, after: `${after}extra` }))
      .textContent,
  ).toContain("View Raw Data");
});

test("both cards are prompt-visible, read-only and reject decision replay", () => {
  const prompt = buildGenUISystemPrompt();
  for (const [name, props] of [
    ["TestResults", run],
    ["CodeDiff", diff],
  ] as const) {
    const message = block(name, { ...props, title: "Review" });
    const card = findComponent(message, "report");
    if (!card) throw Error(`Missing ${name}`);
    expect(prompt).toContain(`Use ${name}`);
    const root = render(message);
    expect(root.textContent).toContain("Review");
    expect(root.textContent).not.toContain("Chat unavailable");
    expect(findAll(root, (el) => el.tagName === "BUTTON")).toHaveLength(0);
    for (const event of [
      "accept",
      "approvePatch",
      "rerunVerification",
    ] as const)
      expect(
        acceptsAction(card, { componentId: "report", event, payload: null }),
      ).toBe(false);
  }
});

test("rejects invalid counts, oversized or inconsistent evidence and extra props", () => {
  for (const invalid of [
    { passed: -1 },
    { failed: 0 },
    { skipped: 0.1 },
    { passed: Number.MAX_SAFE_INTEGER },
    { durationMs: -1 },
    { command: "run" },
    { failures: [{ ...failure, url: "x" }] },
    { failures: [{ name: " " }] },
    { failures: [{ ...failure, output: "x".repeat(2001) }] },
    {
      failed: 5,
      failures: Array(5).fill({ ...failure, output: "\n".repeat(1000) }),
    },
  ])
    expect(
      findComponent(block("TestResults", { ...run, ...invalid }), "report"),
    ).toBeUndefined();
  for (const invalid of [
    { file: " " },
    { before: 1 },
    { after: "x".repeat(8001) },
    { before: "x\n".repeat(201) },
    { before: "\t".repeat(8000), after: "\t".repeat(8000) },
    { action: "apply" },
  ])
    expect(
      findComponent(block("CodeDiff", { ...diff, ...invalid }), "report"),
    ).toBeUndefined();
});
