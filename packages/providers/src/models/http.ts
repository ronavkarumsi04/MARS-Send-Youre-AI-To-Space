import type { ChatResponse, ChatToolCall } from "@mars/contracts";
import type { AdapterOptions } from "./adapter-types";
import { ProviderError, type ProviderErrorCode } from "./errors";

export type JsonObject = Record<string, unknown>;

type Fetcher = NonNullable<AdapterOptions["fetch"]>;

export function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function unexpectedResponseShape(providerId: string): ProviderError {
  return new ProviderError(
    providerId,
    "Provider returned an unexpected response shape.",
    { code: "invalid_response", retryable: false },
  );
}

/** A token count is reported only when it is an integer; otherwise it is unknown. */
export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value)
    ? value
    : undefined;
}

/** Reads `{ inputTokens, outputTokens }` from a usage object, or nothing unless both counts are reported. */
export function usageFrom(
  raw: unknown,
  inputKey: string,
  outputKey: string,
): ChatResponse["usage"] {
  const usage = asObject(raw);
  const inputTokens = tokenCount(usage[inputKey]);
  const outputTokens = tokenCount(usage[outputKey]);
  return inputTokens !== undefined && outputTokens !== undefined
    ? { inputTokens, outputTokens }
    : undefined;
}

/*
 * Tool-call policy shared by every adapter in both complete and stream mode:
 * a tool call needs a non-empty string id and name, and its arguments must be
 * a JSON object (an empty argument string means `{}`). A call that breaks
 * either rule fails the request with a non-retryable ProviderError; it is
 * never dropped, coerced to `{}`, or given a synthesized id.
 */

/** Decodes a JSON tool-argument string into an object, per the tool-call policy. */
export function parseToolArguments(
  raw: string,
  providerId: string,
): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    parsed = undefined;
  }
  if (isJsonObject(parsed)) return parsed;
  throw new ProviderError(
    providerId,
    "Provider returned invalid tool arguments.",
    { retryable: false },
  );
}

/** Validates a decoded tool call against the tool-call policy. */
export function requireToolCall(
  call: { id: unknown; name: unknown; arguments: unknown },
  providerId: string,
): ChatToolCall {
  const { id, name } = call;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof name !== "string" ||
    name.length === 0
  ) {
    throw new ProviderError(
      providerId,
      "Provider returned a tool call without an id or name.",
      { retryable: false },
    );
  }
  if (!isJsonObject(call.arguments)) {
    throw new ProviderError(
      providerId,
      "Provider returned invalid tool arguments.",
      { retryable: false },
    );
  }
  return { id, name, arguments: call.arguments };
}

export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? seconds * 1000 : undefined;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isNaN(timestamp)
    ? undefined
    : Math.max(0, timestamp - Date.now());
}

export function retryAfterFromHeaders(headers: Headers): number | undefined {
  const retryAfterMsHeader = headers.get("retry-after-ms")?.trim();
  if (retryAfterMsHeader) {
    const parsedMs = Number(retryAfterMsHeader);
    if (Number.isFinite(parsedMs) && parsedMs >= 0) return parsedMs;
  }
  return parseRetryAfter(headers.get("retry-after"));
}

export function isRetryableStatus(status: number | undefined): boolean {
  return (
    status === 408 ||
    status === 429 ||
    (status !== undefined && status >= 500 && status !== 501)
  );
}

function isQuotaBillingLabel(label: string): boolean {
  const normalized = label.toLowerCase();
  return /insufficient.?quota|billing|payment.?required|credit.?balance|out.?of.?credits|hard.?limit/.test(
    normalized,
  );
}

function isAuthLabel(label: string): boolean {
  const normalized = label.toLowerCase();
  return /invalid.?api.?key|authentication|unauthorized|invalid.?token|expired.?token/.test(
    normalized,
  );
}

function isForbiddenLabel(label: string): boolean {
  const normalized = label.toLowerCase();
  return /permission|forbidden|access.?denied/.test(normalized);
}

function statusFromLabel(label: string): number | undefined {
  const normalized = label.toLowerCase();
  if (isQuotaBillingLabel(normalized)) return 402;
  if (isAuthLabel(normalized)) return 401;
  if (isForbiddenLabel(normalized)) return 403;
  if (/rate.?limit|too.?many.?requests|quota/.test(normalized)) return 429;
  if (/timeout|timed.?out/.test(normalized)) return 408;
  if (/overload/.test(normalized)) return 529;
  if (/server|internal|unavailable/.test(normalized)) return 500;
  return undefined;
}

function envelopeLabels(error: JsonObject): string[] {
  const labels: string[] = [];
  if (typeof error.code === "string") labels.push(error.code);
  if (typeof error.type === "string") labels.push(error.type);
  return labels;
}

/** Maps a provider error envelope to an HTTP-like status: `status`, then `code`, then `type`. */
export function envelopeStatus(error: JsonObject): number | undefined {
  const status = error.status;
  if (typeof status === "number" && Number.isInteger(status)) return status;
  if (typeof status === "string" && /^\d{3}$/.test(status))
    return Number(status);
  const code = error.code;
  if (typeof code === "number" && Number.isInteger(code)) return code;
  if (typeof code === "string") {
    if (/^\d{3}$/.test(code)) return Number(code);
    const fromCode = statusFromLabel(code);
    if (fromCode !== undefined) return fromCode;
  }
  return typeof error.type === "string"
    ? statusFromLabel(error.type)
    : undefined;
}

export function hasErrorEnvelope(payload: JsonObject): boolean {
  return (
    Object.hasOwn(payload, "error") &&
    payload.error !== null &&
    typeof payload.error === "object"
  );
}

function formatHttpError(
  providerId: string,
  status: number | undefined,
  options: {
    apiKeyEnv?: string;
    retryAfterMs?: number;
    quotaBilling?: boolean;
  } = {},
): { code: ProviderErrorCode; message: string; retryable: boolean } {
  if (options.quotaBilling || status === 402) {
    const suffix = status !== undefined ? ` (HTTP ${status})` : "";
    return {
      code: "quota_exceeded",
      retryable: false,
      message: `Provider "${providerId}" quota or billing limit exceeded${suffix}: check your account credits or billing plan.`,
    };
  }
  if (status === 401) {
    const keyHint = options.apiKeyEnv
      ? `${options.apiKeyEnv} is set to a valid, active key`
      : "your API key is valid and active";
    return {
      code: "invalid_api_key",
      retryable: false,
      message: `Authentication failed for provider "${providerId}" (HTTP 401): check that ${keyHint}.`,
    };
  }
  if (status === 403) {
    return {
      code: "forbidden",
      retryable: false,
      message: `Access denied by provider "${providerId}" (HTTP 403): check API key permissions or model access.`,
    };
  }
  if (status === 404) {
    return {
      code: "not_found",
      retryable: false,
      message: `Provider "${providerId}" endpoint or model was not found (HTTP 404): verify the configured base URL and model ID.`,
    };
  }
  if (status === 408) {
    return {
      code: "timeout",
      retryable: true,
      message: `Provider "${providerId}" request timed out (HTTP 408): retry or increase the request timeout.`,
    };
  }
  if (status === 429) {
    const retryHint =
      options.retryAfterMs !== undefined && options.retryAfterMs > 0
        ? ` (retry after ${Math.ceil(options.retryAfterMs / 1000)}s)`
        : "";
    return {
      code: "rate_limit",
      retryable: true,
      message: `Provider "${providerId}" rate limit exceeded (HTTP 429)${retryHint}: wait before retrying or switch models.`,
    };
  }
  if (status === 501) {
    return {
      code: "bad_request",
      retryable: false,
      message: `Provider "${providerId}" does not support this operation (HTTP 501).`,
    };
  }
  if (status !== undefined && status >= 500) {
    return {
      code: "server_error",
      retryable: true,
      message: `Provider "${providerId}" encountered a temporary server error (HTTP ${status}): retry shortly or switch providers.`,
    };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return {
      code: "bad_request",
      retryable: false,
      message: `Provider "${providerId}" rejected the request (HTTP ${status}): check request parameters and model compatibility.`,
    };
  }
  return {
    code: "unknown",
    retryable: isRetryableStatus(status),
    message: `Provider "${providerId}" returned an error${status !== undefined ? ` (HTTP ${status})` : ""}.`,
  };
}

export function providerEnvelopeError(
  providerId: string,
  error: JsonObject,
  apiKeyEnv?: string,
): ProviderError {
  const status = envelopeStatus(error);
  const quotaBilling = envelopeLabels(error).some(isQuotaBillingLabel);
  const formatted = formatHttpError(providerId, status, {
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    quotaBilling,
  });
  return new ProviderError(providerId, formatted.message, {
    code: formatted.code,
    ...(status !== undefined ? { status } : {}),
    retryable: formatted.retryable,
    definitelyNoGeneration: status === 429 || quotaBilling,
  });
}

export interface ProviderRequest {
  providerId: string;
  fetch: Fetcher;
  url: string;
  headers: Headers;
  body?: JsonObject;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ProviderResponse {
  response: Response;
  /** Fires when the adapter's own request timeout elapses. */
  signal: AbortSignal;
  /** Caller-supplied cancellation signal, if any. */
  callerSignal: AbortSignal | undefined;
  /** Clears the request timeout; call once the body has been consumed. */
  cleanup: () => void;
}

function abortError(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException("The operation was aborted.", "AbortError")
  );
}

/** Sends a request whose timeout covers the response body until `cleanup`. */
export async function sendProviderRequest(
  request: ProviderRequest,
): Promise<ProviderResponse> {
  if (request.signal?.aborted) {
    throw abortError(request.signal);
  }
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), request.timeoutMs);
  const combinedSignal = request.signal
    ? AbortSignal.any([timeoutController.signal, request.signal])
    : timeoutController.signal;
  try {
    const response = await request.fetch(request.url, {
      method: request.body ? "POST" : "GET",
      headers: request.headers,
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      signal: combinedSignal,
    });
    return {
      response,
      signal: timeoutController.signal,
      callerSignal: request.signal,
      cleanup: () => clearTimeout(timer),
    };
  } catch {
    clearTimeout(timer);
    if (request.signal?.aborted) {
      throw abortError(request.signal);
    }
    if (timeoutController.signal.aborted) {
      throw new ProviderError(
        request.providerId,
        `Provider "${request.providerId}" request timed out: retry or increase the request timeout.`,
        { code: "timeout", retryable: true, timedOut: true },
      );
    }
    throw new ProviderError(
      request.providerId,
      `Provider "${request.providerId}" endpoint is unreachable: check network connectivity and the configured base URL.`,
      { code: "unreachable", retryable: true, timedOut: false },
    );
  }
}

export function assertOk(
  providerId: string,
  response: Response,
  apiKeyEnv?: string,
  quotaBilling = false,
): void {
  if (response.ok) return;
  const retryableStatus = !quotaBilling && isRetryableStatus(response.status);
  const retryAfterMs = retryableStatus
    ? retryAfterFromHeaders(response.headers)
    : undefined;
  const formatted = formatHttpError(providerId, response.status, {
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    quotaBilling,
  });
  throw new ProviderError(providerId, formatted.message, {
    code: formatted.code,
    status: response.status,
    retryable: formatted.retryable,
    definitelyNoGeneration: response.status === 429 || quotaBilling,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

/**
 * Checks an HTTP response status, peeking only at structured `error.code` /
 * `error.type` on HTTP 429 to distinguish non-retryable quota/billing exhaustion
 * from transient rate limits, without ever echoing response body text.
 */
export async function assertOkResponse(
  providerId: string,
  response: Response,
  apiKeyEnv?: string,
): Promise<void> {
  if (response.ok) return;
  let quotaBilling = false;
  if (response.status === 429) {
    try {
      const parsed = asObject(await response.json());
      const err = asObject(parsed.error);
      quotaBilling = envelopeLabels(err).some(isQuotaBillingLabel);
    } catch {
      // Non-JSON or unreadable error body: treat as a standard 429 rate limit.
    }
  } else {
    await response.body?.cancel().catch(() => undefined);
  }
  assertOk(providerId, response, apiKeyEnv, quotaBilling);
}

export async function readJson(
  providerId: string,
  response: Response,
  signal: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<JsonObject> {
  try {
    return asObject(await response.json());
  } catch {
    if (callerSignal?.aborted) {
      throw abortError(callerSignal);
    }
    if (signal.aborted) {
      throw new ProviderError(
        providerId,
        `Provider "${providerId}" request timed out: retry or increase the request timeout.`,
        { code: "timeout", retryable: true, timedOut: true },
      );
    }
    throw new ProviderError(providerId, "Provider returned invalid JSON.", {
      code: "invalid_response",
      status: response.status,
      retryable: false,
    });
  }
}

export function streamBody(
  providerId: string,
  response: Response,
): ReadableStream<Uint8Array> {
  if (!response.body) {
    throw new ProviderError(
      providerId,
      "Provider response had no stream body.",
      { code: "invalid_response", retryable: false },
    );
  }
  return response.body;
}

export function parseSseJson(providerId: string, data: string): JsonObject {
  try {
    return asObject(JSON.parse(data));
  } catch {
    throw new ProviderError(providerId, "Provider returned invalid SSE JSON.", {
      code: "invalid_response",
      retryable: false,
    });
  }
}

/**
 * Wraps a non-provider failure raised while reading a stream. Once text has
 * been emitted to the caller a retry would duplicate output, so the failure is
 * only retryable before the first delta (matching the router's `emitted` guard).
 */
export function streamFailure(
  providerId: string,
  cause: unknown,
  emittedContent: boolean,
  timedOut = false,
): ProviderError {
  if (cause instanceof ProviderError) return cause;
  return new ProviderError(providerId, "Provider stream failed or timed out.", {
    code: timedOut ? "timeout" : "stream_error",
    retryable: !emittedContent,
    timedOut,
  });
}

export interface SseFrame {
  event: string;
  data: string;
}

export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  const processLine = (rawLine: string): SseFrame | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      const frame =
        dataLines.length > 0
          ? { event: eventName, data: dataLines.join("\n") }
          : undefined;
      eventName = "";
      dataLines = [];
      return frame;
    }
    if (line.startsWith(":")) return undefined;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).replace(/^ /, "");
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    return undefined;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const frame = processLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (frame) yield frame;
        newline = buffer.indexOf("\n");
      }
      if (done) break;
    }
    if (buffer) {
      const frame = processLine(buffer);
      if (frame) yield frame;
    }
    if (dataLines.length > 0) {
      yield { event: eventName, data: dataLines.join("\n") };
    }
  } finally {
    reader.releaseLock();
  }
}
