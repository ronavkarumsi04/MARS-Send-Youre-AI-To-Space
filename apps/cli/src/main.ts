import type { ModelConfig, ProviderConfig } from "@mars/contracts";
import { parseArgs } from "./cli-args";
import { CliUsageError, cliErrorMessage, unknownCommand } from "./cli-errors";
import { helpOutput, isCommand } from "./cli-help";
import { MODELS_USAGE } from "./usage";

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new CliUsageError(`Missing required option --${name}.`);
  }
  return value;
}

async function runModels(args: string[]): Promise<void> {
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  const trustProjectConfig =
    options.includes("--trust-project") ||
    process.env.MARS_TRUST_PROJECT_CONFIG === "1";
  const commandArgs = options
    .filter((arg) => arg !== "--trust-project")
    .concat(args.slice(options.length));
  const subcommand = commandArgs[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    console.log(MODELS_USAGE);
    return;
  }
  async function openRegistry() {
    const { loadModelRegistry } = await import("@mars/providers");
    const registry = await loadModelRegistry({ trustProjectConfig });
    const clean = registry.outputRedactor();
    if (registry.ignoredProjectConfig) {
      console.error(
        `Ignoring untrusted project model config at ${clean(registry.ignoredProjectConfig)}; pass --trust-project or set MARS_TRUST_PROJECT_CONFIG=1 to load it.`,
      );
    }
    for (const notice of registry.notices) {
      console.error(`Notice: ${clean(notice)}`);
    }
    return { registry, clean };
  }
  if (subcommand === "list") {
    const { values } = parseArgs({
      args: commandArgs.slice(1),
      options: {
        free: { type: "boolean" },
        available: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    });
    const { registry, clean } = await openRegistry();
    const availableProviders = new Set(
      registry.available().map(({ id }) => id),
    );
    const models = registry.models.filter(
      (model) =>
        (!values.free || model.pricing.free) &&
        (!values.available || availableProviders.has(model.providerId)),
    );
    console.log(JSON.stringify(clean(models), null, 2));
    return;
  }
  if (subcommand === "providers") {
    parseArgs({ args: commandArgs.slice(1), options: {} });
    const { registry, clean } = await openRegistry();
    const providers = registry.providers.map((provider) => ({
      id: provider.id,
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      available: registry.unavailableReason(provider.id) === undefined,
      ...(provider.enabled === false ? { enabled: false } : {}),
      ...(provider.freeTier ? { freeTier: provider.freeTier } : {}),
      ...(provider.docsUrl ? { docsUrl: provider.docsUrl } : {}),
    }));
    console.log(JSON.stringify(clean(providers), null, 2));
    return;
  }
  if (subcommand === "add-provider") {
    const { values } = parseArgs({
      args: commandArgs.slice(1),
      options: {
        id: { type: "string" },
        "base-url": { type: "string" },
        kind: { type: "string" },
        "api-key-env": { type: "string" },
        force: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    });
    const provider: ProviderConfig = {
      id: requiredString(values.id, "id"),
      kind: values.kind === "anthropic" ? "anthropic" : "openai-compatible",
      baseUrl: requiredString(values["base-url"], "base-url"),
      ...(typeof values["api-key-env"] === "string"
        ? { apiKeyEnv: values["api-key-env"] }
        : {}),
    };
    if (
      values.kind !== undefined &&
      values.kind !== "anthropic" &&
      values.kind !== "openai-compatible"
    ) {
      throw new CliUsageError("--kind must be openai-compatible or anthropic.");
    }
    const url = URL.parse(provider.baseUrl);
    if (
      !url ||
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new CliUsageError(
        "--base-url must be an HTTP(S) URL without credentials.",
      );
    if (
      provider.apiKeyEnv !== undefined &&
      !/^[A-Za-z_]\w*(?:\.\w+)*$/.test(provider.apiKeyEnv) &&
      !Object.hasOwn(process.env, provider.apiKeyEnv)
    )
      throw new CliUsageError(
        "--api-key-env must name an environment variable, not the key itself.",
      );
    const { registry, clean } = await openRegistry();
    await registry.addProvider(provider, { force: values.force === true });
    console.log(
      JSON.stringify(
        clean({ added: provider.id, file: registry.userFilePath }),
        null,
        2,
      ),
    );
    return;
  }
  if (subcommand === "add") {
    const { values } = parseArgs({
      args: commandArgs.slice(1),
      options: {
        provider: { type: "string" },
        model: { type: "string" },
        id: { type: "string" },
        tools: { type: "boolean" },
        vision: { type: "boolean" },
        context: { type: "string" },
        free: { type: "boolean" },
        force: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    });
    const providerId = requiredString(values.provider, "provider");
    const upstreamModel = requiredString(values.model, "model");
    const contextWindow =
      values.context === undefined ? 8192 : Number(values.context);
    if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
      throw new CliUsageError("--context must be a positive integer.");
    }
    const model: ModelConfig = {
      id:
        typeof values.id === "string"
          ? requiredString(values.id, "id")
          : `${providerId}/${upstreamModel}`,
      providerId,
      model: upstreamModel,
      capabilities: {
        tools: values.tools === true,
        vision: values.vision === true,
        contextWindow,
      },
      pricing: { free: values.free === true },
    };
    const { registry, clean } = await openRegistry();
    await registry.addModel(model, { force: values.force === true });
    console.log(
      JSON.stringify(
        clean({ added: model.id, file: registry.userFilePath }),
        null,
        2,
      ),
    );
    return;
  }
  if (subcommand === "discover") {
    const { values, positionals } = parseArgs({
      args: commandArgs.slice(1),
      options: { save: { type: "boolean" } },
      strict: true,
      allowPositionals: true,
    });
    const providerId = positionals[0];
    if (!providerId || positionals.length !== 1)
      throw new CliUsageError(
        "mars models discover takes exactly one PROVIDER_ID.",
      );
    const { registry, clean } = await openRegistry();
    const { discoverModels } = await import("@mars/providers");
    const provider = registry.getProvider(providerId);
    if (!provider)
      throw new Error(`Provider "${providerId}" is not configured.`);
    const unavailable = registry.unavailableReason(providerId);
    if (unavailable)
      throw new Error(
        `Provider "${providerId}" is unavailable: ${unavailable}`,
      );
    const models = await discoverModels(provider);
    if (values.save) {
      const knownModels = new Set(registry.models.map(({ id }) => id));
      for (const model of models) {
        if (knownModels.has(model.id)) continue;
        await registry.addModel(model);
        knownModels.add(model.id);
      }
    }
    console.log(JSON.stringify(clean(models), null, 2));
    return;
  }
  if (subcommand === "test") {
    const { values, positionals } = parseArgs({
      args: commandArgs.slice(1),
      options: { prompt: { type: "string" } },
      strict: true,
      allowPositionals: true,
    });
    const modelId = positionals[0];
    if (!modelId || positionals.length !== 1)
      throw new CliUsageError("mars models test takes exactly one MODEL_ID.");
    const { registry, clean } = await openRegistry();
    const { ModelRouter } = await import("@mars/providers");
    const { DEFAULT_MODEL_REQUEST_TIMEOUT_MS } = await import(
      "@mars/execution"
    );
    const response = await new ModelRouter(registry, {
      adapterOptions: {
        timeoutMs:
          registry.getModel(modelId)?.requestTimeoutMs ??
          DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
      },
    }).complete(
      {
        messages: [
          {
            role: "user",
            content:
              typeof values.prompt === "string"
                ? values.prompt
                : "Reply with: MARS model test OK",
          },
        ],
      },
      { model: modelId },
    );
    console.log(JSON.stringify(clean(response), null, 2));
    return;
  }
  throw new CliUsageError(unknownCommand(subcommand, "models"));
}

/** Commands whose non-usage errors may carry paths or configuration, so they print this instead. */
const REDACTED_FAILURES = new Map<string | undefined, string>([
  [
    "base",
    "MARS Base could not start or stop safely. Check the hub URL, join token, and local roots. See mars base --help.",
  ],
  [
    "parallel",
    "MARS parallel could not start safely. Check the Git root, committed tree, free model IDs and provider availability. See mars parallel --help.",
  ],
  [
    "specialists",
    "MARS specialists evaluation could not complete safely. Check the held-out split, serving URL, model key variable and specialist registry state.",
  ],
  [
    "bench",
    "MARS bench could not complete safely. Check the suite, output directory, model registry entry and budget flags.",
  ],
  [
    "serve",
    "MARS workbench could not start or stop safely. Check the source, private state directory, port, optional pinned local image, and research model/search configuration.",
  ],
  [
    "team",
    "MARS team service could not complete the command safely. Check the state directory, port, identity option and repo mappings.",
  ],
]);

const command = process.argv[2];
const args = process.argv.slice(3);
try {
  const help = helpOutput(command, args);
  if (help !== undefined) console.log(help);
  else if (command === "doctor") {
    const doctorArgs = parseArgs({
      args,
      strict: true,
      options: {
        "team-state": { type: "string" },
        "agent-server": { type: "string" },
        "agent-server-key-env": { type: "string" },
        "agent-server-root": { type: "string" },
        "agent-server-allow-insecure-http": { type: "boolean" },
        vllm: { type: "string" },
        "vllm-allow-remote": { type: "boolean" },
        "vllm-api-key-env": { type: "string" },
      },
    }).values;
    const [
      { remoteWorkspaceDoctor },
      { omnirouteDoctorReport },
      { RESEARCH_SEARCH_PROVIDERS },
      { teamDoctorReport },
      { vllmDoctorReport },
      { probeExecution },
    ] = await Promise.all([
      import("@mars/workspaces-remote"),
      import("./omniroute"),
      import("./serve"),
      import("./team"),
      import("./vllm"),
      import("@mars/execution"),
    ]);
    const report = {
      product: "MARS - Send You're AI To Space",
      milestone: "0: source and integration baseline",
      runtime: {
        bun: Bun.version,
        platform: process.platform,
        arch: process.arch,
      },
      execution: await probeExecution(),
      research: {
        control_plane:
          "@mars/research (durable store under the serve state root)",
        worker: "@mars/research-worker",
        enabled_by: "mars serve --research-search <brave|searxng|tavily>",
        search_providers: Object.entries(RESEARCH_SEARCH_PROVIDERS).map(
          ([id, provider]) => ({
            id,
            api_key_env: provider.api_key_env,
            credential_present:
              provider.api_key_env === null
                ? null
                : process.env[provider.api_key_env] !== undefined,
            docs_url: provider.docs_url,
          }),
        ),
        verified: "offline only (fixtures and injected model responses)",
        live_verified: false,
      },
      browser: {
        control_plane:
          "@mars/browser (durable store under the serve state root)",
        worker:
          "@mars/browser-worker (playwright-core adapter, offline fake engine)",
        enabled_by: "mars serve --browser-chromium PATH",
        verified: "offline only (fake engine, fixtures and injected planner)",
        live_verified: false,
      },
      omniroute: await omnirouteDoctorReport(),
      vllm: await vllmDoctorReport({
        ...(doctorArgs.vllm !== undefined ? { url: doctorArgs.vllm } : {}),
        ...(doctorArgs["vllm-allow-remote"] ? { allowRemote: true } : {}),
        ...(doctorArgs["vllm-api-key-env"] !== undefined
          ? { apiKeyEnv: doctorArgs["vllm-api-key-env"] }
          : {}),
      }),
      team: teamDoctorReport(doctorArgs["team-state"]),
      remote_workspace: await remoteWorkspaceDoctor(
        {
          ...(doctorArgs["agent-server"] !== undefined
            ? { agentServer: doctorArgs["agent-server"] }
            : {}),
          ...(doctorArgs["agent-server-key-env"] !== undefined
            ? { keyEnv: doctorArgs["agent-server-key-env"] }
            : {}),
          ...(doctorArgs["agent-server-root"] !== undefined
            ? { remoteRoot: doctorArgs["agent-server-root"] }
            : {}),
          ...(doctorArgs["agent-server-allow-insecure-http"]
            ? { allowInsecureHttp: true }
            : {}),
        },
        process.env,
      ),
      limitations: [
        "Initialization probe only; no agent task or model request was run.",
        "Live-provider and real IDE workbench acceptance remain unverified; memory and learning (skills plus proposal-only background review) are implemented with offline evidence only; training is implemented and offline-verified only, with one tiny CPU LoRA plumbing run on a synthetic fixture; QLoRA remains unverified.",
        "Background research runs only when mars serve is started with --research-search; no live search provider or model run has been verified.",
        "Background browser tasks run only when mars serve is started with --browser-chromium; no live browsing or planner model run has been verified.",
        "OmniRoute is an optional provider target enabled by mars serve --omniroute; the doctor probe is one GET /v1/models and no model request. No live OmniRoute or upstream provider call has been verified; catalog quotas are upstream approximations.",
        "vLLM is an optional self-hosted provider target attached by mars serve --vllm (operator-started, pinned v0.32.0); the doctor probe is GET /version and GET /v1/models and no model request. No GPU host, real vLLM server or live adapter has been verified; attestation is tested only against a FAKE vLLM.",
        "Python services must use separate versioned environments.",
        "The remote workspace provider (mars serve --workspace-provider remote) is verified only against a FAKE OpenHands Agent Server; a remote server interface is not an OS isolation guarantee and MARS reports os_isolation none for it.",
        "Team Chat runs only under mars team serve with the dev authenticator and the team.enabled flag (default off); no live window, second machine or identity provider has been verified.",
      ],
    };
    console.log(JSON.stringify(report, null, 2));
  } else if (command === "smoke") {
    parseArgs({ args, strict: true, options: {} });
    const { probeExecution } = await import("@mars/execution");
    console.log(JSON.stringify(await probeExecution(), null, 2));
  } else if (command === "models") {
    await runModels(args);
  } else if (command === "parallel") {
    const { runParallel } = await import("./parallel");
    process.exitCode = await runParallel(args);
  } else if (command === "session") {
    const { runSession } = await import("./session/app");
    await runSession(args);
  } else if (command === "render") {
    const { runRender } = await import("./render");
    await runRender(args);
  } else if (command === "commands") {
    const { runCommands } = await import("./commands");
    await runCommands(args);
  } else if (command === "base") {
    const { runBase } = await import("./base");
    await runBase(args);
  } else if (command === "serve") {
    const [{ runServer }, { splitVllmServeArgs }] = await Promise.all([
      import("./serve"),
      import("./vllm"),
    ]);
    const serve = splitVllmServeArgs(args);
    await runServer(serve.args, serve.vllm ? { vllm: serve.vllm } : {});
  } else if (command === "vault") {
    const { runVault } = await import("./vault");
    await runVault(args);
  } else if (command === "mcp") {
    const { runMcp } = await import("./mcp");
    await runMcp(args);
  } else if (command === "memory") {
    const { runMemory } = await import("./memory");
    await runMemory(args);
  } else if (command === "skills") {
    const { runSkills } = await import("./skills");
    await runSkills(args);
  } else if (command === "team") {
    const { runTeam } = await import("./team");
    await runTeam(args);
  } else if (command === "evolution") {
    const { runEvolution } = await import("./evolution");
    await runEvolution(args);
  } else if (command === "datasets") {
    const { runDatasets } = await import("./datasets");
    await runDatasets(args);
  } else if (command === "bench") {
    const { runBench } = await import("./bench");
    await runBench(args);
  } else if (command === "specialists") {
    if (args[0] !== "evaluate")
      throw new CliUsageError("Expected 'mars specialists evaluate'.");
    const { runSpecialistsEvaluate } = await import("./specialists-eval");
    await runSpecialistsEvaluate(args.slice(1));
  }
} catch (error) {
  const message = cliErrorMessage(error, REDACTED_FAILURES.get(command));
  process.exitCode = error instanceof CliUsageError ? error.exitCode : 1;
  console.error(message);
  if (process.exitCode === 2 && !message.startsWith("Usage: mars")) {
    const requested = command === "help" ? args[0] : command;
    const topic = isCommand(requested) ? ` ${requested}` : "";
    console.error(`Run 'mars${topic} --help' for usage.`);
  }
}
