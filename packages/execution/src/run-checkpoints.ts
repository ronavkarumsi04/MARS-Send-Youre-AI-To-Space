import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import type { CustomTool, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { z } from "zod";

const stepSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().min(1),
  call: z.string().min(1),
});
const receiptSchema = z.object({
  step: z.string(),
  text: z.string().nullable(),
});
const verificationLookup = z.object({ action: z.enum(["show", "checks"]) });

const uncertain =
  "Interrupted during tool execution. Its effects are unknown. Inspect the workspace or external service before continuing; do not repeat this action.";

// Unknown tools (including MCP) are assumed to have side effects.
const readOnly = new Set([
  "mars_read",
  "mars_grep",
  "mars_history",
  "mars_inbox",
  "mars_members",
  "mars_children",
  "mars_results",
  "mars_findings",
  "mars_browse_result",
  "mars_watch_evidence",
  "mars_proposals",
  "mars_graph_query",
  "mars_team_context",
  "mars_list_models_and_skills",
]);

type Step = z.infer<typeof stepSchema> & { text?: string | null };

export interface RunResume {
  steeringIds: readonly string[];
  reviewedInterruption: boolean;
}

/** Reconcile the active branch before the SDK strips unmatched tool calls. */
export function runCheckpoints(
  manager: SessionManager,
  resume: RunResume | undefined,
  lifecycle: {
    readHooks: boolean;
    abort(error: unknown): void;
    check(signal?: AbortSignal): Promise<void>;
  },
) {
  const branch = manager.getBranch();
  const start = branch.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === "mars.run",
  );
  const steps = new Map<string, Step>();
  const replay = new Map<string, Step>();
  const steering = new Set<string>();
  const missing = new Map<string, Step>();
  let final: { content: string; id: string } | undefined;
  let finished: string | undefined;
  for (const entry of start < 0 ? [] : branch.slice(start)) {
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "toolResult") missing.delete(message.toolCallId);
      if (message.role === "user" || message.role === "assistant")
        final =
          message.role === "assistant" &&
          message.stopReason === "stop" &&
          message.responseId
            ? {
                id: entry.id,
                content: message.content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join(""),
              }
            : undefined;
      continue;
    }
    if (entry.type !== "custom") continue;
    switch (entry.customType) {
      case "mars.run":
      case "mars.continue":
        final = undefined;
        finished = undefined;
        for (const id of z.array(z.string()).parse(entry.data))
          steering.add(id);
        break;
      case "mars.run_end":
        finished = entry.id;
        if (entry.data !== "completed") final = undefined;
        break;
      case "mars.step": {
        const step = stepSchema.parse(entry.data);
        steps.set(entry.id, step);
        missing.set(step.call, step);
        break;
      }
      case "mars.receipt": {
        const receipt = receiptSchema.parse(entry.data);
        const step = steps.get(receipt.step);
        if (!step || step.text !== undefined)
          throw new Error("Invalid execution checkpoint.");
        step.text = receipt.text;
        break;
      }
    }
  }
  const newSteering =
    resume?.steeringIds.filter((id) => !steering.has(id)) ?? [];
  // The host may have died after run_end but before committing the task.
  // A reviewed continuation with new steering still inherits its receipts.
  const continuing = start >= 0 && (!finished || resume?.reviewedInterruption);
  const pending = [...steps].filter(([, step]) => step.text === undefined);
  if (continuing) {
    for (const step of steps.values()) replay.set(step.key, step);
    for (const step of missing.values()) {
      manager.appendMessage({
        role: "toolResult",
        toolCallId: step.call,
        toolName: step.name,
        timestamp: Date.now(),
        isError: step.text == null,
        content: [{ type: "text", text: step.text ?? uncertain }],
      });
    }
  }

  async function persist(type: string, data: unknown) {
    try {
      const id = manager.appendCustomEntry(type, data);
      await manager.flush();
      return id;
    } catch (error) {
      // The SDK converts ordinary tool exceptions to model-visible errors.
      // A failed journal write must instead stop all subsequent dispatch.
      lifecycle.abort(error);
      throw new Error("Execution checkpoint persistence failed.");
    }
  }

  let first = true;
  return {
    begin() {
      if (first && continuing && pending.length && !newSteering.length)
        return {
          status: "paused" as const,
          content: `${uncertain} Send steering instructions, then resume.`,
        };
      if (first && final?.content && !newSteering.length && continuing)
        return {
          status: "completed" as const,
          content: final.content,
          checkpoint_id: finished ?? final.id,
        };
      if (first && continuing) {
        for (const [step] of pending)
          manager.appendCustomEntry("mars.receipt", { step, text: null });
        manager.appendCustomEntry("mars.continue", newSteering);
      } else {
        replay.clear();
        manager.appendCustomEntry("mars.run", resume?.steeringIds ?? []);
      }
      first = false;
      return undefined;
    },
    end(status: string) {
      return manager.appendCustomEntry("mars.run_end", status);
    },
    wrap(tool: CustomTool): CustomTool {
      const hookedRead =
        lifecycle.readHooks &&
        (tool.name === "mars_read" || tool.name === "mars_grep");
      if (readOnly.has(tool.name) && !hookedRead) return tool;
      return {
        ...tool,
        async execute(call, params, update, context, signal) {
          if (
            tool.name === "mars_verify" &&
            verificationLookup.safeParse(params).success
          )
            return tool.execute(call, params, update, context, signal);
          await lifecycle.check(signal);
          // Provider call IDs may change on retry. Suppress only calls from
          // the interrupted run, never intentional repeats within a live run.
          const key = sha256(canonicalJson([tool.name, params]));
          const prior = replay.get(key);
          if (prior) {
            if (prior.text == null) throw new Error(uncertain);
            // The original result belongs in history, not as fresh evidence
            // about a workspace that may have changed since the interruption.
            return {
              isError:
                hookedRead ||
                tool.name === "mars_execute" ||
                tool.name === "mars_verify",
              content: [
                {
                  type: "text",
                  text: "Already completed before interruption. Not run again; the current state has not been verified.",
                },
              ],
            };
          }
          const step = await persist("mars.step", {
            key,
            name: tool.name,
            call,
          });
          let result: Awaited<ReturnType<CustomTool["execute"]>>;
          try {
            result = await tool.execute(call, params, update, context, signal);
          } catch (error) {
            await persist("mars.receipt", { step, text: null });
            throw error;
          }
          const text = result.isError
            ? null
            : result.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("");
          await persist("mars.receipt", { step, text });
          return result;
        },
      };
    },
  };
}
