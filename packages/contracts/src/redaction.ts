import { SECRET_TOKEN_PATTERNS } from "./secret-shapes";

const MASK = "[redacted]";
// Display boundaries also see quoted JSON, CLI arguments, URLs and provider
// formats not covered by the cross-language publishability policy.
const privateKey =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const tokens = [
  ...SECRET_TOKEN_PATTERNS.map((p) => new RegExp(p.source, p.flags + "g")),
  /(?<![a-z0-9])(?:sk-|xai-|gsk_|AIza|nvapi-|hf_|glpat-|npm_|csk-)[a-z0-9_-]{16,}/gi,
  /\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/gi,
];
const field = String.raw`(?:api[ _-]?key|(?:access|auth|refresh|id|session|private|api|security)?[ _-]?token|(?:client[ _-]?)?secret|password|passwd|authorization|cookie|aws_secret_access_key)`;
const sensitiveField = new RegExp(`(?:^|[_-])${field}$`, "i");
const pendingCredential = new RegExp(
  String.raw`(?:\b|_)(?:${field}[*_]{0,2}(?:\s*[:=]|\s*$)|(?:bearer|basic|api|access|auth|refresh|session|client|private|security|id)\s*$)|[?&](?:key|sig|signature)=|--\w`,
  "i",
);

/** A later delta could supply the value for one of these labels. */
export function hasCredentialContext(prefix: string) {
  return pendingCredential.test(prefix);
}
// A credential may wrap to the next line, but not into another setting.
const notNextSetting = String.raw`(?![ \t]*[\r\n]\s*(?:export[ \t]+)?[a-z_][\w.-]*[ \t]*(?:=[ \t]*[^=\s]|:[ \t]))`;
const assignment = new RegExp(
  String.raw`((?:(?:\b|_)(?!cookie:)${field}["']?[*_]{0,2}\s*[:=][*_]{0,2}${notNextSetting}|[?&](?:key|sig|signature)=|--${field}\s)\s*)(\\"(?:[^"\\]|\\[^"])*(?:\\"|$)|"(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)|(?:(?:Bearer|Basic|Token)\s+)?(?:\[redacted\]|[^\s"'&,;<>}]+))`,
  "gi",
);
const negatedStatus =
  /^not[ \t]+(?:required|needed|configured|set|provided)\.?[ \t]*(?:\r?\n|$)/i;

function maskCookies(text: string) {
  if (!/\bcookie:/i.test(text)) return text;
  // Delimit quoted examples at word boundaries, not at apostrophes inside
  // prose. A raw header covers its full line and any folded continuations.
  function header(line: string) {
    return line.replace(
      /(\bcookie:[ \t]*)([\s\S]*)/i,
      (match, prefix: string, value: string) =>
        value.trim() ? prefix + MASK : match,
    );
  }
  return text.replace(
    /(?:(?<![\p{L}\p{N}_])|(?=["'\x60](?:set-)?cookie:))(["'\x60])(?:\\.|(?!\1)[^\\\r\n])*\1(?![\p{L}\p{N}_])|\bcookie:[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/giu,
    (match, quote: string | undefined) =>
      quote ? quote + header(match.slice(1, -1)) + quote : header(match),
  );
}

function maskAssignments(text: string) {
  let out = "";
  let cursor = 0;
  let tailBoundary: RegExp | undefined;
  // Only extend an unquoted password through the gap before the next
  // assignment. Its label and value must be processed together.
  function gap(end: number) {
    const between = text.slice(cursor, end);
    if (!tailBoundary || /^[\s*_]*$/.test(between)) return between;
    const boundary = between.search(tailBoundary);
    const tail = boundary < 0 ? between : between.slice(0, boundary);
    // Preserve trailing syntax, never a brace inside a passphrase.
    const closing =
      /(?:[}\]]+,?|(?:<\/[\w:.-]+>)+)[ \t]*$/.exec(tail)?.[0] ?? "";
    if (boundary >= 0) return closing + between.slice(boundary);
    return closing || (end < text.length ? " " : "");
  }
  for (const match of text.matchAll(assignment)) {
    const [raw, prefix, value] = match;
    if (!prefix || !value) continue;
    out += gap(match.index);
    cursor = match.index + raw.length;
    tailBoundary = undefined;
    if (
      prefix.includes(":") &&
      negatedStatus.test(text.slice(match.index + prefix.length))
    ) {
      out += raw;
      continue;
    }
    const quote = /^(?:\\"|["'])/.exec(value)?.[0] ?? "";
    out += prefix + quote + MASK + quote;
    if (
      !quote &&
      value !== MASK &&
      /(?:password|passwd)[*_]{0,2}\s*:/i.test(prefix)
    ) {
      // Punctuation alone cannot end a plain-text passphrase. A closing
      // delimiter is meaningful only within a mapping or quoted example.
      const line = text.slice(
        text.lastIndexOf("\n", match.index - 1) + 1,
        match.index,
      );
      const mapping = line.lastIndexOf("{") > line.lastIndexOf("}");
      const quoted = (line.match(/["\x60]/g)?.length ?? 0) % 2 === 1;
      if (mapping)
        tailBoundary =
          /[\r\n"\\\x60]|\}(?=[ \t]*,[ \t]*\{)|[,;]?[ \t,;][\w.-]+[ \t]*[:=]/;
      else if (quoted) tailBoundary = /[\r\n"\\\x60]|[ \t][\w.-]+[ \t]*[:=]/;
      else tailBoundary = /[\r\n]|[ \t][\w.-]+[ \t]*[:=]/;
    }
  }
  return out + gap(text.length);
}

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
  let out = maskCookies(text.replace(privateKey, MASK));
  for (const value of known.length > 1
    ? known.toSorted((a, b) => b.length - a.length)
    : known) {
    out = maskLiteral(out, value);
  }
  out = out.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  out = maskAssignments(out).replace(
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
