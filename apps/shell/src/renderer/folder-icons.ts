import type { CURATED_FOLDER_ICONS } from "@mars/contracts";

const paths: Record<(typeof CURATED_FOLDER_ICONS)[number], string> = {
  folder: "M3 7V5h6l2 2h10v12H3z",
  rocket:
    "M12 16l-4-4c2-6 7-9 13-9 0 6-3 11-9 13z M8 12H5l-2 5 5-1 M12 16v3l-5 2 1-5 M15 9h.01",
  bug: "M8 8V6l2-2m6 4V6l-2-2M8 9h8v7a4 4 0 0 1-8 0zM4 10l4 2m8 0 4-2M4 16h4m8 0h4M12 10v10",
  sparkles: "M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5z",
  code: "M8 6l-6 6 6 6m8-12 6 6-6 6M14 4l-4 16",
  terminal: "M3 5h18v14H3zM6 9l3 3-3 3m5 0h6",
  database:
    "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0m0 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0",
  shield: "M12 3l8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6z",
  globe:
    "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m0 0h18m-9-9a4 9 0 1 0 0 18 4 9 0 1 0 0-18",
  flask: "M9 3h6m-5 0v7L4 19q-1 2 2 2h12q3 0 2-2l-6-9V3M7 15h10",
  bolt: "M13 2L4 14h7l-1 8 10-12h-7z",
  layers: "M2 8l10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5",
  book: "M12 6C8 3 5 3 3 4v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-2-1-5-1-9 2zm0 0v14",
  star: "M12 3l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z",
  flame:
    "M12 2c1 6 7 7 7 13a7 7 0 0 1-14 0c0-3 2-5 4-7 0 3 2 4 2 4 2-3 2-6 1-10z",
  compass: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m5 4 2-6 6-2-2 6z",
};

export function folderIcon(doc: Document, icon: string): Node {
  if (!Object.hasOwn(paths, icon)) {
    const glyph = doc.createElement("span");
    glyph.className = "folder-glyph";
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = icon;
    return glyph;
  }
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "folder-icon");
  svg.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS(ns, "path");
  path.setAttribute("d", paths[icon as keyof typeof paths]);
  svg.append(path);
  return svg;
}
