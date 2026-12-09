import {
  type LocalConnection,
  loadConnectionFile,
} from "@mars/contracts/connection-file";

export type { LocalConnection } from "@mars/contracts/connection-file";

/** Reads `connection.json` with the shared strict reader, throwing on rejection. */
export async function readConnectionFileOrThrow(
  path: string,
): Promise<LocalConnection> {
  const result = await loadConnectionFile(path);
  if (!result.ok) throw new Error(`${result.reason} (${path})`);
  return result.connection;
}
