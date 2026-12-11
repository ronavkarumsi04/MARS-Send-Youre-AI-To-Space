import { expect, test } from "bun:test";
import type { ChatMessage, ChatRequest } from "@mars/contracts";
import { compactRequest, requestInputAllowance } from "./context-budget";

function round(id: string, name: string, content: string): ChatMessage[] {
  return [
    { role: "assistant", tool_calls: [{ id, name, arguments: {} }] },
    { role: "tool", tool_call_id: id, content },
  ];
}

test("leaves fitting histories untouched", () => {
  const request: ChatRequest = {
    messages: [
      { role: "user", content: "Find the test." },
      ...round("read", "mars_read", "file"),
    ],
  };
  expect(compactRequest(request, requestInputAllowance(request))).toBe(request);
});

test("large completed edits retain the target and result without forwarding the entire old patch", () => {
  const request: ChatRequest = {
    messages: [
      { role: "user", content: "Apply the fix." },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "edit",
            name: "mars_replace",
            arguments: { path: "src/ledger.ts", old: "…".repeat(4000) },
          },
        ],
      },
      { role: "tool", tool_call_id: "edit", content: "Replaced 1 match." },
    ],
  };
  const compacted = compactRequest(request, 1200);
  expect(requestInputAllowance(compacted)).toBeLessThanOrEqual(1200);
  expect(compacted.messages[1]).toMatchObject({
    tool_calls: [
      {
        id: "edit",
        arguments: { path: "src/ledger.ts", "[context trimmed]": true },
      },
    ],
  });
  expect(compacted.messages[2]).toEqual(request.messages[2]);
});

test("drops whole low-priority exchanges and keeps current instructions and diagnostic locations", () => {
  const noise = "🍏 informational output\n".repeat(600);
  const request: ChatRequest = {
    messages: [
      { role: "system", content: "Safety policy" },
      {
        role: "user",
        content: "Fix the test without changing the public API.",
      },
      ...round(
        "definition",
        "mars_read",
        `${noise}128:abc|export interface LedgerEntry {\n${noise}`,
      ),
      ...round(
        "failure",
        "mars_execute",
        JSON.stringify({
          exit_code: 1,
          stdout: `${noise}FAIL invoice tests at billing.test.ts:47\n${noise}`,
          stderr: "",
        }),
      ),
      ...Array.from({ length: 8 }, (_, i) =>
        round(`noise-${i}`, "mars_execute", noise),
      ).flat(),
      { role: "user", content: "Continue after locating the bad charge." },
      ...round("latest", "mars_read", "Current read"),
    ],
  };
  const compacted = compactRequest(request, 4100);
  const wire = JSON.stringify(compacted);
  expect(requestInputAllowance(compacted)).toBeLessThanOrEqual(4100);
  expect(wire).toContain("Safety policy");
  expect(wire).toContain("without changing the public API");
  expect(wire).toContain("Continue after");
  expect(wire).toContain("export interface LedgerEntry");
  expect(wire).toContain("FAIL invoice tests at billing.test.ts:47");
  expect(wire).toContain("Current read");
  expect(wire).not.toContain("noise-0");
  const calls = compacted.messages.flatMap((message) =>
    message.role === "assistant"
      ? (message.tool_calls ?? []).map(({ id }) => id)
      : [],
  );
  const results = compacted.messages.flatMap((message) =>
    message.role === "tool" ? [message.tool_call_id] : [],
  );
  expect(results).toEqual(calls);
});
