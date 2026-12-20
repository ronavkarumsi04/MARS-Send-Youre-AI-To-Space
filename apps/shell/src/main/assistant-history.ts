import { randomUUID } from "node:crypto";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactData } from "@mars/contracts";
import { redactChatText } from "../gen-ui/redaction";
import {
  type AssistantSession,
  AssistantSessionSchema,
} from "../shared/assistant";

export const LOCAL_CHAT_LIMIT = 100;

const schema = `
  CREATE TABLE IF NOT EXISTS chats (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_forks (copy_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
`;

function hasTable(db: DatabaseSync, name: string) {
  return db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
}

function list(db: DatabaseSync): AssistantSession[] {
  return db
    .prepare("SELECT data FROM chats ORDER BY seq DESC")
    .all()
    .map((row) => AssistantSessionSchema.parse(JSON.parse(String(row.data))));
}

// Enrich only assistant results. Older readers and cloud v1 both require
// the original strict chat JSON, and replacing a chat must not erase its link.
function withParents(db: DatabaseSync, sessions: AssistantSession[]) {
  if (!hasTable(db, "chat_forks")) return sessions;
  const byId = new Map(sessions.map((chat) => [chat.id, chat]));
  for (const row of db
    .prepare("SELECT copy_id, parent_id FROM chat_forks")
    .all()) {
    const copy = byId.get(String(row.copy_id));
    const parent = byId.get(String(row.parent_id));
    if (copy && parent && copy !== parent) copy.forkedFrom = parent.id;
  }
  return sessions;
}

function cleanSession(
  session: AssistantSession,
  known: readonly string[],
): AssistantSession {
  return {
    ...session,
    title: redactChatText(session.title, known).slice(0, 100),
    messages: session.messages.map((message) => ({
      ...message,
      content: redactChatText(message.content, known).slice(0, 32000),
      ...(message.interaction
        ? { interaction: redactData(message.interaction, known) }
        : {}),
    })),
  };
}

export async function readHistory(
  path: string,
  known: readonly string[] = [],
): Promise<AssistantSession[]> {
  try {
    await (await open(path, "r")).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // A read can require a write to roll back a hot journal after a crash.
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000; BEGIN");
    // A second instance may have just created the database for its first send.
    if (!hasTable(db, "chats")) return [];
    return withParents(
      db,
      list(db).map((session) => cleanSession(session, known)),
    );
  } finally {
    db.close();
  }
}

function putChat(
  db: DatabaseSync,
  { forkedFrom: _, ...chat }: AssistantSession,
) {
  db.prepare("INSERT OR REPLACE INTO chats (id, data) VALUES (?, ?)").run(
    chat.id,
    JSON.stringify(chat),
  );
  return chat;
}

/** Commit one complete turn only if its input history is still current. */
export async function saveTurn(
  path: string,
  turn: AssistantSession,
  previousLength: number,
  signal?: AbortSignal,
  known: readonly string[] = [],
) {
  const updated = cleanSession(turn, known);
  return writeHistory(path, signal, (db, rows) => {
    const fresh = rows.map((session) => cleanSession(session, known));
    const previous = fresh.find((chat) => chat.id === updated.id);
    if (
      (previous?.messages.length ?? 0) !== previousLength ||
      (previous &&
        JSON.stringify(previous.messages) !==
          JSON.stringify(updated.messages.slice(0, previousLength))) ||
      (!previous && fresh.length >= LOCAL_CHAT_LIMIT)
    ) {
      return null;
    }
    // Existing messages are an immutable sync prefix. Compare and return
    // sanitized views, but append only the new, scrubbed turn to that prefix.
    const original = rows.find((chat) => chat.id === updated.id);
    putChat(
      db,
      original
        ? {
            ...updated,
            messages: [
              ...original.messages,
              ...updated.messages.slice(previousLength),
            ],
          }
        : updated,
    );
    return withParents(db, [
      updated,
      ...fresh.filter((chat) => chat.id !== updated.id),
    ]);
  });
}

async function writeHistory<T>(
  path: string,
  signal: AbortSignal | undefined,
  apply: (db: DatabaseSync, fresh: AssistantSession[]) => T,
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  await (await open(path, "a", 0o600)).close();
  signal?.throwIfAborted();
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000; BEGIN IMMEDIATE");
    db.exec(schema);
    const result = apply(db, list(db));
    if (result) db.exec("COMMIT");
    return result;
  } finally {
    db.close(); // also rolls back an uncommitted transaction
  }
}

export function cloudText(text: string) {
  return text.replaceAll("\0", "�").replace(/[\uD800-\uDFFF]/gu, "�");
}
function prefix(chat: AssistantSession, length: number) {
  return JSON.stringify(
    chat.messages.slice(0, length),
    (_key, value: unknown) =>
      typeof value === "string" ? cloudText(value) : value,
  );
}

// Turns are append-only. Keep the longer prefix, or preserve both offline branches.
export function mergeHistory(
  path: string,
  incoming: AssistantSession[],
  signal?: AbortSignal,
) {
  return writeHistory(path, signal, (db, local) => {
    const forks: { from: string; to: string }[] = [];
    const merged = new Map(local.map((chat) => [chat.id, chat]));
    const put = (chat: AssistantSession) => {
      merged.set(chat.id, putChat(db, chat));
    };
    for (const remote of incoming) {
      const here = merged.get(remote.id);
      if (here) {
        const common = Math.min(here.messages.length, remote.messages.length);
        if (prefix(here, common) !== prefix(remote, common)) {
          const id = randomUUID();
          db.prepare(
            "INSERT INTO chat_forks (copy_id, parent_id) VALUES (?, ?)",
          ).run(id, here.id);
          forks.push({ from: here.id, to: id });
          put({
            ...here,
            id,
            title: ("Offline copy · " + here.title).slice(0, 100),
          });
        } else {
          if (common < remote.messages.length) {
            put({
              ...here,
              messages: [...here.messages, ...remote.messages.slice(common)],
            });
          }
          continue;
        }
      }
      put(remote);
    }
    if (merged.size > 50) throw new RangeError("Chat limit");
    return { chats: [...merged.values()], forks };
  });
}
