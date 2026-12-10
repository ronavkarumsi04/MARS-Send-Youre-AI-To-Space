const REDACTED = "[REDACTED]";

const HEADER_SECRET_PATTERN =
  /\b(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s,;'"`]+/gi;
const API_KEY_HEADER_PATTERN =
  /\b((?:x-api-key|api-key|x-goog-api-key|x-auth-token|proxy-authorization)\s*:\s*)[^\s,;'"`]+/gi;
const BEARER_TOKEN_PATTERN = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const QUERY_SECRET_PATTERN =
  /([?&](?:api_?key|key|token|access_token|auth|secret)=)[^&#\s]+/gi;
const URL_USERINFO_PATTERN = /(https?:\/\/)[^/\s@:]+:[^/\s@]+@/gi;
const KNOWN_KEY_PREFIX_PATTERN =
  /\b(?:sk-(?:ant|proj|or-v1)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

/**
 * Redacts API keys, auth headers, bearer tokens, URL credentials, and any
 * caller-supplied secret values from diagnostic or error text.
 */
export function redactSecrets(
  text: string,
  extraSecrets?: readonly (string | undefined)[],
): string {
  let result = text;
  if (extraSecrets?.length) {
    const unique = [
      ...new Set(
        extraSecrets.filter(
          (value): value is string =>
            typeof value === "string" && value.trim().length > 0,
        ),
      ),
    ].sort((left, right) => right.length - left.length);
    for (const secret of unique) {
      result = result.split(secret).join(REDACTED);
    }
  }
  result = result
    .replace(HEADER_SECRET_PATTERN, `$1${REDACTED}`)
    .replace(API_KEY_HEADER_PATTERN, `$1${REDACTED}`)
    .replace(BEARER_TOKEN_PATTERN, `$1${REDACTED}`)
    .replace(QUERY_SECRET_PATTERN, `$1${REDACTED}`)
    .replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`)
    .replace(KNOWN_KEY_PREFIX_PATTERN, REDACTED);
  return result;
}
