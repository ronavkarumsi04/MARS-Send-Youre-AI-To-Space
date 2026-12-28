import {
  type SessionFolder,
  SessionSkillIdsSchema,
  type Task,
} from "@mars/contracts";
import type { GitAttribution } from "@mars/workbench";

export type Bot = {
  id: string;
  name: string;
  description: string;
  instructions: string;
  color: "blue" | "green" | "orange" | "purple";
  skillIds?: string[];
};
export type LocalSession = {
  id: string;
  botId: string;
  title: string;
  draft: string;
  updatedAt: number;
  taskId?: string;
  mode?: "task" | "chat";
  workspace?: string;
};
export type DesktopData = {
  version: 1;
  bots: Bot[];
  sessions: LocalSession[];
  profile: { name: string; role: string };
  appearance: "light" | "dark" | "mars" | "system";
  gitAttribution: GitAttribution;
  mods: string[];
};
export const DESKTOP_STORAGE = "mars.desktop.v1";
export const DARK_SCHEME = "(prefers-color-scheme: dark)";

export function desktopTheme(
  data: Pick<DesktopData, "appearance" | "mods">,
  systemDark = false,
) {
  if (data.mods.includes("midnight")) return "dark";
  if (data.appearance === "system") return systemDark ? "dark" : "light";
  return data.appearance;
}

export const LOCAL_MODS = ["compact", "focus", "midnight"] as const;
export const DEFAULT_BOT: Bot = {
  id: "mars",
  name: "MARS",
  description: "Your personal software engineer",
  instructions: "",
  color: "blue",
};
export function defaultDesktopData(): DesktopData {
  return {
    version: 1,
    bots: [{ ...DEFAULT_BOT }],
    sessions: [],
    profile: { name: "You", role: "Personal workspace" },
    appearance: "light",
    gitAttribution: "user_and_mars",
    mods: [],
  };
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function str(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}
/** Local storage is untrusted input, not an authority for permissions or results. */
export function parseDesktopData(raw: string | null): DesktopData {
  const base = defaultDesktopData();
  if (!raw || raw.length > 4_000_000) return base;
  try {
    const data: unknown = JSON.parse(raw);
    if (!object(data) || data.version !== 1) return base;
    if (Array.isArray(data.bots)) {
      const ids = new Set<string>();
      for (const b of data.bots.slice(0, 100)) {
        if (!object(b) || !str(b.id, 100) || !b.id || ids.has(b.id)) continue;
        if (b.id === DEFAULT_BOT.id) {
          const skills = SessionSkillIdsSchema.safeParse(b.skillIds);
          if (skills.success)
            base.bots[0] = { ...DEFAULT_BOT, skillIds: skills.data };
          ids.add(b.id);
          continue;
        }
        if (
          !str(b.name, 60) ||
          !b.name.trim() ||
          !str(b.description, 200) ||
          !str(b.instructions, 4000)
        )
          continue;
        if (
          b.color !== "blue" &&
          b.color !== "green" &&
          b.color !== "orange" &&
          b.color !== "purple"
        )
          continue;
        ids.add(b.id);
        const skills = SessionSkillIdsSchema.safeParse(b.skillIds);
        base.bots.push({
          id: b.id,
          name: b.name,
          description: b.description,
          instructions: b.instructions,
          color: b.color,
          ...(skills.success ? { skillIds: skills.data } : {}),
        });
      }
    }
    if (Array.isArray(data.sessions)) {
      const ids = new Set<string>();
      for (const s of data.sessions.slice(0, 200)) {
        if (!object(s) || !str(s.id, 100) || !s.id || ids.has(s.id)) continue;
        if (!str(s.title, 100) || !str(s.draft, 8000) || !str(s.botId, 100))
          continue;
        if (
          !base.bots.some((b) => b.id === s.botId) ||
          typeof s.updatedAt !== "number" ||
          !Number.isFinite(s.updatedAt)
        )
          continue;
        if (s.taskId !== undefined && !str(s.taskId, 256)) continue;
        if (s.mode !== undefined && s.mode !== "task" && s.mode !== "chat")
          continue;
        if (s.workspace !== undefined && !str(s.workspace, 2000)) continue;
        ids.add(s.id);
        base.sessions.push(s as LocalSession);
      }
    }
    if (
      object(data.profile) &&
      str(data.profile.name, 60) &&
      data.profile.name.trim() &&
      str(data.profile.role, 100)
    )
      base.profile = { name: data.profile.name, role: data.profile.role };
    if (
      data.appearance === "dark" ||
      data.appearance === "mars" ||
      data.appearance === "system"
    )
      base.appearance = data.appearance;
    if (
      data.gitAttribution === "user_only" ||
      data.gitAttribution === "user_and_mars" ||
      data.gitAttribution === "mars_only"
    )
      base.gitAttribution = data.gitAttribution;
    if (Array.isArray(data.mods)) {
      const mods = data.mods;
      base.mods = LOCAL_MODS.filter((id) => mods.includes(id));
    }
    return base;
  } catch {
    return base;
  }
}

export function taskPrompt(bot: Bot, request: string): string {
  return bot.instructions.trim()
    ? `Bot instructions:\n${bot.instructions.trim()}\n\nRequest:\n${request.trim()}`
    : request.trim();
}

export function botOwner(task: Task): string | undefined {
  return task.created_by_kind === "bot" ? task.created_by_bot_id : undefined;
}

export function scopedTasks(tasks: Task[], botId?: string): Task[] {
  return tasks.filter((task) =>
    botId === undefined
      ? task.created_by_kind !== "bot"
      : botOwner(task) === botId,
  );
}

export function botDashboard(
  bots: Bot[],
  tasks: Task[],
  folders: SessionFolder[],
) {
  const sessions = tasks.filter((task) => botOwner(task) !== undefined);
  const ids = new Set([
    ...bots.map((bot) => bot.id),
    ...sessions.flatMap((task) => botOwner(task) ?? []),
  ]);
  const summaries = [...ids].map((id) => {
    const rows = scopedTasks(sessions, id);
    const counts = {
      pending: 0,
      running: 0,
      paused: 0,
      completed: 0,
      cancelled: 0,
      failed: 0,
    };
    for (const row of rows) counts[row.status]++;
    return {
      id,
      name: bots.find((bot) => bot.id === id)?.name ?? id,
      counts,
      total: rows.length,
      lastActivity:
        rows
          .map((row) => row.updated_at ?? "")
          .sort()
          .at(-1) || undefined,
      folderCount: folders.filter((folder) => folder.bot_id === id).length,
      status: counts.running
        ? "running"
        : counts.paused
          ? "needs_attention"
          : counts.failed
            ? "failed"
            : "idle",
    };
  });
  return { sessions, summaries };
}

export function containsModelKey(value: string): boolean {
  return /sk-or-v1-[A-Za-z0-9_-]{20,}/.test(value);
}

/** The native key window is the only credential store, including rejected drafts. */
export function serializeDesktopData(data: DesktopData): string {
  return JSON.stringify(data, (_key, value: unknown) =>
    typeof value === "string"
      ? value.replace(/sk-or-v1-[A-Za-z0-9_-]{20,}/g, "[API key removed]")
      : value,
  );
}
