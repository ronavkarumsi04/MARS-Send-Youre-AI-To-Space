import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAssistant } from "../src/main/assistant";
import {
  mergeHistory,
  readHistory,
  saveTurn,
} from "../src/main/assistant-history";
import { openCloud } from "../src/main/cloud";
import {
  type AssistantSession,
  AssistantSessionSchema,
} from "../src/shared/assistant";

const project = "fixture";
const workspace = createHash("sha256").update(project).digest("hex");
const turn = (content: string): AssistantSession["messages"] => [
  { role: "user", content },
  { role: "assistant", content: "Answer" },
];

let root: string;
let path: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mars-forks-"));
  path = join(root, "assistant-history", `${workspace}.sqlite`);
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("following up on redacted legacy assistant history keeps the append-only prefix", async () => {
  const remote = {
    id: randomUUID(),
    title: "Shared",
    messages: turn("token=old-canary"),
  };
  await mergeHistory(path, [remote]);
  const [session] = await readHistory(path);
  if (!session) throw new Error("missing chat");
  const saved = await saveTurn(
    path,
    { ...session, messages: [...session.messages, ...turn("Follow up")] },
    2,
  );
  expect(JSON.stringify(saved)).not.toContain("old-canary");
  expect((await mergeHistory(path, [remote])).forks).toEqual([]);
  expect((await readHistory(path))[0]?.messages).toHaveLength(4);
});

test("assistant reloads the exact pair and resumes either branch independently", async () => {
  const assistant = () =>
    createAssistant({
      directory: join(root, "assistant-history"),
      context: () => ({ workspace: project, key: "fixture-only" }),
      complete: async () => "Answer",
    });
  const id = randomUUID();
  const local = {
    id,
    title: "Shared",
    messages: [...turn("Start"), ...turn("Local")],
  };
  const remote = { ...local, messages: [...turn("Start"), ...turn("Remote")] };
  const unrelated = {
    ...local,
    id: randomUUID(),
    title: "Offline copy · Shared",
  };
  await saveTurn(path, local, 0);
  await saveTurn(path, unrelated, 0);
  const { forks } = await mergeHistory(path, [remote]);
  const copyId = forks[0]?.to;
  if (!copyId) throw new Error("Expected a new branch");
  expect((await mergeHistory(path, [remote])).forks).toEqual([]);

  const copy = { ...unrelated, id: copyId, forkedFrom: id };
  const loaded = await assistant().call({ action: "load" });
  if (!loaded.ok) throw new Error(loaded.error);
  expect(loaded.sessions).toHaveLength(3);
  expect(loaded.sessions).toEqual(
    expect.arrayContaining([copy, remote, unrelated]),
  );

  for (const branch of [copy, remote]) {
    const text = branch.id === copyId ? "Continue local" : "Continue remote";
    const sent = await assistant().call({
      action: "send",
      workspace,
      id: branch.id,
      seenMessages: branch.messages.length,
      text,
      consent: true,
    });
    if (!sent.ok) throw new Error(sent.error);
    branch.messages = [...branch.messages, ...turn(text)];
    expect(sent.sessions[0]).toEqual(branch);
  }
  const restarted = await assistant().call({ action: "load" });
  expect(restarted.ok && restarted.sessions).toEqual([remote, copy, unrelated]);
});

test("a chats-only database survives upgrade, downgrade and another upgrade", async () => {
  const file = join(root, "legacy.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "CREATE TABLE chats (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL)",
    );
    const legacySave = (chat: AssistantSession) =>
      db
        .prepare("INSERT OR REPLACE INTO chats (id, data) VALUES (?, ?)")
        .run(chat.id, JSON.stringify(chat));
    const legacyLoad = () =>
      db
        .prepare("SELECT data FROM chats ORDER BY seq DESC")
        .all()
        .map((row) =>
          AssistantSessionSchema.parse(JSON.parse(String(row.data))),
        );

    const local = { id: randomUUID(), title: "Chat", messages: turn("Local") };
    const other = { ...local, id: randomUUID(), messages: turn("Unrelated") };
    legacySave(other);
    legacySave(local);
    expect(await readHistory(file)).toEqual([local, other]);

    const remote = { ...local, messages: turn("Remote") };
    const { forks } = await mergeHistory(file, [remote]);
    const id = forks[0]?.to;
    if (!id) throw new Error("Expected a fork");
    const copy = { ...local, id, title: "Offline copy · Chat" };
    expect(legacyLoad()).toEqual([remote, copy, other]);

    const continued = {
      ...copy,
      messages: [...copy.messages, ...turn("Older client")],
    };
    legacySave(continued);
    const linked = { ...continued, forkedFrom: local.id };
    expect(await readHistory(file)).toEqual([linked, remote, other]);
    const messages = [...linked.messages, ...turn("New client")];
    await saveTurn(file, { ...linked, messages }, linked.messages.length);
    expect(legacyLoad()).toEqual([{ ...continued, messages }, remote, other]);
    expect(await readHistory(file)).toEqual([
      { ...linked, messages },
      remote,
      other,
    ]);
  } finally {
    db.close();
  }
});

test("forking a copy retains both direct links, including after remote appends", async () => {
  const local = { id: randomUUID(), title: "Chat", messages: turn("Local") };
  await saveTurn(path, local, 0);
  const first = await mergeHistory(path, [
    { ...local, messages: turn("Remote") },
  ]);
  const parent = first.forks[0]?.to;
  if (!parent) throw new Error("Expected a fork");
  const updated = {
    ...local,
    id: parent,
    messages: [...local.messages, ...turn("Next")],
  };
  await mergeHistory(path, [updated]);
  expect((await readHistory(path))[0]).toMatchObject({
    forkedFrom: local.id,
    messages: updated.messages,
  });
  const divergent = {
    ...updated,
    messages: [...local.messages, ...turn("Different")],
  };
  const second = await mergeHistory(path, [divergent]);
  const sessions = await readHistory(path);
  expect(sessions).toHaveLength(3);
  expect(sessions.find((s) => s.id === parent)).toEqual({
    ...divergent,
    forkedFrom: local.id,
  });
  expect(sessions.find((s) => s.id === second.forks[0]?.to)).toMatchObject({
    forkedFrom: parent,
    messages: updated.messages,
  });
});

test("an over-limit merge rolls back both the fork and its link", async () => {
  const local = { id: randomUUID(), title: "Chat", messages: turn("Local") };
  await saveTurn(path, local, 0);
  await expect(
    mergeHistory(path, [
      { ...local, messages: turn("Remote") },
      ...Array.from({ length: 49 }, () => ({ ...local, id: randomUUID() })),
    ]),
  ).rejects.toThrow("Chat limit");
  expect(await readHistory(path)).toEqual([local]);
  const db = new DatabaseSync(path);
  try {
    expect(db.prepare("SELECT * FROM chat_forks").all()).toEqual([]);
  } finally {
    db.close();
  }
});

test("sync keeps links local, rejects injected links and preserves v1 chat fields", async () => {
  const local = { id: randomUUID(), title: "Chat", messages: turn("Local") };
  await saveTurn(path, local, 0);
  const email = "user@example.test";
  let incoming: AssistantSession = { ...local, messages: turn("Remote") };
  const uploads: AssistantSession[][] = [];
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/auth/v1/otp":
          return Response.json({});
        case "/auth/v1/verify":
          return Response.json({
            user: { id: randomUUID(), email },
            access_token: "fixture",
            refresh_token: "fixture",
            expires_in: 3600,
          });
        case "/rest/v1/mars_sessions":
          return Response.json([
            {
              revision: uploads.length + 1,
              payload: { version: 1, chats: [incoming], tasks: [] },
            },
          ]);
        case "/rest/v1/rpc/mars_save": {
          const body = (await request.json()) as {
            snapshot: { chats: AssistantSession[] };
          };
          uploads.push(body.snapshot.chats);
          return Response.json(true);
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const sync = await openCloud({
      directory: root,
      origin: gateway.url.origin,
      publishableKey: "test",
      workspace: () => ({ workspace: project }),
      tasks: async () => [],
    });
    await sync({ action: "email", email });
    const result = await sync({ action: "verify", code: "123456", workspace });
    const copyId = result.forks?.[0]?.to;
    if (!copyId) throw new Error("Expected sync to fork");
    const copy = { ...local, id: copyId, title: "Offline copy · Chat" };
    expect(uploads[0]).toHaveLength(2);
    expect(uploads[0]).toEqual(expect.arrayContaining([incoming, copy]));
    const history = await readHistory(path);
    expect(history).toContainEqual({ ...copy, forkedFrom: local.id });
    incoming = { ...incoming, id: randomUUID(), forkedFrom: local.id };
    expect((await sync({ action: "sync" })).message).toContain(
      "Could not sync",
    );
    expect(await readHistory(path)).toEqual(history);
    expect(uploads).toHaveLength(1);
  } finally {
    gateway.stop(true);
  }
});
