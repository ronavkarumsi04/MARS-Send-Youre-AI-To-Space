import { describe, expect, test } from "bun:test";
import { CliUsageError, cliErrorMessage, ServeUsageError } from "./cli-errors";
import { CommandsUsageError } from "./commands";
import { TeamUsageError } from "./team";
import { VaultUsageError } from "./vault";

test("redacts credentials in both usage and unexpected errors", () => {
  for (const Ctor of [CliUsageError, Error]) {
    const message = cliErrorMessage(
      new Ctor(
        "bad url ?access_token=fake-credential&safe=ok Authorization: Bearer fake-credential",
      ),
    );
    expect(message).toContain("bad url");
    expect(message).not.toContain("fake-credential");
    expect(cliErrorMessage(new Ctor("**Password**: not required"))).toBe(
      "**Password**: not required",
    );
    expect(cliErrorMessage(new Ctor("Password: not-a-real-credential"))).toBe(
      "Password: [redacted]",
    );
  }
});

describe("cliErrorMessage", () => {
  test("every command's usage error is a CliUsageError printed verbatim", () => {
    for (const UsageError of [
      ServeUsageError,
      TeamUsageError,
      VaultUsageError,
      CommandsUsageError,
    ]) {
      const error = new UsageError("--flag is wrong.");
      expect(error).toBeInstanceOf(CliUsageError);
      expect(cliErrorMessage(error)).toBe("--flag is wrong.");
      expect(cliErrorMessage(error, "redacted")).toBe("--flag is wrong.");
    }
  });

  test("redacting commands hide every other error", () => {
    expect(cliErrorMessage(new Error("/private/path"), "redacted")).toBe(
      "redacted",
    );
    expect(cliErrorMessage("boom", "redacted")).toBe("redacted");
  });

  test("other commands print Error messages and a generic text otherwise", () => {
    expect(cliErrorMessage(new Error("bad input"))).toBe("bad input");
    expect(cliErrorMessage("boom")).toBe("MARS command failed");
  });
});
