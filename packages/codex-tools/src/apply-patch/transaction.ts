import type { AppliedPaths, ApplyPatchResult, PatchFileSystem } from "../types";

export interface PatchChange {
  path: string;
  text: string | null;
  hunk: number;
  recreated?: boolean;
}

export interface PatchTarget extends PatchFileSystem {
  /** Commit all changes under one revision fence, or reject without publishing. */
  commitPatch?(changes: readonly PatchChange[]): Promise<void>;
}

const MAX_STAGING_BYTES = 64 * 1024 * 1024;

export function emptyPaths(): AppliedPaths {
  return { added: [], modified: [], deleted: [] };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read-your-writes overlay. A move stages both sides before any I/O is committed. */
export class PatchTransaction implements PatchFileSystem {
  private readonly changes = new Map<string, PatchChange>();
  private bytes = 0;
  hunk = 0;
  constructor(private readonly fs: PatchTarget) {}

  async read(path: string) {
    const change = this.changes.get(path);
    return change ? change.text : this.fs.read(path);
  }

  async exists(path: string) {
    const change = this.changes.get(path);
    if (!change) return this.fs.exists(path);
    return change.text === null ? null : ("file" as const);
  }

  private stage(path: string, text: string | null) {
    const prior = this.changes.get(path);
    this.bytes -= Buffer.byteLength(prior?.text ?? "");
    this.bytes += Buffer.byteLength(text ?? "");
    if (this.bytes > MAX_STAGING_BYTES)
      throw new Error(
        "Patch staging limit exceeded. Retry with smaller patches.",
      );
    const recreated =
      text !== null && (prior?.text === null || prior?.recreated);
    this.changes.set(path, {
      path,
      text,
      hunk: this.hunk,
      ...(recreated && { recreated }),
    });
  }

  async write(path: string, text: string) {
    this.stage(path, text);
  }

  async remove(path: string) {
    if (this.changes.has(path) && (await this.fs.exists(path)) === null) {
      this.stage(path, null);
      this.changes.delete(path);
      return;
    }
    this.stage(path, null);
  }

  async commit(): Promise<ApplyPatchResult | null> {
    const changes = [...this.changes.values()];
    if (!changes.length) return null;
    if (!this.fs.commitPatch) return commitWithUndo(this.fs, changes);
    try {
      await this.fs.commitPatch(changes);
      return null;
    } catch (error) {
      return {
        ok: false,
        failed_hunk: changes.length === 1 ? (changes[0]?.hunk ?? null) : null,
        applied: emptyPaths(),
        error: `Patch commit failed: ${message(error)}. Re-read the affected files before retrying.`,
      };
    }
  }
}

// Text-only adapters (including the evaluation harness) have no batch primitive.
// Snapshot every destination before committing, including overwritten move targets.
async function commitWithUndo(
  fs: PatchFileSystem,
  changes: readonly PatchChange[],
): Promise<ApplyPatchResult | null> {
  const original = new Map<string, string | null>();
  const attempted: PatchChange[] = [];
  let current: PatchChange | undefined;
  let bytes = 0;
  try {
    for (const change of changes) {
      current = change;
      const text = await fs.read(change.path);
      bytes += Buffer.byteLength(text ?? "");
      if (bytes > MAX_STAGING_BYTES)
        throw new Error("Patch backup limit exceeded");
      original.set(change.path, text);
    }
    for (const change of changes) {
      current = change;
      attempted.push(change);
      if (change.text === null) await fs.remove(change.path);
      else await fs.write(change.path, change.text);
    }
    return null;
  } catch (error) {
    const applied = emptyPaths();
    const unrestored: string[] = [];
    for (const { path, text } of attempted.reverse()) {
      const prior = original.get(path) ?? null;
      try {
        if ((await fs.read(path)) === prior) continue;
        if (prior === null) await fs.remove(path);
        else await fs.write(path, prior);
      } catch {
        unrestored.push(path);
        if (prior === null) applied.added.push(path);
        else if (text === null) applied.deleted.push(path);
        else applied.modified.push(path);
      }
    }
    const recovery = unrestored.length
      ? `Rollback incomplete; inspect before retrying: ${unrestored.slice(0, 5).join(", ")}`
      : "Check the path and retry the entire patch.";
    return {
      ok: false,
      applied,
      failed_hunk: current?.hunk ?? null,
      error: `Patch commit failed at ${current?.path}: ${message(error)}. ${recovery}`,
    };
  }
}
