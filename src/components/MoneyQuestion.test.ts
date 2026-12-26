// @vitest-environment happy-dom
// A pick on an account that has no yes to spend money yet: the picker asks the
// question where the pick was made, a yes saves it for the account and makes
// the same choice again, a no leaves the model as it was.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { moneyQuestionOf, type RefusedForMoney } from "@/lib/money-question";
import { serveFakeApi } from "@/testing/fake-api";

vi.mock("./ProviderIcons", () => ({ InstanceProviderMark: () => null, ProviderMark: () => null }));
const { BotEditorStore, initialState } = await import("@/state/store");
const { ModelPicker } = await import("./ModelPicker");

const instances = ["a", "b"].map((id) => ({
  instanceId: id, displayName: `Account ${id.toUpperCase()}`, driverKind: `kind-${id}`, access: "api", snapshot: { state: "available", authenticated: true }, models: { default: `${id}-1`, options: [{ id: `${id}-1`, label: `Model ${id}` }] },
}));
const bot = { id: "bot", threadId: "thread", name: "Scout", modelSelection: { instanceId: "a", model: "a-1" }, messages: [], tasks: [] };
const selection = { instanceId: "b", model: "b-1" };
const refused = (more: Partial<RefusedForMoney>): RefusedForMoney => ({ instanceId: "b", botId: "bot", threadId: null, selection, patch: { modelSelection: selection }, updateBotDefault: false, resetApprovalToAsk: false, ...more });

const dispatch = vi.fn();
const calls: Array<{ path: string; body: unknown }> = [];
let refuse = false;
let host: HTMLDivElement;
let root: Root;
const show = (question: RefusedForMoney | null, threadId?: string) => act(async () => root.render(createElement(BotEditorStore, {
  value: { state: { ...initialState, instances, bots: [bot], refusedForMoney: question }, dispatch } as never,
  children: createElement(ModelPicker, { bot: bot as never, ...(threadId ? { threadId } : { contained: true }) }),
})));
const asked = () => host.querySelector<HTMLElement>("[data-money-question]");
const click = (label: string) => act(async () => [...asked()!.querySelectorAll("button")].find((item) => item.textContent === label)!.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dispatch.mockReset();
  calls.length = 0;
  refuse = false;
  serveFakeApi((path, _method, body) => {
    if (path !== "/api/routing/pool") return {};
    calls.push({ path, body });
    if (refuse) throw Object.assign(new Error("Only this installation's administrator can edit the model pool."), { status: 403 });
    return { version: 2, tiers: [], entries: [], groups: { extra_hard: [], hard: [], normal: [], easy: [], very_easy: [] }, levelText: { extra_hard: "", hard: "", normal: "", easy: "", very_easy: "" }, groupsBy: "owner", draft: null, accounts: [], keepUpToDate: true, waiting: [], levelChanges: [] };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("a model that waits for a yes to spend money", () => {
  it("is asked in the bot's settings, and a yes makes the whole change again", async () => {
    await show(refused({ patch: { modelSelection: selection, title: "Tester" } }));
    expect(asked()!.textContent).toContain("May Hattera spend money on Account B?");
    // The careful answer has the keyboard.
    expect(document.activeElement!.textContent).toBe("No");
    await click("Yes, it may");
    expect(calls).toEqual([{ path: "/api/routing/pool", body: { accountYes: { instanceId: "b", yes: true } } }]);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "refusedForMoney", refused: null },
      { type: "updateBot", botId: "bot", patch: { modelSelection: selection, title: "Tester" } },
    ]);
  });

  it("is asked in the chat it was picked in, and nowhere else", async () => {
    const question = refused({ threadId: "thread", patch: {}, updateBotDefault: true });
    await show(question);
    expect(asked()).toBeNull();
    await show(question, "other-thread");
    expect(asked()).toBeNull();
    await show(question, "thread");
    await click("Yes, it may");
    expect(dispatch).toHaveBeenLastCalledWith({ type: "setModel", botId: "bot", threadId: "thread", selection, updateBotDefault: true });
  });

  it("changes nothing on a no, and says why when the yes could not be saved", async () => {
    await show(refused({}));
    await click("No");
    expect(calls).toEqual([]);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "refusedForMoney", refused: null }]);
    dispatch.mockReset();
    refuse = true;
    await click("Yes, it may");
    expect(asked()!.querySelector("[role=alert]")!.textContent).toContain("Only this installation's administrator");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("is read from the answer only when the yes is what is missing", () => {
    expect(moneyQuestionOf(new ApiError("waits", 409, { error: "waits", needsYes: { instanceId: "b" } }))).toBe("b");
    expect(moneyQuestionOf(new ApiError("busy", 409, { error: "busy" }))).toBeNull();
    expect(moneyQuestionOf(new Error("offline"))).toBeNull();
  });
});
