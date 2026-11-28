import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  IDE_MAX_FILE_BYTES,
  IDE_MAX_OUTPUT_BYTES,
  type IdeApi,
  type IdeChange,
  type IdeMatch,
  type IdeResult,
} from "../shared/ide";

const scope = { workspace: z.string().regex(/^[a-f0-9]{64}$/) };
const path = z.string().max(4096);
const Request = z.discriminatedUnion("action", [
  z.object({ action: z.literal("workspace") }).strict(),
  z.object({ action: z.literal("list"), ...scope, path }).strict(),
  z.object({ action: z.literal("read"), ...scope, path }).strict(),
  z
    .object({
      action: z.literal("save"),
      ...scope,
      path,
      text: z.string().max(IDE_MAX_FILE_BYTES),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("find"),
      ...scope,
      query: z.string().min(1).max(200),
      contents: z.boolean(),
    })
    .strict(),
  z.object({ action: z.literal("changes"), ...scope }).strict(),
  z.object({ action: z.literal("diff"), ...scope, path }).strict(),
  z
    .object({
      action: z.literal("run"),
      ...scope,
      command: z.string().trim().min(1).max(4096),
    })
    .strict(),
  z.object({ action: z.literal("stop"), ...scope }).strict(),
  z
    .object({
      action: z.literal("copy"),
      ...scope,
      text: z.string().max(IDE_MAX_FILE_BYTES),
    })
    .strict(),
]);

const ignored = new Set([
  ".git",
  "node_modules",
  ".venv",
  "__pycache__",
  "dist",
  "build",
  ".next",
]);
const digest = (text: string | Uint8Array) =>
  createHash("sha256").update(text).digest("hex");
const failure = (error: string): IdeResult => ({ ok: false, error });

type Context = { root: string; signal?: AbortSignal };
type ProcessResult = {
  output: string;
  exitCode: number | null;
  stopped: boolean;
};

/** Local source-project access only; never accepts a root path from the renderer. */
export function createIde(options: {
  context(): Context | undefined;
  confirmCommand(command: string, label: string): Promise<boolean>;
  copy(text: string): void;
}): IdeApi & { call(payload: unknown): Promise<IdeResult>; dispose(): void } {
  let running: { workspace: string; stop(): void } | undefined;
  let commandPending = false;
  let disposed = false;
  let writes = Promise.resolve();

  async function current() {
    const context = options.context();
    if (!context || context.signal?.aborted || disposed)
      throw new Error(
        "Open a local project from the Project menu to use the IDE.",
      );
    const root = await realpath(context.root);
    if (!(await lstat(root)).isDirectory())
      throw new Error("The project folder is unavailable.");
    const id = digest(root);
    const assertCurrent = () => {
      const latest = options.context();
      if (
        disposed ||
        context.signal?.aborted ||
        !latest ||
        latest.root !== context.root ||
        latest.signal?.aborted
      )
        throw new Error(
          "The project changed. Refresh the IDE before continuing.",
        );
    };
    assertCurrent();
    return { root, id, signal: context.signal, assertCurrent };
  }

  async function safePath(root: string, input: string, directory = false) {
    if (
      input.includes("\0") ||
      input.includes("\\") ||
      isAbsolute(input) ||
      input.split("/").some((part) => part === ".." || part === ".git")
    )
      throw new Error("That path is outside the editable project.");
    const target = resolve(root, input || ".");
    if (target !== root && !target.startsWith(root + sep))
      throw new Error("That path is outside the editable project.");
    let walked = root;
    for (const part of relative(root, target).split(sep).filter(Boolean)) {
      walked = join(walked, part);
      if ((await lstat(walked)).isSymbolicLink())
        throw new Error("Symbolic links cannot be opened in the IDE.");
    }
    const canonical = await realpath(target);
    if (canonical !== root && !canonical.startsWith(root + sep))
      throw new Error("That path is outside the editable project.");
    if (!directory && target === root) throw new Error("Choose a text file.");
    return target;
  }

  async function read(root: string, input: string) {
    const target = await safePath(root, input);
    const handle = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1)
        throw new Error("Only regular, non-linked text files can be opened.");
      if (info.size > IDE_MAX_FILE_BYTES)
        throw new Error("This file exceeds the 512 KB editor limit.");
      const buffer = Buffer.alloc(IDE_MAX_FILE_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > IDE_MAX_FILE_BYTES)
        throw new Error("This file exceeds the 512 KB editor limit.");
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) throw new Error("Binary files cannot be edited.");
      let text: string;
      try {
        text = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        throw new Error("Only UTF-8 text files can be edited.");
      }
      return { path: input, text, hash: digest(bytes) };
    } finally {
      await handle.close();
    }
  }

  function processRun(
    executable: string,
    args: string[],
    context: Awaited<ReturnType<typeof current>>,
    interactive: boolean,
  ): Promise<ProcessResult> {
    return new Promise((accept) => {
      let output = Buffer.alloc(0);
      let stopped = false;
      let done = false;
      const child = spawn(executable, args, {
        cwd: context.root,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          USERPROFILE: process.env.USERPROFILE,
          SystemRoot: process.env.SystemRoot,
          TMPDIR: process.env.TMPDIR,
          TEMP: process.env.TEMP,
          LANG: "C.UTF-8",
          TERM: "dumb",
          NO_COLOR: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          GIT_OPTIONAL_LOCKS: "0",
        },
      });
      const stop = () => {
        if (done) return;
        stopped = true;
        try {
          if (process.platform !== "win32" && child.pid)
            process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* The process may already have exited. */
        }
      };
      if (interactive) running = { workspace: context.id, stop };
      const timer = setTimeout(stop, interactive ? 30_000 : 10_000);
      context.signal?.addEventListener("abort", stop, { once: true });
      const collect = (chunk: Buffer) => {
        const remaining = IDE_MAX_OUTPUT_BYTES - output.byteLength;
        output = Buffer.concat([
          output,
          chunk.subarray(0, Math.max(remaining, 0)),
        ]);
        if (chunk.length > remaining) stop();
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      const finish = (exitCode: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        context.signal?.removeEventListener("abort", stop);
        if (interactive) running = undefined;
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip ANSI terminal formatting before display.
        const plain = output
          .toString("utf8")
          .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
        accept({
          output: plain,
          exitCode,
          stopped,
        });
      };
      child.on("error", () => {
        collect(Buffer.from("The command could not be started.\n"));
        finish(null);
      });
      child.on("close", finish);
      if (context.signal?.aborted) stop();
    });
  }

  const git = (args: string[], context: Awaited<ReturnType<typeof current>>) =>
    processRun(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...args],
      context,
      false,
    );

  async function call(payload: unknown): Promise<IdeResult> {
    const parsed = Request.safeParse(payload);
    if (!parsed.success) return failure("Invalid IDE request.");
    const request = parsed.data;
    try {
      const context = await current();
      const { root, id, assertCurrent } = context;
      if (request.action === "workspace")
        return {
          ok: true,
          kind: "workspace",
          workspace: { id, label: basename(root) || root },
        };
      if (request.workspace !== id)
        return failure(
          "The project changed. Refresh the IDE before continuing.",
        );
      switch (request.action) {
        case "list": {
          const directory = await safePath(root, request.path, true);
          const entries = (await readdir(directory, { withFileTypes: true }))
            .filter(
              (entry) =>
                !entry.isSymbolicLink() &&
                !ignored.has(entry.name) &&
                (entry.isDirectory() || entry.isFile()),
            )
            .sort(
              (a, b) =>
                Number(b.isDirectory()) - Number(a.isDirectory()) ||
                a.name.localeCompare(b.name),
            );
          assertCurrent();
          return {
            ok: true,
            kind: "list",
            capped: entries.length > 2000,
            entries: entries.slice(0, 2000).map((entry) => ({
              name: entry.name,
              path: [request.path, entry.name].filter(Boolean).join("/"),
              directory: entry.isDirectory(),
            })),
          };
        }
        case "read": {
          const file = await read(root, request.path);
          assertCurrent();
          return { ok: true, kind: "file", file };
        }
        case "save": {
          let result: IdeResult = failure("Could not save this file.");
          const save = async () => {
            assertCurrent();
            const target = await safePath(root, request.path);
            const bytes = Buffer.from(request.text, "utf8");
            if (
              bytes.length > IDE_MAX_FILE_BYTES ||
              request.text.includes("\0")
            )
              throw new Error("Save requires a UTF-8 text file under 512 KB.");
            const handle = await open(
              target,
              constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            );
            try {
              const info = await handle.stat();
              if (
                !info.isFile() ||
                info.nlink !== 1 ||
                info.size > IDE_MAX_FILE_BYTES
              )
                throw new Error("This file cannot be safely edited.");
              const previous = await handle.readFile();
              if (digest(previous) !== request.hash)
                throw new Error(
                  "This file changed on disk. Copy your edits, then close and reopen the file before saving.",
                );
              assertCurrent();
              await handle.write(bytes, 0, bytes.length, 0);
              await handle.truncate(bytes.length);
              await handle.sync();
              result = {
                ok: true,
                kind: "file",
                file: {
                  path: request.path,
                  text: request.text,
                  hash: digest(bytes),
                },
              };
            } finally {
              await handle.close();
            }
          };
          const pending = writes.then(save);
          writes = pending.catch(() => {});
          await pending;
          return result;
        }
        case "find": {
          const matches: IdeMatch[] = [];
          const queue = [""];
          const needle = request.query.toLocaleLowerCase();
          let visited = 0;
          let scanned = 0;
          let capped = false;
          while (
            queue.length &&
            matches.length < 100 &&
            visited < 10_000 &&
            scanned < 8 * 1024 * 1024
          ) {
            const directory = queue.shift() ?? "";
            const entries = await readdir(
              await safePath(root, directory, true),
              { withFileTypes: true },
            ).catch(() => []);
            for (const entry of entries) {
              assertCurrent();
              if (++visited > 10_000) {
                capped = true;
                break;
              }
              if (entry.isSymbolicLink() || ignored.has(entry.name)) continue;
              const filePath = [directory, entry.name]
                .filter(Boolean)
                .join("/");
              if (entry.isDirectory()) {
                queue.push(filePath);
                continue;
              }
              if (!entry.isFile()) continue;
              if (!request.contents) {
                if (filePath.toLocaleLowerCase().includes(needle))
                  matches.push({ path: filePath, line: 1, text: "" });
              } else {
                try {
                  const file = await read(root, filePath);
                  scanned += Buffer.byteLength(file.text);
                  const lines = file.text.split(/\r?\n/);
                  for (
                    let index = 0;
                    index < lines.length && matches.length < 100;
                    index++
                  ) {
                    const line = lines[index] ?? "";
                    if (line.toLocaleLowerCase().includes(needle))
                      matches.push({
                        path: filePath,
                        line: index + 1,
                        text: line.slice(0, 300),
                      });
                  }
                } catch {
                  /* Skip files that cannot be displayed as editable text. */
                }
              }
              if (matches.length >= 100 || scanned >= 8 * 1024 * 1024) {
                capped = true;
                break;
              }
            }
          }
          assertCurrent();
          return {
            ok: true,
            kind: "find",
            matches,
            capped: capped || queue.length > 0,
          };
        }
        case "changes": {
          const status = await git(
            [
              "status",
              "--porcelain=v1",
              "-z",
              "--untracked-files=normal",
              "--",
              ".",
            ],
            context,
          );
          if (status.exitCode !== 0 || status.stopped)
            return failure("Git changes are unavailable for this project.");
          const records = status.output.split("\0");
          const changes: IdeChange[] = [];
          for (let index = 0; index < records.length; index++) {
            const record = records[index];
            if (!record) continue;
            changes.push({ status: record.slice(0, 2), path: record.slice(3) });
            if (/R|C/.test(record.slice(0, 2))) index++;
          }
          const branch = await git(
            ["symbolic-ref", "--short", "-q", "HEAD"],
            context,
          );
          assertCurrent();
          return {
            ok: true,
            kind: "changes",
            branch:
              branch.exitCode === 0 ? branch.output.trim() : "Detached HEAD",
            changes,
          };
        }
        case "diff": {
          // Deleted files cannot be resolved, but their lexical path must still stay in scope.
          if (
            !request.path ||
            request.path.includes("\\") ||
            isAbsolute(request.path) ||
            request.path
              .split("/")
              .some((part) => part === ".." || part === ".git")
          )
            throw new Error("Invalid diff path.");
          let diff = await git(
            [
              "diff",
              "--no-ext-diff",
              "--no-textconv",
              "HEAD",
              "--",
              request.path,
            ],
            context,
          );
          if (diff.exitCode !== 0)
            diff = await git(
              ["diff", "--no-ext-diff", "--no-textconv", "--", request.path],
              context,
            );
          if (diff.stopped)
            return failure("This diff exceeds the command or output limit.");
          assertCurrent();
          if (diff.output) return { ok: true, kind: "diff", text: diff.output };
          const file = await read(root, request.path);
          return {
            ok: true,
            kind: "diff",
            text: `--- /dev/null\n+++ ${request.path}\n${file.text
              .split("\n")
              .map((line) => `+${line}`)
              .join("\n")}`,
          };
        }
        case "run": {
          if (running || commandPending)
            return failure(
              "A command is already running or awaiting confirmation.",
            );
          commandPending = true;
          try {
            if (
              !(await options.confirmCommand(request.command, basename(root)))
            )
              return failure("Command cancelled. Nothing was run.");
            assertCurrent();
            const windows = process.platform === "win32";
            const command = await processRun(
              windows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh",
              windows
                ? ["/d", "/s", "/c", request.command]
                : ["-c", request.command],
              context,
              true,
            );
            assertCurrent();
            return { ok: true, kind: "run", ...command };
          } finally {
            commandPending = false;
          }
        }
        case "stop":
          if (running?.workspace === id) running.stop();
          return { ok: true, kind: "done" };
        case "copy":
          assertCurrent();
          options.copy(request.text);
          return { ok: true, kind: "done" };
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "IDE request failed.";
      // OS errors contain local absolute paths; only surface our own actionable messages.
      return failure(
        /^(?:E[A-Z]+:|The operation was aborted)/.test(message)
          ? "The file or project is no longer available. Refresh and try again."
          : message,
      );
    }
  }
  return {
    call,
    dispose() {
      disposed = true;
      running?.stop();
    },
  };
}
