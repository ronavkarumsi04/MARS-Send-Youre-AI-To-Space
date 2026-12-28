import {
  DEFAULT_REPOSITORY_MAP_LIMITS,
  inventoryCallSources,
} from "@mars/context";
import { CallIndex, callSource } from "./call-index";
import type { GraphBinding } from "./service";
import { indexScripts } from "./typescript-calls";

const limits = {
  ...DEFAULT_REPOSITORY_MAP_LIMITS,
  maxFiles: 80,
  maxFileBytes: 128 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxDirectoryEntries: 5_000,
  timeoutMs: 3_000,
};

export function typeScriptCallGraph(binding: GraphBinding) {
  return localCallGraph(binding, "typescript");
}

/** Display only. Never persist this as a Graphify artifact or use it as prompt context. */
export async function localCallGraph(
  binding: GraphBinding,
  mode: "typescript" | "calls" = "calls",
) {
  if (!binding.approvals?.read) throw new Error("Read approval required");
  const started = performance.now();
  const check = () => {
    if (performance.now() - started > limits.timeoutMs)
      throw new Error("Code graph time limit");
  };
  const inventory = await inventoryCallSources(
    binding.cwd,
    limits,
    check,
    mode,
  );
  const graph = new CallIndex(inventory.complete, check);
  const files = inventory.files.map(callSource);
  const scripts = files.filter((file) => /\.[mc]?[jt]sx?$/.test(file.path));
  const ts = scripts.filter((file) => /\.[mc]?tsx?$/.test(file.path)).length;
  const python = files.filter((file) => file.path.endsWith(".py"));
  const go = files.filter((file) => file.path.endsWith(".go"));
  if (scripts.length) await indexScripts(scripts, graph);
  if (python.length) {
    const { indexPython } = await import("./python-calls");
    indexPython(python, graph);
  }
  if (go.length) {
    const { indexGo } = await import("./go-calls");
    indexGo(go, graph);
  }
  check();
  return {
    status: "ready" as const,
    artifact: {
      workspace: {
        workspace_id: binding.workspace_id,
        revision: binding.revision,
      },
      nodes: graph.nodes,
      edges: graph.edges,
      complete: graph.complete,
      typescript_files: ts,
      javascript_files: scripts.length - ts,
      python_files: python.length,
      go_files: go.length,
      rename: graph.rename,
    },
  };
}
