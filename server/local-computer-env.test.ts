// What the computer driver behind the gate is started with. A stand-in
// driver under Node: no computer, no server, no Electron.
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

import { gatedLocalComputer } from "./local-computer.ts";
import { plantSecrets } from "./testing/planted-env.ts";

it("gives the driver its descriptor's variables and none of the keys around the gate", () => {
  const driver = "process.stdin.once('data', () => { process.stdout.write(JSON.stringify(process.env) + '\\n'); process.exit(0); })";
  const gated = gatedLocalComputer({ command: process.execPath, args: ["-e", driver], env: { CUA_DRIVER_EMBEDDED: "1" }, platform: "darwin", scope: "local-computer" }, { url: "http://127.0.0.1:1/control", token: "turn-token" });
  const planted = plantSecrets();
  try {
    const { stdout, stderr } = spawnSync(gated.command, gated.args, { env: { ...process.env, ...gated.env }, input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`, encoding: "utf8", timeout: 15_000 });
    expect(JSON.parse(stdout.split("\n")[0]!), stderr).toMatchObject({ CUA_DRIVER_EMBEDDED: "1", HOME: process.env.HOME });
    expect(planted.leaked(stdout)).toEqual([]);
    expect(stdout).not.toContain("turn-token");
  } finally {
    planted.restore();
  }
});
