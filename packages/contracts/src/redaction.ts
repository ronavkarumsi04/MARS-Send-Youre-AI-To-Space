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
const assignedField = String.raw`${field}["']?[*_]{0,2}\s*[:=][*_]{0,2}`;
// A quoted label closes before the separator. Otherwise the entire
// quoted string is the previous field's value, even if it starts "token=".
const followingCredential = new RegExp(
  String.raw`^(?:--${field}\s|[+*_\x60-]{0,4}(["']?)(?:[\w.-]+[_.-])?${field}\1[*_]{0,2}\s*[:=])`,
  "i",
);
const assignment = new RegExp(
  String.raw`((?:(?:\b|_)(?!cookie:|authorization:[ \t]*["'\x60])${assignedField}|[?&](?:key|sig|signature)=|--${field}\s)\s*)(\\"(?:[^"\\]|\\[^"])*(?:\\"|$)|"(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)|(?:(?:Bearer|Basic|Token)\s+)?(?:\[redacted\]|[^\s"'&,;<>}]+))`,
  "gi",
);
const negatedStatus =
  /^not[ \t]+(?:required|needed|configured|set|provided)\.?[ \t]*(?:\r?\n|$)/i;

// Additions don't belong to the old file, and deletions don't belong to
// the new one. Context lines can continue a header on either side.
function maskDiffFolds(text: string) {
  if (!/^[+-]/m.test(text)) return text;
  let oldIndent: number | undefined;
  let newIndent: number | undefined;
  return text
    .split("\n")
    .map((line) => {
      const marker = line[0];
      if (marker !== "+" && marker !== "-" && marker !== " ") {
        oldIndent = newIndent = undefined;
        return line;
      }
      const content = line.slice(1);
      // Whitespace-only folds add no value but the header is still open.
      if (/^[ \t]+\r?$/.test(content)) return line;
      const header =
        /^[ \t]*(?:(?:set-)?cookie|(?:proxy-)?authorization):/i.test(content);
      // A sibling YAML key or Markdown bullet is not a continuation.
      const indent = content.search(/[^ \t]/);
      const oldFold =
        marker !== "+" && oldIndent !== undefined && indent > oldIndent;
      const newFold =
        marker !== "-" && newIndent !== undefined && indent > newIndent;
      if (marker !== "+" && !oldFold) oldIndent = header ? indent : undefined;
      if (marker !== "-" && !newFold) newIndent = header ? indent : undefined;
      const folded = oldFold || newFold;
      return folded ? marker + content.replace(/\S[^\r\n]*/, MASK) : line;
    })
    .join("\n");
}

function maskHeaders(text: string): string {
  if (!/\b(?:cookie|authorization):/i.test(text)) return text;
  // Delimit quoted examples at word boundaries, not at apostrophes inside
  // prose. A raw header covers its full line and any folded continuations.
  function header(line: string) {
    let out = "";
    let cursor = 0;
    // A JSON string can itself contain quoted shell arguments.
    const names =
      /(\\?["'\x60])?\b(?:(?:set-)?cookie|(?:proxy-)?authorization):[ \t]*/gi;
    for (const match of line.matchAll(names)) {
      if (match.index < cursor) continue;
      const start = match.index + match[0].length;
      const quote = match[1];
      const close = quote ? line.indexOf(quote, start) : -1;
      const end = close < 0 ? line.length : close;
      const value = line.slice(start, end);
      out += line.slice(cursor, start) + (value.trim() ? MASK : value);
      cursor = end;
      if (cursor === line.length) break;
    }
    return out + line.slice(cursor);
  }
  return maskDiffFolds(text).replace(
    /^[+-][ \t]*(?:(?:set-)?cookie|(?:proxy-)?authorization):[^\r\n]*|(?:(?<![\p{L}\p{N}_])|(?=["'\x60](?:(?:set-)?cookie|(?:proxy-)?authorization):))(["'\x60])(?:\\.|(?!\1)[^\\\r\n])*\1(?![\p{L}\p{N}_])|\b(?:cookie|authorization):[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/gimu,
    (match, quote: string | undefined) => {
      if (!quote) return header(match);
      if (quote === '"' && /\\[rn]/.test(match)) {
        // Diff cards encode the same line boundaries inside a JSON string.
        try {
          const decoded: string = JSON.parse(match);
          if (/[\r\n]/.test(decoded)) {
            const safe = maskHeaders(decoded);
            return safe === decoded ? match : JSON.stringify(safe);
          }
        } catch {
          // Treat non-JSON quoted strings as plain text below.
        }
      }
      return quote + header(match.slice(1, -1)) + quote;
    },
  );
}

function startsSetting(prefix: string, rest: string) {
  // Re-scan the next credential from its label, regardless of how the
  // previous empty field was written (e.g. TOKEN= followed by Password:).
  if (followingCredential.test(rest)) return true;
  // Match the label's syntax and indentation first. An arbitrary lower-case
  // word followed by '=' can be part of a wrapped password, even after a gap.
  const env = /=\s*\n$/.test(prefix);
  if (!env && !/:\s*\n[ \t]*$/.test(prefix)) return false;
  if (env && /^export[ \t]+[a-z_]\w*[ \t]*=/i.test(rest)) return true;
  const setting = env
    ? /^([a-z_]\w*)[ \t]*=[ \t]*([^=\s][^\r\n]*)/i.exec(rest)
    : /^([a-z_][\w.-]*):[ \t]+([^\r\n]+)/i.exec(rest);
  if (!setting) return false;
  const [, key, value] = setting;
  if (!key || !value) return false;
  if (env && /^[A-Z_][A-Z0-9_]*$/.test(key)) return true;
  const scalar = value.trimEnd();
  return (
    (/^endpoint$/i.test(key) &&
      /^(?:https?:\/\/)?[\w.-]+(?::\d+)?(?:\/\S*)?$/i.test(scalar)) ||
    ((/(?:^|[_-])(?:port|count|timeout|limit|retries)$/i.test(key) ||
      (!env && /^[a-z]+(?:[_.-][a-z]+)+$/i.test(key))) &&
      /^\d+$/.test(scalar)) ||
    ((!env || /(?:^|[_-])(?:enabled|disabled|debug)$/i.test(key)) &&
      /^(?:true|false)$/i.test(scalar)) ||
    (/^(?:(?:host|user)(?:name)?|mode)$/i.test(key) && /^[\w.-]+$/.test(scalar))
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
  const fields = new RegExp(assignment);
  for (let match = fields.exec(text); match; match = fields.exec(text)) {
    const [raw, prefix, value] = match;
    if (!prefix || !value) continue;
    out += gap(match.index);
    cursor = match.index + raw.length;
    tailBoundary = undefined;
    const next = match.index + prefix.length;
    if (prefix.includes("\n") && startsSetting(prefix, text.slice(next))) {
      out += prefix;
      fields.lastIndex = next;
      cursor = next;
      continue;
    }
    if (prefix.includes(":") && negatedStatus.test(text.slice(next))) {
      out += raw;
      continue;
    }
    const quote = /^(?:\\"|["'])/.exec(value)?.[0] ?? "";
    out += prefix + quote + MASK + quote;
    if (
      !quote &&
      value !== MASK &&
      /(?:password|passwd)[*_]{0,2}\s*[:=]/i.test(prefix)
    ) {
      // Punctuation alone cannot end a plain-text passphrase. A closing
      // delimiter is meaningful only within a mapping or quoted example.
      const line = text.slice(
        text.lastIndexOf("\n", match.index - 1) + 1,
        match.index,
      );
      const mapping = line.lastIndexOf("{") > line.lastIndexOf("}");
      const quoted = (line.match(/["\x60]/g)?.length ?? 0) % 2 === 1;
      if (/[?&]/.test(text.charAt(match.index - 1)))
        tailBoundary = /[\s&#"'\\\x60]/;
      else if (mapping)
        tailBoundary =
          /[\r\n"\\\x60]|\}(?=[ \t]*,[ \t]*\{)|[,;]?[ \t,;][\w.-]+[ \t]*[:=]/;
      else if (quoted) tailBoundary = /[\r\n"\\\x60]|[ \t][\w.-]+[ \t]*[:=]/;
      else if (/(?:^|[\s(])'[^']*$/.test(line))
        tailBoundary = /[\r\n']|[ \t][\w.-]+[ \t]*[:=]/;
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
  let out = maskHeaders(text.replace(privateKey, MASK));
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
