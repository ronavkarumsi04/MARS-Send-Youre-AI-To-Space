import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryEntry, RequestContext } from "@mars/contracts";
import {
  cosineSimilarity,
  createHttpEmbeddingProvider,
  createLocalEmbeddingProvider,
  createMemoryStore,
  createNeuralEmbeddingProvider,
  createResilientEmbeddingProvider,
  type DurableMemoryStore,
  deserializeEmbedding,
  type EmbeddingProvider,
  type MemoryStoreOptions,
  normalizeVector,
  serializeEmbedding,
} from "./index";

const now = new Date("2026-04-01T00:00:00Z");
const context = (
  project_id = "api",
  workspace_id?: string,
  owner_id = "owner",
): RequestContext => ({
  schema_version: 1,
  request_id: "test",
  scope: { project_id, owner_id, ...(workspace_id ? { workspace_id } : {}) },
});
const main = context();
const roots: string[] = [];
const stores: DurableMemoryStore[] = [];
const open = (
  embedder?: MemoryStoreOptions["embedder"],
  rootDir = mkdtempSync(join(tmpdir(), "mars-retrieval-test-")),
) => {
  roots.push(rootDir);
  const store = createMemoryStore({
    rootDir,
    now: () => now,
    ...(embedder ? { embedder } : {}),
  });
  stores.push(store);
  return { store, file: join(rootDir, "memory.sqlite"), rootDir };
};
const entry = (
  entry_id: string,
  fact: string,
  ctx = main,
  overrides: Partial<MemoryEntry> = {},
): MemoryEntry => ({
  entry_id,
  fact,
  scope: ctx.scope,
  target: "project",
  revision: 0,
  source_event_ids: [],
  observed_at: "2026-01-01T00:00:00Z",
  verified_at: null,
  supersedes: null,
  deleted: false,
  ...overrides,
});
const add = async (
  store: DurableMemoryStore,
  ctx: RequestContext,
  ...entries: MemoryEntry[]
) =>
  store.batch(
    ctx,
    (await store.snapshot(ctx)).revision,
    entries.map((entry) => ({ operation: "add", entry })),
  );

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test("offline subword embeddings are deterministic and match word inflections", async () => {
  const provider = createLocalEmbeddingProvider();
  const [pool, sockets, build, uneven, unevenPlural, blank] =
    await provider.embed([
      "PgBouncer lowers the socket cap",
      "limit max clients",
      "Webpack compiles assets",
      "processed widgets",
      "processing widget",
      "",
    ]);
  if (!pool || !sockets || !build || !uneven || !unevenPlural || !blank)
    throw new Error("Missing test vectors");
  expect(await provider.embed([])).toEqual([]);
  expect(
    (await provider.embed(["PgBouncer lowers the socket cap"]))[0],
  ).toEqual(pool);
  expect(cosineSimilarity(pool, pool)).toBeCloseTo(1);
  expect(cosineSimilarity(pool, sockets)).toBeLessThan(0.2);
  expect(cosineSimilarity(pool, build)).toBeLessThan(0.2);
  expect(cosineSimilarity(uneven, unevenPlural)).toBeGreaterThan(0.9);
  expect(cosineSimilarity(blank, pool)).toBe(0);
  const bytes = serializeEmbedding(pool);
  expect(deserializeEmbedding(bytes, provider.dimensions)).toEqual(pool);
  expect(() => deserializeEmbedding(bytes.subarray(1))).toThrow(
    "Invalid embedding byte length",
  );
  expect(() => normalizeVector(Float32Array.of(Infinity))).toThrow(
    "Non-finite",
  );
  expect(() => cosineSimilarity(pool, Float32Array.of(1))).toThrow("dimension");
});

test("HTTP embedding adapters honor endpoint, authorization, batching and response order", async () => {
  const openAI = createHttpEmbeddingProvider({
    baseUrl: "http://localhost:1234/v1",
    format: "openai",
    model: "test",
    dimensions: 2,
    apiKey: "test-key",
    fetch: async (url, init) => {
      expect(url).toBe("http://localhost:1234/v1/embeddings");
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer test-key",
      );
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "test",
        input: ["first", "second"],
      });
      return Response.json({
        data: [
          { index: 1, embedding: [0, 4] },
          { index: 0, embedding: [3, 0] },
        ],
      });
    },
  });
  expect(await openAI.embed([])).toEqual([]);
  expect(await openAI.embed(["first", "second"])).toEqual([
    Float32Array.of(1, 0),
    Float32Array.of(0, 1),
  ]);
  const prompts: string[] = [];
  const ollama = createHttpEmbeddingProvider({
    baseUrl: "http://localhost:11434",
    model: "test",
    dimensions: 2,
    fetch: async (url, init) => {
      expect(url).toBe("http://localhost:11434/api/embeddings");
      prompts.push(JSON.parse(String(init?.body)).prompt);
      return Response.json({ embedding: [3, 4] });
    },
  });
  expect(
    (await ollama.embed(["first", "second"])).map((v) =>
      cosineSimilarity(v, v),
    ),
  ).toEqual([1, 1]);
  expect(prompts).toEqual(["first", "second"]);
});

test("neural provider is lazy and rejects a missing offline model", async () => {
  const { rootDir } = open();
  const neural = createNeuralEmbeddingProvider({
    cacheDir: rootDir,
    localFilesOnly: true,
  });
  expect(await neural.embed([])).toEqual([]);
  await expect(neural.embed(["no remote fetch"])).rejects.toThrow();
});

test("fallback never compares vectors across models, even when they have the same dimensions", async () => {
  let online = true;
  const local = createLocalEmbeddingProvider();
  const primary: EmbeddingProvider = {
    modelId: "primary",
    dimensions: local.dimensions,
    async embed(texts) {
      if (!online) throw new Error("offline");
      return (await local.embed(texts)).map((vector) =>
        vector.map((value) => -value),
      );
    },
  };
  const fallbackCalls: string[][] = [];
  const { store, file } = open(
    createResilientEmbeddingProvider(primary, {
      ...local,
      embed(texts) {
        fallbackCalls.push([...texts]);
        return local.embed(texts);
      },
    }),
  );
  await add(store, main, entry("widgets", "Process widgets"));
  expect(await store.syncEmbeddings(main)).toBe(1);
  online = false;
  expect(
    (await store.retrieve(main, "processing widget", { mode: "semantic" }))
      .hits[0]?.entry.entry_id,
  ).toBe("widgets");
  expect(fallbackCalls).toEqual([["processing widget", "Process widgets"]]);
  expect(await store.syncEmbeddings(main)).toBe(0);
  await add(store, main, entry("layout", "Format source files"));
  expect(await store.syncEmbeddings(main)).toBe(2);
  expect(await store.syncEmbeddings(main)).toBe(0);
  online = true;
  expect(
    (await store.retrieve(main, "processing widget", { mode: "semantic" }))
      .hits[0]?.entry.entry_id,
  ).toBe("widgets");
  expect(await store.syncEmbeddings(main)).toBe(2);
  const db = new Database(file);
  try {
    expect(db.query("SELECT model_id FROM memory_embeddings").get()).toEqual({
      model_id: "primary",
    });
  } finally {
    db.close();
  }
});

test("HTTP provider rejects malformed results and endpoint failures", async () => {
  const options = {
    baseUrl: "http://localhost:11434",
    model: "test",
    dimensions: 2,
  };
  await expect(
    createHttpEmbeddingProvider({
      ...options,
      fetch: async () => Response.json({ embedding: [1] }),
    }).embed(["input"]),
  ).rejects.toThrow("Invalid HTTP embedding vector");
  await expect(
    createHttpEmbeddingProvider({
      ...options,
      fetch: async () => new Response("private details", { status: 502 }),
    }).embed(["input"]),
  ).rejects.toThrow("Embedding HTTP status 502");
  await expect(
    createHttpEmbeddingProvider({
      ...options,
      format: "openai",
      fetch: async () =>
        Response.json({
          data: [
            { index: 0, embedding: [0, 1] },
            { index: 0, embedding: [1, 0] },
          ],
        }),
    }).embed(["first", "second"]),
  ).rejects.toThrow("Invalid HTTP embedding index");
});

test("sync indexes only changed content or models and retrieve never writes", async () => {
  const local = createLocalEmbeddingProvider();
  const calls: string[][] = [];
  const embedder: EmbeddingProvider = {
    ...local,
    embed: (texts) => {
      calls.push([...texts]);
      return local.embed(texts);
    },
  };
  const { store, file, rootDir } = open(embedder);
  expect(await store.syncEmbeddings(main)).toBe(0);
  expect((await store.retrieve(main, "max clients")).hits).toEqual([]);
  let rev = await add(
    store,
    main,
    entry("pool", "PgBouncer socket cap"),
    entry("style", "Biome whitespace"),
  );
  const writer = new Database(file);
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(
      (await store.retrieve(main, "PgBouncers")).hits[0]?.entry.entry_id,
    ).toBe("pool");
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  expect(await store.syncEmbeddings(main)).toBe(2);
  expect(await store.syncEmbeddings(main)).toBe(0);
  expect(calls.splice(0)).toEqual([
    ["PgBouncers", "PgBouncer socket cap", "Biome whitespace"],
    ["PgBouncer socket cap", "Biome whitespace"],
  ]);
  rev = await store.batch(main, rev, [
    {
      operation: "patch",
      entry_id: "pool",
      fact: "PgBouncer socket cap",
      source_event_ids: ["new"],
    },
  ]);
  expect(await store.syncEmbeddings(main)).toBe(0);
  await store.batch(main, rev, [
    {
      operation: "patch",
      entry_id: "style",
      fact: "Biome code style",
      source_event_ids: [],
    },
  ]);
  expect(await store.syncEmbeddings(main)).toBe(1);
  const reopened = open(embedder, rootDir).store;
  expect(await reopened.syncEmbeddings(main)).toBe(0);
  await reopened.retrieve(main, "max clients");
  expect(calls.splice(0)).toEqual([["Biome code style"], ["max clients"]]);
  const nextModel = open(
    { ...embedder, modelId: "new-revision" },
    rootDir,
  ).store;
  expect(await nextModel.syncEmbeddings(main)).toBe(2);
  expect(calls).toEqual([["PgBouncer socket cap", "Biome code style"]]);
});

test("hybrid recall expands queries and honors visibility in both ranking and embedding", async () => {
  const local = createLocalEmbeddingProvider();
  const inputs: string[] = [];
  const { store } = open({
    ...local,
    embed: (texts) => {
      inputs.push(...texts);
      return local.embed(texts);
    },
  });
  const own = context("api", "one");
  const foreign = context("web");
  const otherWorkspace = context("api", "two");
  const otherOwner = context("api", "one", "another-owner");
  await add(store, main, entry("pool", "PgBouncer regulates database sockets"));
  await add(
    store,
    own,
    entry("overlay", "PgBouncer limits our client ceiling", own),
  );
  await add(
    store,
    foreign,
    entry("hidden-project", "Max clients unavailable", foreign),
    entry("profile", "PgBouncer is an owner preference", foreign, {
      target: "profile",
    }),
  );
  await add(
    store,
    otherWorkspace,
    entry("hidden-workspace", "Max clients forbidden", otherWorkspace),
  );
  await add(
    store,
    otherOwner,
    entry("hidden-owner", "Max clients unknown", otherOwner),
  );
  expect(await store.search(own, "PgBouncers max clients")).toEqual([]);
  expect(
    (await store.retrieve(own, "PgBouncers", { mode: "bm25" })).hits,
  ).toEqual([]);
  const ids = (
    await store.retrieve(own, "PgBouncers", {
      includeProfile: false,
      dedupeThreshold: 1,
    })
  ).hits.map((hit) => hit.entry.entry_id);
  expect(ids.sort()).toEqual(["overlay", "pool"]);
  expect(inputs).toEqual([
    "PgBouncers",
    "PgBouncer regulates database sockets",
    "PgBouncer limits our client ceiling",
  ]);
  const hybrid = await store.retrieve(main, "PgBouncer clients");
  expect(hybrid.hits.map((hit) => hit.entry.entry_id).sort()).toEqual([
    "pool",
    "profile",
  ]);
  expect(hybrid.hits[0]?.matchedBy).toEqual(["bm25", "semantic"]);
  expect(await store.retrieve(main, "  ! ")).toMatchObject({
    hits: [],
    totalCandidates: 0,
  });
  await expect(
    store.retrieve(main, "test", { maxTokens: -1 }),
  ).rejects.toMatchObject({ code: "invalid_input" });
});

test("confidence and half-life rerank equally relevant evidence; semantically duplicate facts are suppressed", async () => {
  const { store } = open();
  const observed_at = "2026-03-02T00:00:00Z";
  await add(
    store,
    main,
    entry(
      "older",
      "Use bounded retry with random jitter during S3 failures.",
      main,
      { observed_at },
    ),
    entry(
      "recent",
      "Use bounded retries with jitter during S3 failures.",
      main,
      {
        observed_at,
        verified_at: now.toISOString(),
        source_event_ids: ["a", "b", "c", "d"],
      },
    ),
  );
  const result = await store.retrieve(main, "bounded retry S3 failures", {
    weights: { bm25: 0, semantic: 0, confidence: 1, recency: 1 },
  });
  expect(result.hits.map((hit) => hit.entry.entry_id)).toEqual(["recent"]);
  expect(result.hits[0]?.scores).toMatchObject({ confidence: 1, recency: 1 });
  expect(result.deduplicatedCount).toBe(1);
  const undeduped = await store.retrieve(main, "bounded retry S3 failures", {
    dedupeThreshold: 1,
    recencyHalfLifeDays: 15,
  });
  expect(
    undeduped.hits.find((hit) => hit.entry.entry_id === "older")?.scores
      .recency,
  ).toBeCloseTo(0.25);
});

test("a terminal period does not consume another result slot", async () => {
  const { store } = open();
  await add(
    store,
    main,
    entry("first", "Redis caches lookup responses"),
    entry("second", "Redis caches lookup responses."),
  );
  const result = await store.retrieve(main, "Redis");
  expect(result.hits).toHaveLength(1);
  expect(result.deduplicatedCount).toBe(1);
});

test("similar embeddings do not hide distinct rules or negation", async () => {
  const { store } = open();
  await add(
    store,
    main,
    entry(
      "invoice",
      "Invoice cursor pagination defaults to a page size of 25 rows.",
    ),
    entry(
      "payment",
      "Payment cursor pagination defaults to a page size of 50 rows.",
    ),
    entry(
      "disabled",
      "Invoice cursor pagination does not default to a page size of 25 rows.",
    ),
  );
  const result = await store.retrieve(main, "cursor pagination");
  expect(result.hits).toHaveLength(3);
});

test("context budgets count Unicode and separators without truncating facts", async () => {
  const { store } = open();
  await add(
    store,
    main,
    entry("a", "CSV exports use a lengthy metadata envelope."),
    entry("b", "CSV café"),
    entry("c", "CSV 例"),
  );
  const constrained = await store.retrieve(main, "CSV", {
    mode: "bm25",
    maxChars: 16,
    maxTokens: 20,
  });
  expect(constrained.hits.map(({ entry }) => entry.entry_id).sort()).toEqual([
    "b",
    "c",
  ]);
  expect(constrained).toMatchObject({
    usedChars: 16,
    estimatedTokens: 20,
    budgetOmittedCount: 1,
  });
  const zero = await store.retrieve(main, "CSV", { maxChars: 0 });
  expect(zero).toMatchObject({
    hits: [],
    usedChars: 0,
    estimatedTokens: 0,
    budgetOmittedCount: 3,
  });
  const tokenOnly = await store.retrieve(main, "CSV", {
    mode: "bm25",
    maxTokens: 8,
  });
  expect(tokenOnly.hits.map(({ entry }) => entry.entry_id)).toEqual(["c"]);
});

test("edits, removals, hard forget and scoped deletion remove stored vectors", async () => {
  const { store, file } = open();
  const foreign = context("foreign");
  const revision = await add(
    store,
    main,
    entry("remove", "Remove me"),
    entry("forget", "Forget me"),
    entry("delete", "Delete me"),
  );
  await add(store, foreign, entry("hidden", "Keep me", foreign));
  await store.syncEmbeddings(main);
  await store.syncEmbeddings(foreign);
  const db = new Database(file);
  const ids = () =>
    db
      .query("SELECT entry_id FROM memory_embeddings ORDER BY entry_id")
      .values()
      .flat();
  try {
    expect(ids()).toEqual(["delete", "forget", "hidden", "remove"]);
    await store.batch(main, revision, [
      { operation: "remove", entry_id: "remove" },
    ]);
    expect(ids()).toEqual(["delete", "forget", "hidden"]);
    await store.forgetEntry(main, "forget");
    expect(ids()).toEqual(["delete", "hidden"]);
    await store.delete(main);
    expect(ids()).toEqual(["hidden"]);
    expect((await store.retrieve(main, "remove forget delete")).hits).toEqual(
      [],
    );
  } finally {
    db.close();
  }
});

test("retrieval drops evidence forgotten while the provider is running", async () => {
  const pending = Promise.withResolvers<Float32Array[]>();
  const { store } = open({
    modelId: "deferred",
    dimensions: 1,
    embed: () => pending.promise,
  });
  await add(store, main, entry("forget", "Transient evidence"));
  const result = store.retrieve(main, "evidence");
  await store.forgetEntry(main, "forget");
  pending.resolve([Float32Array.of(1), Float32Array.of(1)]);
  expect((await result).hits).toEqual([]);
});

test("sync cannot resurrect a forgotten entry while an embedding request is in flight", async () => {
  const pending = Promise.withResolvers<Float32Array[]>();
  const { store, file } = open({
    modelId: "deferred",
    dimensions: 1,
    embed: () => pending.promise,
  });
  await add(store, main, entry("forget", "Transient evidence"));
  const sync = store.syncEmbeddings(main);
  await store.forgetEntry(main, "forget");
  pending.resolve([Float32Array.of(1)]);
  expect(await sync).toBe(0);
  const db = new Database(file);
  try {
    expect(db.query("SELECT entry_id FROM memory_embeddings").all()).toEqual(
      [],
    );
  } finally {
    db.close();
  }
});

test("sparse provider batches cannot silently omit query vectors", async () => {
  const { store } = open({
    modelId: "sparse",
    dimensions: 1,
    embed: async (texts) => new Array<Float32Array>(texts.length),
  });
  await add(store, main, entry("quick", "Ready to build"));
  await expect(store.retrieve(main, "build")).rejects.toThrow("invalid batch");
});

test("invalid provider batches do not populate the index", async () => {
  const { store } = open({
    modelId: "invalid",
    dimensions: 2,
    embed: async () => [Float32Array.of(1)],
  });
  await add(store, main, entry("quick", "Ready to build"));
  await expect(store.syncEmbeddings(main)).rejects.toThrow("invalid batch");
  await expect(store.retrieve(main, "build")).rejects.toThrow("invalid batch");
  expect(
    (await store.retrieve(main, "build", { mode: "bm25" })).hits,
  ).toHaveLength(1);
});
