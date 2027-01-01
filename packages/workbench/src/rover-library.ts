import { z } from "zod";
import { plainLine } from "./plain-text";
import {
  createOutpostRecord,
  DEFAULT_ROVERS,
  isBuiltinRover,
  type OutpostRecord,
  OutpostRecordSchema,
  type ParseResult,
  type Rover,
  type RoverConfig,
  type RoverConfigStore,
  RoverIdSchema,
  type RoverLaunch,
  RoverSchema,
} from "./rovers";

/**
 * R2: Rover library, Save as Rover, and Rover handoff (ROADMAP §7).
 *
 * A saved Rover is a plain `Rover` entry in the existing `mars.rovers/v1`
 * config. It reproduces the source Outpost's model, effort, tool grants,
 * approval defaults and view style. A handoff creates a new Outpost record
 * for the target Rover with a short brief; it never starts a second loop.
 */

export const ROVER_LIBRARY_SCHEMA = "mars.rover-library/v1";
export const HANDOFF_SCHEMA = "mars.rover-handoff/v1";
export const MAX_HANDOFF_BRIEF_CHARS = 1000;
export const MAX_HANDOFF_ARTIFACTS = 20;

/** Starter Rovers named in ROADMAP §8.A: Scout, Fixer, Scribe, Keeper. */
export const STARTER_ROVER_IDS = [
  "scout",
  "fixer",
  "scribe",
  "keeper",
] as const;

const KEEPER_ROVER: Rover = {
  id: "keeper",
  name: "Keeper",
  role: "Ops and checks",
  model: "mars-comet",
  effort: "standard",
  tools: { read: true, write: false, execute: true },
  approvals: { read: true, write: false, execute: true },
  view: { preset: "chat", adapt: true },
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Copies of the four starter Rovers: Scout, Fixer, Scribe and Keeper. */
export function starterRovers(): Rover[] {
  const defaults = new Map(DEFAULT_ROVERS.map((rover) => [rover.id, rover]));
  return STARTER_ROVER_IDS.map((id) => {
    const found = defaults.get(id);
    return clone(found ?? KEEPER_ROVER);
  });
}

export function isStarterRover(id: string): boolean {
  return (STARTER_ROVER_IDS as readonly string[]).includes(id);
}

function cleanPlainText(value: string): string {
  return plainLine(value);
}

/**
 * Derive a Rover from an Outpost's frozen snapshot. The result carries the
 * Outpost's model, effort, tool grants, approvals and view style.
 */
export function deriveRoverFromOutpost(
  record: OutpostRecord,
  input: { id: string; name: string; role: string },
): ParseResult<Rover> {
  const parsedRecord = OutpostRecordSchema.safeParse(record);
  if (!parsedRecord.success) {
    return { ok: false, error: "Outpost record is invalid." };
  }
  if (!RoverIdSchema.safeParse(input.id).success) {
    return { ok: false, error: "Rover id is invalid." };
  }
  const name = cleanPlainText(input.name);
  if (name.length < 1 || name.length > 40) {
    return { ok: false, error: "Rover name must be 1 to 40 characters." };
  }
  const role = cleanPlainText(input.role);
  if (role.length < 1 || role.length > 40) {
    return { ok: false, error: "Rover role must be 1 to 40 characters." };
  }
  const snapshot = parsedRecord.data.rover_snapshot;
  const rover: Rover = {
    id: input.id,
    name,
    role,
    model: snapshot.model,
    effort: snapshot.effort,
    tools: clone(snapshot.tool_grants),
    approvals: clone(snapshot.approvals),
    view: clone(snapshot.view),
  };
  const checked = RoverSchema.safeParse(rover);
  if (!checked.success) {
    return { ok: false, error: "Rover is invalid." };
  }
  return { ok: true, value: clone(checked.data) };
}

/**
 * Save an Outpost setup as a new Rover. Starter Rovers and existing ids are
 * never overwritten. Existing Outposts keep their stored snapshots.
 */
export function saveOutpostAsRover(
  store: RoverConfigStore,
  record: OutpostRecord,
  input: { id: string; name: string; role: string },
): ParseResult<Rover> {
  if (isBuiltinRover(input.id) || isStarterRover(input.id)) {
    return { ok: false, error: "A starter Rover cannot be replaced." };
  }
  if (store.get(input.id)) {
    return { ok: false, error: "A Rover with this id already exists." };
  }
  const derived = deriveRoverFromOutpost(record, input);
  if (!derived.ok) return derived;
  return store.upsert(derived.value);
}

/** Remove a saved Rover. Starter Rovers cannot be removed. */
export function removeSavedRover(
  store: RoverConfigStore,
  id: string,
): ParseResult<{ removed: true }> {
  if (isBuiltinRover(id) || isStarterRover(id)) {
    return { ok: false, error: "Starter Rovers cannot be removed." };
  }
  if (!store.remove(id)) {
    return { ok: false, error: "Unknown Rover." };
  }
  return { ok: true, value: { removed: true } };
}

export interface RoverHandoffInput {
  from_outpost_id: string;
  to_rover_id: string;
  new_outpost_id: string;
  created_at: string;
  brief: string;
  artifact_ids?: readonly string[];
}

export interface RoverHandoff {
  schema_version: 1;
  from_outpost_id: string;
  to_rover_id: string;
  to_rover_name: string;
  new_outpost_id: string;
  brief: string;
  artifact_ids: string[];
  created_at: string;
}

export interface RoverHandoffResult {
  handoff: RoverHandoff;
  record: OutpostRecord;
  launch: RoverLaunch;
}

const TimestampSchema = z.string().datetime({ offset: true });
const ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const IdSchema = z.string().regex(ID_RE);

function validBoundedId(value: string): boolean {
  return typeof value === "string" && ID_RE.test(value);
}

/**
 * Pass an Outpost or artifact to another Rover with a short brief. Returns a
 * handoff record and the new Outpost record using the target Rover's frozen
 * defaults. It does not start the Outpost or stop the source Outpost.
 */
export function createRoverHandoff(
  config: RoverConfig,
  input: RoverHandoffInput,
): ParseResult<RoverHandoffResult> {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "Handoff input is invalid." };
  }
  if (!validBoundedId(input.from_outpost_id)) {
    return { ok: false, error: "Source Outpost id is invalid." };
  }
  if (!validBoundedId(input.new_outpost_id)) {
    return { ok: false, error: "Outpost id is invalid." };
  }
  if (input.from_outpost_id === input.new_outpost_id) {
    return { ok: false, error: "Handoff must target a new Outpost." };
  }
  if (!TimestampSchema.safeParse(input.created_at).success) {
    return { ok: false, error: "Outpost created_at is invalid." };
  }
  const brief =
    typeof input.brief === "string" ? cleanPlainText(input.brief) : "";
  if (brief.length < 1 || Array.from(brief).length > MAX_HANDOFF_BRIEF_CHARS) {
    return {
      ok: false,
      error: `Handoff brief must be 1 to ${MAX_HANDOFF_BRIEF_CHARS} characters.`,
    };
  }
  const rawArtifacts = input.artifact_ids ?? [];
  if (!Array.isArray(rawArtifacts)) {
    return { ok: false, error: "Handoff artifact ids are invalid." };
  }
  if (rawArtifacts.length > MAX_HANDOFF_ARTIFACTS) {
    return {
      ok: false,
      error: `A handoff carries at most ${MAX_HANDOFF_ARTIFACTS} artifacts.`,
    };
  }
  const seen = new Set<string>();
  const artifactIds: string[] = [];
  for (const artifactId of rawArtifacts) {
    if (!IdSchema.safeParse(artifactId).success) {
      return { ok: false, error: "Handoff artifact id is invalid." };
    }
    if (seen.has(artifactId)) {
      return { ok: false, error: "Handoff artifact ids must be unique." };
    }
    seen.add(artifactId);
    artifactIds.push(artifactId);
  }

  const created = createOutpostRecord(config, input.to_rover_id, {
    outpost_id: input.new_outpost_id,
    created_at: input.created_at,
  });
  if (!created.ok) return created;
  const handoff: RoverHandoff = {
    schema_version: 1,
    from_outpost_id: input.from_outpost_id,
    to_rover_id: input.to_rover_id,
    to_rover_name: created.value.record.rover_snapshot.name,
    new_outpost_id: input.new_outpost_id,
    brief,
    artifact_ids: artifactIds,
    created_at: input.created_at,
  };
  return {
    ok: true,
    value: {
      handoff,
      record: created.value.record,
      launch: created.value.launch,
    },
  };
}

/** Plain request text for the new Outpost created by a handoff. */
export function handoffRequestText(handoff: RoverHandoff): string {
  const artifacts =
    handoff.artifact_ids.length > 0
      ? ` Artifacts: ${handoff.artifact_ids.join(", ")}.`
      : "";
  return `Handoff from Outpost ${handoff.from_outpost_id}: ${handoff.brief}${artifacts}`;
}
