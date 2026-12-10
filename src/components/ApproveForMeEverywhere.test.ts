// @vitest-environment happy-dom
// The Settings switch for "Approve for me everywhere" (SV-11): the local
// warning is confirmed once before anything on this computer moves, and the
// card says which bots stayed and why.
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApproveForMeStatus } from "../../shared/api/approvals";

const fixture = vi.hoisted(() => ({ request: vi.fn(), admin: true as boolean | null }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/api")>(), request: fixture.request }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));

const { ApproveForMeEverywhere, approveForMeLines } = await import("./ApproveForMeEverywhere");

const status = (over: Partial<ApproveForMeStatus>): ApproveForMeStatus => ({ on: false, bots: [], rooms: [], needsLocalWarning: false, ...over });

async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(ApproveForMeEverywhere)));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { container, root };
}

beforeEach(() => {
  fixture.request.mockReset();
  fixture.admin = true;
  document.body.innerHTML = "";
});

describe("Approve for me everywhere", () => {
  it("asks for the local warning first, then turns the switch on with it confirmed", async () => {
    fixture.request.mockResolvedValueOnce(status({ needsLocalWarning: true, bots: [{ id: "a", name: "Ada", from: "ask", outcome: "moved", local: true }] }));
    const { container } = await mount();
    const toggle = container.querySelector<HTMLButtonElement>("[role=switch]")!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    // Nothing was sent yet: the warning is open.
    expect(fixture.request).toHaveBeenCalledTimes(1);
    const confirm = [...document.querySelectorAll("button")].find((button) => button !== toggle && button.textContent === "OK");
    expect(confirm, document.body.innerHTML).toBeTruthy();
    fixture.request.mockResolvedValueOnce(status({ on: true, bots: [{ id: "g", name: "Gem", from: "ask", outcome: "no-engine", local: false }] }));
    await act(async () => confirm!.click());
    expect(fixture.request.mock.calls[1][1]).toEqual({ body: { on: true, acknowledgeLocalAuto: true } });
    expect(container.textContent).toContain("Gem stays on its level: its engine has no automatic review.");
    expect(container.textContent).toContain("Turning this off lowers nothing.");
  });

  it("turns off without asking", async () => {
    fixture.request.mockResolvedValueOnce(status({ on: true }));
    const { container } = await mount();
    fixture.request.mockResolvedValueOnce(status({ on: false }));
    await act(async () => container.querySelector<HTMLButtonElement>("[role=switch]")!.click());
    expect(fixture.request.mock.calls[1][1]).toEqual({ body: { on: false } });
  });

  it("is not shown to someone who is not an admin", async () => {
    fixture.admin = false;
    const { container } = await mount();
    expect(container.innerHTML).toBe("");
    expect(fixture.request).not.toHaveBeenCalled();
  });

  it("names what kept a higher level or is still confirming, and nothing that moved", () => {
    expect(approveForMeLines(status({
      bots: [
        { id: "a", name: "Ada", from: "ask", outcome: "moved", local: false },
        { id: "f", name: "Fin", from: "full", outcome: "higher", local: false },
      ],
      rooms: [{ id: "r", name: "Desk", from: "custom", outcome: "confirming", local: false }],
    }))).toEqual(["Fin keeps its higher level.", "Desk stays: a level change is still being confirmed."]);
  });
});
