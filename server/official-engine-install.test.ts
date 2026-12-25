import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { plantSecrets } from "./testing/planted-env.ts";
import { installOfficialEngine, managedHermesHome, officialEngineBinDir, officialEngineFor } from "./official-engine-install.ts";
import { findCliCandidates } from "./env-path.ts";

const scratch: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const path of scratch.splice(0)) await removeTempDir(path);
});

it("only offers built-in official installers on supported systems and never in a sealed fixture", () => {
  const old = process.env.OMB_TEST_SEALED_PATH;
  try {
    // Outside a sealed run (every test run is sealed: testing/setup.ts).
    delete process.env.OMB_TEST_SEALED_PATH;
    expect(officialEngineFor("cursorAgent", "win32")).toEqual({ vendor: "cursor" });
    expect(officialEngineFor("hermesAgent", "linux")).toEqual({ vendor: "hermes" });
    expect(officialEngineFor("fake", "win32")).toBeNull();
    expect(officialEngineFor("cursorAgent", "freebsd")).toBeNull();
    process.env.OMB_TEST_SEALED_PATH = "1";
    expect(officialEngineFor("cursorAgent")).toBeNull();
  } finally {
    if (old === undefined) delete process.env.OMB_TEST_SEALED_PATH;
    else process.env.OMB_TEST_SEALED_PATH = old;
  }
});

it.each(["cursor", "hermes"] as const)("runs the official %s installer in the server's owned folder and verifies its CLI", async (vendor) => {
  const base = mkdtempSync(join(tmpdir(), "hattera-official-install-"));
  scratch.push(base);
  // A real executable lets the installer verify --version. Link the Node
  // fixture on the same volume rather than copying ~100 MB for each case;
  // cross-volume CI homes fall back to a copy. Both paths are test-owned.
  const windowsExecutable = (cli: string) => `try { New-Item -ItemType HardLink -Path (Join-Path $dir "${cli}.exe") -Target (Get-Command node).Source -ErrorAction Stop | Out-Null } catch { Copy-Item (Get-Command node).Source (Join-Path $dir "${cli}.exe") -ErrorAction Stop }`;
  const script = process.platform === "win32"
    ? vendor === "cursor"
      ? '$dir = Join-Path $env:LOCALAPPDATA "cursor-agent"; New-Item -ItemType Directory -Force $dir | Out-Null; ' + windowsExecutable("cursor-agent")
      : '$dir = Join-Path $env:HERMES_HOME "bin"; New-Item -ItemType Directory -Force $dir | Out-Null; ' + windowsExecutable("hermes")
    : vendor === "cursor"
      ? 'mkdir -p "$HOME/.local/bin"; printf "#!/bin/sh\\necho fixture\\n" > "$HOME/.local/bin/cursor-agent"; chmod +x "$HOME/.local/bin/cursor-agent"'
      // Hermes' install.sh: the checkout goes to --dir (default
      // <--hermes-home>/hermes-agent) and its command to .hermes/bin there.
      : [
        'home="$HERMES_HOME"; dir=""',
        'while [ $# -gt 0 ]; do case "$1" in --hermes-home) home="$2"; shift 2 ;; --dir) dir="$2"; shift 2 ;; *) shift ;; esac; done',
        'bin="${dir:-$home/hermes-agent}/.hermes/bin"',
        'mkdir -p "$bin"; printf "#!/bin/sh\\necho fixture\\n" > "$bin/hermes"; chmod +x "$bin/hermes"',
      ].join("\n");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const response = new Response(script, { status: 200 });
    Object.defineProperty(response, "url", { value: url });
    return response;
  }));
  await installOfficialEngine(vendor, base);
  const cli = vendor === "cursor" ? "cursor-agent" : "hermes";
  expect(findCliCandidates(cli).some((path) => path.startsWith(officialEngineBinDir(vendor, base)))).toBe(true);
  if (vendor === "hermes") expect(managedHermesHome(base)).not.toBeNull();
});

it.each(["cursor", "hermes"] as const)("gives the downloaded %s script none of the keys this process holds", async (vendor) => {
  const base = mkdtempSync(join(tmpdir(), "hattera-official-env-"));
  scratch.push(base);
  const printed = join(base, "printed");
  const script = process.platform === "win32"
    ? `Get-ChildItem Env: | ForEach-Object { "$($_.Name)=$($_.Value)" } | Set-Content -LiteralPath '${printed.replaceAll("'", "''")}' -Encoding utf8; exit 1`
    : `/usr/bin/env > ${JSON.stringify(printed)}; exit 1`;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const response = new Response(script, { status: 200 });
    Object.defineProperty(response, "url", { value: url });
    return response;
  }));
  const planted = plantSecrets();
  try {
    await expect(installOfficialEngine(vendor, base)).rejects.toThrow("exited with an error");
    const env = readFileSync(printed, "utf8");
    // Windows spells it Path.
    expect(env).toMatch(/^PATH=/im);
    expect(planted.leaked(env)).toEqual([]);
  } finally {
    planted.restore();
  }
});

it("says how the installed command failed its --version check and what it printed", async () => {
  const base = mkdtempSync(join(tmpdir(), "hattera-official-broken-"));
  scratch.push(base);
  // Windows has no #! scripts: the broken command is a node script behind a
  // .cmd launcher, which the CLI resolver runs as `node <script>`.
  const script = process.platform === "win32" ? [
    '$dir = Join-Path $env:HERMES_HOME "bin"; New-Item -ItemType Directory -Force $dir | Out-Null',
    'Set-Content -LiteralPath (Join-Path $dir "hermes.js") -Encoding ascii -Value \'process.stderr.write("no module named hermes\\n"); process.exit(3);\'',
    'Set-Content -LiteralPath (Join-Path $dir "hermes.cmd") -Encoding ascii -Value \'@echo off\', \'node "%~dp0\\hermes.js" %*\'',
  ].join("\r\n") : [
    'home="$HERMES_HOME"; dir=""',
    'while [ $# -gt 0 ]; do case "$1" in --hermes-home) home="$2"; shift 2 ;; --dir) dir="$2"; shift 2 ;; *) shift ;; esac; done',
    'bin="${dir:-$home/hermes-agent}/.hermes/bin"',
    'mkdir -p "$bin"; printf "#!/bin/sh\\necho no module named hermes >&2\\nexit 3\\n" > "$bin/hermes"; chmod +x "$bin/hermes"',
  ].join("\n");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const response = new Response(script, { status: 200 });
    Object.defineProperty(response, "url", { value: url });
    return response;
  }));
  await expect(installOfficialEngine("hermes", base)).rejects.toThrow("hermes installed, but `hermes --version` exited with code 3. It printed: no module named hermes");
});

it("rejects an installer redirected away from the provider before executing it", async () => {
  const base = mkdtempSync(join(tmpdir(), "hattera-official-redirect-"));
  scratch.push(base);
  vi.stubGlobal("fetch", vi.fn(async () => {
    const response = new Response("exit 0", { status: 200 });
    Object.defineProperty(response, "url", { value: "https://other.example/install" });
    return response;
  }));
  await expect(installOfficialEngine("cursor", base)).rejects.toThrow("could not be downloaded");
  expect(findCliCandidates("cursor-agent").some((path) => path.startsWith(officialEngineBinDir("cursor", base)))).toBe(false);
});
