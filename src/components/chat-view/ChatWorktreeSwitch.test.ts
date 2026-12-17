// @vitest-environment happy-dom
// ui-plan 8.2 Q2: "Work in its own worktree" in a new chat. On by default
// for a bot in a registered project; turned off (and on) before the first
// turn; gone once the chat has run or when the folder is no project; a
// refusal (the chat started meanwhile) says so and shows what holds now.
// Only fetch is substituted.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatWorktreeWire } from "../../../shared/api/workspaces";
import { serveFakeApi } from "@/testing/fake-api";
import { ChatWorktreeSwitch } from "./ChatWorktreeSwitch";

let root: Root;
let host: HTMLDivElement;
let wire: ChatWorktreeWire;
let refuse = false;
const puts: unknown[] = [];
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wire = { available: true, on: true, started: false, workspace: null };
  refuse = false;
  puts.length = 0;
  serveFakeApi((path, method, body) => {
    if (path !== "/api/threads/t1/worktree") throw new Error(`unexpected ${path}`);
    if (method === "PUT") {
      puts.push(body);
      if (refuse) {
        wire = { ...wire, started: true };
        throw new Error("This chat has already run in its folder");
      }
      wire = { ...wire, on: body.on };
    }
    return wire;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const mount = async () => { act(() => root.render(createElement(ChatWorktreeSwitch, { threadId: "t1" }))); await settle(); };
const toggle = () => host.querySelector("[data-chat-worktree-switch]") as HTMLButtonElement;

describe("Works in its own folder", () => {
  it("is on by default, says what that means, and turns off and on before the first turn", async () => {
    await mount();
    expect(toggle().getAttribute("role")).toBe("switch");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("Works in its own folder");
    expect(host.textContent).toContain("so your main checkout stays clean");
    await act(() => toggle().click());
    await settle();
    expect(puts).toEqual([{ on: false }]);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).toContain("works in the project folder itself");
    await act(() => toggle().click());
    await settle();
    expect(puts).toEqual([{ on: false }, { on: true }]);
    expect(host.querySelector("[data-chat-worktree]")!.getAttribute("data-chat-worktree")).toBe("on");
  });

  it("shows nothing once the chat has run, or when the folder is no registered project", async () => {
    wire = { available: true, on: true, started: true, workspace: { id: "ws-1", branch: "hattera/chat-t1", state: "ready" } };
    await mount();
    expect(host.querySelector("[data-chat-worktree]")).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    wire = { available: false, on: true, started: false, workspace: null };
    await mount();
    expect(host.querySelector("[data-chat-worktree]")).toBeNull();
  });

  it("a refusal says so and shows what holds now", async () => {
    await mount();
    refuse = true;
    await act(() => toggle().click());
    await settle();
    // The chat started meanwhile: the switch is gone.
    expect(host.querySelector("[data-chat-worktree]")).toBeNull();
  });
});
