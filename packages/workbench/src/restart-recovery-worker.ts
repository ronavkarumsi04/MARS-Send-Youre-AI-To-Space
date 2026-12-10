import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openRuntimeSession } from "@mars/execution";
import { loadModelRegistry } from "@mars/providers";
import type { Approvals } from "./protocol";
import { createWorkbenchService } from "./service";

export type Gate = "initializing" | "before-turn" | "model" | "resumed";
export type WorkerMessage =
  | { gate: "ready" }
  | { gate: "initializing" }
  | { gate: "before-turn" }
  | {
      gate: "model";
      approvals: Approvals;
      users: string[];
      tools: string[];
      journal: string;
      session: string;
    };

const emit = (message: WorkerMessage) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

async function run(base: string, gate: Gate) {
  const source = join(base, "source");
  await mkdir(join(base, ".mars"), { recursive: true });
  await writeFile(
    join(base, ".mars", "models.json"),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "fixture",
          kind: "openai-compatible",
          baseUrl: "https://fixture.invalid/v1",
          apiKeyEnv: "FIXTURE_KEY",
        },
      ],
      models: [
        {
          id: "fixture/free",
          providerId: "fixture",
          model: "stub",
          capabilities: { tools: true, vision: false, contextWindow: 32000 },
          pricing: { free: true },
        },
      ],
      routes: { default: ["fixture/free"] },
    }),
  );
  const service = await createWorkbenchService({
    sourceRoot: source,
    stateRoot: join(base, "state"),
    scope: { owner_id: "restart-owner", project_id: "restart-project" },
    port: 0,
    registry: await loadModelRegistry({
      cwd: source,
      home: base,
      env: { FIXTURE_KEY: "fixture-not-a-secret" },
    }),
    conventions: {
      commands: {
        expand: () => {
          const prompt =
            gate === "resumed"
              ? "Changed instruction."
              : "Expanded instruction.";
          return {
            name: "fixture",
            prompt,
            command: {
              name: "fixture",
              body: prompt,
              path: ".mars/commands/fixture.md",
              source: ".mars/commands",
              unsupported: [],
            },
          };
        },
      },
    },
    async runtimeFactory(options) {
      if (gate === "initializing") {
        emit({ gate });
        return new Promise<never>(() => {});
      }
      const runtime = await openRuntimeSession({
        ...options,
        async fetch(_url, init) {
          const body = JSON.parse(String(init?.body)) as {
            messages: {
              role: string;
              content: string | { type: string; text?: string }[];
            }[];
            tools?: { function: { name: string } }[];
          };
          emit({
            gate: "model",
            approvals: options.approvals,
            users: body.messages
              .filter(({ role }) => role === "user")
              .map(({ content }) =>
                typeof content === "string"
                  ? content
                  : content.map(({ text }) => text ?? "").join(""),
              )
              .map((text) =>
                text.replace(
                  /^<system-reminder>\n[\s\S]*?<\/system-reminder>/,
                  "",
                ),
              ),
            tools: body.tools?.map(({ function: fn }) => fn.name) ?? [],
            journal: runtime.journalPath,
            session: runtime.sessionId,
          });
          return new Promise<never>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) reject(signal.reason);
            else
              signal?.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
          });
        },
      });
      if (gate !== "before-turn") return runtime;
      return {
        ...runtime,
        run() {
          emit({ gate });
          return new Promise<never>(() => {});
        },
      };
    },
  });
  emit({ gate: "ready" });
  for await (const _ of process.stdin) break;
  await service.close();
}

if (import.meta.main) {
  const [, , base, gate] = process.argv;
  if (!base || !gate) throw new Error("Expected fixture directory and gate");
  await run(base, gate as Gate);
}
