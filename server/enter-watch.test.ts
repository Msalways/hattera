import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";

import { watchEnter } from "./enter-watch.ts";
import type { EnterState } from "./serving-cli.ts";

/** A terminal whose keys the test types, and what the system says of it. */
async function watch(first: EnterState, input = new PassThrough(), terminal = true) {
  const system = { state: first };
  const told: EnterState[] = [];
  const onEnter = vi.fn();
  const watching = await watchEnter({ input, terminal, tell: (state) => { told.push(state); }, onEnter, foreground: async () => system.state, checkMs: 10 });
  return { system, told, onEnter, watching, input };
}
const continued = () => { for (const handler of process.listeners("SIGCONT")) handler("SIGCONT"); };

it("follows Ctrl+Z, bg, fg and Ctrl+D", async () => {
  const { system, told, onEnter, watching, input } = await watch("on");
  expect(told).toEqual(["on"]);
  input.write("\n");
  await vi.waitFor(() => expect(onEnter).toHaveBeenCalledOnce());
  system.state = "off"; continued(); // Ctrl+Z, then bg
  await vi.waitFor(() => expect(told).toEqual(["on", "unknown", "off"]));
  expect(input.isPaused()).toBe(true); // a background job that reads the terminal is stopped
  system.state = "on"; // fg on a running job: no signal, and no Enter
  await vi.waitFor(() => expect(told.at(-1)).toBe("on"));
  expect(input.isPaused()).toBe(false);
  continued(); // Ctrl+Z, then fg at once
  await vi.waitFor(() => expect(told.slice(-2)).toEqual(["unknown", "on"]));
  input.end(); // Ctrl+D
  await vi.waitFor(() => expect(told.at(-1)).toBe("off"));
  expect(watching.state()).toBe("off");
  expect(process.listeners("SIGCONT")).toEqual([]);
});

it("started in the background, is off until it is brought to the front", async () => {
  const { system, told, watching } = await watch("off");
  expect(told).toEqual(["off"]);
  system.state = "on";
  await vi.waitFor(() => expect(told).toEqual(["off", "on"]));
  watching.close();
  expect(told.at(-1)).toBe("off");
  expect(process.listeners("SIGCONT")).toEqual([]);
});

it("does not read the terminal while the system does not say, and looks again", async () => {
  const { system, told, onEnter, watching, input } = await watch("unknown");
  expect([watching.state(), told, input.isPaused()]).toEqual(["unknown", [], true]);
  input.write("\n");
  await new Promise((done) => setTimeout(done, 30));
  expect(onEnter).not.toHaveBeenCalled();
  system.state = "on"; // it had only been too slow to answer
  await vi.waitFor(() => expect(told).toEqual(["on"]));
  await vi.waitFor(() => expect(onEnter).toHaveBeenCalledOnce());
  watching.close();
});

it("does not listen again on an ended terminal, as when the server restarts itself", async () => {
  const { told, input } = await watch("on");
  input.end();
  await vi.waitFor(() => expect(told).toEqual(["on", "off"]));
  const again = await watch("on", input);
  expect([again.told, again.watching.state()]).toEqual([["off"], "off"]);
});

it("listens again on a terminal that is still open after a restart", async () => {
  const first = await watch("on");
  first.watching.close();
  const again = await watch("on", first.input);
  first.input.write("\n");
  await vi.waitFor(() => expect(again.onEnter).toHaveBeenCalledOnce());
  expect(first.onEnter).not.toHaveBeenCalled();
  again.watching.close();
});

it("is off without a terminal", async () => {
  const { told } = await watch("on", new PassThrough(), false);
  expect(told).toEqual(["off"]);
});
