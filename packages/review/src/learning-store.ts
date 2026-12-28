import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactData } from "@mars/contracts";
import { withDirectoryLock } from "@mars/skills";

export class LearningStore<T> {
  private readonly path: string;
  constructor(
    private readonly root: string,
    filename: string,
    private readonly empty: () => T,
  ) {
    this.path = join(root, filename);
  }

  async read(): Promise<T> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return this.empty();
    }
  }

  async update<R>(mutate: (state: T) => R): Promise<R> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    return withDirectoryLock(this.root, async () => {
      const state = await this.read();
      const result = mutate(state);
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(redactData(state)), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, this.path);
      } finally {
        await rm(temporary, { force: true });
      }
      return result;
    });
  }
}
