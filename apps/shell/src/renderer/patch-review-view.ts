import { disclosure, h, type ShellDocument } from "./dom";
import type { PatchReview } from "./patch-review";
import { checkResults } from "./review-pieces";

export function renderPatchReview(
  doc: ShellDocument,
  review: PatchReview | null | undefined,
  tab: "changes" | "checks",
) {
  const state = review?.state ?? (review === null ? "loading" : "unavailable");
  const view = review?.view;
  const record = view?.record;
  const digest = review?.digest;
  const historical = state === "stale" || state === "unavailable";
  const panel = h(
    doc,
    "div",
    { class: "stack" },
    h(
      doc,
      "span",
      {
        class: `verification-state ${state}`,
        role: "status",
      },
      state,
    ),
    h(
      doc,
      "p",
      {},
      review?.message ??
        (review === null
          ? "Loading changes and verification…"
          : "Refresh details to load changes and host verification."),
    ),
  );
  if (!review) return panel;
  if (digest)
    panel.append(
      disclosure(
        doc,
        "patch-identity",
        "patch-identity",
        `Patch SHA-256 · ${digest.slice(0, 12)}…`,
        h(doc, "p", {}, `Displayed: ${digest}`),
        h(doc, "p", {}, `Host: ${view?.patch_sha256 ?? "unavailable"}`),
        h(doc, "p", {}, `Checked: ${record?.patch_sha256 ?? "unavailable"}`),
        h(
          doc,
          "p",
          {},
          `Current revision: ${view?.candidate?.revision ?? "unavailable"}`,
        ),
        h(
          doc,
          "p",
          {},
          `Checked revision: ${record?.candidate?.revision ?? "unavailable"}`,
        ),
      ),
    );
  if (tab === "changes") {
    const files = review.diff?.files;
    panel.append(
      files?.length
        ? h(
            doc,
            "div",
            {},
            ...files.map((file) =>
              h(
                doc,
                "details",
                { class: "diff-file" },
                h(doc, "summary", {}, `${file.status} · ${file.path}`),
                h(doc, "pre", {}, file.patch),
              ),
            ),
          )
        : h(
            doc,
            "p",
            {},
            files ? "No file changes in this outpost." : "Diff unavailable.",
          ),
    );
    return panel;
  }
  for (const reason of view?.reasons ?? [])
    panel.append(h(doc, "p", {}, reason));
  if (!record) return panel;
  const logs = view?.check_logs?.find((log) => log.run_id === record.run_id);
  const checks = h(
    doc,
    "div",
    { class: "stack" },
    h(doc, "p", {}, `Run ${record.run_id} · ${record.recorded_at}`),
    ...checkResults(doc, record, logs),
  );
  panel.append(
    historical
      ? disclosure(
          doc,
          "previous-checks",
          "previous-checks",
          "Recorded checks · not evidence for this patch",
          checks,
        )
      : checks,
  );
  return panel;
}
