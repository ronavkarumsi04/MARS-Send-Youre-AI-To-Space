import { expect, test } from "bun:test";
import { findComponent, readCard } from "../src/gen-ui/parser";
import {
  ActionSchema,
  acceptsAction,
  MAX_CARD_CHARS,
  registry,
  SUMMARY_JSON_CHARS,
} from "../src/gen-ui/registry";
import { StreamRenderer } from "../src/gen-ui/StreamRenderer";
import { buildGenUISystemPrompt } from "../src/gen-ui/systemPrompt";
import {
  describeAction,
  type Interaction,
  useGenUIActions,
} from "../src/gen-ui/useGenUIActions";
import { AssistantSessionSchema } from "../src/shared/assistant";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";

const output = "<script>text only</script>";
const preview = "+ <img src=test>";
const verdict = {
  title: "Desktop verification",
  checks: [
    {
      name: "Build",
      status: "passed",
      durationMs: 820,
      output,
    },
    { name: "Tests", status: "failed", durationMs: 140 },
    { name: "Lint", status: "running", durationMs: 10 },
    { name: "Publish", status: "skipped", durationMs: 0 },
  ],
};
const patch = {
  files: [
    {
      path: "src/index.ts",
      additions: 4,
      deletions: 2,
      status: "modified",
      preview,
    },
    { path: "test/index.test.ts", additions: 9, deletions: 0, status: "added" },
    { path: "src/old.ts", additions: 0, deletions: 2, status: "deleted" },
  ],
};
const reply = [
  `<gen-ui name="VerificationSummary" id="verdict">${JSON.stringify(verdict)}</gen-ui>`,
  `<gen-ui name="FileChangeSummary" id="patch">${JSON.stringify(patch)}</gen-ui>`,
].join("\n");

test("summary schemas require bounded, strict, structured props", () => {
  expect(registry.VerificationSummary.safeParse(verdict).success).toBe(true);
  expect(registry.FileChangeSummary.safeParse(patch).success).toBe(true);
  const check = verdict.checks[0];
  for (const props of [
    { checks: [] },
    { checks: Array(100).fill(check) },
    { checks: [{ ...check, status: "pending" }] },
    { checks: [{ ...check, durationMs: -1 }] },
    { checks: [{ ...check, durationMs: undefined }] },
    { checks: [{ ...check, output: "x".repeat(16001) }] },
    { checks: [{ ...check, command: "run" }] },
    { ...verdict, rerun: true },
  ])
    expect(registry.VerificationSummary.safeParse(props).success).toBe(false);
  const file = patch.files[0];
  for (const props of [
    { files: [] },
    { files: Array(100).fill(file) },
    { files: [{ ...file, path: " " }] },
    { files: [{ ...file, status: "renamed" }] },
    { files: [{ ...file, additions: -1 }] },
    { files: [{ ...file, deletions: 0.5 }] },
    { files: [{ ...file, preview: "x".repeat(16001) }] },
    { files: [{ ...file, executable: true }] },
    { ...patch, apply: true },
  ])
    expect(registry.FileChangeSummary.safeParse(props).success).toBe(false);
});

test("a summary at the exact JSON limit fits in the parser's card envelope", () => {
  const files = Array.from({ length: 40 }, (_, index) => ({
    path: `src/${index}/${"p".repeat(170)}.ts`,
    status: "modified",
    additions: Number.MAX_SAFE_INTEGER,
    deletions: Number.MAX_SAFE_INTEGER,
    ...(index < 4 ? { preview: "x".repeat(2000) } : {}),
  }));
  const props = { title: "x".repeat(120), files };
  const last = files.at(-1);
  if (!last) throw Error("Missing fixture file");
  last.path += "p".repeat(SUMMARY_JSON_CHARS - JSON.stringify(props).length);
  const json = JSON.stringify(registry.FileChangeSummary.parse(props));
  const id = "x".repeat(48);
  const card = `<gen-ui name="FileChangeSummary" id="${id}">\n${json}\n</gen-ui>`;
  expect(json.length).toBe(SUMMARY_JSON_CHARS);
  expect(card.length).toBeLessThan(MAX_CARD_CHARS);
  expect(readCard(card, 0, false, new Set()).kind).toBe("ready");
  last.path += "p";
  expect(registry.FileChangeSummary.safeParse(props).success).toBe(false);
});

test("both summary schemas reject aggregate snippet overflow including JSON escapes", () => {
  const escaped = "\u0001".repeat(1400);
  expect(
    registry.VerificationSummary.safeParse({
      checks: [
        { name: "Tests", status: "passed", durationMs: 1, output: escaped },
      ],
    }).success,
  ).toBe(false);
  const file = {
    path: "test.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
  };
  const full = { ...file, preview: "x".repeat(2000) };
  expect(
    registry.FileChangeSummary.safeParse({
      files: [full, full, full, full, { ...file, preview: "x" }],
    }).success,
  ).toBe(false);
});

test.each([
  [
    "Re-run",
    "rerunVerification",
    "Re-run requested",
    "Approve Patch",
    "approvePatch",
    "Patch approved",
  ],
  [
    "Accept Verdict",
    "acceptVerdict",
    "Verdict accepted",
    "Request Changes",
    "requestPatchChanges",
    "Changes requested",
  ],
] as const)(
  "renders snippets and restores %s and the patch decision from history",
  (
    verdictLabel,
    verdictEvent,
    verdictOutcome,
    patchLabel,
    patchEvent,
    patchOutcome,
  ) => {
    const sent: Interaction[] = [];
    const render = (history: Interaction[], disabledReason?: string) => {
      const session = AssistantSessionSchema.parse(
        JSON.parse(
          JSON.stringify({
            id: "1f340f9a-5cdf-4c78-be44-00c7c3d9e432",
            title: "Review",
            messages: [
              { role: "user", content: "Show summaries" },
              { role: "assistant", content: reply },
              ...history.map((interaction) => ({
                role: "user",
                content: describeAction(interaction),
                interaction,
              })),
            ],
          }),
        ),
      );
      const renderer = new StreamRenderer(
        new MiniDocument(),
        useGenUIActions(session.messages, 1, disabledReason, new Map(), (i) =>
          sent.push(i),
        ),
      );
      renderer.append(reply, true);
      return renderer.element as MiniElement;
    };
    const root = render([]);
    const buttons = (element: MiniElement) =>
      findAll(element, (el) => el.tagName === "BUTTON");
    expect(buttons(render([], "Not connected"))).toHaveLength(4);
    expect(
      buttons(render([], "Not connected")).every(
        (el) => el.getAttribute("disabled") !== null,
      ),
    ).toBe(true);
    expect(
      findAll(root, (el) => el.tagName === "SUMMARY").map(
        (el) => el.textContent,
      ),
    ).toEqual(["View output", "View preview"]);
    expect(
      findAll(root, (el) => el.tagName === "PRE").map((el) => el.textContent),
    ).toEqual([output, preview]);
    expect(
      findAll(root, (el) => ["SCRIPT", "IMG"].includes(el.tagName)),
    ).toHaveLength(0);
    expect(
      findAll(root, (el) => el.getAttribute("data-status") !== null).map(
        (el) => el.textContent,
      ),
    ).toEqual([
      ...verdict.checks.map((check) => check.status),
      ...patch.files.map((file) => file.status),
    ]);
    for (const text of ["Build", "820 ms", "0 ms", "src/index.ts", "+4", "−2"])
      expect(root.textContent).toContain(text);
    for (const label of [verdictLabel, patchLabel]) {
      const button = buttons(root).find((el) => el.textContent === label);
      if (!button) throw Error(`Missing decision: ${label}`);
      button.click();
    }
    expect(sent).toEqual([
      {
        messageIndex: 1,
        action: { componentId: "verdict", event: verdictEvent, payload: null },
      },
      {
        messageIndex: 1,
        action: { componentId: "patch", event: patchEvent, payload: null },
      },
    ]);
    const verdictCard = findComponent(reply, "verdict");
    const patchCard = findComponent(reply, "patch");
    if (!verdictCard || !patchCard) throw Error("Missing summary card");
    const prompt = buildGenUISystemPrompt();
    expect(prompt).toContain('VerificationSummary: {"type":"object"');
    expect(prompt).toContain('FileChangeSummary: {"type":"object"');
    for (const { action } of sent) {
      expect(acceptsAction(verdictCard, action)).toBe(
        action.componentId === "verdict",
      );
      expect(acceptsAction(patchCard, action)).toBe(
        action.componentId === "patch",
      );
      expect(
        ActionSchema.safeParse({ ...action, payload: { command: "run" } })
          .success,
      ).toBe(false);
      expect(prompt).toContain(action.event);
    }
    const restored = render(sent);
    expect(
      findAll(restored, (el) => el.getAttribute("class") === "gen-outcome").map(
        (el) => el.textContent,
      ),
    ).toEqual([verdictOutcome, patchOutcome]);
    expect(buttons(restored)).toHaveLength(0);
  },
);
