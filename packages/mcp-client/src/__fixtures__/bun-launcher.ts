import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Exercise real packaging and stdio without copying and re-hashing the
// entire Bun binary on every probe. The migration suite pins Bun itself.
export async function writeBunLauncher(dir: string) {
  const path = join(dir, "launch-bun");
  await writeFile(
    path,
    `#!/bin/sh
exec ${Bun.$.escape(process.execPath)} "$@"
`,
    { mode: 0o700, flag: "wx" },
  );
  return path;
}
