// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { persistRoomApproval } from "@/state/store";
import { ApprovalModeSelector } from "../ApprovalModeSelector";
import { memberStepDownLine } from "./RoomApproval";

const unset = { label: "Each bot's own level", chip: "Own levels", description: "Every bot asks here as it does in its own chats" };

function openRoomChip(props: { approvalMode: "auto" | null; trustedModesAvailable: boolean; onSelect?: (mode: string) => void; onClear?: () => void; busy?: boolean }) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(ApprovalModeSelector, {
    approvalMode: props.approvalMode, providerName: "this room", driverKind: "", availableModes: ["ask", "edits", "auto", "full"],
    unset, onClear: props.onClear ?? (() => {}), question: "How much may this room's bots do without asking?",
    onSelect: props.onSelect ?? (() => {}), trustedModesAvailable: props.trustedModesAvailable,
    busy: props.busy, busyText: { locked: "Stop the room's turn before leaving Full access", trusted: "Full access and Custom can only be changed while no bot in this room is working" },
  })));
  const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup=menu]")!;
  flushSync(() => trigger.click());
  const items = [...container.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]")];
  return { container, trigger, items, close: () => { flushSync(() => root.unmount()); container.remove(); } };
}

describe("the room's permission chip", () => {
  it("is labelled with the room's level, or with the bots' own levels when it has none", () => {
    const own = openRoomChip({ approvalMode: null, trustedModesAvailable: false });
    expect(own.trigger.textContent).toContain("Own levels");
    own.close();
    const auto = openRoomChip({ approvalMode: "auto", trustedModesAvailable: false });
    expect(auto.trigger.textContent).toContain("Auto");
    auto.close();
  });

  it("lists every level, with Full access greyed and its reason outside Hattera on this computer", () => {
    const chip = openRoomChip({ approvalMode: null, trustedModesAvailable: false });
    expect(chip.container.textContent).toContain("How much may this room's bots do without asking?");
    expect(chip.items).toHaveLength(5);
    const full = chip.items.find((item) => item.textContent?.startsWith("Full access"))!;
    expect(full.disabled).toBe(true);
    expect(full.textContent).toContain("Needs Hattera on this computer");
    const auto = chip.items.find((item) => item.textContent?.startsWith("Approve for me"))!;
    expect(auto.disabled).toBe(false);
    expect(chip.items[0].getAttribute("aria-checked")).toBe("true");
    chip.close();
  });

  it("names the room, not one bot, when a turn locks Full access", () => {
    const chip = openRoomChip({ approvalMode: "auto", trustedModesAvailable: true, busy: true });
    const full = chip.items.find((item) => item.textContent?.startsWith("Full access"))!;
    expect(full.disabled).toBe(true);
    expect(full.title).toBe("Full access and Custom can only be changed while no bot in this room is working");
    expect(chip.container.innerHTML).not.toContain("this bot");
    chip.close();
  });

  it("sends the chosen level, and clears it from the first entry", () => {
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const chip = openRoomChip({ approvalMode: "auto", trustedModesAvailable: true, onSelect, onClear });
    const full = chip.items.find((item) => item.textContent?.startsWith("Full access"))!;
    expect(full.disabled).toBe(false);
    flushSync(() => chip.items.find((item) => item.textContent?.startsWith("Auto-accept edits"))!.click());
    expect(onSelect).toHaveBeenCalledWith("edits");
    chip.close();
    const again = openRoomChip({ approvalMode: "auto", trustedModesAvailable: true, onSelect, onClear });
    flushSync(() => again.items[0].click());
    expect(onClear).toHaveBeenCalledOnce();
    again.close();
  });
});

describe("a member's line in room setup", () => {
  it("says plainly why a member runs lower here", () => {
    expect(memberStepDownLine("Scout", { botId: "s", mode: "ask", stepDown: "no-edits" })).toBe("Scout asks here: its engine has no Auto-accept edits");
    expect(memberStepDownLine("Scout", { botId: "s", mode: "auto", stepDown: "no-full" })).toBe("Scout uses Approve for me here: its engine has no Full access");
    expect(memberStepDownLine("Ada", { botId: "a", mode: "edits", stepDown: null })).toBeNull();
  });
});

describe("saving the room's level", () => {
  it("sends Ask, Auto-accept edits, Approve for me and clearing over the admin route", async () => {
    const send = vi.fn(async (groupId: string) => ({ group: { id: groupId } }));
    await persistRoomApproval("room-1", "auto", null, { acknowledgeLocalAuto: true }, undefined, send);
    await persistRoomApproval("room-1", null, "auto", {}, undefined, send);
    expect(send.mock.calls).toEqual([["room-1", { mode: "auto", acknowledgeLocalAuto: true }], ["room-1", { mode: null }]]);
  });

  it("sends Full access and Custom, and leaving Custom, only over the desktop's private channel", async () => {
    const send = vi.fn();
    const setRoomMode = vi.fn(async () => ({ id: "room-1", approvalMode: "full" as const }));
    await expect(persistRoomApproval("room-1", "full", null, {}, { setRoomMode }, send)).rejects.toThrow("Confirm Full access");
    await expect(persistRoomApproval("room-1", "full", null, { confirmFullAccess: true }, undefined, send)).rejects.toThrow("packaged desktop app");
    await expect(persistRoomApproval("room-1", "ask", "custom", {}, undefined, send)).rejects.toThrow("packaged desktop app");
    await persistRoomApproval("room-1", "full", null, { confirmFullAccess: true }, { setRoomMode }, send);
    await persistRoomApproval("room-1", "ask", "custom", {}, { setRoomMode }, send);
    expect(setRoomMode.mock.calls).toEqual([["room-1", "full", { acknowledgeLocalAuto: false }], ["room-1", "ask", { acknowledgeLocalAuto: false }]]);
    expect(send).not.toHaveBeenCalled();
  });
});
