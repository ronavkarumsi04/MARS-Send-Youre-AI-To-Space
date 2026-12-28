import { accessSync, constants, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { createPlaywrightEngine } from "@mars/browser-worker";
import { applyPatch, discoverInstructions } from "@mars/codex-tools";
import { NoEligibleModelError, registerRuntimeCleanup } from "@mars/execution";
import { loadModelRegistry } from "@mars/providers";
import {
  createBraveSearch,
  createSearxngSearch,
  createTavilySearch,
  type SearchProvider,
} from "@mars/research-worker";
import {
  createFileArtifactStore,
  createSpecialistRegistry,
  DOMAIN_PATTERN,
  loadSpecialistTrust,
  SpecialistTaskRouter,
} from "@mars/specialists";
import {
  createWorkbenchService,
  DEFAULT_WORKBENCH_PORT,
  loadWorkbenchConventions,
  type WorkbenchBrowserOptions,
  type WorkbenchResearchOptions,
} from "@mars/workbench";
import {
  type RemoteWorkspaceFlags,
  remoteWorkspaceFromFlags,
} from "@mars/workspaces-remote";
import { parseArgs } from "./cli-args";
import { ServeUsageError } from "./cli-errors";
import { openRuntimeMcp } from "./mcp";
import { omnirouteFromFlags } from "./omniroute";
import { SERVE_USAGE } from "./usage";
import { type VllmServeFlags, vllmServeRegistry } from "./vllm";
import { resolveWorkbenchLocation } from "./workbench-location";
export { ServeUsageError };

export function specialistsFromFlags(flags: {
  registry?: string;
  trust?: string;
  domain?: string;
  complexity?: string;
}) {
  if (flags.registry === undefined) {
    if (Object.values(flags).some((value) => value !== undefined))
      throw new ServeUsageError(
        "--specialists-* requires --specialists-registry DIR.",
      );
    return undefined;
  }
  if (
    !flags.registry ||
    !flags.trust ||
    !flags.domain ||
    !DOMAIN_PATTERN.test(flags.domain)
  )
    throw new ServeUsageError(
      "--specialists-registry requires --specialists-trust FILE and --specialists-domain AREA/KIND.",
    );
  if (
    flags.complexity !== undefined &&
    !["light", "medium", "heavy"].includes(flags.complexity)
  )
    throw new ServeUsageError(
      "--specialists-complexity must be light|medium|heavy.",
    );
  return {
    registry: flags.registry,
    trust: flags.trust,
    domain: flags.domain,
    complexity: (flags.complexity ?? "medium") as "light" | "medium" | "heavy",
  };
}

/** Search providers `mars serve` can drive; credentials are read from the named environment variable at startup only. */
export const RESEARCH_SEARCH_PROVIDERS = {
  brave: {
    api_key_env: "BRAVE_SEARCH_API_KEY",
    docs_url: "https://brave.com/search/api/",
  },
  searxng: {
    api_key_env: null,
    docs_url: "https://docs.searxng.org/",
  },
  tavily: {
    api_key_env: "TAVILY_API_KEY",
    docs_url: "https://docs.tavily.com/",
  },
} as const;
export type ResearchSearchProviderId = keyof typeof RESEARCH_SEARCH_PROVIDERS;

export interface ResearchFlags {
  search?: string;
  apiKeyEnv?: string;
  searxngUrl?: string;
  model?: string;
  denyHosts?: string[];
}

function isSearchProviderId(value: string): value is ResearchSearchProviderId {
  return Object.hasOwn(RESEARCH_SEARCH_PROVIDERS, value);
}

/**
 * Builds the live browser configuration from CLI flags: the Playwright engine
 * drives the named local Chromium/Chrome executable, and every page request
 * goes through the worker's guarded fetch with real DNS.
 */
export function browserFromFlags(flags: {
  chromium?: string;
  denyHosts?: string[];
  allowInput?: boolean;
}): WorkbenchBrowserOptions | undefined {
  if (flags.chromium === undefined) {
    if (flags.denyHosts?.length || flags.allowInput)
      throw new ServeUsageError(
        "--browser-deny-host and --browser-allow-input require --browser-chromium PATH.",
      );
    return undefined;
  }
  const executablePath = flags.chromium;
  let usable = isAbsolute(executablePath);
  if (usable) {
    try {
      usable = statSync(executablePath).isFile();
      accessSync(executablePath, constants.X_OK);
    } catch {
      usable = false;
    }
  }
  if (!usable)
    throw new ServeUsageError(
      "--browser-chromium must be the absolute path of an executable Chromium or Chrome binary.",
    );
  return {
    engine: createPlaywrightEngine({ executablePath }),
    ...(flags.allowInput
      ? {
          allowedActions: [
            "navigate",
            "click",
            "type",
            "press",
            "scroll",
            "back",
            "screenshot",
            "extract",
          ],
        }
      : {}),
    worker: {
      live: true,
      ...(flags.denyHosts?.length ? { deny_hosts: flags.denyHosts } : {}),
    },
  };
}

/**
 * Builds the live research configuration from CLI flags. Only the credential's
 * environment variable name is ever reported; its value goes to the search
 * adapter and nowhere else.
 */
export function researchFromFlags(
  flags: ResearchFlags,
  env: Record<string, string | undefined>,
): WorkbenchResearchOptions | undefined {
  if (flags.search === undefined) {
    for (const [flag, value] of Object.entries({
      "--research-api-key-env": flags.apiKeyEnv,
      "--research-searxng-url": flags.searxngUrl,
      "--research-model": flags.model,
      "--research-deny-host": flags.denyHosts,
    })) {
      if (value !== undefined)
        throw new ServeUsageError(
          `${flag} requires --research-search <${Object.keys(RESEARCH_SEARCH_PROVIDERS).join("|")}>.`,
        );
    }
    return undefined;
  }
  if (!isSearchProviderId(flags.search))
    throw new ServeUsageError(
      `Unknown research search provider "${flags.search}"; expected one of ${Object.keys(RESEARCH_SEARCH_PROVIDERS).join(", ")}.`,
    );
  const provider = RESEARCH_SEARCH_PROVIDERS[flags.search];
  const pageFetch = (input: string, init?: RequestInit) => fetch(input, init);
  let search: SearchProvider;
  if (flags.search === "searxng") {
    if (flags.apiKeyEnv !== undefined)
      throw new ServeUsageError(
        "--research-api-key-env does not apply to SearXNG.",
      );
    const baseUrl = flags.searxngUrl;
    if (!baseUrl || !/^https?:\/\//.test(baseUrl))
      throw new ServeUsageError(
        "--research-search searxng requires --research-searxng-url http(s)://HOST[:PORT].",
      );
    search = createSearxngSearch({ baseUrl, fetch: pageFetch });
  } else {
    if (flags.searxngUrl !== undefined)
      throw new ServeUsageError(
        "--research-searxng-url applies only to --research-search searxng.",
      );
    const apiKeyEnv = flags.apiKeyEnv ?? provider.api_key_env;
    if (apiKeyEnv === null || !/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv))
      throw new ServeUsageError(
        "--research-api-key-env must be an environment variable name.",
      );
    const apiKey = env[apiKeyEnv];
    if (!apiKey)
      throw new ServeUsageError(
        `Research search provider "${flags.search}" needs the ${apiKeyEnv} environment variable; it is not set.`,
        1,
      );
    search =
      flags.search === "brave"
        ? createBraveSearch({ apiKey, fetch: pageFetch })
        : createTavilySearch({ apiKey, fetch: pageFetch });
  }
  return {
    search,
    worker: {
      live: true,
      ...(flags.model ? { model: flags.model } : {}),
      ...(flags.denyHosts ? { deny_hosts: flags.denyHosts } : {}),
    },
    env,
  };
}

/**
 * The @mars/codex-tools pieces the loader is given: the apply_patch applier
 * and the instruction-file discovery. Kept in one place so the CLI is the only
 * composition point.
 */
export function conventionsAdapters(): Pick<
  Parameters<typeof loadWorkbenchConventions>[0],
  "applyPatch" | "discoverInstructions"
> {
  return {
    applyPatch: (patch, files) => applyPatch(patch, files),
    discoverInstructions: (root) => discoverInstructions({ root }),
  };
}

function parseRemoteWorkspace(flags: RemoteWorkspaceFlags) {
  if (flags.agentServer !== undefined && !flags.agentServer.trim())
    throw new ServeUsageError("--agent-server requires a URL.");
  try {
    return remoteWorkspaceFromFlags(flags, process.env);
  } catch (error) {
    // Only this synchronous flag parser emits fixed diagnostics. Startup errors stay redacted.
    if (!(error instanceof Error)) throw error;
    throw new ServeUsageError(error.message);
  }
}

export async function runServer(
  args: string[],
  options: { vllm?: VllmServeFlags } = {},
): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      source: { type: "string" },
      "specialists-registry": { type: "string" },
      "specialists-trust": { type: "string" },
      "specialists-domain": { type: "string" },
      "specialists-complexity": { type: "string" },
      "edit-format-evidence": { type: "string" },
      "edit-format-repository": { type: "string" },
      "edit-format-key-env": { type: "string" },
      "edit-format-key-id": { type: "string" },
      "route-paid-models": { type: "boolean" },
      state: { type: "string" },
      "mcp-state-dir": { type: "string" },
      port: { type: "string" },
      owner: { type: "string" },
      project: { type: "string" },
      image: { type: "string" },
      checks: { type: "string" },
      "workspace-provider": { type: "string" },
      "agent-server": { type: "string" },
      "agent-server-key-env": { type: "string" },
      "agent-server-root": { type: "string" },
      "agent-server-allow-insecure-http": { type: "boolean" },
      "trust-project": { type: "boolean" },
      "no-conventions": { type: "boolean" },
      "research-search": { type: "string" },
      "research-api-key-env": { type: "string" },
      "research-searxng-url": { type: "string" },
      "research-model": { type: "string" },
      "research-deny-host": { type: "string", multiple: true },
      "browser-chromium": { type: "string" },
      "browser-deny-host": { type: "string", multiple: true },
      "browser-allow-input": { type: "boolean" },
      graphify: { type: "string", multiple: true },
      "graphify-os-wrapper": { type: "boolean" },
      omniroute: { type: "boolean" },
      "omniroute-url": { type: "string" },
      "omniroute-start": { type: "boolean" },
      "omniroute-allow": { type: "string", multiple: true },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(SERVE_USAGE);
    return;
  }
  if (
    values.port !== undefined &&
    (!/^\d+$/.test(values.port) || Number(values.port) > 65535)
  )
    throw new ServeUsageError("--port must be an integer between 0 and 65535.");
  const specialistFlags = specialistsFromFlags({
    ...(values["specialists-registry"] !== undefined
      ? { registry: values["specialists-registry"] }
      : {}),
    ...(values["specialists-trust"] !== undefined
      ? { trust: values["specialists-trust"] }
      : {}),
    ...(values["specialists-domain"] !== undefined
      ? { domain: values["specialists-domain"] }
      : {}),
    ...(values["specialists-complexity"] !== undefined
      ? { complexity: values["specialists-complexity"] }
      : {}),
  });
  if (specialistFlags && values.omniroute)
    throw new ServeUsageError(
      "--specialists-registry cannot be combined with --omniroute",
    );
  const research = researchFromFlags(
    {
      ...(values["research-search"] !== undefined
        ? { search: values["research-search"] }
        : {}),
      ...(values["research-api-key-env"] !== undefined
        ? { apiKeyEnv: values["research-api-key-env"] }
        : {}),
      ...(values["research-searxng-url"] !== undefined
        ? { searxngUrl: values["research-searxng-url"] }
        : {}),
      ...(values["research-model"] !== undefined
        ? { model: values["research-model"] }
        : {}),
      ...(values["research-deny-host"] !== undefined
        ? { denyHosts: values["research-deny-host"] }
        : {}),
    },
    process.env,
  );
  const browser = browserFromFlags({
    ...(values["browser-chromium"] !== undefined
      ? { chromium: values["browser-chromium"] }
      : {}),
    ...(values["browser-deny-host"] !== undefined
      ? { denyHosts: values["browser-deny-host"] }
      : {}),
    ...(values["browser-allow-input"] ? { allowInput: true } : {}),
  });
  const omniroute = omnirouteFromFlags({
    ...(values.omniroute !== undefined ? { enabled: values.omniroute } : {}),
    ...(values["omniroute-url"] !== undefined
      ? { url: values["omniroute-url"] }
      : {}),
    ...(values["omniroute-start"] !== undefined
      ? { start: values["omniroute-start"] }
      : {}),
    ...(values["omniroute-allow"] !== undefined
      ? { allow: values["omniroute-allow"] }
      : {}),
  });
  const remoteWorkspace = parseRemoteWorkspace({
    ...(values["workspace-provider"] !== undefined
      ? { provider: values["workspace-provider"] }
      : {}),
    ...(values["agent-server"] !== undefined
      ? { agentServer: values["agent-server"] }
      : {}),
    ...(values["agent-server-key-env"] !== undefined
      ? { keyEnv: values["agent-server-key-env"] }
      : {}),
    ...(values["agent-server-root"] !== undefined
      ? { remoteRoot: values["agent-server-root"] }
      : {}),
    ...(values["agent-server-allow-insecure-http"]
      ? { allowInsecureHttp: true }
      : {}),
  });
  const { source, project, state } = await resolveWorkbenchLocation({
    source: values.source,
    project: values.project,
    state: values.state,
  });
  const trustProject =
    values["trust-project"] === true ||
    process.env.MARS_TRUST_PROJECT_CONFIG === "1";
  const conventions =
    values["no-conventions"] === true
      ? null
      : await loadWorkbenchConventions({
          sourceRoot: source,
          trustProject,
          ...conventionsAdapters(),
        });
  const vllm = options.vllm
    ? await vllmServeRegistry(options.vllm, {
        sourceRoot: source,
        trustProjectConfig: trustProject,
      })
    : undefined;
  const catalog =
    vllm?.registry ??
    (specialistFlags
      ? await loadModelRegistry({
          cwd: source,
          trustProjectConfig: trustProject,
        })
      : undefined);
  const specialists =
    specialistFlags && catalog
      ? await (async () => {
          let trust: Awaited<ReturnType<typeof loadSpecialistTrust>>;
          try {
            trust = await loadSpecialistTrust(
              specialistFlags.trust,
              process.env,
            );
          } catch {
            throw new ServeUsageError("--specialists-trust: trust_invalid", 1);
          }
          const registry = createSpecialistRegistry({
            rootDir: resolve(specialistFlags.registry),
            artifacts: createFileArtifactStore(
              resolve(specialistFlags.registry, "artifacts"),
            ),
            catalog,
            evidenceVerifier: trust.evidenceVerifier,
            ...(vllm?.servingAttestor
              ? { servingAttestor: vllm.servingAttestor }
              : {}),
            hostPrivateRoots: [state, source],
          });
          return {
            router: registry,
            steps: new SpecialistTaskRouter(registry),
            domain: specialistFlags.domain,
            complexity: specialistFlags.complexity,
            paid_consent: false,
          };
        })()
      : undefined;
  const editFormats = values["edit-format-evidence"]
    ? await (async () => {
        const keyEnv = values["edit-format-key-env"];
        const keyId = values["edit-format-key-id"];
        if ((keyEnv === undefined) !== (keyId === undefined))
          throw new ServeUsageError(
            "--edit-format-key-env and --edit-format-key-id go together",
          );
        const secret = keyEnv ? process.env[keyEnv] : undefined;
        if (keyEnv && !secret)
          throw new ServeUsageError("--edit-format-key-env: variable unset", 1);
        try {
          const { loadEditFormatEvidence } = await import("./bench");
          return {
            repository: values["edit-format-repository"] ?? basename(source),
            evidence: await loadEditFormatEvidence(
              resolve(values["edit-format-evidence"] as string),
              keyId && secret
                ? { key_id: keyId, secret: new TextEncoder().encode(secret) }
                : undefined,
            ),
          };
        } catch {
          throw new ServeUsageError(
            "--edit-format-evidence: report_invalid",
            1,
          );
        }
      })()
    : undefined;
  const mcpStateDir = values["mcp-state-dir"]
    ? resolve(values["mcp-state-dir"])
    : undefined;
  const service = await createWorkbenchService({
    sourceRoot: source,
    stateRoot: state,
    scope: { owner_id: values.owner ?? "local", project_id: project },
    port:
      values.port === undefined ? DEFAULT_WORKBENCH_PORT : Number(values.port),
    ...(values.image ? { image: values.image } : {}),
    ...(values.checks ? { checksFile: resolve(values.checks) } : {}),
    ...(remoteWorkspace ? { remoteWorkspace } : {}),
    ...(research ? { research } : {}),
    ...(browser ? { browser } : {}),
    ...(values.graphify?.length
      ? {
          knowledgeGraph: {
            command: values.graphify,
            osWrapper: values["graphify-os-wrapper"] === true,
          },
        }
      : {}),
    ...(conventions ? { conventions: conventions.conventions } : {}),
    ...(omniroute ? { omniroute } : {}),
    ...(catalog ? { registry: catalog } : {}),
    ...(specialists ? { specialists } : {}),
    ...(editFormats ? { editFormats } : {}),
    ...(values["route-paid-models"] ? { routePaidModels: true } : {}),
    ...(mcpStateDir
      ? {
          mcp: (cwd, scope) =>
            openRuntimeMcp(mcpStateDir, [source, cwd], scope),
        }
      : {}),
    trustProjectConfig: trustProject,
  }).catch((error: unknown) => {
    if (error instanceof NoEligibleModelError)
      throw new ServeUsageError(new NoEligibleModelError().message, 1);
    throw error;
  });
  await new Promise<void>((resolve, reject) => {
    registerRuntimeCleanup("mars-workbench", async () => {
      try {
        await service.close();
        specialists?.router.close();
        resolve();
      } catch {
        reject(new Error("Workbench shutdown failed."));
      }
    });
    console.log(
      JSON.stringify({
        status: "listening",
        url: service.url,
        connection_file: service.connectionFile,
        execute_enabled: Boolean(values.image) || Boolean(remoteWorkspace),
        workspace_provider: service.workspaceIsolation ?? { provider: "local" },
        research: research ? { search: research.search.id, live: true } : null,
        browser: browser ? { engine: browser.engine.id, live: true } : null,
        knowledge_graph: values.graphify?.length
          ? {
              command: values.graphify,
              isolation: values["graphify-os-wrapper"]
                ? "os_wrapper"
                : "process_env",
            }
          : null,
        conventions: conventions ? conventions.summary : null,
        omniroute: service.omniroute,
        vllm: vllm ? vllm.report : null,
        edit_formats: editFormats
          ? {
              repository: editFormats.repository,
              reports: editFormats.evidence.length,
            }
          : null,
        specialists: specialists
          ? {
              domain: specialists.domain,
              complexity: specialists.complexity,
              serving_attestation: vllm?.servingAttestor ? "vllm" : "none",
              step_routing: true,
            }
          : null,
      }),
    );
  });
}
