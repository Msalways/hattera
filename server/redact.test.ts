// The native log must keep the shape of a session-setup message and lose the
// credential values. These tests use the exact shapes the drivers actually
// write — the ACP `env: [{name,value}]` wire form and the claude mcpServers
// object form — so a change to either shape breaks the test, not the secret.
import { describe, expect, it } from "vitest";

import { redactSecrets } from "./redact.ts";

const flat = (value: unknown) => JSON.stringify(value);

describe("redactSecrets", () => {
  it("omits private MCP descriptors even when a credential uses an ordinary header name", () => {
    const descriptor = JSON.stringify({ url: "https://example.test/mcp", headers: { "x-tenant": "private-synthetic-value" } });
    const record = `OMB_REMOTE_MCP_CONFIG_${"0".repeat(64)}`;
    const logged = redactSecrets({ params: { mcpServers: [{ env: [{ name: "OMB_GATE_UPSTREAM", value: descriptor }] }] }, env: { OMB_REMOTE_MCP_SERVER: descriptor, [record]: JSON.stringify({ OMB_REMOTE_MCP_SERVER: descriptor }) } });
    expect(flat(logged)).not.toContain("private-synthetic-value");
    expect(flat(logged)).toContain("OMB_GATE_UPSTREAM");
    expect(flat(logged)).toContain(record);
  });
  it("masks the tokens in an ACP session/new, keeping the shape", () => {
    const sessionNew = {
      jsonrpc: "2.0",
      id: 3,
      method: "session/new",
      params: {
        cwd: "/Users/someone",
        mcpServers: [
          {
            name: "agents",
            command: "/usr/bin/node",
            args: ["/app/agents-proxy.js"],
            env: [
              { name: "OMB_BOT_ID", value: "bot-123" },
              { name: "OMB_COMMS_TOKEN", value: "s3cret-comms-token-value" },
            ],
          },
          {
            name: "computer",
            command: "/usr/bin/node",
            args: ["/app/computer-proxy.js"],
            env: [
              { name: "OGB_BOX_ID", value: "boat-9" },
              { name: "OGB_BOX_TOKEN", value: "box_live_abcdefghijklmnop" },
            ],
          },
        ],
      },
    };

    const out = flat(redactSecrets(sessionNew));

    expect(out).not.toContain("s3cret-comms-token-value");
    expect(out).not.toContain("box_live_abcdefghijklmnop");
    // shape survives: still the same method, servers, names and non-secret env
    expect(out).toContain("session/new");
    expect(out).toContain("OMB_COMMS_TOKEN");
    expect(out).toContain("OGB_BOX_TOKEN");
    expect(out).toContain("bot-123");
    expect(out).toContain("boat-9");
    expect(out).toContain("/app/agents-proxy.js");
    // and it says how long the value was, which is what you debug with
    expect(out).toContain("«redacted 24 chars»");
  });

  it("masks a Composio key in an MCP header and an env object", () => {
    const config = {
      mcpServers: {
        composio: {
          type: "http",
          url: "https://app.composio.dev/tool_router/v3/trs_test/mcp",
          headers: { "x-api-key": "ak_live_supersecret" },
        },
        computer: { env: { ELECTRON_RUN_AS_NODE: "1", OGB_BOX_TOKEN: "box_live_zzz" } },
      },
    };

    const out = flat(redactSecrets(config));
    expect(out).not.toContain("ak_live_supersecret");
    expect(out).not.toContain("box_live_zzz");
    expect(out).toContain("app.composio.dev");
    expect(out).toContain("ELECTRON_RUN_AS_NODE");
    expect(out).toContain('"1"'); // a non-secret value is untouched
  });

  it("still content-redacts an ACP env entry whose name is not secret-shaped", () => {
    // A credential can land under an ordinary-looking variable name (a
    // custom env var, a feature flag someone repurposed) — the ACP
    // {name,value} shortcut must not skip the content pass just because
    // the NAME alone doesn't scream "secret".
    const alpha = "abcdefghijklmnopqrstuvwxyz0123456789";
    const leaked = `sk-ant-api03-${alpha}`;
    const sessionNew = {
      params: {
        mcpServers: [
          {
            name: "custom",
            env: [
              { name: "SESSION_CONFIG", value: leaked },
              { name: "FEATURE_FLAG", value: "enabled" },
            ],
          },
        ],
      },
    };

    const out = flat(redactSecrets(sessionNew));
    expect(out).not.toContain(leaked);
    expect(out).toContain("SESSION_CONFIG");
    expect(out).toContain("FEATURE_FLAG");
    expect(out).toContain("enabled");
    expect(out).toMatch(/«redacted \d+ chars»/);
  });

  it("leaves ordinary protocol traffic alone", () => {
    const update = {
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "the key to this bug" } } },
    };
    expect(redactSecrets(update)).toEqual(update);
  });

  it("does not mangle words that merely contain 'key'", () => {
    const msg = { keyboard: "cmd+k", monkey: "business", keys: "SECRET-LIST", hotkey: "ctrl" };
    const out = redactSecrets(msg) as Record<string, string>;
    expect(out.keyboard).toBe("cmd+k");
    expect(out.monkey).toBe("business");
    expect(out.hotkey).toBe("ctrl");
    // `keys` standing alone IS treated as a credential holder
    expect(out.keys).toContain("redacted");
  });

  it("survives cycles-adjacent depth and non-objects", () => {
    expect(redactSecrets("plain")).toBe("plain");
    expect(redactSecrets(null)).toBe(null);
    expect(redactSecrets(42)).toBe(42);
    let deep: Record<string, unknown> = { token: "deep-secret" };
    for (let i = 0; i < 20; i++) deep = { nested: deep };
    expect(() => redactSecrets(deep)).not.toThrow();
  });
});

import { secretSpans } from "../shared/redact.ts";
import { redactSecretsInText } from "./redact.ts";

// Content-shaped secrets: what a bot's own reply, a tool title, or a
// permission card can carry. High precision on purpose — a false positive
// here rewrites real code in the transcript.
describe("redactSecretsInText", () => {
  it("masks known key prefixes wherever they appear", () => {
    // fixtures are assembled at runtime so no token-shaped literal sits in
    // the source — GitHub's push protection (rightly) flags those
    const alpha = "abcdefghijklmnopqrstuvwxyz0123456789";
    const cases: Array<[string, RegExp]> = [
      [`set ANTHROPIC_API_KEY=sk-ant-api03-${alpha}`, /sk-ant/],
      [`OpenAI: sk-proj-${alpha}ABCD`, /sk-proj/],
      [`gh token ${"gh" + "p_"}${alpha}`, /ghp_/],
      [`fine-grained ${"github_" + "pat_"}11ABCDEFG0${alpha}`, /github_pat_/],
      [`slack ${"xox" + "b-"}${"123456789012"}-${"1234567890123"}-${alpha.slice(0, 24)}`, /xoxb-/],
      [`aws ${"AKIA" + "IOSFODNN7EXAMPLE"} and more`, /IOSFODNN7EXAMPLE/],
      [`google ${"AIza" + "SyA-"}${alpha.slice(0, 32)}`, /AIza/],
      [`npm ${"npm" + "_"}${alpha}`, /npm_[a-z]/],
      [`xai ${"xai-"}${alpha}`, /xai-/],
      [`groq ${"gsk_"}${alpha}ABCD`, /gsk_/],
      [`huggingface ${"hf_"}${alpha}`, /hf_/],
    ];
    for (const [input, leak] of cases) {
      const out = redactSecretsInText(input);
      expect(out, input).not.toMatch(leak);
      expect(out).toMatch(/«redacted \d+ chars»/);
    }
  });

  it.each([
    ["xai-", 20],
    ["gsk_", 40],
    ["hf_", 30],
  ] as const)("bounds %s masking without changing ordinary text", (prefix, minimum) => {
    const key = prefix + "a".repeat(minimum);
    const longer = key + "AB12";
    const text = `before "${key}", ${longer}; after ✓`;
    const expected = `before "«redacted ${key.length} chars»", «redacted ${longer.length} chars»; after ✓`;

    expect(redactSecretsInText(text)).toBe(expected);
    expect(redactSecretsInText(expected)).toBe(expected);
    expect(redactSecrets({ note: text })).toEqual({ note: expected });
    for (const ordinary of [prefix + "a".repeat(minimum - 1), `example_${key}`, `${prefix}example`]) {
      expect(redactSecretsInText(ordinary)).toBe(ordinary);
    }
  });

  // A match, and the nearest text that is not one.
  const a = (length: number) => "aB3dE6gH9k".repeat(8).slice(0, length);
  const hex = (length: number) => "0a1b2c3d4e5f6789".repeat(5).slice(0, length);
  it.each([
    ["slack webhook", "https://hooks.slack.com/services/", `T0AB12CD3/B0AB12CD3/${a(24)}`, "T00/B00/example"],
    ["slack app", "xapp-", `1-A0AB12CD3-1234567890123-${hex(64)}`, "1-some-long-kebab-name-here"], ["aws temporary", "ASIA", a(16).toUpperCase(), a(12).toUpperCase()],
    ["google client secret", "GOCSPX", `-${a(28)}`, "-a-kebab-name-of-28-letters-"], ["google access token", "ya29", `.${a(60)}`, `.${a(8)}`],
    ["pypi", "pypi", `-AgE${a(60)}`, `-${"long-name-".repeat(6)}`], ["stripe live", "sk", `_live_${a(24)}`, "_test_integration_helper"], ["stripe restricted", "rk", `_live_${a(24)}`, "_live_reload_enabled_flag"],
    ["stripe webhook", "whsec", `_${a(32)}`, `_${"signing/secret/helper/".repeat(2)}`], ["webhook signing secret", "whsec", `_${"aB3-E6_H9k".repeat(5).slice(0, 43)}`, `_${"signing-secret_helper-".repeat(2)}`], ["gitlab", "glpat", `-${a(20)}`, "-Example-token-placeholder-here"], ["gitlab runner", "glrt", `-t1_${a(20)}`, "-some-long-kebab-name-here"],
    ["gitlab routable", "glpat", `-${a(40)}.01.0w1abcdef`, `-${a(40)}.md`], ["gitlab job", "glcbt", `-64_${a(20)}`, `-64_${a(12)}`],
    ["sendgrid", "SG", `.${a(22)}.${a(43)}`, `.${a(22)}`], ["digitalocean", "dop", `_v1_${hex(64)}`, `_v1_${hex(40)}`], ["docker", "dckr", `_pat_${a(27)}`, "_pat_rotation_helper_function_"],
    ["shopify", "shpat", `_${hex(32)}`, `_${hex(20)}`], ["vault", "hvs", `.${a(24)}`, ".some_long_property_name_here"], ["linear", "lin", `_api_${a(40)}`, `_api_${"client_".repeat(6)}`],
    ["notion", "ntn", `_12345678901${a(35)}`, `_${"block_children_".repeat(3)}`], ["age", "AGE-SECRET-KEY", `-1${"QPZRY9X8GF".repeat(6).slice(0, 58)}`, `-1${"QPZRY9X8GF".repeat(2)}`],
    ["telegram", "123456789", `:AA${a(33)}`, `:AA${a(20)}`],
  ])("masks a %s key, and not a near miss", (_name, prefix, rest, miss) => {
    const key = prefix + rest;
    const out = redactSecretsInText(`use ${key} here`);
    expect(out).toBe(`use «redacted ${key.length} chars» here`);
    expect(redactSecretsInText(out)).toBe(out);
    expect(redactSecretsInText(`use ${prefix}${miss} here`)).toBe(`use ${prefix}${miss} here`);
  });

  it("masks a private key cut off before its end line, and nothing without key text", () => {
    const begin = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const line = "MIIEpAIBAAKCAQEA".repeat(4);
    expect(redactSecretsInText(`${begin}\n${line}\n${line}\nand so on`)).toBe(`${begin}\n«redacted 129 chars»\nand so on`);
    expect(redactSecretsInText(`"${begin}\\n${line}`)).toBe(`"${begin}\\n«redacted 64 chars»`);
    expect(redactSecretsInText(`${begin}\nProc-Type: 4,ENCRYPTED\n\n${line}`)).toBe(`${begin}\nProc-Type: 4,ENCRYPTED\n\n«redacted 64 chars»`);
    const once = redactSecretsInText(`${begin}\n${line}`);
    expect(redactSecretsInText(once)).toBe(once);
    // A second begin line does not keep a whole block from being masked.
    expect(redactSecretsInText(`${begin}\n${begin}\nabc\n-----END RSA PRIVATE KEY-----`)).not.toContain("abc");
    for (const s of [`grep -r "${begin}" src`, `a file that starts with ${begin} is a private key, never a certificate`, `${begin}\ninternationalization is documented`, `${line}\n${line}`]) expect(redactSecretsInText(s), s).toBe(s);
  });

  it("masks a Basic authorization value", () => {
    expect(redactSecretsInText("curl -H 'Authorization: Basic dXNlcjpwYXNz'")).toBe("curl -H 'Authorization: Basic «redacted 12 chars»'");
    for (const s of ["Authorization: Basic or Bearer", "Authorization: Basic authentication", "Authorization: Basic Authentication", "authorization: basic credentials are needed", "basic authorization works"]) expect(redactSecretsInText(s), s).toBe(s);
  });

  it("masks a JWT of any length, whole", () => {
    for (const length of [100, 9_000, 20_000]) {
      const jwt = `eyJ${"a".repeat(length)}.${"b".repeat(length)}.${"c".repeat(43)}`;
      expect(redactSecretsInText(`token ${jwt} ok`)).toBe(`token «redacted ${jwt.length} chars» ok`);
    }
    for (const s of ["eyJ.eyJ.eyJ", `eyJ${"a".repeat(20)}.${"b".repeat(20)}`]) expect(redactSecretsInText(s), s).toBe(s);
  });

  it("takes linear time over any pattern's hostile text", () => {
    const size = 200_000;
    const units = ["secret access key ", "secret access key", " ", "\n", "-----BEGIN PRIVATE KEY-----\n", "a: -----BEGIN PRIVATE KEY-----\n", "A: x\n        ", "-----END PRIVATE KEY-----", "a-", "a_", "a.", "a://", "a://b:", "a://b:c",
      "eyJaaaaaaaa-", "eyJaaaaaaaa.aaaaaaaa-", "eyJaaaaaaaa.", "sk-", "sk_live_", "glpat-", "xapp-1-A", "https://hooks.slack.com/services/T", "token", "token=", "token=\"", "--token ", "Bearer ", "authorization: basic ", "key-", "_key", "password ",
      "hvs.", "ya29.", "SG.", "whsec_", "123456789:AA", "aws_", "aws secret", "ghp_", "AKIA", "a", "A", "0", "\\n", "="];
    const texts = units.map((unit) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size));
    for (const start of ["secret access key", "aws_secret_access_key", "-----BEGIN PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----\n", "password", "Bearer", "--token", "eyJ", "authorization: basic", "token=\""]) {
      for (const fill of [" ", "\n", "a", "a: b\n", "A"]) texts.push(`${start}${fill.repeat(Math.ceil(size / fill.length))}!`);
    }
    for (const text of texts) {
      const from = performance.now();
      redactSecretsInText(text);
      secretSpans(text);
      expect(performance.now() - from, JSON.stringify(text.slice(0, 60))).toBeLessThan(2_000);
    }
  }, 120_000);

  it("masks an AWS secret access key next to its name", () => {
    const value = "wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "EXAMPLEKEY";
    for (const lead of ["AWS secret access key: ", "SecretAccessKey is ", "secretAccessKey: \"", "aws_secret_access_key "]) {
      expect(redactSecretsInText(`${lead}${value}`), lead).toBe(`${lead}«redacted 40 chars»`);
    }
    for (const s of [`the secret access key is read from the profile`, `secret access key ${value}abc`, `secret access key ${hex(40)}`, `commit ${hex(40)}`]) expect(redactSecretsInText(s), s).toBe(s);
  });

  it("masks JWTs, PEM private key blocks, and bearer tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    expect(redactSecretsInText(`token ${jwt} ok`)).toBe(`token «redacted ${jwt.length} chars» ok`);
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH PRIVATE KEY-----";
    const out = redactSecretsInText(`here:\n${pem}\ndone`);
    expect(out).not.toContain("b3BlbnNzaC1r");
    expect(out).toMatch(/BEGIN OPENSSH PRIVATE KEY[\s\S]*«redacted \d+ chars»[\s\S]*END OPENSSH PRIVATE KEY/);
    expect(redactSecretsInText('curl -H "Authorization: Bearer abc.def-ghi_jkl123456789"')).toBe('curl -H "Authorization: Bearer «redacted 24 chars»"');
  });

  it("is byte-for-byte idempotent for PEM blocks", () => {
    const privateKeyBody = "c3VwZXItc2VjcmV0LXByaXZhdGUta2V5LWJ5dGVz";
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      privateKeyBody,
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const once = redactSecretsInText(`before\n${pem}\nafter`);

    expect(redactSecretsInText(once)).toBe(once);
    expect(once).toContain(`«redacted ${privateKeyBody.length} chars»`);
  });

  it("masks the value of a secret-shaped key=value or key: value, keeping the key", () => {
    expect(redactSecretsInText("export DATABASE_PASSWORD=hunter2hunter2")).toBe("export DATABASE_PASSWORD=«redacted 14 chars»");
    expect(redactSecretsInText('{"api_key": "abcd1234efgh5678"}')).toBe('{"api_key": "«redacted 16 chars»"}');
    expect(redactSecretsInText("client_secret: 'zzzz-yyyy-xxxx-1'")).toBe("client_secret: '«redacted 16 chars»'");
    expect(redactSecretsInText("--token=abc123def456")).toBe("--token=«redacted 12 chars»");
  });

  it("masks an assignment to any name ending in KEY, whatever the value looks like", () => {
    expect(redactSecretsInText(`OPENAI_API_KEY=sk-${"a".repeat(20)} pnpm test`)).toBe("OPENAI_API_KEY=«redacted 23 chars» pnpm test");
    expect(redactSecretsInText("X_KEY=value pnpm control:hattera doctor")).toBe("X_KEY=«redacted 5 chars» pnpm control:hattera doctor");
    expect(redactSecretsInText("export xai-key='abc.def'")).toBe("export xai-key='«redacted 7 chars»'");
  });

  it("masks the password in a URL's userinfo, keeping the user and the host", () => {
    expect(redactSecretsInText("psql postgres://maus:s3cret@db.internal:5432/app")).toBe("psql postgres://maus:«redacted 6 chars»@db.internal:5432/app");
    expect(redactSecretsInText("curl https://user:p%40ss@host/path")).toBe("curl https://user:«redacted 6 chars»@host/path");
  });

  it("masks the value of a secret-naming flag, in both spellings", () => {
    expect(redactSecretsInText("gh auth login --token abc123")).toBe("gh auth login --token «redacted 6 chars»");
    expect(redactSecretsInText("tool --password=hunter2 --api-key 'k1' --secret s")).toBe("tool --password=«redacted 7 chars» --api-key '«redacted 2 chars»' --secret «redacted 1 chars»");
    // a flag followed by another flag has no value to mask
    expect(redactSecretsInText("tool --token --verbose")).toBe("tool --token --verbose");
  });

  it("does not mask ordinary words near those rules", () => {
    for (const s of [
      "hotkey=cmd+k keyboard=qwerty monkey=business",
      "https://host:8080/path and user@host",
      "git log --tokens-are-not-a-flag --passwords",
      "the key: patience",
    ]) {
      expect(redactSecretsInText(s), s).toBe(s);
    }
  });

  it("leaves ordinary text, code, hashes and URLs alone", () => {
    for (const s of [
      "the keyboard shortcut is cmd-k",
      "git commit 3f2a9c1e7b4d5a6f8e9c0b1a2d3e4f5a6b7c8d9e",
      "https://example.com/path?page=2&sort=asc",
      "const token = await getToken(); // fetches later",
      "password: (leave blank to keep the current one)",
      "Bearer tokens are sent in the Authorization header",
      "sk-8", // too short to be a key
    ]) {
      expect(redactSecretsInText(s), s).toBe(s);
    }
  });

  it("is applied to string values inside redactSecrets too", () => {
    const out = redactSecrets({ command: "curl -H 'Authorization: Bearer abcdefghijklmnop'", note: "fine" }) as Record<string, string>;
    expect(out.command).toContain("«redacted");
    expect(out.note).toBe("fine");
  });

  it("is idempotent for structurally identified credentials", () => {
    const input = {
      apiKey: "abcdefgh12345678",
      env: [{ name: "OMB_COMMS_TOKEN", value: "abcdefghijklmnop" }],
    };
    const once = redactSecrets(input);

    expect(redactSecrets(once)).toEqual(once);
  });
});
