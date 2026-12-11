import { frozenClone } from "@mars/integration-trust";
import type { McpServerDescriptor } from "./schemas";

export interface McpSchemaCacheKey {
  serverId: string;
  configSha256: string;
  dependencySha256?: string | null | undefined;
  authKey?: string | undefined;
}

export interface McpSchemaCacheEntry {
  readonly serverId: string;
  readonly configSha256: string;
  readonly dependencySha256: string | null;
  readonly authKey: string;
  readonly descriptor: McpServerDescriptor;
  readonly descriptorSha256: string;
  readonly cachedAtMs: number;
  readonly expiresAtMs: number | null;
}

export interface McpSchemaCacheOptions {
  /**
   * Default time-to-live in milliseconds for cached server tool descriptors.
   * `0` disables TTL reuse on probe (still allows explicit cache storage with
   * per-entry overrides or connection-level caching). `Infinity` caches until
   * explicitly invalidated or key hashes change.
   */
  ttlMs?: number;
  /** Maximum number of entries retained in the cache (LRU eviction). */
  maxEntries?: number;
  /** Optional monotonic/wall clock in milliseconds (defaults to `Date.now`). */
  clock?: () => number;
}

export interface McpSchemaCacheStats {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
}

function compositeKey(serverId: string, authKey: string): string {
  return `${serverId}\0${authKey}`;
}

/**
 * Per-server MCP tool schema & descriptor cache with strict invalidation on
 * config/dependency hash drift, auth context changes, TTL expiry, server
 * teardown, or `notifications/tools/list_changed`.
 */
export class McpSchemaCache {
  private readonly entries = new Map<string, McpSchemaCacheEntry>();
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private readonly clock: () => number;
  private hitCount = 0;
  private missCount = 0;
  private invalidationCount = 0;

  constructor(options: McpSchemaCacheOptions = {}) {
    this.defaultTtlMs = options.ttlMs ?? 0;
    this.maxEntries = Math.max(1, options.maxEntries ?? 256);
    this.clock = options.clock ?? (() => Date.now());
  }

  get ttlMs(): number {
    return this.defaultTtlMs;
  }

  get(key: McpSchemaCacheKey): McpSchemaCacheEntry | undefined {
    const authKey = key.authKey ?? "anonymous";
    const depSha = key.dependencySha256 ?? null;
    const mapKey = compositeKey(key.serverId, authKey);
    const entry = this.entries.get(mapKey);
    if (!entry) {
      this.missCount++;
      return undefined;
    }
    const now = this.clock();
    const expired = entry.expiresAtMs !== null && now >= entry.expiresAtMs;
    const hashMismatch =
      entry.configSha256 !== key.configSha256 ||
      entry.dependencySha256 !== depSha;
    if (expired || hashMismatch) {
      this.entries.delete(mapKey);
      this.invalidationCount++;
      this.missCount++;
      return undefined;
    }
    // Refresh LRU order
    this.entries.delete(mapKey);
    this.entries.set(mapKey, entry);
    this.hitCount++;
    return entry;
  }

  set(
    key: McpSchemaCacheKey,
    descriptor: McpServerDescriptor,
    descriptorSha256: string,
    ttlMsOverride?: number,
  ): McpSchemaCacheEntry | undefined {
    const ttl = ttlMsOverride ?? this.defaultTtlMs;
    if (ttl <= 0) return undefined;
    const authKey = key.authKey ?? "anonymous";
    const depSha = key.dependencySha256 ?? null;
    const mapKey = compositeKey(key.serverId, authKey);
    const now = this.clock();
    const entry: McpSchemaCacheEntry = {
      serverId: key.serverId,
      configSha256: key.configSha256,
      dependencySha256: depSha,
      authKey,
      descriptor: frozenClone(descriptor),
      descriptorSha256,
      cachedAtMs: now,
      expiresAtMs: Number.isFinite(ttl) ? now + ttl : null,
    };
    if (this.entries.has(mapKey)) {
      this.entries.delete(mapKey);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(mapKey, entry);
    return entry;
  }

  invalidate(serverId: string): number {
    const prefix = `${serverId}\0`;
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed++;
      }
    }
    this.invalidationCount += removed;
    return removed;
  }

  invalidateAll(): number {
    const removed = this.entries.size;
    this.entries.clear();
    this.invalidationCount += removed;
    return removed;
  }

  stats(): McpSchemaCacheStats {
    return {
      size: this.entries.size,
      hits: this.hitCount,
      misses: this.missCount,
      invalidations: this.invalidationCount,
    };
  }
}
