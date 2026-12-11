import type { InventoryFile, RankedCandidates } from "./types";

// Portions adapted from Aider; see packages/context/NOTICE.
export function rankFiles(
  files: readonly InventoryFile[],
  mentionedFiles: ReadonlySet<string>,
  mentionedIdents: ReadonlySet<string>,
  query: string,
  maxCandidates: number,
  check: () => void,
): RankedCandidates {
  const sorted = [...files].sort((left, right) =>
    compare(left.path, right.path),
  );
  const queryIdentifiers = query.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
  const exactQueryTerms = new Set(
    queryIdentifiers
      .map((term) => term.toLowerCase())
      .filter((term) => term.length >= 3),
  );
  const codeQueryTerms = new Set(
    [
      ...query.matchAll(
        /`([A-Za-z_$][\w$]*)(?:\(\))?`|\b([A-Za-z_$][\w$]*)\s*\(/g,
      ),
    ].map((match) => (match[1] ?? match[2] ?? "").toLowerCase()),
  );
  const queryPaths = new Set(
    (query.match(/[\w./@-]+/g) ?? []).map((path) =>
      path.replace(/^\.\//, "").replace(/\.+$/, ""),
    ),
  );
  const querySubwords = new Set(queryIdentifiers.flatMap(identifierSubwords));
  const normalizedMentions = new Set(
    [...mentionedIdents].map((ident) => ident.toLowerCase()),
  );
  const defines = new Map<string, Set<string>>();
  const references = new Map<string, Map<string, number>>();
  for (const file of sorted) {
    for (const definition of file.defs) {
      const definers = defines.get(definition.name) ?? new Set<string>();
      definers.add(file.path);
      defines.set(definition.name, definers);
    }
    for (const [ident, count] of file.refs) {
      const referencers = references.get(ident) ?? new Map<string, number>();
      referencers.set(file.path, count);
      references.set(ident, referencers);
    }
  }
  if (references.size === 0) {
    for (const [ident, definers] of defines) {
      references.set(ident, new Map([...definers].map((path) => [path, 1])));
    }
  }

  const personalization = new Map<string, number>();
  const base = sorted.length > 0 ? 100 / sorted.length : 0;
  for (const file of sorted) {
    let amount = 0;
    if (mentionedFiles.has(file.path)) amount = base;
    const pathParts = file.path.toLowerCase().split("/");
    const basename = pathParts.at(-1) ?? "";
    const basenameWithoutExtension = basename.replace(/\.[^.]*$/, "");
    if (
      [...pathParts, basename, basenameWithoutExtension].some((part) => {
        return normalizedMentions.has(part) || exactQueryTerms.has(part);
      }) ||
      [...pathParts, basename, basenameWithoutExtension].some((part) =>
        sharesSubword(part, querySubwords),
      )
    ) {
      amount += base;
    }
    if (
      file.defs.some(
        (definition) =>
          normalizedMentions.has(definition.name.toLowerCase()) ||
          exactQueryTerms.has(definition.name.toLowerCase()),
      )
    ) {
      amount += base;
    }
    if (
      file.defs.some((definition) =>
        sharesSubword(definition.name, querySubwords),
      )
    ) {
      amount += 0.5 * base;
    }
    if (amount > 0) personalization.set(file.path, amount);
  }

  const weightedEdges = new Map<string, number>();
  const edgesByIdent: Array<{
    source: string;
    target: string;
    ident: string;
    weight: number;
  }> = [];
  const nodes = new Set<string>();
  for (const ident of [...defines.keys()].sort(compare)) {
    const definers = [...(defines.get(ident) ?? [])].sort(compare);
    const referencers = references.get(ident);
    if (!referencers) {
      for (const definer of definers) {
        addEdge(definer, definer, ident, 0.1);
      }
      continue;
    }
    let multiplier = 1;
    const exactMention =
      normalizedMentions.has(ident.toLowerCase()) ||
      exactQueryTerms.has(ident.toLowerCase());
    if (exactMention) multiplier *= 10;
    else if (sharesSubword(ident, querySubwords)) multiplier *= 3;
    const hasCaseShape =
      (ident.includes("_") && /[A-Za-z]/.test(ident)) ||
      (ident.includes("-") && /[A-Za-z]/.test(ident)) ||
      (/[A-Z]/.test(ident) && /[a-z]/.test(ident));
    if (hasCaseShape && ident.length >= 8) multiplier *= 10;
    if (ident.startsWith("_")) multiplier *= 0.1;
    if (definers.length > 5) multiplier *= 0.1;
    for (const [referencer, count] of [...referencers].sort(([a], [b]) =>
      compare(a, b),
    )) {
      for (const definer of definers) {
        const weight =
          multiplier *
          (mentionedFiles.has(referencer) ? 50 : 1) *
          Math.sqrt(count);
        addEdge(referencer, definer, ident, weight);
      }
    }
  }

  const nodeList = [...nodes].sort(compare);
  const ranks = pageRank(nodeList, weightedEdges, personalization, check);
  const distribution = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const [key, weight] of weightedEdges) {
    const separator = key.indexOf("\0");
    const source = key.slice(0, separator);
    outgoing.set(source, (outgoing.get(source) ?? 0) + weight);
  }
  for (const edge of edgesByIdent) {
    const totalOutgoing = outgoing.get(edge.source) ?? 0;
    if (totalOutgoing <= 0) continue;
    const key = `${edge.target}\0${edge.ident}`;
    distribution.set(
      key,
      (distribution.get(key) ?? 0) +
        ((ranks.get(edge.source) ?? 0) * edge.weight) / totalOutgoing,
    );
  }

  const fileRanks = new Map<string, number>();
  const candidates: RankedCandidates["candidates"] = [];
  let truncated = false;
  const sortCandidates = (
    left: (typeof candidates)[number],
    right: (typeof candidates)[number],
  ) =>
    right.rank - left.rank ||
    compare(left.path, right.path) ||
    (left.type === "symbol" && right.type === "symbol"
      ? compare(left.definition.name, right.definition.name) ||
        left.definition.line - right.definition.line
      : 0);
  for (const file of sorted) {
    check();
    if (candidates.length > 2 * maxCandidates) {
      candidates.sort(sortCandidates);
      candidates.length = maxCandidates;
      truncated = true;
    }
    const basename = file.path.split("/").at(-1) ?? "";
    const pathScore = mentionedFiles.has(file.path)
      ? 32
      : queryPaths.has(file.path) && /[/.]/.test(file.path)
        ? 24
        : basename.includes(".") && queryPaths.has(basename)
          ? 8
          : 0;
    fileRanks.set(file.path, pathScore + (ranks.get(file.path) ?? 0));
    if (file.defs.length === 0) {
      candidates.push({
        type: "file",
        path: file.path,
        rank: fileRanks.get(file.path) ?? 0,
      });
      continue;
    }
    for (const definition of file.defs) {
      const name = definition.name.toLowerCase();
      const words = new Set(identifierSubwords(definition.name));
      const matches = [...words].filter((word) =>
        querySubwords.has(word),
      ).length;
      const relevance =
        normalizedMentions.has(name) || codeQueryTerms.has(name)
          ? 12
          : Math.max(
              exactQueryTerms.has(name) ? 2 : 0,
              matches === 0 ? 0 : Math.min(6, matches) + matches / words.size,
            );
      candidates.push({
        type: "symbol",
        path: file.path,
        definition,
        rank:
          pathScore +
          relevance +
          (distribution.get(`${file.path}\0${definition.name}`) ?? 0),
      });
    }
  }
  candidates.sort(sortCandidates);
  return {
    candidates: candidates.slice(0, maxCandidates),
    fileRanks,
    truncated: truncated || candidates.length > maxCandidates,
  };

  function addEdge(
    source: string,
    target: string,
    ident: string,
    weight: number,
  ): void {
    nodes.add(source);
    nodes.add(target);
    const key = `${source}\0${target}`;
    weightedEdges.set(key, (weightedEdges.get(key) ?? 0) + weight);
    edgesByIdent.push({ source, target, ident, weight });
  }
}

function pageRank(
  nodes: readonly string[],
  weights: ReadonlyMap<string, number>,
  personalization: ReadonlyMap<string, number>,
  check: () => void,
): Map<string, number> {
  if (nodes.length === 0) return new Map();
  const sumPersonalization = nodes.reduce(
    (total, node) => total + (personalization.get(node) ?? 0),
    0,
  );
  const vector = new Map(
    nodes.map((node) => [
      node,
      sumPersonalization > 0
        ? (personalization.get(node) ?? 0) / sumPersonalization
        : 1 / nodes.length,
    ]),
  );
  const outgoing = new Map<string, number>();
  for (const [key, weight] of weights) {
    const source = key.slice(0, key.indexOf("\0"));
    outgoing.set(source, (outgoing.get(source) ?? 0) + weight);
  }
  const incomingEdges = new Map<
    string,
    Array<{ source: string; normalizedWeight: number }>
  >();
  for (const [key, weight] of weights) {
    const separator = key.indexOf("\0");
    const source = key.slice(0, separator);
    const target = key.slice(separator + 1);
    const edges = incomingEdges.get(target) ?? [];
    edges.push({
      source,
      normalizedWeight: weight / (outgoing.get(source) ?? 1),
    });
    incomingEdges.set(target, edges);
  }
  for (const edges of incomingEdges.values()) {
    edges.sort((left, right) => compare(left.source, right.source));
  }
  let rank = new Map(vector);
  for (let iteration = 0; iteration < 100; iteration += 1) {
    let dangling = 0;
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index] as string;
      if (!outgoing.has(node)) dangling += rank.get(node) ?? 0;
    }
    const next = new Map<string, number>();
    let index = 0;
    for (const node of nodes) {
      let incoming = 0;
      for (const edge of incomingEdges.get(node) ?? []) {
        incoming += (rank.get(edge.source) ?? 0) * edge.normalizedWeight;
      }
      next.set(
        node,
        0.15 * (vector.get(node) ?? 0) +
          0.85 * (incoming + dangling * (vector.get(node) ?? 0)),
      );
      index += 1;
      if (index % 1000 === 0) check();
    }
    let difference = 0;
    for (const node of nodes) {
      difference += Math.abs((next.get(node) ?? 0) - (rank.get(node) ?? 0));
    }
    rank = next;
    if (difference < nodes.length * 1e-6) break;
  }
  return rank;
}

function normalizeQueryTerm(term: string): string {
  const normalized = term.toLowerCase();
  return normalized.length > 3 && normalized.endsWith("s")
    ? normalized.slice(0, -1)
    : normalized;
}

function identifierSubwords(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z]+/)
    .map(normalizeQueryTerm)
    .filter((part) => part.length >= 3);
}

function sharesSubword(
  identifier: string,
  querySubwords: ReadonlySet<string>,
): boolean {
  return identifierSubwords(identifier).some((part) => querySubwords.has(part));
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
