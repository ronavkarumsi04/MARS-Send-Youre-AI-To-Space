import { createHmac, randomBytes } from "node:crypto";
import type { RequestContext } from "@mars/contracts";
import {
  type AuthorizedArtifact,
  type AuthorizedInvocation,
  frozenClone,
  type IntegrationGate,
  IntegrationTrustError,
  type Permission,
  type SourceEvidence,
} from "@mars/integration-trust";
import { type McpAuthentication, selectMcpAuthentication } from "./credentials";
import { McpReapprovalRequired } from "./package-launch";
import type { McpPackageStore } from "./package-store";
import {
  buildDescriptorHash,
  type LiveMcpProbeConnection,
  type McpEvidenceProbe,
  matchesMcpToolEvidence,
  type ProbeTransportHandoff,
  verifyMcpConfig,
} from "./probe";
import type { McpServerRegistry } from "./registry";
import { sanitizeToolOutput } from "./sanitize";
import {
  type McpCredentialResolver,
  type McpServerConfig,
  type McpServerDescriptor,
  normalizeOrigin,
  type UntrustedToolOutput,
} from "./schemas";
import {
  createMcpTransport,
  McpConnectionLostError,
  type McpTransportConnection,
  StdioMcpTransport,
} from "./transports";

export interface AdmittedMcpServer {
  readonly server_id: string;
  readonly grant_id: string;
  readonly binding_sha256: string;
  readonly transport: "stdio" | "streamable-http";
  readonly origin: string | null;
  readonly descriptor: McpServerDescriptor;
  readonly permissions: readonly Permission[];
  readonly credential_ref?: string;
}

export interface InvokeMcpToolRequest {
  server_id: string;
  tool: string;
  input: Record<string, unknown>;
  requested_permissions?: Permission[];
  caller_capabilities?: Permission[];
  target_origin?: string;
  credential_ref?: string;
  delegation_depth?: number;
  timeout_ms?: number;
  signal?: AbortSignal;
  /**
   * Explicitly marks this invocation as safe read-only so `invokeTools` can
   * dispatch it concurrently with adjacent read-only calls. When omitted,
   * `invokeTools` also checks the tool's `annotations.readOnlyHint`.
   */
  read_only?: boolean;
}

export interface AdmitServersOptions {
  action?: "load" | "install" | "enable";
  signal?: AbortSignal;
  /** Maximum number of independent MCP servers started/probed concurrently. */
  concurrency?: number;
}

export type AdmitServerOutcome =
  | {
      readonly server_id: string;
      readonly status: "fulfilled";
      readonly value: AdmittedMcpServer;
    }
  | {
      readonly server_id: string;
      readonly status: "rejected";
      readonly reason: unknown;
    };

export interface InvokeToolsOptions {
  /** Maximum number of safe read-only tool calls dispatched concurrently. */
  concurrency?: number;
  signal?: AbortSignal;
}

export interface TrustedMcpLoaderOptions {
  packageStore?: McpPackageStore;
  /** Runtime gate from `@mars/integration-trust`. Loader never holds `admin`. */
  gate: IntegrationGate;
  /** Host-owned server registry. Default-deny: no ambient discovery. */
  registry: McpServerRegistry;
  /**
   * Optional probe instance paired with `gate`, enabling live-transport reuse,
   * probe-to-loader transport handoff, schema cache invalidation, and parallel
   * multi-server pre-warming.
   */
  probe?: McpEvidenceProbe;
  /** Optional host-owned origin-bound credential resolver. */
  credentialResolver?: McpCredentialResolver;
  /**
   * Optional grant status check used for mid-flight revocation detection
   * during active tool execution.
   */
  isGrantActive?: (grantId: string) => Promise<boolean>;
  /** Poll interval for mid-flight revocation check during long tool calls. */
  revocationPollMs?: number;
  /** Default tool call timeout in milliseconds. */
  defaultTimeoutMs?: number;
}

interface ActiveConnection {
  transport: McpTransportConnection;
  descriptor: McpServerDescriptor;
  authHeadersKey: string;
  inFlight: Set<AbortController>;
  evict(): Promise<void>;
}

export interface TrustedMcpLoader {
  admitServer(
    ctx: RequestContext,
    serverId: string,
    action?: "load" | "install" | "enable",
    signal?: AbortSignal,
  ): Promise<AdmittedMcpServer>;
  /**
   * Admits multiple independent MCP servers in parallel (bounded concurrency),
   * isolating per-server errors and preserving input order in outcomes.
   */
  admitServers(
    ctx: RequestContext,
    serverIds: readonly string[],
    options?: AdmitServersOptions,
  ): Promise<AdmitServerOutcome[]>;
  invokeTool(
    ctx: RequestContext,
    request: InvokeMcpToolRequest,
  ): Promise<UntrustedToolOutput>;
  /**
   * Dispatches a batch of tool calls in order, parallelizing contiguous runs
   * of safe read-only calls while preserving strict sequential barriers for
   * non-read-only (mutating) calls.
   */
  invokeTools(
    ctx: RequestContext,
    requests: readonly InvokeMcpToolRequest[],
    options?: InvokeToolsOptions,
  ): Promise<UntrustedToolOutput[]>;
  /** Returns the currently cached descriptor for an admitted server, if any. */
  getCachedDescriptor(serverId: string): McpServerDescriptor | undefined;
  closeServer(serverId: string): Promise<void>;
  closeAll(): Promise<void>;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx] as T, idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Creates a default-deny MCP client/loader that routes every server load
 * exclusively through `gate.admit` and every tool invocation exclusively
 * through `gate.invoke`.
 */
export function createTrustedMcpLoader(
  options: TrustedMcpLoaderOptions,
): TrustedMcpLoader {
  const { gate, registry, probe, credentialResolver, isGrantActive } = options;
  const revocationPollMs = options.revocationPollMs ?? 50;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
  const authenticationKey = randomBytes(32);
  let lifecycle = new AbortController();
  let gateQueue: Promise<void> = Promise.resolve();
  const connections = new Map<
    string,
    {
      grantId: string;
      bindingSha256: string;
      contexts: Map<string, Promise<ActiveConnection>>;
      settled: Map<string, ActiveConnection>;
    }
  >();

  function computeHeadersKey(headers?: Record<string, string>): string {
    if (!headers) return "anonymous";
    const entries = Object.entries(headers).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    if (entries.length === 0) return "anonymous";
    return createHmac("sha256", authenticationKey)
      .update(JSON.stringify(entries))
      .digest("hex");
  }

  /**
   * Serializes the trust-store read -> probe -> commit window inside `gate` so
   * concurrent `admitServer` / `invokeTool` calls never collide with
   * `revision_conflict`, while releasing immediately once `gate` enters the
   * dispatch callback so transport I/O runs concurrently.
   */
  async function acquireGateLock(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    let release!: () => void;
    const prev = gateQueue;
    gateQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    let released = false;
    const safeRelease = () => {
      if (released) return;
      released = true;
      release();
    };
    try {
      await prev;
      signal?.throwIfAborted();
      return safeRelease;
    } catch (error) {
      safeRelease();
      throw error;
    }
  }

  function isConnectionHealthy(active: ActiveConnection): boolean {
    if (active.transport instanceof StdioMcpTransport) {
      return active.transport.isHealthy;
    }
    return active.transport.isHealthy ?? true;
  }

  function getLiveProbeConnection(
    serverId: string,
    authHeaders?: Record<string, string>,
  ): LiveMcpProbeConnection | undefined {
    const server = connections.get(serverId);
    if (!server) return undefined;
    const targetHeadersKey = computeHeadersKey(authHeaders);
    for (const active of server.settled.values()) {
      if (
        active.authHeadersKey === targetHeadersKey &&
        isConnectionHealthy(active)
      ) {
        return {
          transport: active.transport,
          get descriptor() {
            return active.descriptor;
          },
          isHealthy: () => isConnectionHealthy(active),
          updateDescriptor(descriptor: McpServerDescriptor) {
            active.descriptor = descriptor;
          },
        };
      }
    }
    return undefined;
  }

  async function teardownServer(serverId: string): Promise<void> {
    probe?.invalidateSchemaCache(serverId);
    const server = connections.get(serverId);
    if (!server) return;
    connections.delete(serverId);
    server.settled.clear();
    await Promise.allSettled(
      [...server.contexts.values()].map(async (connection) => {
        const active = await connection;
        await closeConnection(active);
      }),
    );
  }

  async function closeConnection(active: ActiveConnection) {
    active.transport.setToolsListChangedHandler?.(undefined);
    for (const controller of active.inFlight) controller.abort();
    active.inFlight.clear();
    await active.transport.close().catch(() => {});
  }

  async function openConnection(
    server: McpServerConfig,
    artifact: AuthorizedArtifact,
    timeoutMs: number,
    signal: AbortSignal,
    authentication?: McpAuthentication,
    consumeHandoff?: () => ProbeTransportHandoff | undefined,
  ): Promise<ActiveConnection> {
    signal.throwIfAborted();
    let current = connections.get(server.id);
    if (
      current &&
      (current.grantId !== artifact.grant_id ||
        current.bindingSha256 !== artifact.binding_sha256)
    ) {
      void teardownServer(server.id);
      current = undefined;
    }
    if (!current) {
      current = {
        grantId: artifact.grant_id,
        bindingSha256: artifact.binding_sha256,
        contexts: new Map(),
        settled: new Map(),
      };
      connections.set(server.id, current);
    }
    const contexts = current.contexts;
    const settled = current.settled;
    const key = authentication
      ? createHmac("sha256", authenticationKey)
          .update(JSON.stringify([authentication.ref, authentication.headers]))
          .digest("hex")
      : "anonymous";
    const authHeadersKey = computeHeadersKey(authentication?.headers);

    // Check if a matching live connection already exists before verifying/spawning.
    for (
      let existing = contexts.get(key);
      existing;
      existing = contexts.get(key)
    ) {
      const active = await existing;
      signal.throwIfAborted();
      if (isConnectionHealthy(active)) {
        // Still verify static config hasn't drifted on disk.
        await verifyMcpConfig(
          server,
          artifact.evidence,
          signal,
          options.packageStore,
        );
        signal.throwIfAborted();
        return active;
      }
      await active.evict();
      if (connections.get(server.id) !== current) {
        throw new McpConnectionLostError("MCP connection was closed");
      }
    }

    signal.throwIfAborted();

    // Check if the probe just initialized an identical transport we can adopt.
    const candidateHandoff = !authentication ? consumeHandoff?.() : undefined;
    const canAdoptHandoff =
      candidateHandoff !== undefined &&
      candidateHandoff.serverId === server.id &&
      candidateHandoff.transportType === server.transport.type &&
      candidateHandoff.configSha256 === artifact.evidence.config_sha256 &&
      (server.transport.type !== "stdio" ||
        candidateHandoff.dependencySha256 ===
          artifact.evidence.dependency_sha256) &&
      (candidateHandoff.transport.isHealthy ?? true);

    if (canAdoptHandoff && candidateHandoff) {
      const { transport, descriptor } = candidateHandoff;
      if (
        transport.transportType === "streamable-http"
          ? buildDescriptorHash(descriptor) !==
            artifact.evidence.endpoint?.descriptor_sha256
          : !matchesMcpToolEvidence(descriptor, artifact.evidence)
      ) {
        await transport.close().catch(() => {});
        throw new IntegrationTrustError("drift");
      }
      transport.setToolsListChangedHandler?.(() => {
        probe?.invalidateSchemaCache(server.id);
      });
      const active: ActiveConnection = {
        transport,
        descriptor,
        authHeadersKey,
        inFlight: new Set(),
        async evict() {
          if (contexts.get(key) === adoptedPromise) {
            contexts.delete(key);
            settled.delete(key);
          }
          probe?.invalidateSchemaCache(server.id);
          await closeConnection(active);
        },
      };
      const adoptedPromise = Promise.resolve(active);
      contexts.set(key, adoptedPromise);
      settled.set(key, active);
      return active;
    }

    if (candidateHandoff) {
      await candidateHandoff.transport.close().catch(() => {});
    }

    const verifiedConfig = await verifyMcpConfig(
      server,
      artifact.evidence,
      signal,
      options.packageStore,
    );
    signal.throwIfAborted();
    const transport = createMcpTransport(verifiedConfig);
    const pending = (async (): Promise<ActiveConnection> => {
      try {
        const descriptor = await transport.initialize({
          timeoutMs,
          signal,
          ...(authentication ? { extraHeaders: authentication.headers } : {}),
        });
        signal.throwIfAborted();
        if (
          transport.transportType === "streamable-http"
            ? buildDescriptorHash(descriptor) !==
              artifact.evidence.endpoint?.descriptor_sha256
            : !matchesMcpToolEvidence(descriptor, artifact.evidence)
        ) {
          throw new IntegrationTrustError("drift");
        }
        transport.setToolsListChangedHandler?.(() => {
          probe?.invalidateSchemaCache(server.id);
        });
        const active: ActiveConnection = {
          transport,
          descriptor,
          authHeadersKey,
          inFlight: new Set(),
          async evict() {
            if (contexts.get(key) === pending) {
              contexts.delete(key);
              settled.delete(key);
            }
            probe?.invalidateSchemaCache(server.id);
            await closeConnection(active);
          },
        };
        settled.set(key, active);
        return active;
      } catch (error) {
        contexts.delete(key);
        settled.delete(key);
        await transport.close().catch(() => {});
        throw error;
      }
    })();
    contexts.set(key, pending);
    return pending;
  }

  function assertOriginMatch(
    server: McpServerConfig,
    authorized: AuthorizedInvocation,
  ): string | null {
    if (server.transport.type !== "streamable-http") {
      if (authorized.target_origin || authorized.credential_ref) {
        throw new IntegrationTrustError("credential_denied");
      }
      return null;
    }
    const serverOrigin = normalizeOrigin(new URL(server.transport.url).origin);
    if (authorized.target_origin) {
      const requestedOrigin = normalizeOrigin(authorized.target_origin);
      if (requestedOrigin !== serverOrigin) {
        throw new IntegrationTrustError("endpoint_mismatch");
      }
    }
    return serverOrigin;
  }

  async function resolveInvocationAuthentication(
    server: McpServerConfig,
    authorized: AuthorizedInvocation,
    serverOrigin: string | null,
  ): Promise<McpAuthentication | undefined> {
    if (!authorized.credential_ref) return undefined;
    if (
      !serverOrigin ||
      !authorized.target_origin ||
      normalizeOrigin(authorized.target_origin) !== serverOrigin
    ) {
      throw new IntegrationTrustError("credential_denied");
    }
    const authentication = await selectMcpAuthentication(
      server,
      credentialResolver,
      authorized.grant_id,
      authorized,
      authorized.credential_ref,
    );
    if (!authentication) {
      throw new IntegrationTrustError("credential_denied");
    }
    return authentication;
  }

  async function admitServerInternal(
    ctx: RequestContext,
    serverId: string,
    action: "load" | "install" | "enable",
    requestSignal: AbortSignal | undefined,
    prewarmed?: {
      evidence: SourceEvidence;
      handoff?: ProbeTransportHandoff | undefined;
    },
  ): Promise<AdmittedMcpServer> {
    const signal = requestSignal
      ? AbortSignal.any([lifecycle.signal, requestSignal])
      : lifecycle.signal;
    signal.throwIfAborted();
    let capturedHandoff: ProbeTransportHandoff | undefined = prewarmed?.handoff;
    const consumeHandoff = () => {
      const h = capturedHandoff;
      capturedHandoff = undefined;
      return h;
    };
    const releaseGate = await acquireGateLock(signal);
    try {
      const runAdmit = () =>
        gate.admit(
          ctx,
          { kind: "mcp", integration_id: serverId, action },
          async (artifact) => {
            // Trust store commit is complete; release lock so connection startup runs concurrently.
            releaseGate();
            const server = await registry.get(serverId);
            if (!server) {
              throw new IntegrationTrustError("evidence_unavailable");
            }
            const currentOrigin =
              server.transport.type === "streamable-http"
                ? normalizeOrigin(new URL(server.transport.url).origin)
                : undefined;
            if (currentOrigin !== artifact.evidence.endpoint?.origin) {
              throw new IntegrationTrustError("endpoint_mismatch");
            }
            const authentication = await selectMcpAuthentication(
              server,
              credentialResolver,
              artifact.grant_id,
              artifact,
            );
            const active = await openConnection(
              server,
              artifact,
              defaultTimeoutMs,
              signal,
              authentication,
              consumeHandoff,
            );
            return frozenClone<AdmittedMcpServer>({
              server_id: server.id,
              grant_id: artifact.grant_id,
              binding_sha256: artifact.binding_sha256,
              transport: server.transport.type,
              origin: active.transport.origin,
              descriptor: active.descriptor,
              permissions: [...artifact.permissions],
              ...(authentication ? { credential_ref: authentication.ref } : {}),
            });
          },
          signal,
        );

      if (probe) {
        const prewarmedMap = prewarmed
          ? new Map<string, SourceEvidence>([[serverId, prewarmed.evidence]])
          : undefined;
        return await probe.runWithContext(
          {
            getLiveConnection: getLiveProbeConnection,
            onTransportHandoff: (handoff) => {
              if (capturedHandoff || handoff.serverId !== serverId) {
                return false;
              }
              capturedHandoff = handoff;
              return true;
            },
            ...(prewarmedMap ? { prewarmedEvidence: prewarmedMap } : {}),
          },
          runAdmit,
        );
      }
      return await runAdmit();
    } catch (error) {
      if (
        error instanceof IntegrationTrustError &&
        error.code === "reapproval_required"
      )
        throw new McpReapprovalRequired(serverId);
      if (
        error instanceof IntegrationTrustError &&
        (error.code === "revoked" ||
          error.code === "drift" ||
          error.code === "expired")
      ) {
        await teardownServer(serverId);
      }
      throw error;
    } finally {
      releaseGate();
      if (capturedHandoff) {
        const leftover = capturedHandoff;
        capturedHandoff = undefined;
        await leftover.transport.close().catch(() => {});
      }
    }
  }

  function isToolReadOnly(request: InvokeMcpToolRequest): boolean {
    if (request.read_only !== undefined) return request.read_only;
    const server = connections.get(request.server_id);
    if (!server) return false;
    for (const active of server.settled.values()) {
      const tool = active.descriptor.tools.find((t) => t.name === request.tool);
      if (tool?.annotations?.readOnlyHint === true) return true;
    }
    return false;
  }

  const loader: TrustedMcpLoader = {
    admitServer(ctx, serverId, action = "load", requestSignal) {
      return admitServerInternal(ctx, serverId, action, requestSignal);
    },

    async admitServers(ctx, serverIds, admitOptions = {}) {
      const action = admitOptions.action ?? "load";
      const concurrency = admitOptions.concurrency ?? 4;
      const signal = admitOptions.signal
        ? AbortSignal.any([lifecycle.signal, admitOptions.signal])
        : lifecycle.signal;
      signal.throwIfAborted();
      if (serverIds.length === 0) return [];
      if (serverIds.length === 1) {
        const id = serverIds[0] as string;
        try {
          const value = await admitServerInternal(ctx, id, action, signal);
          return [{ server_id: id, status: "fulfilled", value }];
        } catch (reason) {
          return [{ server_id: id, status: "rejected", reason }];
        }
      }

      // Phase 1: Parallelize independent server probing & startup warm-up when
      // a paired probe is available, without bypassing static trust baselines.
      const prewarmedByServer = new Map<
        string,
        { evidence: SourceEvidence; handoff?: ProbeTransportHandoff }
      >();
      if (probe) {
        await runWithConcurrency(serverIds, concurrency, async (serverId) => {
          if (signal.aborted) return;
          if (getLiveProbeConnection(serverId)) return;
          const server = await registry.get(serverId).catch(() => undefined);
          if (!server) return;
          // Authenticated HTTP servers resolve credentials against grant_id;
          // let gate.admit handle them directly with full grant authorization.
          if (
            server.transport.type === "streamable-http" &&
            server.credential_bindings.length > 0
          ) {
            return;
          }
          let handoff: ProbeTransportHandoff | undefined;
          try {
            const evidence = await probe.runWithContext(
              {
                getLiveConnection: getLiveProbeConnection,
                onTransportHandoff: (h) => {
                  if (handoff || h.serverId !== serverId) return false;
                  handoff = h;
                  return true;
                },
              },
              () =>
                probe.observe(
                  ctx,
                  { kind: "mcp", integration_id: serverId },
                  undefined,
                  signal,
                ),
            );
            prewarmedByServer.set(serverId, {
              evidence,
              ...(handoff ? { handoff } : {}),
            });
          } catch {
            if (handoff) {
              await handoff.transport.close().catch(() => {});
            }
          }
        });
      }

      try {
        return await runWithConcurrency(
          serverIds,
          concurrency,
          async (serverId): Promise<AdmitServerOutcome> => {
            const prewarmed = prewarmedByServer.get(serverId);
            prewarmedByServer.delete(serverId);
            try {
              const value = await admitServerInternal(
                ctx,
                serverId,
                action,
                signal,
                prewarmed,
              );
              return { server_id: serverId, status: "fulfilled", value };
            } catch (reason) {
              return { server_id: serverId, status: "rejected", reason };
            }
          },
        );
      } finally {
        await Promise.allSettled(
          [...prewarmedByServer.values()].map(async (entry) => {
            await entry.handoff?.transport.close().catch(() => {});
          }),
        );
        prewarmedByServer.clear();
      }
    },

    async invokeTool(ctx, request) {
      const signal = request.signal
        ? AbortSignal.any([lifecycle.signal, request.signal])
        : lifecycle.signal;
      signal.throwIfAborted();
      const server = await registry.get(request.server_id);
      const inferredOrigin =
        request.target_origin ??
        (server?.transport.type === "streamable-http"
          ? normalizeOrigin(new URL(server.transport.url).origin)
          : undefined);
      const requestedPermissions: Permission[] =
        request.requested_permissions ?? [
          { capability: "tool.invoke", resource: request.tool },
          ...(inferredOrigin
            ? [
                {
                  capability: "network.connect" as const,
                  resource: inferredOrigin,
                },
              ]
            : []),
          ...(request.credential_ref
            ? [
                {
                  capability: "credential.use" as const,
                  resource: request.credential_ref,
                },
              ]
            : []),
        ];
      const callerCapabilities: Permission[] =
        request.caller_capabilities ?? requestedPermissions;

      let capturedHandoff: ProbeTransportHandoff | undefined;
      const consumeHandoff = () => {
        const h = capturedHandoff;
        capturedHandoff = undefined;
        return h;
      };
      const releaseGate = await acquireGateLock(signal);

      try {
        const runInvoke = () =>
          gate.invoke(
            ctx,
            {
              kind: "mcp",
              integration_id: request.server_id,
              tool: request.tool,
              input: request.input,
              permissions: requestedPermissions,
              caller: {
                permissions: callerCapabilities,
                delegation_depth: request.delegation_depth ?? 0,
              },
              ...(inferredOrigin ? { target_origin: inferredOrigin } : {}),
              ...(request.credential_ref
                ? { credential_ref: request.credential_ref }
                : {}),
            },
            async (authorized) => {
              // Trust store commit is complete; release lock so tool RPC runs concurrently.
              releaseGate();
              const currentServer = await registry.get(request.server_id);
              if (!currentServer) {
                throw new IntegrationTrustError("evidence_unavailable");
              }
              const serverOrigin = assertOriginMatch(currentServer, authorized);
              const authentication = await resolveInvocationAuthentication(
                currentServer,
                authorized,
                serverOrigin,
              );
              const timeoutMs = request.timeout_ms ?? defaultTimeoutMs;
              const active = await openConnection(
                currentServer,
                authorized,
                timeoutMs,
                signal,
                authentication,
                consumeHandoff,
              );

              signal.throwIfAborted();
              if (
                isGrantActive &&
                !(await isGrantActive(authorized.grant_id))
              ) {
                throw new IntegrationTrustError("revoked");
              }
              const abortController = new AbortController();
              active.inFlight.add(abortController);
              let revokedMidFlight = false;
              let pollTimer: ReturnType<typeof setInterval> | undefined;

              if (isGrantActive) {
                pollTimer = setInterval(() => {
                  void isGrantActive(authorized.grant_id)
                    .then((stillActive) => {
                      if (!stillActive) {
                        revokedMidFlight = true;
                        abortController.abort();
                      }
                    })
                    .catch(() => {});
                }, revocationPollMs);
              }

              try {
                const rawResult = await active.transport.callTool(
                  authorized.tool,
                  (authorized.input ?? {}) as Record<string, unknown>,
                  {
                    timeoutMs,
                    signal: AbortSignal.any([abortController.signal, signal]),
                  },
                );

                // Final revocation check before releasing tool output to caller.
                if (
                  revokedMidFlight ||
                  (isGrantActive && !(await isGrantActive(authorized.grant_id)))
                ) {
                  revokedMidFlight = true;
                  throw new IntegrationTrustError("revoked");
                }

                return sanitizeToolOutput(rawResult, {
                  server_id: currentServer.id,
                  tool: authorized.tool,
                  grant_id: authorized.grant_id,
                  binding_sha256: authorized.binding_sha256,
                });
              } catch (error) {
                if (revokedMidFlight) {
                  await teardownServer(currentServer.id);
                  throw new IntegrationTrustError("revoked", { cause: error });
                }
                if (error instanceof McpConnectionLostError) {
                  await active.evict();
                }
                throw error;
              } finally {
                if (pollTimer) clearInterval(pollTimer);
                active.inFlight.delete(abortController);
              }
            },
            signal,
          );

        if (probe) {
          return await probe.runWithContext(
            {
              getLiveConnection: getLiveProbeConnection,
              onTransportHandoff: (handoff) => {
                if (capturedHandoff || handoff.serverId !== request.server_id) {
                  return false;
                }
                capturedHandoff = handoff;
                return true;
              },
            },
            runInvoke,
          );
        }
        return await runInvoke();
      } catch (error) {
        if (
          error instanceof IntegrationTrustError &&
          error.code === "reapproval_required"
        )
          throw new McpReapprovalRequired(request.server_id);
        if (
          error instanceof IntegrationTrustError &&
          (error.code === "revoked" ||
            error.code === "drift" ||
            error.code === "expired")
        ) {
          await teardownServer(request.server_id);
        }
        throw error;
      } finally {
        releaseGate();
        if (capturedHandoff) {
          const leftover = capturedHandoff;
          capturedHandoff = undefined;
          await leftover.transport.close().catch(() => {});
        }
      }
    },

    async invokeTools(ctx, requests, invokeOptions = {}) {
      if (requests.length === 0) return [];
      const concurrency = invokeOptions.concurrency ?? 4;
      const batchSignal = invokeOptions.signal
        ? AbortSignal.any([lifecycle.signal, invokeOptions.signal])
        : lifecycle.signal;
      batchSignal.throwIfAborted();

      const results = new Array<UntrustedToolOutput>(requests.length);
      let idx = 0;
      while (idx < requests.length) {
        batchSignal.throwIfAborted();
        const current = requests[idx] as InvokeMcpToolRequest;
        if (!isToolReadOnly(current)) {
          const mergedSignal = current.signal
            ? AbortSignal.any([batchSignal, current.signal])
            : batchSignal;
          results[idx] = await loader.invokeTool(ctx, {
            ...current,
            signal: mergedSignal,
          });
          idx++;
          continue;
        }
        const runStart = idx;
        while (
          idx < requests.length &&
          isToolReadOnly(requests[idx] as InvokeMcpToolRequest)
        ) {
          idx++;
        }
        const slice = requests.slice(runStart, idx);
        const batchOutputs = await runWithConcurrency(
          slice,
          concurrency,
          (req) => {
            const mergedSignal = req.signal
              ? AbortSignal.any([batchSignal, req.signal])
              : batchSignal;
            return loader.invokeTool(ctx, { ...req, signal: mergedSignal });
          },
        );
        for (let i = 0; i < batchOutputs.length; i++) {
          results[runStart + i] = batchOutputs[i] as UntrustedToolOutput;
        }
      }
      return results;
    },

    getCachedDescriptor(serverId) {
      const server = connections.get(serverId);
      if (!server) return undefined;
      for (const active of server.settled.values()) {
        if (isConnectionHealthy(active)) {
          return frozenClone(active.descriptor);
        }
      }
      return undefined;
    },

    async closeServer(serverId) {
      await teardownServer(serverId);
    },

    async closeAll() {
      const closing = lifecycle;
      lifecycle = new AbortController();
      closing.abort();
      probe?.invalidateSchemaCache();
      const ids = [...connections.keys()];
      await Promise.all(ids.map((id) => teardownServer(id)));
    },
  };

  return loader;
}
