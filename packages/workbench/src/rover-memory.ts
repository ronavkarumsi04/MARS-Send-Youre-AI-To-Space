import { z } from "zod";
import { stripControlChars } from "./plain-text";
import { RoverIdSchema } from "./rovers";
import { validNowMs } from "./time";

/**
 * R3: Rover memory (ROADMAP §7).
 *
 * Every stored fact is visible, editable and deletable. Facts are private to
 * one Rover or shared with every Rover on this host. The store validates
 * every write and snapshot strictly; invalid saved data fails closed and is
 * never silently replaced with a partial memory.
 */

export const ROVER_MEMORY_SCHEMA = "mars.rover-memory/v1";
export const MAX_MEMORY_FACTS = 500;
export const MAX_FACTS_PER_ROVER = 100;
export const MAX_FACT_CHARS = 2000;

const FactIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,80}$/);
const TextSchema = z.string().min(1).max(MAX_FACT_CHARS);
const TimestampSchema = z.string().datetime({ offset: true });

export const RoverMemoryFactSchema = z
  .object({
    id: FactIdSchema,
    rover_id: RoverIdSchema,
    scope: z.enum(["private", "team"]),
    text: TextSchema,
    source: z.enum(["user", "outpost", "rover"]),
    created_at: TimestampSchema,
    updated_at: TimestampSchema,
  })
  .strict();
export type RoverMemoryFact = z.infer<typeof RoverMemoryFactSchema>;

export const RoverMemorySnapshotSchema = z
  .object({
    schema_version: z.literal(1),
    facts: z.array(RoverMemoryFactSchema).max(MAX_MEMORY_FACTS),
  })
  .strict();
export type RoverMemorySnapshot = z.infer<typeof RoverMemorySnapshotSchema>;

export type RoverMemoryScope = RoverMemoryFact["scope"];
export type RoverMemorySource = RoverMemoryFact["source"];
export type RoverMemoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function clone<T>(value: T): T {
  return structuredClone(value);
}

function normalizeFactText(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripControlChars(raw, { keepNewlines: true });
  const lines = cleaned.split("\n").map((line) => {
    let end = line.length;
    while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
      end -= 1;
    }
    return line.slice(0, end);
  });
  let text = lines.join("\n");
  while (text.includes("\n\n\n")) {
    text = text.replaceAll("\n\n\n", "\n\n");
  }
  text = text.trim();
  if (text.length === 0) return null;
  if (Array.from(text).length > MAX_FACT_CHARS) return null;
  return text;
}

function validTime(nowMs: number | undefined): number | null {
  return validNowMs(nowMs);
}

function seqFromFacts(facts: readonly RoverMemoryFact[]): number {
  let max = 0;
  for (const fact of facts) {
    const match = /^mem-(\d+)$/.exec(fact.id);
    if (match?.[1]) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(n) && n > max) max = n;
    }
  }
  return max;
}

export class RoverMemoryStore {
  private facts = new Map<string, RoverMemoryFact>();
  private seq = 0;

  constructor(initial?: unknown) {
    if (initial !== undefined) {
      const loaded = this.load(initial);
      if (!loaded.ok) throw new Error(loaded.error);
    }
  }

  /** Facts visible to one Rover: its private facts plus all team facts. */
  list(roverId: string): RoverMemoryFact[] {
    if (!RoverIdSchema.safeParse(roverId).success) return [];
    const facts = [...this.facts.values()]
      .filter(
        (fact) =>
          (fact.rover_id === roverId && fact.scope === "private") ||
          fact.scope === "team",
      )
      .sort(
        (a, b) =>
          a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
      );
    return clone(facts);
  }

  /** Every fact on this host, oldest first. */
  listAll(): RoverMemoryFact[] {
    const facts = [...this.facts.values()].sort(
      (a, b) =>
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    );
    return clone(facts);
  }

  get(id: string): RoverMemoryFact | undefined {
    const fact = this.facts.get(id);
    return fact ? clone(fact) : undefined;
  }

  remember(input: {
    rover_id: string;
    text: string;
    scope?: RoverMemoryScope;
    source?: RoverMemorySource;
    now_ms?: number;
  }): RoverMemoryResult<RoverMemoryFact> {
    if (!RoverIdSchema.safeParse(input.rover_id).success) {
      return { ok: false, error: "Rover id is invalid." };
    }
    const scope = input.scope ?? "private";
    if (scope !== "private" && scope !== "team") {
      return { ok: false, error: "Memory scope is invalid." };
    }
    const source = input.source ?? "user";
    if (source !== "user" && source !== "outpost" && source !== "rover") {
      return { ok: false, error: "Memory source is invalid." };
    }
    const text = normalizeFactText(input.text);
    if (text === null) {
      return {
        ok: false,
        error: `Memory text must be 1 to ${MAX_FACT_CHARS} characters.`,
      };
    }
    const nowMs = validTime(input.now_ms);
    if (nowMs === null) {
      return { ok: false, error: "Time is invalid." };
    }
    if (this.facts.size >= MAX_MEMORY_FACTS) {
      return { ok: false, error: "Memory store is full." };
    }
    let roverCount = 0;
    for (const fact of this.facts.values()) {
      if (fact.rover_id === input.rover_id) roverCount += 1;
    }
    if (roverCount >= MAX_FACTS_PER_ROVER) {
      return { ok: false, error: "This Rover has too many memory facts." };
    }
    let id = "";
    do {
      this.seq += 1;
      id = `mem-${this.seq}`;
    } while (this.facts.has(id));
    const iso = new Date(nowMs).toISOString();
    const fact: RoverMemoryFact = {
      id,
      rover_id: input.rover_id,
      scope,
      text,
      source,
      created_at: iso,
      updated_at: iso,
    };
    this.facts.set(id, fact);
    return { ok: true, value: clone(fact) };
  }

  edit(
    id: string,
    textInput: string,
    nowMs?: number,
  ): RoverMemoryResult<RoverMemoryFact> {
    const existing = this.facts.get(id);
    if (!existing) return { ok: false, error: "Unknown memory fact." };
    const text = normalizeFactText(textInput);
    if (text === null) {
      return {
        ok: false,
        error: `Memory text must be 1 to ${MAX_FACT_CHARS} characters.`,
      };
    }
    const time = validTime(nowMs);
    if (time === null) return { ok: false, error: "Time is invalid." };
    const next: RoverMemoryFact = {
      ...existing,
      text,
      updated_at: new Date(time).toISOString(),
    };
    this.facts.set(id, next);
    return { ok: true, value: clone(next) };
  }

  forget(id: string): boolean {
    return this.facts.delete(id);
  }

  /** Remove every fact owned by one Rover (private and team). */
  clearRover(roverId: string): number {
    let removed = 0;
    for (const [id, fact] of [...this.facts.entries()]) {
      if (fact.rover_id === roverId) {
        this.facts.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  snapshot(): RoverMemorySnapshot {
    return { schema_version: 1, facts: this.listAll() };
  }

  /**
   * Replace the store from a saved snapshot. Invalid data, duplicate ids, or
   * limits leave the current store unchanged.
   */
  load(raw: unknown): RoverMemoryResult<{ count: number }> {
    const parsed = RoverMemorySnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: "Memory snapshot is invalid." };
    }
    const next = new Map<string, RoverMemoryFact>();
    const perRover = new Map<string, number>();
    for (const fact of parsed.data.facts) {
      if (next.has(fact.id)) {
        return { ok: false, error: "Memory snapshot contains duplicate ids." };
      }
      const text = normalizeFactText(fact.text);
      if (text === null || text !== fact.text) {
        return {
          ok: false,
          error: "Memory snapshot contains an invalid fact.",
        };
      }
      const count = (perRover.get(fact.rover_id) ?? 0) + 1;
      if (count > MAX_FACTS_PER_ROVER) {
        return { ok: false, error: "Memory snapshot is too large." };
      }
      perRover.set(fact.rover_id, count);
      next.set(fact.id, clone(fact));
    }
    if (next.size > MAX_MEMORY_FACTS) {
      return { ok: false, error: "Memory snapshot is too large." };
    }
    this.facts = next;
    this.seq = seqFromFacts([...next.values()]);
    return { ok: true, value: { count: next.size } };
  }
}
