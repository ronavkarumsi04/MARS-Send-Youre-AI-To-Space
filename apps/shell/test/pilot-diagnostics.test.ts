import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type IpcEventLike,
  registerPilotDiagnosticsBridge,
} from "../src/main/ipc";
import { createSetupJournal, observeBridge } from "../src/main/setup-journal";
import { renderPilotDiagnostics } from "../src/renderer/pilot-diagnostics-view";
import {
  PILOT_DIAGNOSTICS_CHANNEL,
  type PilotDiagnosticsRequest,
} from "../src/shared/pilot-diagnostics";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";

const config = {
  endpoint: "https://pilot.example.test/report",
  appVersion: "1.2.3",
  platform: "linux" as const,
};

test("pilot sharing is off by default and cannot enable without an HTTPS endpoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-pilot-"));
  const path = join(directory, "setup-journal.json");
  const send = mockFetch();
  try {
    const configured = createSetupJournal(path, undefined, {
      ...config,
      fetch: send.fetch,
    });
    await configured.count("auth_failed");
    expect(await configured.pilot.request("preview")).toEqual({
      enabled: false,
      available: true,
    });
    await configured.pilot.request({ send: "{}" });
    expect(send.requests).toHaveLength(0);
    expect(await configured.snapshot()).toEqual({
      milestones: {},
      issues: { auth_failed: 1 },
    });
    const enable = await configured.pilot.request("enable");
    expect(enable).toEqual({ enabled: true, available: true });

    for (const endpoint of [
      undefined,
      "http://pilot.example.test",
      "https://key@pilot.example.test",
    ]) {
      const journal = createSetupJournal(
        join(directory, "off.json"),
        undefined,
        {
          ...config,
          endpoint,
          fetch: send.fetch,
        },
      );
      expect(await journal.pilot.request("enable")).toEqual({
        available: false,
        enabled: false,
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function mockFetch() {
  const requests: { url: string; init: RequestInit }[] = [];
  return {
    requests,
    fetch: async (url: URL, init: RequestInit) => {
      requests.push({ url: url.href, init });
      return new Response(null, { status: 204 });
    },
  };
}

test("only the reviewed aggregate JSON is sent and successfully sent counts are cleared", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-pilot-"));
  const path = join(directory, "private-repo-setup.json");
  const transport = mockFetch();
  const open = () =>
    createSetupJournal(path, () => new Date("2026-11-25T00:00:00Z"), {
      ...config,
      fetch: transport.fetch,
    });
  try {
    const journal = open();
    await journal.mark("opened");
    await journal.count("credits");
    await journal.pilot.request("enable");
    await Promise.all([
      journal.count("network"),
      journal.count("network"),
      journal.count("sk-or-fake-key" as never),
    ]);
    observeBridge(journal, "tasks.start", {
      ok: false,
      error: {
        kind: "model_unavailable",
        message: "private /repo prompt code",
      },
    } as never);
    await journal.snapshot();
    const reopened = open();
    const initial = await reopened.pilot.request("preview");
    if (!initial.preview) throw new Error("Expected a preview");
    await reopened.count("network");
    const refreshed = await reopened.pilot.request({ send: initial.preview });
    expect(refreshed.message).toBe(
      "The report changed. Review it before sending.",
    );
    expect(transport.requests).toHaveLength(0);
    if (!refreshed.preview) throw new Error("Expected an updated preview");
    expect(JSON.parse(refreshed.preview)).toEqual({
      appVersion: "1.2.3",
      platform: "linux",
      installId: expect.stringMatching(/^[\da-f-]{36}$/),
      failures: { network: 3, task_model_unavailable: 1 },
    });
    expect(await reopened.pilot.request({ send: refreshed.preview })).toEqual({
      available: true,
      enabled: true,
      message: "Pilot diagnostics sent.",
    });
    expect(transport.requests).toEqual([
      {
        url: config.endpoint,
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "omit",
          redirect: "error",
          body: refreshed.preview,
          signal: expect.any(AbortSignal),
        },
      },
    ]);
    expect(await open().pilot.request("preview")).toEqual({
      available: true,
      enabled: true,
    });
    expect((await reopened.snapshot()).issues).toEqual({
      credits: 1,
      network: 3,
      task_model_unavailable: 1,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("opt-out aborts an in-flight request and clears the pending counts across restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-pilot-"));
  const path = join(directory, "setup-journal.json");
  const started = Promise.withResolvers<AbortSignal>();
  const transport = {
    ...config,
    fetch: async (_url: URL, init: RequestInit): Promise<Response> => {
      if (!init.signal) throw new Error("Expected abort signal");
      const signal = init.signal;
      started.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  };
  try {
    const journal = createSetupJournal(path, undefined, transport);
    await journal.pilot.request("enable");
    await journal.count("auth_failed");
    const { preview } = await journal.pilot.request("preview");
    if (!preview) throw new Error("Expected a preview");
    const sending = journal.pilot.request({ send: preview });
    const signal = await started.promise;
    expect(await journal.pilot.request("disable")).toEqual({
      available: true,
      enabled: false,
    });
    expect(signal.aborted).toBe(true);
    await sending;
    const reopened = createSetupJournal(path, undefined, transport);
    expect(await reopened.pilot.request({ send: preview })).toEqual({
      available: true,
      enabled: false,
    });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      milestones: {},
      issues: { auth_failed: 1 },
    });
    await reopened.pilot.request("enable");
    await reopened.count("auth_failed");
    expect((await reopened.pilot.request("preview")).preview).not.toBe(preview);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an already-open journal cannot restore pilot sharing after another instance opts out", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-pilot-"));
  const path = join(directory, "setup-journal.json");
  const transport = mockFetch();
  const open = () =>
    createSetupJournal(path, undefined, { ...config, fetch: transport.fetch });
  try {
    const first = open();
    await first.pilot.request("enable");
    await first.count("auth_failed");

    const second = open();
    const { preview } = await second.pilot.request("preview");
    if (!preview) throw new Error("Expected a preview");
    await first.pilot.request("disable");
    await second.count("network");

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      milestones: {},
      issues: { auth_failed: 1, network: 1 },
    });
    expect(await second.pilot.request({ send: preview })).toEqual({
      available: true,
      enabled: false,
    });
    expect(transport.requests).toHaveLength(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("pilot IPC requires the trusted main frame and accepts only fixed actions", async () => {
  const frame = { url: "mars-shell://app/index.html" };
  const sender = { mainFrame: frame };
  const calls: PilotDiagnosticsRequest[] = [];
  const handlers = new Map<
    string,
    (event: IpcEventLike, payload: unknown) => unknown
  >();
  registerPilotDiagnosticsBridge(
    {
      handle: (channel, listen) => {
        expect(channel).toBe(PILOT_DIAGNOSTICS_CHANNEL);
        handlers.set(channel, listen);
      },
    },
    {
      request: async (request) => {
        calls.push(request);
        return { available: true, enabled: false };
      },
    },
    { trustedOrigin: "mars-shell://app", trustedContents: sender },
  );
  const handler = handlers.get(PILOT_DIAGNOSTICS_CHANNEL);
  if (!handler) throw new Error("Expected an IPC handler");
  const trusted = { sender, senderFrame: frame };
  expect(
    handler({ sender, senderFrame: { ...frame } }, "enable"),
  ).toBeUndefined();
  expect(
    handler(trusted, { send: "{}", url: config.endpoint }),
  ).toBeUndefined();
  await handler(trusted, "preview");
  expect(calls).toEqual(["preview"]);
});

test("Settings renders the exact preview and requires a separate send action", async () => {
  const payload = '{ "failures": { "network": 2 } }';
  const calls: PilotDiagnosticsRequest[] = [];
  const section = renderPilotDiagnostics(new MiniDocument(), {
    request: async (request) => {
      calls.push(request);
      if (request === "enable")
        return { available: true, enabled: true, preview: payload };
      return { available: true, enabled: false };
    },
  }) as MiniElement;
  const control = (key: string) =>
    findAll(
      section,
      (el) => el.getAttribute("data-focus-key") === `pilot-diagnostics-${key}`,
    )[0];
  const toggle = control("toggle");
  const send = control("send");
  if (!toggle || !send) throw new Error("Expected sharing controls");
  await Promise.resolve();
  expect(toggle.checked).toBe(false);
  expect(send.disabled).toBe(true);
  toggle.checked = true;
  toggle.dispatch("change");
  await Promise.resolve();
  expect(calls).toEqual(["preview", "enable"]);
  expect(section.textContent).toContain(payload);
  expect(send.disabled).toBe(false);
  send.click();
  expect(calls).toEqual(["preview", "enable", { send: payload }]);
});
