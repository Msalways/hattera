import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { EnginesSettings } from "./EnginesSettings";
import { ClaudeAccountForm } from "./ClaudeAccountSettings";
import { AntigravityFreeSpace, formatDiskSize } from "./AntigravityFreeSpace";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => ({ instances: [] as InstanceInfo[], bots: [] as Bot[] }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture, refreshInstances: async () => {}, refreshModels: async () => {} }),
}));
afterEach(() => vi.unstubAllGlobals());

function render(authenticated: boolean, options: { email?: string; signOut?: boolean; assigned?: boolean } = {}): string {
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { userAgent: "Linux" });
  fixture.instances = [{
    instanceId: "codex",
    driverKind: "codexAgent",
    displayName: "Codex",
    cliDefault: "codex",
    snapshot: { state: "available", authenticated, ...(options.email ? { account: { email: options.email } } : {}) },
    models: { default: "model", options: [] },
    authentication: { method: "device-code", ...(options.signOut ? { signOut: true } : {}) },
    install: { signInCommand: "codex login" },
  }];
  fixture.bots = options.assigned ? [{ modelSelection: { instanceId: "codex" } } as Bot] : [];
  return renderToStaticMarkup(createElement(EnginesSettings));
}

describe("Settings → Engines → Codex", () => {
  it("makes browser sign-in discoverable in Settings, not only the model picker", () => {
    const html = render(false);
    expect(html).toContain("Connect ChatGPT");
    expect(html).not.toContain("Provider icon");
    expect(html).not.toContain("Upload a custom provider icon");
  });

  it("shows a connected account without offering to replace it", () => {
    const html = render(true);
    expect(html).toContain("ChatGPT connected on this server");
    expect(html).not.toContain("Connect ChatGPT");
    expect(html).not.toContain("Sign out of ChatGPT");
  });

  it("names the connected account and offers sign-out only when the server supports it", () => {
    const html = render(true, { email: "ada@example.test", signOut: true });
    expect(html).toContain("ada@example.test");
    expect(html).toContain("Sign out of ChatGPT");
    expect(html).toContain("Stop running Codex tasks before switching accounts");
    expect(html).toContain("Check account");
    expect(html).not.toContain("Connect ChatGPT");
    expect(html).not.toContain("codex logout");
    expect(render(true, { email: "ada@example.test" })).not.toContain("Sign out of ChatGPT");
    expect(render(false, { signOut: true })).not.toContain("Sign out of ChatGPT");
  });

  it("names affected bots without promising to cancel their running tasks", () => {
    const html = render(true, { signOut: true, assigned: true });
    expect(html).toContain("1 bot(s) use this Codex connection");
    expect(html).toContain("Running tasks are not cancelled by signing out");
    expect(html).not.toContain("will pause");
    expect(render(true, { signOut: true })).not.toContain("bot(s) use this Codex connection");
  });
});

it("offers an app-owned install even when a CLI is already available", () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { userAgent: "Linux" });
  fixture.bots = [];
  const opencode: InstanceInfo = {
    instanceId: "opencodeGo", driverKind: "opencodeGo", displayName: "OpenCode", cliDefault: "opencode",
    snapshot: { state: "available", authenticated: true, version: "1.0.0" },
    models: { default: "fixture/model", options: [] },
    install: { server: { package: "opencode-ai" }, signInCommand: "opencode auth login" },
  };
  fixture.instances = [opencode];
  expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("Update OpenCode on this server");
  fixture.instances = [{ ...opencode, cli: "/custom/opencode" }];
  expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("Update OpenCode on this server");
});

it("offers Qwen's own account setup after the CLI is installed", () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { userAgent: "Linux" });
  fixture.instances = [{
    instanceId: "qwen", driverKind: "qwenAgent", displayName: "Qwen", access: "custom", cliDefault: "qwen",
    snapshot: { state: "available", authenticated: false, version: "1.0.0" },
    models: { default: "", options: [] },
    install: { signInCommand: "qwen", docsUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/overview/" },
  }];
  const html = renderToStaticMarkup(createElement(EnginesSettings));
  // Qwen's account is its model route, set up with the built-in form rather
  // than a terminal sign-in (87ea53f8).
  expect(html).toContain("Configure Qwen&#x27;s model provider on this server.");
  expect(html).toContain("Save account setup");
  expect(html).toContain("qwen");
  expect(html).not.toContain("Install Qwen on this server");
});

it("does not offer CLI path controls for a direct API provider", () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { userAgent: "Linux" });
  fixture.bots = [];
  fixture.instances = [{
    instanceId: "minimax", driverKind: "minimax", displayName: "MiniMax (API)", access: "api",
    snapshot: { state: "unavailable", reason: "No MiniMax API key" },
    models: { default: "MiniMax-M3", options: [] }, install: { settings: "connections" },
  }];
  const html = renderToStaticMarkup(createElement(EnginesSettings));
  expect(html).toContain("Open API keys");
  expect(html).not.toContain("CLI path and updates");
  expect(html).not.toContain("Set CLI");
});

describe("Settings → Engines → Grok", () => {
  function renderGrok(authenticated: boolean): string {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [{
      instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", cliDefault: "grok",
      snapshot: { state: "available", authenticated, version: "grok 1.0.41" },
      models: { default: "grok-4.7", options: [] },
      authentication: { method: "device-code", signOut: false },
      install: { command: { linux: "curl -fsSL https://x.ai/cli/install.sh | bash" }, signInCommand: "grok login" },
    }];
    fixture.bots = [];
    return renderToStaticMarkup(createElement(EnginesSettings));
  }

  it("signs in from Settings with a code, never ChatGPT's card", () => {
    const html = renderGrok(false);
    expect(html).toContain('data-device-sign-in="grok"');
    expect(html).toContain("Sign in to Grok");
    expect(html).not.toContain("ChatGPT");
  });

  it("says Grok is connected once it is, in Grok's words", () => {
    const html = renderGrok(true);
    expect(html).toContain("Grok connected on this server");
    expect(html).not.toContain("ChatGPT");
    expect(html).not.toContain("Sign in to Grok");
  });
});

describe("Settings → Engines → setup cards", () => {
  // One "Add another account" entry per provider card, offered where the
  // server says the provider can hold another account profile (3e7fe970).
  it.each([true, false])("keeps account creation inside its provider card (authenticated: %s)", (authenticated) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    const accountProfile = { canAdd: true, isolated: false, removable: false };
    const claude: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", cliDefault: "claude", accountProfile,
      snapshot: { state: "available", authenticated }, models: { default: "sonnet", options: [] },
    };
    const chatgpt: InstanceInfo = {
      instanceId: "chatgpt", driverKind: "codex", displayName: "ChatGPT", cliDefault: "codex", accountProfile,
      snapshot: { state: "available", authenticated, chatgptPlan: true }, models: { default: "gpt", options: [] },
    };
    const antigravity: InstanceInfo = {
      instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Antigravity", cliDefault: "agy_acp_server", accountProfile,
      snapshot: { state: "available", authenticated }, models: { default: "gemini", options: [] },
    };
    const label = "Add another account";
    for (const instance of [claude, chatgpt, antigravity]) {
      fixture.instances = [instance];
      const html = renderToStaticMarkup(createElement(EnginesSettings));
      expect(html.match(new RegExp(label, "g"))).toHaveLength(1);
      expect(html.indexOf(label)).toBeGreaterThan(html.indexOf(`data-provider-profiles="${instance.instanceId}"`));
      expect(html.indexOf(`data-provider-profiles="${instance.instanceId}"`)).toBeGreaterThan(html.indexOf(`data-engine-card="${instance.instanceId}"`));
      expect(html.indexOf(label)).toBeLessThan(html.lastIndexOf("</details>"));
      expect(html).not.toContain("Provider icon");
      fixture.instances = [{ ...instance, readOnly: true }];
      expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain(label);
      fixture.instances = [{ ...instance, accountProfile: { ...accountProfile, canAdd: false } }];
      expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain(label);
    }
  });

  it("shows the actual Google account email with an honest fallback", () => {
    vi.stubGlobal("window", {});
    fixture.bots = [];
    const instance: InstanceInfo = { instanceId: "google-work", driverKind: "antigravityAgent", displayName: "Work", cliDefault: "agy_acp_server", snapshot: { state: "available", authenticated: true, account: { email: "work@example.test" } }, models: { default: "gemini", options: [] } };
    fixture.instances = [instance];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("work@example.test");
    delete instance.snapshot.account;
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("account email unavailable");
    instance.snapshot.authenticated = false;
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("account email unavailable");
  });

  it("shows every Company provider as read-only while preserving personal controls", () => {
    vi.stubGlobal("window", {});
    fixture.bots = [];
    fixture.instances = ["claudeAgent", "codex", "openai-compat"].map((driverKind) => ({
      instanceId: `company.fixture.${driverKind}`, displayName: `Company ${driverKind}`, driverKind, readOnly: true,
      snapshot: { state: "available", authenticated: true }, models: { default: "model", options: [] },
      // Ignore even accidentally supplied mutation metadata for read-only rows.
      authentication: { method: "device-code", signOut: true }, install: { signInCommand: "fixture login" },
    }));
    const companyOnly = renderToStaticMarkup(createElement(EnginesSettings));
    for (const driver of ["claudeAgent", "codex", "openai-compat"]) expect(companyOnly).toContain(`Company ${driver}`);
    expect(companyOnly).toContain("managed by your organization");
    for (const control of ["Set CLI", "CLI path and updates", "Sign out of ChatGPT", "Update Claude", "fixture login", "Add Claude account", "Add ChatGPT account"]) expect(companyOnly).not.toContain(control);
    fixture.instances.push({ instanceId: "personal", displayName: "Personal Claude", driverKind: "claudeAgent", cliDefault: "claude",
      snapshot: { state: "available" }, models: { default: "sonnet", options: [] } });
    const withPersonal = renderToStaticMarkup(createElement(EnginesSettings));
    expect(withPersonal).toContain("Set CLI"); expect(withPersonal).toContain("CLI path and updates"); expect(withPersonal).toContain("Update Claude");
  });

  it("preserves one-click server installs and updates inside engine cards", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "kimi", displayName: "Kimi", driverKind: "kimiAgent", cliDefault: "kimi",
      snapshot: { state: "unavailable" }, models: { default: "model", options: [] },
      install: { server: { package: "kimi-fixture" }, command: { linux: "npm install -g kimi-fixture" } },
    }];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("Install Kimi on this server");
    fixture.instances[0].snapshot = {
      state: "available", authenticated: true,
      update: { title: "Kimi update available", message: "A newer version is available.", command: "npm install -g kimi-fixture@latest" },
    };
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("Update Kimi on this server");
    expect(html).not.toContain("Install Kimi on this server");
  });

  it("shows a standing warning from the snapshot without a command to run", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent", cliDefault: "claude",
      snapshot: {
        state: "available", authenticated: true,
        warning: { title: "Bots inherit this machine's Claude Code setup", message: "OMB_CLAUDE_INHERIT_USER_CONFIG=1 is set." },
      },
      models: { default: "model", options: [] },
    }];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("data-engine-warning-notice");
    expect(html).toContain("Bots inherit this machine&#x27;s Claude Code setup");
    expect(html).toContain("OMB_CLAUDE_INHERIT_USER_CONFIG=1 is set.");
    expect(html).not.toContain("data-engine-update-notice");
    delete fixture.instances[0].snapshot.warning;
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("data-engine-warning-notice");
  });

  it("exposes managed Antigravity setup and keeps custom engines free of cloud sign-in", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "agy", displayName: "Antigravity", driverKind: "antigravityAgent", cliDefault: "agy",
      snapshot: { state: "available", authenticated: false }, models: { default: "model", options: [] },
      install: { managed: { label: "Install Antigravity", downloadBytes: 10 } },
    }];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("Sign in with Google");
    expect(html).toContain("Set up");
    expect(html).toContain("CLI path and updates");
    fixture.instances[0].access = "custom";
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("Sign in with Google");
  });

  // MOCA-292: a key engine has no CLI, so it used to drop off this page the
  // moment its key was saved, even a mistyped one, with no way back to it.
  it("keeps an API-key engine listed after its key is saved and links to changing the key", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    const openai = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
      instanceId: "openai", displayName: "OpenAI", driverKind: "openai-compat", access: "api",
      snapshot, models: { default: "gpt-5", options: [] },
    });
    fixture.instances = [openai({ state: "unavailable", reason: "No API key" })];
    const before = renderToStaticMarkup(createElement(EnginesSettings));
    expect(before).toContain("OpenAI needs an API key");
    expect(before).toContain("Open API keys");
    expect(before).not.toContain("Change key");

    fixture.instances = [openai({ state: "available", authenticated: true, version: null })];
    const saved = renderToStaticMarkup(createElement(EnginesSettings));
    expect(saved).toContain('data-engine-card="openai"');
    expect(saved).toContain('data-engine-setup-api-key="configured"');
    expect(saved).toContain("OpenAI uses your API key");
    expect(saved).toContain("Change key");
    expect(saved).not.toContain("OpenAI needs an API key");

    // A remote client cannot reach this server's key settings.
    vi.stubGlobal("window", { ogb: { remoteClient: { active: true } } });
    const remote = renderToStaticMarkup(createElement(EnginesSettings));
    expect(remote).toContain("open Settings → API keys on the computer running Hattera");
    expect(remote).not.toContain("Change key");

    // A Company-managed key is not the person's to change.
    vi.stubGlobal("window", {});
    fixture.instances = [{ ...openai({ state: "available", authenticated: true, version: null }), managed: { organizationId: "org", organizationName: "Acme" } }];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("Change key");
  });
});

describe("Settings → Engines → Antigravity → Free up space", () => {
  const antigravity = (freeUpSpace?: boolean): InstanceInfo => ({
    instanceId: "agy", displayName: "Antigravity", driverKind: "antigravityAgent", cliDefault: "agy",
    snapshot: { state: "available", authenticated: true }, models: { default: "model", options: [] },
    ...(freeUpSpace ? { freeUpSpace } : {}),
  });

  it("appears only where the server says the engine leaves files behind (Antigravity on Windows)", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [antigravity(true)];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("Leftover files");
    expect(html).toContain("Free up space");
    expect(html).toContain("Nothing is deleted until you confirm.");
    fixture.instances = [antigravity()];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("Free up space");
  });

  it("says how much it found before offering to delete", () => {
    const found = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "found", bytes: 2.5 * 1024 ** 3, complete: true },
    }));
    expect(found).toContain("Found 2.5 GB of leftover files.");
    expect(found).toContain("Delete them");
    expect(found).toContain("Cancel");
    const partial = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "found", bytes: 340 * 1024 ** 2, complete: false },
    }));
    expect(partial).toContain("Found at least 340 MB of leftover files.");
  });

  it("reports what it freed and what it had to leave", () => {
    const done = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "done", freedBytes: 1.26 * 1024 ** 3, remaining: 1 },
    }));
    expect(done).toContain("Freed 1.3 GB.");
    expect(done).toContain("Some files are still in use and were left alone.");
    const nothing = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "done", freedBytes: 0, remaining: 2 },
    }));
    expect(nothing).not.toContain("Freed");
    expect(nothing).toContain("Some files are still in use and were left alone.");
    expect(formatDiskSize(10)).toBe("less than 1 MB");
  });
});

describe("Settings → Engines → Claude accounts", () => {
  function claude(authenticated?: boolean, isDefault = false): InstanceInfo {
    return {
      instanceId: isDefault ? "claude" : "claude-work",
      driverKind: "claudeAgent",
      displayName: "Work",
      cliDefault: "claude",
      snapshot: { state: "available", authenticated, account: { email: "work@example.test", organization: "Studio" } },
      models: { default: "sonnet", options: [] },
      claudeAccount: { configDir: "/profiles/work", signInCommand: "CLAUDE_CONFIG_DIR=/profiles/work claude auth login", signInShell: "sh", isDefault },
    };
  }

  function renderClaude(instance: InstanceInfo, assigned = false) {
    fixture.instances = [instance];
    fixture.bots = assigned ? [{ modelSelection: { instanceId: instance.instanceId } } as Bot] : [];
    return renderToStaticMarkup(createElement(EnginesSettings));
  }

  it("offers an account name and an optional directory without implying sign-in", () => {
    const markup = renderToStaticMarkup(createElement(ClaudeAccountForm, { onSaved: () => {} }));
    expect(markup).toContain("Personal or Work");
    expect(markup).toContain("Automatic private directory");
    expect(markup).toContain("not a signed-in session");
    expect(markup).not.toContain("T3");
    expect(markup).not.toContain("Claude connected");
    expect(renderClaude({ ...claude(), accountProfile: { canAdd: true, isolated: false, removable: false } })).toContain("Add another account");
  });

  it("uses the exact server command and directs remote users to the server", () => {
    const markup = renderClaude(claude(false));
    expect(markup).toContain("CLAUDE_CONFIG_DIR=/profiles/work claude auth login");
    expect(markup).toContain("run it on the server, not this device");
    expect(markup).toContain("Check account");
    expect(markup).toContain("Sign-in required");
    expect(markup).not.toContain("Claude connected");
    expect(markup).not.toContain("work@example.test");
  });

  it("only announces a connected account from its authenticated snapshot", () => {
    expect(renderClaude(claude())).toContain("Account status unknown");
    const connected = renderClaude(claude(true));
    expect(connected).toContain("Claude connected");
    expect(connected).toContain("work@example.test · Studio");
  });

  it("labels the server's Windows command and keeps the default directory implicit", () => {
    const instance = claude(true, true);
    instance.claudeAccount = { ...instance.claudeAccount!, configDir: "", signInShell: "powershell" };
    const markup = renderClaude(instance);
    expect(markup).toContain("Use PowerShell for this command.");
    expect(markup).toContain("Normal Claude configuration");
    expect(markup).toMatch(/placeholder="Normal Claude configuration"[^>]*value=""/);
  });

  it("offers Claude sign-out only for a signed-in account the server can sign out", () => {
    const hosted = { ...claude(true), authentication: { method: "paste-code" as const, signOut: true } };
    const html = renderClaude(hosted);
    expect(html).toContain("Sign out of Claude");
    expect(html).toContain("different Claude subscription");
    expect(html).not.toContain("claude auth logout");
    expect(renderClaude(claude(true))).not.toContain("Sign out of Claude");
    expect(renderClaude({ ...claude(false), authentication: { method: "paste-code" as const, signOut: true } })).not.toContain("Sign out of Claude");
    expect(renderClaude(hosted, true)).toContain("1 bot(s) use this account");
    expect(renderClaude(hosted, true)).toContain("Running tasks are not cancelled by signing out");
    expect(html).toContain("Stop running Claude tasks before switching accounts");
    expect(html).not.toContain("pause");
  });

  it("names the workspace API key instead of a person and offers no sign-out for it", () => {
    const keyed = claude(true);
    keyed.snapshot = { state: "available", authenticated: true, account: { method: "api-key" } };
    keyed.authentication = { method: "paste-code", signOut: true };
    const html = renderClaude(keyed);
    expect(html).toContain("workspace API key");
    expect(html).not.toContain("work@example.test");
    expect(html).not.toContain("Sign out of Claude");
  });

  it("protects the default and assigned accounts and explains credential preservation", () => {
    const defaultMarkup = renderClaude(claude(true, true));
    expect(defaultMarkup).toContain("Default account");
    expect(defaultMarkup).not.toContain(">Remove account</button>");
    const assignedMarkup = renderClaude(claude(true), true);
    expect(assignedMarkup).toMatch(/<button[^>]*disabled=""[^>]*>Remove account<\/button>/);
    expect(assignedMarkup).toContain("Choose a different model provider for every bot");
    expect(renderClaude(claude(true))).toContain("credentials and files stay on disk");
  });
});

// P1-18: an engine's row shows where its binary was looked for, what each
// place gave and why, and keeps Set CLI at hand to point at a binary.
describe("Settings → Engines → detection report", () => {
  const report = {
    cli: "opencode", setByYou: false, chosen: null, checkedAt: 1,
    places: [
      { kind: "path", place: "/fixture/bare-path", label: "the app's PATH", result: "no-folder", path: null, reason: "This folder does not exist." },
      { kind: "known", place: "/fixture/home/Library/pnpm", label: "pnpm global", result: "not-found", path: null, reason: "No opencode here." },
      { kind: "login-shell", place: "/bin/zsh", label: "your login shell (command -v)", result: "timed-out", path: null, reason: "Your login shell (/bin/zsh) did not answer within 5 seconds." },
    ],
  } satisfies NonNullable<InstanceInfo["detection"]>;
  const advancedTag = (html: string) => /<details[^>]*data-engine-advanced[^>]*>/.exec(html)?.[0] ?? "";
  const renderRow = (instance: Partial<InstanceInfo>) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", cliDefault: "opencode",
      snapshot: { state: "unavailable", reason: "`opencode` isn't installed, or isn't on this app's PATH." },
      models: { default: "", options: [] }, detection: report, ...instance,
    }];
    // Static markup escapes quotes; the text a person reads has them.
    return renderToStaticMarkup(createElement(EnginesSettings)).replaceAll("&#x27;", "'");
  };

  it("lists every place searched with its result and reason, open while the engine is unavailable", () => {
    const html = renderRow({});
    expect(html).toContain("Where Hattera looked for opencode");
    for (const place of report.places) {
      expect(html).toContain(place.place);
      expect(html).toContain(place.label);
    }
    expect(html).toContain("No such folder");
    expect(html).toContain("No opencode here.");
    expect(html).toContain("Timed out");
    expect(html).toContain("did not answer within 5 seconds");
    expect(html).toContain("Not found in any of these places.");
    expect(advancedTag(html)).toContain(' open=""');
    expect(html).toContain("Set CLI");
  });

  it("names the binary a turn runs and why its check failed, and a binary the owner set", () => {
    const hanging = "/fixture/own/opencode";
    const html = renderRow({
      cli: hanging,
      snapshot: { state: "unavailable", reason: `\`${hanging}\` version check timed out after 30 seconds.` },
      detection: { cli: hanging, setByYou: true, chosen: hanging, checkedAt: 1, places: [
        { kind: "set-by-you", place: hanging, label: "set by you", result: "found", path: hanging, reason: `\`${hanging}\` version check timed out after 30 seconds.` },
      ] },
    });
    expect(html).toContain("Set by you");
    expect(html).toContain(`Runs ${hanging}`);
    expect(html).toContain("version check timed out after 30 seconds");
  });

  it("lists every copy found with its version, says why the chosen one runs, and offers the other copy", () => {
    const own = "/fixture/terminal-bin/opencode";
    const app = "/fixture/data/tools/engines/opencode/uuid/bin/opencode";
    const html = renderRow({ snapshot: { state: "available", version: "2.0.0" }, detection: { cli: "opencode", setByYou: false, chosen: own, why: "first-found", checkedAt: 1, places: [
      { kind: "path", place: "/fixture/terminal-bin", label: "the app's PATH", result: "found", path: own, reason: null, version: "2.0.0" },
      { kind: "app", place: "/fixture/data/tools/engines/opencode/uuid/bin", label: "installed by Hattera", result: "found", path: app, reason: `Found, but ${own} comes first.`, version: "0.9.0" },
    ] } });
    expect(html).toContain("· 2.0.0");
    expect(html).toContain("· 0.9.0");
    expect(html).toContain("Your own copy runs: it is the first one found.");
    expect(html).toMatch(/data-detection-choose="app"[^>]*>Use Hattera's copy</);
    const chosenApp = renderRow({ snapshot: { state: "available", version: "0.9.0" }, detection: { cli: "opencode", setByYou: false, chosen: app, why: "only-copy", checkedAt: 1, places: [
      { kind: "app", place: "/fixture/data/tools/engines/opencode/uuid/bin", label: "installed by Hattera, chosen to run", result: "found", path: app, reason: null, version: "0.9.0" },
      { kind: "path", place: "/fixture/terminal-bin", label: "the app's PATH", result: "found", path: own, reason: `Found, but ${app} comes first.` },
    ] } });
    expect(chosenApp).toContain("Hattera installed it because no other copy was found.");
    expect(chosenApp).toMatch(/data-detection-choose="own"[^>]*>Use your own copy</);
  });

  it("keeps the report folded away for an engine that works", () => {
    const html = renderRow({ snapshot: { state: "available", version: "1.0.0" }, detection: { ...report, chosen: "/fixture/opencode" } });
    expect(html).toContain("Where Hattera looked for opencode");
    expect(advancedTag(html)).not.toContain(' open=""');
  });
});

// P1-19: an engine that runs but lists no models says so, with the probe's reason.
describe("Settings → Engines → available, no models", () => {
  const renderCatalog = (catalog: InstanceInfo["catalog"], models: InstanceInfo["models"]["options"] = []) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", cliDefault: "opencode",
      snapshot: { state: "available", authenticated: true, version: "1.0.0" },
      models: { default: models[0]?.id ?? "", options: models }, catalog,
    }];
    return renderToStaticMarkup(createElement(EnginesSettings));
  };

  it("shows available, no models with the probe's reason", () => {
    const html = renderCatalog({ state: "probe_failed", reason: "OpenCode did not list its models within 180 seconds.", observedAt: 1, models: 0 });
    expect(html).toContain("Available, no models");
    expect(html).toContain("OpenCode did not list its models within 180 seconds.");
    expect(html).toContain("Hattera checks again on its own");
  });

  it("says why a model list may be out of date only when the configured address redirects", () => {
    const failed = renderCatalog({ source: "provider-listed", state: "probe_failed", reason: "fetch failed", observedAt: 1, models: 1 }, [{ id: "fixture/one", label: "One" }]);
    expect(failed).not.toContain("Model list may be out of date");
    expect(failed).not.toContain("fetch failed");
    const html = renderCatalog({ source: "provider-listed", state: "probe_failed", redirected: true, reason: "The usual source did not answer.", observedAt: 1, models: 1 }, [{ id: "fixture/one", label: "One" }]);
    expect(html).toContain("Model list may be out of date");
    expect(html).toContain("The usual source did not answer.");
  });

  it("says nothing of the kind while the engine lists models", () => {
    const html = renderCatalog({ state: "ok", reason: null, observedAt: 1, models: 1 }, [{ id: "fixture/one", label: "One" }]);
    expect(html).not.toContain("Available, no models");
    expect(html).not.toContain("Model list may be out of date");
  });
});

describe("Add provider", () => {
  it("offers Add provider apart from Add another account, and shows an own provider with its edit action", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [{
      instanceId: "custom-1", driverKind: "openai-compat", displayName: "LAN box", access: "api",
      accountProfile: { canAdd: false, isolated: true, removable: false },
      customProvider: { kind: "chat-completions", displayName: "LAN box", url: "http://192.168.1.2:8080/v1", insecure: true, hasKey: false,
        auth: { scheme: "none" }, headers: [], listModels: true, models: [] },
      snapshot: { state: "unavailable", reason: "The server did not answer." },
      models: { default: "", options: [] },
    }];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("data-add-provider");
    expect(html).toContain('data-custom-provider="custom-1"');
    expect(html).toContain("Edit provider");
    expect(html).toContain("The server did not answer.");
    expect(html).not.toContain("Add another account");
  });

  it("uploads an icon through the icon route's own checks, and keeps a saved upload unless the owner picks another", async () => {
    const { initialState, inputOf, iconUpload, providerIconFromFile } = await import("./AddProvider");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const file = (type: string, base64: string) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      return { type, size: bytes.length, arrayBuffer: async () => bytes.buffer };
    };
    const decode = async () => ({ width: 1, height: 1 });
    expect(await providerIconFromFile(file("image/png", png), decode)).toEqual({ kind: "custom", dataUrl: `data:image/png;base64,${png}` });
    await expect(providerIconFromFile(file("image/gif", png), decode)).rejects.toThrow("Upload a PNG, JPEG, or WebP image.");
    // A file that claims PNG but is not one fails the same check the route makes.
    await expect(providerIconFromFile(file("image/png", "/9j/AA=="), decode)).rejects.toThrow(/complete PNG, JPEG, or WebP/);
    await expect(providerIconFromFile({ type: "image/png", size: 200 * 1024, arrayBuffer: async () => new ArrayBuffer(0) }, decode)).rejects.toThrow("128 KB");
    await expect(providerIconFromFile(file("image/png", png), async () => ({ width: 2048, height: 2048 }))).rejects.toThrow(/at most 1024/);

    // A new upload is sent through the icon route after saving, never in the provider's own settings.
    const base = { ...initialState("chat-completions"), displayName: "Mine", url: "https://x.test/v1" };
    const uploaded = { ...base, icon: "custom" as const, upload: `data:image/png;base64,${png}` };
    expect(inputOf(uploaded)).not.toHaveProperty("icon");
    expect(iconUpload(uploaded)).toEqual({ kind: "custom", dataUrl: `data:image/png;base64,${png}` });
    // A saved upload stays (no icon in the edit), a preset replaces it, and "No icon" removes it.
    const saved = initialState("chat-completions", { kind: "chat-completions", displayName: "Mine", url: "https://x.test/v1", insecure: false, hasKey: false,
      auth: { scheme: "none" }, headers: [], listModels: true, models: [] }, { kind: "custom", dataUrl: `data:image/png;base64,${png}` });
    expect(saved.icon).toBe("custom");
    expect(inputOf(saved)).not.toHaveProperty("icon");
    expect(iconUpload(saved)).toBeNull();
    expect(inputOf({ ...saved, icon: "azure" })).toMatchObject({ icon: { kind: "preset", preset: "azure" } });
    expect(inputOf({ ...saved, icon: "" })).toMatchObject({ icon: null });
  });

  it("shows an output limit learned from the provider on its model, and one for a model with no row of its own", async () => {
    vi.stubGlobal("window", {});
    const { ProviderForm } = await import("./AddProvider");
    const instance = {
      instanceId: "custom-g", driverKind: "openai-compat", displayName: "Gateway", access: "api",
      customProvider: { kind: "messages", displayName: "Gateway", url: "https://gw.example.test", insecure: false, hasKey: false,
        auth: { scheme: "none" }, headers: [], listModels: true, models: [{ id: "small" }],
        learned: [{ id: "small", maxOutputTokens: 4096, observedAt: 1 }, { id: "listed", maxOutputTokens: 8192, observedAt: 1 }] },
      snapshot: { state: "available" }, models: { default: "small", options: [] },
    } as unknown as InstanceInfo;
    const html = renderToStaticMarkup(createElement(ProviderForm, { kind: "messages", instance, onDone: () => {} }));
    expect(html).toContain('data-learned-output="small"');
    expect(html).toContain("Longest answer 4096 tokens, learned from the provider");
    expect(html).toContain('data-learned-output="listed"');
    expect(html).toContain("Longest answer 8192 tokens, learned from the provider");
  });

  it("keeps a saved secret when an edit leaves it empty, and removes the key only when asked", async () => {
    const { initialState, inputOf } = await import("./AddProvider");
    const saved = initialState("chat-completions", { kind: "chat-completions", displayName: "Gateway", url: "https://gw.example.test/v1", insecure: false, hasKey: true,
      auth: { scheme: "header", header: "api-key" }, headers: [{ name: "x-team", stored: true }], listModels: false,
      models: [{ id: "m", contextWindow: 1000, maxOutputTokens: 64000, tools: false, price: { input: 1, output: 2 } }] });
    expect(inputOf(saved)).toEqual({ kind: "chat-completions", displayName: "Gateway", icon: null, url: "https://gw.example.test/v1", allowInsecureHttp: false,
      auth: { scheme: "header", header: "api-key" }, headers: [{ name: "x-team" }], listModels: false,
      models: [{ id: "m", contextWindow: 1000, maxOutputTokens: 64000, tools: false, price: { input: 1, output: 2 } }] });
    expect(inputOf({ ...saved, removeKey: true })).toMatchObject({ key: "" });
    expect(inputOf({ ...saved, key: "new" })).toMatchObject({ key: "new" });
    const agent = inputOf({ ...initialState("acp"), displayName: "Agent", command: "my-agent", args: "acp\n--flag", versionCommand: "my-agent", versionArgs: "--version" });
    expect(agent).toEqual({ kind: "acp", displayName: "Agent", icon: null, command: "my-agent", args: ["acp", "--flag"], cwd: { mode: "thread" }, env: [], version: { command: "my-agent", args: ["--version"] } });
  });
});
