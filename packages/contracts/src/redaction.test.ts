import { expect, test } from "bun:test";
import { hasCredentialContext, redactData, redactSecrets } from "./redaction";

test("display redaction covers provider tokens, headers, assignments and opaque literals", () => {
  for (const sample of [
    "sk-proj-",
    "xai-",
    "gsk_",
    "AIza",
    "nvapi-",
    "ghp_",
    "github_pat_",
    "hf_",
    "glpat-",
    "npm_",
    "xoxb-",
    "OPENAI_API_KEY=",
    "API key: ",
    "X-Auth-Token: ",
    "access token = ",
    "https://example.test/#access_token=",
    'api_key="',
    "GITHUB_TOKEN=",
    "X-Api-Key: ",
    "Authorization: Token ",
    "Bearer ",
    "Basic ",
    "https://example.test/?access_token=",
    "https://example.test/?key=",
    "https://user:",
    "--api-key ",
    "refreshToken: ",
    "client_secret=",
    "Cookie: session=",
  ]) {
    const fake = "fixtureCanary1234567890";
    const value =
      sample + fake + (sample.endsWith("user:") ? "@example.test" : "");
    expect(redactSecrets(value)).not.toContain(fake);
  }
  const known = ["opaque.canary", "opaque.canary.long"];
  expect(redactSecrets("see opaque.canary.long", known)).toBe("see [redacted]");
  expect(redactSecrets("Password: example host: db.test port: 443")).toBe(
    "Password: [redacted] host: db.test port: 443",
  );
  expect(redactSecrets("DB_PASSWORD=a}b c MODE=debug")).toBe(
    "DB_PASSWORD=[redacted] MODE=debug",
  );
  expect(redactSecrets("run 'PASSWORD=a}b c' --verbose")).toBe(
    "run 'PASSWORD=[redacted]' --verbose",
  );
  expect(redactSecrets("?password=example}more&n=2")).toBe(
    "?password=[redacted]&n=2",
  );
  expect(redactSecrets("+config: {password: example}")).toBe(
    "+config: {password: [redacted]}",
  );
  expect(redactSecrets("+services: [{password: example}, {port: 443}]")).toBe(
    "+services: [{password: [redacted]}, {port: 443}]",
  );
  expect(redactSecrets("config: {\n password: example}")).toBe(
    "config: {\n password: [redacted]}",
  );
  expect(redactSecrets("[{password: example},\n {port: 443}]")).toBe(
    "[{password: [redacted]},\n {port: 443}]",
  );
  expect(redactSecrets("<p>Password: example</p>")).toBe(
    "<p>Password: [redacted]</p>",
  );
  for (const text of [
    "task-abcdefghijklmnop",
    "the token budget is fine",
    "API keys",
    "max_tokens: 100",
    "basic checks",
    "Implement Bearer authentication",
    "Document Basic authentication",
    "Setup:\nAPI key: not required\nAccess token: not configured.",
    "Password: [redacted] (disabled by policy)",
    "**Password:** [redacted]",
    "OPENAI_API_KEY is unset",
  ]) {
    expect(redactSecrets(text)).toBe(text);
  }
});

test("a quoted newline escape does not split an unquoted password", () => {
  for (const value of [
    'first"opaque-canary\\n"last',
    'first "opaque-canary\\r\\n" last',
    'first,"opaque-canary\\n"last',
  ]) {
    const input = "PASSWORD=" + value + "\nMODE=debug";
    const safe = "PASSWORD=[redacted]\nMODE=debug";
    expect(redactSecrets(input)).toBe(safe);
    expect(JSON.parse(redactSecrets(JSON.stringify({ diff: input })))).toEqual({
      diff: safe,
    });
  }
});

test("heredocs after a multiline quoted argument protect the entire value", () => {
  for (const quote of ["'", '"']) {
    const nested =
      "~~~bash\nbash -c " +
      quote +
      "cat <<EOF\nPASSWORD=first opaque-canary\nEOF\n" +
      quote +
      "\n~~~";
    expect(redactSecrets(nested)).toBe(
      nested.replace("first opaque-canary", "[redacted]"),
    );
    const input = [
      "~~~bash",
      "echo " + quote + "hello",
      "world" + quote + " <<EOF # don't echo " + quote,
      "PASSWORD=first opaque-canary",
      "EOF",
      "PASSWORD=other && echo done",
      "~~~",
    ].join("\n");
    expect(redactSecrets(input)).toBe(
      input
        .replace("first opaque-canary", "[redacted]")
        .replace("other", "[redacted]"),
    );
  }
});

test("newline escapes in quoted scripts retain shell command boundaries", () => {
  for (const command of [
    "$ bash -c \"PASSWORD=inert && printf 'done\\n'\"",
    "$ sh -ce \"export DB_PASSWORD=inert; printf 'done\\r\\n'\"",
  ]) {
    expect(redactSecrets(command)).toBe(command.replace("inert", "[redacted]"));
  }
});

test("printing a quoted here-document marker does not open a body", () => {
  for (const marker of ['"<<EOF"', "'<<EOF'", '"foo <<EOF bar"', "\\<\\<EOF"]) {
    const input = `~~~bash\necho ${marker}\nPASSWORD=inert && echo done\n~~~`;
    expect(redactSecrets(input)).toBe(input.replace("inert", "[redacted]"));
  }
});

test("here-document bodies are literal data, not shell commands", () => {
  for (const marker of ["EOF", "'EOF'", '"EOF"', "\\EOF", "-EOF"]) {
    const example = [
      "~~~bash",
      "cat > .env <<" + marker,
      "PASSWORD=first inert-tail",
      "MODE=debug",
      "EOF",
      "PASSWORD=second && echo done",
      "~~~",
    ].join("\r\n");
    const safe = redactSecrets(example);
    expect(safe).toBe(
      example
        .replace("first inert-tail", "[redacted]")
        .replace("second", "[redacted]"),
    );
    expect(redactSecrets(safe)).toBe(safe);
  }
});

test("a shell argument's closing quote is not part of the password", () => {
  for (const quote of ["'", '"']) {
    for (const prefix of ["$ ", "```bash\n"]) {
      const example =
        prefix +
        "echo " +
        quote +
        "export PASSWORD=inert-value" +
        quote +
        " && echo done\nMore instructions.";
      expect(redactSecrets(example)).toBe(
        example.replace("inert-value", "[redacted]"),
      );
    }
  }
});

test("shell password words include concatenated and escaped segments", () => {
  for (const word of [
    'first"; inert-tail"',
    "first' && inert-tail'",
    "'first'inert-tail",
    "first\\ inert-tail",
    'first" && token=second inert-tail"last',
  ]) {
    for (const prompt of ["$ ", "```bash\n"]) {
      const command = prompt + "export DB_PASSWORD=" + word + " && npm start";
      expect(redactSecrets(command)).toBe(command.replace(word, "[redacted]"));
    }
  }
});

test("quoted scripts preserve commands and URLs preserve query parameters", () => {
  for (const line of [
    "bash -c 'export PASSWORD=inert && echo done'",
    "sh -ce 'export PASSWORD=inert && echo done'",
    "bash --noprofile --norc -c 'export PASSWORD=inert && echo done'",
    "bash -c -e 'export PASSWORD=inert && echo done'",
    'sh -c "PASSWORD=inert;echo done"',
    'curl "https://example.test/?x=1&password=inert&mode=debug"',
  ]) {
    const command = "$ " + line;
    expect(redactSecrets(command)).toBe(command.replace("inert", "[redacted]"));
  }
});

test("shell comment punctuation never consumes the following command", () => {
  for (const input of [
    "$ bash -c 'echo yes # PASSWORD=inert' && echo done",
    '$ sh -ce "echo yes # PASSWORD=inert" && echo done',
    '$ sh -c "echo yes # PASSWORD=inert\\"tail" && echo done',
  ]) {
    expect(redactSecrets(input)).toBe(
      input.replace(/inert(?:\\"tail)?/, "[redacted]"),
    );
  }
  for (const comment of ["# don't share", 'echo done # avoid "printing']) {
    const script =
      "```sh\r\n" + comment + " PASSWORD=inert\r\necho next\r\n```";
    expect(redactSecrets(script)).toBe(script.replace("inert", "[redacted]"));
  }
});

test("compact shell arrays preserve the closing parenthesis", () => {
  for (const word of ["inert", "'inert'", '"inert"']) {
    const command = "$ vars=(PASSWORD=" + word + ") && echo done";
    expect(redactSecrets(command)).toBe(command.replace("inert", "[redacted]"));
  }
  expect(redactSecrets("$ PASSWORD=$(echo inert) && echo done")).toBe(
    "$ PASSWORD=[redacted] && echo done",
  );
});

test("compact shell commands preserve adjacent command boundaries", () => {
  for (const separator of [";", "&&", "||", "|", "&"]) {
    const command =
      "true" + separator + "PASSWORD=inert-value" + separator + "echo done";
    for (const example of ["$ " + command, "```sh\n" + command + "\n```"]) {
      expect(redactSecrets(example)).toBe(
        example.replace("inert-value", "[redacted]"),
      );
    }
  }
});

test("shell operators after a password preserve commands but not later credentials", () => {
  for (const separator of ["; ", " && ", " || ", " | ", " & "]) {
    const command =
      "$ export DB_PASSWORD=synthetic-canary" + separator + "echo done";
    expect(redactSecrets(command)).toBe(
      command.replace("synthetic-canary", "[redacted]"),
    );
    for (const fence of ["```bash", "~~~sh", "```shell", "```zsh"]) {
      const example =
        fence +
        "\n" +
        command.slice(2) +
        "\n" +
        fence.slice(0, 3) +
        "\nexport PASSWORD=first && inert-suffix";
      expect(redactSecrets(example)).toBe(
        example
          .replace("synthetic-canary", "[redacted]")
          .replace("first && inert-suffix", "[redacted]"),
      );
    }
    for (const name of ["DB_PASSWORD", "export PASSWORD"]) {
      const dotenv = name + "=part" + separator + "inert-suffix\nMODE=debug";
      expect(redactSecrets(dotenv)).toBe(name + "=[redacted]\nMODE=debug");
    }
  }
  expect(redactSecrets("$ PASSWORD=one; echo TOKEN=two; echo done")).toBe(
    "$ PASSWORD=[redacted]; echo TOKEN=[redacted]; echo done",
  );
  for (const text of ["PASSWORD=first;second", "Password: first; second"])
    expect(redactSecrets(text)).not.toContain("second");
});

test("multiline JSON preserves blank settings, diff markers and neighboring lines", () => {
  for (const marker of ["+", "-", ""]) {
    const diff = [
      "password:",
      "  one_time_code: 123456",
      "max_connections: 100",
    ]
      .map((line) => marker + line)
      .join("\r\n");
    const expected = diff.replace("123456", "[redacted]");
    expect(redactSecrets(diff)).toBe(expected);
    const input = JSON.stringify({
      diff,
      password: "first\nsecond",
      count: 27,
    });
    const safe = redactSecrets(input);
    expect(JSON.parse(safe)).toEqual({
      diff: expected,
      password: "[redacted]",
      count: 27,
    });
    expect(redactSecrets(safe)).toBe(safe);
  }
});

test("numeric passcodes are not public YAML settings", () => {
  for (const label of [
    "one_time_code",
    "one-time-passcode",
    "pass_code",
    "otp_code",
    "mfa_code",
    "verification_code",
    "backup_code",
    "security_pin",
    "verification code",
    "one time pass code",
    "2FA code",
    "otp",
  ]) {
    const input = "password:\n  " + label + ": 123456";
    expect(redactSecrets(input)).toBe(input.replace("123456", "[redacted]"));
    const data = { [label]: 123456, count: 27, port: 8080 };
    const safe = { ...data, [label]: 0 };
    expect(redactData(data)).toEqual(safe);
    expect(JSON.parse(redactSecrets(JSON.stringify(data)))).toEqual(safe);
    for (const cut of label.matchAll(/ /g))
      expect(hasCredentialContext(label.slice(0, cut.index + 1))).toBe(true);
  }
});

test("an empty credential does not consume the next setting", () => {
  for (const text of [
    "PASSWORD=\nMODE=debug",
    "password: \r\n  port: 443",
    "password:\nmax_connections: 100",
    "db:\n  password:\n  pool-size: 10",
    "PASSWORD=\n\nMODE=debug",
    "PASSWORD=\n\nmode=debug",
    "password=\r\n \r\nexport service_url=https://example.test",
    "password=\n\nworker_count=4",
    "password:\n\n  username: alice",
    "password:\n  verify_ssl: false",
    "password:\n\n  cache: true",
    "password:\n\n  endpoint: https://example.test",
    "password:\n\n  endpoint: example.test",
    "password:\n\n  user: alice\n  enabled: true",
    "token=\n  \nexport MODE=debug",
    "password:\r\n  \r\n  host: example.test",
    "api_key:\n\n\n  port: 443",
  ]) {
    expect(redactSecrets(text)).toBe(text);
  }
  expect(redactSecrets("PASSWORD=\nTOKEN=fixture-canary\nMODE=debug")).toBe(
    "PASSWORD=\nTOKEN=[redacted]\nMODE=debug",
  );
  expect(redactSecrets("TOKEN=\n\nPASSWORD=fixture-canary\nMODE=debug")).toBe(
    "TOKEN=\n\nPASSWORD=[redacted]\nMODE=debug",
  );
  expect(redactSecrets("Password:\n  fixture-canary")).not.toContain("canary");
  for (const text of [
    "PASSWORD=\nabc=123",
    "PASSWORD=\n\np4ss=123",
    "Password:\n  p4ss: 123",
    "password:\np4ss: 123",
  ]) {
    expect(redactSecrets(text)).not.toContain("123");
  }
  for (const wrapped of [
    "Password:\n  p4ss=wrapped-canary",
    "Password:\n  example: wrapped-canary",
    "Password:\n\n  wrapped-canary",
    "Password:\nMODE=wrapped-canary",
    "PASSWORD=\nwrapped=fixture-canary",
    "PASSWORD=\nwrapped=false-canary",
    "PASSWORD=\n  MODE=wrapped-canary",
    "PASSWORD=\nwrapped: fixture-canary",
  ]) {
    expect(redactSecrets(wrapped)).not.toContain("canary");
    expect(redactSecrets(wrapped.replace("\n", "\r\n \r\n"))).not.toContain(
      "canary",
    );
  }
});

test("an unclosed password in a code fence does not swallow following text", () => {
  for (const fence of ["```", "~~~~"]) {
    const input = [
      fence + "env",
      "Password:",
      '  "token=first inert-placeholder',
      fence,
      'Keep "these" instructions.',
      "password: another-placeholder",
    ].join("\r\n");
    const safe = redactSecrets(input);
    expect(safe).not.toContain("placeholder");
    expect(safe).toContain(
      fence + '\r\nKeep "these" instructions.\r\npassword: [redacted]',
    );
    expect(redactSecrets(safe)).toBe(safe);
  }
  const shell = '~~~sh\nPASSWORD="inert-placeholder\n~~~\nKeep this.';
  const safe = redactSecrets(shell);
  expect(safe).not.toContain("placeholder");
  expect(safe).toEndWith("\n~~~\nKeep this.");
});

test("a wrapped quoted value starting with a label is one credential", () => {
  for (const quote of ["'", '"']) {
    for (const inner of [
      "token=first inert-tail",
      "API key: first inert-tail",
    ]) {
      const input =
        "Password:\r\n\r\n  " + quote + inner + quote + "\nMODE=debug";
      expect(redactSecrets(input)).toBe(input.replace(inner, "[redacted]"));
    }
  }
});

test("blank settings never consume the next credential label", () => {
  for (const blank of ["TOKEN=", "api_key:", "token:\n\n  client_secret="]) {
    for (const gap of ["\n", "\n\n", "\r\n \r\n  "]) {
      for (const field of [
        "password: inert-placeholder",
        "PASSWORD = inert-placeholder",
        'DB_PASSWORD="inert-placeholder"',
        "**Password:** inert-placeholder",
        '"password": "inert-placeholder"',
        "access token: inert-placeholder",
        "API key = inert-placeholder",
        "DB_PASSWORD: inert-placeholder",
        "--password inert-placeholder",
      ]) {
        const input = blank + gap + field;
        const safe = redactSecrets(input);
        expect(safe).toBe(input.replace("inert-placeholder", "[redacted]"));
        expect(redactSecrets(safe)).toBe(safe);
      }
    }
  }
});

test("quoted authorization headers preserve shell arguments and surrounding JSON", () => {
  const empty = 'curl -H "Authorization:" --verbose';
  expect(redactSecrets(empty)).toBe(empty);
  for (const quote of ['"', "'"]) {
    const command =
      "curl -H " +
      quote +
      "Authorization: MyScheme header-canary" +
      quote +
      " --verbose";
    const expected = command.replace("MyScheme header-canary", "[redacted]");
    expect(redactSecrets(command)).toBe(expected);
    const card = JSON.stringify({ diff: command, file: "headers.txt" });
    expect(JSON.parse(redactSecrets(card))).toEqual({
      diff: expected,
      file: "headers.txt",
    });
  }
});

test("diff context is not a folded header continuation", () => {
  for (const marker of ["+", "-"]) {
    const patch = [
      "Cookie:",
      "   ",
      "  SameSite: Lax",
      "  HttpOnly: true",
      "  secure: false",
      "  session=folded-canary",
    ]
      .map((line) => marker + line)
      .join("\r\n");
    const expected = patch.replace("session=folded-canary", "[redacted]");
    expect(redactSecrets(patch)).toBe(expected);
    expect(
      JSON.parse(redactSecrets(JSON.stringify({ diff: patch }))).diff,
    ).toBe(expected);
  }
  for (const text of [
    "- Authorization: Basic header-canary\n- Next step\n- Finish",
    "- Request\n  Cookie: id=header-canary\n- Next step",
    "@@ -1,2 +1,2 @@\n   authorization: header-canary\n-  port: 42\n+  port: 44",
    "+  Cookie: id=header-canary\n+  username: alice",
  ]) {
    const expected = text.replace(/: .*canary/, ": [redacted]");
    expect(redactSecrets(text)).toBe(expected);
    expect(JSON.parse(redactSecrets(JSON.stringify({ diff: text }))).diff).toBe(
      expected,
    );
  }
  for (const patch of [
    "-Cookie: id=old\n+  mode: debug\n  session=folded-canary\n unchanged",
    "+Authorization: Basic new\r\n-  mode: debug\r\n+\tfolded-canary\r\n unchanged",
    "-Cookie: id=old\n+  mode: debug\n+  username: alice\n unchanged",
  ]) {
    const safe = redactSecrets(patch);
    expect(safe).toContain("  mode: debug");
    expect(safe.split("\n")).toHaveLength(patch.split("\n").length);
    expect(safe).not.toContain("canary");
    expect(redactSecrets(safe)).toBe(safe);
    expect(
      JSON.parse(redactSecrets(JSON.stringify({ diff: patch }))).diff,
    ).toBe(safe);
  }
  for (const line of [
    "-Cookie: session=header-canary",
    "+Authorization: MyScheme header-canary",
    "-  Proxy-Authorization: Basic header-canary",
    "+Cookie: key=header-canary",
  ]) {
    const patch =
      "@@ -1 +1,2 @@\n" + line + "\r\n unchanged\r\n   indented\n+next";
    const expected = patch.replace(/: .*canary/, ": [redacted]");
    expect(redactSecrets(patch)).toBe(expected);
    const card = JSON.stringify({ diff: patch, file: "headers.txt" });
    expect(JSON.parse(redactSecrets(card)).diff).toBe(expected);
  }
  expect(
    redactSecrets(
      "Authorization: MyScheme header-canary\n folded-canary\nNext: ok",
    ),
  ).toBe("Authorization: [redacted]\nNext: ok");
  for (const patch of [
    "-Cookie: old=1;\n+Cookie: new=2;\n  session=folded-canary\n unchanged",
    "+Cookie:\r\n \tsession=folded-canary\r\n unchanged",
    "+Cookie: id=1;\n+  \n+  session=folded-canary\n unchanged",
    "-Cookie: id=1;\r\n \t\r\n  session=folded-canary\n unchanged",
    "-Set-Cookie: id=1;\n-\tmore=folded-canary\n unchanged",
    "-  Cookie: id=1;\n-    more=folded-canary\n unchanged",
    " Cookie: id=1;\n-\told=folded-canary\n+\tnew=folded-canary\n unchanged",
    "+Authorization: MyScheme\n+ folded-canary\n unchanged",
  ]) {
    const safe = redactSecrets(patch);
    expect(safe).not.toContain("canary");
    expect(safe).toEndWith("\n unchanged");
    expect(redactSecrets(safe)).toBe(safe);
    expect(
      JSON.parse(redactSecrets(JSON.stringify({ diff: patch }))).diff,
    ).toBe(safe);
  }
});

test("complete cookie headers and PEM blocks are scrubbed before field matching", () => {
  const cookie = 'Cookie: id="opaque-canary"; second=more-canary';
  const curl = "curl -H'Cookie:' https://example.test";
  expect(redactSecrets(curl)).toBe(curl);
  expect(
    redactSecrets("don't log Cookie: 'opaque-canary'; id=more-canary"),
  ).not.toContain("canary");
  const card = JSON.stringify({ diff: "+Cookie:", file: "headers.txt" });
  expect(redactSecrets(card)).toBe(card);
  for (const empty of ["Cookie:", "Set-Cookie: ", "Cookie:\nNext: ok"]) {
    expect(redactSecrets(empty)).toBe(empty);
  }
  expect(redactSecrets("set('Cookie: id=opaque-canary'); keep()")).toBe(
    "set('Cookie: [redacted]'); keep()",
  );
  const pem =
    "-----BEGIN PRIVATE KEY-----\nopaque-canary\n-----END PRIVATE KEY-----";
  for (const text of [
    cookie,
    "Set-" + cookie,
    "Password: " + pem,
    "Password: example " + pem,
  ]) {
    const safe = redactSecrets(text + "\nNext: ok");
    expect(safe).not.toContain("canary");
    expect(safe).toContain("\nNext: ok");
    expect(redactSecrets(safe)).toBe(safe);
  }
  const json = redactSecrets(JSON.stringify({ message: cookie, safe: true }));
  expect(JSON.parse(json)).toEqual({
    message: "Cookie: [redacted]",
    safe: true,
  });
});

test("redaction preserves JSON and surrounding diagnostics, including repeated scrubbing", () => {
  const value = {
    Authorization: "Bearer fake",
    nested: [{ apiKey: "fake value", tokens: 2 }],
    message: "?token=fake&n=2",
  };
  const cleaned = redactData(value);
  expect(cleaned.nested[0]?.tokens).toBe(2);
  expect(JSON.stringify(cleaned)).not.toContain("fake");
  expect(value.nested[0]?.apiKey).toBe("fake value");
  const json = redactSecrets(JSON.stringify(value));
  expect(json).not.toContain("fake");
  expect(JSON.parse(json).message).toContain("&n=2");
  expect(redactSecrets(json)).toBe(json);
});

test("redaction handles keys, nested credentials and encoded values", () => {
  const known = ["opaque/value-canary"];
  const data = {
    ["opaque/value-canary"]: 1,
    token: ["other-canary"],
    url: "https://host/opaque%2Fvalue-canary",
    header: "Cookie: a=one; session=other-canary",
  };
  expect(JSON.stringify(redactData(data, known))).not.toContain("canary");
});
