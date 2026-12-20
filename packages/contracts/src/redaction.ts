import { SECRET_TOKEN_PATTERNS } from "./secret-shapes";

const MASK = "[redacted]";
// Display boundaries also see quoted JSON, CLI arguments, URLs and provider
// formats not covered by the cross-language publishability policy.
const tokens = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  ...SECRET_TOKEN_PATTERNS.map((p) => new RegExp(p.source, p.flags + "g")),
  /(?<![a-z0-9])(?:sk-|xai-|gsk_|AIza|nvapi-|hf_|glpat-|npm_|csk-)[a-z0-9_-]{16,}/gi,
  /\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/gi,
];
const field = String.raw`(?:api[ _-]?key|(?:access|auth|refresh|id|session|private|api|security)?[ _-]?token|(?:client[ _-]?)?secret|password|passwd|authorization|cookie|aws_secret_access_key)`;
const sensitiveField = new RegExp(`(?:^|[_-])${field}$`, "i");
const pendingCredential = new RegExp(
  String.raw`(?:\b|_)(?:${field}(?:\s*[:=]|\s*$)|(?:bearer|basic|api|access|auth|refresh|session|client|private|security|id)\s*$)|[?&](?:key|sig|signature)=|--\w`,
  "i",
);

/** A later delta could supply the value for one of these labels. */
export function hasCredentialContext(prefix: string) {
  return pendingCredential.test(prefix);
}
const assignment = new RegExp(
  String.raw`((?:(?:\b|_)${field}["']?\s*[:=]|[?&](?:key|sig|signature)=|--${field}\s)\s*)("(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)|(?:(?:Bearer|Basic|Token)\s+)?(?:\[redacted\]|[^\s"'&,;<>}]+))`,
  "gi",
);

export function isCredentialField(name: string) {
  return sensitiveField.test(name);
}

function maskLiteral(text: string, value: string) {
  if (!value) return text;
  const clean = text.replaceAll(value, MASK);
  if (!clean.includes("%") || /[\uD800-\uDFFF]/u.test(value)) return clean;
  const encoded = encodeURIComponent(value);
  return encoded === value ? clean : clean.replaceAll(encoded, MASK);
}

export function redactSecrets(
  text: string,
  known: readonly string[] = [],
): string {
  if (!text) return text;
  let out = text;
  for (const value of known.length > 1
    ? known.toSorted((a, b) => b.length - a.length)
    : known) {
    out = maskLiteral(out, value);
  }
  out = out
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/(\bcookie:\s*)[^\r\n"']+/gi, "$1[redacted]")
    .replace(assignment, (_match, prefix: string, value: string) => {
      const quote = value.startsWith('"')
        ? '"'
        : value.startsWith("'")
          ? "'"
          : "";
      return prefix + quote + MASK + quote;
    })
    .replace(
      /\b(?:Bearer\s+(?!(?:authentication|auth|tokens?)(?![a-z0-9._~+/=-]))[a-z0-9._~+/=-]+|Basic\s+(?!authentication(?![a-z0-9._~+/=-]))[a-z0-9._~+/=-]{8,})/gi,
      MASK,
    );
  for (const pattern of tokens) out = out.replace(pattern, MASK);
  return out;
}

/** Collect only credential variables; never forward this list to clients. */
export function secretValues(
  env: Record<string, string | undefined>,
): string[] {
  return [
    ...new Set(
      Object.entries(env).flatMap(([name, value]) =>
        value && isCredentialField(name) ? [value] : [],
      ),
    ),
  ];
}

/** Copy JSON-shaped diagnostic data without editing the live request or serialized syntax. */
export function redactData<T>(value: T, known: readonly string[] = []): T {
  function copy(item: unknown, sensitive = false): unknown {
    if (typeof item === "string")
      return sensitive ? MASK : redactSecrets(item, known);
    if (Array.isArray(item)) return item.map((child) => copy(child, sensitive));
    if (
      item &&
      typeof item === "object" &&
      (Object.getPrototypeOf(item) === Object.prototype ||
        Object.getPrototypeOf(item) === null)
    ) {
      return Object.fromEntries(
        Object.entries(item).map(([key, child]) => [
          redactSecrets(key, known),
          copy(child, sensitive || isCredentialField(key)),
        ]),
      );
    }
    return item;
  }
  return copy(value) as T;
}
