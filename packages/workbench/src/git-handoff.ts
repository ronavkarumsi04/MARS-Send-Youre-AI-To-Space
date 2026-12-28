import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type {
  GitAttribution,
  GitHandoffParams,
  GitHandoffResult,
} from "./protocol";

export const DEFAULT_GIT_ATTRIBUTION: GitAttribution = "user_and_mars";
export const MARS_GIT_AUTHOR_NAME = "MARS";
export const MARS_GIT_AUTHOR_EMAIL = "mars@eulersmars.com";
export const MARS_CO_AUTHOR_TRAILER = `Co-Authored-By: ${MARS_GIT_AUTHOR_NAME} <${MARS_GIT_AUTHOR_EMAIL}>`;

const exec = promisify(execFile);
const title = "Apply MARS verified patch";

function githubRepo(remote: string) {
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
    remote,
  )?.[1];
}

export function createGitHandoff(source: string) {
  return async (
    action: GitHandoffParams["action"],
    verifiedPatch: () => Promise<Uint8Array | null>,
    attribution: GitAttribution = DEFAULT_GIT_ATTRIBUTION,
  ): Promise<GitHandoffResult> => {
    const blocked = (reason: string) => ({
      status: "blocked" as const,
      reason,
    });
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !key.toUpperCase().startsWith("GIT_"),
        ),
      ),
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GCM_INTERACTIVE: "never",
      GH_PROMPT_DISABLED: "1",
    };
    let gitDir: string | undefined;
    const git = async (
      args: string[],
      index?: string,
      worktree?: string,
      preserveOutput = false,
      maxBuffer = 1024 * 1024,
    ) => {
      const { stdout } = await exec(
        "git",
        ["-c", "core.fsmonitor=false", ...args],
        {
          cwd: worktree ?? source,
          env: {
            ...env,
            ...(args[0] === "commit-tree" && attribution === "mars_only"
              ? {
                  GIT_AUTHOR_NAME: MARS_GIT_AUTHOR_NAME,
                  GIT_AUTHOR_EMAIL: MARS_GIT_AUTHOR_EMAIL,
                  GIT_COMMITTER_NAME: MARS_GIT_AUTHOR_NAME,
                  GIT_COMMITTER_EMAIL: MARS_GIT_AUTHOR_EMAIL,
                }
              : {}),
            ...(index ? { GIT_INDEX_FILE: index } : {}),
            ...(worktree ? { GIT_DIR: gitDir, GIT_WORK_TREE: worktree } : {}),
          },
          timeout: 10_000,
          maxBuffer,
        },
      );
      return preserveOutput ? stdout : stdout.trim();
    };
    const head = () => git(["rev-parse", "--verify", "HEAD"]);
    const headRef = () =>
      git(["symbolic-ref", "--quiet", "HEAD"]).catch((error) => {
        if (error.code === 1) return null;
        throw error;
      });
    let filterOverrides: string[] = [];
    const configEntries = async () => {
      const config = await git([
        "config",
        "--null",
        "--show-scope",
        "--name-only",
        "--list",
      ]);
      const fields = config.split("\0");
      const entries: { scope: string; key: string }[] = [];
      for (let i = 0; i + 1 < fields.length; i += 2)
        entries.push({ scope: fields[i] ?? "", key: fields[i + 1] ?? "" });
      return entries;
    };
    const unsafeWorktree = async () => {
      const drivers = new Set<string>();
      for (const { scope, key } of await configEntries()) {
        const driver = /^filter\.(.+)\.(?:clean|smudge|process|required)$/.exec(
          key,
        )?.[1];
        if (!driver) continue;
        if (scope !== "system" && scope !== "global")
          return "Git handoff cannot run with project content filters. Save the verified patch and apply it manually in a trusted checkout.";
        drivers.add(driver);
      }
      filterOverrides = [...drivers].flatMap((driver) =>
        ["clean=", "smudge=", "process=", "required=false"].flatMap(
          (setting) => ["-c", `filter.${driver}.${setting}`],
        ),
      );
      const entries = await git(
        ["ls-files", "--stage", "-z"],
        undefined,
        undefined,
        true,
        32 * 1024 * 1024,
      );
      if (/(?:^|\0)160000 /.test(entries))
        return "Git handoff cannot inspect submodule worktrees safely. Save the verified patch and apply it manually.";
      return null;
    };
    const fileMode =
      process.platform === "win32" ? [] : ["-c", "core.fileMode=true"];
    const clean = async () =>
      (await git([
        ...filterOverrides,
        ...fileMode,
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignore-submodules=dirty",
      ])) === "";
    const hiddenIndexPaths = async () =>
      /(?:^|\0)(?:[a-z]|S) /.test(
        await git(
          ["ls-files", "-v", "-z"],
          undefined,
          undefined,
          true,
          32 * 1024 * 1024,
        ),
      );
    const hiddenIndexReason =
      "Git handoff cannot replay CRLF patches when tracked files are marked assume-unchanged or skip-worktree. Save the verified patch and apply it manually.";
    let base: string;
    let baseRef: string | null;
    try {
      const root = await git(["rev-parse", "--show-toplevel"]);
      if ((await realpath(root)) !== source)
        return blocked(
          "Git handoff requires the project to be opened at its Git repository root.",
        );
      base = await head();
      baseRef = await headRef();
      const unsafe = await unsafeWorktree();
      if (unsafe) return blocked(unsafe);
      if (!(await clean()))
        return blocked(
          "The project Git worktree is dirty. Commit or stash your changes before handing off the patch.",
        );
    } catch {
      return blocked(
        "Git handoff requires an available Git repository with an existing commit.",
      );
    }

    const patch = await verifiedPatch();
    if (!patch?.byteLength)
      return blocked(
        "The verified patch is empty or the project no longer matches its verified baseline.",
      );
    const replayCheckout = Buffer.from(
      patch.buffer,
      patch.byteOffset,
      patch.byteLength,
    ).includes("\r\n");

    const branch = `mars/verified-${randomUUID()}`;
    const ref = `refs/heads/${branch}`;
    const scratch = await mkdtemp(join(tmpdir(), "mars-git-"));
    const createBranch = async (commit: string) => {
      // Git before 2.34 buffers prepare's reply until EOF. Check the ref
      // immediately before that single batch rather than waiting for a reply.
      const version = /^git version (\d+)\.(\d+)/.exec(
        await git(["--version"]),
      );
      const interactive =
        Number(version?.[1]) > 2 ||
        (version?.[1] === "2" && Number(version[2]) >= 34);
      if (!interactive && (await headRef()) !== baseRef) return false;
      const updates = `verify HEAD ${base}\noption no-deref\ncreate ${ref} ${commit}\n`;
      const transaction = exec(
        "git",
        [
          "-c",
          "core.fsmonitor=false",
          "-c",
          `core.hooksPath=${scratch}`,
          "update-ref",
          "--stdin",
        ],
        { cwd: source, env, timeout: 10_000 },
      );
      const { stdin, stdout } = transaction.child;
      stdin?.on("error", () => transaction.child.kill());
      if (!interactive) {
        stdin?.end(updates);
        await transaction;
        return true;
      }
      // prepare locks HEAD and verifies its commit. Check the branch name
      // under that lock too: two branches can point at the same commit.
      if (stdout)
        createInterface({ input: stdout }).on("line", (line) => {
          if (line !== "prepare: ok") return;
          void headRef().then(
            (current) =>
              stdin?.end(current === baseRef ? "commit\n" : "abort\n"),
            () => stdin?.end("abort\n"),
          );
        });
      stdin?.write(`start\n${updates}prepare\n`);
      return (await transaction).stdout.includes("commit: ok");
    };
    let commit: string;
    try {
      const index = join(scratch, "index");
      const patchFile = join(scratch, "verified.patch");
      await writeFile(patchFile, patch, { mode: 0o600 });
      await git(["read-tree", base], index);
      try {
        const worktree = replayCheckout
          ? join(await realpath(scratch), "checkout")
          : undefined;
        let pathspec: string | undefined;
        if (worktree) {
          const unsafe = await unsafeWorktree();
          if (unsafe) return blocked(unsafe);
          if (await hiddenIndexPaths()) return blocked(hiddenIndexReason);
          gitDir = await git(["rev-parse", "--absolute-git-dir"]);
          await mkdir(worktree);
          await git(
            [...filterOverrides, "checkout-index", "--all"],
            index,
            worktree,
          );
          const names = await git(
            ["apply", "--numstat", "-z", "--", patchFile],
            index,
            worktree,
            true,
          );
          const paths = names
            .split("\0")
            .slice(0, -1)
            .map(
              (entry) => /^(?:[0-9]+|-)\t(?:[0-9]+|-)\t(.+)$/s.exec(entry)?.[1],
            );
          if (!paths.length) throw new Error("Missing patch paths");
          for (const path of paths) {
            if (
              !path ||
              isAbsolute(path) ||
              path.includes("\\") ||
              path.split("/").some((part) => part === "..")
            )
              throw new Error("Invalid patch path");
            const target = join(worktree, path);
            const entry = await lstat(target).catch((error) => {
              if (error.code !== "ENOENT" && error.code !== "ENOTDIR")
                throw error;
              return null;
            });
            if (!entry || entry.isDirectory()) continue;
            const original = await realpath(join(source, path));
            if (
              !entry.isFile() ||
              original !== join(source, path) ||
              !(await lstat(original)).isFile() ||
              (await realpath(target)) !== target
            )
              throw new Error("Patch path is not a regular tracked file");
            await copyFile(original, target);
          }
          pathspec = join(scratch, "paths");
          await writeFile(pathspec, `${paths.join("\0")}\0`);
        }
        const apply = [
          "-c",
          "apply.ignoreWhitespace=no",
          "apply",
          ...(worktree ? [] : ["--cached"]),
          "--whitespace=nowarn",
        ];
        await git([...apply, "--check", "--", patchFile], index, worktree);
        await git([...apply, "--", patchFile], index, worktree);
        if (pathspec) {
          await git(
            [
              ...filterOverrides,
              ...fileMode,
              "--literal-pathspecs",
              "add",
              "-A",
              "-f",
              `--pathspec-from-file=${pathspec}`,
              "--pathspec-file-nul",
            ],
            index,
            worktree,
          );
        }
      } catch {
        return blocked(
          "The verified patch does not apply cleanly to the project Git commit. No branch was created.",
        );
      }
      const tree = await git(["write-tree"], index);
      if (tree === (await git(["rev-parse", `${base}^{tree}`])))
        return blocked(
          "The verified patch produces no Git changes after normalization. No branch was created.",
        );
      const signing =
        (await git([
          "config",
          "--type=bool",
          "--default=false",
          "commit.gpgsign",
        ])) === "true";
      if (
        signing &&
        (await configEntries()).some(
          ({ scope, key }) =>
            scope !== "system" &&
            scope !== "global" &&
            /^gpg\.(?:(?:.+\.)?program|ssh\.defaultkeycommand)$/.test(key),
        )
      )
        return blocked(
          "Git handoff cannot run a project-configured signing command. Save the verified patch and commit it in a trusted checkout.",
        );
      try {
        commit = await git([
          "commit-tree",
          tree,
          "-p",
          base,
          signing ? "-S" : "--no-gpg-sign",
          "-m",
          attribution === "user_and_mars"
            ? `${title}\n\n${MARS_CO_AUTHOR_TRAILER}`
            : title,
        ]);
      } catch (error) {
        if (!signing) throw error;
        return blocked(
          "Could not sign the Git commit. Check your Git identity and signing setup, or save the verified patch and commit it manually.",
        );
      }
      const unsafe = await unsafeWorktree();
      if (unsafe) return blocked(unsafe);
      if (replayCheckout && (await hiddenIndexPaths()))
        return blocked(hiddenIndexReason);
      if (
        !(await clean()) ||
        (await head()) !== base ||
        !(await createBranch(commit))
      )
        return blocked(
          "The project Git worktree or HEAD changed during handoff. No branch was created.",
        );
    } catch {
      return blocked(
        "Could not create a Git commit and branch. Check your Git identity and repository permissions, and retry when no other Git operation is running.",
      );
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }

    const committed = { status: "committed" as const, branch, commit };
    if (action === "branch")
      return { ...committed, publication: { status: "local" } };

    const manual = (instructions: string): GitHandoffResult => ({
      ...committed,
      publication: { status: "manual", instructions },
    });
    const next =
      "Review the branch, push it to your remote, and open a pull request manually.";
    const fetchRemote = await git(["remote", "get-url", "origin"]).catch(
      () => "",
    );
    const pushRemotes = await git([
      "remote",
      "get-url",
      "--push",
      "--all",
      "origin",
    ]).catch(() => "");
    const repo = githubRepo(fetchRemote);
    if (
      !repo ||
      githubRepo(pushRemotes) !== repo ||
      !baseRef?.startsWith("refs/heads/")
    )
      return manual(
        "Automatic publishing needs a matching GitHub origin and a checked-out base branch. " +
          next,
      );

    const baseBranch = baseRef.slice("refs/heads/".length);
    const remoteBase = await git([
      "ls-remote",
      "--exit-code",
      "--refs",
      "--",
      pushRemotes,
      baseRef,
    ]).catch(() => "");
    if (remoteBase !== `${base}\t${baseRef}`)
      return manual(
        "Could not confirm the local base commit matches the remote base branch. Nothing was pushed. " +
          next,
      );
    // The checkout can change during a legacy batch transaction or remote lookup.
    if (
      (await head().catch(() => null)) !== base ||
      (await headRef().catch(() => null)) !== baseRef
    )
      return manual(
        "Could not confirm the checked-out base is unchanged. Nothing was pushed. " +
          next,
      );
    try {
      await git([
        "push",
        "--no-verify",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "--signed=false",
        "--",
        pushRemotes,
        `${commit}:${ref}`,
      ]);
    } catch {
      return manual(
        "Could not confirm the Git push. Check remote access and whether the branch was pushed, then open a pull request manually.",
      );
    }

    const url = `https://github.com/${repo}`;
    const fallback =
      "Branch pushed. Open a pull request at " +
      url +
      "/compare/" +
      encodeURIComponent(baseBranch) +
      "..." +
      encodeURIComponent(branch) +
      "?expand=1";
    try {
      const { stdout } = await exec(
        "gh",
        [
          "pr",
          "create",
          "--repo",
          url,
          "--head",
          branch,
          "--base",
          baseBranch,
          "--title",
          title,
          "--body",
          "Applies the patch verified by the MARS workbench.",
        ],
        { cwd: source, env, timeout: 10_000, maxBuffer: 1024 * 1024 },
      );
      const prUrl = stdout.trim();
      if (prUrl.startsWith(`${url}/pull/`) && /\/pull\/\d+$/.test(prUrl))
        return { ...committed, publication: { status: "opened", url: prUrl } };
    } catch {
      return manual(fallback);
    }
    return manual(fallback);
  };
}
