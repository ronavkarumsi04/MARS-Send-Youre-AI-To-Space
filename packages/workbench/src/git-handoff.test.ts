import { expect, test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHandoff } from "./git-handoff";

async function repository(
  run: (source: string, git: (...args: string[]) => string) => Promise<void>,
) {
  const source = await realpath(
    await mkdtemp(join(tmpdir(), "mars-git-test-")),
  );
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: source,
      env: process.env,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trimEnd();
  };
  try {
    git("init", "-b", "main");
    await writeFile(join(source, "sum.txt"), "before\n");
    git("add", "sum.txt");
    git(
      "-c",
      "user.name=MARS test",
      "-c",
      "user.email=mars@example.com",
      "commit",
      "--no-gpg-sign",
      "-m",
      "baseline",
    );
    git("config", "--local", "user.name", "MARS test");
    git("config", "--local", "user.email", "mars@example.com");
    await run(source, git);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}

const patch = (
  before = "before",
  eol = "\n",
  after = "after",
  finalEol = eol,
) =>
  new TextEncoder().encode(
    "diff --git a/sum.txt b/sum.txt\n--- a/sum.txt\n+++ b/sum.txt\n@@ -1 +1 @@\n-" +
      before +
      eol +
      "+" +
      after +
      finalEol,
  );

test("Git handoff does not fall back to an unsigned commit when signing is required", async () => {
  await repository(async (source, git) => {
    git("config", "commit.gpgsign", "true");
    git("config", "gpg.program", join(source, "missing-signer"));
    expect(
      await createGitHandoff(source)("branch", async () => patch()),
    ).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("sign"),
    });
    expect(git("branch", "--list", "mars/*")).toBe("");
  });
});

test("Git handoff commits exactly the patch on a new branch without touching HEAD or the index", async () => {
  await repository(async (source, git) => {
    const base = git("rev-parse", "HEAD");
    const index = await readFile(join(source, ".git", "index"));
    const result = await createGitHandoff(source)("branch", async () =>
      patch(),
    );
    expect(result.status).toBe("committed");
    if (result.status !== "committed") throw new Error(result.reason);
    expect(result.publication).toEqual({ status: "local" });
    expect(git("rev-parse", result.branch)).toBe(result.commit);
    expect(git("rev-parse", `${result.commit}^`)).toBe(base);
    expect(git("show", `${result.commit}:sum.txt`)).toBe("after");
    expect(git("branch", "--show-current")).toBe("main");
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(await readFile(join(source, "sum.txt"), "utf8")).toBe("before\n");
    expect(await readFile(join(source, ".git", "index"))).toEqual(index);
    expect(git("status", "--porcelain")).toBe("");
  });
});

test.each([
  {
    mode: undefined,
    name: "MARS test",
    email: "mars@example.com",
    body: "Co-Authored-By: MARS <mars@eulersmars.com>",
  },
  {
    mode: "user_only" as const,
    name: "MARS test",
    email: "mars@example.com",
    body: "",
  },
  {
    mode: "mars_only" as const,
    name: "MARS",
    email: "mars@eulersmars.com",
    body: "",
  },
])(
  "Git handoff records the selected attribution ($mode)",
  async ({ mode, name, email, body }) => {
    await repository(async (source, git) => {
      const handoff = createGitHandoff(source);
      const result = mode
        ? await handoff("branch", async () => patch(), mode)
        : await handoff("branch", async () => patch());
      if (result.status !== "committed") throw new Error(result.reason);
      expect(
        git("log", "-1", "--format=%an%n%ae%n%cn%n%ce%n%B", result.commit),
      ).toBe(
        [
          name,
          email,
          name,
          email,
          "Apply MARS verified patch",
          ...(body ? ["", body] : []),
        ].join("\n"),
      );
    });
  },
);

test("Git handoff refuses dirty, moved, or non-applying source without creating a branch", async () => {
  await repository(async (source, git) => {
    const handoff = createGitHandoff(source);
    const untracked = join(source, "untracked");
    await writeFile(untracked, "dirty");
    expect(
      await handoff("branch", async () => {
        throw new Error("Dirty worktree should not prepare a patch");
      }),
    ).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("dirty"),
    });
    await rm(untracked);
    expect(
      await handoff("branch", async () => patch("not the baseline")),
    ).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("does not apply cleanly"),
    });
    expect(
      await handoff("branch", async () => {
        await writeFile(untracked, "changed during handoff");
        return patch();
      }),
    ).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("changed during handoff"),
    });
    expect(git("for-each-ref", "--format=%(refname)", "refs/heads")).toBe(
      "refs/heads/main",
    );
  });
});

for (const [change, args] of [
  ["switching branches at the same commit", ["checkout", "-b", "other"]],
  ["detaching at the same commit", ["checkout", "--detach"]],
  [
    "moving the branch tip",
    ["commit", "--allow-empty", "--no-gpg-sign", "-m", "moved"],
  ],
] as const) {
  test(`Git handoff blocks ${change} during verification`, async () => {
    await repository(async (source, git) => {
      const result = await createGitHandoff(source)(
        "pull_request",
        async () => {
          git(...args);
          return patch();
        },
      );
      expect(result).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining("changed during handoff"),
      });
      expect(git("branch", "--list", "mars/*")).toBe("");
      expect(git("status", "--porcelain")).toBe("");
    });
  });
}

test("Git handoff cannot create a branch while another writer locks HEAD", async () => {
  await repository(async (source, git) => {
    const lock = join(source, ".git", "HEAD.lock");
    const result = await createGitHandoff(source)("branch", async () => {
      await writeFile(lock, "other writer", { flag: "wx" });
      return patch();
    });
    expect(result.status).toBe("blocked");
    expect(git("branch", "--list", "mars/*")).toBe("");
    expect(await readFile(lock, "utf8")).toBe("other writer");
  });
});

test("Git handoff keeps a detached checkout detached and offers manual publication", async () => {
  await repository(async (source, git) => {
    git("checkout", "--detach");
    const base = git("rev-parse", "HEAD");
    const result = await createGitHandoff(source)("pull_request", async () =>
      patch(),
    );
    if (result.status !== "committed") throw new Error(result.reason);
    expect(result.publication.status).toBe("manual");
    expect(git("rev-parse", `${result.commit}^`)).toBe(base);
    expect(git("branch", "--show-current")).toBe("");
    expect(git("rev-parse", "HEAD")).toBe(base);
  });
});

test("Git handoff ignores a new tag that makes the short branch name ambiguous", async () => {
  await repository(async (source, git) => {
    const result = await createGitHandoff(source)("branch", async () => {
      git("tag", "main");
      return patch();
    });
    expect(result.status).toBe("committed");
    expect(git("symbolic-ref", "HEAD")).toBe("refs/heads/main");
  });
});

test.skipIf(process.platform === "win32")(
  "Git handoff skips publication if the checkout switches before the legacy ref transaction",
  async () => {
    await repository(async (source, git) => {
      git("branch", "other");
      // Intercept the legacy update and simulate the remote entirely locally.
      const bin = join(source, ".git");
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh
PATH=\${PATH#*:}
if [ "$PWD/.git/git" = "$0" ]; then
  case " $* " in
    *" --version "*) echo 'git version 2.30.2'; exit 0 ;;
    *" update-ref "*) git symbolic-ref HEAD refs/heads/other || exit 1 ;;
    *" remote get-url "*) echo 'git@github.com:fixture/mars.git'; exit 0 ;;
    *" ls-remote "*) exec git ls-remote --refs . refs/heads/main ;;
    *" push "*) echo attempted > .git/push-attempt; exit 1 ;;
  esac
fi
exec git "$@"
`,
        { mode: 0o755 },
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      const result = await createGitHandoff(source)("pull_request", async () =>
        patch(),
      ).finally(() => {
        process.env.PATH = previous;
      });
      if (result.status !== "committed") throw new Error(result.reason);
      expect(git("branch", "--show-current")).toBe("other");
      expect(git("rev-parse", result.branch)).toBe(result.commit);
      expect(
        await Bun.file(join(source, ".git", "push-attempt")).exists(),
      ).toBe(false);
      expect(result.publication).toMatchObject({
        status: "manual",
        instructions: expect.stringContaining("checked-out base"),
      });
    });
  },
);

test("requesting a PR without a suitable origin preserves the local commit and gives manual next steps", async () => {
  await repository(async (source, git) => {
    const result = await createGitHandoff(source)("pull_request", async () =>
      patch(),
    );
    expect(result.status).toBe("committed");
    if (result.status !== "committed") throw new Error(result.reason);
    expect(result.publication).toMatchObject({
      status: "manual",
      instructions: expect.stringContaining("open a pull request manually"),
    });
    expect(git("rev-parse", result.branch)).toBe(result.commit);
  });
});

test("Git handoff does not execute a configured clean filter", async () => {
  await repository(async (source, git) => {
    await writeFile(join(source, ".gitattributes"), "sum.txt filter=mars\n");
    git("add", ".gitattributes");
    git("commit", "--no-gpg-sign", "-m", "attributes");
    // An unrelated background git status can also run the fixture's filter.
    // Only count invocations inherited from this test.
    const previous = process.env.MARS_TEST_HANDOFF_SOURCE;
    process.env.MARS_TEST_HANDOFF_SOURCE = source;
    try {
      git(
        "config",
        "filter.mars.clean",
        'if [ "$MARS_TEST_HANDOFF_SOURCE" = "$PWD" ]; then echo ran > filter-ran; fi; cat',
      );
      await utimes(join(source, "sum.txt"), 1, 1);
      expect(
        await createGitHandoff(source)("branch", async () => patch()),
      ).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining("content filters"),
      });
      const marker = join(source, "filter-ran");
      expect(await Bun.file(marker).exists()).toBe(false);
      git("hash-object", "--path=sum.txt", "sum.txt");
      expect(await readFile(marker, "utf8")).toBe("ran\n");
    } finally {
      if (previous === undefined) delete process.env.MARS_TEST_HANDOFF_SOURCE;
      else process.env.MARS_TEST_HANDOFF_SOURCE = previous;
    }
  });
});

test("Git handoff accepts a verified CRLF patch and normalizes the committed blob", async () => {
  await repository(async (source, git) => {
    git("config", "core.autocrlf", "true");
    await writeFile(join(source, "sum.txt"), "before\r\n");
    git("add", "--renormalize", "sum.txt");
    expect(git("status", "--porcelain")).toBe("");
    const result = await createGitHandoff(source)("branch", async () =>
      patch("before", "\r\n"),
    );
    expect(result.status).toBe("committed");
    if (result.status !== "committed") throw new Error(result.reason);
    expect(git("show", `${result.commit}:sum.txt`)).toBe("after");
    expect(await readFile(join(source, "sum.txt"), "utf8")).toBe("before\r\n");
  });
});

test("Git handoff does not normalize an untouched tracked file during CRLF replay", async () => {
  await repository(async (source, git) => {
    git("config", "core.autocrlf", "false");
    await writeFile(join(source, "other.txt"), "untouched\r\n");
    git("add", "other.txt");
    git("commit", "--no-gpg-sign", "-m", "untouched CRLF blob");
    await writeFile(join(source, ".gitattributes"), "sum.txt text eol=crlf\n");
    git("add", ".gitattributes");
    git("commit", "--no-gpg-sign", "-m", "text attributes");
    await writeFile(join(source, "sum.txt"), "before\r\n");
    git("add", "sum.txt");
    expect(git("status", "--porcelain")).toBe("");
    const result = await createGitHandoff(source)("branch", async () =>
      Buffer.concat([
        patch("before", "\r\n"),
        Buffer.from(
          "diff --git a/.gitattributes b/.gitattributes\n--- a/.gitattributes\n+++ b/.gitattributes\n@@ -1 +1,2 @@\n sum.txt text eol=crlf\n+other.txt text\n",
        ),
      ]),
    );
    if (result.status !== "committed") throw new Error(result.reason);
    expect(
      git("diff-tree", "--no-commit-id", "--name-only", "-r", result.commit),
    ).toBe(".gitattributes\nsum.txt");
  });
});

for (const flag of ["assume-unchanged", "skip-worktree"]) {
  test(`Git handoff refuses to copy CRLF files marked ${flag}`, async () => {
    await repository(async (source, git) => {
      git("config", "core.autocrlf", "true");
      await writeFile(
        join(source, "sum.txt"),
        "head\r\nbefore\r\ncontext\r\nverified tail\r\n",
      );
      git("add", "sum.txt");
      git("commit", "--no-gpg-sign", "-m", "CRLF file");
      git("update-index", `--${flag}`, "sum.txt");
      await writeFile(
        join(source, "sum.txt"),
        "head\r\nbefore\r\ncontext\r\nunverified tail\r\n",
      );
      expect(git("status", "--porcelain")).toBe("");
      const result = await createGitHandoff(source)("branch", async () =>
        Buffer.from(
          "diff --git a/sum.txt b/sum.txt\n--- a/sum.txt\n+++ b/sum.txt\n@@ -1,3 +1,3 @@\n head\r\n-before\r\n+after\r\n context\r\n",
        ),
      );
      if (result.status === "committed")
        expect(git("show", `${result.commit}:sum.txt`)).not.toContain(
          "unverified tail",
        );
      expect(result).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining(flag),
      });
      expect(git("branch", "--list", "mars/*")).toBe("");
    });
  });
}

test.skipIf(process.platform === "win32")(
  "Git handoff accepts a symlinked temporary directory for CRLF replay",
  async () => {
    await repository(async (source, git) => {
      git("config", "core.autocrlf", "true");
      await writeFile(join(source, "sum.txt"), "before\r\n");
      git("add", "--renormalize", "sum.txt");
      const directory = await mkdtemp(join(tmpdir(), "mars-git-alias-"));
      const alias = join(directory, "alias");
      await symlink(directory, alias);
      const previous = process.env.TMPDIR;
      try {
        process.env.TMPDIR = alias;
        expect(tmpdir()).toBe(alias);
        const result = await createGitHandoff(source)("branch", async () =>
          patch("before", "\r\n"),
        );
        if (result.status !== "committed") throw new Error(result.reason);
        expect(git("show", `${result.commit}:sum.txt`)).toBe("after");
      } finally {
        if (previous === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previous;
        await rm(directory, { recursive: true, force: true });
      }
    });
  },
);

test("Git handoff refuses an edit that normalizes back to the parent tree", async () => {
  await repository(async (source, git) => {
    git("config", "core.autocrlf", "true");
    await writeFile(join(source, "sum.txt"), "before\r\n");
    git("add", "--renormalize", "sum.txt");
    expect(
      await createGitHandoff(source)("branch", async () =>
        patch("before", "\r\n", "before", "\n"),
      ),
    ).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("no Git changes"),
    });
    expect(git("branch", "--list", "mars/*")).toBe("");
  });
});

test("Git handoff replays a patch with mixed line endings in one source file", async () => {
  await repository(async (source, git) => {
    git("config", "core.autocrlf", "true");
    await writeFile(join(source, "sum.txt"), "before\none\r\nafter\n");
    git("add", "sum.txt");
    git("commit", "--no-gpg-sign", "-m", "mixed checkout");
    expect(git("status", "--porcelain")).toBe("");
    const result = await createGitHandoff(source)("branch", async () =>
      Buffer.from(
        "diff --git a/sum.txt b/sum.txt\n--- a/sum.txt\n+++ b/sum.txt\n@@ -1,3 +1,3 @@\n before\n-one\r\n+two\r\n after\n",
      ),
    );
    if (result.status !== "committed") throw new Error(result.reason);
    expect(git("show", `${result.commit}:sum.txt`)).toBe("before\ntwo\nafter");
  });
});

test("Git handoff handles a Git index whose stage listing exceeds 1 MiB", async () => {
  await repository(async (source, git) => {
    git("config", "core.sparseCheckout", "true");
    git("config", "index.sparse", "false");
    await writeFile(
      join(source, ".git", "info", "sparse-checkout"),
      "/sum.txt\n",
    );
    const hash = git("rev-parse", "HEAD:sum.txt");
    const input = Array.from(
      { length: 12500 },
      (_, n) =>
        `100644 ${hash}\tlarge-index-folder/unchanged-file-number-${n}.txt\n`,
    ).join("");
    const update = Bun.spawnSync(["git", "update-index", "--index-info"], {
      cwd: source,
      stdin: Buffer.from(input),
    });
    expect(update.exitCode).toBe(0);
    git("commit", "--no-gpg-sign", "-m", "large index");
    git("read-tree", "-mu", "HEAD");
    expect(Buffer.byteLength(git("ls-files", "--stage", "-z"))).toBeGreaterThan(
      1024 * 1024,
    );
    const result = await createGitHandoff(source)("branch", async () =>
      patch(),
    );
    expect(result.status).toBe("committed");
  });
});

test.skipIf(process.platform === "win32")(
  "Git handoff refuses checkout-only executable bits even when Git ignores modes",
  async () => {
    await repository(async (source, git) => {
      await writeFile(join(source, "helper.sh"), "#!/bin/sh\n");
      git("add", "helper.sh");
      git("commit", "--no-gpg-sign", "-m", "helper");
      git("config", "core.fileMode", "false");
      await chmod(join(source, "helper.sh"), 0o755);
      expect(git("status", "--porcelain")).toBe("");
      expect(
        await createGitHandoff(source)("branch", async () => patch()),
      ).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining("dirty"),
      });
    });
  },
);
