import { lstat, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;
const links: { path: string; target: string }[] = await Bun.file(
  join(root, "junctions.json"),
).json();

for (const link of links) {
  const path = join(root, link.path);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isSymbolicLink()) await rm(path);
  if (process.argv[2] !== "--remove")
    await symlink(join(root, link.target), path, "junction");
}
