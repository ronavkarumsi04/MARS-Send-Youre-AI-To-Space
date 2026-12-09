import { expect, test } from "bun:test";
import {
  defaultDesktopData,
  parseDesktopData,
  serializeDesktopData,
  taskPrompt,
} from "../src/renderer/desktop-store";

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
