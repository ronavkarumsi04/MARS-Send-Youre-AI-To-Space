import { isDeepStrictEqual } from "node:util";
import { applyPatch } from "../packages/codex-tools/src";

const counts = {
  edits: { trials: 0, failures: 0 },
  rejections: { trials: 0, failures: 0 },
};

async function trial(
  original: string,
  body: string,
  expected: string | null,
  failRemove = false,
) {
  const files = new Map([["src", original]]);
  const result = await applyPatch(`*** Begin Patch\n${body}\n*** End Patch`, {
    async read(path) {
      return files.get(path) ?? null;
    },
    async exists(path) {
      return files.has(path) ? "file" : null;
    },
    async write(path, text) {
      files.set(path, text);
    },
    async remove(path) {
      if (failRemove && path === "src")
        throw new Error("simulated I/O failure");
      if (!files.delete(path)) throw new Error("missing file");
    },
  });
  const count = expected === null ? counts.rejections : counts.edits;
  count.trials++;
  if (
    result.ok !== (expected !== null) ||
    !isDeepStrictEqual(files, new Map([["src", expected ?? original]]))
  )
    count.failures++;
}

for (const eol of ["\n", "\r\n", "\r"]) {
  for (const gap of ["  ", "\t", " \t ", "\u00a0 "]) {
    for (const name of ["count", "价格", "total_3"]) {
      const before = `let ${name} = 1;`;
      const after = `let ${name} = 2;`;
      const spaced = `let${gap}${name} = 1;`;
      const header = `//${gap}${name}`;
      const update = "*** Update File: src\n@@";
      const replace = `-${before}\n+${after}`;
      const lines = (...items: string[]) => items.join(eol) + eol;
      const patch = `${update}\n${replace}`;
      await trial(lines(before), patch, lines(after));
      await trial(lines(gap + before + gap), patch, lines(after));
      await trial(lines(spaced), patch, lines(after));
      await trial(
        lines(header, before),
        `${update}\n // ${name}\n${replace}`,
        lines(header, after),
      );
      await trial(
        lines(header, before),
        `${update} // ${name}\n${replace}`,
        lines(header, after),
      );
      await trial(
        lines(before, spaced),
        `${patch}\n*** End of File`,
        lines(before, after),
      );
      await trial(lines(spaced, before), patch, lines(spaced, after));
      await trial(lines(before), `${patch}\n*** Delete File: missing`, null);
      await trial(
        lines(before),
        `*** Update File: src\n*** Move to: dst\n@@\n${replace}`,
        null,
        true,
      );
      await trial(lines(after), patch, null);
      await trial(
        lines(gap + before, `${before}${gap}x`, gap + before),
        patch,
        null,
      );
      await trial(
        lines(`print("${name}${gap}item")`),
        `${update}\n-print("${name} item")\n+changed`,
        null,
      );
    }
  }
}
for (const [kind, { failures, trials }] of Object.entries(counts)) {
  console.log(
    `${kind}: ${failures}/${trials} failures (${((100 * failures) / trials).toFixed(1)}%)`,
  );
}
if (counts.edits.failures || counts.rejections.failures) process.exitCode = 1;
