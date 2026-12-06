import { disclosure, h, type ShellDocument } from "../renderer/dom";
import { parseMessage, renderMarkdown } from "../renderer/rich-content";
import { type Controls, card, componentRenderers } from "./components";
import { parseGenUI } from "./parser";
import type { GenUIAction, GenUIComponent } from "./registry";

type Options = {
  messageIndex: number;
  streaming?: boolean;
  onArtifact?: ((id: string) => void) | undefined;
  onDispatchAction?: ((action: GenUIAction) => void) | undefined;
  completed?: readonly GenUIAction[] | undefined;
};

function renderComponent(
  doc: ShellDocument,
  component: GenUIComponent,
  controls: Controls,
) {
  switch (component.name) {
    case "MetricGrid":
      return componentRenderers.MetricGrid(doc, component.props, controls);
    case "InteractiveTable":
      return componentRenderers.InteractiveTable(
        doc,
        component.props,
        controls,
      );
    case "ActionGroup":
      return componentRenderers.ActionGroup(doc, component.props, controls);
    case "ParameterForm":
      return componentRenderers.ParameterForm(doc, component.props, controls);
    case "DiffViewer":
      return componentRenderers.DiffViewer(doc, component.props, controls);
  }
}

export function renderStream(
  doc: ShellDocument,
  content: string,
  options: Options,
) {
  const parts = parseGenUI(content, options.streaming);
  if (!parts.length || (parts.length === 1 && parts[0]?.kind === "markdown"))
    return renderMarkdown(
      doc,
      parts[0]?.kind === "markdown" ? parts[0].text : "",
      options.streaming ? undefined : options,
    );
  let artifactOffset = 0;
  return h(
    doc,
    "div",
    { class: "gen-ui-stream" },
    ...parts.map((part, index) => {
      switch (part.kind) {
        case "markdown": {
          if (!part.text.trim()) return null;
          const prose = renderMarkdown(
            doc,
            part.text,
            options.streaming ? undefined : { ...options, artifactOffset },
          );
          artifactOffset += parseMessage(part.text).filter(
            (block) => block.kind === "code",
          ).length;
          return prose;
        }
        case "pending":
          return card(
            doc,
            part.name,
            h(
              doc,
              "div",
              { class: "gen-ui-skeleton", role: "status" },
              "Loading component…",
              h(doc, "span", { "aria-hidden": "true" }),
            ),
          );
        case "error":
          return card(
            doc,
            "Component unavailable",
            h(
              doc,
              "p",
              { class: "gen-ui-error" },
              `${part.name}: ${part.reason}`,
            ),
            disclosure(
              doc,
              "gen-ui-raw",
              `gen-ui:${options.messageIndex}:${index}`,
              "View Raw Data",
              h(doc, "pre", { tabindex: "0" }, part.raw),
            ),
          );
        case "component":
          return renderComponent(doc, part.component, {
            id: part.id,
            completed: options.completed?.find(
              (action) => action.componentId === part.id,
            ),
            onDispatchAction: options.streaming
              ? undefined
              : options.onDispatchAction,
          });
        default:
          return part;
      }
    }),
  );
}
