import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { BridgeResult } from "../shared/methods";
import type {
  PilotDiagnosticsApi,
  PilotDiagnosticsState,
} from "../shared/pilot-diagnostics";
import {
  PROVIDER_ISSUES,
  type ProviderIssue,
  SETUP_MILESTONES,
  type SetupMilestone,
  type SetupSummary,
} from "../shared/setup";

export type SetupJournal = {
  mark(milestone: SetupMilestone): Promise<void>;
  count(issue: ProviderIssue): Promise<void>;
  snapshot(): Promise<SetupSummary>;
  pilot: PilotDiagnosticsApi;
};

type Pilot = {
  installId: string;
  failures: SetupSummary["issues"];
};
type JournalState = SetupSummary & { pilot?: Pilot };
type PilotOptions = {
  endpoint: string | undefined;
  appVersion: string;
  platform: NodeJS.Platform;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
};

function parseCounts(raw: unknown): SetupSummary["issues"] {
  const counts: SetupSummary["issues"] = {};
  for (const key of PROVIDER_ISSUES) {
    const value = (raw as Record<string, unknown> | undefined)?.[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
      counts[key] = value;
  }
  return counts;
}

function parse(raw: unknown): JournalState {
  const summary: JournalState = { milestones: {}, issues: {} };
  if (!raw || typeof raw !== "object") return summary;
  const { milestones, issues, pilot } = raw as Record<string, unknown>;
  for (const key of SETUP_MILESTONES) {
    const value = (milestones as Record<string, unknown> | undefined)?.[key];
    if (typeof value === "string" && !Number.isNaN(Date.parse(value)))
      summary.milestones[key] = new Date(value).toISOString();
  }
  summary.issues = parseCounts(issues);
  if (pilot && typeof pilot === "object") {
    const { installId, failures } = pilot as Record<string, unknown>;
    if (
      typeof installId === "string" &&
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(
        installId,
      )
    )
      summary.pilot = { installId, failures: parseCounts(failures) };
  }
  return summary;
}

function pilotEndpoint(raw?: string): URL | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password) return url;
  } catch {}
}

/** Records first-time setup milestones and provider failure counts in one private file. */
export function createSetupJournal(
  path: string,
  now: () => Date = () => new Date(),
  options?: PilotOptions,
): SetupJournal {
  const endpoint = pilotEndpoint(options?.endpoint);
  let activeSend: AbortController | undefined;
  let revocations = 0;
  let state: Promise<JournalState> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const read = () => {
    state ??= readFile(path, "utf8")
      .then((text) => parse(JSON.parse(text)))
      .catch(() => parse(undefined));
    return state;
  };
  const update = (change: (summary: JournalState) => boolean) => {
    const next = queue.then(async () => {
      const summary = structuredClone(await read());
      if (!change(summary)) return;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(summary), {
          mode: 0o600,
          flag: "wx",
        });
        await rename(temp, path);
        state = Promise.resolve(summary);
      } finally {
        await rm(temp, { force: true });
      }
    });
    queue = next.catch(() => {});
    return next;
  };
  const readPilot = async () => {
    await queue;
    return (await read()).pilot;
  };
  const preview = (pilot: Pilot | undefined) => {
    if (!endpoint || !options || !pilot || !Object.keys(pilot.failures).length)
      return undefined;
    return JSON.stringify(
      {
        appVersion: options.appVersion,
        platform: options.platform,
        installId: pilot.installId,
        failures: parseCounts(pilot.failures),
      },
      null,
      2,
    );
  };
  const report = async (message?: string): Promise<PilotDiagnosticsState> => {
    const pilot = await readPilot();
    const payload = preview(pilot);
    return {
      enabled: Boolean(pilot),
      available: Boolean(endpoint),
      ...(payload ? { preview: payload } : {}),
      ...(message ? { message } : {}),
    };
  };
  const send = async (reviewed: string) => {
    const revocation = revocations;
    const pilot = await readPilot();
    if (!endpoint || !pilot || activeSend || revocation !== revocations)
      return report();
    const body = preview(pilot);
    if (!body || body !== reviewed)
      return report("The report changed. Review it before sending.");
    const controller = new AbortController();
    activeSend = controller;
    try {
      const response = await (options?.fetch ?? fetch)(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10_000),
        ]),
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok) return report("Could not send diagnostics. Try again.");
      if (controller.signal.aborted) return report();
      await update((summary) => {
        if (summary.pilot?.installId !== pilot.installId) return false;
        for (const key of PROVIDER_ISSUES) {
          const remaining =
            (summary.pilot.failures[key] ?? 0) - (pilot.failures[key] ?? 0);
          if (remaining > 0) summary.pilot.failures[key] = remaining;
          else delete summary.pilot.failures[key];
        }
        return true;
      });
      return report("Pilot diagnostics sent.");
    } catch {
      return controller.signal.aborted
        ? report()
        : report("Could not send diagnostics. Try again.");
    } finally {
      if (activeSend === controller) activeSend = undefined;
    }
  };
  return {
    mark: (milestone) =>
      update((summary) => {
        if (summary.milestones[milestone]) return false;
        summary.milestones[milestone] = now().toISOString();
        return true;
      }).catch(() => {}),
    count: (issue) =>
      update((summary) => {
        if (!PROVIDER_ISSUES.includes(issue)) return false;
        const increment = (counts: SetupSummary["issues"]) => {
          counts[issue] = Math.min(
            (counts[issue] ?? 0) + 1,
            Number.MAX_SAFE_INTEGER,
          );
        };
        increment(summary.issues);
        if (endpoint && summary.pilot) increment(summary.pilot.failures);
        return true;
      }).catch(() => {}),
    snapshot: async () => {
      await queue;
      const { milestones, issues } = await read();
      return structuredClone({ milestones, issues });
    },
    pilot: {
      async request(request) {
        if (request === "preview") return report();
        if (typeof request === "object") return send(request.send);
        if (request === "disable") {
          revocations++;
          activeSend?.abort();
          activeSend = undefined;
        }
        try {
          await update((summary) => {
            if (request === "enable") {
              if (summary.pilot || !endpoint) return false;
              summary.pilot = { installId: randomUUID(), failures: {} };
            } else {
              if (!summary.pilot) return false;
              delete summary.pilot;
            }
            return true;
          });
          return report();
        } catch {
          return report("Could not save your sharing setting. Try again.");
        }
      },
    },
  };
}

/** Derives task milestones from bridge results the main process already sees. */
export function observeBridge(
  journal: SetupJournal,
  method: unknown,
  result: BridgeResult<unknown>,
): void {
  if (result.ok) {
    if (method === "tasks.create") void journal.mark("first_task_created");
    if (method === "tasks.start") void journal.mark("first_task_started");
    if (
      method === "tasks.export" &&
      (result.result as { verified?: unknown } | null)?.verified === true
    )
      void journal.mark("first_verified_export");
    return;
  }
  if (
    (method === "tasks.start" || method === "tasks.resume") &&
    result.error.kind === "model_unavailable"
  )
    void journal.count("task_model_unavailable");
}
