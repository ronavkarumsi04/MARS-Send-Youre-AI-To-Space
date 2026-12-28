import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { loadConnectionFile } from "@mars/contracts/connection-file";
import { createProviderAdapter } from "@mars/providers";
import { findComponent } from "../src/gen-ui/parser";
import { chatDeltaFilter, redactChatText } from "../src/gen-ui/redaction";
import { acceptsAction } from "../src/gen-ui/registry";
import { buildGenUISystemPrompt } from "../src/gen-ui/systemPrompt";
import { actionText } from "../src/gen-ui/useGenUIActions";
import { openAccounts } from "../src/main/accounts";
import { createBridge } from "../src/main/bridge";
import { createIde } from "../src/main/ide";
import { createPatchHandoff } from "../src/main/patch-handoff";
import { RendererExportParamsSchema, ResultSchema } from "../src/main/protocol";
import { createSetupJournal } from "../src/main/setup-journal";
import { createDesktopTeamChat } from "../src/main/team-chat-connection";
import { createLoopbackTransport } from "../src/main/transport";
import { CATALOG, findExtension } from "../src/runtime/extension-catalog";
import { CatalogStatus, ExtensionAction } from "../src/runtime/extension-wire";
import {
  AssistantRequestSchema,
  AssistantSessionSchema,
} from "../src/shared/assistant";
import { bridgeFailure } from "../src/shared/methods";
import { cloudCall } from "./cloud-service";
import {
  seedVerificationExample,
  verificationCall,
  verificationRuntime,
} from "./verification-service";

const [channel, connectionFile, workspaceRoot, profile] = process.argv.slice(2);
const request = await Bun.stdin.json();

function journal() {
  if (!profile) throw new Error("Missing desktop profile");
  return createSetupJournal(join(profile, "setup-journal.json"), undefined, {
    endpoint: process.env.MARS_PILOT_DIAGNOSTICS_URL,
    appVersion: "0.0.5",
    platform: process.platform,
  });
}

async function complete(onDelta: (text: string) => void) {
  const parsed = AssistantRequestSchema.safeParse(request.turn);
  const chat = AssistantSessionSchema.pick({ messages: true }).parse({
    messages: request.messages,
  });
  if (!parsed.success) return { invalid: true };
  const turn = parsed.data;
  let text: string;
  if (turn.action === "interact") {
    const { action, messageIndex } = turn.interaction;
    const source = chat.messages[messageIndex];
    const card =
      source?.role === "assistant" &&
      findComponent(source.content, action.componentId);
    if (
      !card ||
      !acceptsAction(card, action) ||
      (action.event !== "selectRow" &&
        chat.messages.some(
          (message) =>
            message.role === "user" &&
            message.interaction?.messageIndex === messageIndex &&
            message.interaction.action.componentId === action.componentId,
        ))
    ) {
      return { invalid: true };
    }
    text = actionText(turn.interaction);
  } else if (turn.action === "send") {
    text = turn.text;
  } else return { invalid: true };
  if (
    chat.messages.reduce(
      (count, message) => count + message.content.length,
      text.length,
    ) > 120_000
  )
    return { contextLimit: true };
  if (redactChatText(text) !== text) return { sensitive: true };
  const target = request.provider;
  const adapter = createProviderAdapter(
    {
      id: target.id,
      kind: target.kind,
      baseUrl: target.baseUrl,
      apiKeyEnv: "MARS_TAURI_ASSISTANT_KEY",
    },
    {
      env: { MARS_TAURI_ASSISTANT_KEY: request.key },
      timeoutMs: 60_000,
      fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
    },
  );
  let reply = "";
  const onChunk = chatDeltaFilter(request.known, onDelta);
  for await (const event of adapter.stream(
    {
      messages: [
        {
          role: "system",
          content: `You are a coding assistant in a conversation, not an execution session. You cannot access files or run commands.\n${buildGenUISystemPrompt()}`,
        },
        ...chat.messages.map(({ role, content }) => ({
          role,
          content: redactChatText(content),
        })),
        { role: "user", content: text },
      ],
      maxTokens: 4096,
    },
    {
      id: target.defaultModel,
      providerId: target.id,
      model: target.defaultModel,
      capabilities: { tools: false, vision: false, contextWindow: 128_000 },
      pricing: { free: false },
    },
  )) {
    if (event.type === "text-delta") {
      const chunk = event.text.slice(0, 32_000 - reply.length);
      reply += chunk;
      onChunk(chunk);
    }
    if (reply.length >= 32_000) break;
  }
  onChunk("", true);
  return { text, reply: redactChatText(reply).slice(0, 32_000) };
}

async function call() {
  if (channel === "cloud") return cloudCall(request);
  if (
    channel === "verification" ||
    channel === "verification-runtime" ||
    channel === "verification-seed"
  ) {
    if (!profile || !workspaceRoot) throw new Error("Missing project");
    if (channel === "verification-seed")
      return seedVerificationExample(profile);
    if (channel === "verification-runtime")
      return verificationRuntime(request, profile, workspaceRoot);
    return verificationCall(request, profile, workspaceRoot);
  }
  if (channel === "ide") {
    if (!workspaceRoot || !profile)
      return { ok: false, error: "No local project is open." };
    const root = realpathSync(workspaceRoot);
    const abort = new AbortController();
    const stop = join(profile, "ide-stop");
    const checkStop = () => {
      if (existsSync(stop)) abort.abort();
    };
    const polling =
      request.action === "run" ? setInterval(checkStop, 25) : undefined;
    const { gitApproval, ...ideRequest } = request;
    let gitApprovalRequired: string | undefined;
    const ide = createIde({
      context: () => ({ root, signal: abort.signal }),
      confirmCommand: async (_command, _label, approval) => {
        if (approval && approval !== gitApproval) {
          gitApprovalRequired = approval;
          return false;
        }
        return !abort.signal.aborted;
      },
      copy: (value) => {
        const commands =
          process.platform === "darwin"
            ? [["/usr/bin/pbcopy"]]
            : process.platform === "win32"
              ? [["clip.exe"]]
              : [
                  ["wl-copy"],
                  ["xclip", "-selection", "clipboard"],
                  ["xsel", "--clipboard", "--input"],
                ];
        for (const command of commands) {
          try {
            if (
              Bun.spawnSync(command, {
                stdin: Buffer.from(value),
                stdout: "ignore",
                stderr: "ignore",
                timeout: 2000,
              }).success
            )
              return;
          } catch {}
        }
        throw new Error("The system clipboard is unavailable.");
      },
    });
    try {
      if (polling) checkStop();
      const result = await ide.call({
        ...ideRequest,
        workspace: createHash("sha256").update(root).digest("hex"),
      });
      return gitApprovalRequired ? { gitApprovalRequired } : result;
    } finally {
      clearInterval(polling);
      ide.dispose();
    }
  }
  if (channel === "extension-validate") {
    return ExtensionAction.safeParse(request).success;
  }
  if (channel === "extension-plan") {
    const action = ExtensionAction.parse(request.action);
    const status = CatalogStatus.parse(request.status);
    if (action.action === "list") {
      return CATALOG.map(
        ({ id, name, kind, version, description, permissions }) => ({
          id,
          name,
          kind,
          version,
          permissions,
          description: status.paused?.includes(id)
            ? `Paused for a security update. Choose Add to approve a protected copy. ${description}`
            : status.expired.includes(id)
              ? `Approval expired. Add again to renew. ${description}`
              : status.conflicts.includes(id)
                ? `Add again to review restoring customized instructions. ${description}`
                : description,
          installed: status.installed.includes(id),
          removable: status.removable?.includes(id) ?? false,
        }),
      );
    }
    const entry = findExtension(action.id);
    if (!entry) return null;
    if (action.action === "remove") {
      const removal = status.removal;
      if (!removal || removal.id !== entry.id) return null;
      const labels = (ids: string[]) =>
        ids.map((id) => findExtension(id)?.name ?? id).join(", ");
      const details =
        entry.kind === "mcp"
          ? [
              "This project will lose access to the tool. Any current approval is revoked. The bundled server and approval history stay; other projects are unchanged.",
            ]
          : [
              removal.archive.length
                ? `Archive for new tasks: ${labels(removal.archive)}.`
                : "",
              ...(
                ["shared", "customized", "pinned", "pre-existing"] as const
              ).map((reason) => {
                const keep = removal.keep.filter(
                  (item) => item.reason === reason,
                );
                if (!keep.length) return "";
                const explanation =
                  reason === "shared"
                    ? "also added separately or used by another kit"
                    : reason;
                return `Keep active (${explanation}): ${labels(keep.map((item) => item.name))}.`;
              }),
              "Skill history stays in this project. You can add the extension again.",
            ];
      return {
        message: [`Remove ${entry.name} from this project?`, ...details]
          .filter(Boolean)
          .join("\n\n"),
        operation: {
          action: "remove",
          id: entry.id,
          revision: removal.revision,
        },
      };
    }
    const customized = entry.assets
      .map((asset) => asset.file.replace(/\.md$/, ""))
      .filter((name) => status.conflicts.includes(name));
    if (
      (customized.length || status.conflicts.includes(entry.id)) &&
      !status.revision
    )
      return null;
    if (status.conflicts.includes(entry.id) && !customized.length) return null;
    const message = [
      customized.length
        ? `Restore bundled instructions for ${entry.name}?`
        : `Add ${entry.name} to this project?`,
      entry.description,
      `Bundled with MARS · v${entry.version}`,
      ...entry.permissions,
      entry.kind === "mcp"
        ? "Approval lasts 30 days. Add again after expiry to renew."
        : customized.length
          ? `Only these customized instructions will be replaced with their bundled versions: ${customized.join(", ")}. Previous content stays in skill version history.`
          : "Adding restores archived skills to the bundled version and keeps prior content in version history. Customized active skills require separate confirmation.",
    ]
      .filter(Boolean)
      .join("\n\n");
    return {
      message,
      operation: customized.length
        ? { action: "restore", id: entry.id, revision: status.revision }
        : action,
    };
  }
  if (channel === "login") {
    if (!profile) throw new Error("Missing desktop profile");
    const accounts = await openAccounts(join(profile, "local-account"));
    if (request.action === "create" && accounts.enrolled)
      return { error: "This profile already has a local account." };
    const result = await accounts.submit(request);
    return typeof result === "string"
      ? { error: result }
      : { name: result.name };
  }
  if (channel === "setup") {
    const setup = journal();
    await setup.mark("opened");
    return setup.snapshot();
  }
  if (channel === "pilot") return journal().pilot.request(request);
  if (channel === "setup-replied") {
    const setup = journal();
    await setup.mark("key_connected");
    await setup.mark("first_chat_reply");
    return null;
  }
  if (channel === "setup-provider-error") {
    await journal().count("unavailable");
    return null;
  }
  if (channel === "team") {
    if (request.method === "team.search") {
      const query = request.params?.query;
      if (typeof query === "string") {
        const normalized = query.trim().toLowerCase().length;
        if (normalized < 1 || normalized > 200)
          return { ok: false, code: "invalid" };
      }
    }
    const team = createDesktopTeamChat(process.env, () =>
      workspaceRoot ? [workspaceRoot] : [],
    );
    // Each request runs in a fresh process; only bootstrap sets the server viewer.
    if (request.method !== "team.state") {
      const state = await team.call("team.state", {});
      if (!state.ok) return state;
    }
    return team.call(request.method, request.params);
  }
  if (channel === "patch-validate")
    return RendererExportParamsSchema.safeParse(request).success;
  const connection = await loadConnectionFile(connectionFile ?? "");
  if (!connection.ok)
    return channel === "patch"
      ? { status: "blocked", reason: "The Workbench is not connected." }
      : bridgeFailure("not_connected");
  const bridge = createBridge({
    connectionScope: connection.connection.scope,
    transport: createLoopbackTransport(connection.connection),
  });
  if (channel === "cloud-tasks") {
    const response = await bridge.call("tasks.list", {
      include_session_metadata: true,
    });
    if (!response.ok) return null;
    return ResultSchema["tasks.list"]
      .parse(response.result)
      .filter((t) => t.created_by_kind !== "bot" && !t.provenance)
      .map((t) => ({
        id: createHash("sha256").update(t.task_id).digest("hex"),
        title: t.title == null ? undefined : redactChatText(t.title),
        request: redactChatText(t.request),
        status: t.status,
        revision: t.revision,
      }));
  }
  if (channel === "patch") {
    return createPatchHandoff(
      () => bridge,
      async () => request.destination,
    )(request.params);
  }
  return bridge.call(request.method, request.params);
}

if (channel === "assistant-complete") {
  const write = (frame: object) =>
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  const result = await complete((delta) => write({ delta }));
  write({ result });
} else {
  process.stdout.write(JSON.stringify(await call()));
}
