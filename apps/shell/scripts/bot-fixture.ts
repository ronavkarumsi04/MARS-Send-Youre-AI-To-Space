import type { SessionFolder, Task } from "@mars/contracts";
import { DEFAULT_BOT, type Bot } from "../src/renderer/desktop-store";
import type { ParamsFor, ResultFor } from "../src/shared/methods";
import type { FixtureData } from "./fixture-workbench";

export const fixtureBots: Bot[] = [
  { ...DEFAULT_BOT, skillIds: ["orbit-planning", "flight-review"] },
  {
    id: "mission-control",
    name: "Mission Control",
    description: "Reviews flight telemetry",
    instructions: "",
    color: "orange",
    skillIds: ["flight-review"],
  },
];

export function seedBotFixture(data: FixtureData) {
  const template = data.tasks[0];
  if (!template) throw new Error("Missing demo task");
  const updated_at = "2026-03-01T12:00:00.000Z";
  let folders: SessionFolder[] = [
    {
      folder_id: "fixture-orbit",
      bot_id: "mars",
      name: "Orbit planning",
      icon: "🪐",
      sort_order: 0,
      created_at: updated_at,
      updated_at,
    },
    {
      folder_id: "fixture-launch",
      bot_id: "mars",
      name: "Launch checks",
      icon: "rocket",
      sort_order: 1,
      created_at: updated_at,
      updated_at,
    },
    {
      folder_id: "fixture-lab",
      bot_id: "mission-control",
      name: "Flight lab",
      icon: "🛰️",
      sort_order: 0,
      created_at: updated_at,
      updated_at,
    },
  ];
  const sessions = [
    [
      "fixture-bot-orbit",
      "mars",
      "Review the orbit plan",
      "running",
      "fixture-orbit",
    ],
    ["fixture-bot-launch", "mars", "Approve launch checklist", "paused", null],
    [
      "fixture-bot-flight",
      "mission-control",
      "Validate flight telemetry",
      "completed",
      "fixture-lab",
    ],
    [
      "fixture-bot-antenna",
      "mission-control",
      "Diagnose antenna signal",
      "failed",
      "fixture-lab",
    ],
  ] as const;
  for (const [
    task_id,
    created_by_bot_id,
    title,
    status,
    folder_id,
  ] of sessions) {
    data.tasks.push({
      ...template,
      task_id,
      session_id: task_id,
      title,
      request: title,
      status,
      created_by_kind: "bot",
      created_by_bot_id,
      folder_id,
      updated_at,
      requested_model_id: "fixture-free",
      requested_skill_ids: ["flight-review"],
      artifacts: [],
    });
    const source = data.details[template.task_id];
    if (source)
      data.details[task_id] = { verification: source.verification, events: [] };
  }
  function folder(id: string) {
    const found = folders.find((f) => f.folder_id === id);
    if (!found) throw new Error("Unknown demo folder");
    return found;
  }
  function save(updated: SessionFolder) {
    folders = folders.map((f) =>
      f.folder_id === updated.folder_id ? updated : f,
    );
    return updated;
  }
  const models: ResultFor<"models.list"> = {
    default_model_id: "fixture-free",
    models: [
      {
        model_id: "fixture-free",
        provider: "fixture",
        label: "Orbital Free",
        tier: "free",
        is_paid: false,
        eligible: true,
        pricing: { input_per_million_usd: 0, output_per_million_usd: 0 },
      },
      {
        model_id: "host-paid-model",
        provider: "fixture",
        label: "Orbital Pro",
        tier: "paid",
        is_paid: true,
        eligible: true,
        pricing: { input_per_million_usd: 3, output_per_million_usd: 15 },
      },
    ],
  };
  const skills: ResultFor<"skills.list"> = [
    {
      name: "flight-review",
      status: "active",
      pinned: false,
      content: "",
      use_count: 0,
      last_activity: 0,
      outcomes: null,
    },
    {
      name: "orbit-planning",
      status: "active",
      pinned: false,
      content: "",
      use_count: 0,
      last_activity: 0,
      outcomes: null,
    },
  ];
  return {
    models,
    skills,
    list(bot?: string) {
      return folders
        .filter((f) => !bot || f.bot_id === bot)
        .sort((a, b) => a.sort_order - b.sort_order);
    },
    create(input: ParamsFor<"folders.create">) {
      const now = new Date().toISOString();
      const result: SessionFolder = {
        ...input,
        folder_id: crypto.randomUUID(),
        icon: input.icon ?? "folder",
        sort_order:
          input.sort_order ??
          1 +
            Math.max(
              -1,
              ...folders
                .filter((f) => f.bot_id === input.bot_id)
                .map((f) => f.sort_order),
            ),
        created_at: now,
        updated_at: now,
      };
      folders = [...folders, result];
      return result;
    },
    update(
      folderId: string,
      patch: Omit<ParamsFor<"folders.update">, "folder_id">,
    ) {
      return save({
        ...folder(folderId),
        ...patch,
        updated_at: new Date().toISOString(),
      } as SessionFolder);
    },
    reorder(botId: string, ids: string[]) {
      const selected = ids.map(folder);
      if (
        new Set(ids).size !== ids.length ||
        selected.some((f) => f.bot_id !== botId)
      )
        throw new Error("Invalid demo folder order");
      return [
        ...selected,
        ...this.list(botId).filter((f) => !ids.includes(f.folder_id)),
      ].map((f, sort_order) => save({ ...f, sort_order }));
    },
    remove(folderId: string) {
      folder(folderId);
      folders = folders.filter((f) => f.folder_id !== folderId);
      data.tasks = data.tasks.map((t) =>
        t.folder_id === folderId ? { ...t, folder_id: null } : t,
      );
    },
    assign(taskId: string, folderId: string | null): Task {
      const task = data.tasks.find((t) => t.task_id === taskId);
      if (
        !task ||
        (folderId &&
          task.created_by_kind === "bot" &&
          folder(folderId).bot_id !== task.created_by_bot_id)
      )
        throw new Error("Invalid demo assignment");
      const updated = {
        ...task,
        folder_id: folderId,
        updated_at: new Date().toISOString(),
      };
      data.tasks = data.tasks.map((t) => (t.task_id === taskId ? updated : t));
      return updated;
    },
  };
}
