import type {
  ChatRequest,
  ChatResponse,
  ModelConfig,
  ProviderConfig,
  StreamEvent,
} from "@mars/contracts";
import type { RetryPolicy } from "./retry";

export interface AdapterOptions {
  env?: Record<string, string | undefined>;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  /** Caller cancellation signal respected during requests and retry backoff sleeps. */
  signal?: AbortSignal;
  /** Retry policy for transient 429, 5xx, and network errors (disabled when omitted). */
  retry?: RetryPolicy;
  /**
   * Extra request headers merged after the provider's own headers. The
   * adapter still owns `Authorization` and `x-api-key`, so a caller cannot
   * smuggle a credential or override the configured one through this hook.
   */
  headers?: Record<string, string>;
}

export interface ProviderAdapter {
  complete(request: ChatRequest, model: ModelConfig): Promise<ChatResponse>;
  stream(request: ChatRequest, model: ModelConfig): AsyncIterable<StreamEvent>;
  listModels?(): Promise<unknown[]>;
}

export type AdapterFactory = (
  provider: ProviderConfig,
  options?: AdapterOptions,
) => ProviderAdapter;
