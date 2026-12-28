import { expect, test } from "bun:test";
import {
  type ReviewVerificationView,
  ReviewVerificationViewSchema,
} from "@mars/contracts";
import { diffDigest } from "@mars/workbench";
import { patchSha256 } from "../../../packages/workbench/src/host-verification";
import { reviewSelection } from "../src/renderer/change-picker";
import { completionSummary, reviewPatch } from "../src/renderer/patch-review";
import { renderPatchReview } from "../src/renderer/patch-review-view";
import type { DiffResult } from "../src/shared/methods";
import { MiniDocument, type MiniElement, serialize } from "./mini-dom";
import { loadFixtureData } from "./test-utils";

async function fixture() {
  const data = await loadFixtureData();
  const task = data.tasks.find(
    (row) => row.task_id === "fixture-completed-verified",
  );
  const record = task && data.details[task.task_id]?.verification.record;
  if (!task || !record?.candidate) throw new Error("Missing fixture verdict");
  const diff: DiffResult = {
    files: [
      { status: "added", path: "z.txt", patch: "+café\r\n" },
      { status: "deleted", path: "a.txt", patch: "-no trailing newline" },
    ],
  };
  diff.digest = diffDigest(diff);
  record.patch_sha256 = patchSha256(diff);
  const view: ReviewVerificationView = {
    candidate: { ...record.candidate },
    patch_sha256: record.patch_sha256,
    state: "verified",
    record,
    records: [record],
    reasons: [],
  };
  return { task, diff, view, record };
}

test("change picker pins only checked sources and identifies the exact conflicting edits", () => {
  const edit = {
    path: "a.ts",
    kind: "modified" as const,
    start: 0,
    end: 1,
    before: "base\n",
    after: "one\n",
  };
  const independent = { ...edit, start: 3, end: 4 };
  const competing = { ...edit, after: "two\n" };
  const review = {
    task_id: "left",
    revision: "r1",
    baseline_sha256: "a".repeat(64),
    patch_sha256: "b".repeat(64),
    changes: [edit, independent],
    check_ids: ["lint"],
    file_checks: 0,
  };
  const left = { review, indexes: new Set([1, 0]) };
  const right = {
    review: {
      ...review,
      task_id: "right",
      changes: [competing],
      check_ids: ["lint", "build"],
      file_checks: 1,
    },
    indexes: new Set<number>(),
  };
  expect(reviewSelection([left, right]).sources).toHaveLength(1);
  right.indexes.add(0);
  const conflict = reviewSelection([left, right]);
  expect(conflict.problem).toContain("a.ts");
  expect([...conflict.conflicting]).toEqual([edit, competing]);
  left.indexes.delete(0);
  const valid = reviewSelection([left, right]);
  expect(valid.problem).toBe("");
  expect(valid.fileChecks).toBe(true);
  expect([...valid.checks]).toEqual(["lint", "build"]);
  expect(valid.sources[0]).toEqual({
    task_id: "left",
    expected_revision: "r1",
    expected_patch_sha256: review.patch_sha256,
    indexes: [1],
  });
  right.review.baseline_sha256 = "c".repeat(64);
  expect(reviewSelection([left, right]).problem).toContain(
    "different snapshots",
  );
});

test("the picker explains missing deletions in file/directory replacements", () => {
  for (const [from, to] of [
    ["file", "file/item"],
    ["dir/child", "dir"],
  ] as const) {
    const pick = {
      review: {
        task_id: "swap",
        revision: "r1",
        baseline_sha256: "a".repeat(64),
        patch_sha256: "b".repeat(64),
        changes: [
          {
            path: from,
            kind: "deleted" as const,
            start: 0,
            end: 1,
            before: "old",
            after: "",
          },
          {
            path: to,
            kind: "added" as const,
            start: 0,
            end: 0,
            before: "",
            after: "new",
          },
        ],
        check_ids: [],
        file_checks: 0,
      },
      indexes: new Set([1]),
    };
    expect(reviewSelection([pick]).problem).toContain(`deletion of ${from}`);
    pick.indexes.add(0);
    expect(reviewSelection([pick]).problem).toBe("");
  }
});

test("only the raw patch digest from an agreeing host run enables handoff", async () => {
  const { task, diff, view, record } = await fixture();
  const review = await reviewPatch(
    task,
    diff,
    ReviewVerificationViewSchema.parse(view),
  );
  expect(review.state).toBe("verified");
  expect(review.digest).not.toBe(diff.digest);
  expect(review.handoff).toEqual({
    task_id: task.task_id,
    expected_revision: "fixture-r5",
    expected_patch_sha256: patchSha256(diff),
  });
  const doc = new MiniDocument();
  const changes = renderPatchReview(doc, review, "changes");
  expect(changes.textContent).toContain("passed for this exact patch");
  expect(changes.textContent).toContain(`Displayed: ${record.patch_sha256}`);
  const checks = renderPatchReview(doc, review, "checks");
  expect(checks.textContent).toContain(record.run_id);
  expect(checks.textContent).toContain("passed · 4 ms");
});

test("same canonical digest and revision cannot hide reordered or normalized bytes", async () => {
  const { task, diff, view } = await fixture();
  for (const files of [
    diff.files.toReversed(),
    diff.files.map((file) => ({
      ...file,
      patch: file.patch.replace("\r\n", "\n"),
    })),
  ]) {
    const displayed = { ...diff, files };
    expect(diffDigest(displayed)).toBe(diffDigest(diff));
    const review = await reviewPatch(task, displayed, view);
    expect(review.state).toBe("stale");
    expect(review.handoff).toBeUndefined();
    const checks = renderPatchReview(
      new MiniDocument(),
      review,
      "checks",
    ) as MiniElement;
    expect(checks.textContent).toContain("not evidence for this patch");
    expect(serialize(checks)).not.toContain("verification-state verified");
  }
});

test("a mismatched candidate, receipt, host digest or stale host cannot be promoted", async () => {
  const { task, diff, view, record } = await fixture();
  if (!view.candidate) throw new Error("Missing candidate");
  const mismatch = "e".repeat(64);
  for (const override of [
    { candidate: { ...view.candidate, revision: "new" } },
    { candidate: { ...view.candidate, workspace_id: "other" } },
    { candidate: { ...view.candidate, provider: "other" } },
    { patch_sha256: mismatch },
    { record: { ...record, patch_sha256: mismatch } },
    { state: "stale" as const },
  ]) {
    const review = await reviewPatch(task, diff, { ...view, ...override });
    expect(review.state).toBe("stale");
    expect(review.handoff).toBeUndefined();
  }
});

test("unavailable and legacy evidence never claim an exact pass", async () => {
  const { task, diff, view, record } = await fixture();
  const legacy = { ...record };
  delete legacy.patch_sha256;
  for (const review of await Promise.all([
    reviewPatch(task, undefined, view),
    reviewPatch(task, { files: [] }, view),
    reviewPatch(task, diff, undefined),
    reviewPatch(task, diff, { ...view, patch_sha256: null }),
    reviewPatch(task, diff, { ...view, candidate: null }),
    reviewPatch(task, diff, { ...view, record: null }),
    reviewPatch(task, diff, { ...view, record: legacy, records: [legacy] }),
    reviewPatch(task, diff, { ...view, records: [] }),
    reviewPatch(task, diff, {
      ...view,
      record: { ...record, task_id: "other" },
    }),
    reviewPatch(task, diff, {
      ...view,
      records: [{ ...record, run_id: "wrong" }],
    }),
    reviewPatch({ ...task, status: "running" }, diff, view),
  ])) {
    expect(review.state).toBe("unavailable");
    expect(review.handoff).toBeUndefined();
  }
  const unchecked = await reviewPatch(task, diff, {
    ...view,
    state: "unverified",
    record: null,
    records: [],
  });
  expect(unchecked.state).toBe("unverified");
  expect(unchecked.handoff).toBeUndefined();
});

test("a newer failed run on the same bytes invalidates an older passing selection", async () => {
  const { task, diff, view, record } = await fixture();
  view.records.push({
    ...record,
    run_id: "later-run",
    verdict: "failed",
    verified: false,
    recorded_at: "2026-03-02T12:01:00.000Z",
    checks: record.checks.map((check) => ({ ...check, status: "failed" })),
  });
  const review = await reviewPatch(
    task,
    diff,
    ReviewVerificationViewSchema.parse(view),
  );
  expect(review.state).toBe("unavailable");
  expect(review.handoff).toBeUndefined();
  expect(review.message).toContain("disagree");
});

test.each(["failed", "inconclusive"] as const)(
  "matched %s checks show only this run's literal output and cannot export",
  async (state) => {
    const { task, diff, view, record } = await fixture();
    const check = record.checks[0];
    if (!check) throw new Error("Missing check");
    record.verdict = view.state = check.status = state;
    record.verified = false;
    check.kind = "host_test";
    check.check_id = "fixture-test";
    check.reason = "Test could not confirm the change";
    view.check_logs = [
      {
        run_id: "previous",
        checks: [{ check_index: 0, output_tail: "wrong run" }],
      },
      {
        run_id: record.run_id,
        checks: [
          { check_index: 1, output_tail: "wrong check" },
          {
            check_index: 0,
            output_tail: "<script>literal</script>",
            capture_truncated: true,
          },
        ],
      },
    ];
    const review = await reviewPatch(
      task,
      diff,
      ReviewVerificationViewSchema.parse(view),
    );
    expect(review.state).toBe(state);
    expect(review.handoff).toBeUndefined();
    const checks = renderPatchReview(
      new MiniDocument(),
      review,
      "checks",
    ) as MiniElement;
    expect(checks.textContent).toContain("fixture-test");
    expect(checks.textContent).toContain(check.reason);
    expect(checks.textContent).toContain("later output was discarded");
    expect(checks.textContent).not.toContain("wrong");
    expect(serialize(checks)).toContain("&lt;script&gt;literal&lt;/script&gt;");
  },
);

test("an empty diff reports no edits without failing an answer-only session", async () => {
  const { task } = await fixture();
  const review = await reviewPatch(task, { files: [] }, undefined);
  const summary = completionSummary(review);
  expect(summary.label).toBe("Finished · No file changes");
  expect(summary.message).toContain("If you expected edits");
  expect(summary.message).toContain("Edit files");
  expect(task.status).toBe("completed");
  expect(
    (renderPatchReview(new MiniDocument(), review, "changes") as MiniElement)
      .textContent,
  ).toContain("No file changes in this outpost.");
});

test("completion distinguishes a real diff from loading and unavailable evidence", async () => {
  const { task, diff, view } = await fixture();
  expect(completionSummary(await reviewPatch(task, diff, view)).label).toBe(
    "Completed",
  );
  expect(completionSummary(null).message).toContain("Checking");
  expect(
    completionSummary(await reviewPatch(task, undefined, view)).message,
  ).toContain("could not be confirmed");
});
