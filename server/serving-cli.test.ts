import { PassThrough } from "node:stream";
import { setImmediate as settled } from "node:timers/promises";
import { expect, it } from "vitest";

import { ENTER_OFF, ENTER_ON, listenToServingCli } from "./serving-cli.ts";

const token = "t".repeat(43);

it("takes the secret, then follows whether Enter is listened for", async () => {
  const stdin = new PassThrough();
  const cli = listenToServingCli(stdin);
  const say = async (text: string) => { stdin.write(text); await settled(); };
  expect(cli.ownerToken()).toBeUndefined();
  // Nothing counts before the secret, and a line may arrive in pieces.
  await say(`${ENTER_ON}\n${token.slice(0, 20)}`);
  expect([cli.ownerToken(), cli.enterListening()]).toEqual([undefined, false]);
  await say(`${token.slice(20)}\n`);
  expect([cli.ownerToken(), cli.enterListening()]).toEqual([token, false]);
  await say(`${ENTER_ON}\n`);
  expect(cli.enterListening()).toBe(true);
  await say(`${ENTER_OFF}\n`);
  expect(cli.enterListening()).toBe(false);
  // The first secret stays.
  await say(`${"u".repeat(43)}\n${ENTER_ON}\n`);
  expect([cli.ownerToken(), cli.enterListening()]).toEqual([token, true]);
});

it("stops naming the terminal when the process that serves is gone, and keeps the secret", async () => {
  const stdin = new PassThrough();
  const cli = listenToServingCli(stdin);
  stdin.end(`${token}\n${ENTER_ON}\n`);
  await settled(); await settled();
  expect([cli.ownerToken(), cli.enterListening()]).toEqual([token, false]);
});
