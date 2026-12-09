import { execFile } from "node:child_process";
import { VERIFICATION_SANDBOX_SETUP } from "@mars/contracts";
import type { LocalConnection } from "@mars/contracts/connection-file";
import { type Bridge, createBridge } from "./bridge";
import { dockerHelperPath } from "./docker-path";
import { ResultSchema } from "./protocol";
import { createLoopbackTransport } from "./transport";

export type DockerImageCandidate = {
  reference: string;
  localReference?: string;
};

export function dockerImageInspector(
  executable: string | undefined,
  dockerHost: string | undefined,
) {
  return (reference: string, localReference: string) =>
    new Promise<boolean>((resolve) => {
      if (!executable) return resolve(false);
      execFile(
        executable,
        ["image", "inspect", "--format={{json .RepoDigests}}", reference],
        {
          env: {
            PATH: "/usr/bin:/bin",
            HOME: "/nonexistent",
            ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}),
          },
          timeout: 5_000,
        },
        (error, stdout) => {
          if (error) return resolve(false);
          try {
            const digests: unknown = JSON.parse(stdout);
            resolve(Array.isArray(digests) && digests.includes(localReference));
          } catch {
            resolve(false);
          }
        },
      );
    });
}

export async function findInstalledDockerImage(
  images: readonly DockerImageCandidate[],
  inspect: ReturnType<typeof dockerImageInspector>,
) {
  for (const { reference, localReference = reference } of images) {
    if (await inspect(reference, localReference)) return localReference;
  }
  return undefined;
}

export function dockerPullOptions(
  executable: string,
  dockerHost: string | undefined,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const defaultHost =
    process.platform === "win32"
      ? "npipe:////./pipe/docker_engine"
      : "unix:///var/run/docker.sock";
  return {
    args: ["--host", dockerHost ?? defaultHost],
    env: {
      PATH: dockerHelperPath(executable, env.PATH),
      HOME: home,
      ...(env.DOCKER_CONFIG ? { DOCKER_CONFIG: env.DOCKER_CONFIG } : {}),
    },
  };
}

export async function ensureDockerImage(
  images: readonly DockerImageCandidate[],
  inspect: ReturnType<typeof dockerImageInspector>,
  pull: (reference: string) => Promise<boolean>,
  confirmPull: () => Promise<boolean>,
) {
  if (await findInstalledDockerImage(images, inspect)) return "present";
  if (!(await confirmPull())) return "cancelled";
  for (const { reference } of images) {
    if (await pull(reference)) return "downloaded";
  }
  return "failed";
}

export function sandboxStatusBridge(connection: LocalConnection) {
  return createBridge({
    transport: createLoopbackTransport(connection),
    connectionScope: connection.scope,
  });
}

export async function sandboxRefreshState(
  bridge: Bridge,
  dockerChanged = false,
) {
  const description = await bridge.call("workbench.describe", {});
  if (!description.ok) return "unknown";
  const parsed = ResultSchema["workbench.describe"].safeParse(
    description.result,
  );
  if (!parsed.success) return "unknown";
  const readiness = parsed.data.verification_readiness;
  if (readiness?.status === "ready" && !dockerChanged) return "ready";
  if (
    readiness?.status !== "ready" &&
    readiness?.setup !== VERIFICATION_SANDBOX_SETUP
  )
    return "unavailable";
  const tasks = await bridge.call("tasks.list", {});
  if (!tasks.ok) return "unknown";
  const listed = ResultSchema["tasks.list"].safeParse(tasks.result);
  if (!listed.success) return "unknown";
  return listed.data.some(({ status }) => status === "running")
    ? "busy"
    : "idle";
}
