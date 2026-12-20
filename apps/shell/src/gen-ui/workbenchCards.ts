import { redactSecrets, type Task } from "@mars/contracts";
import { h, type ShellDocument } from "../renderer/dom";

type LocalTask = Pick<Task, "task_id" | "status" | "revision" | "request"> & {
  artifacts: ReadonlyArray<
    Pick<Task["artifacts"][number], "media_type" | "byte_length">
  >;
};
export type WorkbenchNavigation = {
  findTask: (id: string) => LocalTask | undefined;
  openTask: (id: string) => void;
};

export function renderWorkbenchCard(
  doc: ShellDocument,
  name: "WorkbenchTask" | "TaskArtifacts",
  id: string,
  navigation?: WorkbenchNavigation,
) {
  const artifacts = name === "TaskArtifacts";
  const title = artifacts ? "Task artifacts" : "Workbench task";
  const task = navigation?.findTask(id);
  if (!task || task.task_id !== id)
    return h(
      doc,
      "section",
      {
        class: "gen-card gen-workbench",
        "aria-label": title,
      },
      h(doc, "span", { class: "gen-label" }, title),
      h(
        doc,
        "p",
        { class: "gen-note" },
        "This task is not available in this workspace.",
      ),
    );

  const open = h(
    doc,
    "button",
    { type: "button", class: "gen-primary" },
    artifacts ? "Open task inspector" : "Open task",
  );
  open.addEventListener("click", () => navigation?.openTask(task.task_id));
  return h(
    doc,
    "section",
    {
      class: "gen-card gen-workbench",
      "aria-label": title,
    },
    h(doc, "span", { class: "gen-label" }, title),
    h(doc, "h3", {}, redactSecrets(task.request).slice(0, 200)),
    h(
      doc,
      "div",
      { class: "gen-workbench-meta" },
      h(doc, "span", { class: "gen-badge" }, task.status),
      h(doc, "span", {}, `Revision ${task.revision}`),
      h(
        doc,
        "span",
        {},
        `${task.artifacts.length} artifact${task.artifacts.length === 1 ? "" : "s"}`,
      ),
    ),
    artifacts && task.artifacts.length
      ? h(
          doc,
          "ul",
          { class: "gen-artifact-list" },
          ...task.artifacts
            .slice(0, 6)
            .map((artifact) =>
              h(
                doc,
                "li",
                {},
                h(doc, "span", {}, redactSecrets(artifact.media_type)),
                h(
                  doc,
                  "span",
                  {},
                  `${artifact.byte_length.toLocaleString()} B`,
                ),
              ),
            ),
        )
      : null,
    artifacts && task.artifacts.length > 6
      ? h(
          doc,
          "p",
          { class: "gen-note" },
          `${task.artifacts.length - 6} more in the inspector.`,
        )
      : null,
    h(doc, "div", { class: "gen-buttons" }, open),
  );
}
