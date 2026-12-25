import { PassThrough } from "node:stream";
import { setImmediate as settled } from "node:timers/promises";
import { expect, it } from "vitest";

import { enterLine, listenToServingCli } from "./serving-cli.ts";

const token = "t".repeat(43);

it("takes the secret, then follows whether Enter is listened for", async () => {
  const stdin = new PassThrough();
  const cli = listenToServingCli(stdin);
  const say = async (text: string) => { stdin.write(text); await settled(); };
  expect(cli.ownerToken()).toBeUndefined();
  // Nothing counts before the secret, and a line may arrive in pieces.
  await say(`${enterLine("on")}\n${token.slice(0, 20)}`);
  expect([cli.ownerToken(), cli.enter()]).toEqual([undefined, "unknown"]);
  await say(`${token.slice(20)}\n`);
  expect([cli.ownerToken(), cli.enter()]).toEqual([token, "unknown"]);
  await say(`${enterLine("on")}\n`);
  expect(cli.enter()).toBe("on");
  await say(`${enterLine("off")}\n`);
  expect(cli.enter()).toBe("off");
  await say(`${enterLine("unknown")}\n`);
  expect(cli.enter()).toBe("unknown");
  // The first secret stays.
  await say(`${"u".repeat(43)}\n${enterLine("on")}\n`);
  expect([cli.ownerToken(), cli.enter()]).toEqual([token, "on"]);
});

it("stops naming the terminal when the process that serves is gone, and keeps the secret", async () => {
  const stdin = new PassThrough();
  const cli = listenToServingCli(stdin);
  stdin.end(`${token}\n${enterLine("on")}\n`);
  await settled(); await settled();
  expect([cli.ownerToken(), cli.enter()]).toEqual([token, "off"]);
});
