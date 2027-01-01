import { plainLine } from "./plain-text";

/**
 * Outpost search (ROADMAP §8.C #19).
 *
 * Find text in messages, artifacts and file excerpts across Outposts. The
 * search is literal and case-insensitive: query text is never treated as a
 * regular expression. Every returned snippet is plain text, bounded and
 * stripped of control characters.
 */

export const OUTPOST_SEARCH_SCHEMA = "mars.outpost-search/v1";
export const MAX_SEARCH_QUERY_CHARS = 200;
export const MAX_SEARCH_TERMS = 8;
export const MAX_SEARCH_DOCUMENTS = 10_000;
export const MAX_SEARCH_TEXT_CHARS = 1_048_576;
export const DEFAULT_SEARCH_LIMIT = 50;
export const MAX_SEARCH_LIMIT = 200;
export const DEFAULT_SNIPPET_CHARS = 160;

export const SEARCH_DOCUMENT_KINDS = ["message", "artifact", "file"] as const;
export type SearchDocumentKind = (typeof SEARCH_DOCUMENT_KINDS)[number];

export interface OutpostSearchDocument {
  outpost_id: string;
  outpost_title?: string;
  kind: SearchDocumentKind;
  id: string;
  text: string;
  updated_at: string;
}

export interface OutpostSearchHit {
  outpost_id: string;
  outpost_title: string;
  kind: SearchDocumentKind;
  id: string;
  snippet: string;
  score: number;
  matched_terms: string[];
  updated_at: string;
}

export interface OutpostSearchValue {
  query: string;
  hits: OutpostSearchHit[];
  total: number;
  truncated: boolean;
}

export type OutpostSearchResult =
  | { ok: true; value: OutpostSearchValue }
  | { ok: false; error: string };

const TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

const ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

function validId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

function cleanSnippetText(value: string): string {
  return plainLine(value);
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return count;
    count += 1;
    from = index + needle.length;
  }
}

/**
 * Search the supplied Outpost documents. Malformed documents fail closed.
 * The function is pure and deterministic.
 */
export function searchOutposts(
  documents: readonly OutpostSearchDocument[],
  queryInput: string,
  options: { limit?: number; snippet_chars?: number } = {},
): OutpostSearchResult {
  if (!Array.isArray(documents)) {
    return { ok: false, error: "Search documents are invalid." };
  }
  if (documents.length > MAX_SEARCH_DOCUMENTS) {
    return { ok: false, error: "Too many search documents." };
  }
  if (typeof queryInput !== "string") {
    return { ok: false, error: "Search query is invalid." };
  }
  const query = queryInput.normalize("NFC").replace(/\s+/g, " ").trim();
  if (query.length === 0) {
    return { ok: false, error: "Search query is empty." };
  }
  if (Array.from(query).length > MAX_SEARCH_QUERY_CHARS) {
    return { ok: false, error: "Search query is too long." };
  }
  const terms = [
    ...new Set(
      query
        .toLowerCase()
        .split(" ")
        .filter((term) => term.length > 0),
    ),
  ];
  if (terms.length > MAX_SEARCH_TERMS) {
    return { ok: false, error: "Search query has too many terms." };
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return { ok: false, error: "Search options are invalid." };
  }
  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    return { ok: false, error: "Search result limit is invalid." };
  }
  const snippetChars = options.snippet_chars ?? DEFAULT_SNIPPET_CHARS;
  if (
    !Number.isInteger(snippetChars) ||
    snippetChars < 40 ||
    snippetChars > 400
  ) {
    return { ok: false, error: "Search snippet length is invalid." };
  }
  const phrase = query.toLowerCase();

  const scored: OutpostSearchHit[] = [];
  for (const doc of documents) {
    if (!doc || typeof doc !== "object") {
      return { ok: false, error: "A search document is invalid." };
    }
    if (
      !validId(doc.outpost_id) ||
      !validId(doc.id) ||
      !(SEARCH_DOCUMENT_KINDS as readonly string[]).includes(doc.kind) ||
      !isTimestamp(doc.updated_at) ||
      typeof doc.text !== "string" ||
      doc.text.length > MAX_SEARCH_TEXT_CHARS
    ) {
      return { ok: false, error: "A search document is invalid." };
    }
    if (
      doc.outpost_title !== undefined &&
      (typeof doc.outpost_title !== "string" || doc.outpost_title.length > 500)
    ) {
      return { ok: false, error: "A search document title is invalid." };
    }
    const haystack = doc.text.normalize("NFC").toLowerCase();
    let allMatch = true;
    let termOccurrences = 0;
    const matchedTerms: string[] = [];
    let firstIndex = -1;
    for (const term of terms) {
      const index = haystack.indexOf(term);
      if (index < 0) {
        allMatch = false;
        break;
      }
      matchedTerms.push(term);
      termOccurrences += countOccurrences(haystack, term);
      if (firstIndex < 0 || index < firstIndex) firstIndex = index;
    }
    if (!allMatch) continue;
    const phraseOccurrences = countOccurrences(haystack, phrase);
    const score = phraseOccurrences * 10 + termOccurrences;
    const anchor = Math.max(0, firstIndex);
    const normalizedText = doc.text.normalize("NFC");
    const chars = Array.from(normalizedText);
    const anchorCp = Array.from(normalizedText.slice(0, anchor)).length;
    const span = Math.max(1, Math.min(snippetChars, chars.length));
    let start = Math.max(0, anchorCp - Math.floor(span / 2));
    if (start + span > chars.length) {
      start = Math.max(0, chars.length - span);
    }
    const end = Math.min(chars.length, start + span);
    const body = cleanSnippetText(chars.slice(start, end).join(""));
    const leading = start > 0;
    const trailing = end < chars.length;
    const budget = Math.max(
      1,
      snippetChars - (leading ? 1 : 0) - (trailing ? 1 : 0),
    );
    const bounded = Array.from(body).slice(0, budget).join("").trimEnd();
    const snippet = `${leading ? "…" : ""}${bounded}${trailing ? "…" : ""}`;
    const cleanedTitle =
      typeof doc.outpost_title === "string" && doc.outpost_title.trim()
        ? cleanSnippetText(doc.outpost_title)
        : "";
    const title = cleanedTitle
      ? Array.from(cleanedTitle).slice(0, 80).join("")
      : "Outpost";
    scored.push({
      outpost_id: doc.outpost_id,
      outpost_title: title || "Outpost",
      kind: doc.kind,
      id: doc.id,
      snippet,
      score,
      matched_terms: matchedTerms,
      updated_at: doc.updated_at,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
      a.outpost_id.localeCompare(b.outpost_id) ||
      a.kind.localeCompare(b.kind) ||
      a.id.localeCompare(b.id),
  );
  const total = scored.length;
  const hits = scored.slice(0, limit);
  return {
    ok: true,
    value: { query, hits, total, truncated: total > hits.length },
  };
}
