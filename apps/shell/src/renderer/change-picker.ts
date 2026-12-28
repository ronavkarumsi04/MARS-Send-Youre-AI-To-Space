import {
  MAX_COMBINED_CHANGES,
  MAX_COMBINED_FILES,
  planChanges,
  type Task,
  type WorkspaceChange,
} from "@mars/contracts";
import type {
  DescribeResult,
  ParamsFor,
  ResultFor,
  ShellBridge,
} from "../shared/methods";

type Review = ResultFor<"tasks.changes">;
type Picked = { review: Review; indexes: Set<number> };

export function reviewSelection(picks: Iterable<Picked>) {
  const selected: WorkspaceChange[] = [];
  const sources: ParamsFor<"tasks.combine">["sources"] = [];
  const checks = new Set<string>();
  const baselines = new Set<string>();
  const deletions = new Set<string>();
  let fileChecks = false;
  for (const { review, indexes } of picks) {
    if (!indexes.size) continue;
    baselines.add(review.baseline_sha256);
    for (const id of review.check_ids) checks.add(id);
    fileChecks ||= review.file_checks > 0;
    sources.push({
      task_id: review.task_id,
      expected_revision: review.revision,
      expected_patch_sha256: review.patch_sha256,
      indexes: [...indexes].sort((a, b) => a - b),
    });
    review.changes.forEach((edit, i) => {
      if (indexes.has(i)) selected.push(edit);
      if (edit.kind === "deleted") deletions.add(edit.path);
    });
  }
  const { files, conflicts, conflicting } = planChanges(selected);
  let problem = "";
  if (baselines.size > 1)
    problem =
      "These tasks started from different snapshots. Choose tasks with the same baseline.";
  else if (conflicts.size)
    problem = `Conflicting changes in ${[...conflicts].join(", ")}. Uncheck one of the overlapping edits.`;
  else if (
    selected.length > MAX_COMBINED_CHANGES ||
    files.size > MAX_COMBINED_FILES
  )
    problem = `Choose at most ${MAX_COMBINED_CHANGES} edits across ${MAX_COMBINED_FILES} files.`;
  if (!problem && deletions.size) {
    const additions = selected.filter((edit) => edit.kind === "added");
    for (const path of deletions) {
      if (files.get(path)?.[0]?.kind === "deleted") continue;
      const replacement = additions.find(
        (edit) =>
          edit.path.startsWith(`${path}/`) || path.startsWith(`${edit.path}/`),
      );
      if (replacement) {
        conflicting.add(replacement);
        problem = `Select the deletion of ${path} to create ${replacement.path}.`;
        break;
      }
    }
  }
  const count = [...files.values()].reduce(
    (sum, edits) => sum + edits.length,
    0,
  );
  return {
    sources,
    checks,
    fileChecks,
    conflicting,
    problem,
    baseline: [...baselines][0],
    summary:
      sources.length < 2
        ? "Select edits from at least two tasks."
        : `${count} unique ${count === 1 ? "edit" : "edits"} in ${files.size} ${files.size === 1 ? "file" : "files"} from ${sources.length} tasks`,
  };
}

function editLabel(edit: WorkspaceChange) {
  switch (edit.kind) {
    case "binary":
      return "Binary file · unavailable in text patches";
    case "added":
      return edit.executable ? "New executable" : "New file";
    case "deleted":
      return "Delete file";
    case "mode":
      return edit.executable ? "Make executable" : "Remove executable bit";
    case "modified":
      if (edit.start === edit.end)
        return edit.start
          ? `Insert after line ${edit.start}`
          : "Insert at start";
      return edit.end === edit.start + 1
        ? `Line ${edit.end}`
        : `Lines ${edit.start + 1}–${edit.end}`;
  }
}

export function showChangePicker(
  doc: Document,
  anchor: Task,
  candidates: Task[],
  description: DescribeResult,
  bridge: ShellBridge,
  openTask: (task: Task) => void,
) {
  const load = bridge["tasks.changes"];
  const combine = bridge["tasks.combine"];
  if (!load || !combine) return;
  const node = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className = "",
    content = "",
  ) => {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (content) el.textContent = content;
    return el;
  };
  function button(label: string, action: () => void) {
    const el = node("button", "button", label);
    el.type = "button";
    el.addEventListener("click", action);
    return el;
  }
  function checkbox() {
    const input = node("input");
    input.type = "checkbox";
    return input;
  }
  const dialog = node("dialog", "change-picker");
  dialog.setAttribute("aria-label", "Combine task changes");
  const header = node("header");
  const choose = node("select");
  choose.setAttribute("aria-label", "Add a completed task");
  const close = button("Cancel", () => dialog.close());
  const columns = node("div", "change-columns");
  const controls = node("div", "change-controls");
  const status = node("div", "change-status");
  status.setAttribute("role", "status");
  const error = node("div", "error");
  error.setAttribute("role", "alert");
  const submit = node("button", "button primary", "Combine & recheck");
  submit.type = "button";
  const checkList = node(description.checks?.length ? "details" : "div");
  const checkTitle = node(description.checks?.length ? "summary" : "span");
  checkList.append(checkTitle);
  const permission = node("label");
  const execute = checkbox();
  permission.append(execute, "Allow these checks to run in the sandbox");
  const additional = new Set<string>();
  const checks = (description.checks ?? []).map(({ id, label }) => {
    const option = node("label");
    const input = checkbox();
    input.addEventListener("change", () => {
      if (input.checked) additional.add(id);
      else additional.delete(id);
      update();
    });
    option.append(input, label);
    checkList.append(option);
    return { id, input, label };
  });
  const picked = new Map<string, Picked>();
  const panels = new Map<string, HTMLElement>();
  const labelsByEdit = new WeakMap<WorkspaceChange, HTMLElement>();
  let highlighted = new Set<WorkspaceChange>();
  const taskLabel = (task: Task) =>
    `${(task.title ?? task.request).slice(0, 80)} · #${task.task_id.length > 32 ? task.task_id.slice(0, 8) : task.task_id}`;
  let sending = false;
  function update(resetApproval = true) {
    error.textContent = "";
    if (resetApproval) execute.checked = false;
    const review = reviewSelection(
      [...panels.keys()].flatMap((id) => picked.get(id) ?? []),
    );
    const ids = new Set([...review.checks, ...additional]);
    const run = ids.size > 0;
    const unavailable = run && !description.capabilities.execute;
    for (const { id, input } of checks) {
      input.checked = ids.has(id);
      input.disabled =
        review.checks.has(id) || !description.capabilities.execute;
    }
    const labels = [...ids].map(
      (id) => checks.find((check) => check.id === id)?.label ?? id,
    );
    if (review.fileChecks) labels.unshift("Required file checks");
    submit.textContent = labels.length
      ? "Combine & recheck"
      : "Create combined task";
    checkTitle.textContent = labels.length
      ? `Recheck: ${labels.join(", ")}`
      : "Patch reconstruction only · unverified without required checks";
    permission.hidden = !run || unavailable;
    const issue =
      review.problem ||
      (unavailable ? "Enable sandbox execution to rerun these checks." : "");
    status.classList.toggle("error", Boolean(issue));
    status.textContent = issue || review.summary;
    for (const edit of highlighted)
      labelsByEdit.get(edit)?.classList.remove("conflict");
    highlighted = review.conflicting;
    for (const edit of highlighted)
      labelsByEdit.get(edit)?.classList.add("conflict");
    submit.disabled =
      Boolean(issue) ||
      review.sources.length < 2 ||
      (run && !execute.checked) ||
      sending;
    return review;
  }
  execute.addEventListener("change", () => update(false));
  function refreshOptions() {
    choose.replaceChildren(node("option", "", "Add a completed task…"));
    for (const task of candidates) {
      if (panels.has(task.task_id)) continue;
      const option = node("option", "", taskLabel(task));
      option.value = task.task_id;
      choose.append(option);
    }
    choose.disabled = panels.size >= 8 || choose.options.length < 2;
  }
  async function add(task: Task) {
    const id = task.task_id;
    if (!load || panels.has(id) || sending) return;
    const panel = node("section", "change-source");
    panels.set(id, panel);
    const title = node("header");
    title.append(node("strong", "", taskLabel(task)));
    if (id !== anchor.task_id) {
      const remove = button("Remove", () => {
        panel.remove();
        panels.delete(id);
        picked.delete(id);
        refreshOptions();
        update();
        choose.focus();
      });
      remove.setAttribute("aria-label", `Remove ${taskLabel(task)}`);
      title.append(remove);
    }
    const message = node("p", "", "Loading changes…");
    panel.append(title, message);
    columns.append(panel);
    refreshOptions();
    panel.scrollIntoView({ block: "nearest", inline: "nearest" });
    try {
      const response = await load({ task_id: id });
      if (!dialog.open || panels.get(id) !== panel) return;
      if (!response.ok) {
        message.textContent = response.error.message;
        return;
      }
      const review = response.result;
      const indexes = new Set<number>();
      picked.set(id, { review, indexes });
      message.textContent = review.changes.length
        ? `Baseline ${review.baseline_sha256.slice(0, 10)} · Patch ${review.patch_sha256.slice(0, 10)}`
        : "This task has no changes.";
      review.changes.forEach((edit, i) => {
        const label = node("label", "change-edit");
        labelsByEdit.set(edit, label);
        const input = checkbox();
        input.setAttribute(
          "aria-label",
          `${edit.path}: ${editLabel(edit)} in ${taskLabel(task)}`,
        );
        input.disabled = edit.kind === "binary";
        input.addEventListener("change", () => {
          if (input.checked) indexes.add(i);
          else indexes.delete(i);
          update();
        });
        const caption = node("span");
        caption.append(input, node("strong", "", edit.path), editLabel(edit));
        label.append(caption);
        for (const [prefix, value] of [
          ["-", edit.before],
          ["+", edit.after],
        ] as const) {
          if (!value) continue;
          const lines = value
            .replace(/\n$/, "")
            .split("\n")
            .map((line) => `${prefix} ${line}`)
            .join("\n");
          label.append(
            node(
              "code",
              prefix === "-" ? "removed" : "added",
              lines +
                (value.endsWith("\n") ? "" : "\n\\ No newline at end of file"),
            ),
          );
        }
        panel.append(label);
      });
    } catch {
      message.textContent =
        "Could not load changes. Reopen the comparison to retry.";
    }
  }
  choose.addEventListener("change", () => {
    const next = candidates.find((task) => task.task_id === choose.value);
    if (next) void add(next);
  });
  submit.addEventListener("click", async () => {
    const review = update(false);
    if (!dialog.open || submit.disabled || !review.baseline) return;
    sending = true;
    dialog.inert = true;
    status.textContent = "Reconstructing the combined patch…";
    try {
      const response = await combine({
        expected_baseline_sha256: review.baseline,
        sources: review.sources,
        approvals: { read: true, write: true, execute: execute.checked },
        check_ids: [...additional],
      });
      if (!dialog.open) return;
      if (response.ok) {
        dialog.close();
        openTask(response.result);
        return;
      }
      error.textContent =
        response.error.kind === "conflict"
          ? "A task or its baseline changed. Reopen the comparison with tasks from the current snapshot."
          : response.error.message;
    } catch {
      error.textContent =
        "Could not confirm the combined task. Check your outposts before retrying.";
    } finally {
      status.textContent = review.summary;
      sending = false;
      dialog.inert = false;
    }
  });
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  dialog.addEventListener("cancel", (event) => {
    if (sending) event.preventDefault();
  });
  dialog.addEventListener(
    "close",
    () => {
      dialog.remove();
      if (doc.activeElement === doc.body)
        (
          doc.querySelector<HTMLElement>(".combine-changes") ??
          doc.querySelector<HTMLElement>(".detail-header button")
        )?.focus({ preventScroll: true });
    },
    { once: true },
  );
  header.append(node("h2", "", "Combine task changes"), choose, close);
  controls.append(checkList, permission, error);
  const footer = node("footer");
  footer.append(status, submit);
  dialog.append(
    header,
    node(
      "p",
      "",
      "Pick edits to copy into a new workspace. The original tasks and checkout stay unchanged.",
    ),
    columns,
    controls,
    footer,
  );
  doc.body.append(dialog);
  dialog.showModal();
  update();
  void add(anchor);
  const other = candidates.find((task) => task.task_id !== anchor.task_id);
  if (other && candidates.length === 2) void add(other);
}
