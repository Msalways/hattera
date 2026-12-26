import { describe, expect, it } from "vitest";

import { askInputSummary, commandSummary, toolDetailPreview, pathsInText, toolInputCommands, toolInputPaths } from "./tool-summary.ts";

describe("toolDetailPreview", () => {
  it("keeps useful input and results while removing nested credentials and binary data", () => {
    const preview = toolDetailPreview({ command: "echo hello", password: "short", headers: { Cookie: "session=private", Authorization: "Bearer secret" }, result: [{ type: "text", text: "hello" }, { type: "image", data: "private-base64" }] });
    expect(preview).toContain("echo hello");
    expect(preview).toContain("hello");
    for (const secret of ["short", "session=private", "Bearer secret", "private-base64"]) expect(preview).not.toContain(secret);
    expect(preview).toContain("[redacted]");
    expect(preview).toContain("[binary content omitted]");
  });
  it("redacts before shortening and bounds recursive or oversized payloads", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const preview = toolDetailPreview(`${"x".repeat(5998)} ${token}`)!;
    expect(preview).not.toContain("ghp_");
    expect(preview).toContain("preview shortened");
    expect(preview.length).toBeLessThan(6050);
    expect(toolDetailPreview("x".repeat(256001))).toBe("[large content omitted]");
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(toolDetailPreview(cycle)).toContain("additional data omitted");
    expect(toolDetailPreview(Array.from({ length: 100 }, () => "item"))).toContain("additional items omitted");
    expect(toolDetailPreview({ first: " ".repeat(255_999), second: `ghp_${"a".repeat(36)}` })).not.toContain("ghp_");
    expect(toolDetailPreview({ url: "data:image/png;base64,private-pixels", blob: "more-pixels" })).not.toContain("pixels");
  });
  it("does not invent output and preserves failure text or primitive results", () => {
    expect(toolDetailPreview(undefined)).toBeUndefined();
    expect(toolDetailPreview({})).toBeUndefined();
    expect(toolDetailPreview("permission denied")).toBe("permission denied");
    expect(toolDetailPreview(false)).toBe("false");
    expect(toolDetailPreview({ api_key: 1234 })).not.toContain("1234");
    expect(toolDetailPreview(1234n)).toBe("1234");
  });
  it("scrubs structured JSON inside native text results without changing ordinary prose", () => {
    const preview = toolDetailPreview([{ type: "text", text: JSON.stringify({ message: "request completed", password: "tiny", headers: { Cookie: "sid=x" }, env: [{ name: "API_KEY", value: "small" }] }) }]);
    expect(preview).toContain("request completed");
    for (const secret of ["tiny", "sid=x", "small"]) expect(preview).not.toContain(secret);
    expect(toolDetailPreview("[1,2 invalid json")).toBe("[1,2 invalid json");
    expect(toolDetailPreview("plain output\nsecond line")).toBe("plain output\nsecond line");
  });
});

describe("commandSummary", () => {
  it("is the shell command, cut at 200", () => {
    expect(commandSummary({ command: "pnpm control:hattera doctor --url http://127.0.0.1:1", url: "x" }))
      .toBe("pnpm control:hattera doctor --url http://127.0.0.1:1");
    expect(commandSummary({ command: "x".repeat(260) })).toBe("x".repeat(200));
  });

  it("says nothing for a call that runs no command — a Read, an Edit, a fetch", () => {
    expect(commandSummary({ file_path: "/tmp/notes.md" })).toBeUndefined();
    expect(commandSummary({ file_path: "scripts/control-hattera.ts", old_string: "a", new_string: "b" })).toBeUndefined();
    expect(commandSummary({ url: "https://example.com/docs" })).toBeUndefined();
    expect(commandSummary({ question: "Which one?" })).toBeUndefined();
    expect(commandSummary({})).toBeUndefined();
    expect(commandSummary(undefined)).toBeUndefined();
    expect(commandSummary(null)).toBeUndefined();
    expect(commandSummary("ls")).toBeUndefined();
    expect(commandSummary(["ls"])).toBeUndefined();
  });

  it("collapses a multi-line command onto one line", () => {
    expect(commandSummary({ command: "cd repo &&\n  pnpm test \\\n  --run" })).toBe("cd repo && pnpm test \\ --run");
  });

  it("redacts credentials before cutting, so a sliced key cannot slip through", () => {
    // the token starts at column 186: cutting first would leave "ghp_" plus
    // ten characters — too short for the github shape to catch
    const token = `ghp_${"a".repeat(36)}`;
    const summary = commandSummary({ command: `${"x".repeat(180)} curl ${token} https://api` });
    expect(summary).not.toContain("ghp_");
    expect(summary).toContain("«redacted 40 chars»".slice(0, 14));
    expect(summary!.length).toBeLessThanOrEqual(200);
  });
});

describe("askInputSummary", () => {
  it("prefers a question, at its longer limit", () => {
    const question = "Which of these should I keep? ".repeat(12);
    expect(askInputSummary({ question, command: "ls" })).toBe(question.trim());
  });

  it("keeps a multi-line command multi-line — the card shows it as it will run", () => {
    expect(askInputSummary({ command: "cd repo &&\n  pnpm test \\\n  --run" })).toBe("cd repo &&\n  pnpm test \\\n  --run");
    expect(askInputSummary({ command: "x".repeat(260) })).toBe("x".repeat(200));
  });

  it("falls back to a url, then to the arguments as JSON, then to nothing", () => {
    expect(askInputSummary({ url: "https://example.com/docs" })).toBe("https://example.com/docs");
    expect(askInputSummary({ file_path: "/tmp/notes.md" })).toBe('{"file_path":"/tmp/notes.md"}');
    expect(askInputSummary({})).toBeUndefined();
    expect(askInputSummary(undefined)).toBeUndefined();
    expect(askInputSummary(["ls"])).toBeUndefined();
  });

  it("redacts a key in a url", () => {
    expect(askInputSummary({ url: `https://h/?api_key=${"k".repeat(24)}` })).toBe("https://h/?api_key=«redacted 24 chars»");
  });
});

describe("toolInputCommands", () => {
  it("reads a command in every form, and each way it may be meant", () => {
    expect(toolInputCommands({ command: "git status" })).toEqual(["git status"]);
    expect(toolInputCommands({ command: ["cat", "a b"] })).toEqual(["cat 'a b'", "cat a b"]);
    expect(toolInputCommands({ command: "cat", args: ["a b"] })).toEqual(expect.arrayContaining(["cat", "cat 'a b'", "cat a b"]));
    expect(toolInputCommands({ command: "sh -c 'cat x'" })).toEqual(["sh -c 'cat x'", "sh -c cat x"]);
    expect(toolInputCommands({ a: [{ b: { shell_command: "ls" } }] })).toEqual(["ls"]);
    expect(toolInputCommands({ commands: ["ls", "cat x"] })).toEqual(expect.arrayContaining(["ls", "cat x"]));
  });
  it("tells no command from one it cannot read", () => {
    expect(toolInputCommands({ query: "command", description: "runs" })).toEqual([]);
    expect(toolInputCommands(null)).toEqual([]);
    for (const command of [7, true, ["ls", 7], { program: "ls" }]) expect(toolInputCommands({ command }), JSON.stringify(command)).toBeNull();
  });
});

describe("pathsInText", () => {
  it("finds absolute paths and paths from home inside a longer text", () => {
    for (const [text, path] of [["open('/d/a b/c')", "/d/a b/c"], ["see /d/x.", "/d/x"], ["a=/d/x:/e/y", "/e/y"], ["tool -I/d/x", "/d/x"], ["~/k/x", "/h/k/x"], ["${HOME}/k", "/h/k"], ["read C:\\d\\x now", "C:\\d\\x"], ["cat /d/a\\ b", "/d/a b"]] as const) {
      expect(pathsInText(text, "/h", text.includes("C:") ? "win32" : "linux"), text).toContain(path);
    }
    expect(pathsInText("and/or a/b ./c ../d", "/h")).toEqual([]);
  });

  it("finds a file handed to a program after an @", () => {
    expect(pathsInText("curl --data @/d/c.json https://example.test", "/h")).toContain("/d/c.json");
    expect(pathsInText("curl -F f=@/d/c.json https://example.test", "/h")).toContain("/d/c.json");
    expect(pathsInText("mail a@b.example about pkg @scope/name", "/h")).toEqual([]);
  });

  it("does not take comment marks for paths, however many lines there are", () => {
    const source = Array.from({ length: 6_000 }, (_, line) => `// step ${line}\n/* note */ const a${line} = ${line} / 2;`).join("\n");
    expect(pathsInText(source, "/h")).toEqual([]);
  });
});

describe("toolInputPaths", () => {
  it("reads the paths a tool's input names, whole and unredacted", () => {
    const long = `/w/${"a".repeat(300)}/token.ts`;
    expect(toolInputPaths({ file_path: long, old_string: "x", new_string: "y" })).toEqual([long]);
    expect(toolInputPaths({ notebook_path: "/w/n.ipynb" })).toEqual(["/w/n.ipynb"]);
    expect(toolInputPaths({ path: "/w", pattern: "**/*.ts" })).toEqual(["/w"]);
  });

  it("takes every path-like text of an MCP tool's input, URLs aside", () => {
    expect(toolInputPaths({ file_path: "/w/a.ts", dest: "../x", note: "hello", url: "https://e.com/a" }, "mcp__fs__write_file")).toEqual(["/w/a.ts", "../x"]);
    expect(toolInputPaths({ dest: "../x" }, "Write")).toBeUndefined();
    expect(toolInputPaths({ opts: { file: "/w/c.json", list: ["~/d", "plain"] } }, "mcp__x__read_doc")).toEqual(["/w/c.json", "~/d"]);
    expect(toolInputPaths({ query: "and/or", deep: { a: { b: { c: "/too/deep" } } } }, "mcp__x__search")).toBeUndefined();
  });

  it("names nothing for a tool without a path", () => {
    expect(toolInputPaths({ command: "ls" })).toBeUndefined();
    expect(toolInputPaths(null)).toBeUndefined();
  });
});
