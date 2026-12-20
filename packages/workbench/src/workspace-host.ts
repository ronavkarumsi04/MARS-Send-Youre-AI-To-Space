import {
  type LocalWorkspaceProvider,
  WorkspaceNotFoundError,
} from "@mars/workspaces";
import type { RemoteWorkspaceProvider } from "@mars/workspaces-remote";
import type { WorkspaceHost } from "./host";

export function workspaceHost(
  provider: LocalWorkspaceProvider | RemoteWorkspaceProvider,
  canExecute: boolean,
): WorkspaceHost {
  return {
    prepare: provider.prepare.bind(provider),
    read: provider.read.bind(provider),
    patch: {
      inspect: provider.inspect.bind(provider),
      commitPatch: provider.commitPatch.bind(provider),
    },
    write: provider.write.bind(provider),
    remove: provider.remove.bind(provider),
    execute: provider.execute.bind(provider),
    checkpoint: provider.checkpoint.bind(provider),
    restore: provider.restore.bind(provider),
    collect: provider.collect.bind(provider),
    stop: provider.stop.bind(provider),
    diff: provider.diff.bind(provider),
    ...(canExecute ? { runCheck: provider.runCheck.bind(provider) } : {}),
    exportPatch: provider.exportPatch.bind(provider),
    ...("search" in provider ? { search: provider.search.bind(provider) } : {}),
    cwd: provider.workspacePath.bind(provider),
    async reopen(context, taskId) {
      const workspace = await provider.discover(context, taskId);
      if (!workspace) throw new WorkspaceNotFoundError();
      return workspace;
    },
  };
}
