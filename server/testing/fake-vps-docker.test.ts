// The stand-in docker answers under the environment the server gives a real
// one, so the VPS tests, which only CI runs, do not depend on a variable the
// allow-list leaves out. No server: the script is run by itself.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { childEnv, CONTAINER_CLIENT, DIRECT } from "../child-env.ts";
import { fakeVpsDocker } from "./fake-vps-docker.ts";

it.skipIf(process.platform === "win32")("answers and logs when it is started with a docker client's environment", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb fake vps docker's "));
  const log = join(dir, "docker.log");
  const docker = join(dir, "docker");
  writeFileSync(docker, fakeVpsDocker({ dir, log, containerId: "c".repeat(64) }), { mode: 0o755 });
  writeFileSync(join(dir, "image.json"), "[]");
  writeFileSync(join(dir, "container.json.tpl"), '[{"Name":"/__NAME__"}]');
  // As vps-computer.ts starts it.
  const env = childEnv({ pass: [...DIRECT, ...CONTAINER_CLIENT] });
  const run = (...args: string[]) => execFileSync(docker, ["-H", "ssh://vps", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  expect(run("image", "inspect", "an-image")).toBe("[]");
  expect(run("inspect", "a-box")).toBe('[{"Name":"/a-box"}]');
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["-H ssh://vps image inspect an-image", "-H ssh://vps inspect a-box"]);
});
