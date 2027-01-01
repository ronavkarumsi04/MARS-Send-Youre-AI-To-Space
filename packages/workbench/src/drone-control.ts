import { exceedsUsd, remainingUsd } from "@mars/contracts";
import type { BasePolicy } from "./bases/types";
import { plainLine } from "./plain-text";
import {
  createOutpostRecord,
  type OutpostRecord,
  type RoverConfig,
  type RoverLaunch,
} from "./rovers";
import { MAX_DATE_MS, validTimeMs } from "./time";

/**
 * D2: Drone briefs, per-Drone budget and time caps, promote a Drone to an
 * Outpost, and parallel Drones on Bases (ROADMAP §7).
 *
 * Budget holds come from one shared Outpost budget. A hold reserves the
 * Drone's whole ceiling; settling counts the reported usage (never less),
 * and cancelling releases the unused hold. Time caps can never exceed the
 * Outpost deadline. Promotion creates a new Outpost record only; it never
 * starts a second loop or stops the original Drone.
 */

export const DRONE_CAPS_SCHEMA = "mars.drone-caps/v1";
export const MAX_PARALLEL_DRONES = 16;
export const MAX_BASES = 32;
export const MAX_PROMOTED_BRIEF_CHARS = 500;

export interface DroneCaps {
  max_tokens: number;
  max_usd: number;
  max_duration_ms: number;
}

export interface DroneBudgetPoolOptions {
  max_tokens: number;
  max_usd: number;
  max_duration_ms: number;
  now_ms: number;
}

export interface DroneBudgetHold {
  drone_id: string;
  max_tokens: number;
  max_usd: number;
  reserved_tokens: number;
  reserved_usd: number;
  deadline_ms: number;
}

export interface DroneBudgetRemaining {
  tokens: number;
  usd: number;
  ms: number;
}

export type DroneControlResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function clone<T>(value: T): T {
  return structuredClone(value);
}

const ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const POLICIES: readonly string[] = ["read_only", "read_write", "full"];

function validId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

function validCaps(caps: unknown): caps is DroneCaps {
  if (!caps || typeof caps !== "object") return false;
  const c = caps as Record<string, unknown>;
  return (
    typeof c.max_tokens === "number" &&
    Number.isSafeInteger(c.max_tokens) &&
    c.max_tokens > 0 &&
    typeof c.max_usd === "number" &&
    Number.isFinite(c.max_usd) &&
    c.max_usd >= 0 &&
    typeof c.max_duration_ms === "number" &&
    Number.isSafeInteger(c.max_duration_ms) &&
    c.max_duration_ms > 0 &&
    Object.keys(c).length === 3
  );
}

export function validateDroneCaps(
  caps: unknown,
): DroneControlResult<DroneCaps> {
  if (!validCaps(caps)) {
    return { ok: false, error: "Drone caps are invalid." };
  }
  return {
    ok: true,
    value: {
      max_tokens: caps.max_tokens,
      max_usd: caps.max_usd,
      max_duration_ms: caps.max_duration_ms,
    },
  };
}

export class DroneBudgetPool {
  readonly maxTokens: number;
  readonly maxUsd: number;
  readonly maxDurationMs: number;
  readonly deadlineMs: number;
  private readonly initialNowMs: number;
  private spentTokens = 0;
  private spentUsd = 0;
  private readonly activeHolds = new Map<string, DroneBudgetHold>();

  constructor(options: DroneBudgetPoolOptions) {
    if (
      !options ||
      typeof options !== "object" ||
      !Number.isSafeInteger(options.max_tokens) ||
      options.max_tokens <= 0 ||
      !Number.isFinite(options.max_usd) ||
      options.max_usd < 0 ||
      !Number.isSafeInteger(options.max_duration_ms) ||
      options.max_duration_ms <= 0 ||
      !Number.isFinite(options.now_ms) ||
      options.now_ms < 0 ||
      options.now_ms > MAX_DATE_MS ||
      Math.trunc(options.now_ms) + options.max_duration_ms > MAX_DATE_MS
    ) {
      throw new Error("Outpost budget is invalid.");
    }
    this.maxTokens = options.max_tokens;
    this.maxUsd = options.max_usd;
    this.maxDurationMs = options.max_duration_ms;
    this.initialNowMs = Math.trunc(options.now_ms);
    this.deadlineMs = this.initialNowMs + this.maxDurationMs;
  }

  private expire(nowMs: number): void {
    for (const [droneId, hold] of this.activeHolds) {
      if (hold.deadline_ms <= nowMs) this.activeHolds.delete(droneId);
    }
  }

  remaining(nowMs: number = this.initialNowMs): DroneBudgetRemaining {
    const now = Number.isFinite(nowMs) ? Math.trunc(nowMs) : this.initialNowMs;
    this.expire(now);
    let reservedTokens = 0;
    let reservedUsd = 0;
    for (const hold of this.activeHolds.values()) {
      reservedTokens += hold.reserved_tokens;
      reservedUsd += hold.reserved_usd;
    }
    return {
      tokens: Math.max(0, this.maxTokens - this.spentTokens - reservedTokens),
      usd: remainingUsd(this.maxUsd, this.spentUsd + reservedUsd),
      ms: Math.max(0, this.deadlineMs - now),
    };
  }

  /** Reserve one Drone's whole ceiling from the shared Outpost budget. */
  reserve(
    droneId: string,
    caps: DroneCaps,
    nowMs?: number,
  ): DroneControlResult<DroneBudgetHold> {
    if (!validId(droneId)) {
      return { ok: false, error: "Drone id is invalid." };
    }
    const checkedCaps = validateDroneCaps(caps);
    if (!checkedCaps.ok) return checkedCaps;
    const now = validTimeMs(nowMs === undefined ? this.initialNowMs : nowMs);
    if (now === null) {
      return { ok: false, error: "Time is invalid." };
    }
    this.expire(now);
    if (this.activeHolds.has(droneId)) {
      return { ok: false, error: "This Drone already holds budget." };
    }
    if (now >= this.deadlineMs) {
      return { ok: false, error: "The Outpost deadline has passed." };
    }
    const left = this.remaining(now);
    if (
      checkedCaps.value.max_tokens > left.tokens ||
      exceedsUsd(checkedCaps.value.max_usd, left.usd) ||
      checkedCaps.value.max_duration_ms > left.ms
    ) {
      return { ok: false, error: "The shared Outpost budget is exhausted." };
    }
    const hold: DroneBudgetHold = {
      drone_id: droneId,
      max_tokens: checkedCaps.value.max_tokens,
      max_usd: checkedCaps.value.max_usd,
      reserved_tokens: checkedCaps.value.max_tokens,
      reserved_usd: checkedCaps.value.max_usd,
      deadline_ms: Math.min(
        now + checkedCaps.value.max_duration_ms,
        this.deadlineMs,
      ),
    };
    this.activeHolds.set(droneId, hold);
    return { ok: true, value: clone(hold) };
  }

  /**
   * Release a hold and count the reported usage. Usage above the hold is
   * still counted in full, so spend is never undercounted.
   */
  settle(
    droneId: string,
    usage: { tokens: number; usd: number },
    nowMs?: number,
  ): DroneControlResult<{
    hold: DroneBudgetHold;
    remaining: DroneBudgetRemaining;
  }> {
    const hold = this.activeHolds.get(droneId);
    if (!hold) return { ok: false, error: "Unknown Drone budget hold." };
    if (
      !usage ||
      typeof usage !== "object" ||
      !Number.isSafeInteger(usage.tokens) ||
      usage.tokens < 0 ||
      !Number.isFinite(usage.usd) ||
      usage.usd < 0
    ) {
      return { ok: false, error: "Drone budget usage is invalid." };
    }
    const now = nowMs === undefined ? this.initialNowMs : validTimeMs(nowMs);
    if (now === null) return { ok: false, error: "Time is invalid." };
    this.activeHolds.delete(droneId);
    this.spentTokens += usage.tokens;
    this.spentUsd += usage.usd;
    return {
      ok: true,
      value: {
        hold: clone(hold),
        remaining: this.remaining(now),
      },
    };
  }

  /** Release a hold with no spend (for example a Drone cancelled before start). */
  cancel(droneId: string): boolean {
    return this.activeHolds.delete(droneId);
  }

  holds(): DroneBudgetHold[] {
    return clone(
      [...this.activeHolds.values()].sort((a, b) =>
        a.drone_id.localeCompare(b.drone_id),
      ),
    );
  }

  /** Check a running Drone against its own time cap and the Outpost deadline. */
  checkContinue(
    droneId: string,
    nowMs: number,
  ): DroneControlResult<{ deadline_ms: number; remaining_ms: number }> {
    const hold = this.activeHolds.get(droneId);
    if (!hold) return { ok: false, error: "Unknown Drone budget hold." };
    const now = validTimeMs(nowMs);
    if (now === null) {
      return { ok: false, error: "Time is invalid." };
    }
    const remaining = Math.max(0, hold.deadline_ms - now);
    if (remaining <= 0) {
      this.activeHolds.delete(droneId);
      return { ok: false, error: "This Drone reached its time cap." };
    }
    return {
      ok: true,
      value: { deadline_ms: hold.deadline_ms, remaining_ms: remaining },
    };
  }
}

export interface ParallelDroneInput {
  drone_id: string;
  brief: string;
}

export interface ParallelBaseChoice {
  base_id: string;
  name: string;
  online: boolean;
  policy?: BasePolicy;
}

export interface DroneBaseAssignment {
  drone_id: string;
  brief: string;
  base_id: string;
  base_name: string;
}

function cleanBrief(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = plainLine(raw);
  if (text.length === 0) return null;
  if (Array.from(text).length > MAX_PROMOTED_BRIEF_CHARS) return null;
  return text;
}

/**
 * Assign parallel Drones to distinct online Bases in input order. Fails
 * closed when the ids are invalid, duplicated, or there are too few Bases.
 */
export function planParallelDrones(
  drones: readonly ParallelDroneInput[],
  bases: readonly ParallelBaseChoice[],
): DroneControlResult<{ assignments: DroneBaseAssignment[] }> {
  if (!Array.isArray(drones) || !Array.isArray(bases)) {
    return { ok: false, error: "Parallel Drone input is invalid." };
  }
  if (drones.length === 0) {
    return { ok: false, error: "At least one Drone is required." };
  }
  if (drones.length > MAX_PARALLEL_DRONES) {
    return { ok: false, error: "Too many parallel Drones." };
  }
  if (bases.length > MAX_BASES) {
    return { ok: false, error: "Too many Bases." };
  }
  const seenDrones = new Set<string>();
  const cleanDrones: { drone_id: string; brief: string }[] = [];
  for (const drone of drones) {
    if (!drone || typeof drone !== "object" || !validId(drone.drone_id)) {
      return { ok: false, error: "A parallel Drone id is invalid." };
    }
    if (seenDrones.has(drone.drone_id)) {
      return { ok: false, error: "Parallel Drone ids must be unique." };
    }
    seenDrones.add(drone.drone_id);
    const brief = cleanBrief(drone.brief);
    if (brief === null) {
      return { ok: false, error: "A parallel Drone brief is invalid." };
    }
    cleanDrones.push({ drone_id: drone.drone_id, brief });
  }
  const seenBases = new Set<string>();
  const online: { base_id: string; name: string }[] = [];
  for (const base of bases) {
    if (
      !base ||
      typeof base !== "object" ||
      !validId(base.base_id) ||
      typeof base.name !== "string" ||
      base.name.trim().length === 0 ||
      base.name.length > 200 ||
      typeof base.online !== "boolean" ||
      (base.policy !== undefined &&
        (typeof base.policy !== "string" || !POLICIES.includes(base.policy)))
    ) {
      return { ok: false, error: "A Base choice is invalid." };
    }
    if (seenBases.has(base.base_id)) {
      return { ok: false, error: "Base ids must be unique." };
    }
    seenBases.add(base.base_id);
    if (base.online) {
      online.push({
        base_id: base.base_id,
        name: base.name.trim().slice(0, 80),
      });
    }
  }
  if (online.length < cleanDrones.length) {
    return {
      ok: false,
      error: "Not enough online Bases for parallel Drones.",
    };
  }
  const assignments: DroneBaseAssignment[] = [];
  for (let i = 0; i < cleanDrones.length; i++) {
    const drone = cleanDrones[i];
    const base = online[i];
    if (!drone || !base) {
      return {
        ok: false,
        error: "Not enough online Bases for parallel Drones.",
      };
    }
    assignments.push({
      drone_id: drone.drone_id,
      brief: drone.brief,
      base_id: base.base_id,
      base_name: base.name,
    });
  }
  return { ok: true, value: { assignments } };
}

/**
 * Plan and reserve budget for parallel Drones in one atomic step. If any
 * hold fails, every hold taken by this call is cancelled.
 */
export function startParallelDrones(input: {
  pool: DroneBudgetPool;
  drones: readonly ParallelDroneInput[];
  bases: readonly ParallelBaseChoice[];
  caps: DroneCaps;
  now_ms?: number;
}): DroneControlResult<{
  assignments: DroneBaseAssignment[];
  holds: DroneBudgetHold[];
}> {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "Parallel Drone input is invalid." };
  }
  if (!(input.pool instanceof DroneBudgetPool)) {
    return { ok: false, error: "Outpost budget pool is invalid." };
  }
  const planned = planParallelDrones(input.drones, input.bases);
  if (!planned.ok) return planned;
  const taken: DroneBudgetHold[] = [];
  for (const assignment of planned.value.assignments) {
    const hold = input.pool.reserve(
      assignment.drone_id,
      input.caps,
      input.now_ms,
    );
    if (!hold.ok) {
      for (const item of taken) input.pool.cancel(item.drone_id);
      return { ok: false, error: hold.error };
    }
    taken.push(hold.value);
  }
  return {
    ok: true,
    value: { assignments: planned.value.assignments, holds: taken },
  };
}

export interface PromoteDroneInput {
  drone: {
    drone_id: string;
    outpost_id: string;
    brief: string;
  };
  config: RoverConfig;
  rover_id: string;
  new_outpost_id: string;
  created_at?: string;
  now_ms?: number;
}

/**
 * Promote a Drone to a new Outpost. The new Outpost uses the target Rover's
 * defaults and the Drone's brief as its request. The original Drone and its
 * parent Outpost are left unchanged.
 */
export function promoteDroneToOutpost(
  input: PromoteDroneInput,
): DroneControlResult<{
  record: OutpostRecord;
  launch: RoverLaunch;
  source_drone_id: string;
  parent_outpost_id: string;
  request: string;
}> {
  if (!input || typeof input !== "object" || !input.drone) {
    return { ok: false, error: "Promotion input is invalid." };
  }
  if (!validId(input.drone.drone_id) || !validId(input.drone.outpost_id)) {
    return { ok: false, error: "Drone id is invalid." };
  }
  if (!validId(input.new_outpost_id)) {
    return { ok: false, error: "Outpost id is invalid." };
  }
  const brief = cleanBrief(input.drone.brief);
  if (brief === null) {
    return {
      ok: false,
      error: `Drone brief must be 1 to ${MAX_PROMOTED_BRIEF_CHARS} characters.`,
    };
  }
  let createdAt = input.created_at;
  if (createdAt === undefined) {
    const now = validTimeMs(input.now_ms ?? Date.now());
    if (now === null) {
      return { ok: false, error: "Time is invalid." };
    }
    createdAt = new Date(now).toISOString();
  }
  const created = createOutpostRecord(input.config, input.rover_id, {
    outpost_id: input.new_outpost_id,
    created_at: createdAt,
  });
  if (!created.ok) return created;
  return {
    ok: true,
    value: {
      record: created.value.record,
      launch: created.value.launch,
      source_drone_id: input.drone.drone_id,
      parent_outpost_id: input.drone.outpost_id,
      request: `Promoted Drone brief: ${brief}`,
    },
  };
}
