import { conservativeTokenCounter, type TokenCounter } from "@mars/context";
import { indexGraph, QUERY_LIMITS } from "./graph";
import type {
  GraphCommunity,
  GraphEdge,
  GraphNode,
  KnowledgeGraphArtifact,
} from "./schema";

export interface SubgraphRetrievalOptions {
  query: string;
  mentioned_files?: readonly string[];
  mentioned_symbols?: readonly string[];
  max_tokens: number;
  max_hops?: number;
  token_counter?: TokenCounter;
}

const confidence = { EXTRACTED: 1, INFERRED: 0.55, AMBIGUOUS: 0.2 };
const pathMention = /[\p{L}\p{N}_@.-]+(?:\/[\p{L}\p{N}_@.-]+)+/gu;
const normalize = (text: string) =>
  text.toLowerCase().replaceAll("\\", "/").replace(/^\.\//, "");
const terms = (text: string) =>
  new Set(
    text
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [],
  );
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const clean = (value: string) => value.replace(/[\r\n\t]/g, " ");

export function retrieveRelevantSubgraph(
  artifact: KnowledgeGraphArtifact,
  options: SubgraphRetrievalOptions,
) {
  const { max_tokens, max_hops = 2 } = options;
  if (
    !Number.isSafeInteger(max_tokens) ||
    max_tokens < 0 ||
    !Number.isSafeInteger(max_hops) ||
    max_hops < 0 ||
    max_hops > QUERY_LIMITS.max_depth
  )
    throw new RangeError("Invalid graph retrieval budget or hop limit");

  const index = indexGraph(artifact);
  const files = new Set(options.mentioned_files?.map(normalize));
  const symbols = new Set(options.mentioned_symbols?.map(normalize));
  const queryText = options.query.replaceAll("\\", "/");
  const mentionedPaths = new Set(
    (queryText.match(pathMention) ?? []).map(normalize),
  );
  const queryWithoutPaths = queryText.replace(pathMention, " ");
  const query = terms(queryWithoutPaths);
  const rawQueryTerms = new Set(
    queryWithoutPaths.toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? [],
  );
  const scores = new Map<string, number>();
  const affinity = new Set<number>();
  for (const node of index.nodes.values()) {
    const file = node.source_file ? normalize(node.source_file) : "";
    const label = normalize(node.label);
    const exactFile = file && (files.has(file) || mentionedPaths.has(file));
    const exactSymbol =
      symbols.has(label) ||
      symbols.has(normalize(node.id)) ||
      (node.kind === "symbol" && label.length > 2 && rawQueryTerms.has(label));
    const overlap = [
      ...terms(`${node.label} ${node.source_file ?? ""}`),
    ].filter((term) => term.length > 1 && query.has(term)).length;
    const score =
      (exactFile ? (node.kind === "file" ? 12 : 7) : 0) +
      (exactSymbol ? 12 : 0) +
      (overlap ? (3 * overlap) / query.size : 0);
    if (!score) continue;
    scores.set(node.id, score);
    if (node.community !== null) affinity.add(node.community);
  }

  let frontier = new Map(scores);
  for (let hop = 0; hop < max_hops && frontier.size; hop++) {
    const next = new Map<string, number>();
    for (const [id, score] of frontier) {
      for (const [edges, endpoint] of [
        [index.outgoing.get(id), "target"],
        [index.incoming.get(id), "source"],
      ] as const) {
        for (const edge of edges ?? []) {
          const adjacent = edge[endpoint];
          const degree =
            (index.outgoing.get(adjacent)?.length ?? 0) +
            (index.incoming.get(adjacent)?.length ?? 0);
          const value =
            (score * confidence[edge.confidence] * 0.7) /
            (1 + 0.25 * Math.log2(Math.max(1, degree)));
          if (value > (scores.get(adjacent) ?? 0)) {
            next.set(adjacent, value);
            scores.set(adjacent, value);
          }
        }
      }
    }
    frontier = next;
  }

  const ranked = [...scores]
    .map(([id, score]) => {
      const node = index.nodes.get(id) as GraphNode;
      return {
        node,
        score:
          score *
          (node.community !== null && affinity.has(node.community) ? 1.2 : 1),
      };
    })
    .sort((a, b) => b.score - a.score || compare(a.node.id, b.node.id));

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const communities: GraphCommunity[] = [];
  const selected = new Set<string>();
  const counter = options.token_counter ?? conservativeTokenCounter;
  let summary = "";
  let token_count = 0;
  let truncated = false;
  const append = (line: string) => {
    const candidate = summary ? `${summary}\n${line}` : line;
    const count = counter.count(candidate);
    if (count > max_tokens) {
      truncated = true;
      return false;
    }
    summary = candidate;
    token_count = count;
    return true;
  };
  for (const { node } of ranked) {
    if (nodes.length >= QUERY_LIMITS.max_results) {
      truncated = true;
      break;
    }
    const label =
      node.label === node.id
        ? clean(node.label)
        : `${clean(node.label)} [${clean(node.id)}]`;
    const location = node.source_file
      ? ` (${clean(node.source_file)}${node.source_location ? `:${clean(node.source_location)}` : ""})`
      : "";
    if (append(`- ${label}${location}`)) {
      nodes.push(node);
      selected.add(node.id);
    }
  }

  const innerEdges = nodes
    .flatMap(({ id }) =>
      (index.outgoing.get(id) ?? []).filter((edge) =>
        selected.has(edge.target),
      ),
    )
    .sort(
      (a, b) =>
        confidence[b.confidence] - confidence[a.confidence] ||
        compare(a.source, b.source) ||
        compare(a.target, b.target) ||
        compare(a.relation, b.relation),
    );
  for (const edge of innerEdges) {
    if (edges.length >= QUERY_LIMITS.max_results) {
      truncated = true;
      break;
    }
    if (
      append(
        `- ${clean(edge.source)} --${clean(edge.relation)} (${edge.confidence})--> ${clean(edge.target)}`,
      )
    )
      edges.push(edge);
  }
  const communityIds = new Set(
    nodes.flatMap(({ community }) => (community === null ? [] : [community])),
  );
  for (const id of communityIds) {
    const community = index.communities.get(id);
    if (
      community &&
      append(
        `- Community ${id}${community.label ? `: ${clean(community.label)}` : ""}`,
      )
    ) {
      communities.push({
        ...community,
        members: community.members.filter((member) => selected.has(member)),
      });
    }
  }
  return { nodes, edges, communities, summary, token_count, truncated };
}
