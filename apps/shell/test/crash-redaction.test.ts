import { expect, spyOn, test } from "bun:test";
import { reportPackagingError } from "../src/runtime/workbench";

test("packaging crash diagnostics never copy exception names, codes, messages or frame text", () => {
  const previous = process.env.MARS_PACKAGING_SMOKE;
  let report = "";
  const write = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    report += String(chunk);
    return true;
  });
  try {
    process.env.MARS_PACKAGING_SMOKE = "1";
    const error = Object.assign(new Error("synthetic-canary"), {
      name: "synthetic-canary",
      code: "synthetic-canary",
      stack: "Error\n    at synthetic-canary (/tmp/synthetic-canary:12:34)",
    });
    reportPackagingError(error);
    expect(report).toContain("Error");
    expect(report).not.toContain("synthetic-canary");
  } finally {
    write.mockRestore();
    if (previous === undefined) delete process.env.MARS_PACKAGING_SMOKE;
    else process.env.MARS_PACKAGING_SMOKE = previous;
  }
});
