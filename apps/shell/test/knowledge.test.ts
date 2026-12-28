import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { localCallGraph } from "../../../packages/knowledge-graph/src";
import { createController } from "../src/renderer/controller";
import { knowledgeData, renderKnowledge } from "../src/renderer/knowledge-view";
import { renderShell, type ShellState } from "../src/renderer/view";
import { bridgeFailure, type ShellBridge } from "../src/shared/methods";
import { findAll, MiniDocument, type MiniElement, serialize } from "./mini-dom";
import { fakeBridge, loadFixtureData } from "./test-utils";

function find(root: MiniElement, attr: string, value: string): MiniElement {
  const element = findAll(root, (node) => node.getAttribute(attr) === value)[0];
  if (!element) throw new Error(`Missing ${attr}=${value}`);
  return element;
}

async function populated(): Promise<ShellState> {
  const data = await loadFixtureData();
  const task = data.tasks[0];
  if (!task) throw new Error("Missing fixture task");
  return {
    tasks: data.tasks,
    selectedTask: {
      ...task,
      context_map: {
        memory: {
          revision: 3,
          omitted_entries: 1,
          text: JSON.stringify([
            {
              entry_id: "m1",
              fact: "Run the protected checks",
              target: "project",
              source_event_ids: ["event-1"],
            },
          ]),
        },
        graph: {
          state: "ready",
          revision: "r1",
          truncated: false,
          nodes: [
            {
              id: "a",
              label: "<img src=x onerror=alert(1)>",
              kind: "file",
              source_file: "src/a.ts",
            },
            {
              id: "b",
              label: "verify",
              kind: "symbol",
              source_file: "src/b.ts",
            },
          ],
          edges: [
            {
              source: "a",
              target: "b",
              relation: "calls",
              confidence: "INFERRED",
            },
          ],
        },
      },
    },
    knowledge: { query: "", kind: "all" },
    events: [],
    artifacts: [],
  };
}

test("no source data, stale graphs, and older hosts never create sample nodes", async () => {
  const doc = new MiniDocument();
  const empty: ShellState = { tasks: [], events: [], artifacts: [] };
  const view = renderKnowledge(doc, empty) as MiniElement;
  expect(view.textContent).toContain("OVAL Knowledge starts with real work");
  expect(findAll(view, (node) => node.tagName === "SVG")).toHaveLength(0);
  expect(
    find(view, "aria-label", "OVAL Knowledge outpost").attributes.has(
      "disabled",
    ),
  ).toBe(true);
  const state = await populated();
  if (!state.selectedTask?.context_map) throw new Error("Missing map");
  state.selectedTask.context_map.graph.state = "stale";
  const projected = knowledgeData(state);
  expect(projected.nodes.map((node) => node.kind)).toEqual([
    "memory",
    "source",
  ]);
  expect(projected.edges.map((edge) => edge.relation)).toEqual([
    "source evidence",
  ]);
  delete state.selectedTask.context_map;
  expect(knowledgeData(state)).toEqual({ nodes: [], edges: [] });
});

test("real code edges and memory provenance remain distinct and render as text", async () => {
  const state = await populated();
  const graph = knowledgeData(state);
  expect(graph.nodes).toHaveLength(4);
  expect(graph.edges).toEqual([
    {
      source: "code:a",
      target: "code:b",
      relation: "calls",
      confidence: "INFERRED",
    },
    {
      source: "event:event-1",
      target: "memory:m1",
      relation: "source evidence",
      confidence: "EXTRACTED",
    },
  ]);
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  expect(serialize(view)).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(findAll(view, (node) => node.tagName === "IMG")).toHaveLength(0);
  expect(view.textContent).toContain("frozen at launch revision 3");
  expect(view.textContent).toContain("1 memory entries omitted");
});

test("search, type filtering, selection, relationships and zoom work without losing state", async () => {
  const state = await populated();
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  doc.root.append(view);
  find(view, "data-knowledge-list-node", "code:b").click();
  expect(state.knowledge?.selectedId).toBe("code:b");
  expect(
    find(view, "aria-label", "OVAL Knowledge details").textContent,
  ).toContain("src/b.ts");
  const initialBox = findAll(
    view,
    (node) => node.tagName === "SVG",
  )[0]?.getAttribute("viewBox");
  find(view, "aria-label", "Zoom in").click();
  expect(
    findAll(view, (node) => node.tagName === "SVG")[0]?.getAttribute("viewBox"),
  ).not.toBe(initialBox);
  const search = find(view, "aria-label", "Search knowledge graph");
  search.value = "protected";
  search.dispatch("input");
  expect(
    findAll(view, (node) => node.getAttribute("data-knowledge-node") !== null),
  ).toHaveLength(1);
  expect(state.knowledge?.query).toBe("protected");
  const refreshed = renderKnowledge(doc, state) as MiniElement;
  expect(find(refreshed, "aria-label", "Search knowledge graph").value).toBe(
    "protected",
  );
  search.value = "";
  search.dispatch("input");
  const type = find(view, "aria-label", "OVAL Knowledge type");
  type.value = "symbol";
  type.dispatch("change");
  expect(
    findAll(view, (node) => node.getAttribute("data-knowledge-node") !== null),
  ).toHaveLength(1);
  search.value = "no-matches";
  search.dispatch("input");
  expect(view.textContent).toContain("No matching knowledge");
});

async function callFixture() {
  const state = await populated();
  const graph = state.selectedTask?.context_map?.graph;
  if (!graph) throw new Error("Missing fixture graph");
  graph.typescript_files = 5;
  graph.nodes = ["parse", "save", "load", "app", "outside", "helper"].map(
    (label, index) => ({
      id: label,
      label,
      kind: "symbol",
      source_file: `src/${label}.ts`,
      line: index + 1,
    }),
  );
  graph.edges = [
    ["save", "parse"],
    ["load", "save"],
    ["app", "load"],
    ["outside", "app"],
    ["parse", "helper"],
    ["parse", "save"],
  ].map(([source = "", target = ""], index) => ({
    source,
    target,
    relation: "calls",
    confidence: "EXTRACTED",
    line: index + 11,
  }));
  return { state, graph };
}

test("edit impact follows incoming calls across filters, caps depth, and navigates cycles", async () => {
  const { state, graph } = await callFixture();
  graph.truncated = true;
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  doc.root.append(view);
  expect(view.textContent).toContain("partial index");
  expect(
    findAll(
      view,
      (node) => node.getAttribute("class")?.includes("caller-path") ?? false,
    ),
  ).toHaveLength(3);
  expect(view.textContent).toContain("frozen at launch revision 3");
  expect(
    findAll(
      view,
      (node) => node.getAttribute("class")?.includes(" affected") ?? false,
    ),
  ).toHaveLength(3);
  const search = find(view, "aria-label", "Search knowledge graph");
  search.value = "parse";
  search.dispatch("input");
  const impact = find(view, "aria-label", "Edit impact");
  expect(impact.textContent).toContain("1 direct · 2 indirect");
  expect(impact.textContent).toContain("src/save.ts:11");
  expect(impact.textContent).toContain("3 hops via load");
  expect(impact.textContent).not.toContain("outside");
  expect(impact.textContent).not.toContain("helper");
  find(impact, "data-caller", "code:load").click();
  expect(search.value).toBe("");
  expect(state.knowledge?.selectedId).toBe("code:load");
  expect(
    find(view, "aria-label", "OVAL Knowledge details").textContent,
  ).toContain("src/load.ts:3");
  expect(find(view, "aria-label", "Edit impact").textContent).toContain(
    "src/app.ts:13",
  );
});

test("rerenders preserve the selected function among same-file namesakes", async () => {
  const { state, graph } = await callFixture();
  graph.nodes.push({
    id: "shadow",
    label: "load",
    kind: "symbol",
    source_file: "src/load.ts",
    line: 42,
  });
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  find(view, "data-knowledge-list-node", "code:shadow").click();
  const rerendered = renderKnowledge(doc, state) as MiniElement;
  expect(
    find(rerendered, "aria-label", "OVAL Knowledge details").textContent,
  ).toContain("src/load.ts:42");
  expect(state.knowledge?.selectedId).toBe("code:shadow");
});

test("auto re-index is mounted and revision scoped, keeping a unique function across id shifts", async () => {
  const { state, graph } = await callFixture();
  const task = state.selectedTask;
  if (!task || !state.knowledge) throw new Error("Missing task");
  state.tasks = [{ ...task, revision: task.revision + 1 }];
  let refreshes = 0;
  state.onRefresh = () => {
    refreshes++;
  };
  const doc = new MiniDocument();
  const mount = () => {
    const view = renderKnowledge(doc, state) as MiniElement;
    Object.assign(find(view, "data-focus-key", "knowledge-refresh"), {
      isConnected: true,
    });
    return view;
  };
  renderKnowledge(doc, state);
  await Promise.resolve();
  expect(refreshes).toBe(0);
  const view = mount();
  await Promise.resolve();
  expect(refreshes).toBe(1);
  find(view, "data-knowledge-list-node", "code:load").click();
  delete state.knowledge.selectedId;
  graph.nodes = graph.nodes.map((n) => ({ ...n, id: `new-${n.id}` }));
  graph.edges = [];
  const refreshed = mount();
  await Promise.resolve();
  expect(refreshes).toBe(1);
  expect(state.knowledge).toMatchObject({ selectedId: "code:new-load" });
  expect(find(refreshed, "aria-label", "Edit impact").textContent).toContain(
    "No callers found",
  );
  find(refreshed, "data-focus-key", "knowledge-refresh").click();
  expect(refreshes).toBe(2);
  delete graph.typescript_files;
  expect(mount().textContent).not.toContain("Edit impact");
  graph.state = "stale";
  expect(mount().textContent).not.toContain("src/load.ts");
});

async function renameFixture() {
  const { state, graph } = await callFixture();
  delete graph.typescript_files;
  graph.python_files = 2;
  graph.javascript_files = 1;
  graph.go_files = 1;
  graph.nodes = graph.nodes.map((node) => ({
    ...node,
    source_file:
      node.label === "load"
        ? "load.js"
        : node.label === "app"
          ? "app.go"
          : node.label === "parse"
            ? "lib.py"
            : "use.py",
  }));
  graph.rename = {
    files: ["lib.py", "use.py", "load.js", "app.go"],
    sites: [
      { target: "parse", file: 0, line: 1, column: 5, kind: "definition" },
      { target: "parse", file: 1, line: 1, column: 17, kind: "import" },
      ...Array.from({ length: 36 }, (_, i) => ({
        target: "parse",
        file: 1,
        line: 2,
        column: i * 9 + 1,
        kind: "call" as const,
      })),
      { target: "load", file: 2, line: 3, column: 10, kind: "definition" },
      { target: "load", file: 2, line: 4, column: 12, kind: "shorthand" },
      { target: "app", file: 3, line: 4, column: 6, kind: "definition" },
    ],
  };
  return { state, graph };
}

test("multilingual rename lists all occurrences independent of caller edges, filters and display caps", async () => {
  const { state, graph } = await renameFixture();
  graph.truncated = true;
  const before = JSON.stringify(graph);
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  doc.root.append(view);
  expect(view.textContent).toContain("Local JavaScript, Python, Go · 4 files");
  const search = find(view, "aria-label", "Search knowledge graph");
  search.value = "parse";
  search.dispatch("input");
  expect(find(view, "aria-label", "Edit impact").textContent).toContain(
    "1 direct · 2 indirect",
  );
  const section = find(view, "class", "rename-preview");
  expect(section.textContent).toContain("38 locations in 2 files");
  expect(section.textContent).toContain("Partial index");
  const field = find(section, "id", "knowledge-rename");
  const form = find(section, "aria-label", "Rename preview");
  const submit = (value: string) => {
    field.value = value;
    field.dispatch("input");
    form.dispatch("submit");
  };
  for (const bad of ["parse", "def", "2nd", "$bad", "<img src=x>"]) {
    submit(bad);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(find(section, "class", "rename-results").textContent).toBe("");
  }
  section.setAttribute("open", "");
  section.dispatch("toggle");
  submit("read_file");
  expect(field.getAttribute("aria-invalid")).toBeNull();
  const results = find(view, "class", "rename-results");
  expect(findAll(results, (n) => n.tagName === "LI")).toHaveLength(38);
  expect(results.textContent).toContain("lib.py");
  expect(results.textContent).toContain("1:5 · definition");
  expect(results.textContent).toContain("use.py");
  expect(results.textContent).toContain("1:17 · import");
  expect(results.textContent).toContain("2:316 · call");
  expect(results.textContent).toContain("parse → read_file");
  expect(results.textContent).not.toContain("load.js");
  expect(JSON.stringify(graph)).toBe(before);
  const same = renderKnowledge(doc, state) as MiniElement;
  expect(find(same, "class", "rename-preview").attributes.has("open")).toBe(
    true,
  );
  expect(find(same, "id", "knowledge-rename").value).toBe("read_file");
  expect(same.textContent).toContain("parse → read_file");
  field.value = "changed";
  field.dispatch("input");
  expect(results.textContent).toBe("");
  graph.revision = "r2";
  const refreshed = renderKnowledge(doc, state) as MiniElement;
  expect(find(refreshed, "id", "knowledge-rename").value).toBe("");
});

test.skipIf(process.platform !== "linux")(
  "rename warns about definitions and imports in affected files even when search hides them",
  async () => {
    const { artifact } = await localCallGraph({
      cwd: resolve(
        import.meta.dir,
        "../../../packages/evaluation/fixtures/edit-benchmark/v1/tasks/multi-site-rename/before/src",
      ),
      workspace_id: "fixture",
      project_id: "project",
      task_id: "task",
      owner_id: "owner",
      revision: "r1",
      approvals: { read: true },
    });
    expect(artifact.complete).toBe(true);
    const { state, graph } = await callFixture();
    graph.nodes = artifact.nodes;
    graph.edges = artifact.edges;
    graph.rename = artifact.rename;
    graph.typescript_files = artifact.typescript_files;
    const before = JSON.stringify(graph);
    const preview = (from: string, to: string) => {
      const node = graph.nodes.find((n) => n.label === from);
      if (!node) throw new Error(`Missing ${from}`);
      state.knowledge = {
        query: from,
        kind: "symbol",
        selectedId: `code:${node.id}`,
      };
      const view = renderKnowledge(new MiniDocument(), state) as MiniElement;
      const input = find(view, "id", "knowledge-rename");
      input.value = to;
      input.dispatch("input");
      find(view, "aria-label", "Rename preview").dispatch("submit");
      expect(input.getAttribute("aria-invalid")).toBeNull();
      expect(view.textContent).toContain(`${from} → ${to}`);
      return find(view, "id", "knowledge-rename-status").textContent;
    };
    expect(preview("calcTotal", "isFreeShipping")).toContain(
      "definition at inventory.ts:16:17",
    );
    expect(preview("calcTotal", "renderReceipt")).toContain(
      "definition at report.ts:3:17",
    );
    expect(preview("renderReceipt", "calcTotal")).toContain(
      "import at report.ts:1:10",
    );
    expect(preview("isFreeShipping", "renderReceipt")).not.toContain(
      "collision",
    );
    expect(preview("calcTotal", "RenderReceipt")).not.toContain("collision");
    expect(preview("calcTotal", "ｒenderReceipt")).not.toContain("collision");
    expect(JSON.stringify(graph)).toBe(before);
  },
);

test("Python collision checks normalize both names without changing the preview spelling", async () => {
  const { state, graph } = await renameFixture();
  const other = graph.nodes.find((node) => node.id === "save");
  if (!other || !graph.rename) throw new Error("Missing symbol");
  other.label = "ｓave";
  graph.rename.sites.push({
    target: other.id,
    file: 1,
    line: 3,
    column: 5,
    kind: "definition",
  });
  const view = renderKnowledge(new MiniDocument(), state) as MiniElement;
  find(view, "data-knowledge-list-node", "code:parse").click();
  const input = find(view, "id", "knowledge-rename");
  const form = find(view, "aria-label", "Rename preview");
  input.value = "savｅ";
  input.dispatch("input");
  form.dispatch("submit");
  expect(view.textContent).toContain("definition at use.py:3:5");
  expect(view.textContent).toContain("parse → savｅ");
  input.value = "ｐarse";
  input.dispatch("input");
  form.dispatch("submit");
  expect(view.textContent).toContain("Choose a different name.");
});

test("collision warnings use file IDs, ignore calls, and clear on edit", async () => {
  const { state, graph } = await callFixture();
  graph.truncated = true;
  graph.rename = {
    files: ["src/load.ts", "src/load.ts"],
    sites: [
      { target: "load", file: 0, line: 3, column: 10, kind: "definition" },
      { target: "load", file: 0, line: 4, column: 12, kind: "shorthand" },
      { target: "app", file: 1, line: 1, column: 9, kind: "export" },
      { target: "app", file: 0, line: 6, column: 1, kind: "call" },
      { target: "save", file: 0, line: 7, column: 9, kind: "export" },
    ],
  };
  const view = renderKnowledge(new MiniDocument(), state) as MiniElement;
  find(view, "data-knowledge-list-node", "code:load").click();
  const input = find(view, "id", "knowledge-rename");
  const status = find(view, "id", "knowledge-rename-status");
  const form = find(view, "aria-label", "Rename preview");
  input.value = "save";
  input.dispatch("input");
  form.dispatch("submit");
  expect(status.textContent).toContain("Possible name collision: save");
  expect(status.textContent).toContain("export at src/load.ts:7:9");
  expect(view.textContent).toContain("Partial index");
  expect(view.textContent).toContain("load → load: save");
  input.value = "app";
  input.dispatch("input");
  expect(status.textContent).toBe("");
  form.dispatch("submit");
  expect(status.textContent).not.toContain("collision");
  expect(view.textContent).toContain("load → load: app");
});

test("JSX component rename rejects intrinsic tags, not ordinary lowercase JS function names", async () => {
  const { state, graph } = await renameFixture();
  const component = graph.nodes.find((node) => node.id === "load");
  if (!component || !graph.rename) throw new Error("Missing component");
  component.label = "Card";
  graph.rename.files.push("use.jsx");
  graph.rename.sites.push({
    target: "load",
    file: 4,
    line: 2,
    column: 10,
    kind: "jsx",
  });
  const view = renderKnowledge(new MiniDocument(), state) as MiniElement;
  find(view, "data-knowledge-list-node", "code:load").click();
  const input = find(view, "id", "knowledge-rename");
  const submit = (value: string) => {
    input.value = value;
    input.dispatch("input");
    find(view, "aria-label", "Rename preview").dispatch("submit");
  };
  submit("article");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(view.textContent).toContain("uppercase letter");
  expect(view.textContent).not.toContain("Card → article");
  submit("Article");
  expect(view.textContent).toContain("Card → Article");
  expect(view.textContent).toContain("2:10 · JSX tag");
  graph.rename.sites.pop();
  const normal = renderKnowledge(new MiniDocument(), state) as MiniElement;
  const next = find(normal, "id", "knowledge-rename");
  next.value = "article";
  next.dispatch("input");
  find(normal, "aria-label", "Rename preview").dispatch("submit");
  expect(normal.textContent).toContain("Card → article");
});

test("rename is symbol scoped, preserves object keys and is hidden without current local evidence", async () => {
  const { state, graph } = await renameFixture();
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  find(view, "data-knowledge-list-node", "code:load").click();
  const input = find(view, "id", "knowledge-rename");
  input.value = "$fetch";
  input.dispatch("input");
  find(view, "aria-label", "Rename preview").dispatch("submit");
  expect(view.textContent).toContain("load → load: $fetch");
  find(view, "data-knowledge-list-node", "code:app").click();
  const go = find(view, "id", "knowledge-rename");
  expect(go.value).toBe("");
  go.value = "func";
  go.dispatch("input");
  find(view, "aria-label", "Rename preview").dispatch("submit");
  expect(go.getAttribute("aria-invalid")).toBe("true");
  expect(view.textContent).not.toContain("$fetch");
  find(view, "data-knowledge-list-node", "memory:m1").click();
  expect(view.textContent).not.toContain("Rename preview");
  find(view, "data-knowledge-list-node", "code:parse").click();
  graph.state = "stale";
  expect(renderKnowledge(doc, state).textContent).not.toContain(
    "Rename preview",
  );
  graph.state = "ready";
  delete graph.rename;
  expect(renderKnowledge(doc, state).textContent).not.toContain(
    "Rename preview",
  );
});

test("knowledge navigation and session selection stay in the knowledge section", async () => {
  const data = await loadFixtureData();
  const doc = new MiniDocument();
  const controller = createController(fakeBridge(data), doc, doc.root);
  await controller.load();
  find(doc.root, "data-page", "knowledge").click();
  const select = find(doc.root, "aria-label", "OVAL Knowledge outpost");
  const next = data.tasks.find((task) => task.task_id !== select.value);
  if (!next) throw new Error("Expected another fixture session");
  select.value = next.task_id;
  select.dispatch("change");
  expect(doc.root.textContent).toContain("Loading selected outpost…");
  expect(find(doc.root, "aria-label", "OVAL Knowledge outpost").value).toBe(
    next.task_id,
  );
  expect(findAll(doc.root, (node) => node.tagName === "SVG")).toHaveLength(0);
  await controller.settled();
  expect(doc.root.textContent).not.toContain("Loading selected outpost…");
  expect(
    find(doc.root, "data-page", "knowledge").getAttribute("aria-pressed"),
  ).toBe("true");
  expect(find(doc.root, "aria-label", "OVAL Knowledge outpost").value).toBe(
    next.task_id,
  );
  controller.dispose();
  const shell = renderShell(doc, {
    tasks: [],
    events: [],
    artifacts: [],
    page: "knowledge",
    inspectorOpen: true,
  }) as MiniElement;
  expect(shell.getAttribute("class")).toContain("inspector-hidden");
});

test("pending session selection immediately hides the previous graph and memory provenance", async () => {
  const state = await populated();
  state.knowledge = {
    query: "",
    kind: "all",
    pendingTaskId: "another-session",
  };
  expect(knowledgeData(state)).toEqual({ nodes: [], edges: [] });
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  expect(view.getAttribute("aria-busy")).toBe("true");
  expect(view.textContent).toContain("Loading selected outpost…");
  expect(view.textContent).not.toContain("Run the protected checks");
  expect(view.textContent).not.toContain("frozen at launch revision");
  expect(findAll(view, (node) => node.tagName === "SVG")).toHaveLength(0);
});

test("Knowledge keeps older workbenches usable without a context projection", async () => {
  const delegate = fakeBridge(await loadFixtureData());
  const attempts: Parameters<ShellBridge["tasks.inspect"]>[0][] = [];
  const bridge: ShellBridge = {
    ...delegate,
    "tasks.inspect": async (params) => {
      attempts.push(params);
      return params.include_context_map
        ? bridgeFailure("protocol")
        : delegate["tasks.inspect"](params);
    },
  };
  const doc = new MiniDocument();
  const controller = createController(bridge, doc, doc.root);
  try {
    await controller.load();
    find(doc.root, "data-page", "knowledge").click();
    const select = find(doc.root, "aria-label", "OVAL Knowledge outpost");
    select.value = "fixture-pending";
    select.dispatch("change");
    await controller.settled();
    expect(
      attempts.filter(({ task_id }) => task_id === "fixture-pending"),
    ).toEqual([
      { task_id: "fixture-pending", include_context_map: true },
      { task_id: "fixture-pending" },
    ]);
    expect(doc.root.textContent).not.toContain("invalid response");
    expect(findAll(doc.root, (node) => node.tagName === "SVG")).toHaveLength(0);
  } finally {
    controller.dispose();
  }
});
