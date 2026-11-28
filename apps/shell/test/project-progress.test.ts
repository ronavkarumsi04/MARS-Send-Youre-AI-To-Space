import { expect, test } from "bun:test";
import type { Task } from "@mars/contracts";
import type { AssistantViewState } from "../src/renderer/assistant-view";
import { renderProjectProgress } from "../src/renderer/project-progress-view";
import { renderShell } from "../src/renderer/view";
import { findAll, MiniDocument, type MiniElement, serialize } from "./mini-dom";
import { loadFixtureData } from "./test-utils";

const assistant: AssistantViewState = {
  activeId: "new",
  sessions: [],
  draft: "",
  configured: false,
  consent: false,
  busy: false,
  loading: false,
};

async function tasksWithStatuses(statuses: Task["status"][]): Promise<Task[]> {
  const fixture = (await loadFixtureData()).tasks[0];
  if (!fixture) throw new Error("Task fixture missing.");
  return statuses.map((status, index) => ({
    ...fixture,
    task_id: `progress-${index}`,
    status,
  }));
}

test("progress counts every task status, without treating cancelled or failed as completed", async () => {
  const doc = new MiniDocument();
  const statuses: Task["status"][] = [
    "completed",
    "completed",
    "running",
    "pending",
    "paused",
    "failed",
    "cancelled",
    "cancelled",
  ];
  const view = renderProjectProgress(doc, {
    tasks: await tasksWithStatuses(statuses),
    available: true,
    workspaceLabel: "My project",
  }) as MiniElement;
  expect(view.textContent).toContain("25%");
  expect(view.textContent).toContain("2 of 8 tasks completed");
  const meters = findAll(view, (el) => el.tagName === "METER");
  expect(meters.map((el) => el.getAttribute("value"))).toEqual([
    "2",
    "2",
    "1",
    "1",
    "1",
    "1",
    "2",
  ]);
  expect(meters.every((el) => el.getAttribute("max") === "8")).toBe(true);
  expect(meters.every((el) => el.getAttribute("aria-label"))).toBe(true);
});

test("empty and unavailable graphs contain no fabricated activity, counts, or percentages", async () => {
  const doc = new MiniDocument();
  for (const available of [true, false]) {
    const view = renderProjectProgress(doc, {
      // A failed refresh must not display the previous snapshot as current.
      tasks: available ? [] : await tasksWithStatuses(["completed"]),
      available,
    }) as MiniElement;
    expect(view.getAttribute("data-project-progress")).toBe(
      available ? "empty" : "unavailable",
    );
    expect(findAll(view, (el) => el.tagName === "METER")).toHaveLength(0);
    expect(view.textContent).not.toContain("%");
    expect(view.textContent).not.toContain("0 of 0");
    expect(view.textContent).toContain(
      available ? "when this project has tasks" : "Connect a workbench",
    );
  }
});

test("real zero completion and full completion remain distinct from an empty graph", async () => {
  for (const [status, expected] of [
    ["running", "0%"],
    ["completed", "100%"],
  ] as const) {
    const view = renderProjectProgress(new MiniDocument(), {
      tasks: await tasksWithStatuses([status]),
      available: true,
    }) as MiniElement;
    expect(view.getAttribute("data-project-progress")).toBe("ready");
    expect(view.textContent).toContain(expected);
  }
});

test("home graphs follow the welcome, open real tasks, and stay out of active conversations", async () => {
  const fixture = await loadFixtureData();
  const pages: string[] = [];
  const state = {
    page: "chat" as const,
    assistant,
    describe: fixture.describe,
    tasks: fixture.tasks,
    events: [],
    artifacts: [],
    onPage: (page: string) => pages.push(page),
  };
  const view = renderShell(new MiniDocument(), state) as MiniElement;
  const html = serialize(view);
  expect(html.indexOf('class="assistant-welcome"')).toBeLessThan(
    html.indexOf('class="project-progress"'),
  );
  const open = findAll(
    view,
    (el) => el.getAttribute("data-focus-key") === "project-progress-tasks",
  )[0];
  expect(open).toBeDefined();
  open?.click();
  expect(pages).toEqual(["tasks"]);

  const active = renderShell(new MiniDocument(), {
    ...state,
    assistant: {
      ...assistant,
      sessions: [
        {
          id: "new",
          title: "A conversation",
          messages: [{ role: "user" as const, content: "Hello" }],
        },
      ],
    },
  }) as MiniElement;
  expect(serialize(active)).not.toContain('class="project-progress"');
  expect(active.textContent).toContain("Hello");
});

test("workspace names stay inert and workbench errors hide stale progress", async () => {
  const fixture = await loadFixtureData();
  const view = renderShell(new MiniDocument(), {
    page: "chat",
    assistant,
    describe: {
      ...fixture.describe,
      workspaceLabel: '<img src=x onerror="alert(1)">',
    },
    tasks: await tasksWithStatuses(["completed"]),
    events: [],
    artifacts: [],
    error: "Workbench disconnected",
  }) as MiniElement;
  const html = serialize(view);
  expect(html).toContain('data-project-progress="unavailable"');
  expect(html).toContain("&lt;img");
  expect(findAll(view, (el) => el.tagName === "IMG")).toHaveLength(0);
  expect(html).not.toContain("100%");
});
