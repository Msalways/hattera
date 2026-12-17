import { describe, expect, it } from "vitest";

import { acpProviderInputSchema, addressScope, apiProviderInputSchema, checkProviderUrl, headerNameError } from "./custom-provider.ts";

describe("a provider's base address", () => {
  it("takes HTTPS anywhere", () => {
    expect(checkProviderUrl("https://api.example.test/v1/")).toEqual({ ok: true, url: "https://api.example.test/v1", insecure: false, needsConsent: false });
  });

  it("takes plain HTTP to this computer with no warning, since nothing leaves the machine", () => {
    for (const url of ["http://localhost:11434/v1", "http://127.0.0.1:8080", "http://127.8.9.10", "http://[::1]:1234", "http://llm.localhost:8000", "http://[::ffff:127.0.0.1]"]) {
      expect(checkProviderUrl(url), url).toMatchObject({ ok: true, insecure: true, needsConsent: false });
    }
  });

  it("takes plain HTTP to the LAN and a tailnet only after the warning", () => {
    for (const url of ["http://10.0.0.5/v1", "http://172.20.1.2", "http://192.168.1.20:8080/v1", "http://100.101.102.103:8000", "http://[fd7a:115c:a1e0::1]:8080",
      "http://[fe80::1]", "http://[::ffff:192.168.0.1]"]) {
      expect(checkProviderUrl(url), url).toMatchObject({ ok: true, insecure: true, needsConsent: true });
    }
  });

  it("leaves a host name to the server, which judges it by the addresses it resolves to", () => {
    // Even a name that sounds private: a public host can be named anything.
    for (const url of ["http://gpu-box.local:8000", "http://gpu.tail1234.ts.net:8000", "http://llm.home.arpa", "http://api.example.com/v1", "http://localhost.example.com"]) {
      expect(checkProviderUrl(url), url).toMatchObject({ ok: true, insecure: true, needsConsent: true });
    }
  });

  it("refuses plain HTTP to a public address, and anything carrying credentials", () => {
    for (const url of ["http://8.8.8.8", "http://172.32.0.1", "http://100.128.0.1", "http://[2001:db8::1]", "http://[::ffff:8.8.8.8]", "http://[::]"]) {
      expect(checkProviderUrl(url), url).toEqual({ ok: false, error: "public-http" });
    }
    expect(checkProviderUrl("https://user:pass@api.example.test")).toEqual({ ok: false, error: "credentials" });
    expect(checkProviderUrl("https://api.example.test/v1?key=1")).toEqual({ ok: false, error: "credentials" });
    expect(checkProviderUrl("ftp://api.example.test")).toEqual({ ok: false, error: "scheme" });
    expect(checkProviderUrl("not a url")).toEqual({ ok: false, error: "invalid" });
  });

  it("tells an address's scope, written either way", () => {
    expect(addressScope("127.0.0.1")).toBe("loopback");
    expect(addressScope("0:0:0:0:0:0:0:1")).toBe("loopback");
    expect(addressScope("::ffff:10.0.0.1")).toBe("private");
    expect(addressScope("::ffff:a00:1")).toBe("private");
    expect(addressScope("fd00::1")).toBe("private");
    expect(addressScope("1.1.1.1")).toBe("public");
    expect(addressScope("::")).toBe("public");
    expect(addressScope("999.1.1.1")).toBeNull();
    expect(addressScope("1::2::3")).toBeNull();
    expect(addressScope("box.local")).toBeNull();
  });
});

describe("headers", () => {
  it("allows a provider's own header names and refuses the transport's", () => {
    expect(headerNameError("api-key")).toBeNull();
    expect(headerNameError("X-Tenant")).toBeNull();
    expect(headerNameError("Content-Type")).toBe("reserved");
    expect(headerNameError("anthropic-version")).toBe("reserved");
    expect(headerNameError("bad header")).toBe("invalid");
    expect(headerNameError("")).toBe("invalid");
  });

  const base = { kind: "chat-completions", displayName: "Mine", url: "https://x.test", auth: { scheme: "bearer" }, headers: [], listModels: true, models: [] };

  it("refuses a header value on two lines, a header given twice, or one that repeats the key's header", () => {
    expect(apiProviderInputSchema.safeParse({ ...base, headers: [{ name: "x-a", value: "one\r\nInjected: yes" }] }).success).toBe(false);
    expect(apiProviderInputSchema.safeParse({ ...base, headers: [{ name: "x-a", value: "1" }, { name: "X-A", value: "2" }] }).success).toBe(false);
    expect(apiProviderInputSchema.safeParse({ ...base, auth: { scheme: "header", header: "api-key" }, headers: [{ name: "API-KEY", value: "x" }] }).success).toBe(false);
    expect(apiProviderInputSchema.safeParse({ ...base, headers: [{ name: "x-a", value: "1" }] }).success).toBe(true);
  });

  it("needs a model when the provider's list is not fetched", () => {
    expect(apiProviderInputSchema.safeParse({ ...base, listModels: false }).success).toBe(false);
    expect(apiProviderInputSchema.safeParse({ ...base, listModels: false, models: [{ id: "m", price: { input: 1, output: 2 } }] }).success).toBe(true);
    expect(apiProviderInputSchema.safeParse({ ...base, models: [{ id: "m" }, { id: "m" }] }).success).toBe(false);
  });
});

describe("own CLI agents", () => {
  it("take a command and arguments, never a shell line with a break in it", () => {
    const agent = { kind: "acp", displayName: "Mine", command: "my-agent", args: ["acp"], cwd: { mode: "thread" }, env: [] };
    expect(acpProviderInputSchema.safeParse(agent).success).toBe(true);
    expect(acpProviderInputSchema.safeParse({ ...agent, args: ["acp\nrm -rf /"] }).success).toBe(false);
    expect(acpProviderInputSchema.safeParse({ ...agent, env: [{ name: "BAD-NAME", value: "x" }] }).success).toBe(false);
    expect(acpProviderInputSchema.safeParse({ ...agent, version: { command: "my-agent", args: ["--version"] } }).success).toBe(true);
  });
});
