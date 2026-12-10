import { ProviderError } from "./errors";

export interface RetryPolicy {
  /** Maximum retry attempts after the initial attempt (0 disables retries). */
  maxRetries?: number;
  /** Initial exponential backoff delay in milliseconds (attempt 0). Default: 250. */
  baseDelayMs?: number;
  /** Upper bound in milliseconds for any backoff or Retry-After sleep. Default: 10_000. */
  maxDelayMs?: number;
  /** Jitter fraction in [0, 1] applied downward from the exponential ceiling. Default: 0.25. */
  jitterRatio?: number;
  /** Injectable RNG returning [0, 1) for deterministic testing. */
  random?: () => number;
  /** Injectable sleep implementation for fast unit tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RetryExecutionOptions {
  policy?: RetryPolicy;
  signal?: AbortSignal;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  getRetryAfterMs?: (error: unknown) => number | undefined;
}

export const DEFAULT_RETRY_POLICY: Required<
  Pick<RetryPolicy, "maxRetries" | "baseDelayMs" | "maxDelayMs" | "jitterRatio">
> = {
  maxRetries: 2,
  baseDelayMs: 250,
  maxDelayMs: 10_000,
  jitterRatio: 0.25,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException("The operation was aborted.", "AbortError")
  );
}

/**
 * Computes bounded exponential backoff with jitter, honoring an explicit
 * `retryAfterMs` (clamped to `[0, maxDelayMs]`) when present.
 */
export function computeBackoffDelayMs(
  attempt: number,
  policy: RetryPolicy = {},
  retryAfterMs?: number,
): number {
  const maxDelayMs = Math.max(
    0,
    Number.isFinite(policy.maxDelayMs)
      ? (policy.maxDelayMs as number)
      : DEFAULT_RETRY_POLICY.maxDelayMs,
  );
  if (
    retryAfterMs !== undefined &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs >= 0
  ) {
    return Math.round(Math.min(maxDelayMs, retryAfterMs));
  }
  const baseDelayMs = Math.max(
    0,
    Number.isFinite(policy.baseDelayMs)
      ? (policy.baseDelayMs as number)
      : DEFAULT_RETRY_POLICY.baseDelayMs,
  );
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** safeAttempt);
  const jitterRatio = clamp(
    policy.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio,
    0,
    1,
  );
  const rand = clamp((policy.random ?? Math.random)(), 0, 1);
  const spread = exponential * jitterRatio;
  const delay = exponential - spread + rand * spread;
  return Math.round(clamp(delay, 0, maxDelayMs));
}

/**
 * Sleeps for `ms` milliseconds, rejecting immediately if `signal` is already
 * aborted or aborts during the wait. Cleans up both timer and listener.
 */
export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultShouldRetry(error: unknown): boolean {
  return error instanceof ProviderError && error.retryable;
}

function defaultRetryAfterMs(error: unknown): number | undefined {
  return error instanceof ProviderError ? error.retryAfterMs : undefined;
}

/**
 * Runs `fn` with bounded exponential backoff + jitter on retryable failures,
 * honoring `Retry-After` and aborting immediately on `AbortSignal`.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryExecutionOptions = {},
): Promise<T> {
  const policy = options.policy;
  const maxRetries = Math.max(0, Math.floor(policy?.maxRetries ?? 0));
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;
  const getRetryAfterMs = options.getRetryAfterMs ?? defaultRetryAfterMs;
  const sleep = policy?.sleep ?? sleepWithSignal;
  const signal = options.signal;

  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      return await fn(attempt);
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      if (attempt >= maxRetries || !shouldRetry(error, attempt)) {
        throw error;
      }
      const delayMs = computeBackoffDelayMs(
        attempt,
        policy,
        getRetryAfterMs(error),
      );
      await sleep(delayMs, signal);
    }
  }
}
