import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { loadModelRegistry } from "@mars/providers";
import { createWorkbenchService } from "@mars/workbench";
import { z } from "zod";
import { isLocalDockerHost } from "../../../../packages/workspaces/src/docker-host";
import {
  type CatalogStatus,
  EXPIRED_PREFIX,
  ExtensionRequest,
  REPLY_PREFIX,
} from "./extension-wire";
import { projectExtensions } from "./extensions";

const DESKTOP_EXTRA_PROVIDERS = [
  {
    id: "openai",
    kind: "openai-compatible" as const,
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  {
    id: "anthropic",
    kind: "anthropic" as const,
    baseUrl: "https://api.anthropic.com",
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
  {
    id: "xai",
    kind: "openai-compatible" as const,
    baseUrl: "https://api.x.ai/v1",
    apiKeyEnv: "XAI_API_KEY",
  },
  {
    id: "deepseek",
    kind: "openai-compatible" as const,
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
  },
] as const;

const CustomProviderStartSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
    kind: z.enum(["openai-compatible", "anthropic"]),
    baseUrl: z.string().url().max(256),
    apiKeyEnv: z.string().regex(/^MARS_PROVIDER_[A-Z0-9_]{1,48}_API_KEY$/),
    defaultModel: z.string().min(1).max(160),
  })
  .strict();

const StartSchema = z
  .object({
    source: z.string().min(1),
    state: z.string().min(1),
    openRouterKey: z.string().max(512).optional(),
    providerKeys: z
      .record(z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/), z.string().max(512))
      .optional(),
    customProviders: z.array(CustomProviderStartSchema).max(20).optional(),
    image: z.string().min(1).optional(),
    checksFile: z.string().min(1).optional(),
    dockerPath: z.string().min(1).optional(),
    dockerHost: z
      .string()
      .min(1)
      .refine((host) => isLocalDockerHost(host))
      .optional(),
    verificationUnavailableReason: z.string().min(1).max(1024).optional(),
    verifiedExportsOnly: z.boolean().optional(),
  })
  .strict();

export function reportPackagingError(error: unknown) {
  if (process.env.MARS_PACKAGING_SMOKE !== "1" || !(error instanceof Error))
    return;
  // Even frame paths, error names and codes can contain provider-supplied text.
  const kind =
    error instanceof TypeError
      ? "TypeError"
      : error instanceof SyntaxError
        ? "SyntaxError"
        : error instanceof RangeError
          ? "RangeError"
          : "Error";
  const code = (error as NodeJS.ErrnoException).code;
  const allowed = [
    "ENOENT",
    "EACCES",
    "EPERM",
    "EADDRINUSE",
    "MODULE_NOT_FOUND",
    "ERR_MODULE_NOT_FOUND",
  ];
  process.stderr.write(
    `${kind}${code && allowed.includes(code) ? ` (${code})` : ""}\n`,
  );
}

async function serve(): Promise<void> {
  const input = createInterface({ input: process.stdin, terminal: false });
  let stop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
    input.once("close", resolve);
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    const line = await Promise.race([
      new Promise<string>((resolve) => input.once("line", resolve)),
      stopped,
    ]);
    if (line === undefined) return;
    const {
      source,
      state,
      openRouterKey,
      providerKeys,
      customProviders,
      image,
      checksFile,
      dockerPath,
      dockerHost,
      verificationUnavailableReason,
      verifiedExportsOnly,
    } = StartSchema.parse(JSON.parse(line));
    const scope = { owner_id: "local", project_id: basename(state) };
    const graphify = process.env.MARS_DESKTOP_GRAPHIFY_WRAPPER;
    const extensions = projectExtensions(source, state, scope, undefined, {
      onExpired(id) {
        process.stdout.write(`${EXPIRED_PREFIX}${id}\n`);
      },
    });
    const baseRegistry = await loadModelRegistry({
      cwd: source,
      trustProjectConfig: false,
      env: {
        MARS_HOME: join(state, "desktop-models"),
        ...providerKeys,
        ...(openRouterKey ? { OPENROUTER_API_KEY: openRouterKey } : {}),
      },
    });
    const configuredDesktopProviders = DESKTOP_EXTRA_PROVIDERS.filter(
      (provider) =>
        Boolean(providerKeys?.[provider.apiKeyEnv]) &&
        !baseRegistry.getProvider(provider.id),
    );
    const newCustomProviders = (customProviders ?? []).filter(
      (provider) => !baseRegistry.getProvider(provider.id),
    );
    const extraProviders = [
      ...configuredDesktopProviders,
      ...newCustomProviders.map((provider) => ({
        id: provider.id,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        apiKeyEnv: provider.apiKeyEnv,
      })),
    ];
    const registry =
      extraProviders.length > 0
        ? baseRegistry.extend({
            providers: extraProviders,
            models: newCustomProviders.map((provider) => ({
              id: `${provider.id}/${provider.defaultModel}`,
              providerId: provider.id,
              model: provider.defaultModel,
              capabilities: {
                tools: true,
                vision: false,
                contextWindow: 128_000,
              },
              pricing: { free: false },
            })),
          })
        : baseRegistry;
    const service = await createWorkbenchService({
      sourceRoot: source,
      ...(image ? { image } : {}),
      ...(checksFile ? { checksFile } : {}),
      ...(verificationUnavailableReason
        ? { verificationUnavailableReason }
        : {}),
      sandboxDockerPath: dockerPath ?? Bun.which("docker") ?? "/usr/bin/docker",
      ...(dockerHost ? { sandboxDockerHost: dockerHost } : {}),
      allowUnavailableSandbox: true,
      ...(verifiedExportsOnly !== undefined ? { verifiedExportsOnly } : {}),
      stateRoot: state,
      scope,
      ...(graphify && isAbsolute(graphify)
        ? { knowledgeGraph: { command: [graphify], osWrapper: true } }
        : { localTypeScriptGraph: process.platform === "linux" }),
      mcp: extensions.runtime,
      port: 0,
      registry,
    });
    // Operator-only control pipe, never exposed as model tools or loopback RPC.
    let pending: Promise<void> | undefined;
    const onCommand = (line: string) => {
      let command: z.infer<typeof ExtensionRequest>;
      try {
        command = ExtensionRequest.parse(JSON.parse(line));
      } catch {
        return;
      }
      const { token, request } = command;
      const reply = (status: CatalogStatus | null) => {
        process.stdout.write(
          `${REPLY_PREFIX}${JSON.stringify({ token, status })}\n`,
        );
      };
      if (pending) {
        reply(null);
        return;
      }
      const run = async (): Promise<CatalogStatus> => {
        const result: CatalogStatus = {
          installed: [],
          expired: [],
          conflicts: [],
        };
        switch (request.action) {
          case "list":
            return extensions.status();
          case "preview-remove":
            return {
              ...result,
              removal: await extensions.previewRemoval(request.id),
            };
          case "remove":
            await extensions.remove(request.id, request.revision);
            return result;
          default:
            await extensions.install(
              request.id,
              request.action === "restore" ? request.revision : undefined,
            );
            return { ...result, installed: [request.id] };
        }
      };
      pending = run()
        .then(reply, (error) => {
          reportPackagingError(error);
          reply(null);
        })
        .finally(() => {
          pending = undefined;
        });
    };
    input.on("line", onCommand);
    try {
      process.stdout.write("MARS_WORKBENCH_READY\n");
      await stopped;
    } finally {
      input.off("line", onCommand);
      await pending;
      await service.close();
    }
  } finally {
    input.close();
    process.stdin.destroy();
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}

if (import.meta.main) {
  try {
    await serve();
  } catch (error) {
    process.stderr.write("MARS could not start or stop its local workbench.\n");
    reportPackagingError(error);
    process.exitCode = 1;
  }
}
