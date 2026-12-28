export interface EmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

export function normalizeVector(vector: Float32Array): Float32Array {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm)) throw new Error("Non-finite embedding vector");
  return norm === 0 ? vector.slice() : vector.map((value) => value / norm);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error("Embedding dimension mismatch");
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA && normB
    ? Math.max(-1, Math.min(1, dot / Math.sqrt(normA * normB)))
    : 0;
}

export function serializeEmbedding(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  vector.forEach((value, i) => {
    view.setFloat32(i * 4, value, true);
  });
  return bytes;
}

export function deserializeEmbedding(
  bytes: Uint8Array,
  dimensions = bytes.byteLength / 4,
): Float32Array {
  if (!Number.isSafeInteger(dimensions) || dimensions * 4 !== bytes.byteLength)
    throw new Error("Invalid embedding byte length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: dimensions }, (_, i) => {
    const value = view.getFloat32(i * 4, true);
    if (!Number.isFinite(value)) throw new Error("Non-finite embedding vector");
    return value;
  });
}

const concepts = [
  ["database", "postgres", "postgresql", "sql", "relational store", "mysql"],
  [
    "connection pool",
    "max clients",
    "maximum connections",
    "pgbouncer",
    "database sockets",
    "socket cap",
    "client ceiling",
  ],
  [
    "authentication",
    "auth",
    "jwt",
    "token",
    "session",
    "login",
    "sign in",
    "credentials",
    "bearer",
    "identity check",
  ],
  [
    "build",
    "compile",
    "bundle",
    "tsc",
    "transpile",
    "artifact",
    "emit javascript",
    "webpack",
  ],
  [
    "test",
    "spec",
    "assertion",
    "vitest",
    "bun test",
    "jest",
    "fixture",
    "regression suite",
    "check behavior",
  ],
  [
    "formatting",
    "format",
    "lint",
    "indent",
    "biome",
    "prettier",
    "eslint",
    "code style",
    "whitespace",
  ],
  [
    "deploy",
    "release",
    "ci",
    "pipeline",
    "rollout",
    "ship to production",
    "publish",
  ],
  [
    "performance",
    "latency",
    "slow",
    "throughput",
    "response time",
    "bottleneck",
    "speed up",
  ],
  [
    "cache",
    "memoize",
    "reuse result",
    "redis",
    "warm hit",
    "avoid recomputing",
  ],
  ["memory usage", "heap", "oom", "runtime footprint", "ram", "allocation"],
  ["error", "crash", "exception", "failure", "fault", "panic", "abort"],
  [
    "retry",
    "backoff",
    "transient",
    "try again",
    "temporary failures",
    "repeat request",
  ],
  [
    "concurrency",
    "parallel",
    "race condition",
    "mutex",
    "lock",
    "simultaneous",
    "serialize writers",
  ],
  [
    "schema migration",
    "migration",
    "ddl",
    "alter table",
    "evolve schema",
    "upgrade structure",
  ],
  [
    "logging",
    "log",
    "tracing",
    "telemetry",
    "observability",
    "diagnostic",
    "correlation id",
  ],
  [
    "environment variable",
    "env var",
    "dotenv",
    "config",
    "configuration",
    "runtime settings",
  ],
  [
    "dependency",
    "package manager",
    "lockfile",
    "install",
    "dependency pinning",
    "vendor package",
  ],
  [
    "pagination",
    "cursor",
    "page size",
    "next page",
    "chunked results",
    "incremental browsing",
  ],
  [
    "backup",
    "restore",
    "data recovery",
    "snapshot retention",
    "disaster recovery",
  ],
  [
    "feature flag",
    "toggle",
    "gradual enablement",
    "kill switch",
    "gated feature",
  ],
] as const;

const stopWords = new Set(
  "a an and are can did do does for from how i in is it of on or our should the to use was we what when where which with".split(
    " ",
  ),
);
const stem = (word: string): string => {
  if (word.length <= 4) return word;
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ing") || word.endsWith("ed"))
    return word.replace(/(ing|ed)$/, "").replace(/([^aeiou])\1$/, "$1");
  return word.endsWith("s") && !/(ss|us|as)$/.test(word)
    ? word.slice(0, -1)
    : word;
};
const words = (text: string): string[] =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
const aliases = concepts.map((group) =>
  group.map((alias) => words(alias).map(stem).join(" ")),
);

function featureHash(feature: string): number {
  let hash = 2166136261;
  for (let i = 0; i < feature.length; i++)
    hash = Math.imul(hash ^ feature.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function localVector(text: string, dimensions: number): Float32Array {
  const tokens = words(text).map(stem);
  const phrases = new Set<string>();
  for (let i = 0; i < tokens.length; i++)
    for (let n = 1; n <= 3 && i + n <= tokens.length; n++)
      phrases.add(tokens.slice(i, i + n).join(" "));
  const semantic = Float32Array.from(aliases, (group) =>
    group.some((alias) => phrases.has(alias)) ? 1 : 0,
  );
  const lexical = new Float32Array(dimensions - concepts.length);
  const features = new Map<string, number>();
  for (const [i, token] of tokens.entries()) {
    if (stopWords.has(token)) continue;
    features.set(`w:${token}`, 2);
    const next = tokens[i + 1];
    if (next && !stopWords.has(next)) features.set(`b:${token} ${next}`, 1.2);
    const chars = [...`^${token}$`];
    for (const n of [3, 4])
      for (let start = 0; start + n <= chars.length; start++)
        features.set(`c:${chars.slice(start, start + n).join("")}`, 0.35);
  }
  for (const [feature, weight] of features) {
    const hash = featureHash(feature);
    const index = (hash >>> 1) % lexical.length;
    lexical[index] = (lexical[index] ?? 0) + (hash & 1 ? weight : -weight);
  }
  const vector = new Float32Array(dimensions);
  vector.set(normalizeVector(semantic).map((value) => value * Math.sqrt(0.65)));
  vector.set(
    normalizeVector(lexical).map((value) => value * Math.sqrt(0.35)),
    concepts.length,
  );
  return normalizeVector(vector);
}

export function createLocalEmbeddingProvider({
  dimensions = 256,
}: {
  dimensions?: number;
} = {}): EmbeddingProvider {
  if (!Number.isSafeInteger(dimensions) || dimensions < concepts.length + 32)
    throw new Error("Invalid local embedding dimensions");
  return {
    modelId: `mars-local-concepts-v1:${dimensions}`,
    dimensions,
    async embed(texts) {
      return texts.map((text) => localVector(text, dimensions));
    },
  };
}

export interface HttpEmbeddingOptions {
  baseUrl: string;
  model: string;
  dimensions: number;
  format?: "ollama" | "openai";
  apiKey?: string;
  timeoutMs?: number;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export function createHttpEmbeddingProvider({
  baseUrl,
  model,
  dimensions,
  format = "ollama",
  apiKey,
  timeoutMs = 10_000,
  fetch = globalThis.fetch,
}: HttpEmbeddingOptions): EmbeddingProvider {
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0)
    throw new Error("Invalid HTTP embedding dimensions");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("Invalid HTTP embedding timeout");
  const url = new URL(baseUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("Invalid HTTP embedding URL");
  const path = url.pathname.replace(/\/+$/, "");
  const prefix = format === "ollama" ? "/api" : "/v1";
  const endpoint = `${prefix}/embeddings`;
  url.pathname = path.endsWith(endpoint)
    ? path
    : path.endsWith(prefix)
      ? `${path}/embeddings`
      : `${path}${endpoint}`;
  url.hash = "";
  url.search = "";
  const vector = (value: unknown): Float32Array => {
    if (
      !Array.isArray(value) ||
      value.length !== dimensions ||
      !value.every((item) => typeof item === "number" && Number.isFinite(item))
    )
      throw new Error("Invalid HTTP embedding vector");
    return normalizeVector(Float32Array.from(value));
  };
  const post = async (payload: object): Promise<unknown> => {
    const response = await fetch(url.href, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, ...payload }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!response.ok)
      throw new Error(`Embedding HTTP status ${response.status}`);
    return response.json();
  };
  return {
    modelId: JSON.stringify([format, url.href, model, dimensions]),
    dimensions,
    async embed(texts) {
      if (!texts.length) return [];
      if (format === "ollama") {
        const result: Float32Array[] = [];
        for (const prompt of texts) {
          const payload = (await post({ prompt })) as {
            embedding?: unknown;
          } | null;
          result.push(vector(payload?.embedding));
        }
        return result;
      }
      const payload = (await post({ input: texts })) as {
        data?: unknown;
      } | null;
      if (!Array.isArray(payload?.data) || payload.data.length !== texts.length)
        throw new Error("Invalid HTTP embedding batch");
      const result = new Map<number, Float32Array>();
      for (const item of payload.data) {
        const index: unknown = item?.index;
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= texts.length ||
          result.has(index)
        )
          throw new Error("Invalid HTTP embedding index");
        result.set(index, vector(item.embedding));
      }
      return Array.from(result.entries())
        .sort(([a], [b]) => a - b)
        .map(([, embedding]) => embedding);
    },
  };
}
