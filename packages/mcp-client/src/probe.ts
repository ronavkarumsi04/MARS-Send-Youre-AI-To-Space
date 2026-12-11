import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { RequestContext, Scope } from "@mars/contracts";
import {
  type AuthorizedArtifact,
  canonicalJSON,
  type EvidenceProbe,
  type Identity,
  IntegrationTrustError,
  type SourceEvidence,
  scopeKey,
  sha256,
} from "@mars/integration-trust";
import { selectMcpAuthentication } from "./credentials";
import { fromCwd, preparePackageLaunch } from "./package-launch";
import type { McpPackageStore } from "./package-store";
import type { McpServerRegistry } from "./registry";
import { McpSchemaCache } from "./schema-cache";
import {
  type McpCredentialResolver,
  type McpServerConfig,
  type McpServerDescriptor,
  normalizeOrigin,
  type StdioTransportConfig,
} from "./schemas";
import {
  createMcpTransport,
  McpConnectionLostError,
  type McpTransportConnection,
} from "./transports";

export interface LiveMcpProbeConnection {
  readonly transport: McpTransportConnection;
  readonly descriptor: McpServerDescriptor;
  isHealthy(): boolean;
  updateDescriptor(descriptor: McpServerDescriptor): void;
}

export interface ProbeTransportHandoff {
  readonly serverId: string;
  readonly transportType: "stdio" | "streamable-http";
  readonly configSha256: string;
  readonly dependencySha256: string | null;
  readonly transport: McpTransportConnection;
  readonly descriptor: McpServerDescriptor;
}

export interface ProbeRunContext {
  getLiveConnection?: (
    serverId: string,
    authHeaders?: Record<string, string>,
  ) => LiveMcpProbeConnection | undefined;
  onTransportHandoff?: (handoff: ProbeTransportHandoff) => boolean;
  prewarmedEvidence?: Map<string, SourceEvidence>;
}

export interface TrustedStdioBaseline {
  evidence: SourceEvidence;
}

export interface McpEvidenceProbeOptions {
  packageStore?: McpPackageStore;
  registry: McpServerRegistry;
  scope?: Scope;
  clock?: () => Date;
  probeTimeoutMs?: number;
  /**
   * Look up the currently trusted baseline (approved grant or pending review
   * undergoing host-signed approval) for `(ctx, identity)`. When provided,
   * stdio servers are only spawned after verifying that either a trusted
   * baseline exists with matching static artifact hashes (`config_sha256`,
   * `dependency_sha256`), or `allowUnapprovedStdioProbe` was explicitly enabled.
   */
  getTrustedBaseline?: (
    ctx: RequestContext,
    identity: Identity,
  ) => Promise<TrustedStdioBaseline | TrustedStdioBaseline[] | undefined>;
  /**
   * Explicit opt-in allowing unapproved stdio servers to be spawned for
   * descriptor discovery. Defaults to `false` so untrusted local code is never
   * executed implicitly before approval.
   */
  allowUnapprovedStdioProbe?: boolean;
  /**
   * Optional host-owned origin-bound credential resolver used when probing
   * Streamable HTTP servers that require authentication for `initialize` and
   * `tools/list`. Only credentials explicitly bound to the server's exact
   * canonical origin are resolved.
   */
  credentialResolver?: McpCredentialResolver;
  /**
   * Optional shared per-server tool schema cache. When omitted, a probe-owned
   * cache is created using `schemaCacheTtlMs` (default `0`, i.e. always refresh
   * live `tools/list` on every probe while still reusing active transports).
   */
  schemaCache?: McpSchemaCache;
  /**
   * Optional TTL in milliseconds for caching discovered tool schemas per server
   * during `observeServer`. Defaults to `0` (strict per-dispatch live refresh).
   */
  schemaCacheTtlMs?: number;
}

export interface ObserveServerOptions {
  allowUnapprovedStdioProbe?: boolean;
  signal?: AbortSignal;
  authorization?: Pick<
    AuthorizedArtifact,
    "permissions" | "credential_bindings"
  >;
}

async function hashFileOrSpec(
  filePath: string | undefined,
  fallbackSpec: unknown,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (filePath) {
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of createReadStream(filePath, { signal }))
      hasher.update(chunk);
    return hasher.digest("hex");
  }
  return sha256(canonicalJSON(fallbackSpec));
}

function buildConfigHash(
  server: McpServerConfig,
  artifactSha?: string,
): string {
  if (server.transport.type === "stdio") {
    return sha256(
      canonicalJSON({
        type: "stdio",
        command: server.transport.command,
        args: server.transport.args,
        cwd: server.transport.cwd ?? null,
        env_allowlist: [...server.transport.env_allowlist].sort(),
        entrypoint: server.transport.entrypoint ?? null,
        launch: server.transport.launch,
        dependency_manifest: server.transport.dependency_manifest ?? null,
        artifact_sha256: artifactSha ?? null,
      }),
    );
  }
  return sha256(
    canonicalJSON({
      type: "streamable-http",
      url: server.transport.url,
      credential_header: server.transport.credential_header ?? null,
      credential_prefix: server.transport.credential_prefix ?? null,
    }),
  );
}

export async function verifyMcpConfig(
  server: McpServerConfig,
  expected: SourceEvidence,
  signal?: AbortSignal,
  packageStore?: McpPackageStore,
) {
  const artifact =
    server.transport.type === "stdio"
      ? await preparePackageLaunch(
          server.id,
          server.transport,
          packageStore,
          signal,
        )
      : undefined;
  if (buildConfigHash(server, artifact?.sha) !== expected.config_sha256) {
    throw new IntegrationTrustError("drift");
  }
  if (
    server.transport.type === "stdio" &&
    (await stdioDependencyHash(server.transport, signal)) !==
      expected.dependency_sha256
  ) {
    throw new IntegrationTrustError("drift");
  }
  await artifact?.verifyPublished();
  return artifact?.config ?? server.transport;
}

function stdioDependencyHash(
  config: StdioTransportConfig,
  signal?: AbortSignal,
) {
  return hashFileOrSpec(
    config.dependency_manifest &&
      fromCwd(config.cwd ?? process.cwd(), config.dependency_manifest),
    {
      command: config.command,
      args: config.args,
    },
    signal,
  );
}

function buildToolEvidence(descriptor: McpServerDescriptor) {
  return descriptor.tools.map((tool) => ({
    name: tool.name,
    input_schema_sha256: sha256(
      canonicalJSON({
        description: tool.description ?? null,
        inputSchema: tool.inputSchema,
      }),
    ),
    output_schema_sha256: tool.outputSchema
      ? sha256(canonicalJSON(tool.outputSchema))
      : null,
  }));
}

export function matchesMcpToolEvidence(
  descriptor: McpServerDescriptor,
  evidence: SourceEvidence,
): boolean {
  return (
    canonicalJSON(
      buildToolEvidence(descriptor).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    ) ===
    canonicalJSON(
      [...evidence.tools].sort((a, b) => a.name.localeCompare(b.name)),
    )
  );
}

export function buildDescriptorHash(descriptor: McpServerDescriptor): string {
  return sha256(
    canonicalJSON({
      protocolVersion: descriptor.protocolVersion,
      serverInfo: descriptor.serverInfo,
      capabilities: descriptor.capabilities,
      tools: descriptor.tools,
    }),
  );
}

function deriveStdioRevision(contentHash: string): string {
  // SourceEvidence requires a 40-char hex git revision or semver.
  return contentHash.slice(0, 40);
}

export { buildCredentialHeaders } from "./credentials";

function computeAuthCacheKey(headers?: Record<string, string>): string {
  if (!headers) return "anonymous";
  const entries = Object.entries(headers).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (entries.length === 0) return "anonymous";
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

async function probeMcpServerDescriptor(
  server: McpServerConfig,
  timeoutMs = 5_000,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
  keepTransport?: (
    transport: McpTransportConnection,
    descriptor: McpServerDescriptor,
  ) => boolean,
): Promise<McpServerDescriptor> {
  signal?.throwIfAborted();
  const transport = createMcpTransport(server.transport);
  let handedOff = false;
  try {
    const descriptor = await transport.initialize({
      timeoutMs,
      ...(signal ? { signal } : {}),
      ...(extraHeaders ? { extraHeaders } : {}),
    });
    if (keepTransport && !signal?.aborted) {
      handedOff = keepTransport(transport, descriptor);
    }
    return descriptor;
  } finally {
    if (!handedOff) {
      await transport.close();
    }
  }
}

/**
 * Live MCP EvidenceProbe for `@mars/integration-trust`.
 *
 * Looks up servers exclusively from the host-owned registry (default-deny:
 * unknown servers fail with `evidence_unavailable`) and re-probes live tool
 * descriptors on every admission and every dispatch so descriptor drift is
 * detected and old grants are superseded.
 */
export class McpEvidenceProbe implements EvidenceProbe {
  readonly schemaCache: McpSchemaCache;
  private readonly packageStore: McpPackageStore | undefined;
  private readonly registry: McpServerRegistry;
  private readonly registryScope: string | undefined;
  private readonly clock: () => Date;
  private readonly probeTimeoutMs: number;
  private readonly getTrustedBaseline:
    | ((
        ctx: RequestContext,
        identity: Identity,
      ) => Promise<TrustedStdioBaseline | TrustedStdioBaseline[] | undefined>)
    | undefined;
  private readonly allowUnapprovedStdioProbe: boolean;
  private readonly credentialResolver: McpCredentialResolver | undefined;
  private readonly runContext = new AsyncLocalStorage<ProbeRunContext>();

  constructor(options: McpEvidenceProbeOptions) {
    this.registry = options.registry;
    this.packageStore = options.packageStore;
    this.registryScope = options.scope ? scopeKey(options.scope) : undefined;
    this.clock = options.clock ?? (() => new Date());
    this.probeTimeoutMs = options.probeTimeoutMs ?? 4_000;
    this.getTrustedBaseline = options.getTrustedBaseline;
    this.allowUnapprovedStdioProbe = options.allowUnapprovedStdioProbe ?? false;
    this.credentialResolver = options.credentialResolver;
    this.schemaCache =
      options.schemaCache ??
      new McpSchemaCache({
        ttlMs: options.schemaCacheTtlMs ?? 0,
        clock: () => this.clock().getTime(),
      });
  }

  runWithContext<T>(
    context: ProbeRunContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.runContext.run(context, fn);
  }

  invalidateSchemaCache(serverId?: string): void {
    if (serverId !== undefined) {
      this.schemaCache.invalidate(serverId);
    } else {
      this.schemaCache.invalidateAll();
    }
  }

  private async resolveDescriptor(
    server: McpServerConfig,
    configSha: string,
    dependencySha: string | null,
    extraHeaders: Record<string, string> | undefined,
    signal: AbortSignal | undefined,
    allowTransportHandoff: boolean,
  ): Promise<McpServerDescriptor> {
    const authKey = computeAuthCacheKey(extraHeaders);
    const cacheKey = {
      serverId: server.id,
      configSha256: configSha,
      dependencySha256: dependencySha,
      authKey,
    };
    const cached = this.schemaCache.get(cacheKey);
    if (cached) {
      return cached.descriptor;
    }

    const activeContext = this.runContext.getStore();
    const live = activeContext?.getLiveConnection?.(server.id, extraHeaders);
    if (live?.isHealthy()) {
      try {
        const tools = await live.transport.listTools({
          timeoutMs: this.probeTimeoutMs,
          ...(signal ? { signal } : {}),
        });
        const refreshed: McpServerDescriptor = {
          ...live.descriptor,
          tools,
        };
        live.updateDescriptor(refreshed);
        this.schemaCache.set(
          cacheKey,
          refreshed,
          buildDescriptorHash(refreshed),
        );
        return refreshed;
      } catch (error) {
        if (signal?.aborted || !(error instanceof McpConnectionLostError)) {
          throw error;
        }
        this.schemaCache.invalidate(server.id);
      }
    }

    const keepTransport =
      allowTransportHandoff && activeContext?.onTransportHandoff
        ? (
            transport: McpTransportConnection,
            descriptor: McpServerDescriptor,
          ) =>
            activeContext.onTransportHandoff?.({
              serverId: server.id,
              transportType: server.transport.type,
              configSha256: configSha,
              dependencySha256: dependencySha,
              transport,
              descriptor,
            }) ?? false
        : undefined;

    const descriptor = await probeMcpServerDescriptor(
      server,
      this.probeTimeoutMs,
      extraHeaders,
      signal,
      keepTransport,
    );
    this.schemaCache.set(cacheKey, descriptor, buildDescriptorHash(descriptor));
    return descriptor;
  }

  async observe(
    ctx: RequestContext,
    identity: Identity,
    authorization?: ObserveServerOptions["authorization"],
    signal?: AbortSignal,
  ): Promise<SourceEvidence> {
    if (
      this.registryScope !== undefined &&
      this.registryScope !== scopeKey(ctx.scope)
    ) {
      throw new IntegrationTrustError("scope_mismatch");
    }
    if (identity.kind !== "mcp") {
      throw new IntegrationTrustError("evidence_unavailable");
    }
    const prewarmed = this.runContext
      .getStore()
      ?.prewarmedEvidence?.get(identity.integration_id);
    if (prewarmed) {
      this.runContext
        .getStore()
        ?.prewarmedEvidence?.delete(identity.integration_id);
      return prewarmed;
    }
    const server = await this.registry.get(identity.integration_id);
    if (!server) {
      throw new IntegrationTrustError("evidence_unavailable");
    }
    return this.observeServer(ctx, server, {
      ...(authorization ? { authorization } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  async observeServer(
    ctx: RequestContext,
    server: McpServerConfig,
    options?: ObserveServerOptions,
  ): Promise<SourceEvidence> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    if (
      this.registryScope !== undefined &&
      this.registryScope !== scopeKey(ctx.scope)
    ) {
      throw new IntegrationTrustError("scope_mismatch");
    }
    const observedAt = this.clock().toISOString();

    if (server.transport.type === "streamable-http") {
      const canonicalOrigin = normalizeOrigin(
        new URL(server.transport.url).origin,
      );
      const authentication = await selectMcpAuthentication(
        server,
        this.credentialResolver,
        "probe",
        options?.authorization,
      );
      const configSha = buildConfigHash(server);
      const descriptor = await this.resolveDescriptor(
        server,
        configSha,
        null,
        authentication?.headers,
        signal,
        server.credential_bindings.length === 0 && !authentication,
      );
      const tools = buildToolEvidence(descriptor);
      const descriptorSha = buildDescriptorHash(descriptor);
      return {
        schema_version: 1,
        kind: "mcp",
        integration_id: server.id,
        source: {
          type: "remote-endpoint",
          locator: canonicalOrigin,
          revision: descriptorSha.slice(0, 40),
          content_sha256: descriptorSha,
        },
        dependency_sha256: sha256(
          canonicalJSON({
            protocolVersion: descriptor.protocolVersion,
            serverInfo: descriptor.serverInfo,
          }),
        ),
        config_sha256: configSha,
        endpoint: {
          origin: canonicalOrigin,
          descriptor_sha256: descriptorSha,
        },
        tools,
        observed_at: observedAt,
      };
    }

    const stdio: StdioTransportConfig = server.transport;
    // Hash static local artifacts BEFORE spawning the stdio process so
    // tampered or unapproved executables are never launched before trust checks.
    const launch = await preparePackageLaunch(
      server.id,
      stdio,
      this.packageStore,
      signal,
    );
    const { executable, sha: artifactSha } = launch;
    const configSha = buildConfigHash(server, artifactSha);
    const dependencySha = await stdioDependencyHash(stdio, signal);

    const allowUnapproved =
      options?.allowUnapprovedStdioProbe ?? this.allowUnapprovedStdioProbe;
    if (!allowUnapproved) {
      const rawBaseline = this.getTrustedBaseline
        ? await this.getTrustedBaseline(ctx, {
            kind: "mcp",
            integration_id: server.id,
          })
        : undefined;
      const baselines = rawBaseline
        ? Array.isArray(rawBaseline)
          ? rawBaseline
          : [rawBaseline]
        : [];

      const primary = baselines[0];
      if (!primary) {
        throw new IntegrationTrustError("evidence_unavailable", {
          cause: new Error(
            `Refusing to spawn unapproved stdio MCP server "${server.id}" before approval; pass allowUnapprovedStdioProbe (or --allow-stdio-probe) to explicitly authorize live discovery.`,
          ),
        });
      }

      const matched = baselines.some(
        (b) =>
          configSha === b.evidence.config_sha256 &&
          dependencySha === b.evidence.dependency_sha256,
      );
      if (!matched) {
        const driftedContentSha = sha256(
          canonicalJSON({
            artifact_sha256: artifactSha,
            descriptor_sha256: "unprobed-artifact-drift",
          }),
        );
        return {
          schema_version: 1,
          kind: "mcp",
          integration_id: server.id,
          source: {
            type: "local-artifact",
            locator: stdio.entrypoint ?? executable,
            revision: deriveStdioRevision(driftedContentSha),
            content_sha256: driftedContentSha,
          },
          dependency_sha256: dependencySha,
          config_sha256: configSha,
          endpoint: null,
          tools: primary.evidence.tools,
          observed_at: observedAt,
        };
      }
    }

    // Only an explicit discovery or a matched trust baseline reaches publication.
    await launch.install();
    await launch.verifyPublished();
    const descriptor = await this.resolveDescriptor(
      { ...server, transport: launch.config },
      configSha,
      dependencySha,
      undefined,
      signal,
      true,
    );
    const tools = buildToolEvidence(descriptor);
    const descriptorSha = buildDescriptorHash(descriptor);
    // Mix descriptorSha into content_sha256 so even if entrypoint bytes didn't
    // change (e.g. dynamic tool list), descriptor drift always changes the binding.
    const combinedContentSha = sha256(
      canonicalJSON({
        artifact_sha256: artifactSha,
        descriptor_sha256: descriptorSha,
      }),
    );

    return {
      schema_version: 1,
      kind: "mcp",
      integration_id: server.id,
      source: {
        type: "local-artifact",
        locator: stdio.entrypoint ?? executable,
        revision: deriveStdioRevision(combinedContentSha),
        content_sha256: combinedContentSha,
      },
      dependency_sha256: dependencySha,
      config_sha256: configSha,
      endpoint: null,
      tools,
      observed_at: observedAt,
    };
  }
}
