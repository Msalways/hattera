// @vitest-environment happy-dom
// The latest try beside a component's commands follows them: the page asks
// again once they change, so results of a removed command do not stay.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { createServerCache, ServerCacheContext } from "@/state/server-cache";
import type { ComponentTryResponse, ProjectCommand, TriedCommand } from "../../shared/projects";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let answer: ComponentTryResponse = { try: null, preparing: null };
const asked = vi.fn();
serveFakeApi((path) => {
  asked(path);
  return answer;
});
const { TryCommands } = await import("./ProjectsSettings");

const command = (kind: ProjectCommand["kind"], timeoutMs?: number): ProjectCommand => ({ kind, cmd: ["npm", kind], cwdRel: "", ...(timeoutMs ? { timeoutMs } : {}) });
const ran = (kind: ProjectCommand["kind"]): TriedCommand => ({ kind, cmd: ["npm", kind], cwdRel: "", command: `npm ${kind}`, outcome: "passed", exitCode: 0, durationMs: 1, files: null, filesFrom: null, skippedFiles: [], leftFiles: [], movedTo: null, output: [] });
const tried = (...kinds: ProjectCommand["kind"][]): ComponentTryResponse => ({ preparing: null, try: { state: "finished", startedAt: 1, finishedAt: 2, branch: "main", sha: "abc", setupFailure: null, leftFiles: [], commands: kinds.map(ran), kept: null } });

let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); });

it("asks for the try again when the saved commands change, and only then", async () => {
  const host = document.createElement("div");
  root = createRoot(host);
  const cache = createServerCache();
  const show = (commands: ProjectCommand[]) => act(async () => root!.render(createElement(ServerCacheContext.Provider, { value: cache },
    createElement(TryCommands, { projectId: "p", componentId: "app", branch: "main", commands, onEnded: () => {} }))));
  const results = () => [...host.querySelectorAll("[data-tried]")].map((row) => row.firstElementChild!.textContent);
  answer = tried("test", "lint");
  await show([command("test"), command("lint")]);
  expect(results()).toEqual(["test: npm test", "lint: npm lint"]);
  await show([command("test", 60_000), command("lint")]);
  expect(asked).toHaveBeenCalledTimes(1);
  answer = tried("test");
  await show([command("test")]);
  expect(asked).toHaveBeenCalledTimes(2);
  expect(results()).toEqual(["test: npm test"]);
});

it("says how far a work copy is with getting ready for the sandbox", async () => {
  const host = document.createElement("div");
  root = createRoot(host);
  answer = { try: null, preparing: { done: 1200, files: 30000 } };
  await act(() => root!.render(createElement(ServerCacheContext.Provider, { value: createServerCache() },
    createElement(TryCommands, { projectId: "p", componentId: "app", branch: "main", commands: [command("test")], onEnded: () => {} }))));
  expect(host.querySelector("[data-preparing]")!.textContent).toBe("Getting a work copy ready for the sandbox: 1200 of 30000 shared files copied");
});
