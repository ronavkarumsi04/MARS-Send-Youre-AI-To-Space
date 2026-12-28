import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Task } from "@mars/contracts";
import { z } from "zod";
import { AssistantSessionSchema } from "../shared/assistant";
import {
  type CloudHistoryAction,
  type CloudProvider,
  type CloudState,
  type CloudTask,
  providers,
} from "../shared/cloud";
import { mergeHistory } from "./assistant-history";
import { cloudText } from "./cloud-chat";
import { browserCode } from "./cloud-oauth";
import { detectApiKeyInText } from "./model-key";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const requestSchema = z.union([
  z
    .object({
      action: z.literal("oauth"),
      provider: z.enum(providers),
      workspace: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({
      action: z.enum([
        "status",
        "disconnect",
        "sync",
        "cancelOAuth",
        "deleteHistory",
        "resume",
      ]),
    })
    .strict(),
  z
    .object({
      action: z.literal("email"),
      email: z.string().trim().email().max(254),
    })
    .strict(),
  z
    .object({
      action: z.literal("verify"),
      code: z.string().regex(/^\d{6,10}$/),
      workspace: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
]);
const generationSchema = z.number().int().nonnegative();
const generations = z.array(z.object({ generation: generationSchema })).max(1);
const generationPath = "/rest/v1/mars_sessions?select=generation";
const deletePath = "/rest/v1/rpc/mars_delete_history";
const bindingSchema = z
  .object({
    origin: z.string(),
    owner: z.string().uuid(),
    workspace: z.string().regex(/^[a-f0-9]{64}$/),
    // Missing on pre-deletion installs (generation zero); null means paused.
    generation: generationSchema.nullable().optional(),
    encrypted: z.string().optional(),
  })
  .strict();
const tokenSchema = z.object({
  user: z.object({ id: z.string().uuid(), email: z.string().email() }),
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});
const taskSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    title: z.string().max(100),
    request: z.string().max(32000),
    status: z.string().max(64),
    revision: z.number().int().nonnegative(),
  })
  .strict();
const snapshot = z
  .object({
    version: z.literal(1),
    chats: z
      .array(
        AssistantSessionSchema.refine(
          (chat) =>
            chat.messages.length > 0 &&
            chat.messages.length % 2 === 0 &&
            chat.messages.every(
              (m, i) => m.role === (i % 2 ? "assistant" : "user"),
            ),
        ),
      )
      .max(50),
    tasks: z.array(taskSchema).max(200),
  })
  .strict()
  .refine(({ chats, tasks }) =>
    [chats, tasks].every(
      (rows) => new Set(rows.map((r) => r.id)).size === rows.length,
    ),
  );
const rows = z
  .array(
    z
      .object({
        revision: z.number().int().positive(),
        generation: generationSchema.default(0),
        payload: snapshot.nullable(),
      })
      .refine((row) => row.payload !== null || row.generation > 0),
  )
  .max(1);

type Options = {
  directory: string;
  origin: string;
  publishableKey: string;
  workspace: () => {
    workspace: string;
    signal?: AbortSignal;
    privateValues?: readonly string[];
  };
  tasks: () => Promise<Task[] | undefined>;
  confirmHistory?: (
    action: CloudHistoryAction,
    email: string,
    project: string,
  ) => Promise<boolean>;
  oauth?: {
    providers: CloudProvider[];
    open: (url: string) => Promise<void>;
    confirm: (email: string, project: string) => Promise<boolean>;
  };
  cipher?:
    | {
        encryptString(value: string): Buffer;
        decryptString(value: Buffer): string;
      }
    | undefined;
};

class Problem extends Error {}

export function serializeSnapshot(payload: z.infer<typeof snapshot>) {
  return JSON.stringify(payload, (_name, value: unknown) => {
    if (typeof value === "string" && detectApiKeyInText(value))
      throw new Problem("Sync paused: history text looks like a provider key.");
    // JSONB cannot store null characters or unpaired surrogates (e.g. a sliced title).
    return typeof value === "string" ? cloudText(value) : value;
  });
}

export async function openCloud(options: Options) {
  const { directory, origin, cipher } = options;
  const file = join(directory, "cloud-account.json");
  let binding: z.infer<typeof bindingSchema> | undefined;
  try {
    binding = bindingSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (binding && binding.origin !== origin)
    throw new Error("Cloud service changed");
  let refresh: string | undefined;
  if (cipher && binding?.encrypted) {
    try {
      refresh = cipher.decryptString(Buffer.from(binding.encrypted, "base64"));
    } catch {}
  }
  let cached: z.infer<typeof rows>[number] | undefined;
  let identity = "";
  let access: string | undefined;
  let expires = 0;
  let pendingEmail: string | undefined;
  let signIn: AbortController | undefined;
  let busy = false;
  let remoteTasks: CloudTask[] = [];
  let message = "";
  function state(): CloudState {
    if (pendingEmail)
      return {
        phase: "code",
        message: message || "Enter the code sent to " + pendingEmail + ".",
      };
    if (!refresh)
      return {
        phase: "off",
        providers: options.oauth?.providers ?? [],
        message: message || "Sync is off.",
      };
    if (hash(options.workspace().workspace) !== binding?.workspace)
      return {
        phase: "other",
        message: "Switch to the linked project to sync.",
      };
    const paused = binding.generation === null;
    const status =
      message || (paused ? "Sync is paused on this device." : "Ready to sync.");
    return {
      phase: paused ? "paused" : "connected",
      message: identity ? `${identity} · ${status}` : status,
      ...(paused ? {} : { tasks: remoteTasks }),
    };
  }
  async function persist(next: z.infer<typeof bindingSchema>) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = file + "." + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      await rename(temp, file);
      binding = next;
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }
  async function api(path: string, body?: unknown, token?: string) {
    const response = await fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        apikey: options.publishableKey,
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      if (response.status === 429)
        throw new Problem("Too many requests. Wait a minute and retry.");
      if (
        (path === generationPath || path === deletePath) &&
        [400, 404].includes(response.status)
      )
        throw new Problem(
          "The cloud service needs an update to support history removal.",
        );
      if (
        path === "/auth/v1/token?grant_type=refresh_token" &&
        [400, 401, 403].includes(response.status)
      ) {
        await disconnect();
        throw new Problem("Sign in with a new code to resume sync.");
      }
      if (path === "/auth/v1/verify")
        throw new Problem(
          "Invalid or expired code. Retry or request a new code.",
        );
      if (response.status === 401) expires = 0;
      throw new Error("Cloud unavailable");
    }
    return response.json();
  }
  async function disconnect() {
    if (binding) await persist({ ...binding, encrypted: undefined });
    refresh = access = pendingEmail = undefined;
    remoteTasks = [];
    cached = undefined;
    identity = "";
    message = "Sync is off. Existing copies have not been deleted.";
  }
  async function accept(data: unknown, workspace: string) {
    const session = tokenSchema.parse(data);
    if (
      binding &&
      (binding.owner !== session.user.id || binding.workspace !== workspace)
    )
      throw new Problem(
        "This profile is linked to another identity or project. Use the original pair or a separate local account.",
      );
    if (
      pendingEmail &&
      session.user.email.toLowerCase() !== pendingEmail.toLowerCase()
    )
      throw new Problem("Email did not match.");
    await persist({
      origin,
      owner: session.user.id,
      workspace,
      generation: binding?.generation,
      encrypted: cipher
        ?.encryptString(session.refresh_token)
        .toString("base64"),
    });
    identity = session.user.email;
    refresh = session.refresh_token;
    access = session.access_token;
    expires = Date.now() + session.expires_in * 1000 - 60000;
    pendingEmail = undefined;
    message = "";
  }
  function checkProject(workspace: string, signal?: AbortSignal) {
    if (signal?.aborted || workspace !== hash(options.workspace().workspace))
      throw new Problem("Project changed. Reopen Profile.");
  }
  async function socialLogin(provider: CloudProvider, workspace: string) {
    const { oauth } = options;
    if (!oauth?.providers.includes(provider))
      throw new Problem("This sign-in option is unavailable.");
    const context = options.workspace();
    checkProject(workspace, context.signal);
    signIn = new AbortController();
    const timeout = AbortSignal.timeout(180000);
    const signals = [signIn.signal];
    if (context.signal) signals.push(context.signal);
    const signal = AbortSignal.any(signals);
    try {
      const body = await browserCode(
        origin,
        provider,
        oauth.open,
        AbortSignal.any([signal, timeout]),
      ).catch((error: unknown) => {
        if (timeout.aborted)
          throw new Problem("Browser sign-in timed out. Try again.");
        throw error;
      });
      signal.throwIfAborted();
      checkProject(workspace, context.signal);
      const session = tokenSchema.parse(
        await api("/auth/v1/token?grant_type=pkce", body),
      );
      signal.throwIfAborted();
      checkProject(workspace, context.signal);
      if (!(await oauth.confirm(session.user.email, context.workspace)))
        throw new Problem("Sign-in cancelled.");
      signal.throwIfAborted();
      checkProject(workspace, context.signal);
      signIn = undefined;
      await accept(session, workspace);
    } catch (e) {
      if (e instanceof Problem) throw e;
      if (signal.aborted) throw new Problem("Sign-in cancelled.");
      throw new Problem(
        "Browser sign-in did not finish. Try again or use an email code.",
      );
    } finally {
      signIn = undefined;
    }
  }
  async function authorize(project: string) {
    if (!refresh || binding?.workspace !== project) return false;
    if (!access || Date.now() >= expires)
      await accept(
        await api("/auth/v1/token?grant_type=refresh_token", {
          refresh_token: refresh,
        }),
        project,
      );
    return true;
  }
  async function setGeneration(generation: number | null) {
    if (!binding) throw new Error("Missing cloud account");
    cached = undefined;
    remoteTasks = [];
    await persist({ ...binding, generation });
  }
  async function changeHistory(
    action: CloudHistoryAction,
    forks: NonNullable<CloudState["forks"]>,
  ) {
    const context = options.workspace();
    const project = hash(context.workspace);
    if (action === "resume" && binding?.generation !== null) return;
    if (!(await authorize(project))) return;
    // Bind confirmation to this generation, even if another device deletes during the dialog.
    const [row] = generations.parse(
      await api(generationPath, undefined, access),
    );
    const generation = row?.generation ?? 0;
    checkProject(project, context.signal);
    if (
      !(await options.confirmHistory?.(action, identity, context.workspace))
    ) {
      message =
        action === "resume" ? "Sync remains paused." : "Removal cancelled.";
      return;
    }
    checkProject(project, context.signal);
    if (action === "resume") {
      await setGeneration(generation);
      checkProject(project, context.signal);
      await sync(forks);
      return;
    }
    // Stay paused even if the service commits the deletion but its reply is lost.
    await setGeneration(null);
    checkProject(project, context.signal);
    const removed = await api(
      deletePath,
      { expected_generation: generation },
      access,
    );
    if (removed !== true)
      throw new Problem(
        "Could not confirm removal. Sync is paused. Try again.",
      );
    message = "Cloud copy removed. Sync is paused. Local history is unchanged.";
  }
  async function sync(forks: NonNullable<CloudState["forks"]>) {
    const context = options.workspace();
    const project = hash(context.workspace);
    if (!binding || binding.generation === null || !(await authorize(project)))
      return;
    const generation = binding.generation ?? 0;
    const path = join(directory, "assistant-history", project + ".sqlite");
    for (let attempt = 0; attempt < 3; attempt++) {
      // Older services lack a generation column. Avoid downloading unchanged transcripts.
      const [changed] = rows.parse(
        await api(
          "/rest/v1/mars_sessions?select=*" +
            (cached ? "&revision=neq." + cached.revision : ""),
          undefined,
          access,
        ),
      );
      const row = changed ?? cached;
      if ((row?.generation ?? 0) !== generation) {
        await setGeneration(null);
        message =
          "Cloud history was removed. Sync is paused. Local history is unchanged.";
        return;
      }
      checkProject(project, context.signal);
      const tasks = await options.tasks();
      const localTasks: CloudTask[] = [];
      for (const t of tasks ?? []) {
        if (t.created_by_kind === "bot" || t.provenance) continue;
        localTasks.push({
          id: hash(t.task_id),
          title: (t.title ?? t.request).slice(0, 100),
          request: t.request,
          status: t.status,
          revision: t.revision,
        });
      }
      const taskMap = new Map(row?.payload?.tasks.map((t) => [t.id, t]));
      for (const task of localTasks) {
        if ((taskMap.get(task.id)?.revision ?? -1) < task.revision)
          taskMap.set(task.id, task);
      }
      const { chats, forks: moved } = await mergeHistory(
        path,
        row?.payload?.chats ?? [],
        context.signal,
        context.privateValues,
      );
      forks.push(...moved);
      const byId = (a: { id: string }, b: { id: string }) =>
        a.id.localeCompare(b.id);
      const parsed = snapshot.safeParse({
        version: 1,
        chats: chats.sort(byId),
        tasks: [...taskMap.values()].sort(byId),
      });
      if (!parsed.success)
        throw new Problem("Sync paused. Check the history limits.");
      const raw = serializeSnapshot(parsed.data);
      const payload = snapshot.parse(JSON.parse(raw));
      if (Buffer.byteLength(raw) > 8000000)
        throw new Problem("Sync paused: history exceeds 8 MB.");
      checkProject(project, context.signal);
      if (raw !== JSON.stringify(row?.payload)) {
        const saved = await api(
          "/rest/v1/rpc/mars_save",
          {
            expected: row?.revision ?? 0,
            snapshot: payload,
            ...(generation ? { expected_generation: generation } : {}),
          },
          access,
        );
        if (saved === false) {
          cached = undefined;
          continue;
        }
        if (saved !== true) throw new Error("Invalid response");
        cached = { revision: (row?.revision ?? 0) + 1, generation, payload };
      } else cached = row;
      remoteTasks = payload.tasks.filter(
        (t) => !localTasks.some((local) => local.id === t.id),
      );
      message =
        (tasks ? "Synced." : "Synced chats. Local tasks unavailable.") +
        (cipher ? "" : " Verify again after restarting MARS.");
      return;
    }
    throw new Problem("Another device is syncing. Try again shortly.");
  }
  return async (input: unknown): Promise<CloudState> => {
    const request = requestSchema.safeParse(input);
    if (!request.success)
      return { ...state(), message: "Check your email address or code." };
    const data = request.data;
    if (data.action === "status") return state();
    if (data.action === "cancelOAuth") {
      signIn?.abort();
      return state();
    }
    if (busy) return { ...state(), message: "Sync is busy. Please retry." };
    const forks: NonNullable<CloudState["forks"]> = [];
    busy = true;
    try {
      if (data.action === "disconnect") await disconnect();
      if (data.action === "oauth" && !refresh && !pendingEmail) {
        await socialLogin(data.provider, data.workspace);
        await sync(forks);
      }
      if (data.action === "email" && !refresh) {
        await api("/auth/v1/otp", { email: data.email, create_user: true });
        pendingEmail = data.email;
        message = "";
      }
      if (data.action === "verify" && pendingEmail) {
        if (data.workspace !== hash(options.workspace().workspace))
          throw new Problem("Project changed. Reopen Profile.");
        await accept(
          await api("/auth/v1/verify", {
            email: pendingEmail,
            token: data.code,
            type: "email",
          }),
          data.workspace,
        );
        await sync(forks);
      }
      if (data.action === "sync") await sync(forks);
      if (data.action === "deleteHistory" || data.action === "resume")
        await changeHistory(data.action, forks);
    } catch (e) {
      message =
        e instanceof Problem
          ? e.message
          : data.action === "deleteHistory"
            ? "Could not confirm removal. Check your connection and try again. Local history is unchanged."
            : e instanceof RangeError
              ? "Sync paused: combined history exceeds 50 chats."
              : "Could not sync. Check your connection and retry. Local chats and outposts are still available.";
    } finally {
      busy = false;
    }
    return { ...state(), forks };
  };
}
