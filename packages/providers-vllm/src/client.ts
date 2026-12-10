import {
  isRetryableStatus,
  type RetryPolicy,
  redactSecrets,
  retryAfterFromHeaders,
  withRetry,
} from "@mars/providers";
import { z } from "zod";
import { VLLM_PIN, versionMatchesPin } from "./pin";
import { type VllmUrlOptions, vllmOrigin } from "./provider";

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type VllmErrorCode =
  | "unreachable"
  | "malformed"
  | "unauthorized"
  | "rate_limited"
  | "http_error"
  | "version_mismatch"
  | "runtime_lora_unavailable";

/** Messages carry status codes and fixed text only, never keys or bodies. */
export class VllmError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(
    readonly code: VllmErrorCode,
    message: string,
    readonly status?: number,
    options: { retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(redactSecrets(message));
    this.name = "VllmError";
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** `ModelCard` at the pin (`vllm/entrypoints/serve/engine/protocol.py`). */
const ModelCardSchema = z
  .object({
    id: z.string().min(1),
    object: z.literal("model"),
    root: z.string().nullable().optional(),
    parent: z.string().nullable().optional(),
    max_model_len: z.number().int().positive().nullable().optional(),
  })
  .passthrough();
const ModelListSchema = z
  .object({ object: z.literal("list"), data: z.array(ModelCardSchema) })
  .passthrough();
const VersionSchema = z.object({ version: z.string().min(1) }).passthrough();

export interface VllmModelCard {
  id: string;
  root: string | null;
  parent: string | null;
  max_model_len: number | null;
}

export interface VllmClientOptions extends VllmUrlOptions {
  url?: string;
  apiKeyEnv?: string;
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
  retry?: RetryPolicy;
}

/**
 * Talks to an operator-started vLLM server: `GET /version`, `GET /v1/models`
 * and, only when the server runs with `VLLM_ALLOW_RUNTIME_LORA_UPDATING`,
 * `POST /v1/{load,unload}_lora_adapter`. Never a completion request.
 */
export class VllmClient {
  readonly origin: string;
  private readonly fetcher: FetchLike;
  private readonly apiKeyEnv: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly signal: AbortSignal | undefined;
  private readonly retry: RetryPolicy | undefined;

  constructor(options: VllmClientOptions = {}) {
    this.origin = vllmOrigin(options.url, options);
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    const env = options.env ?? process.env;
    this.apiKeyEnv = options.apiKeyEnv;
    this.apiKey = options.apiKeyEnv ? env[options.apiKeyEnv] : undefined;
    this.timeoutMs = options.timeoutMs ?? 2_000;
    this.signal = options.signal;
    this.retry = options.retry;
  }

  /** One deadline covers both the headers and `read` (the body), so a stalled body fails closed. */
  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    if (this.signal?.aborted) {
      throw (
        this.signal.reason ??
        new DOMException("The operation was aborted.", "AbortError")
      );
    }
    const headers = new Headers({ Accept: "application/json" });
    if (this.apiKey) headers.set("Authorization", `Bearer ${this.apiKey}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const controller = new AbortController();
    const combinedSignal = this.signal
      ? AbortSignal.any([controller.signal, this.signal])
      : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new VllmError(
            "unreachable",
            `vLLM did not answer ${path} in time: check server load or increase timeout.`,
            undefined,
            { retryable: true },
          ),
        );
      }, this.timeoutMs);
    });
    let onAbort: (() => void) | undefined;
    const abortPromise = this.signal
      ? new Promise<never>((_, reject) => {
          onAbort = () =>
            reject(
              this.signal?.reason ??
                new DOMException("The operation was aborted.", "AbortError"),
            );
          if (this.signal?.aborted) {
            onAbort();
          } else {
            this.signal?.addEventListener("abort", onAbort, { once: true });
          }
        })
      : undefined;
    const raceSignals = abortPromise ? [deadline, abortPromise] : [deadline];
    try {
      let response: Response;
      try {
        response = await Promise.race([
          this.fetcher(`${this.origin}${path}`, {
            method,
            headers,
            signal: combinedSignal,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          ...raceSignals,
        ]);
      } catch (error) {
        if (this.signal?.aborted) {
          throw this.signal.reason ?? error;
        }
        if (error instanceof VllmError) throw error;
        throw new VllmError(
          "unreachable",
          `vLLM endpoint is unreachable on ${path}: verify the server is running at ${this.origin}.`,
          undefined,
          { retryable: true },
        );
      }
      return await Promise.race([read(response), ...raceSignals]);
    } finally {
      clearTimeout(timer);
      if (onAbort) this.signal?.removeEventListener("abort", onAbort);
    }
  }

  private httpStatusError(path: string, response: Response): VllmError {
    const keyHint = this.apiKeyEnv
      ? `${this.apiKeyEnv} is set to a valid key`
      : "your vLLM API key is valid";
    if (response.status === 401 || response.status === 403) {
      return new VllmError(
        "unauthorized",
        `vLLM refused ${path} (HTTP ${response.status}): check that ${keyHint}.`,
        response.status,
        { retryable: false },
      );
    }
    const retryable = isRetryableStatus(response.status);
    const retryAfterMs = retryable
      ? retryAfterFromHeaders(response.headers)
      : undefined;
    if (response.status === 429) {
      const retryHint =
        retryAfterMs !== undefined && retryAfterMs > 0
          ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)`
          : "";
      return new VllmError(
        "rate_limited",
        `vLLM rate limit exceeded on ${path} (HTTP 429)${retryHint}: wait before retrying.`,
        429,
        {
          retryable: true,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        },
      );
    }
    if (response.status >= 500 && response.status !== 501) {
      return new VllmError(
        "http_error",
        `vLLM encountered a temporary server error on ${path} (HTTP ${response.status}): retry shortly.`,
        response.status,
        {
          retryable: true,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        },
      );
    }
    return new VllmError(
      "http_error",
      `vLLM answered ${path} with HTTP ${response.status}.`,
      response.status,
      { retryable },
    );
  }

  private json(path: string): Promise<unknown> {
    return withRetry(
      () =>
        this.request("GET", path, undefined, async (response) => {
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw this.httpStatusError(path, response);
          }
          try {
            return await response.json();
          } catch {
            throw new VllmError("malformed", `vLLM ${path} is not JSON.`);
          }
        }),
      {
        ...(this.retry ? { policy: this.retry } : {}),
        ...(this.signal ? { signal: this.signal } : {}),
        shouldRetry: (error) => error instanceof VllmError && error.retryable,
        getRetryAfterMs: (error) =>
          error instanceof VllmError ? error.retryAfterMs : undefined,
      },
    );
  }

  async version(): Promise<string> {
    const parsed = VersionSchema.safeParse(await this.json("/version"));
    if (!parsed.success)
      throw new VllmError("malformed", "vLLM /version has no version string.");
    return parsed.data.version;
  }

  /** Throws `version_mismatch` unless the server is the pinned release. */
  async assertPinnedVersion(): Promise<string> {
    const version = await this.version();
    if (!versionMatchesPin(version))
      throw new VllmError(
        "version_mismatch",
        `vLLM reports ${JSON.stringify(version.slice(0, 64))}; MARS is pinned to ${VLLM_PIN.version}.`,
      );
    return version;
  }

  async models(): Promise<VllmModelCard[]> {
    const parsed = ModelListSchema.safeParse(await this.json("/v1/models"));
    if (!parsed.success)
      throw new VllmError("malformed", "vLLM /v1/models is not a model list.");
    const ids = new Set<string>();
    return parsed.data.data.map((card) => {
      if (ids.has(card.id))
        throw new VllmError("malformed", "vLLM /v1/models repeats an id.");
      ids.add(card.id);
      return {
        id: card.id,
        root: card.root ?? null,
        parent: card.parent ?? null,
        max_model_len: card.max_model_len ?? null,
      };
    });
  }

  private async lora(
    path: "/v1/load_lora_adapter" | "/v1/unload_lora_adapter",
    body: Record<string, string>,
  ): Promise<void> {
    const response = await this.request("POST", path, body, async (r) => {
      await r.body?.cancel().catch(() => undefined);
      return r;
    });
    if (response.ok) return;
    // The routes are not mounted unless VLLM_ALLOW_RUNTIME_LORA_UPDATING is set.
    if (response.status === 404 && path === "/v1/load_lora_adapter")
      throw new VllmError(
        "runtime_lora_unavailable",
        "vLLM does not expose runtime LoRA loading (VLLM_ALLOW_RUNTIME_LORA_UPDATING is off on the server).",
        404,
      );
    throw this.httpStatusError(path, response);
  }

  loadAdapter(name: string, path: string): Promise<void> {
    return this.lora("/v1/load_lora_adapter", {
      lora_name: name,
      lora_path: path,
    });
  }

  unloadAdapter(name: string): Promise<void> {
    return this.lora("/v1/unload_lora_adapter", { lora_name: name });
  }
}
