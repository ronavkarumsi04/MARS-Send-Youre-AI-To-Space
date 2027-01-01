import { describe, expect, test } from "bun:test";
import { type OutpostSearchDocument, searchOutposts } from "./outpost-search";

const T0 = "2027-01-01T12:00:00.000Z";
const T1 = "2027-01-01T12:05:00.000Z";

function doc(
  overrides: Partial<OutpostSearchDocument> & { id: string },
): OutpostSearchDocument {
  return {
    outpost_id: "c1",
    outpost_title: "Fix CSV bug",
    kind: "message",
    text: "The CSV parser drops the last row.",
    updated_at: T0,
    ...overrides,
  };
}

describe("Outpost search", () => {
  test("finds text in messages, artifacts and files across Outposts", () => {
    const docs = [
      doc({ id: "m1", text: "The CSV parser drops the last row." }),
      doc({
        id: "a1",
        kind: "artifact",
        text: "## Release notes\nFix the CSV parser.",
        updated_at: T1,
      }),
      doc({
        id: "f1",
        outpost_id: "c2",
        outpost_title: "Docs cleanup",
        kind: "file",
        text: "README says nothing about CSV.",
      }),
    ];
    const result = searchOutposts(docs, "CSV parser");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.total).toBe(2);
    expect(result.value.hits.map((h) => h.id).sort()).toEqual(["a1", "m1"]);
    const artifact = result.value.hits.find((h) => h.id === "a1");
    expect(artifact?.kind).toBe("artifact");
    expect(artifact?.outpost_title).toBe("Fix CSV bug");
    expect(artifact?.matched_terms).toEqual(["csv", "parser"]);
    expect(artifact?.snippet).toContain("CSV parser");

    const single = searchOutposts(docs, "readme");
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.value.hits).toHaveLength(1);
      expect(single.value.hits[0]).toMatchObject({
        id: "f1",
        outpost_id: "c2",
        kind: "file",
        outpost_title: "Docs cleanup",
      });
    }
  });

  test("search is literal, case-insensitive and requires every term", () => {
    const docs = [
      doc({ id: "regex", text: "Pattern a.*b is literal here." }),
      doc({ id: "wild", text: "Pattern axxb is not the same." }),
      doc({ id: "and", text: "alpha and beta together" }),
      doc({ id: "one", text: "alpha only" }),
    ];
    const regex = searchOutposts(docs, "A.*B");
    expect(regex.ok).toBe(true);
    if (regex.ok) {
      expect(regex.value.hits.map((h) => h.id)).toEqual(["regex"]);
      expect(regex.value.hits[0]?.snippet).toContain("a.*b");
    }
    const both = searchOutposts(docs, "beta alpha");
    expect(both.ok).toBe(true);
    if (both.ok) expect(both.value.hits.map((h) => h.id)).toEqual(["and"]);
    const special = searchOutposts(docs, "(literal)");
    expect(special.ok).toBe(true);
    if (special.ok) expect(special.value.total).toBe(0);
  });

  test("ranks exact phrase matches first, then newest, deterministically", () => {
    const docs = [
      doc({
        id: "terms",
        text: "parser drops the CSV row",
        updated_at: T1,
      }),
      doc({
        id: "phrase",
        text: "The CSV parser works.",
        updated_at: T0,
      }),
      doc({
        id: "tie-b",
        text: "CSV parser",
        updated_at: T0,
      }),
      doc({
        id: "tie-a",
        text: "CSV parser",
        updated_at: T0,
      }),
    ];
    const result = searchOutposts(docs, "csv parser");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hits.map((h) => h.id)).toEqual([
      "phrase",
      "tie-a",
      "tie-b",
      "terms",
    ]);
    expect(searchOutposts(docs, "csv parser")).toEqual(result);
  });

  test("snippets are bounded plain text with ellipses", () => {
    const text = `${"a ".repeat(200)}needle ${"b ".repeat(200)}`;
    const result = searchOutposts(
      [doc({ id: "long", text: `<bad>\u0000 ${text}` })],
      "needle",
      { snippet_chars: 80 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const snippet = result.value.hits[0]?.snippet ?? "";
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("needle");
    expect(snippet.length).toBeLessThanOrEqual(82);
    expect(snippet).not.toContain("\u0000");
    expect(result.value.hits[0]?.snippet).not.toContain("<");
  });

  test("applies the result limit and reports truncation", () => {
    const docs = Array.from({ length: 10 }, (_, i) =>
      doc({ id: `d${i}`, text: "same match", updated_at: T0 }),
    );
    const result = searchOutposts(docs, "match", { limit: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hits).toHaveLength(3);
    expect(result.value.total).toBe(10);
    expect(result.value.truncated).toBe(true);
    expect(result.value.hits.map((h) => h.id)).toEqual(["d0", "d1", "d2"]);
    const all = searchOutposts(docs, "match");
    expect(all.ok).toBe(true);
    if (all.ok) expect(all.value.truncated).toBe(false);
  });

  test("normalizes Unicode and returns no hits for missing terms", () => {
    const docs = [doc({ id: "u1", text: "Cafe\u0301 menu" })];
    const result = searchOutposts(docs, "CAFÉ");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.hits).toHaveLength(1);
    const none = searchOutposts(docs, "tea");
    expect(none.ok).toBe(true);
    if (none.ok) {
      expect(none.value.total).toBe(0);
      expect(none.value.hits).toEqual([]);
    }
  });

  test("bounds snippets to snippet_chars including ellipses and code points", () => {
    const text = `${"a".repeat(300)} needle ${"😀".repeat(100)}`;
    const result = searchOutposts([doc({ id: "s1", text })], "needle", {
      snippet_chars: 40,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const snippet = result.value.hits[0]?.snippet ?? "";
      expect(Array.from(snippet).length).toBeLessThanOrEqual(40);
      expect(snippet).toContain("needle");
    }
  });

  test("rejects bad queries, options and documents", () => {
    expect(searchOutposts([], "   ")).toEqual({
      ok: false,
      error: "Search query is empty.",
    });
    expect(searchOutposts([], "x".repeat(201))).toEqual({
      ok: false,
      error: "Search query is too long.",
    });
    expect(searchOutposts([], "a b c d e f g h i")).toEqual({
      ok: false,
      error: "Search query has too many terms.",
    });
    expect(searchOutposts([], "ok", { limit: 0 })).toEqual({
      ok: false,
      error: "Search result limit is invalid.",
    });
    expect(searchOutposts([], "ok", { limit: 201 })).toEqual({
      ok: false,
      error: "Search result limit is invalid.",
    });
    expect(searchOutposts([], "ok", { snippet_chars: 10 })).toEqual({
      ok: false,
      error: "Search snippet length is invalid.",
    });
    expect(searchOutposts([], "ok", null as never)).toEqual({
      ok: false,
      error: "Search options are invalid.",
    });
    expect(searchOutposts(null as never, "ok")).toEqual({
      ok: false,
      error: "Search documents are invalid.",
    });
    expect(searchOutposts([doc({ id: "bad id" })], "ok")).toEqual({
      ok: false,
      error: "A search document is invalid.",
    });
    expect(
      searchOutposts([doc({ id: "x", kind: "email" as never })], "ok"),
    ).toEqual({ ok: false, error: "A search document is invalid." });
    expect(
      searchOutposts([doc({ id: "x", updated_at: "yesterday" })], "ok"),
    ).toEqual({ ok: false, error: "A search document is invalid." });
    expect(searchOutposts([doc({ id: "x", text: "ok" })], 42 as never)).toEqual(
      {
        ok: false,
        error: "Search query is invalid.",
      },
    );
  });
});
