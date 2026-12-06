import { h, type ShellDocument } from "../renderer/dom";
import type { CardControls } from "./components";
import type { GenUIAction, Props } from "./registry";

type Decision = Extract<GenUIAction, { payload: null }>;
type Choice = { label: string; outcome: string; action: Decision };

function decisions(
  doc: ShellDocument,
  controls: CardControls,
  ...choices: Choice[]
) {
  const saved = choices.find(
    ({ action }) => action.event === controls.saved?.event,
  );
  if (saved) return h(doc, "p", { class: "gen-outcome" }, saved.outcome);
  return h(
    doc,
    "div",
    { class: "gen-buttons" },
    ...choices.map(({ label, action }, index) => {
      const button = h(
        doc,
        "button",
        {
          type: "button",
          class: index === 0 ? "gen-primary" : "",
          disabled: controls.disabled,
        },
        label,
      );
      button.addEventListener("click", () => controls.onDispatchAction(action));
      return button;
    }),
  );
}

export function renderPlanChecklist(
  doc: ShellDocument,
  props: Props<"PlanChecklist">,
  componentId: string,
  controls: CardControls,
) {
  const steps = props.steps.map(({ id, label, status, notes }) => {
    const detail = notes
      ? h(
          doc,
          "details",
          {
            class: "gen-step-notes",
            open: controls.draft.openNotes?.includes(id) ?? false,
          },
          h(
            doc,
            "summary",
            { "aria-label": `View notes: ${label}` },
            "View notes",
          ),
          h(doc, "p", {}, notes),
        )
      : null;
    detail?.addEventListener("toggle", () => {
      const others = (controls.draft.openNotes ?? []).filter(
        (stepId) => id !== stepId,
      );
      controls.draft.openNotes =
        detail.getAttribute("open") !== null ? [...others, id] : others;
    });
    return h(
      doc,
      "li",
      { class: "gen-plan-step" },
      h(
        doc,
        "div",
        { class: "gen-step-heading" },
        h(doc, "strong", {}, label),
        h(
          doc,
          "span",
          { class: "gen-badge gen-step-status", "data-status": status },
          status,
        ),
      ),
      detail,
    );
  });
  return h(
    doc,
    "div",
    { class: "gen-decision-content" },
    h(doc, "ol", { class: "gen-plan-steps" }, ...steps),
    decisions(
      doc,
      controls,
      {
        label: "Approve",
        outcome: "Approved",
        action: { componentId, event: "approvePlan", payload: null },
      },
      {
        label: "Request Changes",
        outcome: "Changes requested",
        action: { componentId, event: "requestPlanChanges", payload: null },
      },
    ),
  );
}

export function renderCommandPreview(
  doc: ShellDocument,
  props: Props<"CommandPreview">,
  componentId: string,
  controls: CardControls,
) {
  return h(
    doc,
    "div",
    { class: "gen-decision-content" },
    h(
      doc,
      "dl",
      { class: "gen-command-fields" },
      h(doc, "dt", {}, "Command"),
      h(
        doc,
        "dd",
        {},
        h(
          doc,
          "pre",
          { class: "gen-command-code", tabindex: "0", dir: "ltr" },
          h(doc, "code", {}, props.command),
        ),
      ),
      h(doc, "dt", {}, "Working directory"),
      h(doc, "dd", {}, h(doc, "code", { dir: "ltr" }, props.cwd)),
      h(doc, "dt", {}, "Proposed risk"),
      h(
        doc,
        "dd",
        {},
        h(
          doc,
          "span",
          { class: "gen-badge gen-command-risk", "data-risk": props.risk },
          props.risk,
        ),
      ),
      h(doc, "dt", {}, "Requested permissions"),
      h(
        doc,
        "dd",
        {},
        props.permissions.length
          ? h(
              doc,
              "ul",
              { class: "gen-permissions" },
              ...props.permissions.map((permission) =>
                h(doc, "li", { class: "gen-badge" }, permission),
              ),
            )
          : "None requested",
      ),
    ),
    h(
      doc,
      "p",
      { class: "gen-note" },
      "Preview only. Your decision goes to chat; no command runs and no permissions are granted.",
    ),
    decisions(
      doc,
      controls,
      {
        label: "Allow Once",
        outcome: "Allow Once recorded",
        action: { componentId, event: "allowCommandOnce", payload: null },
      },
      {
        label: "Deny",
        outcome: "Denied",
        action: { componentId, event: "denyCommand", payload: null },
      },
    ),
  );
}
