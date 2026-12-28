import { expect, test } from "bun:test";
import type { Task } from "@mars/contracts";
import rawFixture from "../fixtures/workbench.json";
import { fixtureBots, seedBotFixture } from "../scripts/bot-fixture";
import type { FixtureData } from "../scripts/fixture-workbench";
import {
  botDashboard,
  defaultDesktopData,
  desktopTheme,
  parseDesktopData,
  scopedTasks,
  serializeDesktopData,
  taskPrompt,
} from "../src/renderer/desktop-store";

test("bot skills round-trip while legacy and invalid selections are optional", () => {
  const data = { ...defaultDesktopData(), bots: fixtureBots };
  expect(parseDesktopData(serializeDesktopData(data)).bots).toEqual(
    fixtureBots,
  );
  expect(
    parseDesktopData(serializeDesktopData(defaultDesktopData())).bots[0]
      ?.skillIds,
  ).toBeUndefined();
  const invalid = data.bots.map((bot) => ({ ...bot, skillIds: ["x", "x"] }));
  expect(
    parseDesktopData(JSON.stringify({ ...data, bots: invalid })).bots.map(
      (bot) => bot.skillIds,
    ),
  ).toEqual([undefined, undefined]);
});

test("only durable bot provenance determines scope and dashboard ownership", () => {
  const data = structuredClone(rawFixture) as unknown as FixtureData;
  const demo = seedBotFixture(data);
  const legacy = data.tasks.find((task) => !task.created_by_kind) as Task;
  const user = {
    ...legacy,
    task_id: "personal",
    created_by_kind: "user",
  } as const;
  const tasks = [...data.tasks, user];
  expect(scopedTasks(tasks, "mars").map((task) => task.task_id)).toEqual([
    "fixture-bot-orbit",
    "fixture-bot-launch",
  ]);
  expect(scopedTasks(tasks)).toContain(user);
  expect(scopedTasks(tasks)).toContain(legacy);
  const dashboard = botDashboard(defaultDesktopData().bots, tasks, demo.list());
  expect(dashboard.sessions).toHaveLength(4);
  expect(dashboard.summaries).toMatchObject([
    {
      id: "mars",
      total: 2,
      status: "running",
      folderCount: 2,
      counts: { running: 1, paused: 1 },
      lastActivity: "2026-03-01T12:00:00.000Z",
    },
    {
      id: "mission-control",
      total: 2,
      status: "failed",
      folderCount: 1,
      counts: { completed: 1, failed: 1 },
    },
  ]);
});

test("rejected model keys never persist in a draft, title, bot, or profile", () => {
  const data = defaultDesktopData();
  const pastedKey = `sk-or-v1-${"x".repeat(24)}`;
  data.profile.name = pastedKey;
  data.bots[0]!.instructions = pastedKey;
  data.sessions.push({
    id: "draft",
    botId: "mars",
    title: pastedKey,
    draft: pastedKey,
    updatedAt: 1,
  });
  const stored = serializeDesktopData(data);
  expect(stored).not.toContain(pastedKey);
  expect(stored).toContain("[API key removed]");
});

test("corrupt or future desktop storage cannot remove the built-in bot", () => {
  for (const value of [
    null,
    "{",
    "[]",
    '{"version":2}',
    JSON.stringify({ version: 1, bots: [{ id: "mars", name: "spoofed" }] }),
  ]) {
    expect(parseDesktopData(value).bots[0]?.name).toBe("MARS");
  }
  const first = defaultDesktopData();
  first.bots[0]!.name = "changed";
  expect(defaultDesktopData().bots[0]?.name).toBe("MARS");
});

test("desktop storage accepts only valid bots, draft associations, and known local mods", () => {
  const bot = {
    id: "reviewer",
    name: "Reviewer",
    description: "Reviews code",
    instructions: "Check error paths",
    color: "green",
  };
  const session = {
    id: "draft",
    botId: "reviewer",
    title: "Fix a bug",
    draft: "Investigate",
    updatedAt: 123,
  };
  const parsed = parseDesktopData(
    JSON.stringify({
      version: 1,
      bots: [bot, bot, { ...bot, id: "bad", color: "arbitrary" }],
      sessions: [
        session,
        session,
        { ...session, id: "orphan", botId: "missing" },
        { ...session, id: "oversized", draft: "x".repeat(8001) },
      ],
      mods: ["compact", "arbitrary-code", "compact"],
      profile: { name: "Tanay", role: "My workspace" },
      appearance: "dark",
    }),
  );
  expect(parsed.bots.map((b) => b.id)).toEqual(["mars", "reviewer"]);
  expect(parsed.sessions).toEqual([session]);
  expect(parsed.mods).toEqual(["compact"]);
  expect(parsed.profile.name).toBe("Tanay");
  expect(parseDesktopData(JSON.stringify(parsed))).toEqual(parsed);
});

test("a bot's instructions travel with the actual request, without empty boilerplate", () => {
  const bot = defaultDesktopData().bots[0]!;
  expect(taskPrompt(bot, "  Fix the bug  ")).toBe("Fix the bug");
  expect(
    taskPrompt({ ...bot, instructions: "Check tests" }, "Fix the bug"),
  ).toBe("Bot instructions:\nCheck tests\n\nRequest:\nFix the bug");
});

test("every appearance survives a saved-profile reload, including Mars", () => {
  for (const appearance of ["light", "dark", "mars", "system"] as const) {
    const data = defaultDesktopData();
    data.appearance = appearance;
    expect(parseDesktopData(serializeDesktopData(data)).appearance).toBe(
      appearance,
    );
  }
  expect(
    parseDesktopData('{"version":1,"appearance":"unknown"}').appearance,
  ).toBe("light");
});

test("Git attribution defaults to User + MARS and persists valid preferences", () => {
  expect(defaultDesktopData().gitAttribution).toBe("user_and_mars");
  for (const raw of [
    null,
    '{"version":1}',
    '{"version":1,"gitAttribution":"unknown"}',
  ]) {
    expect(parseDesktopData(raw).gitAttribution).toBe("user_and_mars");
  }
  for (const gitAttribution of [
    "user_only",
    "user_and_mars",
    "mars_only",
  ] as const) {
    const saved = serializeDesktopData({
      ...defaultDesktopData(),
      gitAttribution,
    });
    expect(parseDesktopData(saved).gitAttribution).toBe(gitAttribution);
  }
});

test("desktop and model settings resolve saved themes, system changes and Midnight alike", () => {
  for (const appearance of ["light", "dark", "mars", "system"] as const) {
    const data = parseDesktopData(JSON.stringify({ version: 1, appearance }));
    expect(desktopTheme(data, false)).toBe(
      appearance === "system" ? "light" : appearance,
    );
    expect(desktopTheme(data, true)).toBe(
      appearance === "system" ? "dark" : appearance,
    );
    data.mods = ["midnight"];
    expect(desktopTheme(data, false)).toBe("dark");
  }
});
