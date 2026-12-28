import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CHAT_UI_MOLD,
  PROTECTED_CHAT_UI_SURFACES,
  type Task,
} from "@mars/contracts";
import { loadModelRegistry } from "@mars/providers";
import {
  type ChatUiMoldToolResult,
  openRuntimeSession,
  type RuntimeChatUiMold,
  type RuntimeSession,
  type RuntimeSessionOptions,
} from "./index";

const toolNames = [
  "mars_get_chat_ui_mold",
  "mars_mold_chat_ui",
  "mars_reset_chat_ui_mold",
];

function response(delta: object, finishReason = "stop") {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify(
      {
        choices: [{ delta: {}, finish_reason: finishReason }],
        usage: { prompt_tokens: 50, completion_tokens: 12 },
      },
    )}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function fixture(
  run: (
    open: (
      options: Pick<RuntimeSessionOptions, "modelId" | "chatUiMold" | "fetch">,
    ) => Promise<RuntimeSession>,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "mars-chat-ui-tool-"));
  const sessions: RuntimeSession[] = [];
  try {
    const cwd = join(root, "workspace");
    const home = join(root, "home");
    await mkdir(cwd);
    await mkdir(join(home, ".mars"), { recursive: true });
    await writeFile(
      join(home, ".mars", "models.json"),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: "fixture",
            kind: "openai-compatible",
            baseUrl: "https://fixture.invalid/v1",
            apiKeyEnv: "MARS_FIXTURE_KEY",
          },
        ],
        models: [true, false].map((tools) => ({
          id: tools ? "fixture/tools" : "fixture/text",
          providerId: "fixture",
          model: "stub",
          capabilities: { tools, vision: false, contextWindow: 400_000 },
          pricing: { free: true },
        })),
        routes: { default: ["fixture/tools"] },
      }),
    );
    const env = { MARS_FIXTURE_KEY: "dummy-not-real" };
    const registry = await loadModelRegistry({ cwd, home, env });
    await run(async (options) => {
      const id = crypto.randomUUID();
      const task: Task = {
        schema_version: 1,
        task_id: id,
        session_id: id,
        scope: { owner_id: "fixture", project_id: "fixture" },
        revision: 0,
        request: "Make the chat compact.",
        acceptance_criteria: ["Chat is compact"],
        budget: {
          max_tokens: 400_000,
          max_usd: 0,
          max_duration_ms: 60_000,
          max_depth: 0,
          max_concurrency: 1,
        },
        status: "pending",
        specialist_revision: null,
        artifacts: [],
      };
      const unavailable = async () => {
        throw new Error("Workspace tools are disabled in this test.");
      };
      const session = await openRuntimeSession({
        task,
        cwd,
        stateDir: join(root, "state"),
        registry,
        env,
        approvals: { read: false, write: false, execute: false },
        tools: {
          read: unavailable,
          write: unavailable,
          execute: unavailable,
          stop: async () => {},
        },
        ...options,
      });
      sessions.push(session);
      return session;
    });
  } finally {
    for (const session of sessions) await session.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

const result: ChatUiMoldToolResult = {
  scope_kind: "session",
  scope_id: "session-1",
  state: DEFAULT_CHAT_UI_MOLD,
  preset: "default",
  is_default: true,
  can_undo: false,
  revision: 0,
  protected_surfaces: PROTECTED_CHAT_UI_SURFACES,
};

test("runtime advertises typed mold tools and dispatches only validated requests", async () => {
  await fixture(async (open) => {
    const actions: unknown[] = [];
    const patch = {
      scope: "bot_chat",
      preset: "compact",
      layout: { message_width: "wide" },
    } as const;
    const calls = [
      ["mars_get_chat_ui_mold", {}],
      ["mars_mold_chat_ui", patch],
      ["mars_reset_chat_ui_mold", { mode: "undo", scope: "bot_chat" }],
      ["mars_reset_chat_ui_mold", { mode: "reset" }],
      [
        "mars_mold_chat_ui",
        {
          controls: [
            {
              id: "hide",
              label: "Hide",
              action: "toggle_panel",
              target: "check_results",
            },
          ],
        },
      ],
      ["mars_mold_chat_ui", { layout: { selector: ".chat" } }],
      ["mars_reset_chat_ui_mold", { mode: "redo" }],
    ] as const;
    let turn = 0;
    let responseBody: unknown;
    const session = await open({
      chatUiMold: {
        async get(scope) {
          actions.push(["get", scope]);
          return result;
        },
        async apply(input) {
          actions.push(["apply", input]);
          return result;
        },
        async undo(scope) {
          actions.push(["undo", scope]);
          return result;
        },
        async reset(scope) {
          actions.push(["reset", scope]);
          return result;
        },
      },
      async fetch(_url, init) {
        const body = JSON.parse(String(init?.body));
        if (turn === 0) {
          expect(
            body.tools.map(
              (entry: { function: { name: string } }) => entry.function.name,
            ),
          ).toEqual(toolNames);
          const mold = body.tools[1].function;
          expect(mold.description).toContain(
            "Keep the default Devin Next look unless the user asks",
          );
          expect(mold.description).toContain(
            "approvals, permission prompts, or check results",
          );
          expect(mold.parameters.properties.layout).toMatchObject({
            type: "object",
          });
          expect(mold.description).toContain("mars_get_chat_ui_mold");
        } else if (turn === 1) {
          responseBody = JSON.parse(
            body.messages.find(
              (entry: { role: string }) => entry.role === "tool",
            ).content,
          );
        }
        const call = calls[turn++];
        if (!call) return response({ content: "Done." });
        return response(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${turn}`,
                type: "function",
                function: { name: call[0], arguments: JSON.stringify(call[1]) },
              },
            ],
          },
          "tool_calls",
        );
      },
    });
    expect(await session.run("Make the chat compact.")).toMatchObject({
      status: "completed",
    });
    expect(responseBody).toMatchObject({
      ...result,
      patch_guide: {
        layout: expect.stringContaining("message_width=standard/wide/full"),
      },
    });
    expect(turn).toBe(calls.length + 1);
    expect(actions).toEqual([
      ["get", undefined],
      ["apply", patch],
      ["undo", "bot_chat"],
      ["reset", undefined],
    ]);
  });
});

test("chat UI mold tools require both a runtime binding and a tool-capable model", async () => {
  await fixture(async (open) => {
    const mold: RuntimeChatUiMold = {
      get: async () => result,
      apply: async () => result,
      undo: async () => result,
      reset: async () => result,
    };
    const requests: unknown[] = [];
    const fetch: NonNullable<RuntimeSessionOptions["fetch"]> = async (
      _url,
      init,
    ) => {
      requests.push(JSON.parse(String(init?.body)).tools ?? []);
      return response({ content: "Done." });
    };
    for (const options of [
      { modelId: "fixture/tools", fetch },
      { modelId: "fixture/text", chatUiMold: mold, fetch },
    ]) {
      const session = await open(options);
      expect(await session.run("Hello.")).toMatchObject({
        status: "completed",
      });
    }
    expect(requests).toEqual([[], []]);
  });
});
