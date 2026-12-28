import {
  type ReviewVerificationView,
  type Task,
  type VerificationState,
  verificationStateFor,
} from "@mars/contracts";
import type { DiffResult, ParamsFor } from "../shared/methods";
import { sha256Hex } from "./verify";

export type PatchReview = {
  taskId: string;
  taskRevision: number;
  diff: DiffResult | undefined;
  view: ReviewVerificationView | undefined;
  digest?: string;
  state: VerificationState | "unavailable";
  message: string;
  handoff?: ParamsFor<"tasks.export">;
};

// Completion describes the run, not whether the user wanted or received edits.
export function completionSummary(review: PatchReview | null | undefined) {
  if (!review?.diff)
    return {
      label: "Run finished",
      message:
        review === null
          ? "Checking for file changes…"
          : "File changes could not be confirmed. Open Review changes to retry.",
    };
  if (!review.diff.files.length)
    return {
      label: "Finished · No file changes",
      message:
        "If you expected edits, start a new outpost with Edit files enabled and a model that supports tools.",
    };
  return {
    label: "Completed",
    message:
      "Review the changes and host verification before using the result.",
  };
}

export async function reviewPatch(
  task: Pick<Task, "task_id" | "revision" | "status">,
  diff: DiffResult | undefined,
  view: ReviewVerificationView | undefined,
): Promise<PatchReview> {
  const review = {
    taskId: task.task_id,
    taskRevision: task.revision,
    diff,
    view,
  };
  const unavailable = (message: string): PatchReview => ({
    ...review,
    state: "unavailable",
    message,
  });
  if (!view)
    return unavailable(
      "Host verification is unavailable. Refresh details to retry.",
    );
  const { candidate, record, patch_sha256: current } = view;
  if (record && record.task_id !== task.task_id)
    return {
      ...unavailable("The check record belongs to another outpost."),
      view: undefined,
    };
  if (view.state === "unverified" && !record)
    return {
      ...review,
      state: "unverified",
      message: "No host checks have been recorded for this outpost.",
    };
  if (!record) return unavailable("The host did not return a check record.");
  if (!record.candidate && view.state === "inconclusive")
    return {
      ...review,
      state: "inconclusive",
      message: "The host could not confirm a candidate.",
    };
  if (!diff)
    return unavailable("The diff is unavailable. Refresh details to retry.");
  if (diff.files.every((file) => !file.patch))
    return unavailable("There are no patch bytes to review.");

  // tasks.diff.digest normalizes line endings and file order. Host verdicts
  // instead bind the exact UTF-8 bytes concatenated by patchSha256.
  let digest: string;
  try {
    const patch = diff.files.map((file) => file.patch).join("");
    digest = await sha256Hex(
      new TextEncoder().encode(patch),
      globalThis.crypto.subtle,
    );
  } catch {
    return unavailable(
      "Could not fingerprint the displayed patch. Refresh details to retry.",
    );
  }
  const stale = (message: string): PatchReview => ({
    ...review,
    digest,
    state: "stale",
    message,
  });
  if (
    candidate &&
    record.candidate &&
    (candidate.revision !== record.candidate.revision ||
      candidate.workspace_id !== record.candidate.workspace_id ||
      candidate.provider !== record.candidate.provider)
  )
    return stale(
      "Checks ran on a different candidate. Run them again for this revision.",
    );
  if (
    (record.patch_sha256 && record.patch_sha256 !== digest) ||
    (current && current !== digest)
  )
    return stale(
      "The displayed patch and host evidence differ. Refresh details and rerun checks on this patch.",
    );
  if (view.state === "stale")
    return stale(
      "Host verification is stale. Run checks on the current candidate.",
    );
  if (!candidate || !record.candidate || !current || !record.patch_sha256)
    return unavailable(
      "The host did not bind checks to exact patch bytes. Rerun verification.",
    );
  // The bridge parses both copies with the same strict record schema.
  const selected = verificationStateFor(
    candidate.revision,
    view.records,
    digest,
  );
  if (
    selected.state !== view.state ||
    JSON.stringify(selected.record) !== JSON.stringify(record)
  )
    return {
      ...unavailable(
        "The host verdict and check history disagree. Refresh details to retry.",
      ),
      view: undefined,
    };
  if (task.status === "running")
    return unavailable(
      "The outpost is still running. Review the patch when it finishes.",
    );
  return {
    ...review,
    digest,
    state: view.state,
    message:
      view.state === "verified"
        ? "All required host checks passed for this exact patch."
        : "These host checks ran on this exact patch.",
    ...(view.state === "verified"
      ? {
          handoff: {
            task_id: task.task_id,
            expected_revision: candidate.revision,
            expected_patch_sha256: digest,
          },
        }
      : {}),
  };
}
