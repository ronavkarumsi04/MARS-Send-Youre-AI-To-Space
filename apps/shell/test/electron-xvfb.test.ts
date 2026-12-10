import { expect, test } from "bun:test";

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveWorkbench } from "@mars/workbench";
import { buildShell } from "../scripts/build";
import {
  canonicalPatchBytes,
  createFixtureOperations,
  type FixtureData,
  sha256Hex,
} from "../scripts/fixture-workbench";
import { BRIDGE_METHODS } from "../src/shared/methods";
import { TEAM_CHAT_METHODS } from "../src/shared/team-chat";

const ELECTRON_BIN = decodeURIComponent(
  new URL("../node_modules/electron/dist/electron", import.meta.url).pathname,
);
const HAS_ELECTRON = existsSync(ELECTRON_BIN);
const HAS_XVFB = process.platform === "linux" && Bun.which("xvfb-run") !== null;
const CAN_RUN_ELECTRON_XVFB = HAS_ELECTRON && HAS_XVFB;
/** CI sets this so a missing Electron binary or Xvfb fails instead of skipping. */
const REQUIRE_ELECTRON_XVFB = process.env.MARS_REQUIRE_ELECTRON_XVFB === "1";
const PACKAGED_ELECTRON = process.env.MARS_PACKAGED_ELECTRON;

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  "a crashed renderer recovers in the same window and a crash loop stops on a static page",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "mars-shell-crash-"));
    try {
      const dist = join(home, "dist");
      const entry = join(dist, "crash-renderer.cjs");
      await buildShell(dist);
      await copyFile(
        new URL("./fixtures/crash-renderer.cjs", import.meta.url),
        entry,
      );
      const child = Bun.spawn(
        ["xvfb-run", "-a", ELECTRON_BIN, entry, "--disable-gpu"],
        {
          env: {
            ...process.env,
            HOME: home,
            ELECTRON_ENABLE_LOGGING: "1",
            MARS_SHELL_CONNECTION: join(home, "not-connected"),
          },
          stderr: "pipe",
        },
      );
      const [exit, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      if (exit !== 0) throw new Error(`Electron exited ${exit}: ${stderr}`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!REQUIRE_ELECTRON_XVFB)(
  "Electron binary and xvfb-run are present when required",
  () => {
    expect({ electron: HAS_ELECTRON, xvfb: HAS_XVFB }).toEqual({
      electron: true,
      xvfb: true,
    });
  },
);

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to allocate port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

interface CdpTarget {
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

class CdpProtocolError extends Error {
  readonly code: number | undefined;

  constructor(error: { code?: number; message?: string }) {
    super(error.message ?? "CDP error");
    this.code = error.code;
  }
}

class CdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : "";
      const parsed = JSON.parse(raw) as {
        id?: number;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (typeof parsed.id !== "number") return;
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      if (parsed.error) entry.reject(new CdpProtocolError(parsed.error));
      else entry.resolve(parsed.result);
    });
    ws.addEventListener("close", () => {
      for (const entry of this.pending.values())
        entry.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener(
        "error",
        () => reject(new Error("CDP WebSocket failed")),
        { once: true },
      );
    });
    return new CdpClient(ws);
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(payload);
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const response = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: {
        text?: string;
        exception?: { description?: string };
      };
    };
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          "Renderer evaluation threw an exception",
      );
    }
    return response.result?.value as T;
  }

  close(): void {
    this.ws.close();
  }
}

async function waitForPageTarget(
  port: number,
  timeoutMs = 15_000,
  targetType: "page" | "node" = "page",
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`);
      if (response.ok) {
        const targets = (await response.json()) as CdpTarget[];
        const page = targets.find(
          (target) =>
            target.type === targetType &&
            (targetType === "node" ||
              target.url?.startsWith("mars-shell://app/")) &&
            typeof target.webSocketDebuggerUrl === "string",
        );
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Retry until DevTools endpoint starts listening.
    }
    await Bun.sleep(150);
  }
  throw new Error(
    `Timed out waiting for mars-shell://app page on CDP port ${port}`,
  );
}

async function waitForCondition(
  cdp: Pick<CdpClient, "evaluate">,
  expression: string,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  // The target can appear in /json before Chromium creates its main context.
  // Retry read-only probes, never actions like button clicks.
  const read = async <T>(probe: string): Promise<T | undefined> => {
    try {
      return await cdp.evaluate<T>(probe);
    } catch (error) {
      if (
        error instanceof CdpProtocolError &&
        error.code === -32000 &&
        error.message === "Cannot find default execution context"
      )
        return undefined;
      throw error;
    }
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matched = await read<boolean>(expression);
    if (matched) return;
    await Bun.sleep(100);
  }
  const snapshot = await read<string>(
    "document.body ? document.body.textContent.slice(0, 800) : ''",
  );
  throw new Error(
    `Timed out waiting for ${description}. Body snapshot: ${snapshot ?? "(renderer context unavailable)"}`,
  );
}

test("readiness polling retries when CDP has not created the default context", async () => {
  let attempts = 0;
  await waitForCondition(
    {
      async evaluate<T>() {
        if (++attempts === 1)
          throw new CdpProtocolError({
            code: -32000,
            message: "Cannot find default execution context",
          });
        return true as T;
      },
    },
    "true",
    "the renderer",
  );
  expect(attempts).toBe(2);
});

test("readiness polling does not retry renderer exceptions", async () => {
  const exception = new Error("Cannot find default execution context");
  let attempts = 0;
  await expect(
    waitForCondition(
      {
        async evaluate() {
          attempts++;
          throw exception;
        },
      },
      "true",
      "the renderer",
    ),
  ).rejects.toBe(exception);
  expect(attempts).toBe(1);
});

test.skipIf(!PACKAGED_ELECTRON)(
  "installed MARS opens its own workbench and workspace mods without a connection file",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "mars-installed-"));
    const port = await freePort();
    const electronProc = spawn(
      "xvfb-run",
      [
        "-a",
        PACKAGED_ELECTRON as string,
        `--remote-debugging-port=${port}`,
        "--disable-gpu",
      ],
      {
        stdio: "ignore",
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
          MARS_SHELL_CONNECTION: "",
        },
      },
    );
    let cdp: CdpClient | undefined;
    const exited = new Promise<number | null>((resolve) => {
      electronProc.once("exit", resolve);
    });
    try {
      cdp = await CdpClient.connect(await waitForPageTarget(port));
      await waitForCondition(
        cdp,
        "document.querySelector('.sidebar-footer')?.textContent.includes('demo-project')",
        "the bundled workbench to connect",
        20_000,
      );
      const describe = await cdp.evaluate<{
        ok: boolean;
        result?: { workspaceLabel: string };
      }>("window.marsWorkbench['workbench.describe']({})");
      expect(describe.ok).toBe(true);
      expect(describe.result?.workspaceLabel).toBe("demo-project");
      expect(
        await cdp.evaluate(
          "window.marsExtensions.list().then(entries => Object.fromEntries(['mcp','skill','plugin'].map(kind => [kind, entries.filter(e => e.kind === kind && !e.installed).length])))",
        ),
      ).toEqual({ mcp: 5, skill: 5, plugin: 3 });
      for (const spec of ['12px "Commit Mono"', '14px "Inter"']) {
        expect(
          await cdp.evaluate(
            `document.fonts.load(${JSON.stringify(spec)}, "0123").then(fonts => fonts.length)`,
          ),
        ).toBe(1);
      }
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=Mods]').click()",
      );
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Compact layout')",
        "workspace mods to open",
      );
      void cdp.send("Browser.close").catch(() => {});
      expect(
        await Promise.race([exited, Bun.sleep(10_000).then(() => "timeout")]),
      ).toBe(0);
    } finally {
      cdp?.close();
      if (electronProc.exitCode === null) electronProc.kill("SIGTERM");
      await rm(home, { recursive: true, force: true });
    }
  },
  60_000,
);

async function verifyGenUI(cdp: CdpClient, buildDir: string) {
  const capture = async (name: string, showWorkbench = false) => {
    const directory = process.env.MARS_GEN_UI_SCREENSHOTS;
    if (!directory) return;
    await cdp.evaluate(
      showWorkbench
        ? "document.querySelector('.gen-workbench').scrollIntoView({ block: 'start' })"
        : "document.querySelector('.conversation').scrollTop = 0",
    );
    const screenshot = (await cdp.send("Page.captureScreenshot", {
      format: "png",
    })) as { data: string };
    await writeFile(
      join(directory, `${name}.png`),
      Buffer.from(screenshot.data, "base64"),
    );
  };
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1360,
    height: process.env.MARS_GEN_UI_SCREENSHOTS ? 1280 : 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.evaluate(`(() => {
    document.querySelector('[aria-label="New session"]').click();
    const mode = document.querySelector('.mode-select');
    mode.value = 'chat';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitForCondition(
    cdp,
    "document.querySelector('.composer-input')?.disabled === false && document.querySelector('.model-chip')?.textContent.includes('Model connected')",
    "chat composer",
  );
  await cdp.evaluate(`(() => {
    document.querySelector('[data-focus=chat-consent]').click();
    const input = document.querySelector('.composer-input');
    input.value = 'Show the deployment review for fixture-completed-verified';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-send]').click();
  })()`);
  await waitForCondition(
    cdp,
    "document.querySelector('.gen-message strong')?.textContent === 'healthy' && !!document.querySelector('.gen-skeleton')",
    "live Markdown and inline component skeleton",
  );
  await capture("01-streaming");
  await writeFile(join(buildDir, "gen-ui-release"), "");
  await waitForCondition(
    cdp,
    `(() => {
    const cards = [...document.querySelectorAll('.gen-card')];
    return cards.length === 3 && cards[0].textContent.includes('24 / 24') &&
      cards[1].textContent.includes('config/staging.json') &&
      cards[2].querySelector('summary')?.textContent === 'View Raw Data' &&
      cards[1].querySelector('button')?.disabled;
  })()`,
    "valid inline components and an invalid fallback in order",
  );
  await cdp.evaluate("document.querySelector('.gen-invalid summary').click()");
  expect(
    await cdp.evaluate(
      "document.querySelector('.gen-invalid details[open] pre')?.textContent",
    ),
  ).toContain('{"actions":"not an array"}');
  await capture("02-complete-with-fallback");
  await cdp.evaluate(
    "document.querySelector('[data-focus=chat-consent]').click()",
  );
  await cdp.evaluate(
    "[...document.querySelectorAll('.gen-card button')].find((btn) => btn.textContent === 'Accept').click()",
  );
  await waitForCondition(
    cdp,
    "document.querySelector('.composer-input')?.disabled === false && document.querySelector('.gen-outcome')?.textContent === 'Approved' && document.body.textContent.includes('Approval received.') && document.body.textContent.includes('Approved the diff preview')",
    "saved approval and completed agent follow-up",
  );
  const session = await cdp.evaluate<string>(
    "document.querySelector('[data-session-id].active').getAttribute('data-session-id')",
  );
  await cdp.send("Page.reload");
  const selector = JSON.stringify(`[data-session-id="${session}"]`);
  await waitForCondition(
    cdp,
    `!!document.querySelector(${selector})`,
    "restored chat in the session rail",
  );
  await cdp.evaluate(`document.querySelector(${selector}).click()`);
  await waitForCondition(
    cdp,
    "document.querySelector('.gen-outcome')?.textContent === 'Approved'",
    "approval restored after Electron renderer reload",
  );
  await capture("03-approval-after-reload");
  await waitForCondition(
    cdp,
    "!!document.querySelector('.gen-workbench .gen-badge')",
    "locally resolved workbench task",
  );
  expect(
    await cdp.evaluate(`[...document.querySelectorAll('.gen-workbench')].map(
      card => [card.getAttribute('aria-label'), card.querySelector('.gen-badge')?.textContent, [...card.querySelectorAll('.gen-artifact-list li span:first-child')].map(item => item.textContent)],
    )`),
  ).toEqual([
    ["Workbench task", "completed", []],
    [
      "Task artifacts",
      "completed",
      [
        "text/plain",
        "text/plain",
        "text/plain",
        "text/plain",
        "text/plain",
        "text/plain",
      ],
    ],
  ]);
  await capture("04-workbench-cards", true);
  await cdp.evaluate(
    "[...document.querySelectorAll('.gen-workbench button')].find((button) => button.textContent === 'Open task inspector').click()",
  );
  await waitForCondition(
    cdp,
    "!!document.querySelector('[data-session-id=fixture-completed-verified].active')",
    "workbench task selected through the native card",
  );
  expect(
    await cdp.evaluate(
      "Boolean(document.querySelector('[aria-label=\"Session details\"]')?.getBoundingClientRect().width)",
    ),
  ).toBe(true);
  expect(
    await cdp.evaluate(
      "document.querySelectorAll('.detail-body .task-artifacts li').length",
    ),
  ).toBe(7);
  expect(
    await cdp.evaluate(
      "document.querySelector('.detail-body .task-artifacts li:last-child')?.textContent",
    ),
  ).toContain("export-patch-fixture-completed-verified-");
}

async function verifyDecisionCards(cdp: CdpClient, workDir: string) {
  const viewport = (width: number, height = 1200) =>
    cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  const capture = async (name: string, selector: string) => {
    const directory = process.env.MARS_GEN_UI_SCREENSHOTS;
    if (!directory) return;
    await cdp.evaluate(
      `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'start' })`,
    );
    const screenshot = (await cdp.send("Page.captureScreenshot", {
      format: "png",
    })) as { data: string };
    await writeFile(
      join(directory, `${name}.png`),
      Buffer.from(screenshot.data, "base64"),
    );
  };
  const checkFit = async (width: number) => {
    expect(await cdp.evaluate("window.innerWidth")).toBe(width);
    expect(
      await cdp.evaluate("!!document.querySelector('.detail-panel')"),
    ).toBe(false);
    const overflowing = await cdp.evaluate(`[...document.querySelectorAll(
      '.conversation, .gen-card, .gen-card button'
    )].filter(el => el.scrollWidth > el.clientWidth + 1).map(el =>
      [el.className, el.getAttribute('aria-label'), el.clientWidth, el.scrollWidth]
    )`);
    expect(overflowing).toEqual([]);
  };
  const ready = "document.querySelector('.composer-input')?.disabled === false";
  const rowButtonHeight = () =>
    cdp.evaluate<number>(
      "document.querySelector('.gen-table tbody button').getBoundingClientRect().height",
    );
  const consent = () =>
    cdp.evaluate("document.querySelector('[data-focus=chat-consent]').click()");
  const choose = (text: string) =>
    cdp.evaluate(
      `[...document.querySelectorAll('.gen-decision button')].find(button => button.textContent === ${JSON.stringify(text)} && !button.disabled).click()`,
    );
  await viewport(1360);
  await cdp.evaluate(`(() => {
    document.querySelector('[aria-label="Close details"]')?.click();
    document.querySelector('[aria-label="New session"]').click();
    const mode = document.querySelector('.mode-select');
    mode.value = 'chat';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitForCondition(cdp, ready, "decision chat composer");
  await consent();
  await cdp.evaluate(`(() => {
    const input = document.querySelector('.composer-input');
    input.value = 'Show the release verification plan and command';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-send]').click();
  })()`);
  await waitForCondition(
    cdp,
    `${ready} && document.querySelectorAll('.gen-card').length === 9 && document.querySelectorAll('.gen-workbench .gen-badge').length === 2`,
    "plan and command alongside all seven existing card types",
  );
  await consent();
  await cdp.evaluate(
    "document.querySelector('.gen-step-notes summary').click()",
  );
  await waitForCondition(
    cdp,
    "!!document.querySelector('.gen-step-notes[open]')",
    "expanded plan notes",
  );
  await checkFit(1360);
  const desktopRowButtonHeight = await rowButtonHeight();
  await capture("05-plan-command-initial", ".gen-decision");
  await viewport(800);
  await checkFit(800);
  expect(await rowButtonHeight()).toBe(desktopRowButtonHeight);
  await capture("06-narrow-plan-command", ".gen-decision");
  if (process.env.MARS_GEN_UI_SCREENSHOTS) await viewport(800, 1650);
  await capture("07-narrow-existing", '.gen-card[aria-label="Existing cards"]');
  await viewport(1360);
  await choose("Approve");
  await waitForCondition(
    cdp,
    `${ready} && document.querySelector('.gen-decision .gen-outcome')?.textContent === 'Approved'`,
    "plan approval recorded",
  );
  await consent();
  await choose("Allow Once");
  const decisions = `[...document.querySelectorAll('.gen-decision .gen-outcome')].map(el => el.textContent).join('|') === 'Approved|Allow Once recorded'`;
  await waitForCondition(
    cdp,
    `${ready} && ${decisions}`,
    "command preview decision recorded",
  );
  expect(existsSync(join(workDir, "gen-ui-command-ran"))).toBe(false);
  const session = await cdp.evaluate<string>(
    "document.querySelector('[data-session-id].active').getAttribute('data-session-id')",
  );
  await cdp.send("Page.reload");
  const selector = JSON.stringify(`[data-session-id="${session}"]`);
  await waitForCondition(
    cdp,
    `!!document.querySelector(${selector})`,
    "decision chat restored",
  );
  await cdp.evaluate(`document.querySelector(${selector}).click()`);
  await waitForCondition(
    cdp,
    decisions,
    "plan and command decisions restored after reload",
  );
  expect(
    await cdp.evaluate(
      "document.querySelectorAll('.gen-decision button').length",
    ),
  ).toBe(0);
  expect(existsSync(join(workDir, "gen-ui-command-ran"))).toBe(false);
  await capture("08-plan-command-after-reload", ".gen-decision");
}

async function verifySummaryCards(cdp: CdpClient, buildDir: string) {
  const cards = ".gen-decision";
  const ready = "document.querySelector('.composer-input')?.disabled === false";
  const consent = () =>
    cdp.evaluate("document.querySelector('[data-focus=chat-consent]').click()");
  const expand = () =>
    cdp.evaluate(
      "document.querySelectorAll('.gen-summary-snippet:not([open]) summary').forEach(el => el.click())",
    );
  const screenshot = async (width: number, state: string) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 1200,
      deviceScaleFactor: 1,
      mobile: false,
    });
    expect(await cdp.evaluate("innerWidth")).toBe(width);
    expect(
      await cdp.evaluate(`[...document.querySelectorAll(
        '.conversation, .gen-decision, .gen-summary-rows, .gen-decision button'
      )].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)`),
    ).toEqual([]);
    const directory = process.env.MARS_GEN_UI_SCREENSHOTS;
    if (!directory) return;
    await cdp.evaluate(
      `document.querySelector('${cards}').scrollIntoView({ block: 'start' })`,
    );
    const { data } = (await cdp.send("Page.captureScreenshot", {
      format: "png",
    })) as { data: string };
    await writeFile(
      join(directory, `phase3-${width}-${state}.png`),
      Buffer.from(data, "base64"),
    );
  };
  await cdp.evaluate(`(() => {
    document.querySelector('[aria-label="New session"]').click();
    const mode = document.querySelector('.mode-select');
    mode.value = 'chat';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitForCondition(cdp, ready, "summary chat composer");
  await consent();
  await cdp.evaluate(`(() => {
    const input = document.querySelector('.composer-input');
    input.value = 'Show the verification and file change summaries';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-send]').click();
  })()`);
  await waitForCondition(
    cdp,
    `document.querySelectorAll('${cards}').length === 2 && document.querySelectorAll('.gen-skeleton-lines span').length === 3`,
    "both summaries and the streaming skeleton displayed together",
  );
  const motion = `[...document.querySelectorAll('${cards}, .gen-skeleton-lines span')].map(el => getComputedStyle(el).animationName)`;
  expect(await cdp.evaluate(motion)).toEqual([
    "gen-card-enter",
    "gen-card-enter",
    "gen-skeleton-shimmer",
    "gen-skeleton-shimmer",
    "gen-skeleton-shimmer",
  ]);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  expect(await cdp.evaluate(motion)).toEqual(Array(5).fill("none"));
  await expand();
  await waitForCondition(
    cdp,
    "document.querySelectorAll('.gen-summary-snippet[open]').length === 2",
    "expanded output and file preview",
  );
  await screenshot(1360, "initial");
  await screenshot(800, "initial");
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });
  await writeFile(join(buildDir, "gen-ui-summary-release"), "");
  await waitForCondition(
    cdp,
    ready,
    "stream completed after releasing the skeleton",
  );
  const outcomes = `[...document.querySelectorAll('${cards} .gen-outcome')].map(el => el.textContent).join('|')`;
  for (const [choice, recorded] of [
    ["Accept Verdict", "Verdict accepted"],
    ["Approve Patch", "Verdict accepted|Patch approved"],
  ]) {
    await consent();
    await cdp.evaluate(
      `[...document.querySelectorAll('${cards} button')].find(button => button.textContent === ${JSON.stringify(choice)} && !button.disabled).click()`,
    );
    await waitForCondition(
      cdp,
      `${ready} && (${outcomes}) === ${JSON.stringify(recorded)}`,
      `${choice} recorded`,
    );
  }
  const session = await cdp.evaluate<string>(
    "document.querySelector('[data-session-id].active').getAttribute('data-session-id')",
  );
  await cdp.send("Page.reload");
  const selector = JSON.stringify(`[data-session-id="${session}"]`);
  await waitForCondition(
    cdp,
    `!!document.querySelector(${selector})`,
    "summary chat restored",
  );
  await cdp.evaluate(`document.querySelector(${selector}).click()`);
  await waitForCondition(
    cdp,
    `(${outcomes}) === 'Verdict accepted|Patch approved'`,
    "both decisions restored after reload",
  );
  expect(
    await cdp.evaluate(
      `document.querySelectorAll('${cards} button, .gen-skeleton').length`,
    ),
  ).toBe(0);
  await expand();
  await screenshot(1360, "after-reload");
  await screenshot(800, "after-reload");
}

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  PACKAGED_ELECTRON
    ? "installed desktop verified patch export and workbench flows"
    : "headless Electron under Xvfb enforces security/CSP and completes interactive workbench and Gen UI flows",
  async () => {
    const workDir = await mkdtemp(join(tmpdir(), "mars-shell-xvfb-"));
    const buildDir = join(workDir, "dist");
    const stateDir = join(workDir, "state");
    const connectionPath = join(stateDir, "connection.json");
    let workbench: Awaited<ReturnType<typeof serveWorkbench>> | undefined;
    let cdp: CdpClient | undefined;
    let mainCdp: CdpClient | undefined;
    let electronProc: ReturnType<typeof spawn> | undefined;

    try {
      await buildShell(buildDir);
      const entry = join(buildDir, "gen-ui-provider.cjs");
      await copyFile(
        new URL("./fixtures/gen-ui-provider.cjs", import.meta.url),
        entry,
      );
      const fixtureUrl = new URL("../fixtures/workbench.json", import.meta.url);
      const fixture = JSON.parse(
        await readFile(fixtureUrl, "utf8"),
      ) as FixtureData;
      const verifiedId = "fixture-completed-verified";
      const task = fixture.tasks.find((entry) => entry.task_id === verifiedId);
      const sampleArtifact = task?.artifacts[0];
      if (!task || !sampleArtifact)
        throw new Error("Missing task artifact fixture");
      for (const index of [1, 2, 3]) {
        task.artifacts.push({
          ...sampleArtifact,
          artifact_id: `gen-ui-overflow-${index}`,
        });
      }
      const detail = fixture.details[verifiedId];
      const record = detail?.verification.record;
      if (!detail?.diff || !record?.candidate || !record.checks[0])
        throw new Error("Missing verified patch fixture");
      detail.diff.files = detail.diff.files.map((file) => ({
        ...file,
        patch: `${file.patch.trimEnd()}\n`,
      }));
      const expectedPatch = canonicalPatchBytes(detail.diff);
      record.patch_sha256 = sha256Hex(expectedPatch);
      detail.verification.patch_sha256 = record.patch_sha256;
      Object.assign(record.checks[0], {
        kind: "host_test",
        check_id: "fixture-check",
        exit_code: 0,
      });
      detail.verification.records = [record];
      const exportDirectory = join(workDir, "exports");
      await mkdir(exportDirectory);
      const api = createFixtureOperations(fixture);
      const fixtureExport = api.export;
      let exportCalls = 0;
      api.export = async (context, params) => {
        exportCalls++;
        expect(params.review_handoff).toBe(true);
        expect(params.review_destination).toBe(await realpath(exportDirectory));
        const result = await fixtureExport(context, params);
        return {
          ...result,
          handoff: {
            source_baseline: "matches",
            destination: "outside_source",
            verdict: record,
          },
        };
      };
      const token = "xvfb-fixture-token-0123456789abcdefghijklmnop";
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      await chmod(stateDir, 0o700);
      workbench = serveWorkbench({
        api,
        token,
        port: 0,
      });

      const connection = {
        schema_version: 1,
        url: `http://127.0.0.1:${workbench.port}`,
        token,
        scope: {
          owner_id: fixture.describe.scope.owner_id,
          project_id: fixture.describe.scope.project_id,
        },
      };
      await writeFile(connectionPath, JSON.stringify(connection), {
        mode: 0o600,
      });
      await chmod(connectionPath, 0o600);

      const cdpPort = await freePort();
      const mainPort = await freePort();
      // Replace only the native folder picker, not the preload, IPC, exporter or file writes.
      const testMain = join(buildDir, "export-smoke.cjs");
      await writeFile(
        testMain,
        `const {dialog}=require("electron"); dialog.showOpenDialog=async()=>({canceled:false,filePaths:[${JSON.stringify(exportDirectory)}]}); require("./gen-ui-provider.cjs");`,
      );
      electronProc = spawn(
        "xvfb-run",
        [
          "-a",
          PACKAGED_ELECTRON ?? ELECTRON_BIN,
          ...(PACKAGED_ELECTRON ? [`--inspect=${mainPort}`] : [testMain]),
          `--connection=${connectionPath}`,
          `--remote-debugging-port=${cdpPort}`,
          "--disable-gpu",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            HOME: workDir,
            OPENROUTER_API_KEY: "offline-gen-ui-fixture",
          },
        },
      );
      if (PACKAGED_ELECTRON) {
        mainCdp = await CdpClient.connect(
          await waitForPageTarget(mainPort, 15_000, "node"),
        );
        await mainCdp.evaluate(
          `process.getBuiltinModule("module").createRequire(process.resourcesPath+"/app/main.cjs")("electron").dialog.showOpenDialog=async()=>({canceled:false,filePaths:[${JSON.stringify(exportDirectory)}]}); undefined`,
        );
      }

      const wsUrl = await waitForPageTarget(cdpPort);
      cdp = await CdpClient.connect(wsUrl);
      await cdp.send("Runtime.enable");

      await waitForCondition(
        cdp,
        "document.querySelectorAll('[data-session-id]').length >= 5",
        "live workbench sessions",
      );
      const click = async (label: string) =>
        cdp?.evaluate(
          `(() => { const b=[...document.querySelectorAll('button')].find(b=>[...b.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent).join('').trim()===${JSON.stringify(label)} || b.getAttribute('aria-label')===${JSON.stringify(label)});if(!b)throw new Error("Missing button: "+${JSON.stringify(label)});b.click();})()`,
        );
      const open = async (id: string) => {
        await cdp?.evaluate(
          `document.querySelector('[data-session-id="${id}"]').click()`,
        );
        await waitForCondition(
          cdp as CdpClient,
          "!!document.querySelector('.task-title')",
          "selected task",
        );
      };
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1024,
        height: 768,
        deviceScaleFactor: 1,
        mobile: false,
      });
      expect(
        await cdp.evaluate(
          "document.querySelector('.rail-bottom [aria-label=Settings]').getBoundingClientRect().bottom < innerHeight",
        ),
      ).toBe(true);
      await cdp.send("Emulation.clearDeviceMetricsOverride");

      // 1. Verify runtime Electron security & CSP invariants
      const securityCheck = await cdp.evaluate<{
        origin: string;
        hasRequire: boolean;
        hasProcess: boolean;
        hasIpcRenderer: boolean;
        workbenchFrozen: boolean;
        teamChatFrozen: boolean;
        workbenchKeys: string[];
        teamChatKeys: string[];
        scriptCount: number;
        fetchBlocked: boolean;
      }>(`(async () => {
        let fetchBlocked = false;
        try {
          await fetch("https://example.com/");
        } catch {
          fetchBlocked = true;
        }
        return {
          origin: window.location.origin,
          hasRequire: typeof window.require !== "undefined",
          hasProcess: typeof window.process !== "undefined",
          hasIpcRenderer: typeof window.ipcRenderer !== "undefined",
          workbenchFrozen: Object.isFrozen(window.marsWorkbench),
          teamChatFrozen: Object.isFrozen(window.marsTeamChat),
          workbenchKeys: Object.keys(window.marsWorkbench).sort(),
          teamChatKeys: Object.keys(window.marsTeamChat).sort(),
          scriptCount: document.querySelectorAll("script").length,
          fetchBlocked,
        };
      })()`);

      expect(securityCheck.origin).toBe("mars-shell://app");
      expect(securityCheck.hasRequire).toBe(false);
      expect(securityCheck.hasProcess).toBe(false);
      expect(securityCheck.hasIpcRenderer).toBe(false);
      expect(securityCheck.workbenchFrozen).toBe(true);
      expect(securityCheck.teamChatFrozen).toBe(true);
      expect(securityCheck.workbenchKeys).toEqual([...BRIDGE_METHODS].sort());
      expect(securityCheck.teamChatKeys).toEqual([...TEAM_CHAT_METHODS].sort());
      expect(securityCheck.scriptCount).toBe(1);
      expect(securityCheck.fetchBlocked).toBe(true);

      // Existing host verification and safe literal transcript rendering survive the rebuild.
      await open("fixture-completed-verified");
      await click("Review changes");
      await waitForCondition(
        cdp,
        "!!document.querySelector('.diff-file')",
        "verified README diff",
      );
      await click("Checks");
      await waitForCondition(
        cdp,
        "document.querySelector('.verification-state')?.textContent === 'verified'",
        "host verdict",
      );
      expect(
        await cdp.evaluate(
          "document.body.textContent.includes('Save verified patch')",
        ),
      ).toBe(true);
      await click("Save verified patch");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Verified patch saved to mars-review-')",
        "native verified patch export",
      );
      const folders = await readdir(exportDirectory);
      expect(folders).toHaveLength(1);
      const saved = join(exportDirectory, folders[0] ?? "missing");
      expect(
        (await readFile(join(saved, "candidate.patch"))).equals(expectedPatch),
      ).toBe(true);
      const receipt = JSON.parse(
        await readFile(join(saved, "check-receipt.json"), "utf8"),
      );
      expect(receipt.patch_sha256).toBe(sha256Hex(expectedPatch));
      expect(receipt.verdict).toEqual(record);
      expect(receipt.source_baseline).toBe("matches");
      expect(receipt.round_trip).toBe("passed");
      expect(exportCalls).toBe(1);
      await open("fixture-completed-unverified");
      await click("Checks");
      await waitForCondition(
        cdp,
        "document.querySelector('.verification-state')?.textContent === 'unverified'",
        "unverified host verdict",
      );
      expect(
        await cdp.evaluate(
          "document.body.textContent.includes('Save verified patch')",
        ),
      ).toBe(false);
      expect(await readdir(exportDirectory)).toEqual(folders);

      // Native task lifecycle, with default-deny write and execute approvals.
      await open("fixture-pending");
      expect(
        await cdp.evaluate(
          "document.querySelectorAll('.permissions input:checked').length",
        ),
      ).toBe(1);
      await click("Start session");
      await waitForCondition(
        cdp,
        "!!document.querySelector('.steer-input')",
        "running task",
      );
      await cdp.evaluate(
        `(() => {const i=document.querySelector('.steer-input');i.value='Focus on edge cases';i.dispatchEvent(new Event('input',{bubbles:true}));})()`,
      );
      await click("Send direction");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Direction sent to your agent.')",
        "steering confirmation",
      );
      await click("Cancel session");
      await waitForCondition(
        cdp,
        "document.querySelector('.task-title .status-pill')?.textContent === 'cancelled'",
        "cancelled status",
      );

      // The rail action must start a fresh session rather than reopen the selected task.
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=\"New session\"]').click()",
      );
      await waitForCondition(
        cdp,
        "!!document.querySelector('.composer-input') && !document.querySelector('.task-title')",
        "fresh composer",
      );
      await cdp.evaluate(
        `(() => {const i=document.querySelector('.composer-input');i.value='Audit Xvfb <script>xss()</script>';i.dispatchEvent(new Event('input',{bubbles:true}));})()`,
      );
      await click("Save draft");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Draft saved on this device.')",
        "local draft saved",
      );
      await cdp.send("Page.reload");
      await waitForCondition(
        cdp,
        "document.querySelectorAll('[data-session-id]').length >= 6",
        "persisted draft plus native sessions",
      );
      expect(
        await cdp.evaluate(
          "document.body.textContent.includes('Audit Xvfb <script>xss()</script>')",
        ),
      ).toBe(true);
      await click("Sessions");
      expect(
        await cdp.evaluate(
          "!!document.querySelector('[aria-label=\"Remove local copy\"]')",
        ),
      ).toBe(true);

      const finalScriptCount = await cdp.evaluate<number>(
        "document.querySelectorAll('script').length",
      );
      expect(finalScriptCount).toBe(1);
      if (!PACKAGED_ELECTRON) {
        await verifyGenUI(cdp, buildDir);
        await verifyDecisionCards(cdp, workDir);
        await verifySummaryCards(cdp, buildDir);
      }
    } finally {
      mainCdp?.close();
      cdp?.close();
      if (electronProc && !electronProc.killed) {
        electronProc.kill("SIGTERM");
        await Bun.sleep(200);
        if (electronProc.exitCode === null) electronProc.kill("SIGKILL");
      }
      workbench?.stop(true);
      await rm(workDir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  "desktop reconnects restore completed reviews and preserve session and model state",
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "mars-desktop-regressions-"),
    );
    let child: ReturnType<typeof spawn> | undefined;
    let cdp: CdpClient | undefined;
    try {
      const dist = join(directory, "dist");
      await buildShell(dist);
      const built = await Bun.build({
        entrypoints: [
          new URL("./fixtures/desktop-harness.ts", import.meta.url).pathname,
        ],
        outdir: join(dist, "renderer"),
        naming: "renderer.js",
        target: "browser",
        format: "esm",
        plugins: [
          {
            name: "projection-only",
            setup(build) {
              build.onResolve({ filter: /^@mars\/ui-core$/ }, () => ({
                path: new URL(
                  "../../../packages/ui-core/src/projection.ts",
                  import.meta.url,
                ).pathname,
              }));
            },
          },
        ],
      });
      if (!built.success) throw new Error(built.logs.join("\n"));
      const port = await freePort();
      child = spawn(
        "xvfb-run",
        [
          "-a",
          ELECTRON_BIN,
          join(dist, "main.cjs"),
          `--remote-debugging-port=${port}`,
          "--disable-gpu",
        ],
        {
          stdio: "ignore",
          env: {
            ...process.env,
            HOME: directory,
            MARS_SHELL_CONNECTION: join(directory, "not-connected"),
          },
        },
      );
      cdp = await CdpClient.connect(await waitForPageTarget(port));
      await waitForCondition(cdp, "!!window.marsUITest", "test renderer");
      await cdp.evaluate("window.marsUITest.ready");
      await cdp.evaluate(
        `(()=>{const i=document.querySelector('.composer-input');i.value='Keep this unsaved prompt';i.dispatchEvent(new Event('input',{bubbles:true}));window.marsUITest.changeProject('first-project');})()`,
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.sidebar-footer').textContent.includes('first-project')",
        "same-project reconnect",
      );
      expect(
        await cdp.evaluate("document.querySelector('.composer-input').value"),
      ).toBe("Keep this unsaved prompt");
      await cdp.evaluate("window.marsUITest.changeProject('second-project')");
      await waitForCondition(
        cdp,
        "document.querySelector('.sidebar-footer').textContent.includes('second-project')",
        "project switch",
      );
      expect(
        await cdp.evaluate("document.querySelector('.composer-input').value"),
      ).toBe("");
      await cdp.evaluate(
        `document.querySelector('[data-session-id="01234567-89ab-4cde-8fab-0123456789ab"]').click()`,
      );
      expect(
        await cdp.evaluate("document.querySelector('.mode-select').value"),
      ).toBe("chat");
      expect(
        await cdp.evaluate(
          "document.querySelector('.message.user .message-text').textContent",
        ),
      ).toContain("**literal**");
      expect(
        await cdp.evaluate(
          "document.querySelector('.message.assistant .rich-content strong').textContent",
        ),
      ).toBe("assistant");
      await cdp.evaluate(
        "document.querySelector('[data-artifact-card]').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.artifact-workspace code').textContent",
        ),
      ).toBe("<script>unsafe</script>");
      await cdp.evaluate(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}))",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.artifact-workspace') === null && document.activeElement.hasAttribute('data-artifact-card')",
        ),
      ).toBe(true);
      await cdp.evaluate(
        `(()=>{const i=document.querySelector('.composer-input');i.value='Continue the earlier request';i.dispatchEvent(new Event('input',{bubbles:true}));const c=document.querySelector('.composer-wrap .check-label input');c.checked=true;c.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('[data-send]').click();})()`,
      );
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Continued the existing conversation')",
        "continued host conversation",
      );
      expect(await cdp.evaluate("window.marsUITest.sent[0].id")).toBe(
        "01234567-89ab-4cde-8fab-0123456789ab",
      );
      expect(await cdp.evaluate("window.marsUITest.sent[0].seenMessages")).toBe(
        2,
      );
      expect(
        await cdp.evaluate(
          "JSON.parse(localStorage.getItem('mars.desktop.v1')).sessions[0].mode",
        ),
      ).toBe("chat");

      await cdp.evaluate(
        `document.querySelector('[data-session-id="fixture-completed-verified"]').click()`,
      );
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Paged activity 2')",
        "all byte-limited event pages",
      );
      expect(
        await cdp.evaluate("window.marsUITest.eventCursors.slice(-4)"),
      ).toEqual([null, "paged-event-0", "paged-event-1", "paged-event-2"]);
      expect(
        await cdp.evaluate("Object.values(window.marsUITest.artifactCalls)"),
      ).toEqual([1, 1, 1]);
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Review changes')).click()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.eventCursors.length >= 5",
        "review details refresh",
      );
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Refresh details').click()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.eventCursors.length >= 6",
        "unchanged detail refresh",
      );
      expect(
        await cdp.evaluate("Object.values(window.marsUITest.artifactCalls)"),
      ).toEqual([1, 1, 1]);

      await cdp.evaluate("window.marsUITest.changeProject('second-project')");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Paged activity 2')",
        "completed task activity after reconnect",
      );
      expect(
        await cdp.evaluate("Object.values(window.marsUITest.artifactCalls)"),
      ).toEqual([2, 2, 2]);
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Changes').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.diff-file')?.textContent.includes('README.md')",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Checks').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.verification-state')?.textContent",
        ),
      ).toBe("verified");

      await cdp.evaluate(
        `document.querySelector('[data-session-id="fixture-pending"]').click()`,
      );
      await waitForCondition(
        cdp,
        "!!document.querySelector('[data-model-choice]')",
        "pending model controls",
      );
      await cdp.evaluate(
        "(()=>{const s=document.querySelector('[data-model-choice]');s.value='paid';s.dispatchEvent(new Event('change',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('[aria-label=\"Paid model ID\"]');i.value='unknown-model';i.dispatchEvent(new Event('input',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-paid-rates]').textContent",
        ),
      ).toContain("rates unavailable");
      expect(
        await cdp.evaluate(
          "document.querySelector('.model-launch .check-label input').disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('[aria-label=\"Paid model ID\"]');i.value='host-paid-model';i.dispatchEvent(new Event('input',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-paid-rates]').textContent",
        ),
      ).toBe(
        "host-paid-model via fixture: input $3 / 1M tokens · output $15 / 1M tokens.",
      );
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(true);
      expect(
        await cdp.evaluate("document.body.textContent.includes('$5 budget')"),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('.model-launch .check-label input');i.checked=true;i.dispatchEvent(new Event('change',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(false);
      await cdp.evaluate("window.marsUITest.setPaidOutputRate(30)");
      await waitForCondition(
        cdp,
        "document.querySelector('[data-paid-rates]').textContent.includes('output $30 / 1M tokens')",
        "updated host model rates",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.model-launch .check-label input').checked",
        ),
      ).toBe(false);
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('.model-launch .check-label input');i.checked=true;i.dispatchEvent(new Event('change',{bubbles:true}));Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).click();})()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.starts.length === 1 && document.querySelector('.status-pill.running')",
        "paid task launch",
      );
      expect(await cdp.evaluate("window.marsUITest.starts[0].model_id")).toBe(
        "host-paid-model",
      );
      expect(
        await cdp.evaluate(
          "window.marsUITest.starts[0].approved_model_pricing",
        ),
      ).toEqual({
        model_id: "host-paid-model",
        provider_id: "fixture",
        input_per_million_usd: 3,
        output_per_million_usd: 30,
      });

      await cdp.evaluate(
        "document.querySelector('[aria-label=\"New session\"]').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-model-choice]').value",
        ),
      ).toBe("default");
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('.composer-input');i.value='Use the host default model';i.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('[data-send]').click();})()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.starts.length === 2",
        "default task launch",
      );
      expect(
        await cdp.evaluate("'model_id' in window.marsUITest.starts[1]"),
      ).toBe(false);
      await cdp.evaluate("window.marsUITest.useLegacyHost()");
      await waitForCondition(
        cdp,
        "window.marsUITest.legacyFallbacks > 0",
        "legacy describe fallback",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.legacyListFallbacks > 0",
        "legacy task list fallback after an unavailable metadata response",
      );
      await cdp.evaluate(
        "document.querySelector('[aria-label=\"New session\"]').click()",
      );
      await cdp.evaluate(
        "(()=>{const s=document.querySelector('[data-model-choice]');s.value='paid';s.dispatchEvent(new Event('change',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-paid-rates]').textContent",
        ),
      ).toContain("rates unavailable");
      expect(
        await cdp.evaluate(
          "document.querySelector('.model-launch .check-label input').disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const s=document.querySelector('[data-model-choice]');s.value='default';s.dispatchEvent(new Event('change',{bubbles:true}));const i=document.querySelector('.composer-input');i.value='Use an older host';i.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('[data-send]').click();})()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.starts.length === 3",
        "legacy host default task launch",
      );
      expect(
        await cdp.evaluate(
          "'approved_model_pricing' in window.marsUITest.starts[2] || 'model_id' in window.marsUITest.starts[2]",
        ),
      ).toBe(false);
      const botScreenshots = process.env.MARS_BOT_SESSION_SCREENSHOTS;
      const captureBotView = async (name: string) => {
        if (!botScreenshots || !cdp) return;
        const screenshot = (await cdp.send("Page.captureScreenshot", {
          format: "png",
        })) as { data: string };
        await writeFile(
          join(botScreenshots, `${name}.png`),
          Buffer.from(screenshot.data, "base64"),
        );
      };
      if (botScreenshots)
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 1050,
          deviceScaleFactor: 1,
          mobile: false,
        });
      await cdp.evaluate(
        `[...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('MARS')).click()`,
      );
      const sidebar = await cdp.evaluate<string>(
        "document.querySelector('.sidebar-scroll').textContent",
      );
      expect(sidebar).toContain("Review the orbit plan");
      expect(sidebar).toContain("Approve launch checklist");
      expect(sidebar).not.toContain("Existing chat");
      expect(sidebar).not.toContain("Validate flight telemetry");
      expect(sidebar).not.toContain("Diagnose antenna signal");
      expect(
        await cdp.evaluate(
          "document.querySelector('.page-content').textContent",
        ),
      ).not.toContain("Existing chat");
      await cdp.evaluate(
        `document.querySelector('.page-content [aria-label="Move Launch checks up"]').click()`,
      );
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content .folder-heading strong').textContent==='Launch checks'`,
        "folder reorder",
      );
      await cdp.evaluate(`(()=>{
        const headings=document.querySelectorAll('.page-content .folder-heading');
        const dataTransfer=new DataTransfer();
        headings[1].dispatchEvent(new DragEvent('dragstart',{dataTransfer,bubbles:true}));
        headings[0].dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}));
      })()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content .folder-heading strong').textContent==='Orbit planning'`,
        "folder drag reorder",
      );
      await cdp.evaluate(`document.querySelector('.page-content [aria-label="Edit Orbit planning"]').click();
        document.querySelector('[role=dialog] [aria-label="Folder name"]').value='Orbital work';
        document.querySelector('[aria-label="Folder icon: custom"]').click();
        document.querySelector('[aria-label="Custom folder icon"]').value='🌙';
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Save folder').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content [aria-label="Orbital work"]').textContent.includes('🌙')`,
        "folder rename and icon",
      );
      await cdp.evaluate(
        `[...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('New bot session')).click()`,
      );
      await waitForCondition(
        cdp,
        `!!document.querySelector('[aria-label="Session model"]')`,
        "bot launch catalogs",
      );
      expect(
        await cdp.evaluate(
          `document.querySelector('[aria-label="Approve paid model usage"]').getClientRects().length`,
        ),
      ).toBe(0);
      await captureBotView("bot-session-composer");
      await cdp.evaluate(`(()=>{
        document.querySelector('[aria-label="Session title"]').value='Launch from catalog';
        document.querySelector('[aria-label="Session prompt"]').value='Check the telemetry.';
        document.querySelector('.parent-skills input').click();
        [...document.querySelectorAll('[role=dialog] label')].find(l=>l.textContent==='Edit files').querySelector('input').click();
        const model=document.querySelector('[aria-label="Session model"]');model.value='host-paid-model';model.dispatchEvent(new Event('change'));
        document.querySelector('[aria-label="Session folder"]').value='fixture-orbit';
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Create and start').click();
      })()`);
      await waitForCondition(
        cdp,
        `document.querySelector('[role=dialog] [role=status]').textContent.includes('Approve the paid model')`,
        "paid model consent guard",
      );
      await cdp.evaluate(`document.querySelector('[aria-label="Approve paid model usage"]').checked=true;
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Create and start').click()`);
      await waitForCondition(
        cdp,
        `!document.querySelector('[role=dialog]') && document.querySelector('.task-title h1')?.textContent==='Launch from catalog'`,
        "bot launch",
      );
      expect(
        await cdp.evaluate("window.marsUITest.starts.at(-1)"),
      ).toMatchObject({
        model_id: "host-paid-model",
        skill_ids: ["flight-review", "orbit-planning"],
        approvals: { read: true, write: true, execute: false },
        approved_model_pricing: {
          model_id: "host-paid-model",
          input_per_million_usd: 3,
          output_per_million_usd: 15,
        },
      });
      await cdp.evaluate(`document.querySelector('.rail [aria-label="Sessions"]').click();
        const s=document.querySelector('[aria-label="Move Launch from catalog to folder"]');s.value='fixture-launch';s.dispatchEvent(new Event('change'))`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content [aria-label="Launch checks"]').textContent.includes('Launch from catalog')`,
        "session folder assignment",
      );
      await cdp.evaluate(`document.querySelector('.page-content [aria-label="Delete Launch checks"]').click();
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Delete folder').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content [aria-label=Unfiled]').textContent.includes('Launch from catalog')`,
        "unfile on delete",
      );
      await cdp.evaluate(`[...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('Create folder')).click();
        document.querySelector('[aria-label="Folder name"]').value='Payload';
        document.querySelector('[aria-label="Folder icon: shield"]').click();
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Save folder').click()`);
      await waitForCondition(
        cdp,
        `!!document.querySelector('.page-content [aria-label=Payload] svg')`,
        "create curated folder",
      );
      await cdp.evaluate(
        `document.querySelector('.rail [aria-label="Dashboard"]').click()`,
      );
      const dashboard = await cdp.evaluate<string>(
        "document.querySelector('.dashboard').textContent",
      );
      await captureBotView("bot-session-dashboard");
      expect(dashboard).toContain("Review the orbit plan");
      expect(dashboard).toContain("Validate flight telemetry");
      expect(dashboard).toContain("Launch from catalog");
      expect(dashboard).toContain("orbit-planning");
      expect(dashboard).not.toContain("Existing chat");
      await cdp.evaluate(
        `const botFilter=document.querySelector('[aria-label="Filter dashboard by bot"]');botFilter.value='mission-control';botFilter.dispatchEvent(new Event('change'))`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.dashboard-table tbody').textContent",
        ),
      ).not.toContain("Launch from catalog");
      await cdp.evaluate(
        `document.querySelector('[data-focus="dashboard-status:completed"]').click()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.dashboard-table tbody').textContent",
        ),
      ).not.toContain("Diagnose antenna signal");
      await cdp.evaluate(
        `[...document.querySelectorAll('.dashboard-session')].find(b=>b.textContent==='Validate flight telemetry').click()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.sidebar-scroll').textContent",
        ),
      ).not.toContain("Launch from catalog");
      await cdp.evaluate(
        `[...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('My Sessions')).click()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.page-content').textContent",
        ),
      ).toContain("Continue the earlier request");
      expect(
        await cdp.evaluate(
          "document.querySelector('.page-content').textContent",
        ),
      ).not.toContain("Validate flight telemetry");
      await cdp.evaluate(`[...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('Mission Control')).click();
        [...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('New bot session')).click()`);
      await waitForCondition(
        cdp,
        `!!document.querySelector('.parent-skills input')`,
        "parent skills for Mission Control",
      );
      expect(
        await cdp.evaluate(`(()=>{
          const all=document.querySelector('.parent-skills input');
          const flight=document.querySelector('.skill-options input[value="flight-review"]');
          const orbit=document.querySelector('.skill-options input[value="orbit-planning"]');
          all.click();
          const result=[all.checked,flight.checked,orbit.checked];
          flight.click();
          return [...result,all.checked];
        })()`),
      ).toEqual([true, true, false, false]);
      await cdp.evaluate(`document.querySelector('[aria-label="Session title"]').value='Automatic skills';
        document.querySelector('[aria-label="Session prompt"]').value='Review telemetry.';
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Create and start').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.task-title h1')?.textContent==='Automatic skills'`,
        "launch without explicit skill selection",
      );
      expect(
        await cdp.evaluate(`"skill_ids" in window.marsUITest.starts.at(-1)`),
      ).toBe(false);
      await cdp.evaluate(`document.querySelector('[aria-label="Bots"]').click();
        document.querySelector('[aria-label="Edit Mission Control"]').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.bot-editor input[value="flight-review"]')?.checked === true`,
        "saved parent skill in bot editor",
      );
      await cdp.evaluate(`document.querySelector('.bot-editor input[value="flight-review"]').click();
        [...document.querySelectorAll('.bot-editor button')].find(b=>b.textContent==='Save changes').click();
        [...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('Mission Control')).click();
        [...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('New bot session')).click()`);
      await waitForCondition(
        cdp,
        `!!document.querySelector('.parent-skills input')`,
        "load composer after clearing saved parent skills",
      );
      expect(
        await cdp.evaluate(`(()=>{
        const all=document.querySelector('.parent-skills input');
        all.click();
        return [all.disabled, all.checked, all.parentElement.textContent, document.querySelectorAll('.skill-options input:checked').length];
      })()`),
      ).toEqual([true, false, "All skills from parent bot (0)", 0]);
    } finally {
      cdp?.close();
      if (child && child.exitCode === null) child.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    }
  },
  45_000,
);
