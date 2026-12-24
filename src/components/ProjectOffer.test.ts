// @vitest-environment happy-dom
// The offer to register a bot's or a chat's folder as a project: shown only
// for an unregistered repository on a named branch, registering only on the
// owner's click, with the detected root, git dir and branch; quiet when the
// routing spine is off.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { offerToProject, ProjectOffer } from "./ProjectOffer";

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
const answer = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const unborn = { root: "/work/new-app", gitDirName: ".git", branch: "master", hasCommits: false };
const projectView = { id: "01J00000000000000000000000", name: "new-app", createdAt: 1, components: [] };

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((done) => setTimeout(done, 0)); };
const render = async (folder: string | null) => {
  flushSync(() => root.render(createElement(ProjectOffer, { folder, delayMs: 0 })));
  await settle();
};
const offer = () => document.querySelector("[data-project-offer]");

beforeEach(() => {
  setLocale("en");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("register a folder's repository as a project", () => {
  it("offers an unregistered repository with its branch, and registers it with the detected values only on confirm", async () => {
    fetchMock.mockImplementation((_input, init) => init?.method === "POST"
      ? answer(201, { project: projectView, projects: [projectView], workspaceRoot: null, proposals: [], sandbox: null })
      : answer(200, { folder: "/work/new-app/web", repository: unborn, registered: null }));
    await render("/work/new-app/web");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/projects/detect?folder=%2Fwork%2Fnew-app%2Fweb");
    expect(offer()?.textContent).toContain("This folder is a git repository (branch master, no commits yet). Register it as a project");
    expect(offer()?.textContent).toContain("/work/new-app");
    flushSync(() => offer()!.querySelector("button")!.click());
    await settle();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(post[0]).toBe("/api/projects");
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      name: "new-app", components: [{ componentId: "new-app", path: "/work/new-app", gitDirName: ".git", defaultBranch: "master" }],
    });
    expect(offer()).toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Registered as project new-app");
  });

  it("shows nothing for a registered folder, a folder outside a repository, a detached HEAD, the spine off, or no folder", async () => {
    for (const body of [
      { folder: "/work/app", repository: { ...unborn, hasCommits: true }, registered: { projectId: "p", projectName: "app", componentId: "app" } },
      { folder: "/tmp/plain", repository: null, registered: null },
      { folder: "/work/app", repository: { ...unborn, branch: null }, registered: null },
    ]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(() => answer(200, body));
      await render(body.folder);
      expect(offer()).toBeNull();
    }
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => answer(409, { error: "Projects live in hattera.db, which opens with the routing spine." }));
    await render("/work/other");
    expect(offer()).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    fetchMock.mockReset();
    await render(null);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the offer and shows the server's reason when registering fails", async () => {
    fetchMock.mockImplementation((_input, init) => init?.method === "POST"
      ? answer(409, { error: "there is already a project named new-app" })
      : answer(200, { folder: "/work/new-app", repository: { ...unborn, hasCommits: true }, registered: null }));
    await render("/work/new-app");
    expect(offer()?.textContent).toContain("(branch master). Register it");
    flushSync(() => offer()!.querySelector("button")!.click());
    await settle();
    expect(offer()?.querySelector('[role="alert"]')?.textContent).toContain("already a project named new-app");
  });

  it("names the project after the repository folder and makes a valid component id", () => {
    expect(offerToProject({ ...unborn, root: "/work/My App 2" })).toMatchObject({ name: "My App 2", components: [{ componentId: "my-app-2" }] });
    expect(offerToProject({ ...unborn, root: "/work/2024" }).components[0]!.componentId).toBe("app");
  });
});
