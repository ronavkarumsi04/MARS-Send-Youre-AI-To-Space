import { chmod, mkdir, realpath } from "node:fs/promises";
import { join, win32 } from "node:path";
import { ensurePrivateStateDirectory } from "@mars/contracts/private-state";
import { isSafeDockerWorkspacePath } from "../../../../packages/workspaces/src/docker-host";

const safeMountPath = /^[A-Za-z0-9._/-]+$/;

export async function verificationStateRoot(
  state: string,
  home: string,
  platform: string = process.platform,
) {
  const windows = platform === "win32";
  const safe = (path: string) =>
    windows
      ? isSafeDockerWorkspacePath(path, platform)
      : safeMountPath.test(path);
  if (safe(state)) return { state };
  const fallback = (windows ? win32.join : join)(
    home,
    ".mars",
    "desktop-workbench",
  );
  if (safe(fallback)) {
    try {
      if (windows) {
        if (!(await ensurePrivateStateDirectory(fallback))) throw new Error();
      } else {
        await mkdir(fallback, { recursive: true, mode: 0o700 });
        await chmod(fallback, 0o700);
      }
      const canonical = await realpath(fallback);
      if (safe(canonical)) return { state: canonical };
    } catch {
      // Keep the project usable without command execution.
    }
  }
  return {
    state,
    reason: windows
      ? "Verification needs a private workspace path on a local drive without special characters. Choose a home directory that meets these requirements and restart MARS."
      : "Verification needs a private workspace path without spaces or special characters. Choose a home directory without these characters and restart MARS.",
  };
}
