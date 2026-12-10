import { expect, test } from "bun:test";
import { findComponent } from "../src/gen-ui/parser";
import {
  ActionSchema,
  acceptsAction,
  type GenUIAction,
  registry,
} from "../src/gen-ui/registry";
import { StreamRenderer } from "../src/gen-ui/StreamRenderer";
import { buildGenUISystemPrompt } from "../src/gen-ui/systemPrompt";
import {
  type Interaction,
  useGenUIActions,
} from "../src/gen-ui/useGenUIActions";
import { AssistantSessionSchema } from "../src/shared/assistant";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";

const plan = {
  title: "Deployment plan",
  steps: [
    { id: "build", label: "Build", status: "passed" },
    { id: "test", label: "Test", status: "running", notes: "<img src=test>" },
    { id: "check", label: "Check", status: "failed" },
    { id: "release", label: "Release", status: "pending" },
    { id: "deploy", label: "Deploy", status: "skipped" },
  ],
};
const command = {
  command: 'printf "<img src=test>"',
  cwd: "/workspace/mars",
  risk: "low",
  permissions: ["Read workspace"],
};
const block = (name: string, id: string, props: unknown) =>
  `<gen-ui name="${name}" id="${id}">${JSON.stringify(props)}</gen-ui>`;
const reply = [
  block("PlanChecklist", "plan", plan),
  block("CommandPreview", "command", command),
].join("\n");

test("plan and command props reject malformed, oversized, unknown and duplicate values", () => {
  expect(registry.PlanChecklist.safeParse(plan).success).toBe(true);
  expect(registry.CommandPreview.safeParse(command).success).toBe(true);
  expect(
    registry.CommandPreview.safeParse({ ...command, permissions: [] }).success,
  ).toBe(true);
  for (const props of [
    { ...plan, steps: [] },
    { ...plan, steps: [plan.steps[0], plan.steps[0]] },
    { ...plan, steps: [{ ...plan.steps[0], status: "complete" }] },
    { ...plan, steps: [{ ...plan.steps[0], notes: "x".repeat(801) }] },
    { ...plan, steps: [{ ...plan.steps[0], callback: "click" }] },
    { ...plan, approved: true },
  ])
    expect(registry.PlanChecklist.safeParse(props).success).toBe(false);
  for (const props of [
    { ...command, cwd: "" },
    { ...command, cwd: undefined },
    { ...command, risk: "safe" },
    { ...command, command: " " },
    { ...command, command: "x".repeat(4001) },
    { ...command, permissions: ["Read", "Read"] },
    { ...command, permissions: "Read" },
    { ...command, execute: true },
  ])
    expect(registry.CommandPreview.safeParse(props).success).toBe(false);
});

test("command and plan actions are disjoint, carry no executable data and are documented", () => {
  const planCard = findComponent(reply, "plan");
  const commandCard = findComponent(reply, "command");
  if (!planCard || !commandCard) throw Error("Missing decision card");
  for (const event of [
    "approvePlan",
    "requestPlanChanges",
    "allowCommandOnce",
    "denyCommand",
  ] as const) {
    const isPlan = event === "approvePlan" || event === "requestPlanChanges";
    const action = ActionSchema.parse({
      componentId: isPlan ? "plan" : "command",
      event,
      payload: null,
    });
    expect(acceptsAction(planCard, action)).toBe(isPlan);
    expect(acceptsAction(commandCard, action)).toBe(!isPlan);
    expect(
      ActionSchema.safeParse({ ...action, payload: command }).success,
    ).toBe(false);
    expect(buildGenUISystemPrompt()).toContain(event);
  }
  const prompt = buildGenUISystemPrompt();
  expect(prompt).toContain('PlanChecklist: {"type":"object"');
  expect(prompt).toContain('CommandPreview: {"type":"object"');
  expect(prompt).toContain("never authorizes or executes");
});

test.each([
  [
    "Approve",
    "approvePlan",
    "Approved",
    "Allow Once",
    "allowCommandOnce",
    "Allow Once recorded",
  ],
  [
    "Request Changes",
    "requestPlanChanges",
    "Changes requested",
    "Deny",
    "denyCommand",
    "Denied",
  ],
] as const)(
  "renders disclosure notes and restores %s decisions from validated history",
  (
    planLabel,
    planEvent,
    planOutcome,
    commandLabel,
    commandEvent,
    commandOutcome,
  ) => {
    const persisted = (sent: Interaction[] = []) =>
      AssistantSessionSchema.parse({
        id: "1f340f9a-5cdf-4c78-be44-00c7c3d9e432",
        title: "Review",
        messages: [
          { role: "user", content: "Show proposals" },
          { role: "assistant", content: reply },
          ...sent.map((interaction) => ({
            role: "user",
            content: "Decision",
            interaction,
          })),
        ],
      });
    const sent: Interaction[] = [];
    const render = (
      messages: ReturnType<typeof persisted>["messages"],
      disabledReason?: string,
    ) => {
      const renderer = new StreamRenderer(
        new MiniDocument(),
        useGenUIActions(messages, 1, disabledReason, new Map(), (i) =>
          sent.push(i),
        ),
      );
      renderer.append(reply, true);
      return renderer.element as MiniElement;
    };
    const root = render(persisted().messages);
    const buttons = (element: MiniElement) =>
      findAll(element, (el) => el.tagName === "BUTTON");
    const summary = findAll(root, (el) => el.tagName === "SUMMARY");
    expect(summary.map((el) => el.textContent)).toEqual(["View notes"]);
    expect(root.textContent).toContain("<img src=test>");
    expect(
      findAll(root, (el) =>
        ["IMG", "SCRIPT", "A", "FORM"].includes(el.tagName),
      ),
    ).toHaveLength(0);
    expect(
      findAll(
        root,
        (el) => el.getAttribute("class")?.includes("gen-step-status") === true,
      ).map((el) => el.textContent),
    ).toEqual(plan.steps.map(({ status }) => status));
    expect(root.textContent).toContain(command.command);
    expect(root.textContent).toContain(command.cwd);
    expect(root.textContent).toContain(command.risk);
    expect(root.textContent).toContain(command.permissions[0] ?? "");
    expect(
      buttons(render(persisted().messages, "Not connected")).every(
        (el) => el.getAttribute("disabled") !== null,
      ),
    ).toBe(true);
    for (const label of [planLabel, commandLabel]) {
      const button = buttons(root).find((el) => el.textContent === label);
      if (!button) throw Error(`Missing decision: ${label}`);
      button.click();
    }
    expect(sent).toEqual([
      {
        messageIndex: 1,
        action: { componentId: "plan", event: planEvent, payload: null },
      },
      {
        messageIndex: 1,
        action: { componentId: "command", event: commandEvent, payload: null },
      },
    ] satisfies { messageIndex: number; action: GenUIAction }[]);
    const restored = render(persisted(sent).messages);
    expect(
      findAll(restored, (el) => el.getAttribute("class") === "gen-outcome").map(
        (el) => el.textContent,
      ),
    ).toEqual([planOutcome, commandOutcome]);
    expect(buttons(restored)).toHaveLength(0);
  },
);
