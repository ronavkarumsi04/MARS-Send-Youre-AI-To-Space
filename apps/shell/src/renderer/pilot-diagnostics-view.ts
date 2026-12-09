import type {
  PilotDiagnosticsApi,
  PilotDiagnosticsRequest,
  PilotDiagnosticsState,
} from "../shared/pilot-diagnostics";
import { h, type ShellDocument } from "./dom";

export function renderPilotDiagnostics(
  doc: ShellDocument,
  api: PilotDiagnosticsApi | undefined,
) {
  const toggle = h(doc, "input", {
    type: "checkbox",
    "data-focus-key": "pilot-diagnostics-toggle",
    "aria-describedby": "pilot-diagnostics-description",
  });
  const preview = h(doc, "pre", {
    "aria-label": "Exact diagnostics payload",
    hidden: true,
  });
  const status = h(doc, "p", { role: "status", class: "muted" });
  const actions = h(doc, "div", { class: "pilot-diagnostics-actions" });
  const button = (label: string, key: string) =>
    h(
      doc,
      "button",
      {
        type: "button",
        class: "button",
        "data-focus-key": key,
      },
      label,
    );
  const refresh = button("Refresh preview", "pilot-diagnostics-refresh");
  const send = button("Send this report", "pilot-diagnostics-send");
  actions.append(refresh, send);
  let state: PilotDiagnosticsState | undefined;
  let sequence = 0;

  const display = (message: string) => {
    preview.textContent = state?.preview ?? "";
    if (state?.preview) preview.removeAttribute("hidden");
    else preview.setAttribute("hidden", "");
    toggle.checked = state?.enabled ?? false;
    toggle.disabled = !state?.available && !state?.enabled;
    refresh.disabled = !state?.enabled || !state.available;
    send.disabled = !state?.preview;
    status.textContent = message;
  };
  const run = async (request: PilotDiagnosticsRequest) => {
    if (!api) return;
    const current = ++sequence;
    toggle.disabled = typeof request !== "object";
    refresh.disabled = true;
    send.disabled = true;
    status.textContent =
      typeof request === "object" ? "Sending report…" : "Checking sharing…";
    try {
      const result = await api.request(request);
      if (current !== sequence) return;
      state = result;
      display(
        state.message ??
          (!state.available
            ? "Sharing unavailable: no pilot diagnostics endpoint is configured."
            : !state.enabled
              ? "Sharing is off."
              : state.preview
                ? "Review the exact report below before sending."
                : "No new setup failures to share. Refresh the preview to check again."),
      );
    } catch {
      if (current === sequence)
        display("Could not update pilot diagnostics. Try reopening Settings.");
    }
  };

  toggle.addEventListener(
    "change",
    () => void run(toggle.checked ? "enable" : "disable"),
  );
  refresh.addEventListener("click", () => void run("preview"));
  send.addEventListener("click", () => {
    if (state?.preview) void run({ send: state.preview });
  });
  display(
    api
      ? "Checking sharing…"
      : "Sharing unavailable: open the installed desktop app.",
  );
  void run("preview");
  return h(
    doc,
    "section",
    { class: "settings-section", "aria-label": "Pilot diagnostics" },
    h(doc, "h2", {}, "Pilot diagnostics"),
    h(
      doc,
      "p",
      { class: "muted", id: "pilot-diagnostics-description" },
      "Help the MARS pilot team see where setup fails. Reports include only counts by failure code, the app version, your OS platform, and a random install ID. They never include paths, keys, repo names, prompts, code, or setup dates.",
    ),
    h(
      doc,
      "label",
      { class: "pilot-diagnostics-toggle" },
      toggle,
      "Opt in to pilot diagnostics sharing",
    ),
    h(
      doc,
      "p",
      { class: "muted" },
      "Only new failures are counted for sharing. Nothing is sent until you review and send a report. Turning sharing off clears unsent counts.",
    ),
    status,
    preview,
    actions,
  );
}
