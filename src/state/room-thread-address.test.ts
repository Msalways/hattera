import { createElement, type Dispatch } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreProvider, useStore, type Action } from "./store";

// 1b-03: every room request the app makes names its thread, so the server
// never has to guess it from the thread the room happens to show.
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function mount(request: typeof fetch) {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("window", {});
  let dispatch!: Dispatch<Action>;
  function Capture() { dispatch = useStore().dispatch; return null; }
  renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
  return (action: Action) => dispatch(action);
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const bodyOf = (requests: ReturnType<typeof vi.fn<typeof fetch>>, path: string) => {
  const call = requests.mock.calls.find(([candidate]) => candidate === path);
  return call ? JSON.parse(String(call[1]?.body)) : undefined;
};

describe("room requests name their thread", () => {
  it("send, stop and steer each carry the thread they are for", async () => {
    const requests = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    const dispatch = mount(requests);
    dispatch({ type: "sendGroup", groupId: "room", threadId: "working", text: "hello", sendId: "s1" });
    dispatch({ type: "interruptGroup", groupId: "room", threadId: "working" });
    dispatch({ type: "steerGroupQueued", groupId: "room", threadId: "working", queueId: "q1" });
    await flush();
    expect(bodyOf(requests, "/api/groups/room/messages")).toMatchObject({ threadId: "working", text: "hello" });
    expect(bodyOf(requests, "/api/groups/room/interrupt")).toEqual({ threadId: "working" });
    expect(bodyOf(requests, "/api/groups/room/queue/q1/steer")).toEqual({ threadId: "working" });
  });
});
