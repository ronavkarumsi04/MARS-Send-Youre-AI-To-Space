import { Database, SQLiteError } from "bun:sqlite";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type MemoryEntry,
  type MemoryOperation,
  type MemoryProposal,
  type MemoryProposalFilter,
  type MemoryProposalInput,
  type MemoryProposalResolution,
  type MemoryProposalReversal,
  type MemoryProposalRevert,
  type MemoryProposalService,
  type MemoryProposalStatus,
  type MemoryService,
  type RequestContext,
  ScopeSchema,
} from "@mars/contracts";
import {
  sha256,
  canonicalJson as sharedCanonicalJson,
} from "@mars/contracts/canonical";
import { z } from "zod";
import {
  createDefaultEmbeddingProvider,
  deserializeEmbedding,
  type EmbeddingProvider,
  type ResilientEmbeddingProvider,
  serializeEmbedding,
} from "./embeddings";
import {
  type JournalInput,
  type JournalMessage,
  JournalMessageSchema,
  parseJournal,
} from "./journal";
import {
  type RetrievalOptions,
  type RetrievalResult,
  rankRetrieval,
  retrievalOptionsSchema,
} from "./retrieval";
import { scanThreat } from "./threats";

export {
  type RetrievalBenchmarkCategory,
  type RetrievalBenchmarkMetrics,
  type RetrievalBenchmarkOptions,
  type RetrievalBenchmarkResult,
  runHeldOutRetrievalBenchmark,
  runRetrievalBenchmark,
} from "./benchmark";
export {
  cosineSimilarity,
  createDefaultEmbeddingProvider,
  createHttpEmbeddingProvider,
  createLocalEmbeddingProvider,
  createNeuralEmbeddingProvider,
  createResilientEmbeddingProvider,
  deserializeEmbedding,
  type EmbeddingProvider,
  type HttpEmbeddingOptions,
  type NeuralEmbeddingOptions,
  normalizeVector,
  type ResilientEmbeddingProvider,
  serializeEmbedding,
} from "./embeddings";
export type {
  RetrievalHit,
  RetrievalMode,
  RetrievalOptions,
  RetrievalResult,
  RetrievalScores,
} from "./retrieval";
export {
  findInvisibleCodePoint,
  INVISIBLE_CODE_POINT_RANGES,
  isInvisibleCodePoint,
  scanThreat,
  THREAT_PATTERN_IDS,
} from "./threats";

export const MEMORY_STORE_FORMAT_VERSION = 2;
export const DEFAULT_BUDGETS = { profile: 1375, project: 2200 } as const;
export const DISCLOSURE =
  "Deletion cannot erase influence on already-trained model weights; retire or retrain these manifests.";
export type MemoryStoreErrorCode =
  | "invalid_input"
  | "scope_denied"
  | "not_found"
  | "conflict"
  | "budget_exceeded"
  | "corrupt_record"
  | "unknown_format"
  | "journal_incompatible"
  | "closed"
  | "storage_error";
export class MemoryStoreError extends Error {
  constructor(
    public readonly code: MemoryStoreErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MemoryStoreError";
  }
}
function fail(
  code: MemoryStoreErrorCode,
  details?: Record<string, unknown>,
  cause?: unknown,
): never {
  throw new MemoryStoreError(
    code,
    `Memory store: ${code}`,
    details,
    cause === undefined ? undefined : { cause },
  );
}
function storageError(cause: unknown): never {
  if (cause instanceof MemoryStoreError) throw cause;
  fail(
    "storage_error",
    cause instanceof SQLiteError ? { sqlite_code: cause.code } : undefined,
    cause,
  );
}
const id = z.string().min(1);
const timestamp = z.string().datetime({ offset: true });
export const RequestContextSchema = z
  .object({ schema_version: z.literal(1), scope: ScopeSchema, request_id: id })
  .strict();
export const MemoryEntrySchema = z
  .object({
    entry_id: id,
    scope: ScopeSchema,
    target: z.enum(["profile", "project"]),
    fact: z.string(),
    revision: z.number().int().nonnegative(),
    source_event_ids: z.array(id),
    observed_at: timestamp,
    verified_at: timestamp.nullable(),
    supersedes: id.nullable(),
    deleted: z.boolean(),
  })
  .strict();
const operationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("add"), entry: MemoryEntrySchema }).strict(),
  z
    .object({
      operation: z.literal("patch"),
      entry_id: id,
      fact: z.string(),
      source_event_ids: z.array(id),
    })
    .strict(),
  z.object({ operation: z.literal("remove"), entry_id: id }).strict(),
]);
const validate = <S extends z.ZodTypeAny>(
  schema: S,
  value: unknown,
): z.output<S> => {
  const result = schema.safeParse(value);
  return result.success ? result.data : fail("invalid_input");
};
export function canonicalJson(value: unknown): string {
  return sharedCanonicalJson(value, { error: () => fail("invalid_input") });
}
/** Assumes `scanThreat` already rejected invisible code points; facts also refuse `\r`. */
const fact = (value: string): string => {
  if (value.includes("\r")) fail("invalid_input");
  if (!value.trim() || value.includes("\n§\n")) fail("invalid_input");
  return value.trim();
};
export interface MemoryStoreOptions {
  rootDir: string;
  budgets?: { profile?: number; project?: number };
  hostPrivateRoots?: string[];
  now?: () => Date;
  embedder?: EmbeddingProvider | ResilientEmbeddingProvider;
}
export interface MemorySnapshot {
  revision: number;
  entries: MemoryEntry[];
}
export interface DatasetCandidate {
  source_id: string;
  source_ids: string[];
  text: string;
  kind: "memory" | "journal";
}
export interface ErasureResult {
  affected_training_manifests: string[];
  disclosure: string;
}
export interface HistoryHit {
  source: { session_id: string; entry_id: string };
  role: JournalMessage["role"];
  timestamp: string;
  text: string;
  surrounding: { before: JournalMessage[]; after: JournalMessage[] };
}
interface EntryRow {
  entry_id: string;
  owner: string;
  project: string;
  workspace: string;
  target: string;
  first_seq: number;
}
interface RevisionRow {
  entry_id: string;
  revision: number;
  commit_seq: number;
  record: string;
  row_hash: string;
  request_id: string;
  superseded_by: string | null;
}
class EmbeddingInferenceError extends Error {}

interface EmbeddingRow {
  model_id: string;
  content_hash: string;
  dimensions: number;
  vector: Uint8Array;
}
interface JournalRow {
  scope_key: string;
  session_id: string;
  entry_id: string;
  record: string;
  row_hash: string;
}
const visibility =
  "owner = ? AND (target = 'profile' OR (project = ? AND (workspace = '' OR workspace = ?)))";
const journalVisibility = "owner = ? AND project = ? AND workspace = ?";
const args = (ctx: RequestContext): [string, string, string] => [
  ctx.scope.owner_id,
  ctx.scope.project_id,
  ctx.scope.workspace_id ?? "",
];
const scopeKey = (ctx: RequestContext): string =>
  sha256(canonicalJson(ctx.scope));
const streamKey = (entry: MemoryEntry): string =>
  sha256(
    canonicalJson(
      entry.target === "profile"
        ? ["profile", entry.scope.owner_id]
        : [
            "project",
            entry.scope.owner_id,
            entry.scope.project_id,
            entry.scope.workspace_id ?? "",
          ],
    ),
  );
const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "of",
  "to",
  "and",
  "or",
  "in",
  "for",
]);

/** Lower-cased query tokens that search/searchHistory actually require, stop words removed. */
export const searchTerms = (query: string): string[] =>
  (query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(
    (t) => !STOP_WORDS.has(t),
  );

const tokens = (query: string): string =>
  searchTerms(query)
    .map((t) => `"${t}"`)
    .join(" AND ");

export function formatSnapshot(
  snapshot: MemorySnapshot,
  budgets: { profile?: number; project?: number } = {},
): string {
  return (["profile", "project"] as const)
    .map((target) => {
      const text = snapshot.entries
        .filter((e) => e.target === target)
        .map((e) => e.fact)
        .join("\n§\n");
      return `<${target} ${[...text].length}/${budgets[target] ?? DEFAULT_BUDGETS[target]}>\n${text}\n</${target}>`;
    })
    .join("\n");
}

export const PROPOSAL_LIMITS = {
  pending_per_scope: 64,
  operations: 32,
  rationale_length: 2048,
  reason_length: 1024,
  source_length: 128,
  actor_length: 128,
  task_id_length: 1024,
} as const;
const proposalInputSchema = z
  .object({
    source: z.string().min(1).max(PROPOSAL_LIMITS.source_length),
    operations: z.array(operationSchema).min(1).max(PROPOSAL_LIMITS.operations),
    rationale: z.string().min(1).max(PROPOSAL_LIMITS.rationale_length),
    expected_revision: z.number().int().nonnegative(),
    task_id: z.string().min(1).max(PROPOSAL_LIMITS.task_id_length).optional(),
  })
  .strict();
const proposalStatusSchema = z.enum([
  "pending",
  "accepted",
  "rejected",
  "reverted",
]);
const proposalFilterSchema = z
  .object({
    task_id: z.string().min(1).max(PROPOSAL_LIMITS.task_id_length).optional(),
  })
  .strict();
const resolutionSchema = z
  .object({ resolved_by: z.string().optional() })
  .strict();
const revertSchema = z
  .object({ resolved_by: z.string().optional(), reason: z.string().optional() })
  .strict();
interface ProposalRow {
  proposal_id: string;
  status: string;
  record: string;
}
export class DurableMemoryStore
  implements MemoryService, MemoryProposalService, MemoryProposalReversal
{
  private db!: Database;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private budgets: { profile: number; project: number };
  private readonly embedder: ResilientEmbeddingProvider | EmbeddingProvider;
  constructor(private readonly options: MemoryStoreOptions) {
    this.embedder = options.embedder ?? createDefaultEmbeddingProvider();
    for (const provider of "primary" in this.embedder
      ? [this.embedder.primary, this.embedder.fallback]
      : [this.embedder]) {
      validate(id, provider.modelId);
      validate(z.number().int().positive(), provider.dimensions);
    }
    this.budgets = validate(
      z.object({
        profile: z.number().int().nonnegative(),
        project: z.number().int().nonnegative(),
      }),
      { ...DEFAULT_BUDGETS, ...options.budgets },
    );
    try {
      mkdirSync(options.rootDir, { recursive: true, mode: 0o700 });
      this.db = new Database(path.join(options.rootDir, "memory.sqlite"), {
        create: true,
      });
      this.db.exec(
        "PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;",
      );
      this.db.exec("BEGIN IMMEDIATE");
      const version = this.db.query("PRAGMA user_version").get() as {
        user_version: number;
      };
      if (
        version.user_version !== 0 &&
        version.user_version !== MEMORY_STORE_FORMAT_VERSION
      ) {
        this.db.close();
        fail("unknown_format");
      }
      if (version.user_version === 0) {
        const tables = this.db
          .query("SELECT name FROM sqlite_master WHERE type='table'")
          .all();
        if (tables.length) {
          this.db.close();
          fail("unknown_format");
        }
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS sequence (id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER NOT NULL);
        INSERT OR IGNORE INTO sequence VALUES (1,0);
        CREATE TABLE IF NOT EXISTS streams (stream_key TEXT PRIMARY KEY, owner TEXT, project TEXT, workspace TEXT, target TEXT, last_seq INTEGER);
        CREATE TABLE IF NOT EXISTS entries (entry_id TEXT PRIMARY KEY, owner TEXT, project TEXT, workspace TEXT, target TEXT, first_seq INTEGER);
        CREATE TABLE IF NOT EXISTS entry_revisions (entry_id TEXT, revision INTEGER, commit_seq INTEGER, record TEXT, row_hash TEXT, request_id TEXT, superseded_by TEXT, PRIMARY KEY(entry_id,revision));
        CREATE TABLE IF NOT EXISTS memory_embeddings (entry_id TEXT NOT NULL PRIMARY KEY, model_id TEXT NOT NULL, content_hash TEXT NOT NULL, dimensions INTEGER NOT NULL, vector BLOB NOT NULL, updated_at TEXT NOT NULL);
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(entry_id UNINDEXED, fact, tokenize="unicode61 tokenchars '_'");
        INSERT INTO memory_fts(memory_fts,rank) VALUES('secure-delete',1);
        CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, scope_key TEXT, owner TEXT, project TEXT, workspace TEXT);
        CREATE TABLE IF NOT EXISTS session_claims (session_digest TEXT PRIMARY KEY, scope_key TEXT);
        CREATE TABLE IF NOT EXISTS journal (session_id TEXT, entry_id TEXT, scope_key TEXT, record TEXT, row_hash TEXT, PRIMARY KEY(session_id,entry_id));
        CREATE VIRTUAL TABLE IF NOT EXISTS journal_fts USING fts5(session_id UNINDEXED, entry_id UNINDEXED, text, tokenize="unicode61 tokenchars '_'");
        INSERT INTO journal_fts(journal_fts,rank) VALUES('secure-delete',1);
        CREATE TABLE IF NOT EXISTS exclusions (digest TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS dataset_use (scope_key TEXT, manifest_id TEXT, source_id TEXT, evidence_id TEXT, session_id TEXT, entry_id TEXT, PRIMARY KEY(scope_key,manifest_id,source_id,evidence_id));
        CREATE TABLE IF NOT EXISTS exports (scope_key TEXT, digest TEXT, owner TEXT, PRIMARY KEY(scope_key,digest));
        CREATE TABLE IF NOT EXISTS proposals (proposal_id TEXT PRIMARY KEY, scope_key TEXT, status TEXT, ordinal INTEGER, record TEXT);
        PRAGMA user_version=2; COMMIT;`);
    } catch (e) {
      storageError(e);
    }
  }
  private context(ctx: RequestContext): RequestContext {
    if (this.closed) fail("closed");
    return validate(RequestContextSchema, ctx);
  }
  private transaction<T>(work: () => T, write = false): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      storageError(e);
    }
  }
  private write<T>(work: () => T, erase = false): Promise<T> {
    const next = this.queue.then(() => {
      if (this.closed) fail("closed");
      const result = this.transaction(work, true);
      if (erase) this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }
  private nextSeq(): number {
    return (
      this.db
        .query("UPDATE sequence SET seq=seq+1 WHERE id=1 RETURNING seq")
        .get() as { seq: number }
    ).seq;
  }
  private validateFact(value: string): string {
    for (const root of [
      this.options.rootDir,
      path.resolve(this.options.rootDir),
      ...(this.options.hostPrivateRoots ?? []),
    ]) {
      if (root && value.includes(root)) fail("invalid_input");
    }
    const threat = scanThreat(value);
    if (threat) fail("invalid_input", { threat });
    return fact(value);
  }
  private revision(ctx: RequestContext): number {
    return (
      this.db
        .query(
          `SELECT COALESCE(MAX(last_seq),0) AS seq FROM streams WHERE ${visibility}`,
        )
        .get(...args(ctx)) as { seq: number }
    ).seq;
  }
  private decode(row: RevisionRow): MemoryEntry {
    try {
      const record: unknown = JSON.parse(row.record);
      if (
        sha256(
          canonicalJson({
            record,
            commit_seq: row.commit_seq,
            request_id: row.request_id,
            superseded_by: row.superseded_by,
          }),
        ) !== row.row_hash
      )
        fail("corrupt_record");
      const parsed = MemoryEntrySchema.safeParse(record);
      if (
        !parsed.success ||
        parsed.data.entry_id !== row.entry_id ||
        parsed.data.revision !== row.revision
      )
        fail("corrupt_record");
      return parsed.data;
    } catch {
      fail("corrupt_record");
    }
  }
  private visibleRows(ctx: RequestContext): EntryRow[] {
    return this.db
      .query(
        `SELECT * FROM entries WHERE ${visibility} ORDER BY first_seq,entry_id`,
      )
      .all(...args(ctx)) as EntryRow[];
  }
  private latest(
    entryId: string,
    at = Number.MAX_SAFE_INTEGER,
  ): RevisionRow | null {
    return this.db
      .query(
        "SELECT * FROM entry_revisions WHERE entry_id=? AND commit_seq<=? ORDER BY revision DESC LIMIT 1",
      )
      .get(entryId, at) as RevisionRow | null;
  }
  private find(
    ctx: RequestContext,
    entryId: string,
    live = false,
  ): MemoryEntry {
    validate(id, entryId);
    const row = this.db
      .query(`SELECT * FROM entries WHERE entry_id=? AND ${visibility}`)
      .get(entryId, ...args(ctx)) as EntryRow | null;
    if (!row) fail("not_found");
    const rev = this.latest(entryId);
    if (!rev) fail("corrupt_record");
    const entry = this.decode(rev);
    if (live && entry.deleted) fail("not_found");
    return entry;
  }
  private append(
    ctx: RequestContext,
    entry: MemoryEntry,
    seq: number,
    supersededBy: string | null = null,
  ): void {
    const record = canonicalJson(entry);
    this.db.query("INSERT INTO entry_revisions VALUES(?,?,?,?,?,?,?)").run(
      entry.entry_id,
      entry.revision,
      seq,
      record,
      sha256(
        canonicalJson({
          record: entry,
          commit_seq: seq,
          request_id: ctx.request_id,
          superseded_by: supersededBy,
        }),
      ),
      ctx.request_id,
      supersededBy,
    );
    this.db
      .query("DELETE FROM memory_fts WHERE entry_id=?")
      .run(entry.entry_id);
    if (!entry.deleted)
      this.db
        .query("INSERT INTO memory_fts(entry_id,fact) VALUES(?,?)")
        .run(entry.entry_id, entry.fact);
    if (entry.deleted) this.deleteEmbedding(entry.entry_id);
    else
      this.db
        .query(
          "DELETE FROM memory_embeddings WHERE entry_id=? AND content_hash<>?",
        )
        .run(entry.entry_id, sha256(entry.fact));
    this.db
      .query(
        "INSERT INTO streams VALUES(?,?,?,?,?,?) ON CONFLICT(stream_key) DO UPDATE SET last_seq=excluded.last_seq",
      )
      .run(
        streamKey(entry),
        entry.scope.owner_id,
        entry.target === "profile" ? "" : entry.scope.project_id,
        entry.scope.workspace_id ?? "",
        entry.target,
        seq,
      );
  }
  async snapshot(ctx: RequestContext): Promise<MemorySnapshot> {
    this.context(ctx);
    return this.transaction(() => this.view(ctx, this.revision(ctx)));
  }
  private view(ctx: RequestContext, at: number): MemorySnapshot {
    const entries = this.visibleRows(ctx).flatMap((row) => {
      const rev = this.latest(row.entry_id, at);
      if (!rev) return [];
      const entry = this.decode(rev);
      return entry.deleted ? [] : [entry];
    });
    return { revision: at, entries };
  }
  async snapshotAt(
    ctx: RequestContext,
    revision: number,
  ): Promise<MemorySnapshot> {
    this.context(ctx);
    validate(z.number().int().nonnegative(), revision);
    return this.transaction(() => {
      if (revision > this.revision(ctx)) fail("invalid_input");
      return this.view(ctx, revision);
    });
  }
  async batch(
    ctx: RequestContext,
    expectedRevision: number,
    operations: MemoryOperation[],
  ): Promise<number> {
    return (await this.batchWithReport(ctx, expectedRevision, operations))
      .revision;
  }
  async batchWithReport(
    ctx: RequestContext,
    expectedRevision: number,
    operations: MemoryOperation[],
  ): Promise<ErasureResult & { revision: number }> {
    this.context(ctx);
    validate(z.number().int().nonnegative(), expectedRevision);
    const ops = validate(z.array(operationSchema), operations);
    return this.write(() => this.applyBatch(ctx, expectedRevision, ops));
  }
  private applyBatch(
    ctx: RequestContext,
    expectedRevision: number,
    ops: MemoryOperation[],
  ): ErasureResult & { revision: number } {
    {
      const current = this.revision(ctx);
      if (current !== expectedRevision)
        fail("conflict", { current_revision: current });
      if (!ops.length)
        return {
          revision: current,
          affected_training_manifests: [],
          disclosure: DISCLOSURE,
        };
      const seq = this.nextSeq();
      const removedSources: string[] = [];
      const targets = new Set<"profile" | "project">();
      const changedWorkspaces = new Set<string>();
      for (const op of ops) {
        if (op.operation === "add") {
          targets.add(op.entry.target);
          if (op.entry.target === "project")
            changedWorkspaces.add(op.entry.scope.workspace_id ?? "");
          const entry = {
            ...op.entry,
            fact: this.validateFact(op.entry.fact),
            revision: 1,
          };
          if (entry.deleted) fail("invalid_input");
          if (
            entry.scope.owner_id !== ctx.scope.owner_id ||
            entry.scope.project_id !== ctx.scope.project_id ||
            (entry.scope.workspace_id !== undefined &&
              entry.scope.workspace_id !== ctx.scope.workspace_id) ||
            (entry.target === "profile" &&
              entry.scope.workspace_id !== undefined)
          )
            fail("scope_denied");
          if (
            this.db
              .query("SELECT 1 FROM entries WHERE entry_id=?")
              .get(entry.entry_id) ||
            this.excluded(`memory:${entry.entry_id}`)
          )
            fail("conflict");
          if (entry.supersedes) {
            const old = this.find(ctx, entry.supersedes, true);
            if (
              old.target !== entry.target ||
              canonicalJson(old.scope) !== canonicalJson(entry.scope)
            )
              fail("not_found");
            if (old.target === "project")
              changedWorkspaces.add(old.scope.workspace_id ?? "");
            removedSources.push(...this.memorySources(old.entry_id));
            this.append(
              ctx,
              { ...old, revision: old.revision + 1, deleted: true },
              seq,
              entry.entry_id,
            );
          }
          this.db
            .query("INSERT INTO entries VALUES(?,?,?,?,?,?)")
            .run(
              entry.entry_id,
              entry.scope.owner_id,
              entry.scope.project_id,
              entry.scope.workspace_id ?? "",
              entry.target,
              seq,
            );
          this.append(ctx, entry, seq);
        } else {
          const old = this.find(ctx, op.entry_id, true);
          targets.add(old.target);
          if (old.target === "project")
            changedWorkspaces.add(old.scope.workspace_id ?? "");
          removedSources.push(...this.memorySources(old.entry_id));
          this.append(
            ctx,
            op.operation === "remove"
              ? { ...old, revision: old.revision + 1, deleted: true }
              : {
                  ...old,
                  revision: old.revision + 1,
                  fact: this.validateFact(op.fact),
                  source_event_ids: op.source_event_ids,
                },
            seq,
          );
        }
      }
      this.checkBudgets(ctx, targets, changedWorkspaces);
      return {
        revision: seq,
        affected_training_manifests: this.affected(ctx, removedSources),
        disclosure: DISCLOSURE,
      };
    }
  }
  private checkBudgets(
    ctx: RequestContext,
    targets: Set<"profile" | "project">,
    changedWorkspaces: Set<string>,
  ): void {
    const rows = this.db
      .query(
        "SELECT * FROM entries WHERE owner=? AND (target='profile' OR project=?) ORDER BY first_seq,entry_id",
      )
      .all(ctx.scope.owner_id, ctx.scope.project_id) as EntryRow[];
    const entries = rows.flatMap((row) => {
      const rev = this.latest(row.entry_id);
      if (!rev) fail("corrupt_record");
      const e = this.decode(rev);
      return e.deleted ? [] : [e];
    });
    const check = (target: "profile" | "project", workspace: string) => {
      if (!targets.has(target)) return;
      if (
        target === "project" &&
        workspace &&
        !changedWorkspaces.has("") &&
        !changedWorkspaces.has(workspace)
      )
        return;
      const text = entries
        .filter(
          (e) =>
            e.target === target &&
            (target === "profile" ||
              !e.scope.workspace_id ||
              e.scope.workspace_id === workspace),
        )
        .map((e) => e.fact)
        .join("\n§\n");
      const size = [...text].length,
        limit = this.budgets[target];
      if (size > limit) {
        if (workspace && workspace !== ctx.scope.workspace_id)
          fail("budget_exceeded", {
            target,
            workspace_scoped: true,
            foreign_workspace: true,
            limit,
          });
        fail("budget_exceeded", {
          target,
          workspace_scoped: !!workspace,
          final_chars: size,
          limit,
          over_by: size - limit,
        });
      }
    };
    check("profile", "");
    check("project", "");
    for (const workspace of new Set(
      entries
        .filter((e) => e.target === "project")
        .map((e) => e.scope.workspace_id)
        .filter((s): s is string => !!s),
    ))
      check("project", workspace);
  }
  async search(ctx: RequestContext, query: string): Promise<MemoryEntry[]> {
    this.context(ctx);
    validate(z.string(), query);
    const match = tokens(query);
    if (!match) return [];
    return this.transaction(() =>
      (
        this.db
          .query(
            `SELECT e.entry_id FROM memory_fts JOIN entries e ON e.entry_id=memory_fts.entry_id WHERE memory_fts MATCH ? AND ${visibility} ORDER BY bm25(memory_fts),e.entry_id`,
          )
          .all(match, ...args(ctx)) as { entry_id: string }[]
      ).map((row) => this.find(ctx, row.entry_id, true)),
    );
  }
  private cachedEmbedding(
    entryId: string,
    hash: string,
    provider: EmbeddingProvider,
  ): Float32Array | undefined {
    const row = this.db
      .query(
        "SELECT model_id,content_hash,dimensions,vector FROM memory_embeddings WHERE entry_id=?",
      )
      .get(entryId) as EmbeddingRow | null;
    if (
      row?.model_id === provider.modelId &&
      row.content_hash === hash &&
      row.dimensions === provider.dimensions
    ) {
      try {
        return deserializeEmbedding(row.vector, row.dimensions);
      } catch {
        fail("corrupt_record");
      }
    }
  }
  private async embed(
    provider: EmbeddingProvider,
    texts: readonly string[],
  ): Promise<Float32Array[]> {
    if (!texts.length) return [];
    try {
      const vectors = await provider.embed(texts);
      if (
        vectors.length !== texts.length ||
        Array.from(vectors).some(
          (vector) =>
            !(vector instanceof Float32Array) ||
            vector.length !== provider.dimensions ||
            vector.some((value) => !Number.isFinite(value)),
        )
      ) {
        throw new Error("Embedding provider returned an invalid batch");
      }
      return vectors;
    } catch (cause) {
      if ("primary" in this.embedder && provider === this.embedder.primary)
        throw new EmbeddingInferenceError("Primary embedding failed", {
          cause,
        });
      throw cause;
    }
  }
  private async withEmbeddingFallback<T>(
    work: (provider: EmbeddingProvider) => Promise<T>,
  ): Promise<T> {
    if (!("primary" in this.embedder)) return work(this.embedder);
    try {
      return await work(this.embedder.primary);
    } catch (error) {
      if (!(error instanceof EmbeddingInferenceError)) throw error;
      return work(this.embedder.fallback);
    }
  }
  async syncEmbeddings(ctx: RequestContext): Promise<number> {
    return this.withEmbeddingFallback((provider) =>
      this.syncWithProvider(ctx, provider),
    );
  }
  private async syncWithProvider(
    ctx: RequestContext,
    provider: EmbeddingProvider,
  ): Promise<number> {
    this.context(ctx);
    const pending = this.transaction(() =>
      this.view(ctx, this.revision(ctx)).entries.flatMap((entry) => {
        const hash = sha256(entry.fact);
        return this.cachedEmbedding(entry.entry_id, hash, provider)
          ? []
          : [{ entry, hash }];
      }),
    );
    if (!pending.length) return 0;
    const vectors = await this.embed(
      provider,
      pending.map(({ entry }) => entry.fact),
    );
    return this.write(() => {
      const put = this.db.query(
        `INSERT INTO memory_embeddings(entry_id,model_id,content_hash,dimensions,vector,updated_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(entry_id) DO UPDATE SET model_id=excluded.model_id,content_hash=excluded.content_hash,
           dimensions=excluded.dimensions,vector=excluded.vector,updated_at=excluded.updated_at`,
      );
      let indexed = 0;
      for (const [i, { entry, hash }] of pending.entries()) {
        const row = this.latest(entry.entry_id);
        if (!row) continue;
        const current = this.decode(row);
        if (
          current.deleted ||
          sha256(current.fact) !== hash ||
          this.cachedEmbedding(entry.entry_id, hash, provider)
        )
          continue;
        const vector = vectors[i];
        if (!vector) throw new Error("Missing embedding vector");
        put.run(
          entry.entry_id,
          provider.modelId,
          hash,
          provider.dimensions,
          serializeEmbedding(vector),
          this.now(),
        );
        indexed++;
      }
      return indexed;
    });
  }
  private lexicalScores(
    ctx: RequestContext,
    terms: string[],
    includeProfile: boolean,
  ): Map<string, number> {
    const scores = new Map<string, number>();
    if (!terms.length) return scores;
    const query = this.db.query(
      `SELECT e.entry_id, -bm25(memory_fts) AS relevance FROM memory_fts
       JOIN entries e ON e.entry_id=memory_fts.entry_id
       WHERE memory_fts MATCH ? AND ${visibility} AND (? OR e.target <> 'profile')
       ORDER BY relevance DESC,e.entry_id`,
    );
    const match = (operator: string) =>
      query.all(terms.join(operator), ...args(ctx), Number(includeProfile)) as {
        entry_id: string;
        relevance: number;
      }[];
    const add = (rows: ReturnType<typeof match>, scale: number) => {
      const best = rows[0]?.relevance || 1;
      for (const { entry_id, relevance } of rows)
        scores.set(
          entry_id,
          Math.max(scores.get(entry_id) ?? 0, (relevance / best) * scale),
        );
    };
    const strict = match(" AND ");
    if (strict.length < 3 && terms.length > 1)
      add(match(" OR "), strict.length ? 0.7 : 1);
    add(strict, 1);
    return scores;
  }
  async retrieve(
    ctx: RequestContext,
    query: string,
    options?: RetrievalOptions,
  ): Promise<RetrievalResult> {
    ctx = this.context(ctx);
    validate(z.string(), query);
    const settings = validate(retrievalOptionsSchema, options ?? {});
    const now = settings.now ?? this.options.now?.() ?? new Date();
    if (!settings.limit || !/[\p{L}\p{N}_]/u.test(query))
      return rankRetrieval([], undefined, settings, now);
    return settings.mode === "bm25"
      ? this.retrieveWithProvider(ctx, query, settings, now)
      : this.withEmbeddingFallback((provider) =>
          this.retrieveWithProvider(ctx, query, settings, now, provider),
        );
  }
  private async retrieveWithProvider(
    ctx: RequestContext,
    query: string,
    settings: z.output<typeof retrievalOptionsSchema>,
    now: Date,
    provider?: EmbeddingProvider,
  ): Promise<RetrievalResult> {
    this.context(ctx);
    const { revision, candidates } = this.transaction(() => {
      const revision = this.revision(ctx);
      const scores =
        settings.mode === "semantic"
          ? new Map<string, number>()
          : this.lexicalScores(
              ctx,
              [...new Set(searchTerms(query))].map((term) => `"${term}"`),
              settings.includeProfile,
            );
      const candidates = this.view(ctx, revision).entries.flatMap((entry) => {
        const bm25 = scores.get(entry.entry_id) ?? 0;
        if (
          (!settings.includeProfile && entry.target === "profile") ||
          (!provider && !bm25)
        )
          return [];
        return [
          {
            entry,
            bm25,
            vector: provider
              ? this.cachedEmbedding(
                  entry.entry_id,
                  sha256(entry.fact),
                  provider,
                )
              : undefined,
          },
        ];
      });
      return { revision, candidates };
    });
    if (provider && candidates.length) {
      const missing = candidates.filter(({ vector }) => !vector);
      const [embeddedQuery, ...vectors] = await this.embed(provider, [
        query,
        ...missing.map(({ entry }) => entry.fact),
      ]);
      for (const [i, candidate] of missing.entries())
        candidate.vector = vectors[i];
      this.context(ctx);
      const live = this.transaction(() =>
        this.revision(ctx) === revision
          ? candidates
          : candidates.filter(
              ({ entry }) =>
                this.latest(entry.entry_id)?.revision === entry.revision,
            ),
      );
      return rankRetrieval(live, embeddedQuery, settings, now);
    }
    return rankRetrieval(candidates, undefined, settings, now);
  }
  async provenance(
    ctx: RequestContext,
    entryId: string,
  ): Promise<MemoryEntry[]> {
    this.context(ctx);
    return this.transaction(() => {
      this.find(ctx, entryId);
      const seen = new Set<string>();
      const output: MemoryEntry[] = [];
      const visit = (key: string) => {
        if (seen.has(key)) return;
        seen.add(key);
        let entry: MemoryEntry;
        try {
          entry = this.find(ctx, key);
        } catch (e) {
          if (e instanceof MemoryStoreError && e.code === "not_found") return;
          throw e;
        }
        const rows = this.db
          .query(
            "SELECT * FROM entry_revisions WHERE entry_id=? ORDER BY revision",
          )
          .all(key) as RevisionRow[];
        if (entry.supersedes) visit(entry.supersedes);
        output.push(...rows.map((row) => this.decode(row)));
        for (const row of rows) if (row.superseded_by) visit(row.superseded_by);
      };
      visit(entryId);
      return output;
    });
  }
  private excluded(key: string): boolean {
    return !!this.db
      .query("SELECT 1 FROM exclusions WHERE digest=?")
      .get(sha256(key));
  }
  private exclude(key: string): void {
    this.db
      .query("INSERT OR IGNORE INTO exclusions VALUES(?)")
      .run(sha256(key));
  }
  private journalRows(ctx: RequestContext): JournalRow[] {
    return this.db
      .query(
        `SELECT j.* FROM journal j JOIN sessions s ON s.session_id=j.session_id WHERE ${journalVisibility} ORDER BY j.session_id,j.entry_id`,
      )
      .all(...args(ctx)) as JournalRow[];
  }
  private decodeJournal(row: JournalRow): JournalMessage {
    try {
      const record: unknown = JSON.parse(row.record);
      if (sha256(canonicalJson(record)) !== row.row_hash)
        fail("corrupt_record");
      const parsed = JournalMessageSchema.safeParse(record);
      if (
        !parsed.success ||
        parsed.data.entry_id !== row.entry_id ||
        parsed.data.session_id !== row.session_id
      )
        fail("corrupt_record");
      return parsed.data;
    } catch {
      fail("corrupt_record");
    }
  }
  async indexJournal(ctx: RequestContext, input: JournalInput): Promise<void> {
    this.context(ctx);
    let messages: JournalMessage[];
    try {
      messages = parseJournal(input, [
        this.options.rootDir,
        path.resolve(this.options.rootDir),
        ...(this.options.hostPrivateRoots ?? []),
      ]);
    } catch {
      fail("journal_incompatible");
    }
    return this.write(() => {
      const existing = this.db
        .query("SELECT scope_key FROM session_claims WHERE session_digest=?")
        .get(sha256(input.session_id)) as { scope_key: string } | null;
      if (existing && existing.scope_key !== scopeKey(ctx))
        fail("scope_denied");
      if (this.excluded(canonicalJson([scopeKey(ctx), input.session_id])))
        return;
      this.db
        .query("INSERT OR IGNORE INTO session_claims VALUES(?,?)")
        .run(sha256(input.session_id), scopeKey(ctx));
      this.db
        .query("INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?)")
        .run(input.session_id, scopeKey(ctx), ...args(ctx));
      this.dropSession(ctx, input.session_id, false);
      for (const message of messages) {
        if (
          this.excluded(
            canonicalJson([scopeKey(ctx), input.session_id, message.entry_id]),
          )
        )
          continue;
        const record = canonicalJson(message);
        this.db
          .query("INSERT INTO journal VALUES(?,?,?,?,?)")
          .run(
            input.session_id,
            message.entry_id,
            scopeKey(ctx),
            record,
            sha256(record),
          );
        this.db
          .query(
            "INSERT INTO journal_fts(session_id,entry_id,text) VALUES(?,?,?)",
          )
          .run(input.session_id, message.entry_id, message.text);
      }
    });
  }
  private visibleSession(ctx: RequestContext, sessionId: string): boolean {
    return !!this.db
      .query(
        `SELECT 1 FROM sessions WHERE session_id=? AND ${journalVisibility} AND scope_key=? AND EXISTS (SELECT 1 FROM session_claims WHERE session_digest=? AND scope_key=?)`,
      )
      .get(
        sessionId,
        ...args(ctx),
        scopeKey(ctx),
        sha256(sessionId),
        scopeKey(ctx),
      );
  }
  private dropSession(
    ctx: RequestContext,
    sessionId: string,
    session = true,
  ): void {
    if (!this.visibleSession(ctx, sessionId)) fail("not_found");
    this.db.query("DELETE FROM journal_fts WHERE session_id=?").run(sessionId);
    this.db.query("DELETE FROM journal WHERE session_id=?").run(sessionId);
    if (session)
      this.db.query("DELETE FROM sessions WHERE session_id=?").run(sessionId);
  }
  async searchHistory(
    ctx: RequestContext,
    query: string,
    options: { limit?: number; before?: number; after?: number } = {},
  ): Promise<HistoryHit[]> {
    this.context(ctx);
    validate(z.string(), query);
    const opts = validate(
      z
        .object({
          limit: z.number().int().nonnegative().max(1000).default(20),
          before: z.number().int().nonnegative().max(100).default(0),
          after: z.number().int().nonnegative().max(100).default(0),
        })
        .strict(),
      options,
    );
    const match = tokens(query);
    if (!match) return [];
    return this.transaction(() => {
      const rows = this.db
        .query(
          `SELECT j.* FROM journal_fts JOIN journal j ON j.session_id=journal_fts.session_id AND j.entry_id=journal_fts.entry_id JOIN sessions s ON s.session_id=j.session_id WHERE journal_fts MATCH ? AND ${journalVisibility} ORDER BY bm25(journal_fts),j.session_id,j.entry_id LIMIT ?`,
        )
        .all(match, ...args(ctx), opts.limit) as JournalRow[];
      return rows.map((row) => {
        const message = this.decodeJournal(row);
        const all = (
          this.db
            .query("SELECT * FROM journal WHERE session_id=?")
            .all(row.session_id) as JournalRow[]
        )
          .map((r) => this.decodeJournal(r))
          .sort((a, b) => a.seq - b.seq);
        const before: JournalMessage[] = [],
          after: JournalMessage[] = [];
        const visited = new Set([message.entry_id]);
        let cursor = message;
        for (let n = 0; n < opts.before; n++) {
          const parent = all.find((m) => m.entry_id === cursor.parent_id);
          if (!parent || visited.has(parent.entry_id)) break;
          visited.add(parent.entry_id);
          before.unshift(parent);
          cursor = parent;
        }
        cursor = message;
        for (let n = 0; n < opts.after; n++) {
          const child = all.find((m) => m.parent_id === cursor.entry_id);
          if (!child || visited.has(child.entry_id)) break;
          visited.add(child.entry_id);
          after.push(child);
          cursor = child;
        }
        return {
          source: { session_id: row.session_id, entry_id: row.entry_id },
          role: message.role,
          timestamp: message.timestamp,
          text: message.text,
          surrounding: { before, after },
        };
      });
    });
  }
  async datasetCandidates(ctx: RequestContext): Promise<DatasetCandidate[]> {
    this.context(ctx);
    return this.transaction(() => [
      ...this.view(ctx, this.revision(ctx)).entries.map((e) => ({
        source_id: `memory:${e.entry_id}`,
        source_ids: [`memory:${e.entry_id}`, ...e.source_event_ids],
        text: e.fact,
        kind: "memory" as const,
      })),
      ...this.journalRows(ctx).map((row) => {
        const m = this.decodeJournal(row);
        const source = this.journalSource(m.session_id, m.entry_id);
        return {
          source_id: source,
          source_ids: [source],
          text: m.text,
          kind: "journal" as const,
        };
      }),
    ]);
  }
  async recordDatasetUse(
    ctx: RequestContext,
    manifestId: string,
    sourceIds: string[],
  ): Promise<void> {
    this.context(ctx);
    validate(id, manifestId);
    validate(z.array(id), sourceIds);
    return this.write(() => {
      const allowed = new Map<string, Set<string>>();
      const allow = (source: string, evidence: string) => {
        const matches = allowed.get(source) ?? new Set<string>();
        matches.add(evidence);
        allowed.set(source, matches);
      };
      for (const e of this.view(ctx, this.revision(ctx)).entries) {
        allow(`memory:${e.entry_id}`, `memory:${e.entry_id}`);
        for (const s of e.source_event_ids) allow(s, `memory:${e.entry_id}`);
      }
      for (const row of this.journalRows(ctx))
        allow(
          this.journalSource(row.session_id, row.entry_id),
          this.journalSource(row.session_id, row.entry_id),
        );
      if (sourceIds.some((s) => !allowed.has(s))) fail("not_found");
      for (const source of sourceIds)
        for (const evidence of allowed.get(source) ?? []) {
          const [sessionId, entryId] = evidence.startsWith("journal:")
            ? (JSON.parse(evidence.slice("journal:".length)) as [
                string,
                string,
              ])
            : [null, null];
          this.db
            .query("INSERT OR IGNORE INTO dataset_use VALUES(?,?,?,?,?,?)")
            .run(
              scopeKey(ctx),
              manifestId,
              source,
              evidence,
              sessionId,
              entryId,
            );
        }
    });
  }
  private affected(ctx: RequestContext, sources: string[]): string[] {
    const out = new Set<string>();
    for (const source of sources)
      for (const row of this.db
        .query(
          "SELECT manifest_id FROM dataset_use WHERE evidence_id=? AND scope_key=?",
        )
        .all(source, scopeKey(ctx)) as { manifest_id: string }[])
        out.add(row.manifest_id);
    return [...out].sort();
  }
  private memorySources(entryId: string): string[] {
    return [`memory:${entryId}`];
  }
  private journalSource(sessionId: string, entryId: string): string {
    return `journal:${canonicalJson([sessionId, entryId])}`;
  }
  private journalDatasetSources(
    ctx: RequestContext,
    sessionId: string,
  ): string[] {
    return (
      this.db
        .query(
          "SELECT DISTINCT evidence_id FROM dataset_use WHERE scope_key=? AND session_id=?",
        )
        .all(scopeKey(ctx), sessionId) as { evidence_id: string }[]
    ).map((row) => row.evidence_id);
  }
  private clearDatasetUse(ctx: RequestContext, sources: string[]): void {
    for (const source of sources)
      this.db
        .query("DELETE FROM dataset_use WHERE scope_key=? AND evidence_id=?")
        .run(scopeKey(ctx), source);
  }
  private clearExports(owner: string): void {
    for (const row of this.db
      .query("SELECT * FROM exports WHERE owner=?")
      .all(owner) as { scope_key: string; digest: string }[])
      rmSync(
        path.join(
          this.options.rootDir,
          "exports",
          row.scope_key,
          `${row.digest}.json`,
        ),
        { force: true },
      );
    this.db.query("DELETE FROM exports WHERE owner=?").run(owner);
  }
  private deleteEmbedding(entryId: string): void {
    this.db
      .query("DELETE FROM memory_embeddings WHERE entry_id=?")
      .run(entryId);
  }
  private eraseEntry(entryId: string): void {
    this.deleteEmbedding(entryId);
    this.db.query("DELETE FROM memory_fts WHERE entry_id=?").run(entryId);
    this.db.query("DELETE FROM entry_revisions WHERE entry_id=?").run(entryId);
    this.db.query("DELETE FROM entries WHERE entry_id=?").run(entryId);
    this.exclude(`memory:${entryId}`);
  }
  async forgetEntry(
    ctx: RequestContext,
    entryId: string,
  ): Promise<ErasureResult> {
    this.context(ctx);
    return this.write(() => {
      validate(id, entryId);
      const affected = this.affected(ctx, this.memorySources(entryId));
      let entry: MemoryEntry | undefined;
      try {
        entry = this.find(ctx, entryId);
      } catch (error) {
        if (
          !(error instanceof MemoryStoreError) ||
          error.code !== "not_found" ||
          !affected.length
        )
          throw error;
      }
      if (entry) {
        const seq = this.nextSeq();
        this.db
          .query("UPDATE streams SET last_seq=? WHERE stream_key=?")
          .run(seq, streamKey(entry));
        this.eraseEntry(entryId);
      }
      this.clearDatasetUse(ctx, this.memorySources(entryId));
      this.clearExports(ctx.scope.owner_id);
      return { affected_training_manifests: affected, disclosure: DISCLOSURE };
    }, true);
  }
  async excludeJournal(
    ctx: RequestContext,
    sessionId: string,
    entryIds?: string[],
  ): Promise<ErasureResult> {
    this.context(ctx);
    validate(id, sessionId);
    if (entryIds) validate(z.array(id), entryIds);
    return this.write(() => {
      const sources = entryIds
        ? entryIds.map((key) => this.journalSource(sessionId, key))
        : this.journalDatasetSources(ctx, sessionId);
      const affected = this.affected(ctx, sources);
      const visible = this.visibleSession(ctx, sessionId);
      if (!visible && !affected.length) fail("not_found");
      this.clearDatasetUse(ctx, sources);
      if (!visible)
        return {
          affected_training_manifests: affected,
          disclosure: DISCLOSURE,
        };
      if (!entryIds) {
        this.exclude(canonicalJson([scopeKey(ctx), sessionId]));
        this.dropSession(ctx, sessionId, false);
      } else
        for (const key of entryIds) {
          this.exclude(canonicalJson([scopeKey(ctx), sessionId, key]));
          this.db
            .query(
              "DELETE FROM journal WHERE session_id=? AND entry_id=? AND scope_key=?",
            )
            .run(sessionId, key, scopeKey(ctx));
          this.db
            .query("DELETE FROM journal_fts WHERE session_id=? AND entry_id=?")
            .run(sessionId, key);
        }
      this.clearExports(ctx.scope.owner_id);
      return { affected_training_manifests: affected, disclosure: DISCLOSURE };
    }, true);
  }
  async dropHistory(ctx: RequestContext, sessionId: string): Promise<void> {
    this.context(ctx);
    validate(id, sessionId);
    return this.write(() => {
      if (!this.visibleSession(ctx, sessionId)) fail("not_found");
      this.dropSession(ctx, sessionId, false);
    });
  }
  async export(ctx: RequestContext): Promise<ArtifactRef> {
    this.context(ctx);
    return this.write(() => {
      const history = this.visibleRows(ctx).map((row) => ({
        entry_id: row.entry_id,
        revisions: (
          this.db
            .query(
              "SELECT * FROM entry_revisions WHERE entry_id=? ORDER BY revision",
            )
            .all(row.entry_id) as RevisionRow[]
        ).map((r) => this.decode(r)),
      }));
      const sessions = (
        this.db
          .query(
            `SELECT * FROM sessions WHERE ${journalVisibility} ORDER BY session_id`,
          )
          .all(...args(ctx)) as { session_id: string }[]
      ).map((s) => {
        const messages = (
          this.db
            .query("SELECT * FROM journal WHERE session_id=?")
            .all(s.session_id) as JournalRow[]
        )
          .map((r) => this.decodeJournal(r))
          .sort((a, b) => a.seq - b.seq);
        return {
          session_id: s.session_id,
          entry_count: messages.length,
          messages,
        };
      });
      const data = Buffer.from(
        canonicalJson({
          format_version: MEMORY_STORE_FORMAT_VERSION,
          scope: ctx.scope,
          entries: history,
          sessions,
          dataset_use: [
            ...history.map((e) => `memory:${e.entry_id}`),
            ...sessions.flatMap((s) =>
              s.messages.map((m) =>
                this.journalSource(s.session_id, m.entry_id),
              ),
            ),
          ].flatMap((source) =>
            this.db
              .query(
                "SELECT manifest_id,source_id FROM dataset_use WHERE evidence_id=? AND scope_key=? ORDER BY manifest_id,source_id",
              )
              .all(source, scopeKey(ctx)),
          ),
          disclosure: DISCLOSURE,
        }),
      );
      const digest = sha256(data),
        dir = path.join(this.options.rootDir, "exports", scopeKey(ctx));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${digest}.json`);
      const fd = openSync(file, "w", 0o600);
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (process.platform !== "win32") {
        const directory = openSync(dir, "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
      this.db
        .query("INSERT OR IGNORE INTO exports VALUES(?,?,?)")
        .run(scopeKey(ctx), digest, ctx.scope.owner_id);
      return {
        artifact_id: digest,
        sha256: digest,
        media_type: "application/json",
        byte_length: data.length,
      };
    });
  }
  async readExport(ctx: RequestContext, ref: ArtifactRef): Promise<Uint8Array> {
    this.context(ctx);
    validate(ArtifactRefSchema, ref);
    if (ref.artifact_id !== ref.sha256 || ref.media_type !== "application/json")
      fail("not_found");
    if (
      !this.db
        .query("SELECT 1 FROM exports WHERE scope_key=? AND digest=?")
        .get(scopeKey(ctx), ref.sha256)
    )
      fail("not_found");
    try {
      const data = readFileSync(
        path.join(
          this.options.rootDir,
          "exports",
          scopeKey(ctx),
          `${ref.sha256}.json`,
        ),
      );
      if (sha256(data) !== ref.sha256 || data.length !== ref.byte_length)
        fail("corrupt_record");
      return data;
    } catch (e) {
      if (e instanceof MemoryStoreError) throw e;
      fail("corrupt_record");
    }
  }
  async delete(ctx: RequestContext): Promise<ErasureResult> {
    this.context(ctx);
    return this.write(() => {
      const entries = this.visibleRows(ctx);
      const sources = (
        this.db
          .query(
            "SELECT DISTINCT evidence_id FROM dataset_use WHERE scope_key=?",
          )
          .all(scopeKey(ctx)) as { evidence_id: string }[]
      ).map((row) => row.evidence_id);
      const affected = this.affected(ctx, sources);
      const seq = this.nextSeq();
      this.db
        .query("DELETE FROM proposals WHERE scope_key=?")
        .run(scopeKey(ctx));
      this.db
        .query(`UPDATE streams SET last_seq=? WHERE ${visibility}`)
        .run(seq, ...args(ctx));
      const anchor: MemoryEntry = {
        entry_id: "",
        scope: {
          owner_id: ctx.scope.owner_id,
          project_id: ctx.scope.project_id,
        },
        target: "profile",
        fact: "",
        revision: 0,
        source_event_ids: [],
        observed_at: "",
        verified_at: null,
        supersedes: null,
        deleted: true,
      };
      this.db
        .query(
          "INSERT INTO streams VALUES(?,?,?,?,?,?) ON CONFLICT(stream_key) DO UPDATE SET last_seq=excluded.last_seq",
        )
        .run(streamKey(anchor), ctx.scope.owner_id, "", "", "profile", seq);
      for (const e of entries) this.eraseEntry(e.entry_id);
      for (const s of this.db
        .query(`SELECT * FROM sessions WHERE ${journalVisibility}`)
        .all(...args(ctx)) as { scope_key: string; session_id: string }[]) {
        this.exclude(canonicalJson([s.scope_key, s.session_id]));
        this.dropSession(ctx, s.session_id);
      }
      this.clearExports(ctx.scope.owner_id);
      this.clearDatasetUse(ctx, sources);
      return { affected_training_manifests: affected, disclosure: DISCLOSURE };
    }, true);
  }
  private loadProposal(
    ctx: RequestContext,
    proposalId: string,
  ): MemoryProposal {
    const row = this.db
      .query(
        "SELECT proposal_id, status, record FROM proposals WHERE proposal_id=? AND scope_key=?",
      )
      .get(proposalId, scopeKey(ctx)) as ProposalRow | null;
    if (!row) fail("not_found");
    try {
      const record: unknown = JSON.parse(row.record);
      if (
        typeof record !== "object" ||
        record === null ||
        (record as { proposal_id?: unknown }).proposal_id !== row.proposal_id ||
        (record as { status?: unknown }).status !== row.status
      )
        fail("corrupt_record");
      return record as MemoryProposal;
    } catch (e) {
      if (e instanceof MemoryStoreError) throw e;
      fail("corrupt_record");
    }
  }
  private storeProposal(ctx: RequestContext, proposal: MemoryProposal): void {
    this.db
      .query(
        "INSERT INTO proposals VALUES(?,?,?,?,?) ON CONFLICT(proposal_id) DO UPDATE SET status=excluded.status, record=excluded.record",
      )
      .run(
        proposal.proposal_id,
        scopeKey(ctx),
        proposal.status,
        this.nextOrdinal(),
        canonicalJson(proposal),
      );
  }
  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
  private nextOrdinal(): number {
    return (
      (
        this.db
          .query("SELECT COALESCE(MAX(ordinal),0) AS ordinal FROM proposals")
          .get() as { ordinal: number }
      ).ordinal + 1
    );
  }
  private text(value: string, limit: number): string {
    const trimmed = value.trim();
    if (!trimmed || [...trimmed].length > limit) fail("invalid_input");
    const threat = scanThreat(trimmed);
    if (threat) fail("invalid_input", { threat });
    return trimmed;
  }
  /** Actors are stored verbatim, never trimmed into another id. Task ids are opaque host ids, only length-bounded by the schema. */
  private identifier(value: string, limit: number): string {
    if (this.text(value, limit) !== value || /\s/.test(value))
      fail("invalid_input");
    return value;
  }
  private actor(resolution: unknown): string | undefined {
    const { resolved_by } = validate(resolutionSchema, resolution ?? {});
    return resolved_by === undefined
      ? undefined
      : this.identifier(resolved_by, PROPOSAL_LIMITS.actor_length);
  }
  /**
   * Validates a proposed batch by dry-running it inside a rolled-back
   * savepoint (scope, threat, budget and conflict checks all run) and persists
   * it as `pending`. Live memory is untouched until `acceptProposal`.
   */
  async submitProposal(
    ctx: RequestContext,
    input: MemoryProposalInput,
  ): Promise<MemoryProposal> {
    this.context(ctx);
    const proposal = validate(proposalInputSchema, input);
    const source = this.text(proposal.source, PROPOSAL_LIMITS.source_length);
    const rationale = this.text(
      proposal.rationale,
      PROPOSAL_LIMITS.rationale_length,
    );
    const taskId =
      proposal.task_id === undefined ? undefined : proposal.task_id;
    return this.write(() => {
      const pending = (
        this.db
          .query(
            "SELECT COUNT(*) AS count FROM proposals WHERE scope_key=? AND status='pending'",
          )
          .get(scopeKey(ctx)) as { count: number }
      ).count;
      if (pending >= PROPOSAL_LIMITS.pending_per_scope)
        fail("budget_exceeded", { pending });
      this.db.exec("SAVEPOINT proposal_dry_run");
      try {
        this.applyBatch(ctx, proposal.expected_revision, proposal.operations);
      } finally {
        this.db.exec("ROLLBACK TO proposal_dry_run");
        this.db.exec("RELEASE proposal_dry_run");
      }
      const record: MemoryProposal = {
        proposal_id: sha256(
          canonicalJson([
            scopeKey(ctx),
            ctx.request_id,
            this.nextOrdinal(),
            proposal,
          ]),
        ).slice(0, 32),
        scope: ctx.scope,
        source,
        operations: proposal.operations,
        rationale,
        expected_revision: proposal.expected_revision,
        status: "pending",
        ...(taskId === undefined ? {} : { task_id: taskId }),
        submitted_at: this.now(),
      };
      if (
        this.db
          .query("SELECT 1 FROM proposals WHERE proposal_id=?")
          .get(record.proposal_id)
      )
        fail("conflict");
      this.storeProposal(ctx, record);
      return record;
    });
  }
  async listProposals(
    ctx: RequestContext,
    status?: MemoryProposalStatus,
    options?: MemoryProposalFilter,
  ): Promise<MemoryProposal[]> {
    this.context(ctx);
    const filter =
      status === undefined ? undefined : validate(proposalStatusSchema, status);
    const { task_id: taskId } = validate(proposalFilterSchema, options ?? {});
    return this.transaction(() => {
      const rows = (
        filter
          ? this.db
              .query(
                "SELECT proposal_id, status, record FROM proposals WHERE scope_key=? AND status=? ORDER BY ordinal, proposal_id",
              )
              .all(scopeKey(ctx), filter)
          : this.db
              .query(
                "SELECT proposal_id, status, record FROM proposals WHERE scope_key=? ORDER BY ordinal, proposal_id",
              )
              .all(scopeKey(ctx))
      ) as ProposalRow[];
      return rows
        .map((row) => this.loadProposal(ctx, row.proposal_id))
        .filter(
          (proposal) => taskId === undefined || proposal.task_id === taskId,
        );
    });
  }
  /**
   * Applies a pending proposal through the normal batch path. Proposals that
   * patch, remove or supersede entries must still match their captured
   * `expected_revision` (otherwise `conflict`); add-only proposals cannot
   * clobber anything, so they are applied at the current revision and only
   * fail on entry-id conflicts, budgets or threats.
   */
  async acceptProposal(
    ctx: RequestContext,
    proposalId: string,
    resolution?: MemoryProposalResolution,
  ): Promise<MemoryProposal> {
    this.context(ctx);
    validate(id, proposalId);
    const actor = this.actor(resolution);
    return this.write(() => {
      const proposal = this.loadProposal(ctx, proposalId);
      if (proposal.status !== "pending")
        fail("conflict", { status: proposal.status });
      const addOnly = proposal.operations.every(
        (op) => op.operation === "add" && !op.entry.supersedes,
      );
      const applied = this.applyBatch(
        ctx,
        addOnly ? this.revision(ctx) : proposal.expected_revision,
        proposal.operations,
      );
      const resolved: MemoryProposal = {
        ...proposal,
        status: "accepted",
        resolved_at: this.now(),
        ...(actor === undefined ? {} : { resolved_by: actor }),
        applied_revision: applied.revision,
      };
      this.storeProposal(ctx, resolved);
      return resolved;
    });
  }
  async rejectProposal(
    ctx: RequestContext,
    proposalId: string,
    reason: string,
    resolution?: MemoryProposalResolution,
  ): Promise<MemoryProposal> {
    this.context(ctx);
    validate(id, proposalId);
    const why = this.text(
      validate(z.string(), reason),
      PROPOSAL_LIMITS.reason_length,
    );
    const actor = this.actor(resolution);
    return this.write(() => {
      const proposal = this.loadProposal(ctx, proposalId);
      if (proposal.status !== "pending")
        fail("conflict", { status: proposal.status });
      const resolved: MemoryProposal = {
        ...proposal,
        status: "rejected",
        reason: why,
        resolved_at: this.now(),
        ...(actor === undefined ? {} : { resolved_by: actor }),
      };
      this.storeProposal(ctx, resolved);
      return resolved;
    });
  }
  /**
   * Reverses an accepted proposal by appending, in one new revision, the
   * prior state of every entry it changed: entries it added become
   * tombstones, entries it patched, removed or superseded get their previous
   * fact back. Fenced twice: the scope's memory revision must equal
   * `expectedRevision` (what the caller looked at), and every entry the
   * proposal touched must still be at the revision the accept wrote, so a
   * later edit or erasure of the same entry yields `conflict` instead of
   * being silently undone. Unrelated later writes do not block the revert.
   */
  async revertProposal(
    ctx: RequestContext,
    proposalId: string,
    expectedRevision: number,
    options?: MemoryProposalRevert,
  ): Promise<MemoryProposal> {
    this.context(ctx);
    validate(id, proposalId);
    validate(z.number().int().nonnegative(), expectedRevision);
    const input = validate(revertSchema, options ?? {});
    const actor = this.actor(
      input.resolved_by === undefined ? {} : { resolved_by: input.resolved_by },
    );
    const why =
      input.reason === undefined
        ? undefined
        : this.text(input.reason, PROPOSAL_LIMITS.reason_length);
    return this.write(() => {
      const proposal = this.loadProposal(ctx, proposalId);
      const applied = proposal.applied_revision;
      if (proposal.status !== "accepted" || applied === undefined)
        fail("conflict", { status: proposal.status });
      const current = this.revision(ctx);
      if (current !== expectedRevision)
        fail("conflict", { current_revision: current });
      const touched = new Set<string>();
      for (const op of proposal.operations) {
        if (op.operation === "add") {
          touched.add(op.entry.entry_id);
          if (op.entry.supersedes) touched.add(op.entry.supersedes);
        } else touched.add(op.entry_id);
      }
      const seq = this.nextSeq();
      const targets = new Set<"profile" | "project">();
      const changedWorkspaces = new Set<string>();
      for (const entryId of [...touched].sort()) {
        let latest: MemoryEntry;
        try {
          latest = this.find(ctx, entryId);
        } catch (e) {
          if (e instanceof MemoryStoreError && e.code === "not_found")
            fail("conflict", { entry_id: entryId });
          throw e;
        }
        if (this.latest(entryId)?.commit_seq !== applied)
          fail("conflict", { entry_id: entryId });
        const before = this.latest(entryId, applied - 1);
        const prior = before ? this.decode(before) : null;
        const restored: MemoryEntry = prior
          ? {
              ...prior,
              fact: prior.deleted ? prior.fact : this.validateFact(prior.fact),
              revision: latest.revision + 1,
            }
          : { ...latest, revision: latest.revision + 1, deleted: true };
        targets.add(restored.target);
        if (restored.target === "project")
          changedWorkspaces.add(restored.scope.workspace_id ?? "");
        this.append(ctx, restored, seq);
      }
      this.checkBudgets(ctx, targets, changedWorkspaces);
      const reverted: MemoryProposal = {
        ...proposal,
        status: "reverted",
        reverted_at: this.now(),
        ...(actor === undefined ? {} : { reverted_by: actor }),
        reverted_revision: seq,
        ...(why === undefined ? {} : { revert_reason: why }),
      };
      this.storeProposal(ctx, reverted);
      return reverted;
    });
  }
  async close(): Promise<void> {
    await this.queue;
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
export function createMemoryStore(
  options: MemoryStoreOptions,
): DurableMemoryStore {
  return new DurableMemoryStore(options);
}
