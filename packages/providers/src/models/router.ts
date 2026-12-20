import type {
  ChatRequest,
  ChatResponse,
  ModelConfig,
  RoutingAttempt,
  RoutingInfo,
  StreamEvent,
} from "@mars/contracts";
import type { AdapterFactory, AdapterOptions } from "./adapter-types";
import {
  NoModelAvailableError,
  ProviderError,
  type SkippedModel,
} from "./errors";
import { createProviderAdapter } from "./factory";
import type { ModelProviderRegistry } from "./registry";

export interface ModelRequirements {
  freeOnly?: boolean;
  tools?: boolean;
  vision?: boolean;
  minContext?: number;
}

export interface ModelSelection {
  model?: string;
  /** Ordered alternatives to a preselected primary; omitted for pinned requests. */
  fallbackModelIds?: readonly string[];
  route?: string;
  require?: ModelRequirements;
}

export interface StreamAttemptHooks {
  /** Called outside provider error handling so reservation failures stop routing. */
  prepare(
    model: ModelConfig,
  ): Promise<{ maxTokens: number; timeoutMs: number }>;
  failed(model: ModelConfig, error: ProviderError): Promise<void>;
}

export interface ModelRouterOptions {
  adapterFactory?: AdapterFactory;
  adapterOptions?: AdapterOptions;
  now?: () => number;
}

interface CandidateSet {
  models: ModelConfig[];
  skipped: SkippedModel[];
}

export type RoutedChatResponse = ChatResponse & { routing: RoutingInfo };

export class ModelRouter {
  private readonly providerCooldowns = new Map<string, number>();
  private readonly modelCooldowns = new Map<string, number>();
  private readonly adapterFactory: AdapterFactory;
  private readonly adapterOptions: AdapterOptions;
  private readonly now: () => number;

  constructor(
    private readonly registry: ModelProviderRegistry,
    options: ModelRouterOptions = {},
  ) {
    this.adapterFactory =
      options.adapterFactory ??
      registry.adapterFactory ??
      createProviderAdapter;
    this.adapterOptions = options.adapterOptions ?? {};
    this.now = options.now ?? Date.now;
  }

  private candidates(selection: ModelSelection = {}): CandidateSet {
    const skipped: SkippedModel[] = [];
    const routeName = selection.route ?? "default";
    const ids = selection.model
      ? [selection.model, ...(selection.fallbackModelIds ?? [])]
      : this.registry.routes[routeName];
    if (!ids) {
      return {
        models: [],
        skipped: [{ modelId: routeName, reason: "Route is not configured." }],
      };
    }

    const models: ModelConfig[] = [];
    for (const id of new Set(ids)) {
      const model = this.registry.getModel(id);
      if (!model) {
        skipped.push({ modelId: id, reason: "Model is not configured." });
        continue;
      }
      if (selection.require?.tools && !model.capabilities.tools) {
        skipped.push({ modelId: id, reason: "Model does not support tools." });
        continue;
      }
      if (selection.require?.vision && !model.capabilities.vision) {
        skipped.push({ modelId: id, reason: "Model does not support vision." });
        continue;
      }
      if (
        selection.require?.minContext !== undefined &&
        model.capabilities.contextWindow < selection.require.minContext
      ) {
        skipped.push({
          modelId: id,
          reason: `Context window is below ${selection.require.minContext}.`,
        });
        continue;
      }
      if (
        !model.pricing.free &&
        (selection.require?.freeOnly || !this.registry.policy.allowPaid)
      ) {
        skipped.push({
          modelId: id,
          reason: selection.require?.freeOnly
            ? "Paid model skipped by free-only selection."
            : "Paid model skipped by allowPaid=false policy.",
        });
        continue;
      }
      const provider = this.registry.getProvider(model.providerId);
      const unavailable = this.registry.unavailableReason(model.providerId);
      if (!provider || unavailable) {
        skipped.push({
          modelId: id,
          reason: unavailable ?? "Provider is not configured.",
        });
        continue;
      }
      const cooling = this.cooldownSkip(model);
      if (cooling) {
        skipped.push(cooling);
        continue;
      }
      models.push(model);
    }
    return { models, skipped };
  }

  private cooldownSkip(model: ModelConfig): SkippedModel | undefined {
    const cooldownUntil = Math.max(
      this.providerCooldowns.get(model.providerId) ?? 0,
      this.modelCooldowns.get(model.id) ?? 0,
    );
    const now = this.now();
    if (cooldownUntil <= now) {
      return undefined;
    }
    return {
      modelId: model.id,
      reason: `Provider is cooling down for ${cooldownUntil - now}ms.`,
    };
  }

  private routingInfo(
    selection: ModelSelection,
    model: ModelConfig,
    attempts: RoutingAttempt[],
  ): RoutingInfo {
    return {
      selected: model.id,
      reason:
        attempts.length > 0
          ? `Fallback after ${attempts.length} retryable provider failure(s).`
          : selection.model && model.id !== selection.model
            ? "Fallback because the primary model is unavailable."
            : `Selected from ${selection.model ? "explicit model" : `route "${selection.route ?? "default"}"`}.`,
      attempts,
    };
  }

  private adapterFor(
    model: ModelConfig,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    const provider = this.registry.getProvider(model.providerId);
    if (!provider)
      throw new Error(`Provider "${model.providerId}" is not configured.`);
    return this.adapterFactory(provider, {
      env: this.registry.getProviderEnvironment(provider.id),
      ...this.adapterOptions,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal
        ? {
            fetch: (url, init) =>
              (this.adapterOptions.fetch ?? fetch)(url, {
                ...init,
                signal: init?.signal
                  ? AbortSignal.any([init.signal, signal])
                  : signal,
              }),
          }
        : {}),
    });
  }

  private handleProviderError(
    model: ModelConfig,
    error: unknown,
    attempts: RoutingAttempt[],
  ): ProviderError {
    const providerError =
      error instanceof ProviderError
        ? error
        : new ProviderError(model.providerId, "Provider request failed.", {
            retryable: false,
          });
    attempts.push({
      modelId: model.id,
      error: providerError.message,
    });
    if (providerError.retryable) {
      const cooldownMs = Math.min(
        providerError.retryAfterMs ?? 30_000,
        10 * 60 * 1000,
      );
      // A gateway may serve every model in the route. Only an explicit
      // Retry-After asks us to back off the entire provider.
      if (providerError.retryAfterMs !== undefined)
        this.providerCooldowns.set(model.providerId, this.now() + cooldownMs);
      else this.modelCooldowns.set(model.id, this.now() + cooldownMs);
    }
    return providerError;
  }

  private noModelAvailable(
    skipped: SkippedModel[],
    attempts: RoutingAttempt[],
    timedOut = false,
    definitelyNoGeneration = attempts.length === 0,
  ): NoModelAvailableError {
    return new NoModelAvailableError(
      [
        ...skipped,
        ...attempts.map(({ modelId, error }) => ({
          modelId,
          reason: `Provider attempt failed: ${error}`,
        })),
      ],
      attempts,
      timedOut,
      definitelyNoGeneration,
    );
  }

  async complete(
    request: ChatRequest,
    selection: ModelSelection = {},
    signal?: AbortSignal,
  ): Promise<RoutedChatResponse> {
    signal?.throwIfAborted();
    const { models, skipped } = this.candidates(selection);
    if (!models.length) throw this.noModelAvailable(skipped, []);

    const attempts: RoutingAttempt[] = [];
    let timedOut = false;
    let definitelyNoGeneration = true;
    for (const model of models) {
      const cooling = this.cooldownSkip(model);
      if (cooling) {
        skipped.push(cooling);
        continue;
      }
      try {
        const response = await this.adapterFor(model, signal).complete(
          request,
          model,
        );
        signal?.throwIfAborted();
        return {
          ...response,
          routing: this.routingInfo(selection, model, attempts),
        };
      } catch (error) {
        signal?.throwIfAborted();
        const providerError = this.handleProviderError(model, error, attempts);
        timedOut = providerError.timedOut;
        definitelyNoGeneration &&= providerError.definitelyNoGeneration;
        if (!providerError.retryable) throw providerError;
      }
    }
    throw this.noModelAvailable(
      skipped,
      attempts,
      timedOut,
      definitelyNoGeneration,
    );
  }

  async *stream(
    request: ChatRequest,
    selection: ModelSelection = {},
    signal?: AbortSignal,
    hooks?: StreamAttemptHooks,
  ): AsyncGenerator<StreamEvent> {
    signal?.throwIfAborted();
    const { models, skipped } = this.candidates(selection);
    if (!models.length) throw this.noModelAvailable(skipped, []);

    const attempts: RoutingAttempt[] = [];
    let timedOut = false;
    let definitelyNoGeneration = true;
    for (const model of models) {
      const cooling = this.cooldownSkip(model);
      if (cooling) {
        skipped.push(cooling);
        continue;
      }
      signal?.throwIfAborted();
      const limits = await hooks?.prepare(model);
      signal?.throwIfAborted();
      let emitted = false;
      try {
        for await (const event of this.adapterFor(
          model,
          signal,
          limits?.timeoutMs,
        ).stream(
          limits ? { ...request, maxTokens: limits.maxTokens } : request,
          model,
        )) {
          signal?.throwIfAborted();
          if (event.type === "error")
            throw new ProviderError(
              model.providerId,
              "Provider stream failed.",
              { retryable: event.retryable && !emitted },
            );
          emitted = true;
          if (event.type === "done") {
            yield {
              ...event,
              routing: this.routingInfo(selection, model, attempts),
            };
          } else {
            yield event;
          }
        }
        signal?.throwIfAborted();
        if (!emitted)
          throw new ProviderError(
            model.providerId,
            "Provider stream ended without output.",
            { retryable: true },
          );
        return;
      } catch (error) {
        signal?.throwIfAborted();
        const providerError = this.handleProviderError(model, error, attempts);
        timedOut = providerError.timedOut;
        if (!providerError.retryable || emitted) throw providerError;
        definitelyNoGeneration &&= providerError.definitelyNoGeneration;
        await hooks?.failed(model, providerError);
      }
    }
    throw this.noModelAvailable(
      skipped,
      attempts,
      timedOut,
      definitelyNoGeneration,
    );
  }
}
