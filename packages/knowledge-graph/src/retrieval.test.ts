import { expect, test } from "bun:test";
import { utf8ByteTokenCounter } from "@mars/context";
import { retrieveRelevantSubgraph } from "./index";
import type { GraphEdge, GraphNode, KnowledgeGraphArtifact } from "./schema";

const node = (id: string, overrides: Partial<GraphNode> = {}): GraphNode => ({
  id,
  label: id,
  kind: "symbol",
  source_file: "src/core.ts",
  source_location: null,
  community: null,
  callable: true,
  ...overrides,
});
const edge = (
  source: string,
  target: string,
  confidence: GraphEdge["confidence"],
): GraphEdge => ({
  source,
  target,
  confidence,
  relation: "calls",
  source_file: null,
  source_location: null,
});
const nodes = [
  node("parseQuery", { source_file: "src/parser.ts", community: 1 }),
  node("validate", { community: 1 }),
  node("format"),
  node("weak"),
  node("normalize"),
  node("hub"),
  node("leaf1"),
  node("leaf2"),
  node("leaf3"),
  node("unrelated"),
];
const edges = [
  edge("parseQuery", "weak", "AMBIGUOUS"),
  edge("parseQuery", "validate", "EXTRACTED"),
  edge("parseQuery", "format", "INFERRED"),
  edge("validate", "normalize", "EXTRACTED"),
  edge("parseQuery", "hub", "EXTRACTED"),
  edge("hub", "leaf1", "EXTRACTED"),
  edge("hub", "leaf2", "EXTRACTED"),
  edge("hub", "leaf3", "EXTRACTED"),
];
const artifact: KnowledgeGraphArtifact = {
  schema_version: 1,
  producer: {
    name: "graphify",
    version: "0.9.101",
    wrapper: "@mars/knowledge-graph",
    wrapper_version: "0.0.1",
  },
  workspace: { workspace_id: "one", revision: "r1" },
  built_at: "2026-01-01T00:00:00.000Z",
  content_digest: "a".repeat(64),
  complete: true,
  nodes,
  edges,
  communities: [
    {
      id: 1,
      label: "Parser",
      cohesion: 1,
      members: ["parseQuery", "validate"],
    },
  ],
  stats: {
    files: 2,
    nodes: nodes.length,
    edges: edges.length,
    communities: 1,
    dropped_nodes: 0,
    dropped_edges: 0,
  },
};

test("prioritizes explicit seeds, high-confidence connections and nearby communities over hubs", () => {
  const found = retrieveRelevantSubgraph(artifact, {
    query: "Investigate parse query",
    mentioned_files: ["src/parser.ts"],
    mentioned_symbols: ["parseQuery"],
    max_tokens: 1000,
  });
  const ids = found.nodes.map(({ id }) => id);
  expect(ids.slice(0, 3)).toEqual(["parseQuery", "validate", "hub"]);
  expect(ids.indexOf("format")).toBeLessThan(ids.indexOf("weak"));
  expect(ids).toContain("normalize");
  expect(ids).not.toContain("unrelated");
  expect(found.edges[0]?.confidence).toBe("EXTRACTED");
  expect(found.communities[0]?.members).toEqual(["parseQuery", "validate"]);
  expect(found.summary).toContain("src/parser.ts");
  expect(found.truncated).toBe(false);
  expect(
    retrieveRelevantSubgraph(
      { ...artifact, nodes: [...nodes].reverse(), edges: [...edges].reverse() },
      {
        query: "Investigate parse query",
        mentioned_files: ["src/parser.ts"],
        mentioned_symbols: ["parseQuery"],
        max_tokens: 1000,
      },
    ).summary,
  ).toBe(found.summary);
});

test("keeps output within the exact budget and returns only represented nodes", () => {
  const expected = "- parseQuery (src/parser.ts)";
  const found = retrieveRelevantSubgraph(artifact, {
    query: "src/parser.ts",
    max_tokens: expected.length,
    token_counter: utf8ByteTokenCounter,
  });
  expect(found).toMatchObject({
    summary: expected,
    token_count: expected.length,
    truncated: true,
    edges: [],
    communities: [],
  });
  expect(found.nodes.map(({ id }) => id)).toEqual(["parseQuery"]);
  expect(
    retrieveRelevantSubgraph(artifact, {
      query: "parseQuery",
      max_tokens: 1000,
      max_hops: 0,
    }).nodes.map(({ id }) => id),
  ).toEqual(["parseQuery"]);
});

test("distinguishes no matches from a zero budget and rejects invalid arguments", () => {
  expect(
    retrieveRelevantSubgraph(artifact, { query: "xyznone", max_tokens: 0 }),
  ).toEqual({
    nodes: [],
    edges: [],
    communities: [],
    summary: "",
    token_count: 0,
    truncated: false,
  });
  expect(
    retrieveRelevantSubgraph(artifact, { query: "parseQuery", max_tokens: 0 })
      .truncated,
  ).toBe(true);
  expect(() =>
    retrieveRelevantSubgraph(artifact, { query: "", max_tokens: -1 }),
  ).toThrow(RangeError);
  expect(() =>
    retrieveRelevantSubgraph(artifact, {
      query: "",
      max_tokens: 10,
      max_hops: 5,
    }),
  ).toThrow(RangeError);
});
